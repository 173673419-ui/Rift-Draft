/**
 * 个人位置档案（v0.14.0）
 * - 纯本地零网络分析：聚合长期与近期排位战绩、英雄熟练度与常用英雄
 * - 严格区分「实力（strength）」与「数据可信度（confidence）」，数据缺失绝不评为低实力
 * - 按账号隔离持久化手动偏好（主位/副位/锁定/排除），并输出脱敏可共享摘要（供 v0.16.0 使用）
 */

import fs from 'node:fs';
import path from 'node:path';
import { ROLE_LABELS } from './draft-engine.mjs';
import { buildRolePersonalModel, scoreChampionPersonal } from './personal-scorer.mjs';

export const ROLE_PROFILE_SCHEMA_VERSION = 1;
export const RECENT_WINDOW_DAYS = 30;
export const FALLBACK_RECENT_MAX_DAYS = 90;
export const FALLBACK_RECENT_MAX_GAMES = 20;

const DAY_MS = 86400 * 1000;
const HALF_LIFE_DAYS = 180;
const VALID_ROLE_IDS = [0, 1, 2, 3, 4];

const PATTERN_LABELS = Object.freeze({
  new_account: '新账号 / 缺少记录',
  low_sample: '样本偏少',
  role_shift: '近期位置转移',
  flex_fill: '多路补位',
  clear_main: '主位明确',
});

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function round1(n) {
  return Math.round(Number(n || 0) * 10) / 10 + 0;
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100 + 0;
}

function isValidRole(r) {
  return Number.isInteger(r) && r >= 0 && r <= 4;
}

function finiteOrNull(val) {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function uniqueSortedRoles(list) {
  if (!Array.isArray(list)) return [];
  const set = new Set();
  for (const item of list) {
    const r = Number(item);
    if (isValidRole(r)) set.add(r);
  }
  return Array.from(set).sort((a, b) => a - b);
}

export function buildRoleProfileCachePath(cacheDir, accountKey) {
  const safeKey = String(accountKey || 'OFFLINE_LOCAL').replace(/[^A-Za-z0-9_-]/g, '_');
  return path.join(cacheDir, `role-profile-${safeKey}.json`);
}

export function createDefaultRolePreferences() {
  return {
    primaryRole: null,
    secondaryRole: null,
    lockedRoles: [],
    excludedRoles: [],
    updatedAt: null,
  };
}

export function normalizeRolePreferences(raw) {
  const base = createDefaultRolePreferences();
  if (!raw || typeof raw !== 'object') return base;

  const excludedSet = new Set(uniqueSortedRoles(raw.excludedRoles));
  const lockedRoles = uniqueSortedRoles(raw.lockedRoles).filter((r) => !excludedSet.has(r));

  let primaryRole = raw.primaryRole !== null && raw.primaryRole !== undefined ? Number(raw.primaryRole) : null;
  if (!isValidRole(primaryRole) || excludedSet.has(primaryRole)) primaryRole = null;

  let secondaryRole = raw.secondaryRole !== null && raw.secondaryRole !== undefined ? Number(raw.secondaryRole) : null;
  if (!isValidRole(secondaryRole) || excludedSet.has(secondaryRole) || secondaryRole === primaryRole) {
    secondaryRole = null;
  }

  return {
    primaryRole,
    secondaryRole,
    lockedRoles,
    excludedRoles: Array.from(excludedSet).sort((a, b) => a - b),
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt : null,
  };
}

export function applyRolePreferenceAction(currentPrefs, payload, nowIso = new Date().toISOString()) {
  const cur = normalizeRolePreferences(currentPrefs);
  if (!payload || typeof payload !== 'object') {
    return { ok: false, error: '无效的位置偏好请求' };
  }

  const action = typeof payload.action === 'string' ? payload.action.trim() : '';
  if (!action) {
    const next = normalizeRolePreferences({
      primaryRole: Object.hasOwn(payload, 'primaryRole') ? payload.primaryRole : cur.primaryRole,
      secondaryRole: Object.hasOwn(payload, 'secondaryRole') ? payload.secondaryRole : cur.secondaryRole,
      lockedRoles: Object.hasOwn(payload, 'lockedRoles') ? payload.lockedRoles : cur.lockedRoles,
      excludedRoles: Object.hasOwn(payload, 'excludedRoles') ? payload.excludedRoles : cur.excludedRoles,
      updatedAt: nowIso,
    });
    return { ok: true, preferences: next };
  }

  if (action === 'reset') {
    return {
      ok: true,
      preferences: {
        ...createDefaultRolePreferences(),
        updatedAt: nowIso,
      },
    };
  }

  const role = Number(payload.role);
  if (!isValidRole(role)) {
    return { ok: false, error: '无效的分路编号（需为 0~4）' };
  }

  let { primaryRole, secondaryRole } = cur;
  const lockedSet = new Set(cur.lockedRoles);
  const excludedSet = new Set(cur.excludedRoles);

  if (action === 'setPrimary') {
    if (primaryRole === role) {
      primaryRole = null;
    } else {
      primaryRole = role;
      excludedSet.delete(role);
      if (secondaryRole === role) secondaryRole = null;
    }
  } else if (action === 'setSecondary') {
    if (secondaryRole === role) {
      secondaryRole = null;
    } else {
      secondaryRole = role;
      excludedSet.delete(role);
      if (primaryRole === role) primaryRole = null;
    }
  } else if (action === 'toggleLock') {
    if (lockedSet.has(role)) {
      lockedSet.delete(role);
    } else {
      lockedSet.add(role);
      excludedSet.delete(role);
    }
  } else if (action === 'toggleExclude') {
    if (excludedSet.has(role)) {
      excludedSet.delete(role);
    } else {
      excludedSet.add(role);
      lockedSet.delete(role);
      if (primaryRole === role) primaryRole = null;
      if (secondaryRole === role) secondaryRole = null;
    }
  } else if (action === 'clearRole') {
    lockedSet.delete(role);
    excludedSet.delete(role);
    if (primaryRole === role) primaryRole = null;
    if (secondaryRole === role) secondaryRole = null;
  } else {
    return { ok: false, error: `不支持的位置偏好操作: ${action}` };
  }

  return {
    ok: true,
    preferences: normalizeRolePreferences({
      primaryRole,
      secondaryRole,
      lockedRoles: Array.from(lockedSet),
      excludedRoles: Array.from(excludedSet),
      updatedAt: nowIso,
    }),
  };
}

export function loadRolePreferences(cacheDir, accountKey) {
  if (!cacheDir) return createDefaultRolePreferences();
  const file = buildRoleProfileCachePath(cacheDir, accountKey);
  if (!fs.existsSync(file)) return createDefaultRolePreferences();
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object') return createDefaultRolePreferences();
    return normalizeRolePreferences(raw.preferences ?? raw);
  } catch {
    return createDefaultRolePreferences();
  }
}

export function saveRolePreferences(cacheDir, accountKey, prefs) {
  if (!cacheDir) return normalizeRolePreferences(prefs);
  const file = buildRoleProfileCachePath(cacheDir, accountKey);
  const normalized = normalizeRolePreferences(prefs);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmpFile = `${file}.tmp`;
  fs.writeFileSync(
    tmpFile,
    JSON.stringify(
      {
        schemaVersion: ROLE_PROFILE_SCHEMA_VERSION,
        preferences: normalized,
      },
      null,
      2,
    ),
    'utf8',
  );
  fs.renameSync(tmpFile, file);
  return normalized;
}

function computeStreak(sortedMatchesDesc) {
  if (!sortedMatchesDesc.length) return 0;
  const firstWin = Boolean(sortedMatchesDesc[0].win);
  let run = 0;
  for (const m of sortedMatchesDesc) {
    if (Boolean(m.win) === firstWin) run += 1;
    else break;
  }
  return run >= 2 ? (firstWin ? run : -run) : 0;
}

function computeAbsoluteRolePerfIndex(roleMatches, role) {
  if (!Array.isArray(roleMatches) || roleMatches.length === 0) {
    return { perfIndex: null, metricCoverage: 0 };
  }
  const defs =
    role === 4
      ? [
          { key: 'visionAdv', w: 0.28, fn: (m) => finiteOrNull(m.visionAdv) !== null ? m.visionAdv / 0.28 : null },
          { key: 'kp', w: 0.24, fn: (m) => finiteOrNull(m.killParticipation) !== null ? (m.killParticipation - 0.58) / 0.14 : null },
          { key: 'dpm', w: 0.20, fn: (m) => finiteOrNull(m.deathsPerMin) !== null ? (0.18 - m.deathsPerMin) / 0.08 : null },
          { key: 'gold', w: 0.16, fn: (m) => finiteOrNull(m.goldDiffPerMin) !== null ? m.goldDiffPerMin / 50 : null },
          { key: 'xp', w: 0.12, fn: (m) => finiteOrNull(m.xpDiffPerMin) !== null ? m.xpDiffPerMin / 50 : null },
        ]
      : [
          { key: 'gold', w: 0.26, fn: (m) => finiteOrNull(m.goldDiffPerMin) !== null ? m.goldDiffPerMin / 70 : null },
          { key: 'cs', w: 0.18, fn: (m) => finiteOrNull(m.csDiffPerMin) !== null ? m.csDiffPerMin / 1.0 : null },
          { key: 'dmg', w: 0.20, fn: (m) => finiteOrNull(m.dpmDiff) !== null ? m.dpmDiff / 150 : null },
          { key: 'dpm', w: 0.18, fn: (m) => finiteOrNull(m.deathsPerMin) !== null ? (0.18 - m.deathsPerMin) / 0.08 : null },
          {
            key: 'kp',
            w: 0.18,
            fn: (m) => {
              const kp = finiteOrNull(m.killParticipation);
              if (kp === null) return null;
              return (kp - (role === 1 ? 0.56 : 0.50)) / 0.15;
            },
          },
        ];

  let scoreNum = 0;
  let scoreDen = 0;
  let coverageSum = 0;
  let weightSum = 0;
  for (const m of roleMatches) {
    const mw = finiteOrNull(m._weight) ?? 1;
    let gameNum = 0;
    let gameDen = 0;
    for (const d of defs) {
      const z = d.fn(m);
      if (z === null) continue;
      gameNum += clamp(z, -2, 2) * d.w;
      gameDen += d.w;
    }
    coverageSum += gameDen * mw;
    weightSum += mw;
    if (gameDen > 0) {
      scoreNum += (gameNum / gameDen) * mw * gameDen;
      scoreDen += mw * gameDen;
    }
  }
  const metricCoverage = weightSum > 0 ? clamp(coverageSum / weightSum, 0, 1) : 0;
  if (scoreDen <= 0) {
    return { perfIndex: null, metricCoverage: 0 };
  }
  return {
    perfIndex: round2(scoreNum / scoreDen),
    metricCoverage: round2(metricCoverage),
  };
}

function buildMasteryByRole(masteryMap, dataset) {
  const byRole = VALID_ROLE_IDS.map(() => []);
  const roleScores = VALID_ROLE_IDS.map(() => 0);
  if (!masteryMap || typeof masteryMap.entries !== 'function' || !dataset?.champions) {
    return { byRole, roleScores };
  }

  for (const [cidRaw, entry] of masteryMap.entries()) {
    const cid = Number(cidRaw);
    const points = Number(entry?.championPoints || 0);
    if (!Number.isInteger(cid) || cid <= 0 || points < 20000) continue;
    const meta = dataset.champions[String(cid)];
    if (!meta?.full || typeof meta.full !== 'object') continue;

    let totalGames = 0;
    const roleGames = [];
    for (const r of VALID_ROLE_IDS) {
      const g = Number(meta.full[r]?.[1] || 0);
      totalGames += g;
      roleGames.push([r, g]);
    }
    if (totalGames <= 0) continue;
    roleGames.sort((a, b) => b[1] - a[1]);
    const topRole = roleGames[0][0];

    for (const [r, g] of roleGames) {
      const share = g / totalGames;
      if (r === topRole || share >= 0.15) {
        byRole[r].push({
          championId: cid,
          zhName: meta.zhName || meta.name || String(cid),
          masteryPoints: points,
          masteryLevel: Number(entry?.championLevel || 0),
          roleShare: round2(share),
        });
        roleScores[r] += Math.min(200000, points) * share;
      }
    }
  }

  for (const r of VALID_ROLE_IDS) {
    byRole[r].sort((a, b) => b.masteryPoints - a.masteryPoints || b.roleShare - a.roleShare);
  }
  return { byRole, roleScores };
}

function pickEffectiveRoles(inferred, prefs, roleMap) {
  const excludedSet = new Set(prefs.excludedRoles);
  const lockedSet = new Set(prefs.lockedRoles);

  const isEligible = (r) => isValidRole(r) && !excludedSet.has(r);

  // 主位置优先级：手动主位 > 自动主位（未被排除）> 锁定位置中综合最靠前的 > 其余未排除且有数据的位置
  let primaryRole = null;
  let primarySource = 'none';
  if (isEligible(prefs.primaryRole)) {
    primaryRole = prefs.primaryRole;
    primarySource = 'manual';
  } else if (isEligible(inferred.primaryRole)) {
    primaryRole = inferred.primaryRole;
    primarySource = lockedSet.has(primaryRole) ? 'locked' : 'auto';
  } else {
    const lockedFallback = prefs.lockedRoles
      .filter(isEligible)
      .sort((a, b) => (roleMap[b]?.affinity || 0) - (roleMap[a]?.affinity || 0))[0];
    if (isValidRole(lockedFallback)) {
      primaryRole = lockedFallback;
      primarySource = 'locked';
    } else {
      const autoFallback = VALID_ROLE_IDS.filter(isEligible)
        .filter((r) => roleMap[r].longTerm.games > 0 || roleMap[r].masteryReserves.length > 0)
        .sort((a, b) => roleMap[b].affinity - roleMap[a].affinity)[0];
      if (isValidRole(autoFallback)) {
        primaryRole = autoFallback;
        primarySource = 'auto';
      }
    }
  }

  // 副位置优先级：手动副位（不等于主位）> 自动副位 > 自动主位（若主位被手动改为他路）> 其余锁定/有数据位置
  let secondaryRole = null;
  let secondarySource = 'none';
  const isSecEligible = (r) => isEligible(r) && r !== primaryRole;
  if (isSecEligible(prefs.secondaryRole)) {
    secondaryRole = prefs.secondaryRole;
    secondarySource = 'manual';
  } else if (isSecEligible(inferred.secondaryRole)) {
    secondaryRole = inferred.secondaryRole;
    secondarySource = lockedSet.has(secondaryRole) ? 'locked' : 'auto';
  } else if (isSecEligible(inferred.primaryRole)) {
    secondaryRole = inferred.primaryRole;
    secondarySource = lockedSet.has(secondaryRole) ? 'locked' : 'auto';
  } else {
    const lockedSec = prefs.lockedRoles
      .filter(isSecEligible)
      .sort((a, b) => (roleMap[b]?.affinity || 0) - (roleMap[a]?.affinity || 0))[0];
    if (isValidRole(lockedSec)) {
      secondaryRole = lockedSec;
      secondarySource = 'locked';
    } else {
      const autoSec = VALID_ROLE_IDS.filter(isSecEligible)
        .filter((r) => roleMap[r].longTerm.games > 0 || roleMap[r].masteryReserves.length > 0)
        .sort((a, b) => roleMap[b].affinity - roleMap[a].affinity)[0];
      if (isValidRole(autoSec)) {
        secondaryRole = autoSec;
        secondarySource = 'auto';
      }
    }
  }

  const hasManualOverrides = Boolean(
    prefs.primaryRole !== null ||
      prefs.secondaryRole !== null ||
      prefs.lockedRoles.length > 0 ||
      prefs.excludedRoles.length > 0,
  );

  return {
    primaryRole,
    secondaryRole,
    primarySource,
    secondarySource,
    lockedRoles: prefs.lockedRoles,
    excludedRoles: prefs.excludedRoles,
    hasManualOverrides,
  };
}

/**
 * 构建完整个人位置档案（五路实力/可信度/近期与长期表现/常用英雄/推断依据/手动偏好）
 */
export function buildPersonalRoleProfile({
  matches = [],
  masteryMap = new Map(),
  preferences = null,
  dataset = null,
  currentPatch = '',
  nowMs = Date.now(),
  partyOverview = null,
} = {}) {
  const prefs = normalizeRolePreferences(preferences);

  // 1. 过滤有效排位非重开对局并按时间倒序
  const ranked = [];
  for (const m of Array.isArray(matches) ? matches : []) {
    if (!m || m.remake) continue;
    if (m.queueId !== 420 && m.queueId !== 440) continue;
    if (!isValidRole(m.role)) continue;
    if (!(Number(m.championId) > 0)) continue;
    const createdMs = Number(m.gameCreation || 0);
    const ageDays = createdMs > 0 ? Math.max(0, (nowMs - createdMs) / DAY_MS) : HALF_LIFE_DAYS;
    const weight = Math.pow(0.5, ageDays / HALF_LIFE_DAYS);
    ranked.push({ ...m, _ageDays: ageDays, _weight: weight });
  }
  ranked.sort((a, b) => Number(b.gameCreation || 0) - Number(a.gameCreation || 0));

  const totalRawGames = ranked.length;
  const totalEffGames = ranked.reduce((s, m) => s + m._weight, 0);

  // 2. 自适应近期窗口：近 30 天 >= 10 局优先用近 30 天；否则取 90 天内最多 20 局
  const within30d = ranked.filter((m) => m._ageDays <= RECENT_WINDOW_DAYS);
  let recentMatches;
  let recentWindowLabel;
  if (totalRawGames === 0 || within30d.length >= 10) {
    recentMatches = within30d;
    recentWindowLabel = '近30天';
  } else {
    recentMatches = ranked.filter((m) => m._ageDays <= FALLBACK_RECENT_MAX_DAYS).slice(0, FALLBACK_RECENT_MAX_GAMES);
    recentWindowLabel = '近20场';
  }
  const totalRecentGames = recentMatches.length;

  const { byRole: masteryByRole, roleScores: masteryRoleScores } = buildMasteryByRole(masteryMap, dataset);
  const totalMasteryScore = masteryRoleScores.reduce((s, v) => s + v, 0);

  const getChampName = (cid) => dataset?.champions?.[String(cid)]?.zhName || String(cid);
  const lockedSet = new Set(prefs.lockedRoles);
  const excludedSet = new Set(prefs.excludedRoles);

  // 3. 逐分路计算
  const roles = VALID_ROLE_IDS.map((role) => {
    const roleMatches = ranked.filter((m) => m.role === role);
    const roleRecent = recentMatches.filter((m) => m.role === role);
    const roleModel = buildRolePersonalModel({
      matches: ranked,
      masteryMap,
      targetRole: role,
      currentPatch,
      nowMs,
    });

    const rawGames = roleMatches.length;
    const effGames = roleModel.roleTotalEffGames;
    const wins = roleMatches.filter((m) => Boolean(m.win)).length;
    const winrate = rawGames > 0 ? round1((wins / rawGames) * 100) : null;
    const decayedWins = roleMatches.reduce((s, m) => s + (m.win ? m._weight : 0), 0);
    const shrunkWr = effGames > 0 ? (decayedWins + 20 * 0.5) / (effGames + 20) : null;
    const longPerf = computeAbsoluteRolePerfIndex(roleMatches, role);

    const recentGames = roleRecent.length;
    const recentWins = roleRecent.filter((m) => Boolean(m.win)).length;
    const recentWr = recentGames > 0 ? round1((recentWins / recentGames) * 100) : null;
    const recentShare = totalRecentGames > 0 ? recentGames / totalRecentGames : null;
    const streak = computeStreak(roleRecent);
    const recentPerf = recentGames >= 3 ? computeAbsoluteRolePerfIndex(roleRecent, role) : { perfIndex: null, metricCoverage: 0 };

    // 近期状态
    let form = 'inactive';
    let formLabel = '近期未出战';
    let trendVsLongTerm = null;
    if (recentGames > 0 && recentGames < 3) {
      form = 'insufficient';
      formLabel = `样本少 (${recentGames}局)`;
    } else if (recentGames >= 3) {
      const rWrRatio = recentWins / recentGames;
      const baseRatio = shrunkWr ?? 0.5;
      if (recentWr !== null && winrate !== null) {
        const diff = recentWr - winrate;
        if (diff >= 10) trendVsLongTerm = 'up';
        else if (diff <= -10) trendVsLongTerm = 'down';
        else trendVsLongTerm = 'flat';
      }
      if (streak <= -3 || (recentGames >= 5 && rWrRatio <= 0.32 && (recentPerf.perfIndex ?? 0) < -0.15)) {
        form = 'cold';
        formLabel = streak <= -3 ? `${Math.abs(streak)}连败` : '近期偏低迷';
      } else if (streak >= 3 || (recentGames >= 5 && rWrRatio >= 0.65 && rWrRatio >= baseRatio + 0.08)) {
        form = 'hot';
        formLabel = streak >= 3 ? `${streak}连胜` : '手感火热';
      } else {
        form = 'steady';
        formLabel = '状态平稳';
      }
    }

    // 常用英雄（最多 8 名，与 party-pool TRUSTED_POOL_LIMIT 对齐，避免禁选后队友池见底）
    const recentCountByChamp = new Map();
    for (const m of roleRecent) {
      recentCountByChamp.set(m.championId, (recentCountByChamp.get(m.championId) || 0) + 1);
    }
    const topChampions = Object.values(roleModel.champStats)
      .sort((a, b) => b.effGames - a.effGames || b.rawGames - a.rawGames || a.championId - b.championId)
      .slice(0, 8)
      .map((cs) => {
        const scored = scoreChampionPersonal(roleModel, { championId: cs.championId, nowMs });
        return {
          championId: cs.championId,
          zhName: getChampName(cs.championId),
          archetype: scored.archetype,
          archetypeLabel: scored.archetypeLabel,
          games: cs.rawGames,
          effGames: round1(cs.effGames),
          wins: cs.wins,
          winrate: cs.rawGames > 0 ? round1((cs.wins / cs.rawGames) * 100) : null,
          tag: scored.tag,
          recentGames: recentCountByChamp.get(cs.championId) || 0,
          daysSinceLastPlay: scored.daysSinceLastPlay,
          personalRating: round2(scored.personalRating),
        };
      });

    const playedIds = new Set(topChampions.map((c) => c.championId));
    const masteryReserves = masteryByRole[role]
      .filter((item) => !playedIds.has(item.championId))
      .slice(0, 3);

    // 实力（严格与缺失数据隔离：0 局或极小样本绝不评为偏弱）
    let strength;
    if (rawGames === 0 || effGames < 0.5) {
      strength = { score: null, tier: 'unknown', label: '暂无评估' };
    } else if (rawGames < 5 || effGames < 3) {
      strength = { score: null, tier: 'insufficient', label: '样本不足' };
    } else {
      const wrPart = ((shrunkWr ?? 0.5) - 0.5) * 140;
      const perfPart = longPerf.perfIndex !== null ? longPerf.perfIndex * 12 : 0;
      const score = Math.round(clamp(50 + wrPart + perfPart, 15, 85));
      const tier = score >= 60 ? 'strong' : score >= 46 ? 'solid' : 'weak';
      const label = tier === 'strong' ? '较强' : tier === 'solid' ? '稳定' : '偏弱';
      strength = { score, tier, label };
    }

    // 数据可信度（独立于胜率与实力）
    let confidence;
    if (rawGames === 0) {
      if (masteryReserves.length > 0) {
        confidence = {
          score: Math.min(20, 8 + masteryReserves.length * 4),
          level: 'low',
          label: '样本不足',
          note: '无排位记录，仅参考英雄熟练度',
        };
      } else {
        confidence = {
          score: 0,
          level: 'none',
          label: '无数据',
          note: '暂无排位与熟练度记录',
        };
      }
    } else {
      const sampleConf = effGames / (effGames + 15);
      const recencyConf = recentGames >= 8 ? 1.0 : recentGames >= 3 ? 0.88 : recentGames >= 1 ? 0.75 : 0.65;
      const metricConf = 0.8 + 0.2 * longPerf.metricCoverage;
      const score = Math.round(clamp(sampleConf * recencyConf * metricConf, 0.05, 1) * 100);
      const level = score >= 70 ? 'high' : score >= 40 ? 'medium' : 'low';
      const label = level === 'high' ? '可信度高' : level === 'medium' ? '可信度中' : '样本不足';
      const note =
        rawGames < 8
          ? `仅 ${rawGames} 局记录，结论仅供参考`
          : recentGames < 3
            ? `${recentWindowLabel}仅 ${recentGames} 局，主要依据长期记录`
            : `样本 ${rawGames} 局（${recentWindowLabel} ${recentGames} 局）`;
      confidence = { score, level, label, note };
    }

    const longTermShare = totalRawGames > 0 ? rawGames / totalRawGames : 0;
    const recentWeight = 0.45 * (totalRecentGames / (totalRecentGames + 10));
    const masteryShare = totalMasteryScore > 0 ? masteryRoleScores[role] / totalMasteryScore : 0;
    const affinity =
      totalRawGames > 0
        ? (1 - recentWeight) * longTermShare + recentWeight * (recentShare ?? longTermShare)
        : masteryShare;

    const willingness = excludedSet.has(role)
      ? 'excluded'
      : lockedSet.has(role)
        ? 'locked'
        : prefs.primaryRole === role || prefs.secondaryRole === role
          ? 'preferred'
          : 'auto';

    let competency;
    const sampleInsufficient = rawGames < 8 || recentGames < 3;
    if (excludedSet.has(role)) {
      competency = { status: 'excluded', label: '已排除', sampleInsufficient };
    } else if (rawGames >= 10 && effGames >= 6 && (strength.tier === 'strong' || strength.tier === 'solid')) {
      competency = { status: 'ready', label: '可稳打', sampleInsufficient };
    } else if (rawGames >= 3 || masteryReserves.length > 0 || lockedSet.has(role)) {
      competency = {
        status: 'playable',
        label: rawGames === 0 ? '熟练度备选' : sampleInsufficient ? '可补位（样本不足）' : '可补位',
        sampleInsufficient,
      };
    } else {
      competency = { status: 'unverified', label: '待验证', sampleInsufficient: true };
    }

    return {
      role,
      roleLabel: ROLE_LABELS[role],
      longTerm: {
        games: rawGames,
        effGames: round1(effGames),
        wins,
        winrate,
        shrunkWinrate: shrunkWr !== null ? round1(shrunkWr * 100) : null,
        share: totalRawGames > 0 ? round2(longTermShare) : null,
        perfIndex: longPerf.perfIndex,
        metricCoverage: longPerf.metricCoverage,
      },
      recent: {
        games: recentGames,
        wins: recentWins,
        winrate: recentWr,
        share: recentShare !== null ? round2(recentShare) : null,
        streak,
        perfIndex: recentPerf.perfIndex,
        form,
        formLabel,
        trendVsLongTerm,
      },
      strength,
      confidence,
      topChampions,
      masteryReserves,
      willingness,
      competency,
      affinity: round2(affinity),
    };
  });

  // 4. 自动推断主副位置及依据
  const byAffinity = [...roles].sort((a, b) => b.affinity - a.affinity || b.longTerm.games - a.longTerm.games || a.role - b.role);
  const byLong = [...roles].sort((a, b) => b.longTerm.games - a.longTerm.games || a.role - b.role);
  const byRecent = [...roles].sort((a, b) => b.recent.games - a.recent.games || a.role - b.role);

  const longTop = byLong[0];
  const recentTop = byRecent[0];
  const longShares = roles.map((r) => (totalRawGames > 0 ? r.longTerm.games / totalRawGames : 0)).filter((s) => s > 0);
  const entropy = longShares.reduce((s, p) => s - p * Math.log(p), 0);
  const normalizedEntropy = entropy / Math.log(5);

  let pattern = 'clear_main';
  let inferredPrimary = null;
  let inferredSecondary = null;
  let inferredConfidence = 'medium';
  const reasons = [];

  if (totalRawGames === 0) {
    pattern = 'new_account';
    inferredConfidence = 'low';
    if (totalMasteryScore > 0 && byAffinity[0].masteryReserves.length > 0) {
      inferredPrimary = byAffinity[0].role;
      inferredSecondary = byAffinity[1]?.masteryReserves?.length > 0 ? byAffinity[1].role : null;
      reasons.push(`暂无排位记录，仅依据英雄熟练度暂推 ${ROLE_LABELS[inferredPrimary]}`);
      reasons.push('缺少历史战绩不会计为低实力，同步排位后自动更新');
    } else {
      reasons.push('暂无排位与熟练度记录，无法自动推断主副位置');
      reasons.push('可先手动选择主位/副位，后续同步战绩不会覆盖手动设置');
    }
  } else if (totalRawGames < 8) {
    pattern = 'low_sample';
    inferredConfidence = 'low';
    inferredPrimary = byAffinity[0].role;
    inferredSecondary = byAffinity[1].longTerm.games > 0 || byAffinity[1].masteryReserves.length > 0 ? byAffinity[1].role : null;
    reasons.push(`排位样本仅 ${totalRawGames} 局，主副位置可信度较低`);
    reasons.push(`暂按出战场次指向 ${ROLE_LABELS[inferredPrimary]}（${byAffinity[0].longTerm.games} 局）`);
  } else {
    const longTopShare = longTop.longTerm.games / totalRawGames;
    const recentTopShare = totalRecentGames > 0 ? recentTop.recent.games / totalRecentGames : 0;
    const isRoleShift =
      totalRawGames >= 15 &&
      totalRecentGames >= 5 &&
      longTop.role !== recentTop.role &&
      recentTopShare >= 0.45;
    const isFlexFill = totalRawGames >= 20 && longTopShare < 0.35 && normalizedEntropy >= 0.85;

    if (isRoleShift) {
      pattern = 'role_shift';
      inferredConfidence = 'medium';
      inferredPrimary = recentTop.role;
      inferredSecondary = longTop.role;
      reasons.push(
        `长期主玩 ${longTop.roleLabel}（${longTop.longTerm.games} 局，占 ${Math.round(longTopShare * 100)}%），但${recentWindowLabel}转向 ${recentTop.roleLabel}（${recentTop.recent.games}/${totalRecentGames} 局，占 ${Math.round(recentTopShare * 100)}%）`,
      );
      reasons.push(`保留 ${longTop.roleLabel} 作为副位参考；如需固定原主位可手动锁定`);
    } else if (isFlexFill) {
      pattern = 'flex_fill';
      inferredConfidence = 'low';
      inferredPrimary = byAffinity[0].role;
      inferredSecondary = byAffinity[1].role;
      reasons.push(
        `近 ${totalRawGames} 局五路分布较分散（最高 ${longTop.roleLabel} 仅占 ${Math.round(longTopShare * 100)}%），属于多路补位玩家`,
      );
      reasons.push('自动推断可信度较低，建议手动指定最常打的主副位置');
    } else {
      pattern = 'clear_main';
      inferredPrimary = byAffinity[0].role;
      inferredSecondary =
        byAffinity[1] && (byAffinity[1].longTerm.games > 0 || byAffinity[1].masteryReserves.length > 0)
          ? byAffinity[1].role
          : null;
      inferredConfidence = totalEffGames >= 25 && byAffinity[0].affinity >= 0.38 ? 'high' : 'medium';
      reasons.push(
        `长期 ${byAffinity[0].roleLabel} 出场 ${byAffinity[0].longTerm.games} 局（占 ${Math.round((byAffinity[0].longTerm.share || 0) * 100)}%）` +
          (totalRecentGames > 0 ? `，${recentWindowLabel} ${byAffinity[0].recent.games} 局` : ''),
      );
      if (inferredSecondary !== null) {
        const sec = roles[inferredSecondary];
        reasons.push(
          `副位 ${sec.roleLabel} ${sec.longTerm.games} 局（占 ${Math.round((sec.longTerm.share || 0) * 100)}%）` +
            (sec.strength.score !== null ? `，实力${sec.strength.label}` : `，${sec.strength.label}`),
        );
      }
    }
  }

  const inferred = {
    primaryRole: inferredPrimary,
    secondaryRole: inferredSecondary,
    confidence: inferredConfidence,
    pattern,
    patternLabel: PATTERN_LABELS[pattern],
    reasons,
  };

  const roleMap = Object.fromEntries(roles.map((r) => [r.role, r]));
  const effective = pickEffectiveRoles(inferred, prefs, roleMap);

  const topPartyCombos = Array.isArray(partyOverview?.topPairings)
    ? partyOverview.topPairings.slice(0, 3).map((tp) => ({
        selfChampId: tp.selfChampId,
        allyChampId: tp.allyChampId,
        selfZhName: tp.selfZhName || getChampName(tp.selfChampId),
        allyZhName: tp.allyZhName || getChampName(tp.allyChampId),
        games: tp.games,
        wins: tp.wins,
        winrate: tp.winrate,
      }))
    : [];

  return {
    schemaVersion: ROLE_PROFILE_SCHEMA_VERSION,
    updatedAt: new Date(nowMs).toISOString(),
    totalRankedGames: totalRawGames,
    totalRecentGames,
    recentWindowLabel,
    preferences: prefs,
    inferred,
    effective,
    roles,
    topPartyCombos,
  };
}

/**
 * 导出脱敏、可跨设备共享的个人分析摘要（不含原始对局与账号凭据，供 v0.16.0 使用）
 */
export function buildShareableProfileSummary(profile) {
  if (!profile || typeof profile !== 'object') return null;
  return {
    schemaVersion: ROLE_PROFILE_SCHEMA_VERSION,
    updatedAt: profile.updatedAt || null,
    totalRankedGames: Number(profile.totalRankedGames || 0),
    totalRecentGames: Number(profile.totalRecentGames || 0),
    recentWindowLabel: profile.recentWindowLabel || '近30天',
    effective: profile.effective
      ? {
          primaryRole: profile.effective.primaryRole ?? null,
          secondaryRole: profile.effective.secondaryRole ?? null,
          primarySource: profile.effective.primarySource || 'none',
          secondarySource: profile.effective.secondarySource || 'none',
          lockedRoles: uniqueSortedRoles(profile.effective.lockedRoles),
          excludedRoles: uniqueSortedRoles(profile.effective.excludedRoles),
        }
      : null,
    inferred: profile.inferred
      ? {
          primaryRole: profile.inferred.primaryRole ?? null,
          secondaryRole: profile.inferred.secondaryRole ?? null,
          confidence: profile.inferred.confidence || 'low',
          pattern: profile.inferred.pattern || 'new_account',
          patternLabel: profile.inferred.patternLabel || '',
        }
      : null,
    roles: (Array.isArray(profile.roles) ? profile.roles : []).map((r) => ({
      role: r.role,
      roleLabel: r.roleLabel,
      longTerm: {
        games: r.longTerm?.games || 0,
        effGames: r.longTerm?.effGames || 0,
        winrate: r.longTerm?.winrate ?? null,
        shrunkWinrate: r.longTerm?.shrunkWinrate ?? null,
        perfIndex: r.longTerm?.perfIndex ?? null,
      },
      recent: {
        games: r.recent?.games || 0,
        winrate: r.recent?.winrate ?? null,
        streak: r.recent?.streak || 0,
        form: r.recent?.form || 'inactive',
        formLabel: r.recent?.formLabel || '',
      },
      strength: {
        score: r.strength?.score ?? null,
        tier: r.strength?.tier || 'unknown',
        label: r.strength?.label || '暂无评估',
      },
      confidence: {
        score: r.confidence?.score ?? 0,
        level: r.confidence?.level || 'none',
        label: r.confidence?.label || '无数据',
      },
      willingness: r.willingness || 'auto',
      competency: r.competency || { status: 'unverified', label: '待验证', sampleInsufficient: true },
      topChampions: (Array.isArray(r.topChampions) ? r.topChampions : []).map((c) => ({
        championId: c.championId,
        zhName: c.zhName,
        archetype: c.archetype || null,
        games: c.games,
        effGames: c.effGames ?? null,
        wins: c.wins ?? null,
        winrate: c.winrate,
        tag: c.tag,
        recentGames: c.recentGames ?? 0,
        daysSinceLastPlay: c.daysSinceLastPlay ?? null,
        personalRating: c.personalRating ?? null,
      })),
    })),
    topPartyCombos: (Array.isArray(profile.topPartyCombos) ? profile.topPartyCombos : []).map((tp) => ({
      selfChampId: tp.selfChampId,
      allyChampId: tp.allyChampId,
      games: tp.games,
      wins: tp.wins,
      winrate: tp.winrate,
    })),
  };
}
