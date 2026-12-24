/**
 * DraftGap 原生 Elo 评分模型与敌方位置推测
 * 对齐 vigovlugt/draftgap packages/core/src/draft/analysis.ts & role/role-predictor.ts
 */

export const ROLES = [0, 1, 2, 3, 4];

export const ROLE_LABELS = {
  0: '上单',
  1: '打野',
  2: '中单',
  3: '下路',
  4: '辅助',
};

export const PRIOR_GAMES_BY_RISK_LEVEL = {
  'very-low': 3000,
  low: 2000,
  medium: 1000,
  high: 500,
  'very-high': 250,
};

export const DEFAULT_CANDIDATE_FILTER = Object.freeze({
  minRoleGames: 1000,
  minRoleShare: 0.01,
  minLanePickShare: 0.0075,
});

export const DEFAULT_TIER_CONFIG = Object.freeze({
  lowPickShare: 0.01,
  minInteractionElo: 3,
  tierGapElo: 10,
  auxCapElo: 12,
  personalScale: 0.5,
  personalMaxAbs: 9,
  damageScale: 0.6,
  damageMin: -4.5,
  damageMax: 6,
  partyScale: 0.6,
  partyMin: -4,
  partyMax: 6,
  blindRiskScale: 0.75,
  blindRiskMax: 5,
  futureScale: 0.35,
  futureMin: -2,
  futureMax: 5,
});

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

export function getChampionRoleSampleStats(champ, role) {
  const roleGames = Math.max(0, Number(champ?.full?.[role]?.[1] || 0));
  const totalGamesAllRoles = ROLES.reduce(
    (sum, r) => sum + Math.max(0, Number(champ?.full?.[r]?.[1] || 0)),
    0,
  );
  const roleShare = totalGamesAllRoles > 0 ? roleGames / totalGamesAllRoles : 0;
  return { roleGames, totalGamesAllRoles, roleShare };
}

function extractMajorMinor(ver) {
  if (typeof ver !== 'string' || !ver.trim()) return null;
  const parts = ver.trim().split('.');
  if (parts.length < 2 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) return null;
  return `${parts[0]}.${parts[1]}`;
}

function getCnEntry(cnStats, role, championKey) {
  if (!cnStats?.byRole) return null;
  const entry = cnStats.byRole[role]?.[String(championKey)];
  if (!entry || !Number.isFinite(Number(entry.centeredRating))) return null;
  return entry;
}

function getCnMetaConfidence(cnEntry, cnStats, datasetPatchVersion) {
  if (!cnEntry) return 0;
  const tier = String(cnStats?.tier || '');
  const k = tier === '88' || tier === '28' ? 0.015 : 0.008;
  const pr = Math.max(0, Number(cnEntry.appearRate || 0));
  if (pr <= 0) return 0;
  let conf = pr / (pr + k);
  const cnPatch = extractMajorMinor(cnStats?.patchVersion);
  const dgPatch = extractMajorMinor(datasetPatchVersion);
  if (cnPatch && dgPatch && cnPatch !== dgPatch) {
    conf *= 0.6;
  }
  return clamp(conf, 0, 0.95);
}

// Use the entire lane before bans, picks or personal filters as the denominator.
export function getLaneTotals(dataset, role, cnStats = null) {
  const games = Object.values(dataset?.champions || {}).reduce(
    (sum, c) => sum + Number(c?.full?.[role]?.[1] || 0), 0,
  );
  const appearance = Object.values(cnStats?.byRole?.[role] || {}).reduce(
    (sum, row) => sum + Number(row?.appearRate || 0), 0,
  );
  return { games, appearance };
}

export function isEligibleRoleCandidate(champ, role, options = {}) {
  const minRoleGames =
    options.minRoleGames !== undefined && Number.isFinite(Number(options.minRoleGames))
      ? Math.max(0, Number(options.minRoleGames))
      : DEFAULT_CANDIDATE_FILTER.minRoleGames;
  const minRoleShare =
    options.minRoleShare !== undefined && Number.isFinite(Number(options.minRoleShare))
      ? clamp(Number(options.minRoleShare), 0, 1)
      : DEFAULT_CANDIDATE_FILTER.minRoleShare;

  const { roleGames, totalGamesAllRoles, roleShare } = getChampionRoleSampleStats(champ, role);
  const globalEligible = roleGames >= minRoleGames && roleShare >= minRoleShare;
  const cn = getCnEntry(options.cnStats, role, champ?.key);
  const cnListed = Boolean(cn);
  const totals = options.laneTotals;
  const lanePickShare = Math.max(
    totals?.games > 0 ? roleGames / totals.games : 0,
    // Sparse 101 leaderboards must not amplify a rare pick into a common one.
    totals?.appearance > 0 && cn ? Number(cn.appearRate || 0) / Math.max(1.35, totals.appearance) : 0,
  );
  const minLanePickShare = Number.isFinite(options.minLanePickShare)
    ? clamp(options.minLanePickShare, 0, 1) : DEFAULT_CANDIDATE_FILTER.minLanePickShare;
  const niche = Boolean(totals) && lanePickShare < minLanePickShare;
  const eligible = (globalEligible || cnListed) && (!niche || options.includeNiche === true);
  return { eligible, globalEligible, cnListed, roleGames, totalGamesAllRoles, roleShare, niche, lanePickShare };
}

const EPS = 1e-6;

export function ratingToWinrate(d) {
  return 1 / (1 + Math.pow(10, -d / 400));
}

export function winrateToRating(w) {
  const clamped = Math.min(1 - EPS, Math.max(EPS, w));
  return -400 * Math.log10(1 / clamped - 1);
}

function getBaseStat(dataset, championKey, role, kind = 'full') {
  const pair = dataset?.champions?.[championKey]?.[kind]?.[role];
  if (!pair) return { wins: 0, games: 0 };
  return { wins: pair[0], games: pair[1] };
}

function getPairStat(dataset, championKey, role, type, role2, championKey2) {
  const packed = dataset?._packed;
  if (packed) {
    const i1 = packed.keyToIndex.get(String(championKey));
    const i2 = packed.keyToIndex.get(String(championKey2));
    if (i1 === undefined || i2 === undefined) {
      return { wins: 0, games: 0 };
    }
    const off = (i1 * 5 + role) * packed.slots + (i2 * 5 + role2);
    const games = type === 'matchup' ? packed.matchupGames[off] : packed.synergyGames[off];
    if (games === 0) return { wins: 0, games: 0 };
    const wins = type === 'matchup' ? packed.matchupWins[off] : packed.synergyWins[off];
    return { wins, games };
  }
  const pair = dataset?.champions?.[championKey]?.[type]?.[role]?.[role2]?.[championKey2];
  if (!pair) return { wins: 0, games: 0 };
  return { wins: pair[0], games: pair[1] };
}

function addStats(a, b) {
  return { wins: a.wins + b.wins, games: a.games + b.games };
}

function averageStats(a, b) {
  return { wins: (a.wins + b.wins) / 2, games: (a.games + b.games) / 2 };
}

/**
 * 敌方 / 己方未知位置推测（移植自 DraftGap role-predictor.ts）
 * picks: Array<{ championKey: string, role?: number | null }>
 */
export function predictTeamRoles(dataset, picks, options = {}) {
  const validPicks = (picks || []).filter((p) => p && p.championKey);
  const existingTeam = new Map();
  const unassigned = [];

  for (const p of validPicks) {
    const key = String(p.championKey);
    if (typeof p.role === 'number' && p.role >= 0 && p.role <= 4 && !existingTeam.has(p.role)) {
      existingTeam.set(p.role, key);
    } else {
      unassigned.push(key);
    }
  }

  const cnStats = options.cnStats || null;

  // 计算国服各分路排行榜的登场率下限（用于给未上榜的补全分路封顶，避免压过已上榜分路）
  const laneCutoffs = {};
  if (cnStats) {
    for (const r of ROLES) {
      const entries = Object.values(cnStats.byRole?.[r] || {});
      let minAp = Infinity;
      for (const e of entries) {
        const ap = Number(e?.appearRate || 0);
        if (ap > 0 && ap < minAp) minAp = ap;
      }
      laneCutoffs[r] = Number.isFinite(minAp) ? minAp : null;
    }
  }

  const weightsCache = new Map();

  function getChampionRoleWeights(championKey) {
    if (weightsCache.has(championKey)) {
      return weightsCache.get(championKey);
    }

    const fullStats = dataset?.champions?.[championKey]?.full || {};
    const dgMap = {};
    let dgTotal = 0;
    for (const r of ROLES) {
      const g = Math.max(0, Number(fullStats[r]?.[1] || 0));
      dgMap[r] = g;
      dgTotal += g;
    }

    if (!cnStats) {
      const res = { map: dgMap, total: dgTotal };
      weightsCache.set(championKey, res);
      return res;
    }

    const cnLaneMap = cnStats.lanesByChamp?.[championKey];
    const posMap = cnStats.positionWeights?.[championKey];
    const map = {};
    let hasCnLane = false;

    if (cnLaneMap && typeof cnLaneMap === 'object') {
      for (const r of ROLES) {
        const v = Math.max(0, Number(cnLaneMap[r] || 0));
        if (v > 0) {
          map[r] = v;
          hasCnLane = true;
        }
      }
    }

    const pRoles =
      posMap && typeof posMap === 'object'
        ? ROLES.filter((r) => Math.max(0, Number(posMap[r] || 0)) > 0)
        : [];

    if (hasCnLane) {
      // Case A: 国服排行榜单位（appearRate），按分路补全缺失分路并受该分路上榜阈值封顶
      const missingP = pRoles.filter((r) => !(map[r] > 0));
      if (missingP.length > 0) {
        const anchorLP = ROLES.filter((r) => map[r] > 0 && Math.max(0, Number(posMap[r] || 0)) > 0);
        let kPos;
        if (anchorLP.length > 0) {
          const sumL = anchorLP.reduce((s, r) => s + map[r], 0);
          const sumP = anchorLP.reduce((s, r) => s + Math.max(0, Number(posMap[r] || 0)), 0);
          kPos = sumL / sumP;
        } else {
          const sumL = ROLES.reduce((s, r) => s + (map[r] || 0), 0);
          const sumP = pRoles.reduce((s, r) => s + Math.max(0, Number(posMap[r] || 0)), 0);
          kPos = (sumL * 0.5) / sumP;
        }
        for (const r of missingP) {
          if (laneCutoffs[r] !== null) {
            kPos = Math.min(kPos, (laneCutoffs[r] * 0.95) / Math.max(0, Number(posMap[r] || 0)));
          }
        }
        for (const r of missingP) {
          map[r] = Math.max(0, Number(posMap[r] || 0)) * kPos;
        }
      }

      if (dgTotal > 0) {
        const missingDg = ROLES.filter((r) => !(map[r] > 0) && dgMap[r] > 0);
        if (missingDg.length > 0) {
          const anchorDg = ROLES.filter((r) => map[r] > 0 && dgMap[r] > 0);
          let kDg;
          if (anchorDg.length > 0) {
            const sumF = anchorDg.reduce((s, r) => s + map[r], 0);
            const sumD = anchorDg.reduce((s, r) => s + dgMap[r], 0);
            kDg = sumF / sumD;
          } else {
            const sumF = ROLES.reduce((s, r) => s + (map[r] || 0), 0);
            kDg = (sumF * 0.25) / dgTotal;
          }
          for (const r of missingDg) {
            if (laneCutoffs[r] !== null) {
              kDg = Math.min(kDg, (laneCutoffs[r] * 0.90) / dgMap[r]);
            }
          }
          for (const r of missingDg) {
            map[r] = dgMap[r] * kDg;
          }
        }
      }
    } else if (pRoles.length > 0) {
      // Case B: 无国服上榜记录但有分路权重，统一归一化为占比单位（不套用 appearRate 阈值封顶）
      const sumP = pRoles.reduce((s, r) => s + Math.max(0, Number(posMap[r] || 0)), 0);
      for (const r of pRoles) {
        map[r] = Math.max(0, Number(posMap[r] || 0)) / sumP;
      }
      if (dgTotal > 0) {
        const missingDg = ROLES.filter((r) => !(map[r] > 0) && dgMap[r] > 0);
        if (missingDg.length > 0) {
          const anchorDg = ROLES.filter((r) => map[r] > 0 && dgMap[r] > 0);
          let kDg;
          if (anchorDg.length > 0) {
            const sumF = anchorDg.reduce((s, r) => s + map[r], 0);
            const sumD = anchorDg.reduce((s, r) => s + dgMap[r], 0);
            kDg = sumF / sumD;
          } else {
            kDg = 0.25 / dgTotal;
          }
          for (const r of missingDg) {
            map[r] = dgMap[r] * kDg;
          }
        }
      }
    } else {
      // Case C: 无任何国服记录，回退 DraftGap
      const res = { map: dgMap, total: dgTotal };
      weightsCache.set(championKey, res);
      return res;
    }

    const total = ROLES.reduce((sum, r) => sum + Math.max(0, Number(map[r] || 0)), 0);
    const res = { map, total };
    weightsCache.set(championKey, res);
    return res;
  }

  function recurse(partialTeam, partialProb, remainingKeys) {
    if (remainingKeys.length === 0 || partialTeam.size >= 5) {
      return [[partialTeam, partialProb]];
    }
    const championKey = remainingKeys[0];
    const rest = remainingKeys.slice(1);
    const { map: weightMap, total: totalWeight } = getChampionRoleWeights(championKey);

    const results = [];
    for (const role of ROLES) {
      if (partialTeam.has(role)) continue;
      const roleW = Math.max(0, Number(weightMap[role] || 0));
      const roleProb = totalWeight > 0 ? (roleW > 0 ? roleW / totalWeight : 1e-9) : 0.2;
      const next = new Map(partialTeam);
      next.set(role, championKey);
      results.push(...recurse(next, partialProb * roleProb, rest));
    }
    return results;
  }

  const teamComps = recurse(existingTeam, 1, unassigned).sort((a, b) => b[1] - a[1]);
  const bestComp = teamComps.length > 0 ? teamComps[0][0] : new Map(existingTeam);
  const totalProb = teamComps.reduce((sum, [, prob]) => sum + prob, 0) || 1;

  const roleProbabilities = {};
  for (const [comp, prob] of teamComps) {
    for (const [role, champKey] of comp) {
      if (!roleProbabilities[champKey]) {
        roleProbabilities[champKey] = {};
      }
      roleProbabilities[champKey][role] = (roleProbabilities[champKey][role] || 0) + prob / totalProb;
    }
  }

  const minCompWeight = Number.isFinite(options.minCompWeight) ? Math.max(0, options.minCompWeight) : 1e-4;
  const maxComps = Number.isInteger(options.maxComps) && options.maxComps >= 1 ? options.maxComps : 120;

  const normalizedComps = teamComps.map(([comp, prob]) => [comp, prob / totalProb]);
  let retained = normalizedComps.filter(([, w]) => w >= minCompWeight);
  if (retained.length === 0 && normalizedComps.length > 0) {
    // 没有任何组合达到阈值时保留全部合法组合（上限 maxComps），避免把高度不确定阵容误判为单一固定分路
    retained = normalizedComps.slice(0, maxComps);
  } else {
    retained = retained.slice(0, maxComps);
  }
  const retainedSum = retained.reduce((sum, [, w]) => sum + w, 0) || 1;
  const weightedComps =
    retained.length > 0
      ? retained.map(([comp, w]) => ({ comp, weight: w / retainedSum }))
      : [{ comp: new Map(existingTeam), weight: 1 }];

  const weightedRoleProbabilities = {};
  for (const { comp, weight } of weightedComps) {
    for (const [role, champKey] of comp) {
      if (!weightedRoleProbabilities[champKey]) {
        weightedRoleProbabilities[champKey] = {};
      }
      weightedRoleProbabilities[champKey][role] = (weightedRoleProbabilities[champKey][role] || 0) + weight;
    }
  }

  return { bestComp, roleProbabilities, weightedComps, weightedRoleProbabilities };
}

function normalizeWeightedComps(enemyWeightedComps, fallbackEnemyMap = null) {
  if (Array.isArray(enemyWeightedComps)) {
    const valid = enemyWeightedComps.filter(
      (item) => item && item.comp instanceof Map && Number.isFinite(item.weight) && item.weight > 0,
    );
    if (valid.length > 0) {
      const total = valid.reduce((sum, item) => sum + item.weight, 0) || 1;
      return valid.map((item) => ({ comp: item.comp, weight: item.weight / total }));
    }
  }
  return [{ comp: fallbackEnemyMap instanceof Map ? fallbackEnemyMap : new Map(), weight: 1 }];
}

export function analyzeDraftWeighted(dataset, teamMap, enemyWeightedComps, config = {}) {
  const comps = normalizeWeightedComps(enemyWeightedComps, enemyWeightedComps instanceof Map ? enemyWeightedComps : null);
  let totalRating = 0;
  for (const { comp, weight } of comps) {
    const res = analyzeDraft(dataset, teamMap, comp, config);
    totalRating += res.totalRating * weight;
  }
  return {
    totalRating,
    winrate: ratingToWinrate(totalRating),
    compCount: comps.length,
  };
}

export function analyzeChampion(dataset, role, championKey, priorGames, cnStats = null) {
  const roleData = getBaseStat(dataset, championKey, role, 'patch');
  const fullData = getBaseStat(dataset, championKey, role, 'full');
  const fullWr = fullData.games === 0 ? 0.5 : fullData.wins / fullData.games;

  const stats = addStats(roleData, {
    wins: priorGames * fullWr,
    games: priorGames,
  });
  const dgRating = stats.games > 0 ? winrateToRating(stats.wins / stats.games) : 0;

  const cnEntry = getCnEntry(cnStats, role, championKey);
  if (cnEntry) {
    const conf = getCnMetaConfidence(cnEntry, cnStats, dataset?.patchVersion);
    if (conf > 0) {
      const blendedRating = conf * Number(cnEntry.centeredRating) + (1 - conf) * dgRating;
      return {
        role,
        championKey,
        rating: blendedRating,
        dgRating,
        cnRating: Number(cnEntry.centeredRating),
        cnConfidence: conf,
        metaSource: 'cn_hybrid',
        cnMeta: {
          tierTag: cnEntry.tierTag || '',
          winRate: cnEntry.winRate,
          centeredWinRate: cnEntry.centeredWinRate,
          appearRate: cnEntry.appearRate,
          banRate: cnEntry.banRate,
          rank: cnEntry.rank,
        },
        wins: roleData.wins,
        games: roleData.games,
      };
    }
  }

  return {
    role,
    championKey,
    rating: dgRating,
    dgRating,
    metaSource: 'draftgap',
    cnMeta: null,
    wins: roleData.wins,
    games: roleData.games,
  };
}

export function computeDuoPair(dataset, roleA, keyA, roleB, keyB, priorGames) {
  const statsA = getBaseStat(dataset, keyA, roleA, 'full');
  const statsB = getBaseStat(dataset, keyB, roleB, 'full');
  const expectedRating =
    winrateToRating(statsA.games === 0 ? 0.5 : statsA.wins / statsA.games) +
    winrateToRating(statsB.games === 0 ? 0.5 : statsB.wins / statsB.games);
  const expectedWinrate = ratingToWinrate(expectedRating);

  const sAB = getPairStat(dataset, keyA, roleA, 'synergy', roleB, keyB);
  const sBA = getPairStat(dataset, keyB, roleB, 'synergy', roleA, keyA);
  const combined = averageStats(sAB, sBA);

  const adjusted = addStats(combined, {
    wins: priorGames * expectedWinrate,
    games: priorGames,
  });
  const actualRating = winrateToRating(adjusted.wins / adjusted.games);

  return {
    roleA,
    championKeyA: keyA,
    roleB,
    championKeyB: keyB,
    rating: actualRating - expectedRating,
    games: combined.games,
  };
}

function computeMatchupPair(dataset, allyRole, allyKey, enemyRole, enemyKey, priorGames) {
  const allyStats = getBaseStat(dataset, allyKey, allyRole, 'full');
  const enemyStats = getBaseStat(dataset, enemyKey, enemyRole, 'full');
  const expectedRating =
    winrateToRating(allyStats.games === 0 ? 0.5 : allyStats.wins / allyStats.games) -
    winrateToRating(enemyStats.games === 0 ? 0.5 : enemyStats.wins / enemyStats.games);
  const expectedWinrate = ratingToWinrate(expectedRating);

  const mAE = getPairStat(dataset, allyKey, allyRole, 'matchup', enemyRole, enemyKey);
  const mEA = getPairStat(dataset, enemyKey, enemyRole, 'matchup', allyRole, allyKey);
  const enemyLosses = mEA.games - mEA.wins;
  const combined = {
    wins: (mAE.wins + enemyLosses) / 2,
    games: (mAE.games + mEA.games) / 2,
  };

  const adjusted = addStats(combined, {
    wins: priorGames * expectedWinrate,
    games: priorGames,
  });
  const actualRating = winrateToRating(adjusted.wins / adjusted.games);

  return {
    roleA: allyRole,
    championKeyA: allyKey,
    roleB: enemyRole,
    championKeyB: enemyKey,
    rating: actualRating - expectedRating,
    games: combined.games,
  };
}

/**
 * 本分路对手尚未确定时，敌方各英雄出现在该分路的近似概率（已扣除禁选）。
 * 有国服登场率时优先使用；未上榜英雄按外服占比折算，与 Ban 位推荐口径一致。
 */
export function getLaneOpponentShares(dataset, role, { cnStats = null, unavailable = new Set() } = {}) {
  const rows = [];
  for (const champ of Object.values(dataset?.champions || {})) {
    const key = String(champ.key);
    if (unavailable.has(key)) continue;
    const { roleGames, roleShare } = getChampionRoleSampleStats(champ, role);
    const cnEntry = getCnEntry(cnStats, role, key);
    const common = roleGames >= DEFAULT_CANDIDATE_FILTER.minRoleGames && roleShare >= DEFAULT_CANDIDATE_FILTER.minRoleShare;
    if (!common && !cnEntry) continue;
    rows.push({ key, games: roleGames, appear: Math.max(0, Number(cnEntry?.appearRate || 0)) });
  }
  const games = rows.reduce((s, r) => s + r.games, 0);
  const appear = rows.reduce((s, r) => s + r.appear, 0);
  const weighted = rows.map((r) => {
    const dgShare = games > 0 ? r.games / games : 0;
    return { key: r.key, share: appear > 0 ? (r.appear > 0 ? r.appear / appear : dgShare * 0.15) : dgShare };
  });
  const sum = weighted.reduce((s, r) => s + r.share, 0);
  return sum > 0 ? weighted.filter((r) => r.share > 0).map((r) => ({ key: r.key, share: r.share / sum })) : [];
}

/** 敌方本分路仍未确定的概率：已锁英雄可能走该分路的情形由实际对位计分，不重复扣分 */
export function getOpenLaneProbability(role, enemyWeightedComps) {
  const open = normalizeWeightedComps(enemyWeightedComps).reduce(
    (sum, { comp, weight }) => sum + (comp.has(role) ? 0 : weight), 0,
  );
  return open < 1e-6 ? 0 : Math.min(1, open);
}

/**
 * 盲选风险：可能对手的出场率 × 净劣势（扣除双方基础强度后）求和。
 * 优势和均势对手计入总场次，但风险贡献为零。
 */
export function computeBlindRisk(dataset, { role, candidateKey, opponents = [], openProbability = 1, priorGames = 1000 }) {
  const key = String(candidateKey);
  let total = 0;
  let sampled = 0;
  let loss = 0;
  const threats = [];
  for (const { key: enemyKey, share } of opponents) {
    if (enemyKey === key) continue;
    total += share;
    const pair = computeMatchupPair(dataset, role, key, role, enemyKey, priorGames);
    if (!(pair.games > 0)) continue;
    sampled += share;
    if (pair.rating >= 0) continue;
    loss += share * -pair.rating;
    threats.push({ championKey: enemyKey, rating: pair.rating, share });
  }
  // 过半可能对手没有对位样本时视为未知，不扣分
  if (!(openProbability > 0) || total <= 0 || sampled / total < 0.5) {
    return { known: false, expectedLoss: 0, openProbability, rating: 0, threats: [] };
  }
  const expectedLoss = loss / sampled;
  threats.sort((a, b) => a.rating * a.share - b.rating * b.share);
  return {
    known: true,
    expectedLoss,
    openProbability,
    rating: expectedLoss > 0 ? -expectedLoss * openProbability : 0,
    threats: threats.filter((t) => t.rating <= -5).slice(0, 3),
  };
}

export function analyzeChampions(dataset, teamMap, priorGames, cnStats = null) {
  const championResults = [];
  let totalRating = 0;
  for (const [role, championKey] of teamMap) {
    const res = analyzeChampion(dataset, role, championKey, priorGames, cnStats);
    championResults.push(res);
    totalRating += res.rating;
  }
  return { championResults, totalRating };
}

export function analyzeDuos(dataset, teamMap, priorGames) {
  const entries = Array.from(teamMap.entries()).sort((a, b) => a[0] - b[0]);
  const duoResults = [];
  let totalRating = 0;
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const [rA, kA] = entries[i];
      const [rB, kB] = entries[j];
      const res = computeDuoPair(dataset, rA, kA, rB, kB, priorGames);
      duoResults.push(res);
      totalRating += res.rating;
    }
  }
  return { duoResults, totalRating };
}

export function analyzeMatchups(dataset, teamMap, enemyMap, priorGames) {
  const matchupResults = [];
  let totalRating = 0;
  for (const [aR, aK] of teamMap) {
    for (const [eR, eK] of enemyMap) {
      const res = computeMatchupPair(dataset, aR, aK, eR, eK, priorGames);
      matchupResults.push(res);
      totalRating += res.rating;
    }
  }
  return { matchupResults, totalRating };
}

export function analyzeDraft(dataset, teamMap, enemyMap, config = {}) {
  const riskLevel = config.riskLevel || 'medium';
  const priorGames = PRIOR_GAMES_BY_RISK_LEVEL[riskLevel] ?? PRIOR_GAMES_BY_RISK_LEVEL.medium;
  const ignoreChampionWinrates = Boolean(config.ignoreChampionWinrates);
  const cnStats = config.cnStats || null;

  const allyChampionRating = !ignoreChampionWinrates
    ? analyzeChampions(dataset, teamMap, priorGames, cnStats)
    : { championResults: [], totalRating: 0 };
  const enemyChampionRating = !ignoreChampionWinrates
    ? analyzeChampions(dataset, enemyMap, priorGames, cnStats)
    : { championResults: [], totalRating: 0 };

  const allyDuoRating = analyzeDuos(dataset, teamMap, priorGames);
  const enemyDuoRating = analyzeDuos(dataset, enemyMap, priorGames);
  const matchupRating = analyzeMatchups(dataset, teamMap, enemyMap, priorGames);

  const totalRating =
    allyChampionRating.totalRating +
    allyDuoRating.totalRating +
    matchupRating.totalRating -
    enemyChampionRating.totalRating -
    enemyDuoRating.totalRating;

  return {
    allyChampionRating,
    enemyChampionRating,
    allyDuoRating,
    enemyDuoRating,
    matchupRating,
    totalRating,
    winrate: ratingToWinrate(totalRating),
  };
}

/**
 * 评估候选英雄在 myRole 下的增量贡献（基础强度 + 队友协同 + 敌方克制）
 */
export function evaluateCandidateForRole(
  dataset,
  {
    myRole,
    allyMapWithoutSelf,
    enemyMap,
    enemyWeightedComps = null,
    candidateKey,
    config = {},
    baseDraftRating = null,
    partyRoles = null,
  },
) {
  const riskLevel = config.riskLevel || 'medium';
  const priorGames = PRIOR_GAMES_BY_RISK_LEVEL[riskLevel] ?? PRIOR_GAMES_BY_RISK_LEVEL.medium;
  const ignoreChampionWinrates = Boolean(config.ignoreChampionWinrates);

  const fullStats = getBaseStat(dataset, candidateKey, myRole, 'full');
  const cnStats = config.cnStats || null;
  const champAnalysis = !ignoreChampionWinrates
    ? analyzeChampion(dataset, myRole, candidateKey, priorGames, cnStats)
    : { rating: 0, wins: 0, games: 0, metaSource: 'none', cnMeta: null };
  const metaRating = champAnalysis.rating;

  let duoRating = 0;
  let matchupRating = 0;
  let rawVoiceBoost = 0;
  const reasons = [];

  for (const [allyRole, allyKey] of allyMapWithoutSelf) {
    const pair = computeDuoPair(dataset, myRole, candidateKey, allyRole, allyKey, priorGames);
    duoRating += pair.rating;
    if (partyRoles && partyRoles.has(allyRole) && pair.rating > 0) {
      rawVoiceBoost += pair.rating * 0.25;
    }
    reasons.push({
      type: 'duo',
      role: allyRole,
      championKey: allyKey,
      zhName: dataset?.champions?.[allyKey]?.zhName || allyKey,
      ratingDelta: pair.rating,
      games: pair.games,
    });
  }
  const partyVoiceSynergyRating = Math.min(6, rawVoiceBoost);

  const useWeightedComps = Array.isArray(enemyWeightedComps) && enemyWeightedComps.length > 0;
  let normalizedComps = null;

  if (useWeightedComps) {
    normalizedComps = normalizeWeightedComps(enemyWeightedComps, enemyMap);
    const marginal = new Map();
    for (const { comp, weight } of normalizedComps) {
      for (const [enemyRole, enemyKey] of comp) {
        let roleMap = marginal.get(enemyKey);
        if (!roleMap) {
          roleMap = new Map();
          marginal.set(enemyKey, roleMap);
        }
        roleMap.set(enemyRole, (roleMap.get(enemyRole) || 0) + weight);
      }
    }

    for (const [enemyKey, roleMap] of marginal) {
      let champMatchupDelta = 0;
      let champWeightedGames = 0;
      let dominantRole = 0;
      let dominantProb = -1;
      for (const [enemyRole, prob] of roleMap) {
        const pair = computeMatchupPair(dataset, myRole, candidateKey, enemyRole, enemyKey, priorGames);
        champMatchupDelta += prob * pair.rating;
        champWeightedGames += prob * pair.games;
        if (prob > dominantProb) {
          dominantProb = prob;
          dominantRole = enemyRole;
        }
      }
      matchupRating += champMatchupDelta;
      reasons.push({
        type: 'matchup',
        role: dominantRole,
        roleProb: Math.round(dominantProb * 1000) / 1000,
        championKey: enemyKey,
        zhName: dataset?.champions?.[enemyKey]?.zhName || enemyKey,
        ratingDelta: champMatchupDelta,
        games: Math.round(champWeightedGames),
      });
    }
  } else {
    for (const [enemyRole, enemyKey] of enemyMap) {
      const pair = computeMatchupPair(dataset, myRole, candidateKey, enemyRole, enemyKey, priorGames);
      matchupRating += pair.rating;
      reasons.push({
        type: 'matchup',
        role: enemyRole,
        championKey: enemyKey,
        zhName: dataset?.champions?.[enemyKey]?.zhName || enemyKey,
        ratingDelta: pair.rating,
        games: pair.games,
      });
    }
  }

  const draftDeltaRating = metaRating + duoRating + matchupRating;
  let fullDraftResult;
  if (typeof baseDraftRating === 'number' && Number.isFinite(baseDraftRating)) {
    const totalRating = baseDraftRating + draftDeltaRating;
    fullDraftResult = { totalRating, winrate: ratingToWinrate(totalRating) };
  } else {
    const teamWithCandidate = new Map(allyMapWithoutSelf);
    teamWithCandidate.set(myRole, candidateKey);
    fullDraftResult = useWeightedComps
      ? analyzeDraftWeighted(dataset, teamWithCandidate, normalizedComps, config)
      : analyzeDraft(dataset, teamWithCandidate, enemyMap, config);
  }

  const sortedReasons = reasons
    .filter((r) => Math.abs(r.ratingDelta) >= 1)
    .sort((a, b) => Math.abs(b.ratingDelta) - Math.abs(a.ratingDelta));

  return {
    metaRating,
    metaSource: champAnalysis.metaSource || 'draftgap',
    cnMeta: champAnalysis.cnMeta || null,
    duoRating,
    matchupRating,
    draftDeltaRating,
    partyVoiceSynergyRating,
    fullGames30d: fullStats.games,
    fullWinrate30d: fullStats.games > 0 ? fullStats.wins / fullStats.games : 0.5,
    patchGames: champAnalysis.games,
    fullDraftResult,
    reasons: sortedReasons,
  };
}

export function assignDraftTiers(candidates, { tierGapElo = DEFAULT_TIER_CONFIG.tierGapElo } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  const gap = Number.isFinite(Number(tierGapElo)) ? Math.max(0, Number(tierGapElo)) : DEFAULT_TIER_CONFIG.tierGapElo;

  const sorted = [...candidates].sort(
    (a, b) =>
      b.draftDeltaRating - a.draftDeltaRating ||
      (b.fullGames30d || 0) - (a.fullGames30d || 0) ||
      String(a.championKey).localeCompare(String(b.championKey)),
  );

  const bestDraftDelta = sorted[0].draftDeltaRating;
  // Only matchup and synergy can qualify a low-pick hero for T1.
  // Keep the raw draft rating intact for winrate display and replay comparisons.
  const canLead = (c) => c.pairEligible ?? (!(c.lanePickShare < DEFAULT_TIER_CONFIG.lowPickShare)
    || (c.matchupRating ?? 0) + (c.duoRating ?? 0) >= DEFAULT_TIER_CONFIG.minInteractionElo);
  const firstAnchor = sorted.find(canLead)?.draftDeltaRating;
  const first = [];
  const rest = [];
  let lowerAnchor;
  let lowerTier = 1;
  for (const item of sorted) {
    const topTierEligible = canLead(item);
    const inFirst = topTierEligible && firstAnchor - item.draftDeltaRating <= gap + 1e-9;
    if (!inFirst && (lowerAnchor === undefined || lowerAnchor - item.draftDeltaRating > gap + 1e-9)) {
      lowerTier++;
      lowerAnchor = item.draftDeltaRating;
    }
    const tier = inFirst ? 1 : lowerTier;
    const tierAnchor = inFirst ? firstAnchor : lowerAnchor;
    (inFirst ? first : rest).push({
      ...item,
      topTierEligible,
      tier,
      tierLabel: `T${tier}`,
      tierAnchorRating: tierAnchor,
      gapFromTierTop: Math.max(0, tierAnchor - item.draftDeltaRating),
      gapFromBestDraft: Math.max(0, bestDraftDelta - item.draftDeltaRating),
    });
  }
  return first.concat(rest);
}

export function computeIntraTierAuxScore({
  personalRating = 0,
  damageBalanceRating = 0,
  partyRating = 0,
  blindRiskRating = 0,
  futureRating = 0,
  config = {},
} = {}) {
  const cfg = { ...DEFAULT_TIER_CONFIG, ...(config || {}) };
  const auxCapElo = Number.isFinite(Number(cfg.auxCapElo)) ? Math.max(0, Number(cfg.auxCapElo)) : DEFAULT_TIER_CONFIG.auxCapElo;

  let personal = clamp(Number(personalRating || 0) * cfg.personalScale, -cfg.personalMaxAbs, cfg.personalMaxAbs);
  let damageBalance = clamp(Number(damageBalanceRating || 0) * cfg.damageScale, cfg.damageMin, cfg.damageMax);
  let party = clamp(Number(partyRating || 0) * cfg.partyScale, cfg.partyMin, cfg.partyMax);

  let blindRisk = clamp(Number(blindRiskRating || 0) * cfg.blindRiskScale, -cfg.blindRiskMax, 0) + 0;
  let future = clamp(Number(futureRating || 0) * cfg.futureScale, cfg.futureMin, cfg.futureMax);

  // 盲选风险与后续搭配只用于层内排序；预测胜率须在共用上限缩放之前单独汇总并限幅，否则会被间接影响
  const predictionAuxiliaryRating = clamp(personal + damageBalance + party, -auxCapElo, auxCapElo) + 0;
  const rawAuxiliaryRating = personal + damageBalance + party + blindRisk + future;
  let auxiliaryRating = rawAuxiliaryRating;

  if (auxCapElo === 0) {
    personal = 0;
    damageBalance = 0;
    party = 0;
    blindRisk = 0;
    future = 0;
    auxiliaryRating = 0;
  } else if (Math.abs(rawAuxiliaryRating) > auxCapElo) {
    const scale = auxCapElo / Math.abs(rawAuxiliaryRating);
    personal *= scale;
    damageBalance *= scale;
    party *= scale;
    blindRisk *= scale;
    future *= scale;
    auxiliaryRating = rawAuxiliaryRating > 0 ? auxCapElo : -auxCapElo;
  }

  return {
    auxiliaryRating,
    rawAuxiliaryRating,
    predictionAuxiliaryRating,
    breakdown: {
      personal,
      damageBalance,
      party,
      blindRisk,
      future,
    },
  };
}

export function rankCandidatesWithTiers(candidates, { tierGapElo, auxCapElo } = {}) {
  const tiered = assignDraftTiers(candidates, { tierGapElo });
  const scored = tiered.map((c) => {
    const aux = computeIntraTierAuxScore({
      personalRating: c.rawPersonalRating ?? c.personalRating,
      damageBalanceRating: c.rawDamageBalanceRating ?? c.damageBalanceRating,
      partyRating: c.rawPartyRating ?? c.partyRating,
      blindRiskRating: c.rawBlindRiskRating,
      futureRating: c.rawFutureRating,
      config: { auxCapElo },
    });
    const intraTierScore = c.draftDeltaRating + aux.auxiliaryRating;
    return {
      ...c,
      auxiliaryRating: aux.auxiliaryRating,
      rawAuxiliaryRating: aux.rawAuxiliaryRating,
      predictionAuxiliaryRating: aux.predictionAuxiliaryRating,
      auxiliaryBreakdown: aux.breakdown,
      intraTierScore,
    };
  });

  scored.sort(
    (a, b) =>
      a.tier - b.tier ||
      b.intraTierScore - a.intraTierScore ||
      b.draftDeltaRating - a.draftDeltaRating ||
      (b.fullGames30d || 0) - (a.fullGames30d || 0) ||
      String(a.championKey).localeCompare(String(b.championKey)),
  );

  return scored;
}

/**
 * 读取某个英雄在指定位置的伤害构成（来自 DraftGap damageProfile）
 */
export function getChampionDamageProfile(dataset, championKey, role) {
  const arr = dataset?.champions?.[String(championKey)]?.dmg?.[role];
  if (!Array.isArray(arr) || arr.length < 3) {
    return { magic: 0, physical: 0, true: 0 };
  }
  return {
    magic: Math.max(0, Number(arr[0] || 0)),
    physical: Math.max(0, Number(arr[1] || 0)),
    true: Math.max(0, Number(arr[2] || 0)),
  };
}

/**
 * 分类单个英雄的伤害类型（AP / AD / 混合 / 未知）
 */
export function classifyChampionDamage(dataset, championKey, role) {
  const dp = getChampionDamageProfile(dataset, championKey, role);
  const total = dp.magic + dp.physical + dp.true;
  if (total <= 0) {
    return { damageType: '未知', magicPct: 0, physicalPct: 0, truePct: 0 };
  }
  const magicPct = Math.round((dp.magic / total) * 1000) / 10;
  const physicalPct = Math.round((dp.physical / total) * 1000) / 10;
  const truePct = Math.round((dp.true / total) * 1000) / 10;
  let damageType = '混合';
  if (magicPct >= 55) damageType = 'AP';
  else if (physicalPct >= 55) damageType = 'AD';
  return { damageType, magicPct, physicalPct, truePct };
}

/**
 * 汇总我方当前阵容的伤害构成并判断是否偏菜刀队 / 全 AP
 */
export function computeTeamDamageDistribution(dataset, teamMap) {
  let magic = 0;
  let physical = 0;
  let trueDmg = 0;
  let pickedCount = 0;

  if (teamMap) {
    for (const [role, championKey] of teamMap.entries()) {
      pickedCount += 1;
      const dp = getChampionDamageProfile(dataset, championKey, role);
      magic += dp.magic;
      physical += dp.physical;
      trueDmg += dp.true;
    }
  }

  const total = magic + physical + trueDmg;
  const magicPct = total > 0 ? Math.round((magic / total) * 1000) / 10 : 0;
  const physicalPct = total > 0 ? Math.round((physical / total) * 1000) / 10 : 0;
  const truePct = total > 0 ? Math.round((trueDmg / total) * 1000) / 10 : 0;

  let imbalance = 'balanced';
  if (pickedCount >= 2 && total > 0) {
    if (magicPct < 22 && physicalPct > 65) imbalance = 'need_ap';
    else if (physicalPct < 22 && magicPct > 65) imbalance = 'need_ad';
  }

  return {
    magic,
    physical,
    true: trueDmg,
    total,
    magicPct,
    physicalPct,
    truePct,
    pickedCount,
    imbalance,
  };
}

export const ARMOR_SCALER_IDS = new Set([
  '54', // 墨菲特
  '33', // 拉莫斯
  '516', // 奥恩
  '897', // 奎桑提
  '526', // 芮尔
  '113', // 瑟庄妮
  '14', // 赛恩
  '44', // 塔里克
  '201', // 布隆
  '78', // 波比
  '89', // 蕾欧娜
]);

export const MR_SCALER_IDS = new Set([
  '3', // 加里奥
  '38', // 卡萨丁
  '36', // 蒙多
  '516', // 奥恩
  '57', // 茂凯
  '154', // 扎克
  '14', // 赛恩
  '223', // 塔姆
  '897', // 奎桑提
]);

function countEnemyMatchingSet(enemyMap, idSet) {
  let count = 0;
  if (!enemyMap) return 0;
  for (const champKey of enemyMap.values()) {
    if (idSet.has(String(champKey))) count += 1;
  }
  return count;
}

/**
 * 温和的 AP/AD 伤害平衡权重（默认 ±5~10 Elo）
 * - 辅助位系数减低为 0.35，避免误伤功能/开团辅助
 * - 已选 2 名队友时按 0.72 倍生效，3~4 名时满额生效
 */
export function computeDamageBalanceBonus({ teamDamage, candidateDmgInfo, myRole, enemyMap }) {
  if (!teamDamage || teamDamage.imbalance === 'balanced' || !candidateDmgInfo) {
    return 0;
  }
  const roleScale = myRole === 4 ? 0.35 : 1.0;
  const countScale = teamDamage.pickedCount >= 3 ? 1.0 : 0.72;
  let bonus = 0;

  if (teamDamage.imbalance === 'need_ap') {
    const enemyArmorScalers = countEnemyMatchingSet(enemyMap, ARMOR_SCALER_IDS);
    if (candidateDmgInfo.magicPct >= 55) {
      bonus = Math.min(10, 7.5 + Math.min(2.5, enemyArmorScalers * 2.0)) * countScale * roleScale;
    } else if (candidateDmgInfo.magicPct >= 35) {
      bonus = 3.0 * countScale * roleScale;
    } else if (candidateDmgInfo.physicalPct >= 70) {
      bonus = -Math.min(7, 5.0 + Math.min(2.0, enemyArmorScalers * 1.5)) * countScale * roleScale;
    }
  } else if (teamDamage.imbalance === 'need_ad') {
    const enemyMrScalers = countEnemyMatchingSet(enemyMap, MR_SCALER_IDS);
    if (candidateDmgInfo.physicalPct >= 55) {
      bonus = Math.min(10, 7.5 + Math.min(2.5, enemyMrScalers * 2.0)) * countScale * roleScale;
    } else if (candidateDmgInfo.physicalPct >= 35) {
      bonus = 3.0 * countScale * roleScale;
    } else if (candidateDmgInfo.magicPct >= 70) {
      bonus = -Math.min(7, 5.0 + Math.min(2.0, enemyMrScalers * 1.5)) * countScale * roleScale;
    }
  }

  return Math.round(bonus * 100) / 100;
}

/**
 * Ban 位推荐：
 * - 对位 Ban (scope='lane')：结合 DraftGap 威胁 + 你的英雄池 + 校准后的个人历史苦主（上限 1.1）
 * - 全局 Ban (scope='global')：跨全部未选敌方位置，排除单一路个人苦主，改为结合所有未锁队友（含你自己）的常用池
 */
export function computeBanSuggestions(
  dataset,
  {
    myRole,
    allyMapWithoutSelf = new Map(),
    enemyMap = new Map(),
    bansSet = new Set(),
    pickedSet = new Set(),
    hoveredSelfKey = null,
    poolChamps = [],
    teammatePools = [],
    personalEnemyStats = {},
    scope = 'lane',
    riskLevel = 'medium',
    cnStats = null,
    limit = 6,
  },
) {
  if (!dataset?.champions) return [];

  const priorGames = PRIOR_GAMES_BY_RISK_LEVEL[riskLevel] ?? PRIOR_GAMES_BY_RISK_LEVEL.medium;
  const isGlobal = scope === 'global';
  const candidateRoles = isGlobal
    ? ROLES.filter((r) => !enemyMap.has(r))
    : [myRole];

  const byChamp = new Map();

  const allyForRole = (role) => {
    const m = new Map(allyMapWithoutSelf);
    if (role === myRole && hoveredSelfKey && !m.has(myRole)) {
      m.set(myRole, String(hoveredSelfKey));
    }
    return m;
  };

  // 全局 Ban：收集所有尚未锁定/预选位置的我方成员英雄池（队友 + 自己）
  const globalAllyPools = [];
  if (isGlobal) {
    const selfLocked = Boolean(hoveredSelfKey || allyMapWithoutSelf.has(myRole));
    if (!selfLocked && poolChamps.length > 0) {
      globalAllyPools.push({
        role: myRole,
        isSelf: true,
        champions: poolChamps.map((pc) => ({
          championKey: String(pc.championKey),
          zhName: dataset.champions[String(pc.championKey)]?.zhName || String(pc.championKey),
          weight: Number(pc.weight || 0),
        })),
      });
    }
    for (const tp of teammatePools || []) {
      if (!tp || typeof tp.role !== 'number' || tp.role < 0 || tp.role > 4) continue;
      if (allyMapWithoutSelf.has(tp.role)) continue;
      if (tp.role === myRole && selfLocked) continue;
      const validChamps = (tp.champions || []).filter((c) => c && c.championKey && Number(c.weight || 0) > 0);
      if (validChamps.length > 0) {
        globalAllyPools.push({
          role: tp.role,
          isSelf: false,
          champions: validChamps.map((c) => ({
            championKey: String(c.championKey),
            zhName: c.zhName || dataset.champions[String(c.championKey)]?.zhName || String(c.championKey),
            weight: Number(c.weight || 0),
          })),
        });
      }
    }
  }

  for (const r of candidateRoles) {
    const roleChamps = [];
    let totalRoleGames = 0;

    for (const champ of Object.values(dataset.champions)) {
      const key = String(champ.key);
      const games = champ.full?.[r]?.[1] || 0;
      const cnEntry = getCnEntry(cnStats, r, key);
      if (games < 300 && !cnEntry) continue;
      totalRoleGames += games;
      if (bansSet.has(key) || pickedSet.has(key)) continue;
      // 永远不推荐 Ban 自己预选的英雄
      if (hoveredSelfKey && key === String(hoveredSelfKey)) continue;
      roleChamps.push({ key, champ, games, cnEntry });
    }
    if ((totalRoleGames <= 0 && !cnStats?.byRole?.[r]) || roleChamps.length === 0) continue;

    const allyAgainst = allyForRole(r);
    const baseEnemyDraftRating = analyzeDraft(dataset, enemyMap, allyAgainst, { riskLevel, cnStats }).totalRating;

    const cnAppearSum = cnStats?.byRole?.[r]
      ? roleChamps.reduce((s, rc) => s + Math.max(0, Number(rc.cnEntry?.appearRate || 0)), 0)
      : 0;
    const useCnPickRate = cnAppearSum > 0;

    // 先算每个候选作为敌方 r 位置选择时的敌方胜率
    const evaluated = roleChamps.map(({ key, champ, games, cnEntry }) => {
      const dgPickRate = totalRoleGames > 0 ? games / totalRoleGames : 0;
      const pickRate = useCnPickRate
        ? cnEntry && cnEntry.appearRate > 0
          ? cnEntry.appearRate / cnAppearSum
          : dgPickRate * 0.15
        : dgPickRate;
      const evalRes = evaluateCandidateForRole(dataset, {
        myRole: r,
        allyMapWithoutSelf: enemyMap,
        enemyMap: allyAgainst,
        candidateKey: key,
        config: { riskLevel, cnStats },
        baseDraftRating: baseEnemyDraftRating,
      });
      const enemyWr = evalRes.fullDraftResult.winrate;
      return { key, champ, games, pickRate, enemyWr };
    });

    const pickSum = evaluated.reduce((s, e) => s + e.pickRate, 0) || 1;
    const expectedWr = evaluated.reduce((s, e) => s + (e.pickRate / pickSum) * e.enemyWr, 0);

    for (const e of evaluated) {
      const metaThreat = e.pickRate * Math.max(0, e.enemyWr - expectedWr) * 1000;
      let poolThreat = 0;
      let poolCounterWrPct = 0;
      let bestPoolHit = null;
      let nemesisThreat = 0;
      let personalNemesis = null;
      let hoverThreat = 0;
      let hoverCounterWrPct = 0;

      // 预选英雄针对性 Ban 加权（未预选时严格为 0）
      if (hoveredSelfKey) {
        const hoverPair = computeMatchupPair(
          dataset,
          myRole,
          String(hoveredSelfKey),
          r,
          e.key,
          priorGames,
        );
        const hoverCounterRating = -hoverPair.rating;
        if (hoverCounterRating > 0) {
          const hoverPickFactor = Math.min(1, 0.25 + e.pickRate * 10);
          hoverThreat =
            r === myRole
              ? Math.min(2.8, (hoverCounterRating / 14) * hoverPickFactor)
              : Math.min(1.4, (hoverCounterRating / 28) * hoverPickFactor);
          hoverCounterWrPct = Math.round((ratingToWinrate(hoverCounterRating) - 0.5) * 1000) / 10;
        }
      }

      if (!isGlobal) {
        // 对位 Ban：克制你的常用英雄池
        if (r === myRole && poolChamps.length > 0) {
          let weightedCounter = 0;
          let wSum = 0;
          for (const pc of poolChamps) {
            const w = Number(pc.weight || 0);
            if (w <= 0) continue;
            const pair = computeMatchupPair(dataset, myRole, String(pc.championKey), r, e.key, priorGames);
            weightedCounter += -pair.rating * w;
            wSum += w;
          }
          if (wSum > 0) {
            const avgCounterRating = weightedCounter / wSum;
            if (avgCounterRating > 0) {
              poolCounterWrPct = Math.round((ratingToWinrate(avgCounterRating) - 0.5) * 1000) / 10;
              poolThreat = e.pickRate * avgCounterRating * 0.25;
            }
          }
        }

        // 对位 Ban：校准个人历史苦主量纲，并按对手登场率缩放，封顶 1.1
        if (r === myRole) {
          const pe = personalEnemyStats?.[Number(e.key)];
          if (
            pe &&
            pe.games >= 3 &&
            (pe.winrate < 0.45 || (pe.avgGoldDiffPerMin !== null && pe.avgGoldDiffPerMin < -20))
          ) {
            const pickFactor = Math.min(1, 0.35 + e.pickRate * 8);
            const rawNemesis =
              Math.max(0, (0.5 - pe.winrate) * 2.0) +
              Math.max(0, -(pe.avgGoldDiffPerMin || 0)) / 100;
            nemesisThreat = Math.min(1.1, rawNemesis * pickFactor);
            personalNemesis = {
              games: pe.games,
              wins: pe.wins,
              winratePct: Math.round(pe.winrate * 1000) / 10,
              avgGoldDiffPerMin: pe.avgGoldDiffPerMin,
            };
          }
        }
      } else if (globalAllyPools.length > 0) {
        // 全局 Ban：排除单一路个人苦主，结合所有未锁定我方成员（队友 + 自己）的常用池
        let bestScoreContribution = 0;
        for (const allyPool of globalAllyPools) {
          let weightedCounter = 0;
          let wSum = 0;
          let topChampName = allyPool.champions[0]?.zhName || '';
          let topChampCounter = -Infinity;

          for (const pc of allyPool.champions) {
            const pair = computeMatchupPair(
              dataset,
              allyPool.role,
              pc.championKey,
              r,
              e.key,
              priorGames,
            );
            const counterRating = -pair.rating;
            weightedCounter += counterRating * pc.weight;
            wSum += pc.weight;
            if (counterRating > topChampCounter) {
              topChampCounter = counterRating;
              topChampName = pc.zhName;
            }
          }

          if (wSum > 0) {
            const avgCounterRating = weightedCounter / wSum;
            if (avgCounterRating > 0) {
              const contrib = e.pickRate * avgCounterRating * (r === allyPool.role ? 0.22 : 0.08);
              poolThreat += contrib;
              const wrPct = Math.round((ratingToWinrate(avgCounterRating) - 0.5) * 1000) / 10;
              if (contrib > bestScoreContribution) {
                bestScoreContribution = contrib;
                poolCounterWrPct = wrPct;
                bestPoolHit = {
                  allyRole: allyPool.role,
                  isSelf: allyPool.isSelf,
                  topChampName,
                  counterWrPct: wrPct,
                };
              }
            }
          }
        }
      }

      const roleScore = metaThreat + poolThreat + nemesisThreat + hoverThreat;
      const prev = byChamp.get(e.key);
      const reasons = [];
      const hoveredSelfZhName = hoveredSelfKey
        ? dataset.champions[String(hoveredSelfKey)]?.zhName || String(hoveredSelfKey)
        : '';
      if (hoveredSelfKey && hoverCounterWrPct >= 0.6) {
        reasons.push(`克制预选(${hoveredSelfZhName}) +${hoverCounterWrPct.toFixed(1)}%`);
      }
      if (e.pickRate >= 0.01) {
        reasons.push(`登场率 ${(e.pickRate * 100).toFixed(1)}%`);
      }
      if (!isGlobal) {
        if (poolCounterWrPct >= 0.4) {
          reasons.push(`克制你的英雄池 +${poolCounterWrPct.toFixed(1)}%`);
        }
        if (personalNemesis) {
          reasons.push(`你打他 ${personalNemesis.games}局${personalNemesis.wins}胜`);
        }
      } else {
        if (bestPoolHit && bestPoolHit.counterWrPct >= 0.5) {
          if (bestPoolHit.isSelf) {
            reasons.push(`克制你的英雄池 +${bestPoolHit.counterWrPct.toFixed(1)}%`);
          } else {
            reasons.push(
              `克制${ROLE_LABELS[bestPoolHit.allyRole]}常用(${bestPoolHit.topChampName}) +${bestPoolHit.counterWrPct.toFixed(1)}%`,
            );
          }
        } else if (e.enemyWr > expectedWr + 0.003) {
          reasons.push(`敌方预测胜率 ${(e.enemyWr * 100).toFixed(1)}%`);
        }
      }
      if (reasons.length === 0) {
        reasons.push(`敌方预测胜率 ${(e.enemyWr * 100).toFixed(1)}%`);
      }

      if (!prev) {
        byChamp.set(e.key, {
          championKey: e.key,
          championId: e.champ.id,
          name: e.champ.name,
          zhName: e.champ.zhName,
          role: r,
          roleLabel: ROLE_LABELS[r],
          score: roleScore,
          bestRoleScore: roleScore,
          pickRatePct: Math.round(e.pickRate * 1000) / 10,
          enemyWinratePct: Math.round(e.enemyWr * 1000) / 10,
          metaThreat,
          poolThreat,
          nemesisThreat,
          hoverThreat,
          hoverCounterWrPct,
          poolCounterWrPct,
          personalNemesis,
          bestPoolHit,
          reasons,
        });
      } else if (roleScore > prev.bestRoleScore) {
        byChamp.set(e.key, {
          ...prev,
          role: r,
          roleLabel: ROLE_LABELS[r],
          score: prev.score + roleScore,
          bestRoleScore: roleScore,
          pickRatePct: Math.max(prev.pickRatePct, Math.round(e.pickRate * 1000) / 10),
          enemyWinratePct: Math.round(e.enemyWr * 1000) / 10,
          metaThreat: prev.metaThreat + metaThreat,
          poolThreat: prev.poolThreat + poolThreat,
          nemesisThreat: prev.nemesisThreat + nemesisThreat,
          hoverThreat: prev.hoverThreat + hoverThreat,
          hoverCounterWrPct: Math.max(prev.hoverCounterWrPct, hoverCounterWrPct),
          poolCounterWrPct: Math.max(prev.poolCounterWrPct, poolCounterWrPct),
          personalNemesis: personalNemesis || prev.personalNemesis,
          bestPoolHit: bestPoolHit || prev.bestPoolHit,
          reasons,
        });
      } else {
        prev.score += roleScore;
        prev.metaThreat += metaThreat;
        prev.poolThreat += poolThreat;
        prev.nemesisThreat += nemesisThreat;
        prev.hoverThreat += hoverThreat;
        prev.hoverCounterWrPct = Math.max(prev.hoverCounterWrPct, hoverCounterWrPct);
      }
    }
  }

  return Array.from(byChamp.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ bestRoleScore, ...item }) => ({
      ...item,
      score: Math.round(item.score * 100) / 100,
      metaThreat: Math.round(item.metaThreat * 100) / 100,
      poolThreat: Math.round(item.poolThreat * 100) / 100,
      nemesisThreat: Math.round(item.nemesisThreat * 100) / 100,
      hoverThreat: Math.round(item.hoverThreat * 100) / 100,
    }));
}
