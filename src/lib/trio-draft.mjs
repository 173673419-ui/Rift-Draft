/**
 * 三人英雄推荐与有限跨层引擎（v0.18.0）
 * - 纯函数、确定性、零网络：相同 3 份脱敏摘要 + 同一选人盘面在三台电脑输出完全一致结果
 * - 保留原始纯阵容评级（tier / tierLabel / draftOnlyWinrate / draftDeltaRating），绝不篡改
 * - 有限跨层仅允许 T2 → T1，必须同时满足：非冷门/低登场保护、分差上限、个人熟练可靠、三人联动可靠
 * - 按 actionGroups 严格区分单人出手与双人同轮；锁定后即时重算并输出一句话执行思路
 */

import {
  DEFAULT_CANDIDATE_FILTER,
  DEFAULT_TIER_CONFIG,
  PRIOR_GAMES_BY_RISK_LEVEL,
  ROLE_LABELS,
  analyzeDraftWeighted,
  classifyChampionDamage,
  computeBlindRisk,
  computeDamageBalanceBonus,
  computeDuoPair,
  computeTeamDamageDistribution,
  evaluateCandidateForRole,
  getLaneOpponentShares,
  getLaneTotals,
  getOpenLaneProbability,
  isEligibleRoleCandidate,
  predictTeamRoles,
  rankCandidatesWithTiers,
  ratingToWinrate,
} from './draft-engine.mjs';
import { resolveChampionArchetype } from './champion-archetypes.mjs';
import { displayMode } from './draft-turn.mjs';
import { TRIO_TRIADS, isRoleAssignedQueue } from './trio-roles.mjs';

export const DEFAULT_TRIO_DRAFT_CONFIG = Object.freeze({
  tierGapElo: DEFAULT_TIER_CONFIG.tierGapElo,
  auxCapElo: DEFAULT_TIER_CONFIG.auxCapElo,
  minRoleGames: DEFAULT_CANDIDATE_FILTER.minRoleGames,
  minRoleShare: DEFAULT_CANDIDATE_FILTER.minRoleShare,
  minLanePickShare: DEFAULT_CANDIDATE_FILTER.minLanePickShare,
  riskLevel: 'medium',
  // 有限跨层（仅 T2 → T1）边界参数；待三排回放基准校准
  maxCrossTierGapElo: 14.0,
  minPersonalGames: 8,
  minPersonalEffGames: 5,
  minPersonalWinratePct: 50,
  minPersonalRating: 4.5,
  maxDaysSinceLastPlay: 90,
  minTrioLinkageElo: 3.5,
  minTrioPairGames: 150,
  minCombinedEdgeElo: 10.5,
  minMarginOverT1LeadElo: 1.5,
  maxSevereNegSynergyElo: -3.5,
  pairEvalLimit: 18,
  maxAuditEntries: 8,
});

const TRIAD_LINK_WEIGHTS = Object.freeze({
  top_jg_mid: Object.freeze({ '1:2': 1.15, '0:1': 1.0, '0:2': 0.85 }),
  jg_bot_sup: Object.freeze({ '1:4': 1.15, '3:4': 1.05, '1:3': 0.9 }),
  mid_bot_sup: Object.freeze({ '2:4': 1.1, '3:4': 1.05, '2:3': 0.95 }),
});

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100 + 0;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function isValidRole(r) {
  return Number.isInteger(r) && r >= 0 && r <= 4;
}

function pairKey(rA, rB) {
  return rA < rB ? `${rA}:${rB}` : `${rB}:${rA}`;
}

function getRoleEntry(summary, role) {
  const roles = Array.isArray(summary?.roles) ? summary.roles : [];
  return roles.find((r) => r && r.role === role) || null;
}

function isRoleExcluded(summary, role) {
  const excl = summary?.effective?.excludedRoles;
  return Array.isArray(excl) && excl.includes(role);
}

function getChampZhName(dataset, key) {
  const k = String(key);
  return dataset?.champions?.[k]?.zhName || dataset?.champions?.[k]?.name || k;
}

function getLinkWeight(triadId, rA, rB) {
  const map = TRIAD_LINK_WEIGHTS[triadId];
  return map ? map[pairKey(rA, rB)] ?? 1.0 : 1.0;
}

export function resolveTrioTriad(roles) {
  const valid = (Array.isArray(roles) ? roles : []).filter(isValidRole);
  const uniq = [...new Set(valid)].sort((a, b) => a - b);
  if (uniq.length !== 3) return null;
  for (const t of TRIO_TRIADS) {
    const tr = [...t.roles].sort((a, b) => a - b);
    if (tr[0] === uniq[0] && tr[1] === uniq[1] && tr[2] === uniq[2]) {
      return { id: t.id, label: t.label, roles: tr, style: t.style };
    }
  }
  return {
    id: 'custom',
    label: '三人联动',
    roles: uniq,
    style: '围绕核心先手与高协同组合联动',
  };
}

/**
 * 基于同步摘要评估指定候选英雄的个人熟练度与跨层资格证据
 */
export function evaluatePersonalMasteryEvidence(summary, role, championId, cfg = {}) {
  const c = { ...DEFAULT_TRIO_DRAFT_CONFIG, ...(cfg || {}) };
  const cid = Number(championId);
  const roleEntry = getRoleEntry(summary, role);
  const failReasons = [];

  if (!roleEntry || isRoleExcluded(summary, role)) {
    return {
      reliable: false,
      score: 0,
      games: 0,
      effGames: 0,
      winrate: null,
      personalRating: 0,
      daysSinceLastPlay: null,
      tag: '熟练度未知',
      summaryText: isRoleExcluded(summary, role) ? '该分路已排除' : '无分路摘要',
      failReasons: [isRoleExcluded(summary, role) ? '分路已排除' : '缺少分路摘要'],
    };
  }

  const champs = Array.isArray(roleEntry.topChampions) ? roleEntry.topChampions : [];
  const entry = champs.find((x) => Number(x?.championId) === cid);
  if (!entry) {
    return {
      reliable: false,
      score: 0,
      games: 0,
      effGames: 0,
      winrate: null,
      personalRating: 0,
      daysSinceLastPlay: null,
      tag: '熟练度未知',
      summaryText: '近期常用池无记录',
      failReasons: ['不在常用池记录中'],
    };
  }

  const games = Math.max(0, Number(entry.games || 0));
  // 兼容旧版未携带 effGames / personalRating / daysSinceLastPlay 的摘要，做保守估算
  const hasEff = typeof entry.effGames === 'number' && Number.isFinite(entry.effGames);
  const effGames = hasEff ? Math.max(0, entry.effGames) : games * 0.7;
  const winrate =
    typeof entry.winrate === 'number' && Number.isFinite(entry.winrate) ? entry.winrate : null;
  const hasPersonalRating =
    typeof entry.personalRating === 'number' && Number.isFinite(entry.personalRating);
  const personalRating = hasPersonalRating
    ? entry.personalRating
    : winrate !== null && games >= 5
      ? round2(clamp((winrate - 50) * 0.45 + Math.min(4, effGames * 0.35), -8, 12))
      : 0;
  const daysSinceLastPlay =
    typeof entry.daysSinceLastPlay === 'number' && Number.isFinite(entry.daysSinceLastPlay)
      ? Math.max(0, Math.round(entry.daysSinceLastPlay))
      : null;
  const roleConf = Number(roleEntry.confidence?.score || 0);
  const tag = entry.tag || (games >= 8 ? '熟练' : '玩过');

  if (games < c.minPersonalGames) failReasons.push(`个人场次不足(${games}/${c.minPersonalGames}局)`);
  if (effGames < c.minPersonalEffGames) {
    failReasons.push(`有效场次不足(${round2(effGames)}/${c.minPersonalEffGames})`);
  }
  if (winrate === null || winrate < c.minPersonalWinratePct) {
    failReasons.push(
      winrate === null ? '缺少胜率数据' : `个人胜率偏低(${winrate.toFixed(0)}%<${c.minPersonalWinratePct}%)`,
    );
  }
  if (personalRating < c.minPersonalRating) {
    failReasons.push(`个人评分不足(${round2(personalRating)}<${c.minPersonalRating})`);
  }
  if (daysSinceLastPlay !== null && daysSinceLastPlay > c.maxDaysSinceLastPlay) {
    failReasons.push(`${daysSinceLastPlay}天未玩(>${c.maxDaysSinceLastPlay}天)`);
  }
  if (roleConf < 35 && games < 10) {
    failReasons.push(`分路样本可信度偏低(${roleConf}%)`);
  }

  // 归一化为供同层微调与有限跨层对比用的个人加分（上限 10 Elo）
  const baseBonus = hasPersonalRating
    ? personalRating
    : winrate !== null
      ? (winrate - 50) * 0.45 + Math.min(4, effGames * 0.35)
      : 0;
  const sampleFactor = games > 0 ? clamp(effGames / (effGames + 4), 0, 1) : 0;
  const recencyFactor =
    daysSinceLastPlay === null
      ? 1
      : daysSinceLastPlay <= 45
        ? 1
        : clamp(1 - ((daysSinceLastPlay - 45) / 180) * 0.35, 0.65, 1);
  const score = round2(clamp(baseBonus * sampleFactor * recencyFactor, -8, 10));

  const wrPart = winrate !== null ? ` ${winrate.toFixed(0)}%` : '';
  const stalePart = daysSinceLastPlay !== null && daysSinceLastPlay > 45 ? ` · ${daysSinceLastPlay}天未玩` : '';
  const summaryText = `${games}局${wrPart}（${tag}${stalePart}）`;

  return {
    reliable: failReasons.length === 0,
    score,
    games,
    effGames: round2(effGames),
    winrate,
    personalRating: round2(personalRating),
    daysSinceLastPlay,
    tag,
    summaryText,
    failReasons,
  };
}

/**
 * 评估三排组合打法职责契合度（限幅 [-2, +3.5] Elo）
 */
function scoreTriadStyleFit({ triad, rolesWithArch, weightedLinkScore }) {
  if (!triad || triad.id === 'custom') return { score: 0, note: '' };
  const byRole = new Map(rolesWithArch.map((x) => [x.role, x.archetype]));
  const hasEngageOrTempo = (a) => a === 'tank' || a === 'fighter' || a === 'assassin';
  const hasRoamOrBurst = (a) => a === 'assassin' || a === 'mage' || a === 'fighter' || a === 'tank';
  const hasProtect = (a) => a === 'enchanter' || a === 'tank';

  if (triad.id === 'top_jg_mid') {
    const top = byRole.get(0);
    const jg = byRole.get(1);
    const mid = byRole.get(2);
    let score = 0;
    const notes = [];
    if ((hasEngageOrTempo(jg) || hasRoamOrBurst(mid)) && weightedLinkScore >= 1.5) {
      score += 1.6;
      notes.push('中野具备先动节奏');
    } else if (weightedLinkScore < -1.0) {
      score -= 1.2;
    }
    if (top === 'tank' || top === 'fighter') {
      score += 1.0;
      notes.push('上路可接应前排');
    } else if (top === 'marksman' && jg === 'assassin' && mid === 'assassin') {
      score -= 1.0;
      notes.push('缺少前排接应');
    }
    return { score: round2(clamp(score, -2, 3.5)), note: notes.join('、') };
  }

  if (triad.id === 'jg_bot_sup') {
    const jg = byRole.get(1);
    const bot = byRole.get(3);
    const sup = byRole.get(4);
    let score = 0;
    const notes = [];
    if ((hasEngageOrTempo(jg) || sup === 'tank') && hasProtect(sup) && weightedLinkScore >= 1.2) {
      score += 1.6;
      notes.push('野辅可联动保下');
    } else if (weightedLinkScore < -1.0) {
      score -= 1.2;
    }
    if (bot === 'marksman' && hasProtect(sup)) {
      score += 1.0;
      notes.push('下路发育环境稳健');
    } else if (bot === 'marksman' && !hasProtect(sup)) {
      score -= 0.8;
    }
    return { score: round2(clamp(score, -2, 3.5)), note: notes.join('、') };
  }

  if (triad.id === 'mid_bot_sup') {
    const mid = byRole.get(2);
    const bot = byRole.get(3);
    const sup = byRole.get(4);
    let score = 0;
    const notes = [];
    if (hasRoamOrBurst(mid) && weightedLinkScore >= 1.2) {
      score += 1.6;
      notes.push('中路支援节奏良好');
    } else if (weightedLinkScore < -1.0) {
      score -= 1.2;
    }
    if ((sup === 'tank' || sup === 'enchanter') && bot === 'marksman') {
      score += 1.0;
      notes.push('下路可稳定接应');
    }
    return { score: round2(clamp(score, -2, 3.5)), note: notes.join('、') };
  }

  return { score: 0, note: '' };
}

function getPartnerArchGuess(partner, dataset) {
  if (partner.lockedChampionId > 0) {
    return resolveChampionArchetype(partner.lockedChampionId, partner.role)?.archetype || null;
  }
  const top = getRoleEntry(partner.summary, partner.role)?.topChampions?.[0];
  if (top?.championId) {
    return top.archetype || resolveChampionArchetype(top.championId, partner.role)?.archetype || null;
  }
  void dataset;
  return null;
}

/**
 * 评估候选英雄与三人小队（已锁队友 + 未锁队友英雄池 + 三排打法）的联动依据
 */
export function evaluateTrioLinkageEvidence({
  dataset,
  triad,
  activeRole,
  candidateKey,
  trioPartners = [],
  unavailable = new Set(),
  priorGames = 1000,
  cfg = {},
}) {
  const c = { ...DEFAULT_TRIO_DRAFT_CONFIG, ...(cfg || {}) };
  const candKey = String(candidateKey);
  const partnerLinks = [];
  let lockedScore = 0;
  let poolScore = 0;
  let maxPairGames = 0;
  let hasQualifiedPositivePair = false;
  let severeNegative = null;
  let bestLink = null;

  for (const partner of trioPartners) {
    if (!partner || !isValidRole(partner.role) || partner.role === activeRole) continue;
    const weight = getLinkWeight(triad?.id, activeRole, partner.role);

    if (partner.lockedChampionId > 0) {
      const pKey = String(partner.lockedChampionId);
      const pair = computeDuoPair(dataset, activeRole, candKey, partner.role, pKey, priorGames);
      const weighted = pair.rating * weight;
      lockedScore += weighted;
      maxPairGames = Math.max(maxPairGames, pair.games);
      if (pair.games >= c.minTrioPairGames && pair.rating >= 2.0) {
        hasQualifiedPositivePair = true;
      }
      if (pair.rating < c.maxSevereNegSynergyElo) {
        severeNegative = `${ROLE_LABELS[partner.role]}${getChampZhName(dataset, pKey)}(${round2(pair.rating)} Elo)`;
      }
      const linkObj = {
        role: partner.role,
        roleLabel: ROLE_LABELS[partner.role],
        kind: 'locked',
        championKey: pKey,
        zhName: getChampZhName(dataset, pKey),
        rating: round2(pair.rating),
        weightedRating: round2(weighted),
        games: Math.round(pair.games),
      };
      partnerLinks.push(linkObj);
      if (!bestLink || linkObj.weightedRating > bestLink.weightedRating) bestLink = linkObj;
    } else {
      const roleEntry = getRoleEntry(partner.summary, partner.role);
      const rawPool = Array.isArray(roleEntry?.topChampions) ? roleEntry.topChampions : [];
      const usablePool = rawPool.filter((ch) => {
        const k = String(ch?.championId || '');
        if (!k || k === candKey || unavailable.has(k)) return false;
        if (!dataset?.champions?.[k]?.full?.[partner.role]) return false;
        return Number(ch?.games || 0) >= 2 || rawPool.length <= 2;
      });
      if (usablePool.length === 0) continue;

      const totalEff = usablePool.reduce((s, ch) => s + Math.max(1, Number(ch.effGames ?? ch.games ?? 1)), 0);
      const options = [];
      for (const ch of usablePool.slice(0, 6)) {
        const k = String(ch.championId);
        const pair = computeDuoPair(dataset, activeRole, candKey, partner.role, k, priorGames);
        if (!(pair.games > 0)) continue;
        options.push({
          key: k,
          zhName: ch.zhName || getChampZhName(dataset, k),
          rating: pair.rating,
          games: pair.games,
          weight: Math.max(1, Number(ch.effGames ?? ch.games ?? 1)) / totalEff,
        });
      }
      if (options.length === 0) continue;
      options.sort((a, b) => b.rating - a.rating);
      const [best, second] = options;
      const roleEffGames = Number(roleEntry?.longTerm?.effGames ?? roleEntry?.longTerm?.games ?? 0);
      const conf = roleEffGames > 0 ? clamp(roleEffGames / (roleEffGames + 6), 0.25, 1) : 0.4;
      const raw = second ? best.rating * 0.65 + second.rating * 0.35 : best.rating * 0.6;
      const weighted = raw * conf * weight;
      poolScore += weighted;
      maxPairGames = Math.max(maxPairGames, best.games);
      if (best.games >= c.minTrioPairGames && best.rating >= 2.0 && conf >= 0.45) {
        hasQualifiedPositivePair = true;
      }
      const linkObj = {
        role: partner.role,
        roleLabel: ROLE_LABELS[partner.role],
        kind: 'pool',
        championKey: best.key,
        zhName: best.zhName,
        secondZhName: second?.zhName || null,
        rating: round2(best.rating),
        weightedRating: round2(weighted),
        games: Math.round(best.games),
        confidence: round2(conf),
      };
      partnerLinks.push(linkObj);
      if (!bestLink || linkObj.weightedRating > bestLink.weightedRating) bestLink = linkObj;
    }
  }

  const candArch = resolveChampionArchetype(Number(candKey), activeRole)?.archetype || null;
  const rolesWithArch = [
    { role: activeRole, archetype: candArch },
    ...trioPartners.map((p) => ({ role: p.role, archetype: getPartnerArchGuess(p, dataset) })),
  ];
  const fit = scoreTriadStyleFit({
    triad,
    rolesWithArch,
    weightedLinkScore: lockedScore + poolScore,
  });

  const totalScore = round2(clamp(lockedScore + poolScore + fit.score, -8, 14));
  const failReasons = [];
  if (severeNegative) failReasons.push(`与已锁${severeNegative}负协同严重`);
  if (!hasQualifiedPositivePair) {
    failReasons.push(`缺乏样本≥${c.minTrioPairGames}且协同≥2 Elo的可靠搭档`);
  }
  if (totalScore < c.minTrioLinkageElo) {
    failReasons.push(`三人联动分不足(${totalScore}<${c.minTrioLinkageElo} Elo)`);
  }

  const linkParts = [];
  if (bestLink) {
    const verb = bestLink.kind === 'locked' ? '配已锁' : '配池中';
    linkParts.push(
      `${verb}${bestLink.roleLabel}${bestLink.zhName} ${bestLink.rating >= 0 ? '+' : ''}${bestLink.rating} Elo（${bestLink.games}局）`,
    );
  }
  if (fit.note) linkParts.push(fit.note);
  const summaryText = linkParts.length > 0 ? linkParts.join(' · ') : '暂无明显三人联动';

  return {
    reliable: failReasons.length === 0,
    score: totalScore,
    lockedScore: round2(lockedScore),
    poolScore: round2(poolScore),
    triadFitScore: fit.score,
    maxPairGames: Math.round(maxPairGames),
    bestLink,
    partnerLinks,
    summaryText,
    failReasons,
  };
}

/**
 * 有限跨层校验：仅允许非冷门、分差受限、且个人与三人联动双可靠的 T2 挑战 T1 首位
 * 绝不修改任何候选的原始 tier / tierLabel / draftOnlyWinrate
 */
export function evaluateBoundedCrossTier(candidates, cfg = {}) {
  const c = { ...DEFAULT_TRIO_DRAFT_CONFIG, ...(cfg || {}) };
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { ordered: [], pureT1Leader: null, crossTierPromotion: null, audit: [] };
  }

  const t1Eligible = candidates.filter((x) => x.tier === 1 && x.topTierEligible !== false);
  const pureT1Leader = t1Eligible[0] || candidates[0];
  if (t1Eligible.length === 0) {
    return { ordered: [...candidates], pureT1Leader, crossTierPromotion: null, audit: [] };
  }

  const t1BestDraftRating = Math.max(...t1Eligible.map((x) => x.draftDeltaRating));
  const t1LeadDraftRating = pureT1Leader.draftDeltaRating;
  const t1LeadCombinedBonus =
    (pureT1Leader.personalEvidence?.score || 0) + (pureT1Leader.trioEvidence?.score || 0);

  const audit = [];
  const challengers = [];

  for (const item of candidates) {
    if (item.tier === 1) continue;
    const draftGapFromT1Best = round2(Math.max(0, t1BestDraftRating - item.draftDeltaRating));
    const draftGapFromT1Lead = round2(Math.max(0, t1LeadDraftRating - item.draftDeltaRating));
    const combinedBonus = round2(
      (item.personalEvidence?.score || 0) + (item.trioEvidence?.score || 0),
    );
    const netOverT1Lead = round2(
      combinedBonus - t1LeadCombinedBonus - Math.max(0, t1LeadDraftRating - item.draftDeltaRating),
    );

    const lowPickBlocked =
      item.topTierEligible === false ||
      Boolean(item.niche) ||
      !(Number(item.lanePickShare || 0) >= DEFAULT_TIER_CONFIG.lowPickShare);

    let rejectedReason = null;
    let rejectedDetail = '';
    if (item.tier !== 2) {
      rejectedReason = 'tier_below_t2';
      rejectedDetail = `原始评级 ${item.tierLabel}，仅允许 T2 挑战 T1`;
    } else if (lowPickBlocked) {
      rejectedReason = 'low_pick_protected';
      rejectedDetail = '冷门/低登场英雄保护生效，禁止跨层';
    } else if (draftGapFromT1Best > c.maxCrossTierGapElo + 1e-9) {
      rejectedReason = 'gap_too_large';
      rejectedDetail = `距 T1 首选纯阵容分差 ${draftGapFromT1Best} > 上限 ${c.maxCrossTierGapElo} Elo`;
    } else if (!item.personalEvidence?.reliable) {
      rejectedReason = 'personal_insufficient';
      rejectedDetail = `个人熟练依据不足：${(item.personalEvidence?.failReasons || []).join('、')}`;
    } else if (!item.trioEvidence?.reliable) {
      rejectedReason = 'trio_insufficient';
      rejectedDetail = `三人联动依据不足：${(item.trioEvidence?.failReasons || []).join('、')}`;
    } else if (combinedBonus < c.minCombinedEdgeElo - 1e-9) {
      rejectedReason = 'combined_edge_low';
      rejectedDetail = `个人+联动总加成 ${combinedBonus} < 门槛 ${c.minCombinedEdgeElo} Elo`;
    } else if (netOverT1Lead < c.minMarginOverT1LeadElo - 1e-9) {
      rejectedReason = 't1_still_stronger';
      rejectedDetail = `相对 T1 首位综合净优势 ${netOverT1Lead} < 门槛 ${c.minMarginOverT1LeadElo} Elo`;
    }

    if (rejectedReason) {
      // 仅收集有代表性的审计项（全部 T2 且具备一定联动/个人信号，或被明确拦截的高分/冷门项）
      const interesting =
        item.tier === 2 &&
        (item.personalEvidence?.games > 0 ||
          item.trioEvidence?.reliable ||
          lowPickBlocked ||
          draftGapFromT1Best <= c.maxCrossTierGapElo + 4);
      if (interesting || (item.tier === 3 && item.personalEvidence?.reliable && item.trioEvidence?.reliable)) {
        audit.push({
          championKey: item.championKey,
          zhName: item.zhName,
          originalTier: item.tier,
          originalTierLabel: item.tierLabel,
          draftGapFromT1BestElo: draftGapFromT1Best,
          personalReliable: Boolean(item.personalEvidence?.reliable),
          trioReliable: Boolean(item.trioEvidence?.reliable),
          combinedBonus,
          netOverT1Lead,
          promoted: false,
          rejectedReason,
          detail: rejectedDetail,
        });
      }
      continue;
    }

    const promo = {
      promoted: true,
      fromTier: 2,
      originalTierLabel: 'T2',
      toRank: 1,
      challengedT1ChampionKey: pureT1Leader.championKey,
      challengedT1ZhName: pureT1Leader.zhName,
      draftGapFromT1BestElo: draftGapFromT1Best,
      draftGapFromT1LeadElo: draftGapFromT1Lead,
      maxAllowedGapElo: c.maxCrossTierGapElo,
      personalScore: item.personalEvidence.score,
      trioScore: item.trioEvidence.score,
      combinedBonus,
      netOverT1Lead,
      personalSummary: item.personalEvidence.summaryText,
      trioSummary: item.trioEvidence.summaryText,
      reason: `保留原始 T2（距 T1 纯阵容差 ${draftGapFromT1Best} Elo ≤ ${c.maxCrossTierGapElo}）；个人 ${item.personalEvidence.summaryText} + ${item.trioEvidence.summaryText}`,
    };
    challengers.push({ item, promo });
  }

  challengers.sort(
    (a, b) =>
      b.promo.netOverT1Lead - a.promo.netOverT1Lead ||
      a.promo.draftGapFromT1BestElo - b.promo.draftGapFromT1BestElo ||
      String(a.item.championKey).localeCompare(String(b.item.championKey)),
  );

  let ordered = [...candidates];
  let crossTierPromotion = null;
  if (challengers.length > 0) {
    const winner = challengers[0];
    crossTierPromotion = winner.promo;
    ordered = [
      { ...winner.item, crossTierPromotion: winner.promo },
      ...candidates.filter((x) => x.championKey !== winner.item.championKey),
    ];
    audit.unshift({
      championKey: winner.item.championKey,
      zhName: winner.item.zhName,
      originalTier: 2,
      originalTierLabel: 'T2',
      draftGapFromT1BestElo: winner.promo.draftGapFromT1BestElo,
      personalReliable: true,
      trioReliable: true,
      combinedBonus: winner.promo.combinedBonus,
      netOverT1Lead: winner.promo.netOverT1Lead,
      promoted: true,
      rejectedReason: null,
      detail: winner.promo.reason,
    });
  }

  return {
    ordered,
    pureT1Leader,
    crossTierPromotion,
    audit: audit.slice(0, c.maxAuditEntries),
  };
}

/**
 * 生成一句话三人执行方案：谁先动、谁接应、需要什么条件
 */
export function buildTrioExecutionPlan({ triad, trioSlots = [], enemyMap = new Map(), dataset = null }) {
  const safeTriad = triad || { id: 'custom', label: '三人联动', style: '围绕核心先手与高协同组合联动' };
  const slotByRole = new Map(trioSlots.map((s) => [s.role, s]));
  const nameOf = (role) => {
    const s = slotByRole.get(role);
    if (!s) return ROLE_LABELS[role] || '队友';
    const zh = s.championZhName || (s.championId ? getChampZhName(dataset, s.championId) : '');
    const state = s.locked ? '' : s.isRecommended ? '(推荐)' : '(池)';
    return `${ROLE_LABELS[role]}${zh ? zh : ''}${state}`;
  };
  const archOf = (role) => {
    const s = slotByRole.get(role);
    if (!s?.championId) return null;
    return resolveChampionArchetype(Number(s.championId), role)?.archetype || null;
  };
  const enemyHasTank = Array.from(enemyMap?.values?.() || []).some((k) => {
    const a = resolveChampionArchetype(Number(k), null)?.archetype;
    return a === 'tank';
  });

  let initiator = '';
  let followup = '';
  let condition = '';

  if (safeTriad.id === 'top_jg_mid') {
    const jgArch = archOf(1);
    const midArch = archOf(2);
    const topArch = archOf(0);
    initiator = `${nameOf(1)}与${nameOf(2)}中野先动`;
    followup = `${nameOf(0)}接应控上半区`;
    if (jgArch === 'assassin' || midArch === 'assassin') {
      condition = '需要抢先推中线拿河蟹视野，前十分钟抓边或入侵上半区';
    } else if (topArch === 'tank' || topArch === 'fighter') {
      condition = '需要上路控好兵线或留 TP，等中野抢下河道视野后同步包夹先锋';
    } else {
      condition = enemyHasTank
        ? '需要中路先推线支援、打野控节奏，拉扯消耗敌方前排后收割'
        : '需要中野保持同步动向与河道视野，避免单走被敌方先手抓单';
    }
  } else if (safeTriad.id === 'jg_bot_sup') {
    const jgArch = archOf(1);
    const supArch = archOf(4);
    initiator =
      supArch === 'tank'
        ? `${nameOf(4)}与${nameOf(1)}野辅先手开团`
        : `${nameOf(1)}与${nameOf(4)}野辅联动游走`;
    followup = `${nameOf(3)}安全发育并补足输出`;
    if (supArch === 'enchanter') {
      condition = '需要下路稳住兵线防越塔，打野保下半区反蹲控小龙，等 ADC 两件套成型';
    } else if (jgArch === 'tank') {
      condition = '需要下路提前做三角草/龙坑视野，等野辅先手留人后再进场跟伤害';
    } else {
      condition = '需要野辅提前控好小龙视野与河道线权，保障下路不被强开断节奏';
    }
  } else if (safeTriad.id === 'mid_bot_sup') {
    const midArch = archOf(2);
    const supArch = archOf(4);
    initiator =
      midArch === 'assassin' || midArch === 'mage'
        ? `${nameOf(2)}推线游走支援`
        : `${nameOf(2)}与${nameOf(4)}联动带节奏`;
    followup = `${nameOf(3)}与${nameOf(4)}下路接应`;
    if (supArch === 'tank') {
      condition = '需要中路先拿线权掩护下路，辅助提前留控制接应四包二与控龙';
    } else {
      condition = '需要中路留意兵线与河道视野，下路避免无视野压线，等支援到场再接团';
    }
  } else {
    const sorted = [...trioSlots].sort((a, b) => a.role - b.role);
    const lead = sorted[0];
    const follow = sorted.slice(1);
    initiator = `${lead ? nameOf(lead.role) : '核心位'}先手带动节奏`;
    followup = follow.map((s) => nameOf(s.role)).join('与') + '接应';
    condition = '需要同步视野与兵线时机，先形成局部人数优势再开小规模团';
  }

  return {
    triadId: safeTriad.id,
    triadLabel: safeTriad.label,
    initiator,
    followup,
    condition,
    oneLiner: `${initiator}，${followup}；${condition}。`,
  };
}

function resolveTrioActionTurn(trioSeats, actionGroups) {
  const pending = trioSeats.filter((s) => !s.locked);
  if (pending.length === 0) return { phase: 'complete', seats: [] };

  const groups = (Array.isArray(actionGroups) ? actionGroups : []).map((group) => {
    const picks = (Array.isArray(group) ? group : []).filter(
      (a) => a && a.type === 'pick' && !a.completed && a.actorCellId != null,
    );
    const seats = pending.filter((s) => picks.some((a) => a.actorCellId === s.cellId));
    return {
      seats,
      active: picks.some((a) => a.isInProgress),
      turnIdx: picks[0]?.turnIdx ?? null,
    };
  });

  const targetGroup = groups.find((g) => g.active && g.seats.length > 0) || groups.find((g) => g.seats.length > 0);
  if (targetGroup) {
    const ordered = [...targetGroup.seats].sort((a, b) => a.role - b.role);
    return {
      phase: targetGroup.active ? 'active' : 'preview',
      turnIdx: targetGroup.turnIdx,
      // 仅当 actionGroups 明确把两人放进同一未完成行动组时才返回双人同轮
      seats: ordered.length >= 2 ? ordered.slice(0, 2) : ordered.slice(0, 1),
    };
  }

  // 无 actionGroups 信息时绝不臆测双人同轮，仅返回分路靠前的单个待选席位
  return {
    phase: 'preview',
    turnIdx: null,
    seats: [[...pending].sort((a, b) => a.role - b.role)[0]],
  };
}

function briefCandidate(c) {
  if (!c) return null;
  return {
    championKey: c.championKey,
    zhName: c.zhName,
    tier: c.tier,
    tierLabel: c.tierLabel,
    draftOnlyWinrate: round2(c.fullDraftWinrate * 100),
    draftDeltaRating: round2(c.draftDeltaRating),
    niche: Boolean(c.niche),
    lowPick: Number(c.lanePickShare || 0) < DEFAULT_TIER_CONFIG.lowPickShare,
    topTierEligible: c.topTierEligible !== false,
    personalReliable: Boolean(c.personalEvidence?.reliable),
    personalScore: round2(c.personalEvidence?.score || 0),
    personalSummary: c.personalEvidence?.summaryText || '熟练度未知',
    trioReliable: Boolean(c.trioEvidence?.reliable),
    trioScore: round2(c.trioEvidence?.score || 0),
    trioSummary: c.trioEvidence?.summaryText || '',
    damageFillTag: c.damageFillTag || null,
    crossTierPromotion: c.crossTierPromotion || null,
  };
}

function evaluateSoloSeat({
  seat,
  trioSeats,
  board,
  triad,
  dataset,
  cnStats,
  enemyPred,
  bansSet,
  pickedSet,
  priorGames,
  cfg,
  excludeRoles = new Set(),
}) {
  const myRole = seat.role;
  const allyMapWithoutSelf = new Map();
  for (const p of board.myTeam || []) {
    if (!p || !isValidRole(p.role) || p.role === myRole) continue;
    if (excludeRoles.has(p.role)) continue;
    if (p.locked && p.championId > 0) {
      allyMapWithoutSelf.set(p.role, String(p.championId));
    }
  }
  const enemyMap = enemyPred.bestComp;
  const enemyWeightedComps = enemyPred.weightedComps;
  const currentDraft = analyzeDraftWeighted(dataset, allyMapWithoutSelf, enemyWeightedComps, {
    riskLevel: cfg.riskLevel,
    cnStats,
  });
  const teamDamage = computeTeamDamageDistribution(dataset, allyMapWithoutSelf);
  const unavailable = new Set([...bansSet, ...pickedSet]);
  const laneOpponents = getLaneOpponentShares(dataset, myRole, { cnStats, unavailable });
  const openProbability = getOpenLaneProbability(myRole, enemyWeightedComps);
  const laneTotals = getLaneTotals(dataset, myRole, cnStats);

  const trioPartners = trioSeats
    .filter((s) => s.accountId !== seat.accountId && !excludeRoles.has(s.role))
    .map((s) => ({
      accountId: s.accountId,
      role: s.role,
      label: s.label,
      summary: s.summary,
      lockedChampionId: s.locked ? s.championId : 0,
    }));

  const raw = [];
  for (const champ of Object.values(dataset.champions || {})) {
    const key = String(champ.key);
    if (bansSet.has(key) || pickedSet.has(key)) continue;

    const sampleCheck = isEligibleRoleCandidate(champ, myRole, {
      minRoleGames: cfg.minRoleGames,
      minRoleShare: cfg.minRoleShare,
      minLanePickShare: cfg.minLanePickShare,
      laneTotals,
      cnStats,
      includeNiche: false,
    });
    if (!sampleCheck.eligible) continue;

    const evalRes = evaluateCandidateForRole(dataset, {
      myRole,
      allyMapWithoutSelf,
      enemyMap,
      enemyWeightedComps,
      candidateKey: key,
      config: { riskLevel: cfg.riskLevel, cnStats },
      baseDraftRating: currentDraft.totalRating,
    });
    const dmgInfo = classifyChampionDamage(dataset, key, myRole);
    const dmgBonus = computeDamageBalanceBonus({ teamDamage, candidateDmgInfo: dmgInfo, myRole, enemyMap });
    const blindRisk =
      openProbability > 0
        ? computeBlindRisk(dataset, { role: myRole, candidateKey: key, opponents: laneOpponents, openProbability, priorGames })
        : null;

    const personalEvidence = evaluatePersonalMasteryEvidence(seat.summary, myRole, Number(key), cfg);
    const trioEvidence = evaluateTrioLinkageEvidence({
      dataset,
      triad,
      activeRole: myRole,
      candidateKey: key,
      trioPartners,
      unavailable,
      priorGames,
      cfg,
    });

    let damageFillTag = null;
    if (teamDamage.imbalance === 'need_ap' && dmgInfo.magicPct >= 50) damageFillTag = '补 AP';
    else if (teamDamage.imbalance === 'need_ad' && dmgInfo.physicalPct >= 50) damageFillTag = '补 AD';

    raw.push({
      championKey: key,
      zhName: champ.zhName || champ.name || key,
      role: myRole,
      roleLabel: ROLE_LABELS[myRole],
      roleShare: sampleCheck.roleShare,
      niche: sampleCheck.niche,
      lanePickShare: sampleCheck.lanePickShare,
      matchupRating: evalRes.matchupRating,
      duoRating: evalRes.duoRating,
      draftDeltaRating: evalRes.draftDeltaRating,
      fullDraftTotalRating: evalRes.fullDraftResult.totalRating,
      fullDraftWinrate: evalRes.fullDraftResult.winrate,
      fullGames30d: evalRes.fullGames30d,
      damageFillTag,
      rawDamageBalanceRating: dmgBonus,
      rawPersonalRating: personalEvidence.score,
      rawPartyRating: trioEvidence.score,
      rawBlindRiskRating: blindRisk?.rating || 0,
      rawFutureRating: 0,
      personalEvidence,
      trioEvidence,
    });
  }

  const ranked = rankCandidatesWithTiers(raw, {
    tierGapElo: cfg.tierGapElo,
    auxCapElo: cfg.auxCapElo,
  });
  const bounded = evaluateBoundedCrossTier(ranked, cfg);

  return {
    seat,
    allies: allyMapWithoutSelf,
    ranked,
    ordered: bounded.ordered,
    pureT1Leader: bounded.pureT1Leader,
    crossTierPromotion: bounded.crossTierPromotion,
    audit: bounded.audit,
  };
}

function pairDamageBonusOnce(dataset, allies, roleA, left, roleB, right) {
  const l = left.rawDamageBalanceRating || 0;
  const r = right.rawDamageBalanceRating || 0;
  if (!l && !r) return 0;
  const team = new Map(allies);
  team.set(roleA, left.championKey);
  team.set(roleB, right.championKey);
  const after = computeTeamDamageDistribution(dataset, team);
  if (after.imbalance === 'balanced') return Math.max(0, l, r);
  return Math.min(0, l, r);
}

function selectPairPool(ranked, limit) {
  const top = ranked.slice(0, limit);
  const seen = new Set(top.map((x) => x.championKey));
  // 额外纳入具备可靠个人熟练的非冷门 T2 候选，避免在双人枚举前被过早截断
  for (const c of ranked) {
    if (seen.has(c.championKey)) continue;
    if (
      c.tier === 2 &&
      c.topTierEligible !== false &&
      !c.niche &&
      c.lanePickShare >= DEFAULT_TIER_CONFIG.lowPickShare &&
      c.personalEvidence?.reliable
    ) {
      top.push(c);
      seen.add(c.championKey);
      if (top.length >= limit + 6) break;
    }
  }
  return top;
}

function evaluateTrioSimultaneousPair(dataset, leftRes, rightRes, { triad, trioSeats, enemyMap, priorGames, cfg }) {
  const leftRole = leftRes.seat.role;
  const rightRole = rightRes.seat.role;
  const leftPool = selectPairPool(leftRes.ranked, cfg.pairEvalLimit);
  const rightPool = selectPairPool(rightRes.ranked, cfg.pairEvalLimit);
  if (leftPool.length === 0 || rightPool.length === 0) {
    return { mode: 'unavailable', combinations: [], sides: [], crossTierPromotion: null };
  }

  const collision = leftRes.ordered[0]?.championKey === rightRes.ordered[0]?.championKey;
  const lockedThird = trioSeats.find(
    (s) => s.locked && s.championId > 0 && s.role !== leftRole && s.role !== rightRole,
  );
  const thirdKey = lockedThird ? String(lockedThird.championId) : null;
  const pairs = [];
  let baseline = null;

  const isLowPickProtected = (c) =>
    c.topTierEligible === false ||
    Boolean(c.niche) ||
    !(Number(c.lanePickShare || 0) >= DEFAULT_TIER_CONFIG.lowPickShare);

  for (const left of leftPool) {
    for (const right of rightPool) {
      if (left.championKey === right.championKey) continue;
      const link = computeDuoPair(dataset, leftRole, left.championKey, rightRole, right.championKey, priorGames);
      const qualifies = (c, syn) =>
        c.lanePickShare >= DEFAULT_TIER_CONFIG.lowPickShare ||
        c.matchupRating + c.duoRating + syn >= DEFAULT_TIER_CONFIG.minInteractionElo;

      const thirdSyn = thirdKey
        ? computeDuoPair(dataset, leftRole, left.championKey, lockedThird.role, thirdKey, priorGames).rating +
          computeDuoPair(dataset, rightRole, right.championKey, lockedThird.role, thirdKey, priorGames).rating
        : 0;

      const pairScore = link.rating + thirdSyn * 0.5;
      const pairObj = {
        championKey: `${left.championKey}/${right.championKey}`,
        zhName: `${left.zhName} + ${right.zhName}`,
        left,
        right,
        link,
        draftDeltaRating: left.draftDeltaRating + right.draftDeltaRating + link.rating,
        pairEligible: qualifies(left, link.rating) && qualifies(right, link.rating),
        niche: Boolean(left.niche || right.niche),
        lanePickShare: Math.min(left.lanePickShare || 0, right.lanePickShare || 0),
        rawPersonalRating: left.rawPersonalRating + right.rawPersonalRating,
        rawDamageBalanceRating: pairDamageBonusOnce(dataset, leftRes.allies, leftRole, left, rightRole, right),
        rawPartyRating: pairScore,
        rawBlindRiskRating: (left.rawBlindRiskRating || 0) + (right.rawBlindRiskRating || 0),
        rawFutureRating: 0,
        personalEvidence: {
          reliable: Boolean(left.personalEvidence?.reliable && right.personalEvidence?.reliable),
          score: round2((left.personalEvidence?.score || 0) + (right.personalEvidence?.score || 0)),
          summaryText: `${ROLE_LABELS[leftRole]} ${left.personalEvidence?.summaryText || ''} / ${ROLE_LABELS[rightRole]} ${right.personalEvidence?.summaryText || ''}`,
          failReasons: [
            ...(left.personalEvidence?.reliable ? [] : [`${ROLE_LABELS[leftRole]}个人依据不足`]),
            ...(right.personalEvidence?.reliable ? [] : [`${ROLE_LABELS[rightRole]}个人依据不足`]),
          ],
        },
        trioEvidence: {
          reliable:
            link.games >= cfg.minTrioPairGames &&
            link.rating >= 2.0 &&
            !isLowPickProtected(left) &&
            !isLowPickProtected(right),
          score: round2(pairScore),
          summaryText: `双人协同 ${link.rating >= 0 ? '+' : ''}${round2(link.rating)} Elo（${Math.round(link.games)}局）`,
          failReasons:
            link.games < cfg.minTrioPairGames || link.rating < 2.0
              ? [`双人协同未达标(${round2(link.rating)} Elo / ${Math.round(link.games)}局)`]
              : [],
        },
        hasBelowT2Side: left.tier > 2 || right.tier > 2,
      };

      const soloChoice = collision
        ? (left === leftRes.ranked[0] && right === rightRes.ranked[1]) ||
          (left === leftRes.ranked[1] && right === rightRes.ranked[0])
        : left === leftRes.ranked[0] && right === rightRes.ranked[0];
      if (
        soloChoice &&
        (!baseline ||
          left.draftDeltaRating + right.draftDeltaRating >
            baseline.left.draftDeltaRating + baseline.right.draftDeltaRating)
      ) {
        baseline = pairObj;
      }
      pairs.push(pairObj);
    }
  }

  if (pairs.length === 0) {
    return { mode: 'unavailable', combinations: [], sides: [], crossTierPromotion: null };
  }
  const rankedPairs = rankCandidatesWithTiers(pairs, {
    tierGapElo: cfg.tierGapElo,
    auxCapElo: cfg.auxCapElo,
  });

  // 对双人组合也严格执行有限跨层规则（禁止含 T3+ 或冷门受限英雄越至首位）
  const eligiblePairs = rankedPairs.map((p) =>
    p.hasBelowT2Side ? { ...p, tier: Math.max(p.tier, 3), tierLabel: `T${Math.max(p.tier, 3)}` } : p,
  );
  const bounded = evaluateBoundedCrossTier(eligiblePairs, {
    ...cfg,
    maxCrossTierGapElo: cfg.maxCrossTierGapElo,
  });
  const best = bounded.ordered[0];
  const basePair = baseline || rankedPairs[0];

  const draftGain = round2(best.draftDeltaRating - basePair.draftDeltaRating);
  const synergyGain = round2(best.link.rating - basePair.link.rating);
  const gain = Math.max(0, Math.min(draftGain, synergyGain));
  const mode = displayMode(gain);
  const selected = mode === 'joint' || bounded.crossTierPromotion ? best : basePair;

  // 若未采纳跨层组合，不误报跨层标记
  const activePromotion = selected === best ? bounded.crossTierPromotion : null;
  void triad;
  void enemyMap;

  const sideResults = [leftRes, rightRes].map((res, idx) => {
    const pick = idx === 0 ? selected.left : selected.right;
    const otherPick = idx === 0 ? selected.right : selected.left;
    const alts = res.ordered
      .filter((c) => c.championKey !== pick.championKey && c.championKey !== otherPick.championKey)
      .slice(0, 2)
      .map(briefCandidate);
    return {
      accountId: res.seat.accountId,
      label: res.seat.label,
      role: res.seat.role,
      roleLabel: ROLE_LABELS[res.seat.role],
      pick: briefCandidate(pick),
      alternatives: alts,
    };
  });

  return {
    mode: activePromotion ? 'joint' : mode,
    gain,
    draftGain,
    synergyGain,
    count: pairs.length,
    crossTierPromotion: activePromotion,
    sides: sideResults,
    combinations: bounded.ordered.slice(0, 3).map((p) => ({
      tier: p.tier,
      tierLabel: p.tierLabel,
      left: { championKey: p.left.championKey, zhName: p.left.zhName, tier: p.left.tier },
      right: { championKey: p.right.championKey, zhName: p.right.zhName, tier: p.right.tier },
      synergy: round2(p.link.rating),
      games: Math.round(p.link.games),
      draftDelta: round2(p.draftDeltaRating),
    })),
  };
}

/**
 * 计算当前选人盘面下的三人统一英雄推荐、有限跨层审计与一句话执行方案
 */
export function computeTrioDraftPlan({
  members = [],
  board = null,
  dataset = null,
  cnStats = null,
  config = {},
} = {}) {
  const cfg = { ...DEFAULT_TRIO_DRAFT_CONFIG, ...(config || {}) };
  if (!dataset?.champions) {
    return { status: 'unavailable', message: '缺少阵容数据集，暂无法生成三人推荐' };
  }
  if (!Array.isArray(members) || members.length !== 3) {
    return { status: 'unavailable', message: '需要三名互信成员才能启用三人英雄推荐' };
  }
  if (!board || !Array.isArray(board.myTeam)) {
    return { status: 'waiting_bp', message: '等待进入选人阶段' };
  }
  if (!isRoleAssignedQueue(board.queueId, board.benchEnabled)) {
    return { status: 'unsupported_queue', message: '当前模式无固定五路位置，跳过三人分路推荐' };
  }

  // 将 3 位互信成员绑定到本局实际选人席位
  const trioSeats = [];
  const usedRoles = new Set();
  for (const m of members) {
    const slot = board.myTeam.find(
      (p) => p && p.memberHash && m.memberHash && p.memberHash === m.memberHash,
    );
    if (!slot || !isValidRole(slot.role) || usedRoles.has(slot.role)) {
      return {
        status: 'waiting_roles',
        message: '三人实际分路尚未完全确认，暂沿用各机个人推荐',
      };
    }
    usedRoles.add(slot.role);
    trioSeats.push({
      accountId: m.accountId,
      memberHash: m.memberHash,
      label: m.label || m.accountId.slice(-6),
      summary: m.summary,
      cellId: slot.cellId ?? null,
      role: slot.role,
      roleLabel: ROLE_LABELS[slot.role],
      championId: Number(slot.championId || 0),
      locked: Boolean(slot.locked && Number(slot.championId || 0) > 0),
    });
  }
  trioSeats.sort((a, b) => a.role - b.role);

  const triad = resolveTrioTriad(trioSeats.map((s) => s.role));
  const priorGames = PRIOR_GAMES_BY_RISK_LEVEL[cfg.riskLevel] ?? PRIOR_GAMES_BY_RISK_LEVEL.medium;

  const bansSet = new Set(
    (Array.isArray(board.bans) ? board.bans : []).filter((id) => Number(id) > 0).map(String),
  );
  const pickedSet = new Set();
  for (const p of board.myTeam || []) {
    if (p?.locked && Number(p.championId || 0) > 0) pickedSet.add(String(p.championId));
  }
  for (const p of board.theirTeam || []) {
    if (p?.locked && Number(p.championId || 0) > 0) pickedSet.add(String(p.championId));
  }

  const enemyPicks = (Array.isArray(board.theirTeam) ? board.theirTeam : [])
    .filter((p) => p && Number(p.championId || 0) > 0 && p.locked !== false)
    .map((p) => ({
      championKey: String(p.championId),
      role: isValidRole(p.role) ? p.role : undefined,
    }));
  const enemyPred = predictTeamRoles(dataset, enemyPicks, { cnStats });
  const enemyMap = enemyPred.bestComp;

  const turn = resolveTrioActionTurn(trioSeats, board.actionGroups);

  // 三人已全部锁定：直接基于真实锁定英雄生成最终一句话执行方案
  if (turn.phase === 'complete') {
    const finalSlots = trioSeats.map((s) => ({
      role: s.role,
      roleLabel: s.roleLabel,
      label: s.label,
      championId: s.championId,
      championZhName: getChampZhName(dataset, s.championId),
      locked: true,
      isRecommended: false,
    }));
    const executionPlan = buildTrioExecutionPlan({
      triad,
      trioSlots: finalSlots,
      enemyMap,
      dataset,
    });
    return {
      status: 'complete',
      phase: 'complete',
      triad,
      turnMode: 'complete',
      activeSeats: [],
      primary: null,
      pureT1Leader: null,
      alternatives: [],
      crossTierPromotion: null,
      crossTierAudit: [],
      simultaneousPair: null,
      lockedPicks: finalSlots,
      executionPlan,
      configSnapshot: {
        maxCrossTierGapElo: cfg.maxCrossTierGapElo,
        tierGapElo: cfg.tierGapElo,
      },
    };
  }

  const makeSlotWithRecs = (recByRole) =>
    trioSeats.map((s) => {
      if (s.locked) {
        return {
          role: s.role,
          roleLabel: s.roleLabel,
          label: s.label,
          championId: s.championId,
          championZhName: getChampZhName(dataset, s.championId),
          locked: true,
          isRecommended: false,
        };
      }
      const rec = recByRole.get(s.role);
      if (rec) {
        return {
          role: s.role,
          roleLabel: s.roleLabel,
          label: s.label,
          championId: Number(rec.championKey),
          championZhName: rec.zhName,
          locked: false,
          isRecommended: true,
        };
      }
      const topPool = getRoleEntry(s.summary, s.role)?.topChampions?.[0];
      return {
        role: s.role,
        roleLabel: s.roleLabel,
        label: s.label,
        championId: Number(topPool?.championId || 0),
        championZhName: topPool?.zhName || (topPool?.championId ? getChampZhName(dataset, topPool.championId) : ''),
        locked: false,
        isRecommended: false,
      };
    });

  // 双人同轮出手
  if (turn.seats.length === 2) {
    const [seatA, seatB] = turn.seats;
    const sharedExclude = new Set([seatA.role, seatB.role]);
    const resA = evaluateSoloSeat({
      seat: seatA,
      trioSeats,
      board,
      triad,
      dataset,
      cnStats,
      enemyPred,
      bansSet,
      pickedSet,
      priorGames,
      cfg,
      excludeRoles: sharedExclude,
    });
    const resB = evaluateSoloSeat({
      seat: seatB,
      trioSeats,
      board,
      triad,
      dataset,
      cnStats,
      enemyPred,
      bansSet,
      pickedSet,
      priorGames,
      cfg,
      excludeRoles: sharedExclude,
    });
    const simPair = evaluateTrioSimultaneousPair(dataset, resA, resB, {
      triad,
      trioSeats,
      enemyMap,
      priorGames,
      cfg,
    });
    const recByRole = new Map();
    for (const side of simPair.sides || []) {
      if (side.pick) recByRole.set(side.role, side.pick);
    }
    const executionPlan = buildTrioExecutionPlan({
      triad,
      trioSlots: makeSlotWithRecs(recByRole),
      enemyMap,
      dataset,
    });

    return {
      status: 'ready',
      phase: turn.phase,
      turnIdx: turn.turnIdx,
      triad,
      turnMode: 'simultaneous_pair',
      activeSeats: turn.seats.map((s) => ({
        accountId: s.accountId,
        label: s.label,
        role: s.role,
        roleLabel: s.roleLabel,
      })),
      primary: null,
      pureT1Leader: null,
      alternatives: [],
      crossTierPromotion: simPair.crossTierPromotion || null,
      crossTierAudit: [...resA.audit.slice(0, 3), ...resB.audit.slice(0, 3)],
      simultaneousPair: simPair,
      lockedPicks: trioSeats
        .filter((s) => s.locked)
        .map((s) => ({
          role: s.role,
          roleLabel: s.roleLabel,
          label: s.label,
          championId: s.championId,
          championZhName: getChampZhName(dataset, s.championId),
          locked: true,
        })),
      executionPlan,
      configSnapshot: {
        maxCrossTierGapElo: cfg.maxCrossTierGapElo,
        tierGapElo: cfg.tierGapElo,
      },
    };
  }

  // 单人出手
  const activeSeat = turn.seats[0];
  const soloRes = evaluateSoloSeat({
    seat: activeSeat,
    trioSeats,
    board,
    triad,
    dataset,
    cnStats,
    enemyPred,
    bansSet,
    pickedSet,
    priorGames,
    cfg,
  });

  const primary = briefCandidate(soloRes.ordered[0]);
  const pureT1Leader = briefCandidate(soloRes.pureT1Leader);
  const alternatives = soloRes.ordered.slice(1, 4).map(briefCandidate);
  const recByRole = new Map();
  if (primary) recByRole.set(activeSeat.role, primary);
  const executionPlan = buildTrioExecutionPlan({
    triad,
    trioSlots: makeSlotWithRecs(recByRole),
    enemyMap,
    dataset,
  });

  return {
    status: 'ready',
    phase: turn.phase,
    turnIdx: turn.turnIdx,
    triad,
    turnMode: 'solo',
    activeSeats: [
      {
        accountId: activeSeat.accountId,
        label: activeSeat.label,
        role: activeSeat.role,
        roleLabel: activeSeat.roleLabel,
      },
    ],
    primary,
    pureT1Leader,
    alternatives,
    crossTierPromotion: soloRes.crossTierPromotion || null,
    crossTierAudit: soloRes.audit,
    simultaneousPair: null,
    lockedPicks: trioSeats
      .filter((s) => s.locked)
      .map((s) => ({
        role: s.role,
        roleLabel: s.roleLabel,
        label: s.label,
        championId: s.championId,
        championZhName: getChampZhName(dataset, s.championId),
        locked: true,
      })),
    executionPlan,
    configSnapshot: {
      maxCrossTierGapElo: cfg.maxCrossTierGapElo,
      tierGapElo: cfg.tierGapElo,
    },
  };
}
