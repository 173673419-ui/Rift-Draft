/**
 * 纯阵容评分回放基准（v0.9.0）
 * - 纯本地计算、零网络、无 PII
 * - 对照 pureDraft / tiered (v0.9.0) / legacyAdditive 与 flexWeighted vs bestCompOnly
 * - 验证层内重排不跨层，另记相对全量纯阵容首选的实际损失
 */

import {
  DEFAULT_CANDIDATE_FILTER,
  DEFAULT_TIER_CONFIG,
  ROLES,
  analyzeDraftWeighted,
  assignDraftTiers,
  computeDuoPair,
  evaluateCandidateForRole,
  isEligibleRoleCandidate,
  getLaneTotals,
  predictTeamRoles,
  ratingToWinrate,
} from './draft-engine.mjs';
import { TRUSTED_POOL_LIMIT, buildRolePool, getTrustedPool } from './party-pool.mjs';
import { computeRecommendations } from '../server.mjs';

function round3(n) {
  return Math.round(Number(n || 0) * 1000) / 1000;
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

/**
 * 20 个覆盖 5 路、先手/中盘/后手、摇摆位、伤害失衡与 Ban 位的确定性基准场景
 */
export function buildDefaultReplayScenarios() {
  return [
    {
      name: 'first-pick-top',
      myRole: 0,
      myTeam: [],
      theirTeam: [],
      bans: [122, 266],
    },
    {
      name: 'first-pick-jungle',
      myRole: 1,
      myTeam: [],
      theirTeam: [],
      bans: [64, 120],
    },
    {
      name: 'first-pick-mid',
      myRole: 2,
      myTeam: [],
      theirTeam: [],
      bans: [157, 238],
    },
    {
      name: 'first-pick-adc',
      myRole: 3,
      myTeam: [],
      theirTeam: [],
      bans: [145, 222],
    },
    {
      name: 'first-pick-sup',
      myRole: 4,
      myTeam: [],
      theirTeam: [],
      bans: [111, 89],
    },
    {
      name: 'mid-top-vs-flex-sion-cho',
      myRole: 0,
      myTeam: [
        { role: 1, championId: 64, locked: true },
        { role: 2, championId: 61, locked: true },
      ],
      theirTeam: [
        { role: null, championId: 14, locked: true }, // 赛恩 上/野摇摆
        { role: null, championId: 31, locked: true }, // 大虫子 野/上摇摆
      ],
      bans: [82],
    },
    {
      name: 'top-need-ap-vs-tanks',
      myRole: 0,
      myTeam: [
        { role: 1, championId: 120, locked: true },
        { role: 2, championId: 238, locked: true },
        { role: 3, championId: 222, locked: true },
      ],
      theirTeam: [
        { role: 0, championId: 54, locked: true },
        { role: 1, championId: 33, locked: true },
        { role: 2, championId: 112, locked: true },
      ],
      bans: [],
    },
    {
      name: 'top-vs-flex-vlad-ww',
      myRole: 0,
      myTeam: [{ role: 1, championId: 59, locked: true }],
      theirTeam: [
        { role: null, championId: 8, locked: true }, // 吸血鬼 中/上摇摆
        { role: null, championId: 19, locked: true }, // 狼人 野/上摇摆
        { role: 3, championId: 202, locked: true },
      ],
      bans: [266],
    },
    {
      name: 'jungle-vs-flex-karthus-amumu',
      myRole: 1,
      myTeam: [
        { role: 0, championId: 122, locked: true },
        { role: 2, championId: 61, locked: true },
      ],
      theirTeam: [
        { role: null, championId: 30, locked: true }, // 死歌 野/下摇摆
        { role: null, championId: 32, locked: true }, // 阿木木 野/辅摇摆
      ],
      bans: [104],
    },
    {
      name: 'jungle-need-ad-vs-galio',
      myRole: 1,
      myTeam: [
        { role: 0, championId: 82, locked: true },
        { role: 2, championId: 112, locked: true },
        { role: 4, championId: 902, locked: true },
      ],
      theirTeam: [
        { role: 2, championId: 3, locked: true },
        { role: 0, championId: 36, locked: true },
      ],
      bans: [],
    },
    {
      name: 'mid-late-counter-flex-galio',
      myRole: 2,
      myTeam: [
        { role: 0, championId: 122, locked: true },
        { role: 1, championId: 59, locked: true },
        { role: 3, championId: 222, locked: true },
        { role: 4, championId: 111, locked: true },
      ],
      theirTeam: [
        { role: null, championId: 3, locked: true }, // 加里奥 中/辅摇摆
        { role: 0, championId: 54, locked: true },
        { role: 1, championId: 64, locked: true },
        { role: 3, championId: 145, locked: true },
      ],
      bans: [157],
    },
    {
      name: 'mid-vs-flex-viktor-kayle',
      myRole: 2,
      myTeam: [
        { role: 0, championId: 266, locked: true },
        { role: 1, championId: 104, locked: true },
      ],
      theirTeam: [
        { role: null, championId: 13, locked: true }, // 瑞兹 中/上摇摆
        { role: null, championId: 10, locked: true }, // 天使 上/中摇摆
      ],
      bans: [82],
    },
    {
      name: 'mid-need-ap-late',
      myRole: 2,
      myTeam: [
        { role: 0, championId: 58, locked: true },
        { role: 1, championId: 64, locked: true },
        { role: 3, championId: 202, locked: true },
        { role: 4, championId: 89, locked: true },
      ],
      theirTeam: [
        { role: 0, championId: 516, locked: true },
        { role: 1, championId: 120, locked: true },
        { role: 3, championId: 145, locked: true },
        { role: 4, championId: 111, locked: true },
      ],
      bans: [],
    },
    {
      name: 'adc-mid-vs-flex-karthus',
      myRole: 3,
      myTeam: [{ role: 4, championId: 111, locked: true }],
      theirTeam: [
        { role: null, championId: 30, locked: true }, // 死歌 野/下摇摆
        { role: 4, championId: 89, locked: true },
      ],
      bans: [222],
    },
    {
      name: 'adc-late-balanced',
      myRole: 3,
      myTeam: [
        { role: 0, championId: 54, locked: true },
        { role: 1, championId: 64, locked: true },
        { role: 2, championId: 103, locked: true },
        { role: 4, championId: 902, locked: true },
      ],
      theirTeam: [
        { role: 0, championId: 266, locked: true },
        { role: 1, championId: 120, locked: true },
        { role: 2, championId: 61, locked: true },
        { role: 3, championId: 202, locked: true },
        { role: 4, championId: 412, locked: true },
      ],
      bans: [],
    },
    {
      name: 'sup-vs-flex-fiddle-galio',
      myRole: 4,
      myTeam: [{ role: 3, championId: 145, locked: true }],
      theirTeam: [
        { role: null, championId: 9, locked: true }, // 稻草人 野/辅摇摆
        { role: null, championId: 3, locked: true }, // 加里奥 中/辅摇摆
      ],
      bans: [111],
    },
    {
      name: 'sup-late-counter',
      myRole: 4,
      myTeam: [
        { role: 0, championId: 266, locked: true },
        { role: 1, championId: 104, locked: true },
        { role: 2, championId: 112, locked: true },
        { role: 3, championId: 222, locked: true },
      ],
      theirTeam: [
        { role: 0, championId: 82, locked: true },
        { role: 1, championId: 254, locked: true },
        { role: 2, championId: 157, locked: true },
        { role: 3, championId: 202, locked: true },
      ],
      bans: [89],
    },
    {
      name: 'top-triple-flex-enemy',
      myRole: 0,
      myTeam: [{ role: 2, championId: 103, locked: true }],
      theirTeam: [
        { role: null, championId: 14, locked: true },
        { role: null, championId: 8, locked: true },
        { role: null, championId: 32, locked: true },
      ],
      bans: [122, 266, 82],
    },
    {
      name: 'adc-need-ap-heavy',
      myRole: 3,
      myTeam: [
        { role: 0, championId: 122, locked: true },
        { role: 1, championId: 64, locked: true },
        { role: 2, championId: 238, locked: true },
        { role: 4, championId: 89, locked: true },
      ],
      theirTeam: [
        { role: 0, championId: 54, locked: true },
        { role: 1, championId: 33, locked: true },
      ],
      bans: [],
    },
    {
      name: 'sup-mid-flex-amumu',
      myRole: 4,
      myTeam: [
        { role: 0, championId: 516, locked: true },
        { role: 3, championId: 202, locked: true },
      ],
      theirTeam: [
        { role: null, championId: 32, locked: true }, // 阿木木 野/辅摇摆
        { role: 3, championId: 222, locked: true },
        { role: 2, championId: 112, locked: true },
      ],
      bans: [412],
    },
  ];
}

/**
 * 从脱敏本地战绩缓存提取历史回放场景（不含 gameId / hash / puuid）
 */
export function buildReplayScenariosFromMatches(matches, dataset, { maxScenarios = 40 } = {}) {
  if (!Array.isArray(matches) || !dataset?.champions) return [];
  const seen = new Set();
  const scenarios = [];

  for (const m of matches) {
    if (!m || m.remake) continue;
    if (m.queueId !== 420 && m.queueId !== 440) continue;
    const myRole = Number(m.role);
    if (!Number.isInteger(myRole) || myRole < 0 || myRole > 4) continue;

    const myTeam = [];
    const usedRoles = new Set([myRole]);
    const usedChamps = new Set();
    if (Array.isArray(m.allies)) {
      for (const a of m.allies) {
        const cid = Number(a?.c || 0);
        const ar = Number(a?.r);
        if (!cid || !dataset.champions[String(cid)]) continue;
        if (!Number.isInteger(ar) || ar < 0 || ar > 4 || usedRoles.has(ar)) continue;
        if (usedChamps.has(cid)) continue;
        usedRoles.add(ar);
        usedChamps.add(cid);
        myTeam.push({ role: ar, championId: cid, locked: true });
      }
    }

    const theirTeam = [];
    const oppId = Number(m.opponentChampionId || 0);
    if (oppId > 0 && dataset.champions[String(oppId)] && !usedChamps.has(oppId)) {
      // 不固定对位分路，以同时检验摇摆位加权效果
      theirTeam.push({ role: null, championId: oppId, locked: true });
    }
    if (myTeam.length === 0 && theirTeam.length === 0) continue;

    const allySig = myTeam
      .map((p) => `${p.role}:${p.championId}`)
      .sort()
      .join(',');
    const enemySig = theirTeam
      .map((p) => String(p.championId))
      .sort()
      .join(',');
    const sig = `${myRole}|${allySig}|${enemySig}`;
    if (seen.has(sig)) continue;
    seen.add(sig);

    const asOfMs = Number(m.gameCreation || 0) > 0 ? Number(m.gameCreation) : null;
    scenarios.push({
      name: `history-${scenarios.length + 1}-r${myRole}`,
      myRole,
      myTeam,
      theirTeam,
      bans: [],
      asOfMs,
    });
    if (scenarios.length >= maxScenarios) break;
  }

  return scenarios;
}

function summarizeRankComparison(pureSorted, candidateSorted, tierByKey, baseDraftRating = 0) {
  if (pureSorted.length === 0 || candidateSorted.length === 0) {
    return {
      top1Changed: false,
      draftLossElo: 0,
      draftLossWrPct: 0,
      top3Overlap: 0,
      crossTierViolations: 0,
    };
  }
  const pureTop = pureSorted[0];
  const candTop = candidateSorted[0];
  const top1Changed = candTop.championKey !== pureTop.championKey;
  const draftLossElo = Math.max(0, pureTop.draftDeltaRating - candTop.draftDeltaRating);
  const pureFull = Number.isFinite(pureTop.fullDraftRating)
    ? pureTop.fullDraftRating
    : baseDraftRating + pureTop.draftDeltaRating;
  const candFull = Number.isFinite(candTop.fullDraftRating)
    ? candTop.fullDraftRating
    : baseDraftRating + candTop.draftDeltaRating;
  const draftLossWrPct = Math.max(0, (ratingToWinrate(pureFull) - ratingToWinrate(candFull)) * 100);

  const pureTop3 = new Set(pureSorted.slice(0, 3).map((x) => x.championKey));
  const candTop3 = candidateSorted.slice(0, 3).map((x) => x.championKey);
  const top3Overlap = candTop3.filter((k) => pureTop3.has(k)).length / Math.max(1, Math.min(3, pureSorted.length));

  let crossTierViolations = 0;
  for (let i = 0; i < candidateSorted.length - 1; i += 1) {
    const tA = tierByKey.get(candidateSorted[i].championKey) ?? Infinity;
    const tB = tierByKey.get(candidateSorted[i + 1].championKey) ?? Infinity;
    if (tA > tB) {
      crossTierViolations += 1;
    }
  }

  return {
    top1Changed,
    draftLossElo,
    draftLossWrPct,
    top3Overlap,
    crossTierViolations,
  };
}

function countDatasetFilterCoverage(dataset, minRoleGames, minRoleShare, minLanePickShare, cnStats) {
  const champs = Object.values(dataset?.champions || {});
  const byRole = {};
  for (const r of ROLES) {
    let eligible = 0;
    const laneTotals = getLaneTotals(dataset, r, cnStats);
    for (const c of champs) {
      if (isEligibleRoleCandidate(c, r, { minRoleGames, minRoleShare, minLanePickShare, laneTotals, cnStats }).eligible) {
        eligible += 1;
      }
    }
    byRole[r] = eligible;
  }
  return byRole;
}

/**
 * 在指定数据集与场景集合上执行纯阵容分层回放基准
 */
export function runDraftReplayBenchmark({
  dataset,
  scenarios = buildDefaultReplayScenarios(),
  matches = [],
  masteryMap = new Map(),
  partyMembers = [],
  cnStats = null,
  dataSource = 'global',
  tierGapElo = DEFAULT_TIER_CONFIG.tierGapElo,
  auxCapElo = DEFAULT_TIER_CONFIG.auxCapElo,
  minRoleGames = DEFAULT_CANDIDATE_FILTER.minRoleGames,
  minRoleShare = DEFAULT_CANDIDATE_FILTER.minRoleShare,
  minLanePickShare = DEFAULT_CANDIDATE_FILTER.minLanePickShare,
  riskLevel = 'medium',
}) {
  const perScenario = [];
  let tieredTop1Changes = 0;
  let tieredLossSum = 0;
  let tieredLossMax = 0;
  let tieredWrLossSum = 0;
  let tieredWrLossMax = 0;
  let tieredTop3OverlapSum = 0;
  let tieredCrossViolations = 0;

  let legacyTop1Changes = 0;
  let legacyLossSum = 0;
  let legacyLossMax = 0;
  let legacyWrLossSum = 0;
  let legacyWrLossMax = 0;
  let legacyTop3OverlapSum = 0;
  let legacyCrossViolations = 0;

  let tier1SizeSum = 0;
  let flexScenarioCount = 0;
  let flexCompCountSum = 0;
  let flexTop1Changes = 0;
  let flexAbsDiffSum = 0;
  let flexAbsDiffCount = 0;
  let flexAbsDiffMax = 0;

  for (const sc of scenarios) {
    const hasAsOf = Number.isFinite(sc.asOfMs) && sc.asOfMs > 0;
    const scenarioMatches = hasAsOf
      ? matches.filter((m) => Number(m?.gameCreation || 0) > 0 && Number(m.gameCreation) < sc.asOfMs)
      : matches;
    const effectiveCnStats = dataSource === 'hybrid' && cnStats?.byRole ? cnStats : null;
    const res = computeRecommendations({
      dataset,
      matches: scenarioMatches,
      masteryMap,
      partyMembers,
      cnStats: effectiveCnStats,
      nowMs: hasAsOf ? sc.asOfMs : Date.now(),
      request: {
        myRole: sc.myRole,
        myTeam: sc.myTeam || [],
        theirTeam: sc.theirTeam || [],
        bans: sc.bans || [],
        mode: partyMembers.length > 0 ? 'live' : 'sim',
        dataSource: effectiveCnStats ? 'hybrid' : 'global',
        riskLevel,
        tierGapElo,
        auxCapElo,
        minRoleGames,
        minRoleShare,
        minLanePickShare,
        unbounded: true,
      },
    });
    if (!res.ok || res.recommendations.length === 0) continue;

    // 从同一合格候选集合上构造 pureDraft 与 legacyAdditive 对照（严格同口径）
    const recs = res.recommendations;
    const pureSorted = [...recs].sort(
      (a, b) =>
        b.draftDeltaRating - a.draftDeltaRating ||
        (b.fullGames30d || 0) - (a.fullGames30d || 0) ||
        String(a.championKey).localeCompare(String(b.championKey)),
    );
    // 使用服务端基于未舍入 draftDeltaRating 计算的权威 tier，避免 round2 展示舍入造成假性边界漂移
    const hasServerTiers = recs.every((x) => Number.isInteger(x.tier));
    const tierByKey = hasServerTiers
      ? new Map(recs.map((x) => [x.championKey, x.tier]))
      : new Map(assignDraftTiers(pureSorted, { tierGapElo }).map((x) => [x.championKey, x.tier]));
    const tier1Size = recs.filter((x) => tierByKey.get(x.championKey) === 1).length;
    tier1SizeSum += tier1Size;

    const legacySorted = [...recs].sort((a, b) => {
      const sA = a.draftDeltaRating + (a.personalRating || 0) + (a.damageBalanceRating || 0) + (a.partyRating || 0);
      const sB = b.draftDeltaRating + (b.personalRating || 0) + (b.damageBalanceRating || 0) + (b.partyRating || 0);
      return (
        sB - sA ||
        b.draftDeltaRating - a.draftDeltaRating ||
        String(a.championKey).localeCompare(String(b.championKey))
      );
    });

    const tieredCmp = summarizeRankComparison(pureSorted, recs, tierByKey, res.currentDraftRating || 0);
    const legacyCmp = summarizeRankComparison(pureSorted, legacySorted, tierByKey, res.currentDraftRating || 0);

    if (recs[0].gapFromTierTop > tierGapElo + 1e-6 ||
        recs.some(c => c.tier === 1 && !c.topTierEligible) ||
        (recs[0].tier !== 1 && recs.some(c => c.topTierEligible))) {
      tieredCrossViolations += 1;
    }

    if (tieredCmp.top1Changed) tieredTop1Changes += 1;
    tieredLossSum += tieredCmp.draftLossElo;
    tieredLossMax = Math.max(tieredLossMax, tieredCmp.draftLossElo);
    tieredWrLossSum += tieredCmp.draftLossWrPct;
    tieredWrLossMax = Math.max(tieredWrLossMax, tieredCmp.draftLossWrPct);
    tieredTop3OverlapSum += tieredCmp.top3Overlap;
    tieredCrossViolations += tieredCmp.crossTierViolations;

    if (legacyCmp.top1Changed) legacyTop1Changes += 1;
    legacyLossSum += legacyCmp.draftLossElo;
    legacyLossMax = Math.max(legacyLossMax, legacyCmp.draftLossElo);
    legacyWrLossSum += legacyCmp.draftLossWrPct;
    legacyWrLossMax = Math.max(legacyWrLossMax, legacyCmp.draftLossWrPct);
    legacyTop3OverlapSum += legacyCmp.top3Overlap;
    legacyCrossViolations += legacyCmp.crossTierViolations;

    // 摇摆位概率加权 vs 仅 bestComp 对照
    const enemyPicks = (sc.theirTeam || [])
      .filter((p) => p && Number(p.championId || 0) > 0)
      .map((p) => ({
        championKey: String(p.championId),
        role: typeof p.role === 'number' && p.role >= 0 && p.role <= 4 ? p.role : undefined,
      }));
    const enemyPred = predictTeamRoles(dataset, enemyPicks, { cnStats: effectiveCnStats });
    const hasFlex = enemyPred.weightedComps.length > 1;
    let flexDeltaTop1Changed = false;
    let flexMeanDiff = 0;
    if (hasFlex) {
      flexScenarioCount += 1;
      flexCompCountSum += enemyPred.weightedComps.length;
      const allyMap = new Map();
      for (const p of sc.myTeam || []) {
        if (p && Number(p.championId || 0) > 0 && typeof p.role === 'number' && p.role !== sc.myRole) {
          allyMap.set(p.role, String(p.championId));
        }
      }
      const baseWeighted = analyzeDraftWeighted(dataset, allyMap, enemyPred.weightedComps, { riskLevel, cnStats: effectiveCnStats }).totalRating;
      const baseBest = analyzeDraftWeighted(dataset, allyMap, [{ comp: enemyPred.bestComp, weight: 1 }], { riskLevel, cnStats: effectiveCnStats }).totalRating;
      let bestTopW = { k: null, d: -Infinity };
      let bestTopB = { k: null, d: -Infinity };
      let diffSum = 0;
      for (const r of recs) {
        const ew = evaluateCandidateForRole(dataset, {
          myRole: sc.myRole,
          allyMapWithoutSelf: allyMap,
          enemyMap: enemyPred.bestComp,
          enemyWeightedComps: enemyPred.weightedComps,
          candidateKey: r.championKey,
          config: { riskLevel, cnStats: effectiveCnStats },
          baseDraftRating: baseWeighted,
        });
        const eb = evaluateCandidateForRole(dataset, {
          myRole: sc.myRole,
          allyMapWithoutSelf: allyMap,
          enemyMap: enemyPred.bestComp,
          candidateKey: r.championKey,
          config: { riskLevel, cnStats: effectiveCnStats },
          baseDraftRating: baseBest,
        });
        const diff = Math.abs(ew.draftDeltaRating - eb.draftDeltaRating);
        diffSum += diff;
        flexAbsDiffSum += diff;
        flexAbsDiffCount += 1;
        flexAbsDiffMax = Math.max(flexAbsDiffMax, diff);
        if (ew.draftDeltaRating > bestTopW.d) bestTopW = { k: r.championKey, d: ew.draftDeltaRating };
        if (eb.draftDeltaRating > bestTopB.d) bestTopB = { k: r.championKey, d: eb.draftDeltaRating };
      }
      flexMeanDiff = recs.length > 0 ? diffSum / recs.length : 0;
      if (bestTopW.k !== bestTopB.k) {
        flexTop1Changes += 1;
        flexDeltaTop1Changed = true;
      }
    }

    perScenario.push({
      name: sc.name,
      myRole: sc.myRole,
      eligibleCount: res.totalEligibleCandidates,
      priorMatchCount: scenarioMatches.length,
      tier1Size,
      enemyCompCount: res.enemyCompCount,
      pureTop1: pureSorted[0].zhName,
      tieredTop1: recs[0].zhName,
      legacyTop1: legacySorted[0].zhName,
      tieredDraftLossElo: round2(tieredCmp.draftLossElo),
      legacyDraftLossElo: round2(legacyCmp.draftLossElo),
      legacyCrossTierViolations: legacyCmp.crossTierViolations,
      flexTop1Changed: flexDeltaTop1Changed,
      flexMeanAbsDiffElo: round3(flexMeanDiff),
    });
  }

  const n = Math.max(1, perScenario.length);
  return {
    config: { tierGapElo, auxCapElo, minRoleGames, minRoleShare, minLanePickShare, riskLevel },
    scenarioCount: perScenario.length,
    filterCoverageByRole: countDatasetFilterCoverage(dataset, minRoleGames, minRoleShare, minLanePickShare, dataSource === 'hybrid' ? cnStats : null),
    avgTier1Size: round2(tier1SizeSum / n),
    tieredVsPure: {
      top1ChangeCount: tieredTop1Changes,
      top1ChangeRate: round3(tieredTop1Changes / n),
      avgTop1DraftLossElo: round2(tieredLossSum / n),
      maxTop1DraftLossElo: round2(tieredLossMax),
      avgTop1DraftLossWrPct: round2(tieredWrLossSum / n),
      maxTop1DraftLossWrPct: round2(tieredWrLossMax),
      top3OverlapRate: round3(tieredTop3OverlapSum / n),
      crossTierViolations: tieredCrossViolations,
    },
    legacyVsPure: {
      top1ChangeCount: legacyTop1Changes,
      top1ChangeRate: round3(legacyTop1Changes / n),
      avgTop1DraftLossElo: round2(legacyLossSum / n),
      maxTop1DraftLossElo: round2(legacyLossMax),
      avgTop1DraftLossWrPct: round2(legacyWrLossSum / n),
      maxTop1DraftLossWrPct: round2(legacyWrLossMax),
      top3OverlapRate: round3(legacyTop3OverlapSum / n),
      crossTierViolations: legacyCrossViolations,
    },
    flexVsBestComp: {
      flexScenarioCount,
      avgEnemyCompCount: flexScenarioCount > 0 ? round2(flexCompCountSum / flexScenarioCount) : 1,
      top1ChangeCount: flexTop1Changes,
      meanAbsDeltaDiffElo: flexAbsDiffCount > 0 ? round3(flexAbsDiffSum / flexAbsDiffCount) : 0,
      maxAbsDeltaDiffElo: round3(flexAbsDiffMax),
    },
    perScenario,
  };
}

/**
 * 批量扫描多个 tierGapElo 阈值，辅助校准分层参数
 */
export function sweepTierThresholds({
  dataset,
  scenarios = buildDefaultReplayScenarios(),
  matches = [],
  masteryMap = new Map(),
  partyMembers = [],
  tierGaps = [6, 8, 10, 12, 15],
  auxCapElo = DEFAULT_TIER_CONFIG.auxCapElo,
  minRoleGames = DEFAULT_CANDIDATE_FILTER.minRoleGames,
  minRoleShare = DEFAULT_CANDIDATE_FILTER.minRoleShare,
  minLanePickShare = DEFAULT_CANDIDATE_FILTER.minLanePickShare,
  riskLevel = 'medium',
}) {
  return tierGaps.map((tierGapElo) => {
    const report = runDraftReplayBenchmark({
      dataset,
      scenarios,
      matches,
      masteryMap,
      partyMembers,
      tierGapElo,
      auxCapElo,
      minRoleGames,
      minRoleShare,
      minLanePickShare,
      riskLevel,
    });
    return {
      tierGapElo,
      avgTier1Size: report.avgTier1Size,
      top1ChangeCount: report.tieredVsPure.top1ChangeCount,
      top1ChangeRate: report.tieredVsPure.top1ChangeRate,
      avgTop1DraftLossElo: report.tieredVsPure.avgTop1DraftLossElo,
      maxTop1DraftLossElo: report.tieredVsPure.maxTop1DraftLossElo,
      crossTierViolations: report.tieredVsPure.crossTierViolations,
      legacyCrossTierViolations: report.legacyVsPure.crossTierViolations,
    };
  });
}

/** 旧版基线名单长度；等长对照使用 REPLAY_POOL_SIZES */
const LEGACY_LAST20_SIZE = 6;
const REPLAY_POOL_SIZES = [6, 8];
/** 盲选风险与后续搭配只能改变层内顺序，不得改变这些字段 */
const INVARIANT_FIELDS = ['tier', 'draftDeltaRating', 'fullDraftRating', 'draftOnlyWinrate', 'predictedWinrate'];

/**
 * v0.12.0 开黑英雄池、盲选风险与后续搭配回放（按对局时间严格截断既往战绩）
 * - 命中率：队友当局实际英雄是否在候选名单内。两种方法使用同一批样本，并在相同名单长度（Top 6 / Top 8）下对照；
 *   旧口径（分路池最多 8 名 vs 基线最多 6 名）仅为兼容历史数据而保留
 * - 数据只有本机的共同对局：基线「最近 20 局共同对局」只是队友个人近 20 局的近似，不能代表后者
 * - 开关对照：本人先选时锁定其余队友、敌方未选时的首选变化，以及对当局实际对位 / 实际队友英雄的净得分
 */
export function runPartyReplay({
  dataset,
  matches = [],
  cnStats = null,
  maxGames = 600,
  minPriorGames = 20,
  riskLevel = 'medium',
}) {
  const ranked = matches
    .filter((m) => m && !m.remake && (m.queueId === 420 || m.queueId === 440) && Number(m.gameCreation) > 0)
    .filter((m) => ROLES.includes(m.role))
    .sort((a, b) => b.gameCreation - a.gameCreation);
  const hit = { samples: 0, pool: 0, last20: 0 };
  const teammates = new Set();
  const sized = REPLAY_POOL_SIZES.map((size) => ({ size, rolePool: { hits: 0, listed: 0 }, sharedLast20: { hits: 0, listed: 0 } }));
  const makeAb = () => ({ samples: 0, top1Changes: 0, gainSum: 0, costSum: 0, nets: [], swaps: new Map(), crossTierViolations: 0, comparedCandidates: 0, scoreInvariantViolations: 0 });
  const blind = makeAb();
  const future = makeAb();

  const compare = (ab, base, on, off, score) => {
    const a = computeRecommendations({ ...base, request: { ...base.request, ...on } });
    const b = computeRecommendations({ ...base, request: { ...base.request, ...off } });
    if (!a.ok || !a.recommendations.length || !b.recommendations.length) return;
    for (const list of [a.recommendations, b.recommendations]) {
      ab.crossTierViolations += list.filter((r, i) => i > 0 && r.tier < list[i - 1].tier).length;
    }
    // 同一英雄在开关前后，分层、纯阵容分与两种胜率都必须完全一致
    const offByKey = new Map(b.recommendations.map((r) => [r.championKey, r]));
    for (const r of a.recommendations) {
      const o = offByKey.get(r.championKey);
      ab.comparedCandidates += 1;
      if (!o || INVARIANT_FIELDS.some((f) => r[f] !== o[f])) ab.scoreInvariantViolations += 1;
    }
    const [x, y] = [a.recommendations[0], b.recommendations[0]];
    ab.samples += 1;
    if (x.championKey === y.championKey) return;
    ab.top1Changes += 1;
    const gain = score(x.championKey) - score(y.championKey);
    const cost = y.draftDeltaRating - x.draftDeltaRating;
    ab.gainSum += gain;
    ab.costSum += cost;
    ab.nets.push(gain - cost);
    const swap = `${base.request.myRole}:${y.championKey}>${x.championKey}`;
    if (!ab.swaps.has(swap)) ab.swaps.set(swap, []);
    ab.swaps.get(swap).push(gain - cost);
  };

  for (const m of ranked.slice(0, maxGames)) {
    const prior = ranked.filter((x) => x.gameCreation < m.gameCreation);
    const partners = [];
    for (const a of m.allies || []) {
      if (!a?.h || !ROLES.includes(a.r) || a.r === m.role || !(a.c > 0)) continue;
      const shared = prior.filter((x) => x.allies?.some((y) => y.h === a.h));
      if (shared.length < minPriorGames) continue;
      const pool = buildRolePool({
        matches: prior, memberHash: a.h, role: a.r, currentPatch: dataset.patchVersion, nowMs: m.gameCreation,
      });
      const counts = new Map();
      for (const x of shared.slice(0, 20)) {
        const c = x.allies.find((y) => y.h === a.h).c;
        counts.set(c, (counts.get(c) || 0) + 1);
      }
      const last20 = [...counts].sort((x, y) => y[1] - x[1]).map(([c]) => c);
      const trusted = getTrustedPool(pool).map((c) => c.championId);
      hit.samples += 1;
      teammates.add(a.h);
      if (trusted.includes(a.c)) hit.pool += 1;
      if (last20.slice(0, LEGACY_LAST20_SIZE).includes(a.c)) hit.last20 += 1;
      for (const row of sized) {
        for (const [method, names] of [['rolePool', trusted], ['sharedLast20', last20]]) {
          const list = names.slice(0, row.size);
          row[method].listed += list.length;
          if (list.includes(a.c)) row[method].hits += 1;
        }
      }
      partners.push({ hash: a.h, role: a.r, championKey: null, locked: false, pool, actual: String(a.c) });
    }
    // 其余队友按当局实际英雄锁定，让盘面各不相同；常驻开黑成员保持未选
    const myTeam = (m.allies || [])
      .filter((a) => ROLES.includes(a?.r) && a.r !== m.role && dataset.champions[String(a.c)] && !partners.some((p) => p.hash === a.h))
      .map((a) => ({ role: a.r, championId: a.c, locked: true }));
    const base = {
      dataset,
      matches: prior,
      cnStats,
      nowMs: m.gameCreation,
      request: { mode: 'live', myRole: m.role, myTeam, riskLevel, dataSource: cnStats ? 'hybrid' : 'global', unbounded: true },
    };
    const matchup = (key, enemyKey) => evaluateCandidateForRole(dataset, {
      myRole: m.role, allyMapWithoutSelf: new Map(), enemyMap: new Map([[m.role, enemyKey]]),
      candidateKey: key, config: { riskLevel }, baseDraftRating: 0,
    }).matchupRating;
    const enemyKey = String(m.opponentChampionId || '');
    if (dataset.champions[enemyKey]?.full?.[m.role]) {
      compare(blind, base, {}, { enableBlindRisk: false }, (key) => (key === enemyKey ? 0 : matchup(key, enemyKey)));
    }

    if (partners.length > 0) {
      const withoutPools = partners.map((p) => ({ ...p, pool: null }));
      compare(future, base, { partyMembers: partners }, { partyMembers: withoutPools }, (key) =>
        partners.reduce((s, p) => s + (p.actual === key ? 0 : computeDuoPair(dataset, m.role, key, p.role, p.actual, 1000).rating), 0));
    }
  }

  // 净得分 = 实际对位或配合的变化 − 纯阵容损失。相同换人反复出现不是独立样本，标准误按换人组合聚类
  const summarize = (ab) => {
    const n = ab.nets.length;
    const net = n ? ab.nets.reduce((s, v) => s + v, 0) / n : 0;
    const clustered = [...ab.swaps.values()].reduce((s, g) => s + g.reduce((t, v) => t + v - net, 0) ** 2, 0);
    return {
      samples: ab.samples,
      top1Changes: n,
      distinctSwaps: ab.swaps.size,
      avgGainWhenChanged: n ? round2(ab.gainSum / n) : 0,
      avgDraftCostWhenChanged: n ? round2(ab.costSum / n) : 0,
      avgNetWhenChanged: round2(net),
      netStandardError: ab.swaps.size >= 5 ? round2(Math.sqrt(clustered) / n) : null,
      crossTierViolations: ab.crossTierViolations,
      comparedCandidates: ab.comparedCandidates,
      scoreInvariantViolations: ab.scoreInvariantViolations,
    };
  };
  const summarizeHits = ({ hits, listed }) => ({
    hits,
    hitRate: hit.samples ? round3(hits / hit.samples) : null,
    avgListSize: hit.samples ? round2(listed / hit.samples) : null,
  });
  return {
    pool: {
      samples: hit.samples,
      hitRate: hit.samples ? round3(hit.pool / hit.samples) : 0,
      last20HitRate: hit.samples ? round3(hit.last20 / hit.samples) : 0,
      distinctTeammates: teammates.size,
      legacyListSizes: { rolePool: TRUSTED_POOL_LIMIT, sharedLast20: LEGACY_LAST20_SIZE },
      equalSize: sized.map((row) => ({
        size: row.size,
        samples: hit.samples,
        rolePool: summarizeHits(row.rolePool),
        sharedLast20: summarizeHits(row.sharedLast20),
      })),
      conditions: {
        historySource: 'shared-matches',
        includesPersonalHistory: false,
        chronologicalCutoff: true,
        minPriorSharedGames: minPriorGames,
        rolePool: '全部既往共同排位，按当局分路筛选并按时间衰减',
        sharedLast20: '最近 20 局共同排位，不分分路，按场次排序（队友个人近 20 局的近似）',
      },
    },
    blindRisk: summarize(blind),
    futurePairing: summarize(future),
  };
}
