/**
 * 个人数据加权模型（同一 Elo 量纲）
 * 构成：Δ熟练度 + Δ表现（以同位置自己平均为基准）+ Δ胜率（大先验收缩至自己同位置胜率）
 * 仅作提示不计入总分：历史对位记录、英雄标签
 */

import {
  ALL_PERF_METRIC_KEYS,
  ARCHETYPE_SCOPED_METRICS,
  METRIC_STD_FLOOR,
  getPerformanceProfileGroup,
  getPerformanceWeightProfile,
  resolveChampionArchetype,
} from './champion-archetypes.mjs';
import { ratingToWinrate, winrateToRating } from './draft-engine.mjs';

const DAY_MS = 86400 * 1000;
const HALF_LIFE_DAYS = 180;

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function getMajorPatch(versionStr) {
  if (!versionStr || typeof versionStr !== 'string') return null;
  const parts = versionStr.split('.');
  return parts.length >= 1 && /^\d+$/.test(parts[0]) ? parts[0] : null;
}

function metricOrNull(val) {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function extractPerfMetrics(match) {
  return {
    goldDiffPerMin: metricOrNull(match.goldDiffPerMin),
    xpDiffPerMin: metricOrNull(match.xpDiffPerMin),
    csDiffPerMin: metricOrNull(match.csDiffPerMin),
    dpmDiff: metricOrNull(match.dpmDiff),
    visionAdv: metricOrNull(match.visionAdv),
    teamDamagePct: metricOrNull(match.teamDamagePct),
    killParticipation: metricOrNull(match.killParticipation),
    negDeathsPerMin: metricOrNull(match.deathsPerMin) !== null ? -match.deathsPerMin : null,
    laningAdvFlag: metricOrNull(match.laningAdvFlag),
    damageTakenPerMin: metricOrNull(match.damageTakenPerMin),
    damageMitigatedPerMin: metricOrNull(match.damageMitigatedPerMin),
    damageTakenPct: metricOrNull(match.damageTakenPct),
    ccTimePerMin: metricOrNull(match.ccTimePerMin),
    allyHealShieldPerMin: metricOrNull(match.allyHealShieldPerMin),
    turretDamagePerMin: metricOrNull(match.turretDamagePerMin),
    objectiveDamagePerMin: metricOrNull(match.objectiveDamagePerMin),
  };
}

function computeWeightedStats(items) {
  let wSum = 0;
  let sum = 0;
  for (const [val, w] of items) {
    wSum += w;
    sum += val * w;
  }
  if (wSum <= 0) return { mean: 0, std: 1, wSum: 0 };
  const mean = sum / wSum;
  let varSum = 0;
  for (const [val, w] of items) {
    const d = val - mean;
    varSum += w * d * d;
  }
  const std = Math.sqrt(varSum / wSum);
  return { mean, std, wSum };
}

/**
 * 构建指定位置（targetRole）的个人基线与英雄统计模型
 */
export function buildRolePersonalModel({
  matches = [],
  masteryMap = new Map(),
  targetRole,
  currentPatch = '',
  nowMs = Date.now(),
}) {
  const currentMajor = getMajorPatch(currentPatch);
  const metricKeys = ALL_PERF_METRIC_KEYS;

  const filtered = [];
  for (const m of matches) {
    if (!m) continue;
    if (m.queueId !== 420 && m.queueId !== 440) continue;
    if (m.remake) continue;
    if (m.role !== targetRole) continue;
    if (!m.championId) continue;

    const ageDays = Math.max(0, (nowMs - (m.gameCreation || nowMs)) / DAY_MS);
    const timeWeight = Math.pow(0.5, ageDays / HALF_LIFE_DAYS);
    // 单双排与灵活排位等权合并计算个人经验与表现
    const queueWeight = 1.0;
    const matchMajor = getMajorPatch(m.gameVersion);
    const seasonWeight = currentMajor && matchMajor && currentMajor !== matchMajor ? 0.75 : 1.0;
    const weight = timeWeight * queueWeight * seasonWeight;
    const archInfo = resolveChampionArchetype(m.championId, targetRole);
    const profileGroup = getPerformanceProfileGroup(targetRole, archInfo?.archetype || null);
    filtered.push({
      match: m,
      weight,
      metrics: extractPerfMetrics(m),
      archInfo,
      profileGroup,
    });
  }

  let roleTotalEffGames = 0;
  let roleDecayedWins = 0;
  const roleMetricBuckets = Object.fromEntries(metricKeys.map((k) => [k, []]));
  const groupMetricBuckets = {};

  for (const entry of filtered) {
    roleTotalEffGames += entry.weight;
    if (entry.match.win) roleDecayedWins += entry.weight;
    const grp = entry.profileGroup;
    if (!groupMetricBuckets[grp]) {
      groupMetricBuckets[grp] = {};
    }
    for (const k of metricKeys) {
      const val = entry.metrics[k];
      if (val !== null) {
        roleMetricBuckets[k].push([val, entry.weight]);
        if (ARCHETYPE_SCOPED_METRICS.has(k)) {
          if (!groupMetricBuckets[grp][k]) {
            groupMetricBuckets[grp][k] = { items: [], champIds: new Set() };
          }
          groupMetricBuckets[grp][k].items.push([val, entry.weight]);
          groupMetricBuckets[grp][k].champIds.add(entry.match.championId);
        }
      }
    }
  }

  const roleBaseWinrate = (roleDecayedWins + 5 * 0.5) / (roleTotalEffGames + 5);
  const metricBaselines = {};
  for (const k of metricKeys) {
    const st = computeWeightedStats(roleMetricBuckets[k]);
    metricBaselines[k] = {
      mean: st.mean,
      std: Math.max(st.std, METRIC_STD_FLOOR[k] || 1),
      hasData: st.wSum > 0,
    };
  }

  const groupMetricBaselines = {};
  for (const [grp, buckets] of Object.entries(groupMetricBuckets)) {
    groupMetricBaselines[grp] = {};
    for (const [k, bucket] of Object.entries(buckets)) {
      const st = computeWeightedStats(bucket.items);
      groupMetricBaselines[grp][k] = {
        mean: st.mean,
        std: Math.max(st.std, METRIC_STD_FLOOR[k] || 1),
        hasData: st.wSum > 0,
        wSum: st.wSum,
        distinctChamps: bucket.champIds.size,
      };
    }
  }

  // 按英雄聚合
  const champStats = {};
  for (const entry of filtered) {
    const m = entry.match;
    const w = entry.weight;
    const cid = m.championId;

    if (!champStats[cid]) {
      const archInfo = entry.archInfo;
      champStats[cid] = {
        championId: cid,
        archetype: archInfo?.archetype || null,
        archetypeLabel: archInfo?.label || null,
        rawGames: 0,
        effGames: 0,
        wins: 0,
        decayedWins: 0,
        lastPlayedMs: 0,
        goldDiffSum: 0,
        goldDiffW: 0,
        csDiffSum: 0,
        csDiffW: 0,
        visionAdvSum: 0,
        visionAdvW: 0,
        perfZWeightedSum: 0,
        perfZW: 0,
        perfCoverageSum: 0,
        perfCoverageW: 0,
        opponentStats: {},
      };
    }

    const cs = champStats[cid];
    cs.rawGames += 1;
    cs.effGames += w;
    if (m.win) {
      cs.wins += 1;
      cs.decayedWins += w;
    }
    if ((m.gameCreation || 0) > cs.lastPlayedMs) {
      cs.lastPlayedMs = m.gameCreation || 0;
    }

    if (entry.metrics.goldDiffPerMin !== null) {
      cs.goldDiffSum += entry.metrics.goldDiffPerMin * w;
      cs.goldDiffW += w;
    }
    if (entry.metrics.csDiffPerMin !== null) {
      cs.csDiffSum += entry.metrics.csDiffPerMin * w;
      cs.csDiffW += w;
    }
    if (entry.metrics.visionAdv !== null) {
      cs.visionAdvSum += entry.metrics.visionAdv * w;
      cs.visionAdvW += w;
    }

    // 单局综合标准化表现分（按分路 + 英雄职责权重；职责偏置指标仅在同职责多英雄桶内比较）
    const profile = getPerformanceWeightProfile(targetRole, cs.archetype);
    const totalProfileWeight = Object.values(profile).reduce((sum, pw) => sum + pw, 0);
    let zNum = 0;
    let zDen = 0;
    for (const [k, mw] of Object.entries(profile)) {
      const val = entry.metrics[k];
      if (val === null) continue;
      let base;
      if (ARCHETYPE_SCOPED_METRICS.has(k)) {
        base = groupMetricBaselines[entry.profileGroup]?.[k];
        if (!base?.hasData || base.distinctChamps < 2 || base.wSum < 4) continue;
      } else {
        base = metricBaselines[k];
        if (!base?.hasData) continue;
      }
      const z = clamp((val - base.mean) / base.std, -2.5, 2.5);
      zNum += z * mw;
      zDen += mw;
    }
    const activeCoverage = totalProfileWeight > 0 ? clamp(zDen / totalProfileWeight, 0, 1) : 0;
    cs.perfCoverageSum += activeCoverage * w;
    cs.perfCoverageW += w;
    if (zDen > 0 && activeCoverage > 0) {
      cs.perfZWeightedSum += (zNum / zDen) * w * activeCoverage;
      cs.perfZW += w * activeCoverage;
    }

    // 对位历史记录（仅作提示）
    if (m.opponentChampionId > 0) {
      const oppId = m.opponentChampionId;
      if (!cs.opponentStats[oppId]) {
        cs.opponentStats[oppId] = {
          opponentChampionId: oppId,
          games: 0,
          wins: 0,
          goldDiffSum: 0,
          goldDiffCount: 0,
          csDiffSum: 0,
          csDiffCount: 0,
        };
      }
      const os = cs.opponentStats[oppId];
      os.games += 1;
      if (m.win) os.wins += 1;
      if (entry.metrics.goldDiffPerMin !== null) {
        os.goldDiffSum += entry.metrics.goldDiffPerMin;
        os.goldDiffCount += 1;
      }
      if (entry.metrics.csDiffPerMin !== null) {
        os.csDiffSum += entry.metrics.csDiffPerMin;
        os.csDiffCount += 1;
      }
    }
  }

  for (const cs of Object.values(champStats)) {
    cs.winrate = cs.rawGames > 0 ? cs.wins / cs.rawGames : 0;
    cs.perfZ = cs.perfZW > 0 ? cs.perfZWeightedSum / cs.perfZW : 0;
    cs.avgPerfCoverage = cs.perfCoverageW > 0 ? cs.perfCoverageSum / cs.perfCoverageW : null;
    cs.avgGoldDiffPerMin = cs.goldDiffW > 0 ? cs.goldDiffSum / cs.goldDiffW : null;
    cs.avgCsDiffPerMin = cs.csDiffW > 0 ? cs.csDiffSum / cs.csDiffW : null;
    cs.avgVisionAdv = cs.visionAdvW > 0 ? cs.visionAdvSum / cs.visionAdvW : null;
  }

  return {
    targetRole,
    totalRawGames: filtered.length,
    roleTotalEffGames,
    roleBaseWinrate,
    metricBaselines,
    groupMetricBaselines,
    champStats,
    masteryMap,
  };
}

/**
 * 计算单个英雄的个人加分（与 DraftGap 相同的 Elo 量纲）
 */
export function scoreChampionPersonal(
  roleModel,
  {
    championId,
    predictedEnemyLaneOppId = null,
    masteryEntry = null,
    personalWeight = 1.0,
    personalCapRating = 18,
    nowMs = Date.now(),
  },
) {
  const cid = Number(championId);
  const cs = roleModel?.champStats?.[cid] || null;
  const mastery = masteryEntry || roleModel?.masteryMap?.get?.(cid) || null;
  const masteryPoints = Number(mastery?.championPoints || 0);
  const masteryLevel = Number(mastery?.championLevel || 0);
  const effGames = cs?.effGames || 0;
  const rawGames = cs?.rawGames || 0;
  const lastPlayMs = Math.max(cs?.lastPlayedMs || 0, Number(mastery?.lastPlayTime || 0));
  const daysSinceLastPlay = lastPlayMs > 0 ? Math.max(0, (nowMs - lastPlayMs) / DAY_MS) : Infinity;

  // 1. Δ熟练度（以约 8 局有效对局为 0 基准，温和劝退纯未玩英雄，绝活封顶 +5 Elo）
  let proficiencyRating;
  if (effGames === 0) {
    if (masteryPoints >= 50000) proficiencyRating = -4;
    else if (masteryPoints >= 20000) proficiencyRating = -8;
    else proficiencyRating = -14;
  } else if (effGames < 8) {
    proficiencyRating = -9 * (1 - Math.log1p(effGames) / Math.log1p(8));
  } else {
    proficiencyRating = Math.min(5, 2.0 * Math.log2(effGames / 8));
  }
  // 生疏修正改为 45→225 天渐进平滑衰减（最多扣 35%，避免第 91 天突降）
  const rustDays = Number.isFinite(daysSinceLastPlay) ? Math.max(0, daysSinceLastPlay - 45) : 0;
  const rustRatio = clamp(rustDays / 180, 0, 1);
  if (proficiencyRating > 0 && rustRatio > 0) {
    proficiencyRating *= 1 - 0.35 * rustRatio;
  }
  const isRusty = daysSinceLastPlay > 90 && (rawGames > 0 || masteryPoints >= 30000);

  // 2. Δ表现（拆分真实指标覆盖度 perfCoverage 与评分置信折扣 perfConfidence）
  const hasPerfCoverage = Boolean(
    cs && rawGames > 0 && typeof cs.avgPerfCoverage === 'number' && Number.isFinite(cs.avgPerfCoverage),
  );
  const perfCoverage = hasPerfCoverage ? clamp(cs.avgPerfCoverage, 0, 1) : null;
  const perfConfidence = hasPerfCoverage ? (cs.avgPerfCoverage > 0 ? clamp(cs.avgPerfCoverage, 0.35, 1.0) : 0) : null;
  let performanceRating = 0;
  if (effGames > 0 && cs) {
    const shrunkZ = cs.perfZ * (effGames / (effGames + 8)) * (perfConfidence ?? 1.0);
    performanceRating = clamp(shrunkZ * 20, -7, 7);
  }

  // 3. Δ胜率（大先验收缩 + 置信度阻尼，避免小样本波动悬崖主导排序）
  let winrateRating = 0;
  const baseWr = roleModel?.roleBaseWinrate ?? 0.5;
  let shrunkWr = baseWr;
  if (effGames > 0 && cs) {
    shrunkWr = (cs.decayedWins + 35 * baseWr) / (effGames + 35);
    const rawWrElo = winrateToRating(shrunkWr) - winrateToRating(baseWr);
    const sampleConf = effGames / (effGames + 15);
    winrateRating = clamp(rawWrElo * 0.28 * sampleConf, -4.5, 4.5);
  }

  // 权重与上限缩放（如触达上限，按比例缩放各分项以便明细之和严格等于总个人分）
  let wProf = proficiencyRating * personalWeight;
  let wPerf = performanceRating * personalWeight;
  let wWr = winrateRating * personalWeight;
  let personalRating = wProf + wPerf + wWr;

  const cap = Math.max(0, Number(personalCapRating || 0));
  if (cap === 0) {
    wProf = 0;
    wPerf = 0;
    wWr = 0;
    personalRating = 0;
  } else if (Math.abs(personalRating) > cap) {
    const scale = cap / Math.abs(personalRating);
    wProf *= scale;
    wPerf *= scale;
    wWr *= scale;
    personalRating = personalRating > 0 ? cap : -cap;
  }

  // 非计分标签（收紧「绝活」门槛，避免 12 局 7 胜等小样本误标）
  let tag;
  if (rawGames === 0 && masteryPoints < 20000) {
    tag = '未玩过';
  } else if (isRusty) {
    tag = '很久没玩';
  } else if (rawGames >= 15 && effGames >= 12 && (shrunkWr >= baseWr + 0.015 || cs.perfZ >= 0.25)) {
    tag = '绝活';
  } else if (rawGames >= 5 || masteryPoints >= 50000) {
    tag = '熟练';
  } else {
    tag = '练英雄';
  }

  // 个人历史对位提示（仅 >= 2 局显示，不计入总分）
  let personalMatchupHint = null;
  if (predictedEnemyLaneOppId && cs?.opponentStats?.[predictedEnemyLaneOppId]) {
    const os = cs.opponentStats[predictedEnemyLaneOppId];
    if (os.games >= 2) {
      personalMatchupHint = {
        opponentChampionId: os.opponentChampionId,
        games: os.games,
        wins: os.wins,
        avgGoldDiffPerMin: os.goldDiffCount > 0 ? Math.round((os.goldDiffSum / os.goldDiffCount) * 10) / 10 : null,
        avgCsDiffPerMin: os.csDiffCount > 0 ? Math.round((os.csDiffSum / os.csDiffCount) * 100) / 100 : null,
      };
    }
  }

  const archInfo = resolveChampionArchetype(cid, roleModel?.targetRole);
  return {
    proficiencyRating: wProf,
    performanceRating: wPerf,
    winrateRating: wWr,
    personalRating,
    archetype: archInfo?.archetype || null,
    archetypeLabel: archInfo?.label || null,
    perfCoverage: perfCoverage !== null ? Math.round(perfCoverage * 100) / 100 : null,
    perfConfidence: perfConfidence !== null ? Math.round(perfConfidence * 100) / 100 : null,
    rawGames,
    effGames: Math.round(effGames * 10) / 10,
    wins: cs?.wins || 0,
    winrate: cs ? cs.winrate : null,
    avgGoldDiffPerMin: cs?.avgGoldDiffPerMin !== null && cs?.avgGoldDiffPerMin !== undefined ? Math.round(cs.avgGoldDiffPerMin * 10) / 10 : null,
    avgCsDiffPerMin: cs?.avgCsDiffPerMin !== null && cs?.avgCsDiffPerMin !== undefined ? Math.round(cs.avgCsDiffPerMin * 100) / 100 : null,
    avgVisionAdv: cs?.avgVisionAdv !== null && cs?.avgVisionAdv !== undefined ? Math.round(cs.avgVisionAdv * 100) / 100 : null,
    masteryPoints,
    masteryLevel,
    daysSinceLastPlay: Number.isFinite(daysSinceLastPlay) ? Math.round(daysSinceLastPlay) : null,
    tag,
    personalMatchupHint,
    // 方便 UI 直接展示的约略胜率差
    winrateDeltaPct: (ratingToWinrate(personalRating) - 0.5) * 100,
  };
}

/**
 * 汇总该位置下对每个敌方对线英雄的历史总战绩（用于 Ban 位苦主加权）
 */
export function buildRoleEnemyNemesisStats(roleModel) {
  const agg = {};
  if (!roleModel?.champStats) return agg;

  for (const cs of Object.values(roleModel.champStats)) {
    for (const os of Object.values(cs.opponentStats || {})) {
      const oppId = os.opponentChampionId;
      if (!oppId) continue;
      if (!agg[oppId]) {
        agg[oppId] = {
          opponentChampionId: oppId,
          games: 0,
          wins: 0,
          goldDiffSum: 0,
          goldDiffCount: 0,
          csDiffSum: 0,
          csDiffCount: 0,
        };
      }
      const entry = agg[oppId];
      entry.games += os.games;
      entry.wins += os.wins;
      entry.goldDiffSum += os.goldDiffSum;
      entry.goldDiffCount += os.goldDiffCount;
      entry.csDiffSum += os.csDiffSum;
      entry.csDiffCount += os.csDiffCount;
    }
  }

  const out = {};
  for (const [oppId, entry] of Object.entries(agg)) {
    out[oppId] = {
      opponentChampionId: entry.opponentChampionId,
      games: entry.games,
      wins: entry.wins,
      winrate: entry.games > 0 ? entry.wins / entry.games : 0.5,
      avgGoldDiffPerMin: entry.goldDiffCount > 0 ? Math.round((entry.goldDiffSum / entry.goldDiffCount) * 10) / 10 : null,
      avgCsDiffPerMin: entry.csDiffCount > 0 ? Math.round((entry.csDiffSum / entry.csDiffCount) * 100) / 100 : null,
    };
  }
  return out;
}

/**
 * 获取当前位置最常玩的 Top N 英雄及其归一化权重（用于 Ban 位克制计算）
 */
export function getTopPoolChamps(roleModel, limit = 5) {
  if (!roleModel?.champStats) return [];
  const items = Object.values(roleModel.champStats)
    .filter((cs) => cs.rawGames >= 2 && cs.effGames > 0)
    .sort((a, b) => b.effGames - a.effGames)
    .slice(0, limit);
  const sum = items.reduce((s, cs) => s + cs.effGames, 0);
  if (sum <= 0) return [];
  return items.map((cs) => ({
    championKey: String(cs.championId),
    effGames: Math.round(cs.effGames * 10) / 10,
    weight: cs.effGames / sum,
  }));
}
