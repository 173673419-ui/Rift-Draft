#!/usr/bin/env node
/**
 * RiftDraft 本地服务（版本统一从 package.json 读取/注入）
 * - 严格只读访问 LCU 与腾讯 SGP
 * - 托管轻量小窗 Web 面板并提供推荐 API
 * - 兼容 Node.js ESM 直跑与 Node 24 SEA 单文件 exe
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { wakePanel } from './lib/panel-window.mjs';
import path from 'node:path';
import sea from 'node:sea';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  CN_TIER_OPTIONS,
  DEFAULT_CN_TIER,
  isCnStatsFresh,
  loadCnTierStatsCache,
  loadOrFetchCnTierStats,
  normalizeDataSourceConfig,
} from './lib/cn-stats.mjs';

const VALID_CN_TIER_IDS = new Set(CN_TIER_OPTIONS.map((t) => t.id));

function summarizeCnCoverage(cnStats) {
  if (!cnStats?.byRole) {
    return {
      validLaneCount: 0,
      freshLaneCount: 0,
      missingLanes: [0, 1, 2, 3, 4],
      carriedOverLanes: [],
      isPartial: false,
    };
  }
  const missingLanes = Array.isArray(cnStats.missingLanes)
    ? cnStats.missingLanes
    : [0, 1, 2, 3, 4].filter((r) => Number(cnStats.laneSummary?.[r]?.count || 0) === 0);
  const validLaneCount = Number.isInteger(cnStats.validLaneCount)
    ? cnStats.validLaneCount
    : 5 - missingLanes.length;
  const carriedOverLanes = Array.isArray(cnStats.carriedOverLanes) ? cnStats.carriedOverLanes : [];
  const freshLaneCount = Number.isInteger(cnStats.freshLaneCount)
    ? cnStats.freshLaneCount
    : Math.max(0, validLaneCount - carriedOverLanes.length);
  const isPartial =
    Boolean(cnStats.isPartial) || validLaneCount < 5 || carriedOverLanes.length > 0;
  return { validLaneCount, freshLaneCount, missingLanes, carriedOverLanes, isPartial };
}
import {
  isDatasetFresh,
  loadCachedDataset,
  loadOrSyncDataset,
} from './lib/dataset.mjs';
import {
  DEFAULT_CANDIDATE_FILTER,
  DEFAULT_TIER_CONFIG,
  PRIOR_GAMES_BY_RISK_LEVEL,
  ROLE_LABELS,
  analyzeDraftWeighted,
  classifyChampionDamage,
  computeBanSuggestions,
  computeBlindRisk,
  computeDamageBalanceBonus,
  computeTeamDamageDistribution,
  evaluateCandidateForRole,
  isEligibleRoleCandidate,
  getLaneOpponentShares,
  getLaneTotals,
  getOpenLaneProbability,
  predictTeamRoles,
  rankCandidatesWithTiers,
  ratingToWinrate,
} from './lib/draft-engine.mjs';
import { normalizeAutoAcceptConfig, sampleHumanDelayMs } from './lib/auto-accept.mjs';
import {
  acceptReadyCheck,
  applyRunePage,
  discoverClient,
  getChampSelectSession,
  getChampionMastery,
  getCurrentSummoner,
  getEntitlementsToken,
  getGameflowPhase,
  getLcuRecentMatches,
  getLcuTeammateRecentMatches,
  getLobbyMembers,
  getReadyCheckState,
  resolveRegionAndPlatform,
  validateRunePagePayload,
} from './lib/lcu.mjs';
import {
  checkForUpdate,
  compareVersions,
  downloadAndPrepareInstaller,
  downloadAndStageAppBundle,
  launchInstallerUpgrade,
  loadUpdateConfig,
  saveUpdateConfig,
} from './lib/updater.mjs';
import { createLogger } from './lib/logger.mjs';
import { tailorBuildForMatch } from './lib/match-build.mjs';
import { createOpggBuildService } from './lib/opgg.mjs';
import {
  RELIABLE_POOL_GAMES,
  buildRolePool,
  getTrustedPool,
  scoreFuturePairing,
  scorePoolFamiliarity,
} from './lib/party-pool.mjs';
import { buildPartyContext, scoreCandidatePartySynergy } from './lib/party-synergy.mjs';
import { resolveDraftTurn, evaluateTurnPairs } from './lib/draft-turn.mjs';
import { createQq101BuildService } from './lib/qq101.mjs';
import {
  buildRoleEnemyNemesisStats,
  buildRolePersonalModel,
  getTopPoolChamps,
  scoreChampionPersonal,
} from './lib/personal-scorer.mjs';
import {
  applyRolePreferenceAction,
  buildPersonalRoleProfile,
  buildShareableProfileSummary,
  createDefaultRolePreferences,
  loadRolePreferences,
  saveRolePreferences,
} from './lib/role-profile.mjs';
import { createSquadManager } from './lib/squad-sync.mjs';
import {
  attachAuxiliaryMatchOutcome,
  buildTrialCalibrationReport,
  createEmptyTrioTrialStore,
  createOrUpdateTrialEntry,
  exportSanitizedTrialReport,
  loadTrioTrialStore,
  reconcileTrialLocks,
  recordMemberTrialFeedback,
  saveTrioTrialStore,
} from './lib/trio-trial.mjs';
import {
  buildMatchesCachePath,
  extractCompactTeammateRecords,
  fetchTeammateRecentMatches,
  getSgpBaseUrl,
  hashPuuid,
  loadMatchesCache,
  summarizeTeammateMatches,
  syncSgpMatches,
} from './lib/sgp.mjs';

const IS_SEA = Boolean(sea && typeof sea.isSea === 'function' && sea.isSea());

const RUNTIME_FILENAME = (() => {
  if (IS_SEA) return process.execPath;
  if (typeof import.meta?.url === 'string' && import.meta.url) {
    return fileURLToPath(import.meta.url);
  }
  return typeof __filename === 'string' ? __filename : '';
})();

const RUNTIME_DIRNAME = (() => {
  if (IS_SEA) return path.dirname(process.execPath);
  if (RUNTIME_FILENAME) return path.dirname(RUNTIME_FILENAME);
  return typeof __dirname === 'string' ? __dirname : process.cwd();
})();

const PROJECT_ROOT = IS_SEA ? RUNTIME_DIRNAME : path.resolve(RUNTIME_DIRNAME, '..');

export function detectHotUpdateSupport({ projectRoot = PROJECT_ROOT } = {}) {
  if (!projectRoot) return { supported: false, runtimeVersion: null };
  try {
    const hasHost = fs.existsSync(path.join(projectRoot, 'RiftDraft.exe'));
    const hasUninstall = fs.existsSync(path.join(projectRoot, 'uninstall.exe'));
    const hasNode = fs.existsSync(path.join(projectRoot, 'runtime', 'rift-draft-node.exe'));
    const runtimeJsonPath = path.join(projectRoot, 'runtime', 'runtime.json');
    const hasAppEntry = fs.existsSync(path.join(projectRoot, 'app', 'server.cjs'));
    if (!hasHost || !hasUninstall || !hasNode || !hasAppEntry || !fs.existsSync(runtimeJsonPath)) {
      return { supported: false, runtimeVersion: null };
    }
    const meta = JSON.parse(fs.readFileSync(runtimeJsonPath, 'utf8'));
    const runtimeVersion = String(meta?.runtimeVersion || '').trim();
    return { supported: Boolean(runtimeVersion), runtimeVersion: runtimeVersion || null };
  } catch {
    return { supported: false, runtimeVersion: null };
  }
}

export function detectInstalledApp({
  isSea = IS_SEA,
  execPath = process.execPath,
  projectRoot = PROJECT_ROOT,
} = {}) {
  if (detectHotUpdateSupport({ projectRoot }).supported) return true;
  if (!isSea || !execPath || !projectRoot) return false;
  if (path.basename(execPath).toLowerCase() !== 'rift-draft-server.exe') return false;
  try {
    return (
      fs.existsSync(path.join(projectRoot, 'RiftDraft.exe')) &&
      fs.existsSync(path.join(projectRoot, 'uninstall.exe'))
    );
  } catch {
    return false;
  }
}

const HOT_UPDATE_SUPPORT = detectHotUpdateSupport();
const IS_INSTALLED_APP = detectInstalledApp();
const PUBLIC_DIR = fs.existsSync(path.join(RUNTIME_DIRNAME, 'public', 'index.html'))
  ? path.join(RUNTIME_DIRNAME, 'public')
  : path.join(PROJECT_ROOT, 'public');
const DEFAULT_CACHE_DIR = path.join(PROJECT_ROOT, 'cache');
const DEFAULT_SEED_DIR = path.join(PROJECT_ROOT, 'data');
const DEFAULT_LOG_DIR = path.join(PROJECT_ROOT, 'logs');
const APP_VERSION = (() => {
  if (typeof __APP_VERSION__ === 'string' && __APP_VERSION__) {
    return __APP_VERSION__;
  }
  if (typeof __AKARI_VERSION__ === 'string' && __AKARI_VERSION__) {
    return __AKARI_VERSION__;
  }
  try {
    const pkgPath = path.join(PROJECT_ROOT, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg?.version) return String(pkg.version);
    }
  } catch {
    // ignore
  }
  return '0.0.0-dev';
})();

const BUILTIN_UPDATE_REPO = (() => {
  if (typeof __APP_UPDATE_REPO__ === 'string' && __APP_UPDATE_REPO__) {
    return __APP_UPDATE_REPO__;
  }
  try {
    const pkgPath = path.join(PROJECT_ROOT, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg?.updateRepo) return String(pkg.updateRepo);
      if (pkg?.akariUpdateUrl) return String(pkg.akariUpdateUrl);
    }
  } catch {
    // ignore
  }
  return '173673419-ui/Rift-Draft';
})();

const SEA_SEED_KEYS = [
  'data/draftgap-v5-packed.bin.gz',
  'data/opgg-meta-zh.json',
  'data/gtimg-meta-zh.json',
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function readEmbeddedAsset(key) {
  if (!IS_SEA) return null;
  try {
    const raw = sea.getRawAsset(key);
    return raw ? Buffer.from(raw) : null;
  } catch {
    return null;
  }
}

function ensureSeaSeedFiles(seedDir) {
  if (!IS_SEA || !seedDir) return;
  for (const key of SEA_SEED_KEYS) {
    const filename = path.basename(key);
    const targetPath = path.join(seedDir, filename);
    if (fs.existsSync(targetPath)) continue;
    const data = readEmbeddedAsset(key);
    if (!data) continue;
    try {
      fs.mkdirSync(seedDir, { recursive: true });
      fs.writeFileSync(targetPath, data);
    } catch {
      // 忽略只读目录等异常，后续仍可通过在线同步获取
    }
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(new Error(`Invalid JSON: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function findLatestOfflineMatchesCache(cacheDir) {
  if (!fs.existsSync(cacheDir)) return null;
  const files = fs
    .readdirSync(cacheDir)
    .filter((f) => f.startsWith('matches-') && f.endsWith('.json'))
    .map((f) => {
      const fullPath = path.join(cacheDir, f);
      return { name: f, fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (files.length === 0) return null;
  const loaded = loadMatchesCache(files[0].fullPath);
  if (!loaded) return null;
  const m = /^matches-(.+)-([a-f0-9]{12})\.json$/i.exec(files[0].name);
  const accountKey = m ? `${m[1]}:${m[2]}` : 'OFFLINE_LOCAL';
  return { ...loaded, accountKey };
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function isLocalHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function extractHostnameFromHostHeader(hostHeader) {
  const raw = String(hostHeader || '').trim();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const endIdx = raw.indexOf(']');
    return endIdx >= 0 ? raw.slice(0, endIdx + 1) : raw;
  }
  return raw.split(':')[0];
}

function isRequestOriginAllowed(req) {
  const hostHeader = req.headers.host;
  if (hostHeader && !isLocalHostname(extractHostnameFromHostHeader(hostHeader))) {
    return false;
  }
  const method = String(req.method || 'GET').toUpperCase();
  const originHeader = req.headers.origin;
  if (originHeader && method !== 'GET' && method !== 'HEAD') {
    try {
      const originUrl = new URL(String(originHeader));
      if (!isLocalHostname(originUrl.hostname)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function ratingDeltaToWrPct(ratingDelta) {
  return round2((ratingToWinrate(ratingDelta) - 0.5) * 100);
}

/**
 * 根据实机选人或模拟盘面计算 Top 40 推荐英雄
 */
export function recommendDraftTurn(options, session) {
  const { request, dataset } = options;
  const turn = resolveDraftTurn(session, request);
  if (!turn || !dataset?.champions) return computeRecommendations(options);
  const board = request.mode === 'sim' ? request : session;
  const { seats, phase, turnIdx } = turn;
  const base = { ...request, myTeam: turn.team ?? board.myTeam, theirTeam: board.theirTeam, bans: board.bans };
  if (!seats.length) {
    const result = computeRecommendations({ ...options, request: base, finished: true });
    return { ...result, turn: { phase: phase === 'simulation' ? 'complete' : phase } };
  }
  const roles = seats.map(p => p.isSelf ? request.myRole : p.role);
  if (roles.length === 2 && roles[0] === roles[1]) {
    seats.pop();
    roles.pop();
  }
  const sides = [];
  // 队友先选而本人还没选时，本人也是「后续队友」；不带 hash，因此不会进入历史同排统计
  const self = base.myTeam?.find(p => p?.isSelf);
  const selfPartner = request.mode !== 'sim' && self && !self.locked && !seats.some(p => p.isSelf)
    ? [{ cellId: self.cellId, role: request.myRole, isSelf: true, pool: buildRolePool({
        matches: options.matches, role: request.myRole, currentPatch: dataset.patchVersion, nowMs: options.nowMs,
      }) }]
    : [];
  const results = seats.map((target, i) => {
    const own = Boolean(target.isSelf);
    const targetPool = own ? null : (options.partyMembers || []).find(pm => pm.cellId === target.cellId)?.pool;
    const myTeam = base.myTeam.filter(p => p === target || !seats.includes(p))
      .map(p => ({ ...p, isSelf: p === target }));
    const result = computeRecommendations({
      ...options,
      matches: own ? options.matches : [],
      masteryMap: own ? options.masteryMap : new Map(),
      partyMembers: (options.partyMembers || []).filter(pm => !seats.some(p => p.cellId === pm.cellId)).concat(selfPartner),
      targetPool,
      reservedRole: roles[1 - i],
      captureList: (list, allies) => { sides[i] = { role: roles[i], list, allies }; },
      request: {
        ...base, myTeam, myRole: roles[i], onlyMyPool: own && request.onlyMyPool,
        partyMembers: undefined, personalWeight: own ? request.personalWeight : 0,
        limit: i === 0 ? request.limit : 1,
      },
    });
    if (sides[i]) sides[i].config = result.tierConfig;
    return result;
  });
  const result = results[0];
  if (!result.ok || results.some(r => !r.ok)) return result;
  const pair = sides.length === 2 ? evaluateTurnPairs(dataset, sides, request.riskLevel) : null;
  return { ...result, turn: { phase, turnIdx, teammate: !seats[0].isSelf, pair } };
}

export function computeRecommendations({
  dataset,
  matches = [],
  masteryMap = new Map(),
  teammatePools = [],
  partyMembers = [],
  cnStats = null,
  request = {},
  nowMs = Date.now(),
  reservedRole,
  captureList,
  finished = false,
  targetPool = null,
}) {
  if (!dataset?.champions) {
    return {
      ok: false,
      error: 'DraftGap 数据集尚未就绪，请等待同步完成或点击“更新阵容数据”。',
      recommendations: [],
    };
  }

  const myRole = Number(request.myRole);
  if (!Number.isInteger(myRole) || myRole < 0 || myRole > 4) {
    return { ok: false, error: '请选择有效位置 (0-4)。', recommendations: [] };
  }

  const riskLevel = request.riskLevel || 'medium';
  const ignoreChampionWinrates = Boolean(request.ignoreChampionWinrates);
  const requestedMode =
    request.dataSource === 'global'
      ? 'global'
      : request.dataSource === 'hybrid'
        ? 'hybrid'
        : cnStats
          ? 'hybrid'
          : 'global';
  const effectiveCnStats = requestedMode === 'hybrid' && cnStats?.byRole ? cnStats : null;
  const onlyMyPool = Boolean(request.onlyMyPool);
  const minPoolGames = Math.max(0, Number(request.minPoolGames ?? 3));
  const includeHovered = request.includeHovered !== false;
  const personalWeight = Math.max(0, Math.min(2.5, Number(request.personalWeight ?? 1.0)));
  const personalCapRating = Math.max(0, Math.min(120, Number(request.personalCapRating ?? 18)));
  const tierGapElo =
    request.tierGapElo !== undefined && Number.isFinite(Number(request.tierGapElo))
      ? Math.max(2, Math.min(30, Number(request.tierGapElo)))
      : DEFAULT_TIER_CONFIG.tierGapElo;
  const auxCapElo =
    request.auxCapElo !== undefined && Number.isFinite(Number(request.auxCapElo))
      ? Math.max(0, Math.min(30, Number(request.auxCapElo)))
      : DEFAULT_TIER_CONFIG.auxCapElo;
  const minRoleGames =
    request.minRoleGames !== undefined && Number.isFinite(Number(request.minRoleGames))
      ? Math.max(0, Number(request.minRoleGames))
      : DEFAULT_CANDIDATE_FILTER.minRoleGames;
  const minRoleShare =
    request.minRoleShare !== undefined && Number.isFinite(Number(request.minRoleShare))
      ? Math.max(0, Math.min(1, Number(request.minRoleShare)))
      : DEFAULT_CANDIDATE_FILTER.minRoleShare;
  const minLanePickShare = Number.isFinite(request.minLanePickShare)
    ? Math.max(0, Math.min(1, request.minLanePickShare)) : DEFAULT_CANDIDATE_FILTER.minLanePickShare;
  const limit =
    request.unbounded === true || request.limit === Infinity
      ? Infinity
      : Math.max(1, Math.min(100, Number(request.limit ?? 40)));

  // 归一化己方 / 敌方 / Ban 列表
  const myTeamRaw = Array.isArray(request.myTeam) ? request.myTeam : [];
  const theirTeamRaw = Array.isArray(request.theirTeam) ? request.theirTeam : [];
  const bansSet = new Set(
    (Array.isArray(request.bans) ? request.bans : [])
      .map((id) => String(id || ''))
      .filter((id) => id && id !== '0'),
  );

  const pickedSet = new Set();
  const allyFixedPicks = [];
  let hoveredSelfKey = null;
  const hasExplicitSelf = myTeamRaw.some((p) => p && p.isSelf);
  for (const p of myTeamRaw) {
    if (!p) continue;
    // 实机存在 explicit isSelf 时仅认 p.isSelf，避免换路查看时误把目标分路队友当成自己
    const isSelfSlot = hasExplicitSelf
      ? Boolean(p.isSelf)
      : p.role !== undefined && p.role !== null && Number(p.role) === myRole;
    if (isSelfSlot) {
      // 自己的预选英雄始终读取（用于 Ban 位针对性加权），不受 teammate includeHovered 开关影响
      const selfCid = Number(p.championId || p.pickIntent || 0);
      if (selfCid > 0) {
        hoveredSelfKey = String(selfCid);
      }
      continue;
    }
    const useChamp = p.locked
      ? p.championId
      : includeHovered
        ? p.championId || p.pickIntent
        : 0;
    const cid = Number(useChamp || 0);
    if (cid > 0) {
      pickedSet.add(String(cid));
      const allyRole = typeof p.role === 'number' && p.role >= 0 && p.role <= 4 ? p.role : undefined;
      allyFixedPicks.push({
        championKey: String(cid),
        // 若用户正查看换路到该队友分路，交由 predictTeamRoles 将队友移至空闲位置
        role: allyRole === myRole ? undefined : allyRole,
      });
    }
  }

  const enemyPicks = [];
  for (const p of theirTeamRaw) {
    if (!p) continue;
    const cid = Number(p.championId || 0);
    if (cid > 0) {
      pickedSet.add(String(cid));
      enemyPicks.push({
        championKey: String(cid),
        role: typeof p.role === 'number' && p.role >= 0 && p.role <= 4 ? p.role : undefined,
      });
    }
  }

  // 预测己方/敌方未确定的位置
  const placeholders = [{ championKey: '__SELF_PLACEHOLDER__', role: myRole }];
  if (Number.isInteger(reservedRole)) placeholders.push({ championKey: '__PAIR__', role: reservedRole });
  const allyPred = predictTeamRoles(dataset, [...placeholders, ...allyFixedPicks]);
  const allyMapWithoutSelf = new Map();
  for (const [role, champKey] of allyPred.bestComp) {
    if (role !== myRole && role !== reservedRole && champKey !== '__SELF_PLACEHOLDER__') {
      allyMapWithoutSelf.set(role, champKey);
    }
  }

  const enemyPred = predictTeamRoles(dataset, enemyPicks, { cnStats: effectiveCnStats });
  const enemyMap = enemyPred.bestComp;
  const enemyWeightedComps = enemyPred.weightedComps || [{ comp: enemyMap, weight: 1 }];
  const predictedEnemyRoles = {};
  for (const [role, champKey] of enemyMap) {
    predictedEnemyRoles[champKey] = role;
  }
  const enemyRoleProbabilities = {};
  const probSource = enemyPred.weightedRoleProbabilities || enemyPred.roleProbabilities || {};
  for (const [champKey, roleMap] of Object.entries(probSource)) {
    const roundedMap = {};
    for (const [r, prob] of Object.entries(roleMap)) {
      const rp = Math.round(Number(prob || 0) * 1000) / 1000;
      if (rp > 0) roundedMap[r] = rp;
    }
    enemyRoleProbabilities[champKey] = roundedMap;
  }
  const predictedEnemyLaneOppId = enemyMap.has(myRole) ? Number(enemyMap.get(myRole)) : null;

  // 当前盘面整体胜率与伤害构成（不含我的位置，敌方按摇摆位合法方案概率加权）
  if (finished && hoveredSelfKey) allyMapWithoutSelf.set(myRole, hoveredSelfKey);
  const currentDraft = analyzeDraftWeighted(dataset, allyMapWithoutSelf, enemyWeightedComps, {
    riskLevel,
    ignoreChampionWinrates,
    cnStats: effectiveCnStats,
  });
  const teamDamage = computeTeamDamageDistribution(dataset, allyMapWithoutSelf);

  // 构建个人同位置模型
  const roleModel = buildRolePersonalModel({
    matches,
    masteryMap,
    targetRole: myRole,
    currentPatch: dataset.patchVersion || '',
    nowMs,
  });

  // Ban 位推荐（对位 Ban：威胁 + 个人英雄池 + 历史苦主；全局 Ban：全图威胁 + 队友/自己常用池）
  const banScope = request.banScope === 'global' ? 'global' : 'lane';
  const effectiveTeammatePools = Array.isArray(request.teammatePools)
    ? request.teammatePools
    : teammatePools;
  const poolChamps = getTopPoolChamps(roleModel, 5);
  const personalEnemyStats = buildRoleEnemyNemesisStats(roleModel);
  const banSuggestions = computeBanSuggestions(dataset, {
    myRole,
    allyMapWithoutSelf,
    enemyMap,
    bansSet,
    pickedSet,
    hoveredSelfKey,
    poolChamps,
    teammatePools: effectiveTeammatePools,
    personalEnemyStats,
    scope: banScope,
    riskLevel,
    cnStats: effectiveCnStats,
    limit: 6,
  });

  // 房间开黑队友配合上下文（仅对同一房间成员生效，支持 2/3/5 排，排除路人）
  const enablePartySynergy = request.enablePartySynergy !== false;
  const rawPartyMembers =
    !enablePartySynergy || request.mode === 'sim'
      ? []
      : Array.isArray(request.partyMembers)
        ? request.partyMembers
        : partyMembers;
  const activePartyMembers = rawPartyMembers
    .filter((pm) => pm && pm.hash)
    .map((pm) => ({
      ...pm,
      championKey: !includeHovered && pm.locked === false ? null : pm.championKey || null,
    }));
  const partyContext = buildPartyContext({
    matches,
    partyMembers: activePartyMembers,
    targetRole: myRole,
    currentPatch: dataset.patchVersion || '',
    nowMs,
  });
  const champKeyToAllyRole = new Map();
  for (const [role, champKey] of allyMapWithoutSelf) {
    champKeyToAllyRole.set(String(champKey), role);
  }
  const partyRoles = new Set();
  for (const pm of activePartyMembers) {
    const ck = pm.championKey ? String(pm.championKey) : null;
    if (ck && champKeyToAllyRole.has(ck)) {
      partyRoles.add(champKeyToAllyRole.get(ck));
    } else if (typeof pm.role === 'number' && pm.role !== myRole && allyMapWithoutSelf.has(pm.role)) {
      partyRoles.add(pm.role);
    }
  }

  // 盲选风险：仅当敌方本分路仍可能未定时估计；已确定的对位由实际克制计分
  const priorGames = PRIOR_GAMES_BY_RISK_LEVEL[riskLevel] ?? PRIOR_GAMES_BY_RISK_LEVEL.medium;
  const unavailable = new Set([...bansSet, ...pickedSet]);
  const openProbability =
    finished || request.enableBlindRisk === false ? 0 : getOpenLaneProbability(myRole, enemyWeightedComps);
  const laneOpponents = openProbability > 0
    ? getLaneOpponentShares(dataset, myRole, { cnStats: effectiveCnStats, unavailable })
    : [];

  // 后续搭配：仅统计分路已知、尚未选人且有英雄池样本的开黑成员
  const futurePartners = finished ? [] : rawPartyMembers.filter(
    (pm) => pm?.pool?.sampleGames > 0 && Number.isInteger(pm.role) && !pm.locked
      && pm.role !== myRole && pm.role !== reservedRole && !allyMapWithoutSelf.has(pm.role),
  );
  const teammatePool = enablePartySynergy ? targetPool : null;

  // 遍历所有全服分路合格候选（准入门槛与个人场次严格脱钩）
  const rawCandidates = [];
  const laneTotals = getLaneTotals(dataset, myRole, effectiveCnStats);
  const includeNiche = request.includeNiche === true;
  for (const champ of finished ? [] : Object.values(dataset.champions)) {
    const key = String(champ.key);
    const cid = Number(key);
    if (bansSet.has(key) || pickedSet.has(key)) continue;

    const sampleCheck = isEligibleRoleCandidate(champ, myRole, {
      minLanePickShare,
      laneTotals,
      includeNiche,
      minRoleGames,
      minRoleShare,
      cnStats: effectiveCnStats,
    });
    if (!sampleCheck.eligible) continue;

    const personalCheck = roleModel.champStats?.[cid];
    const rawPersonalGames = personalCheck?.rawGames || 0;

    const evalRes = evaluateCandidateForRole(dataset, {
      myRole,
      allyMapWithoutSelf,
      enemyMap,
      enemyWeightedComps,
      candidateKey: key,
      config: { riskLevel, ignoreChampionWinrates, cnStats: effectiveCnStats },
      baseDraftRating: currentDraft.totalRating,
      partyRoles: partyRoles.size > 0 ? partyRoles : null,
    });

    const masteryEntry = masteryMap?.get?.(cid) || null;
    const personal = scoreChampionPersonal(roleModel, {
      championId: cid,
      predictedEnemyLaneOppId,
      masteryEntry,
      personalWeight,
      personalCapRating,
      nowMs,
    });

    const dmgInfo = classifyChampionDamage(dataset, key, myRole);
    const damageBalanceRating = computeDamageBalanceBonus({
      teamDamage,
      candidateDmgInfo: dmgInfo,
      myRole,
      enemyMap,
    });

    const party = enablePartySynergy
      ? scoreCandidatePartySynergy(partyContext, {
          candidateChampionId: cid,
          partyVoiceSynergyRating: evalRes.partyVoiceSynergyRating,
          dataset,
          personalRawGames: rawPersonalGames,
        })
      : { partyRating: 0, voiceRating: 0, historyRating: 0, partyReasons: [] };

    const blindRisk = openProbability > 0
      ? computeBlindRisk(dataset, { role: myRole, candidateKey: key, opponents: laneOpponents, openProbability, priorGames })
      : null;
    const future = futurePartners.length > 0
      ? scoreFuturePairing({ dataset, role: myRole, candidateKey: key, partners: futurePartners, unavailable, priorGames })
      : null;
    const familiarity = scorePoolFamiliarity(teammatePool, cid);

    const personalMatchupHint = personal.personalMatchupHint
      ? {
          ...personal.personalMatchupHint,
          opponentZhName:
            dataset.champions[String(personal.personalMatchupHint.opponentChampionId)]?.zhName ||
            String(personal.personalMatchupHint.opponentChampionId),
        }
      : null;

    let damageFillTag = null;
    if (teamDamage.imbalance === 'need_ap' && dmgInfo.magicPct >= 50) {
      damageFillTag = '补 AP';
    } else if (teamDamage.imbalance === 'need_ad' && dmgInfo.physicalPct >= 50) {
      damageFillTag = '补 AD';
    }

    const proficiencyUnknown = familiarity
      ? !familiarity.known
      : personal.rawGames === 0 && personal.masteryPoints < 20000;
    const displayTag = familiarity ? familiarity.tag : proficiencyUnknown ? '熟练度未知' : personal.tag;

    rawCandidates.push({
      championKey: key,
      championId: champ.id,
      name: champ.name,
      zhName: champ.zhName,
      role: myRole,
      roleLabel: ROLE_LABELS[myRole],
      roleShare: sampleCheck.roleShare,
      niche: sampleCheck.niche,
      lanePickShare: sampleCheck.lanePickShare,
      matchupRating: evalRes.matchupRating,
      duoRating: evalRes.duoRating,
      rawPersonalGames,
      damageType: dmgInfo.damageType,
      magicPct: dmgInfo.magicPct,
      physicalPct: dmgInfo.physicalPct,
      damageFillTag,
      draftDeltaRating: evalRes.draftDeltaRating,
      fullDraftTotalRating: evalRes.fullDraftResult.totalRating,
      fullDraftWinrate: evalRes.fullDraftResult.winrate,
      rawPersonalRating: familiarity ? familiarity.rating : personal.personalRating,
      rawDamageBalanceRating: damageBalanceRating,
      rawPartyRating: party.partyRating,
      rawBlindRiskRating: blindRisk?.rating || 0,
      rawFutureRating: future?.rating || 0,
      blindRisk,
      future,
      familiarity,
      evalRes,
      personal,
      proficiencyUnknown,
      displayTag,
      party,
      personalMatchupHint,
      fullGames30d: evalRes.fullGames30d,
    });
  }

  // 全局统一按纯阵容分划层，层内限幅辅助分重排（严禁跨层）
  const rankedAll = rankCandidatesWithTiers(rawCandidates, { tierGapElo, auxCapElo });
  const totalEligibleCandidates = rankedAll.length;

  const tierMap = new Map();
  for (const c of rankedAll) {
    let entry = tierMap.get(c.tier);
    if (!entry) {
      entry = {
        tier: c.tier,
        tierLabel: c.tierLabel,
        count: 0,
        topDraftDelta: c.draftDeltaRating,
        topDraftWinrate: c.fullDraftWinrate,
      };
      tierMap.set(c.tier, entry);
    }
    entry.count += 1;
    if (c.draftDeltaRating > entry.topDraftDelta) {
      entry.topDraftDelta = c.draftDeltaRating;
      entry.topDraftWinrate = c.fullDraftWinrate;
    }
  }
  const tierSummary = Array.from(tierMap.values())
    .sort((a, b) => a.tier - b.tier)
    .map((t) => ({
      tier: t.tier,
      tierLabel: t.tierLabel,
      count: t.count,
      topDraftDelta: round2(t.topDraftDelta),
      topDraftWinrate: round2(t.topDraftWinrate * 100),
    }));

  // onlyMyPool 仅在全服分层完成后筛选视图，不改变主榜分层归属
  const filteredRanked = onlyMyPool
    ? rankedAll.filter((c) => c.rawPersonalGames >= minPoolGames)
    : rankedAll;

  captureList?.(filteredRanked, allyMapWithoutSelf);
  const recommendations = filteredRanked.slice(0, limit).map((c) => {
    // 盲选风险与后续搭配是对未知选择的估计，只参与层内排序，不直接或间接计入预测胜率
    const combinedTeamRating = c.fullDraftTotalRating + c.predictionAuxiliaryRating;
    const combinedWinrate = ratingToWinrate(combinedTeamRating);
    const evalRes = c.evalRes;
    const personal = c.personal;
    const party = c.party;
    return {
      championKey: c.championKey,
      championId: c.championId,
      name: c.name,
      zhName: c.zhName,
      role: c.role,
      roleLabel: c.roleLabel,
      tier: c.tier,
      tierLabel: c.tierLabel,
      tierAnchorRating: round2(c.tierAnchorRating),
      gapFromTierTop: round2(c.gapFromTierTop),
      gapFromBestDraft: round2(c.gapFromBestDraft),
      auxiliaryRating: round2(c.auxiliaryRating),
      auxiliaryWrDelta: ratingDeltaToWrPct(c.auxiliaryRating),
      auxiliaryBreakdown: {
        personal: round2(c.auxiliaryBreakdown.personal),
        damageBalance: round2(c.auxiliaryBreakdown.damageBalance),
        party: round2(c.auxiliaryBreakdown.party),
        blindRisk: round2(c.auxiliaryBreakdown.blindRisk),
        future: round2(c.auxiliaryBreakdown.future),
      },
      blindRisk: c.blindRisk
        ? {
            known: c.blindRisk.known,
            level: !c.blindRisk.known ? 'unknown' : c.blindRisk.expectedLoss >= 5 ? 'high' : c.blindRisk.expectedLoss <= 2.5 ? 'low' : 'medium',
            expectedLoss: round2(c.blindRisk.expectedLoss),
            openProbability: round2(c.blindRisk.openProbability),
            threats: c.blindRisk.threats.map((t) => ({
              championKey: t.championKey,
              zhName: dataset.champions[t.championKey]?.zhName || t.championKey,
              rating: round2(t.rating),
              sharePct: round2(t.share * 100),
            })),
          }
        : null,
      futurePairing: c.future?.partners.length ? c.future.partners : null,
      teammateFamiliarity: c.familiarity
        ? { games: c.familiarity.games, wins: c.familiarity.wins, known: c.familiarity.known, sampleGames: teammatePool.sampleGames }
        : null,
      intraTierScore: round2(c.intraTierScore),
      roleShare30d: round2(c.roleShare * 100),
      niche: c.niche,
      lowPick: c.lanePickShare < DEFAULT_TIER_CONFIG.lowPickShare,
      topTierEligible: c.topTierEligible,
      damageType: c.damageType,
      magicPct: c.magicPct,
      physicalPct: c.physicalPct,
      damageFillTag: c.damageFillTag,
      predictedWinrate: round2(combinedWinrate * 100),
      draftOnlyWinrate: round2(c.fullDraftWinrate * 100),
      fullDraftRating: round2(c.fullDraftTotalRating),
      totalRatingDelta: round2(c.intraTierScore),
      metaRating: round2(evalRes.metaRating),
      metaSource: evalRes.metaSource || 'draftgap',
      cnMeta: evalRes.cnMeta
        ? {
            tierTag: evalRes.cnMeta.tierTag || '',
            winRatePct: round2(evalRes.cnMeta.winRate * 100),
            appearRatePct: round2(evalRes.cnMeta.appearRate * 100),
            banRatePct: round2(evalRes.cnMeta.banRate * 100),
            rank: evalRes.cnMeta.rank,
          }
        : null,
      duoRating: round2(evalRes.duoRating),
      matchupRating: round2(evalRes.matchupRating),
      draftDeltaRating: round2(evalRes.draftDeltaRating),
      damageBalanceRating: round2(c.rawDamageBalanceRating),
      damageBalanceWrDelta: ratingDeltaToWrPct(c.rawDamageBalanceRating),
      partyRating: party.partyRating,
      partyWrDelta: ratingDeltaToWrPct(party.partyRating),
      partyVoiceRating: party.voiceRating,
      partyHistoryRating: party.historyRating,
      partyReasons: party.partyReasons,
      proficiencyRating: round2(personal.proficiencyRating),
      performanceRating: round2(personal.performanceRating),
      winrateRating: round2(personal.winrateRating),
      personalRating: round2(personal.personalRating),
      metaWrDelta: ratingDeltaToWrPct(evalRes.metaRating),
      duoWrDelta: ratingDeltaToWrPct(evalRes.duoRating),
      matchupWrDelta: ratingDeltaToWrPct(evalRes.matchupRating),
      proficiencyWrDelta: ratingDeltaToWrPct(personal.proficiencyRating),
      performanceWrDelta: ratingDeltaToWrPct(personal.performanceRating),
      personalWrDelta: ratingDeltaToWrPct(personal.winrateRating),
      fullGames30d: evalRes.fullGames30d,
      fullWinrate30d: round2(evalRes.fullWinrate30d * 100),
      personal: {
        rawGames: personal.rawGames,
        effGames: personal.effGames,
        wins: personal.wins,
        winrate: personal.winrate !== null ? round2(personal.winrate * 100) : null,
        avgGoldDiffPerMin: personal.avgGoldDiffPerMin,
        avgCsDiffPerMin: personal.avgCsDiffPerMin,
        avgVisionAdv: personal.avgVisionAdv,
        masteryPoints: personal.masteryPoints,
        masteryLevel: personal.masteryLevel,
        daysSinceLastPlay: personal.daysSinceLastPlay,
        tag: personal.tag,
        proficiencyUnknown: c.proficiencyUnknown,
        displayTag: c.displayTag,
        archetype: personal.archetype,
        archetypeLabel: personal.archetypeLabel,
        perfCoverage: personal.perfCoverage,
        perfConfidence: personal.perfConfidence,
        personalMatchupHint: c.personalMatchupHint,
      },
      reasons: evalRes.reasons.slice(0, 4).map((r) => ({
        ...r,
        ratingDelta: round2(r.ratingDelta),
        wrDelta: ratingDeltaToWrPct(r.ratingDelta),
      })),
    };
  });

  const effectiveCnCov = effectiveCnStats ? summarizeCnCoverage(effectiveCnStats) : null;
  return {
    ok: true,
    patchVersion: dataset.patchVersion,
    dataSourceUsed: {
      mode: effectiveCnStats ? 'hybrid' : 'global',
      requestedMode,
      fallbackToGlobal: requestedMode === 'hybrid' && !effectiveCnStats,
      cnTier: effectiveCnStats?.tier || request.cnTier || null,
      cnTierLabel: effectiveCnStats?.tierLabel || null,
      cnTierShortLabel: effectiveCnStats?.tierShortLabel || null,
      cnPatchVersion: effectiveCnStats?.patchVersion || null,
      cnStatDate: effectiveCnStats?.statDate || null,
      validLaneCount: effectiveCnCov ? effectiveCnCov.validLaneCount : null,
      isPartial: effectiveCnCov ? effectiveCnCov.isPartial : false,
      missingLanes: effectiveCnCov ? effectiveCnCov.missingLanes : [],
      carriedOverLanes: effectiveCnCov ? effectiveCnCov.carriedOverLanes : [],
    },
    myRole,
    myRoleLabel: ROLE_LABELS[myRole],
    tierConfig: { tierGapElo, auxCapElo },
    candidateFilter: { minRoleGames, minRoleShare, includeNiche, minLanePickShare },
    totalEligibleCandidates,
    tierSummary,
    enemyRoleProbabilities,
    enemyCompCount: enemyWeightedComps.length,
    roleTotalRawGames: roleModel.totalRawGames,
    roleBaseWinrate: round2(roleModel.roleBaseWinrate * 100),
    currentDraftWinrate: round2(currentDraft.winrate * 100),
    currentDraftRating: round2(currentDraft.totalRating),
    partySummary: {
      premadeCount: partyContext.premadeCount,
      enabled: enablePartySynergy,
      roomTotalGames: partyContext.roomTotalGames,
    },
    teamDamage,
    banScope,
    banContext: {
      scope: banScope,
      teammatePoolsUsed: banScope === 'global' ? effectiveTeammatePools.length : 0,
      hoveredSelf: hoveredSelfKey
        ? {
            championKey: hoveredSelfKey,
            zhName: dataset.champions[hoveredSelfKey]?.zhName || hoveredSelfKey,
          }
        : null,
    },
    banSuggestions,
    predictedEnemyRoles,
    predictedEnemyLaneOpp: predictedEnemyLaneOppId
      ? {
          championKey: String(predictedEnemyLaneOppId),
          zhName: dataset.champions[String(predictedEnemyLaneOppId)]?.zhName || String(predictedEnemyLaneOppId),
        }
      : null,
    totalCandidates: filteredRanked.length,
    recommendations,
  };
}

export function createServer({
  port = 3842,
  host = '127.0.0.1',
  cacheDir = DEFAULT_CACHE_DIR,
  seedDir = DEFAULT_SEED_DIR,
  logDir = DEFAULT_LOG_DIR,
  lockfile = null,
  sgpServer = null,
  autoConnect = true,
  buildFetcher = null,
  runeApplier = null,
  cnStatsFetcher = null,
  updateChecker = null,
  updateInstaller = null,
  canAutoUpdateOverride = null,
  startupUpdateDelayMs = 5000,
  updateCheckIntervalMs = 30 * 60 * 1000,
  lcuHooks = null,
  onShutdown = null,
} = {}) {
  const hooks = {
    discoverClient,
    getCurrentSummoner,
    getEntitlementsToken,
    resolveRegionAndPlatform,
    getChampionMastery,
    getChampSelectSession,
    getLcuRecentMatches,
    getLobbyMembers,
    getGameflowPhase,
    syncSgpMatches,
    getSgpBaseUrl,
    ...(lcuHooks || {}),
  };
  ensureSeaSeedFiles(seedDir);
  const logger = createLogger({ logDir });
  const qq101Service = createQq101BuildService({ cacheDir, seedDir });
  const opggService = createOpggBuildService({ cacheDir, seedDir });
  const initialUpdateCfg = loadUpdateConfig(cacheDir, BUILTIN_UPDATE_REPO);
  const initialDataSourceCfg = normalizeDataSourceConfig({ mode: 'hybrid', cnTier: DEFAULT_CN_TIER });
  const cnStatsByTier = new Map();
  const cnStatsSyncInFlight = new Map();
  const initialCnStats = loadCnTierStatsCache(cacheDir, initialDataSourceCfg.cnTier);
  if (initialCnStats) {
    cnStatsByTier.set(initialDataSourceCfg.cnTier, initialCnStats);
  }
  const state = {
    dataset: loadCachedDataset(cacheDir, seedDir),
    datasetSync: { syncing: false, progress: '', lastError: null, source: null, notice: null },
    dataSource: {
      ...initialDataSourceCfg,
      syncing: false,
      lastError: null,
    },
    lcu: {
      connected: false,
      method: null,
      elevatedHint: false,
      summonerLevel: null,
      region: null,
      rsoPlatformId: null,
      sgpServerId: null,
      lastError: null,
    },
    sgp: {
      source: 'none', // 'sgp' | 'cache' | 'lcu' | 'none'
      syncing: false,
      progress: '',
      totalMatches: 0,
      syncedAt: null,
      lastError: null,
    },
    party: {
      inLobby: false,
      partySize: 0,
      premadeCount: 0,
    },
    autoAccept: {
      enabled: false,
      maxDelaySec: 2,
      pending: false,
      scheduledDelayMs: null,
      acceptedCount: 0,
      lastAcceptedAt: null,
      lastError: null,
    },
    ui: {
      autoPopupOnChampSelect: true,
    },
    updater: {
      source: initialUpdateCfg.source,
      mirrorPrefix: initialUpdateCfg.mirrorPrefix,
      autoUpdate: initialUpdateCfg.autoUpdate,
      checking: false,
      installing: false,
      autoInstalling: false,
      deferredForChampSelect: false,
      progress: '',
      currentVersion: APP_VERSION,
      latestVersion: null,
      hasUpdate: false,
      fileName: null,
      notes: '',
      downloadUrl: null,
      downloadCandidates: [],
      localFilePath: null,
      sha256: null,
      appBundle: null,
      checkedAt: null,
      lastError: null,
      isInstalledSea: IS_INSTALLED_APP,
      canHotUpdate: HOT_UPDATE_SUPPORT.supported,
      canAutoUpdate:
        typeof canAutoUpdateOverride === 'boolean'
          ? canAutoUpdateOverride
          : Boolean(HOT_UPDATE_SUPPORT.supported || IS_INSTALLED_APP),
    },
    champSelect: {
      inChampSelect: false,
      benchEnabled: false,
      queueId: null,
      phase: null,
      localCellId: null,
      localRole: null,
      myTeam: [],
      theirTeam: [],
      bans: [],
      actionGroups: [],
    },
  };

  // 运行时私有内存状态（不对外暴露任何 token 或 puuid）
  const recentDraftSnapshots = [];
  const DRAFT_SNAPSHOT_MAX = 15;
  let lastDraftSnapshotSig = '';
  let accountEpoch = 0;
  let activeAccountKey = null;
  let matchesOwnerKey = null;
  let syncingEpoch = null;
  let offlineMatches = [];
  let offlineSyncedAt = null;
  let offlineAccountKey = 'OFFLINE_LOCAL';
  let offlineRolePrefs = createDefaultRolePreferences();
  let offlineTrialStore = loadTrioTrialStore(cacheDir, offlineAccountKey);
  let liveRolePrefs = null;
  let liveRolePrefsOwnerKey = null;
  let liveTrialStore = null;
  let liveTrialOwnerKey = null;
  let activeTrialId = null;
  let activeTrialStartedAt = 0;
  let lastTrialCaptureSig = '';
  let lastTrialStaleSig = '';
  let roleProfileCache = null;
  let lastLobbyPartyId = null;
  function getActiveTrialAccountKey() {
    return activeAccountKey || offlineAccountKey;
  }
  function getActiveTrialStore() {
    if (activeAccountKey) {
      if (liveTrialOwnerKey !== activeAccountKey || !liveTrialStore) {
        liveTrialStore = loadTrioTrialStore(cacheDir, activeAccountKey);
        liveTrialOwnerKey = activeAccountKey;
      }
      return liveTrialStore;
    }
    if (!offlineTrialStore) {
      offlineTrialStore = loadTrioTrialStore(cacheDir, offlineAccountKey);
    }
    return offlineTrialStore;
  }
  function persistActiveTrialStore() {
    const key = getActiveTrialAccountKey();
    const s = getActiveTrialStore();
    saveTrioTrialStore(cacheDir, key, s);
  }
  function getTrialPublicState() {
    const s = getActiveTrialStore();
    const entries = Array.isArray(s?.entries) ? s.entries : [];
    const pendingEntry = [...entries].reverse().find((e) => e && e.awaitingFeedback) || null;
    const summarizeEntry = (e) => ({
      trialId: e.trialId,
      createdAt: e.createdAt,
      triadId: e.triadId,
      triadLabel: e.triadLabel,
      planVersion: e.trioPlan?.planVersion ?? null,
      inputsDigest: e.trioPlan?.inputsDigest ?? null,
      legacyTop1: e.legacyBaseline?.top1 || null,
      trioPrimary: e.trioPlan?.primary || null,
      executionOneLiner: e.trioPlan?.executionOneLiner || '',
      crossTierPromoted: Boolean(e.trioPlan?.crossTierPromotion?.promoted),
      crossTierGapElo: e.trioPlan?.crossTierPromotion?.draftGapFromT1BestElo ?? null,
      crossTierReason: e.trioPlan?.crossTierPromotion?.reason || '',
      bpSwapSuggested: Boolean(e.trioPlan?.bpSwap?.swapSuggested),
      lockCheck: e.lockCheck || {},
      staleDuringPick: Boolean(e.staleDuringPick),
      early10mSource: e.early10mSource || 'missing_timeline',
      autoIssues: Array.isArray(e.autoIssues) ? e.autoIssues : [],
      feedbackCount: Object.keys(e.memberFeedbacks || {}).length,
      auxiliaryOutcome: e.auxiliaryOutcome || null,
    });
    return {
      pendingTrial: pendingEntry ? summarizeEntry(pendingEntry) : null,
      recentTrials: entries.slice(-8).reverse().map(summarizeEntry),
      report: buildTrialCalibrationReport(entries),
    };
  }
  function captureLiveTrioTrialIfNeeded(bpBoard) {
    if (!state.champSelect?.inChampSelect || !bpBoard || bpBoard.benchEnabled) return;
    const squadState = squadManager.getPublicState();
    const td = squadState?.teamPlan?.trioDraft;
    if (!squadState?.room?.hasRoom) return;
    if (!activeTrialId) {
      activeTrialId = `trial-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      activeTrialStartedAt = Date.now();
      lastTrialCaptureSig = '';
      lastTrialStaleSig = '';
    }
    const trialStore = getActiveTrialStore();
    const existing = trialStore.entries.find((e) => e && e.trialId === activeTrialId);

    // 选人中途发生 stale 也记录下来，避免被静默忽略
    if (squadState?.teamPlan?.stale && existing) {
      const staleSig = `${activeTrialId}|stale|${squadState.teamPlan.planVersion || 0}`;
      if (staleSig !== lastTrialStaleSig) {
        lastTrialStaleSig = staleSig;
        existing.staleDuringPick = true;
        persistActiveTrialStore();
      }
      return;
    }

    if (!squadState?.unifiedTeamPlanEnabled || !td) return;
    if (td.status !== 'ready' && td.status !== 'complete') return;

    const lockedSig = (bpBoard.myTeam || [])
      .filter((p) => p?.isTrioMember && p.locked)
      .map((p) => `${p.role}:${p.championId}`)
      .sort()
      .join(',');
    const capSig = `${activeTrialId}|${squadState.teamPlan.planVersion}|${td.turnMode}|${lockedSig}`;
    if (capSig === lastTrialCaptureSig) return;
    lastTrialCaptureSig = capSig;

    let legacyBaseline = null;
    if (td.turnMode === 'solo' && td.activeSeats?.[0] && state.dataset) {
      const targetRole = td.activeSeats[0].role;
      const effectiveCnStats =
        state.dataSource.mode === 'hybrid' ? getCnStatsForTier(state.dataSource.cnTier) : null;
      const recRes = computeRecommendations({
        dataset: state.dataset,
        matches,
        masteryMap,
        partyMembers: buildPartyMembersForRecommend({ includeHovered: true, withPools: true }),
        cnStats: effectiveCnStats,
        request: {
          mode: 'live',
          myRole: targetRole,
          myTeam: state.champSelect.myTeam || [],
          theirTeam: state.champSelect.theirTeam || [],
          bans: state.champSelect.bans || [],
          dataSource: effectiveCnStats ? 'hybrid' : 'global',
          limit: 5,
        },
      });
      if (recRes?.ok && Array.isArray(recRes.recommendations) && recRes.recommendations.length > 0) {
        legacyBaseline = {
          role: targetRole,
          top1: recRes.recommendations[0],
          top3: recRes.recommendations.slice(0, 3),
        };
      }
    }

    const entry = createOrUpdateTrialEntry(trialStore, {
      trialId: activeTrialId,
      queueId: bpBoard.queueId ?? null,
      planVersion: squadState.teamPlan.planVersion ?? null,
      inputsDigest: squadState.teamPlan.inputsDigest ?? null,
      trioDraft: td,
      bpSwap: squadState.teamPlan.bpSwap || null,
      legacyBaseline,
    });
    if (entry) {
      reconcileTrialLocks(entry, { board: bpBoard, dataset: state.dataset });
      persistActiveTrialStore();
    }
  }
  function attachRecentMatchToPendingTrial(syncedMatches) {
    if (!Array.isArray(syncedMatches) || syncedMatches.length === 0) return;
    const trialStore = getActiveTrialStore();
    const candidates = trialStore.entries.filter(
      (e) => e && !e.auxiliaryOutcome && e.createdAt,
    );
    if (candidates.length === 0) return;
    let changed = false;
    for (const entry of candidates.slice(-3)) {
      const tMs = Date.parse(entry.createdAt);
      if (!Number.isFinite(tMs)) continue;
      const match = syncedMatches.find((m) => {
        if (!m || m.remake) return false;
        if (m.queueId !== 420 && m.queueId !== 440) return false;
        const gc = Number(m.gameCreation || 0);
        return gc >= tMs - 60_000 && gc <= tMs + 90 * 60_000;
      });
      if (match) {
        attachAuxiliaryMatchOutcome(entry, {
          win: Boolean(match.win),
          durationSec: match.gameDuration || null,
          queueId: match.queueId,
        });
        changed = true;
      }
    }
    if (changed) persistActiveTrialStore();
  }
  const squadManager = createSquadManager({
    cacheDir,
    getDataset: () => state.dataset,
    getCnStats: () => (state.dataSource.mode === 'hybrid' ? getCnStatsForTier(state.dataSource.cnTier) : null),
    onTrialFeedback: ({ fromAccountId, senderLabel, feedback }) => {
      const trialStore = getActiveTrialStore();
      const res = recordMemberTrialFeedback(trialStore, {
        ...feedback,
        accountId: fromAccountId,
        label: senderLabel || feedback?.label,
        markReviewed: false,
      });
      if (res.ok) persistActiveTrialStore();
    },
    logger,
  });
  let activeClient = null;
  let selfPuuid = null;
  let entitlements = { accessToken: null, expMs: null, jwtMeta: null };
  let masteryMap = new Map();
  let matches = [];
  let matchesCacheFile = null;
  let lastMasteryFetchMs = 0;
  let lastGameflowPhase = null;
  let postGameSyncTimer = null;
  let datasetNoticeTimer = null;
  let startupUpdateTimer = null;
  let periodicUpdateTimer = null;
  let autoUpdateAttemptedVersion = null;
  let disposed = false;
  let loopTimer = null;
  const partyMemberHashes = new Set();
  let lobbySyncedInCurrentCs = false;
  let cachedPartyStatsMatchesRef = null;
  let cachedPartyStatsKey = '';
  let cachedPartyMemberStats = null;
  let autoAcceptTimer = null;
  let lastAutoAcceptDelayMs = null;
  let readyCheckAccepted = false;
  let lastAutoPopupMs = 0;
  const panelConnections = new Set();

  function resetLiveAccountState() {
    accountEpoch += 1;
    activeClient = null;
    selfPuuid = null;
    activeAccountKey = null;
    matches = [];
    matchesOwnerKey = null;
    matchesCacheFile = null;
    syncingEpoch = null;
    masteryMap = new Map();
    lastMasteryFetchMs = 0;
    liveRolePrefs = null;
    liveRolePrefsOwnerKey = null;
    liveTrialStore = null;
    liveTrialOwnerKey = null;
    activeTrialId = null;
    activeTrialStartedAt = 0;
    lastTrialCaptureSig = '';
    lastTrialStaleSig = '';
    roleProfileCache = null;
    lastLobbyPartyId = null;
    squadManager.clearAccount();
    teammateCache.clear();
    cachedPartyStatsMatchesRef = null;
    cachedPartyStatsKey = '';
    cachedPartyMemberStats = null;
    entitlements = { accessToken: null, expMs: null, jwtMeta: null };
    state.lcu.connected = false;
    state.lcu.method = null;
    state.lcu.summonerLevel = null;
    state.lcu.region = null;
    state.lcu.rsoPlatformId = null;
    state.lcu.sgpServerId = null;
    state.sgp = {
      source: 'none',
      syncing: false,
      progress: '',
      totalMatches: 0,
      syncedAt: null,
      lastError: null,
    };
    partyMemberHashes.clear();
    lobbySyncedInCurrentCs = false;
    readyCheckAccepted = false;
    cancelPendingAutoAccept();
    state.party = { inLobby: false, partySize: 0, premadeCount: 0 };
    lastGameflowPhase = null;
    if (postGameSyncTimer) {
      clearTimeout(postGameSyncTimer);
      postGameSyncTimer = null;
    }
    state.champSelect = {
      inChampSelect: false,
      benchEnabled: false,
      queueId: null,
      phase: null,
      localCellId: null,
      localRole: null,
      myTeam: [],
      theirTeam: [],
      bans: [],
      actionGroups: [],
    };
    if (state.updater.deferredForChampSelect && !disposed) {
      maybeTriggerAutoUpdate();
    }
  }

  function isSafeToAutoUpdateNow() {
    if (disposed) return false;
    if (state.champSelect?.inChampSelect) return false;
    if (lastGameflowPhase === 'ChampSelect' || lastGameflowPhase === 'ReadyCheck') return false;
    if (state.autoAccept?.pending) return false;
    return true;
  }

  function launchUpdateInstall({ allowSameVersion = false, isAuto = false } = {}) {
    if (state.updater.installing) {
      return { ok: false, status: 409, error: '正在下载或安装更新中' };
    }
    if (!state.updater.latestVersion || (!state.updater.hasUpdate && !allowSameVersion)) {
      return { ok: false, status: 400, error: '当前没有可安装的新版本，请先检查更新' };
    }
    state.updater.installing = true;
    state.updater.autoInstalling = Boolean(isAuto);
    state.updater.deferredForChampSelect = false;
    state.updater.lastError = null;
    state.updater.progress = isAuto ? '发现新版本，正在后台自动更新...' : '正在准备下载...';
    const infoSnap = {
      latestVersion: state.updater.latestVersion,
      fileName: state.updater.fileName,
      downloadUrl: state.updater.downloadUrl,
      downloadCandidates: state.updater.downloadCandidates,
      localFilePath: state.updater.localFilePath,
      sha256: state.updater.sha256,
      appBundle: state.updater.appBundle,
    };
    void (async () => {
      try {
        if (updateInstaller) {
          await updateInstaller({
            updateInfo: infoSnap,
            isAuto: Boolean(isAuto),
            onProgress: (msg) => {
              state.updater.progress = msg;
            },
          });
          return;
        }
        const liveHot = detectHotUpdateSupport({ projectRoot: PROJECT_ROOT });
        const canUseHotBundle =
          liveHot.supported &&
          infoSnap.appBundle?.sha256 &&
          ((Array.isArray(infoSnap.appBundle.downloadCandidates) && infoSnap.appBundle.downloadCandidates.length > 0) ||
            Boolean(infoSnap.appBundle.localFilePath)) &&
          compareVersions(liveHot.runtimeVersion || '0', infoSnap.appBundle.minRuntime || '1') >= 0;

        if (canUseHotBundle) {
          try {
            await downloadAndStageAppBundle({
              updateInfo: infoSnap,
              installDir: PROJECT_ROOT,
              onProgress: (msg) => {
                state.updater.progress = msg;
              },
            });
            state.updater.progress = '增量包校验通过，正在秒速热重启...';
            logger.info('updater', `轻量增量包就绪，准备热重启: v${infoSnap.latestVersion}`);
            setTimeout(() => {
              void stop().finally(() => process.exit(42));
            }, 250);
            return;
          } catch (hotErr) {
            logger.warn('updater', `轻量增量更新失败，自动回退整包安装: ${hotErr.message}`);
            state.updater.progress = '增量包不可用，自动切换完整安装包...';
          }
        }

        const { installerPath } = await downloadAndPrepareInstaller({
          updateInfo: infoSnap,
          onProgress: (msg) => {
            state.updater.progress = msg;
          },
        });
        state.updater.progress = IS_INSTALLED_APP ? '正在启动静默覆盖升级...' : '正在打开安装向导...';
        logger.info('updater', `启动安装包升级: v${infoSnap.latestVersion}`);
        await launchInstallerUpgrade({
          installerPath,
          installDir: PROJECT_ROOT,
          isInstalledSea: IS_INSTALLED_APP,
        });
      } catch (err) {
        state.updater.lastError = err.message || '安装更新失败';
        state.updater.progress = '';
        logger.warn('updater', state.updater.lastError);
      } finally {
        if (updateInstaller) {
          state.updater.installing = false;
          state.updater.autoInstalling = false;
        } else {
          setTimeout(() => {
            state.updater.installing = false;
            state.updater.autoInstalling = false;
          }, 3000).unref?.();
        }
      }
    })();
    return { ok: true, status: 202, started: true };
  }

  function maybeTriggerAutoUpdate() {
    if (
      disposed ||
      !state.updater.autoUpdate ||
      !state.updater.canAutoUpdate ||
      !state.updater.hasUpdate ||
      !state.updater.latestVersion ||
      state.updater.installing
    ) {
      return false;
    }
    if (autoUpdateAttemptedVersion === state.updater.latestVersion) {
      return false;
    }
    if (!isSafeToAutoUpdateNow()) {
      state.updater.deferredForChampSelect = true;
      state.updater.progress = `发现新版本 v${state.updater.latestVersion}，将在选人/就绪结束后自动更新`;
      return false;
    }
    autoUpdateAttemptedVersion = state.updater.latestVersion;
    const launched = launchUpdateInstall({ allowSameVersion: false, isAuto: true });
    return Boolean(launched.ok);
  }

  function cancelPendingAutoAccept() {
    if (autoAcceptTimer) {
      clearTimeout(autoAcceptTimer);
      autoAcceptTimer = null;
    }
    state.autoAccept.pending = false;
    state.autoAccept.scheduledDelayMs = null;
  }

  function scheduleAutoAcceptIfNeeded() {
    if (!state.autoAccept.enabled || !activeClient || disposed || autoAcceptTimer || readyCheckAccepted) {
      return;
    }
    const clientSnap = activeClient;
    void (async () => {
      const rc = await getReadyCheckState(clientSnap);
      if (!rc.ok || !rc.inProgress || rc.playerResponse !== 'None') return;
      if (!state.autoAccept.enabled || activeClient !== clientSnap || disposed || autoAcceptTimer || readyCheckAccepted) {
        return;
      }
      const delayMs = sampleHumanDelayMs(state.autoAccept.maxDelaySec, {
        lastDelayMs: lastAutoAcceptDelayMs,
      });
      lastAutoAcceptDelayMs = delayMs;
      state.autoAccept.pending = true;
      state.autoAccept.scheduledDelayMs = delayMs;
      state.autoAccept.lastError = null;

      const executeAccept = async () => {
        autoAcceptTimer = null;
        state.autoAccept.pending = false;
        state.autoAccept.scheduledDelayMs = null;
        if (!state.autoAccept.enabled || activeClient !== clientSnap || disposed || readyCheckAccepted) {
          return;
        }
        // 真正发 POST 前再次复检：若玩家期间已手动拒绝/接受，绝不覆盖
        const check = await getReadyCheckState(clientSnap);
        if (!check.ok || !check.inProgress || check.playerResponse !== 'None') {
          return;
        }
        const acceptRes = await acceptReadyCheck(clientSnap);
        if (acceptRes.ok) {
          readyCheckAccepted = true;
          state.autoAccept.acceptedCount += 1;
          state.autoAccept.lastAcceptedAt = new Date().toISOString();
          state.autoAccept.lastError = null;
          logger.info('lcu', `已自动接受对局 (拟人随机延迟 ${delayMs}ms)`);
        } else {
          state.autoAccept.lastError = acceptRes.error || `HTTP ${acceptRes.status}`;
          logger.warn('lcu', `自动接受对局失败: ${state.autoAccept.lastError}`);
        }
      };

      if (delayMs <= 0) {
        await executeAccept();
      } else {
        autoAcceptTimer = setTimeout(() => {
          void executeAccept();
        }, delayMs);
        autoAcceptTimer.unref?.();
      }
    })();
  }

  // 队友战绩仅内存缓存（TTL 15 分钟，上限 60 条，不落盘，不暴露 puuid）
  const TEAMMATE_CACHE_TTL_MS = 15 * 60 * 1000;
  const TEAMMATE_CACHE_MAX = 60;
  const teammateCache = new Map();
  let teammateFetchInFlight = false;

  function sanitizeChampSelectForClient(session) {
    if (!session || typeof session !== 'object') return session;
    const strip = (arr) =>
      (Array.isArray(arr) ? arr : []).map((p) => {
        if (!p || typeof p !== 'object') return p;
        const { _puuid, ...rest } = p;
        return rest;
      });
    return {
      ...session,
      myTeam: strip(session.myTeam),
      theirTeam: strip(session.theirTeam),
    };
  }

  function setTeammateCacheEntry(puuid, entry) {
    if (teammateCache.has(puuid)) {
      teammateCache.delete(puuid);
    }
    teammateCache.set(puuid, entry);
    while (teammateCache.size > TEAMMATE_CACHE_MAX) {
      const oldestKey = teammateCache.keys().next().value;
      teammateCache.delete(oldestKey);
    }
  }

  async function fetchVisibleTeammatesIfNeeded() {
    if (teammateFetchInFlight || !activeClient || !state.champSelect?.inChampSelect) return;
    const now = Date.now();
    const queueId = state.champSelect.queueId;
    const targets = (state.champSelect.myTeam || []).filter((p) => {
      if (!p || p.isSelf || p.isAnonymous || !p._puuid) return false;
      const cached = teammateCache.get(p._puuid);
      return !cached || now - cached.fetchedAt >= TEAMMATE_CACHE_TTL_MS;
    });
    if (targets.length === 0) return;

    teammateFetchInFlight = true;
    const expectedEpoch = accountEpoch;
    const expectedClient = activeClient;
    try {
      const tokenOk = await ensureFreshEntitlements(expectedClient, expectedEpoch);
      if (disposed || accountEpoch !== expectedEpoch || activeClient !== expectedClient) return;
      const sgpServerId = sgpServer ? sgpServer.toUpperCase() : state.lcu.sgpServerId;
      const baseUrl = hooks.getSgpBaseUrl(sgpServerId);

      for (let i = 0; i < targets.length; i++) {
        if (disposed || accountEpoch !== expectedEpoch || activeClient !== expectedClient) break;
        const t = targets[i];
        if (i > 0) {
          await new Promise((r) => setTimeout(r, 500));
        }
        if (disposed || accountEpoch !== expectedEpoch || activeClient !== expectedClient) break;

        let entry = null;
        if (tokenOk && baseUrl) {
          const sgpRes = await fetchTeammateRecentMatches({
            baseUrl,
            puuid: t._puuid,
            accessToken: entitlements.accessToken,
            queueId: queueId === 420 || queueId === 440 ? queueId : null,
            count: 20,
          });
          if (disposed || accountEpoch !== expectedEpoch || activeClient !== expectedClient) break;
          if (sgpRes.ok && sgpRes.games.length > 0) {
            entry = {
              fetchedAt: Date.now(),
              source: 'sgp',
              games: extractCompactTeammateRecords(sgpRes.games, t._puuid, 'sgp'),
            };
          } else if (sgpRes.ok && (queueId === 420 || queueId === 440)) {
            await new Promise((r) => setTimeout(r, 300));
            if (disposed || accountEpoch !== expectedEpoch || activeClient !== expectedClient) break;
            const fallbackRes = await fetchTeammateRecentMatches({
              baseUrl,
              puuid: t._puuid,
              accessToken: entitlements.accessToken,
              queueId: null,
              count: 20,
            });
            if (disposed || accountEpoch !== expectedEpoch || activeClient !== expectedClient) break;
            if (fallbackRes.ok) {
              entry = {
                fetchedAt: Date.now(),
                source: 'sgp',
                games: extractCompactTeammateRecords(fallbackRes.games, t._puuid, 'sgp'),
              };
            }
          }
        }

        if (!entry) {
          const lcuRes = await getLcuTeammateRecentMatches(expectedClient, t._puuid);
          if (disposed || accountEpoch !== expectedEpoch || activeClient !== expectedClient) break;
          if (lcuRes.ok) {
            entry = {
              fetchedAt: Date.now(),
              source: 'lcu',
              games: extractCompactTeammateRecords(lcuRes.games, t._puuid, 'lcu'),
            };
          } else {
            entry = { fetchedAt: Date.now(), source: 'unavailable', games: [] };
          }
        }

        if (!disposed && accountEpoch === expectedEpoch && activeClient === expectedClient) {
          setTeammateCacheEntry(t._puuid, entry);
        }
      }
    } finally {
      teammateFetchInFlight = false;
    }
  }

  /** 开黑成员分路英雄池：全部共同对局 + 仍有效的近 20 局内存记录，同一局只计一次 */
  function buildPartyMemberPool(p) {
    if (!p?.isPartyMember || !p._puuid || typeof p.role !== 'number') return null;
    const cached = p.isAnonymous ? null : teammateCache.get(p._puuid);
    const fresh = cached && cached.source !== 'unavailable' && Date.now() - cached.fetchedAt < TEAMMATE_CACHE_TTL_MS;
    const pool = buildRolePool({
      matches,
      memberHash: hashPuuid(p._puuid),
      recentRecords: fresh ? cached.games : [],
      role: p.role,
      currentPatch: state.dataset?.patchVersion || '',
    });
    return pool.sampleGames > 0 ? pool : null;
  }

  function buildTeammatePoolsForGlobalBan() {
    if (!state.champSelect?.inChampSelect || !state.dataset?.champions) return [];
    const now = Date.now();
    const pools = [];
    for (const p of state.champSelect.myTeam || []) {
      if (!p || p.isSelf || !p._puuid) continue;
      if (typeof p.role !== 'number' || p.role < 0 || p.role > 4) continue;
      // 开黑成员优先使用按分路合并的英雄池，样本不足时再退回近 20 局常用英雄
      const partyPool = buildPartyMemberPool(p);
      if (partyPool?.sampleGames >= RELIABLE_POOL_GAMES) {
        const top = getTrustedPool(partyPool).slice(0, 5);
        const totalEff = top.reduce((s, c) => s + c.effGames, 0);
        if (totalEff > 0) {
          pools.push({
            role: p.role,
            champions: top.map((c) => ({
              championKey: String(c.championId),
              zhName: state.dataset.champions[String(c.championId)]?.zhName || String(c.championId),
              games: c.games,
              weight: c.effGames / totalEff,
            })),
          });
          continue;
        }
      }
      if (p.isAnonymous) continue;
      const cached = teammateCache.get(p._puuid);
      if (!cached || cached.source === 'unavailable' || now - cached.fetchedAt >= TEAMMATE_CACHE_TTL_MS) {
        continue;
      }
      const summary = summarizeTeammateMatches(cached.games, p._puuid, 0, cached.source);
      const rawPool = Array.isArray(summary.poolChampions) ? summary.poolChampions : summary.topChampions || [];
      let matched = rawPool.filter((c) => {
        const g = state.dataset.champions[String(c.championId)]?.full?.[p.role]?.[1] || 0;
        return g >= 200;
      });
      if (matched.length === 0) {
        matched = rawPool
          .filter((c) => (state.dataset.champions[String(c.championId)]?.full?.[p.role]?.[1] || 0) > 0)
          .slice(0, 2);
      }
      const top3 = matched.slice(0, 3);
      const totalGames = top3.reduce((s, c) => s + Number(c.games || 0), 0);
      if (totalGames <= 0) continue;
      pools.push({
        role: p.role,
        champions: top3.map((c) => ({
          championKey: String(c.championId),
          zhName: state.dataset.champions[String(c.championId)]?.zhName || String(c.championId),
          games: c.games,
          weight: c.games / totalGames,
        })),
      });
    }
    return pools;
  }

  function buildPartyMembersForRecommend({ includeHovered = true, withPools = false } = {}) {
    if (!state.champSelect?.inChampSelect || partyMemberHashes.size === 0) return [];
    const list = [];
    for (const p of state.champSelect.myTeam || []) {
      if (!p || p.isSelf || !p.isPartyMember || !p._puuid) continue;
      const useChamp = p.locked
        ? p.championId
        : includeHovered
          ? p.championId || p.pickIntent
          : 0;
      list.push({
        cellId: p.cellId,
        role: typeof p.role === 'number' && p.role >= 0 && p.role <= 4 ? p.role : null,
        championKey: useChamp > 0 ? String(useChamp) : null,
        locked: Boolean(p.locked),
        hash: hashPuuid(p._puuid),
        pool: withPools ? buildPartyMemberPool(p) : null,
      });
    }
    return list;
  }

  function getCachedPartyOverview(hashes) {
    if (!hashes || hashes.length === 0) return null;
    const sortedHashes = [...new Set(hashes.filter(Boolean))].sort();
    if (sortedHashes.length === 0) return null;
    const key = sortedHashes.join(',');
    if (
      cachedPartyMemberStats &&
      cachedPartyStatsMatchesRef === matches &&
      cachedPartyStatsKey === key
    ) {
      return cachedPartyMemberStats;
    }
    const ctx = buildPartyContext({
      matches,
      partyMembers: sortedHashes.map((hash) => ({ hash })),
      targetRole: 0,
      currentPatch: state.dataset?.patchVersion || '',
    });
    cachedPartyStatsMatchesRef = matches;
    cachedPartyStatsKey = key;
    cachedPartyMemberStats = {
      memberStatsByHash: ctx.memberStatsByHash || {},
      roomTotalGames: ctx.roomTotalGames || 0,
      roomTotalWins: ctx.roomTotalWins || 0,
      roomWinrate: ctx.roomWinrate || 0,
      roomTopPairings: ctx.roomTopPairings || [],
    };
    return cachedPartyMemberStats;
  }

  function buildTeammatesByCellId() {
    const out = {};
    if (!state.champSelect?.inChampSelect) return out;
    const now = Date.now();
    const livePartyMembers = buildPartyMembersForRecommend();
    const overview = getCachedPartyOverview(livePartyMembers.map((m) => m.hash));
    const memberStatsByHash = overview?.memberStatsByHash || null;

    const buildPartyHistoryForPlayer = (p) => {
      if (!p?.isPartyMember || !p._puuid || !memberStatsByHash) return null;
      const ms = memberStatsByHash[hashPuuid(p._puuid)];
      if (!ms) return { isPartyMember: true, games: 0, wins: 0, winrate: 0, topPairings: [] };
      const getName = (cid) => state.dataset?.champions?.[String(cid)]?.zhName || String(cid);
      return {
        isPartyMember: true,
        games: ms.games,
        wins: ms.wins,
        winrate: ms.winrate,
        topPairings: (ms.topPairings || []).map((tp) => ({
          ...tp,
          selfZhName: getName(tp.selfChampId),
          allyZhName: getName(tp.allyChampId),
        })),
      };
    };

    const buildRolePoolForPlayer = (p) => {
      const pool = buildPartyMemberPool(p);
      if (!pool) return null;
      return {
        role: pool.role,
        roleLabel: ROLE_LABELS[pool.role],
        sampleGames: pool.sampleGames,
        sharedGames: pool.sharedGames,
        recentGames: pool.recentGames,
        reliable: pool.sampleGames >= RELIABLE_POOL_GAMES,
        champions: getTrustedPool(pool).slice(0, 5).map((c) => ({
          championId: c.championId,
          zhName: state.dataset?.champions?.[String(c.championId)]?.zhName || String(c.championId),
          games: c.games,
          wins: c.wins,
        })),
      };
    };

    for (const p of state.champSelect.myTeam || []) {
      if (!p || p.isSelf) continue;
      const partyHistory = buildPartyHistoryForPlayer(p);
      const rolePool = buildRolePoolForPlayer(p);
      if (p.isAnonymous || !p._puuid) {
        out[p.cellId] = { status: 'anonymous', partyHistory, rolePool };
        continue;
      }
      const cached = teammateCache.get(p._puuid);
      if (!cached || now - cached.fetchedAt >= TEAMMATE_CACHE_TTL_MS) {
        out[p.cellId] = { status: 'loading', partyHistory, rolePool };
        continue;
      }
      if (cached.source === 'unavailable') {
        out[p.cellId] = { status: 'unavailable', partyHistory, rolePool };
        continue;
      }
      const curChampId = p.championId || p.pickIntent || 0;
      const summary = summarizeTeammateMatches(cached.games, p._puuid, curChampId, cached.source, {
        assignedRole: p.role,
      });
      const enrichChamp = (c) => ({
        ...c,
        zhName: state.dataset?.champions?.[String(c.championId)]?.zhName || String(c.championId),
      });
      out[p.cellId] = {
        ...summary,
        partyHistory,
        rolePool,
        topChampions: summary.topChampions.map(enrichChamp),
        currentChampStats: summary.currentChampStats ? enrichChamp(summary.currentChampStats) : null,
      };
    }
    return out;
  }

  function pushSquadSummary() {
    if (!activeAccountKey) return;
    try {
      const summary = buildShareableProfileSummary(getCurrentRoleProfile());
      if (summary) squadManager.updateLocalSummary(summary);
    } catch {
      // keep squad sync strictly non-blocking
    }
  }

  // 启动即预加载本地战绩缓存（仅用于未连接客户端时的离线模拟模式，绝不混入实机账号推荐）
  const initialOfflineCache = findLatestOfflineMatchesCache(cacheDir);
  if (initialOfflineCache?.matches?.length) {
    offlineMatches = initialOfflineCache.matches;
    offlineSyncedAt = initialOfflineCache.syncedAt || null;
    offlineAccountKey = initialOfflineCache.accountKey || 'OFFLINE_LOCAL';
  }
  offlineRolePrefs = loadRolePreferences(cacheDir, offlineAccountKey);

  function getCurrentRoleProfile() {
    const isLive = Boolean(activeAccountKey);
    const currKey = isLive ? activeAccountKey : offlineAccountKey;
    const currMatches = isLive ? matches : offlineMatches;
    const currMastery = isLive ? masteryMap : new Map();
    const currPrefs = isLive
      ? liveRolePrefsOwnerKey === activeAccountKey && liveRolePrefs
        ? liveRolePrefs
        : createDefaultRolePreferences()
      : offlineRolePrefs;
    const patchVer = state.dataset?.patchVersion || '';
    const partyHashes = isLive && partyMemberHashes.size > 0 ? Array.from(partyMemberHashes).sort() : [];
    const partyKey = partyHashes.join(',');
    const syncedStamp = isLive ? state.sgp.syncedAt || '' : offlineSyncedAt || '';

    if (
      roleProfileCache &&
      roleProfileCache.accountKey === currKey &&
      roleProfileCache.matchesRef === currMatches &&
      roleProfileCache.matchesLen === currMatches.length &&
      roleProfileCache.masteryRef === currMastery &&
      roleProfileCache.masterySize === currMastery.size &&
      roleProfileCache.prefsRef === currPrefs &&
      roleProfileCache.patchVer === patchVer &&
      roleProfileCache.partyKey === partyKey &&
      roleProfileCache.syncedStamp === syncedStamp
    ) {
      return roleProfileCache.profile;
    }

    const partyOverview =
      partyHashes.length > 0 ? getCachedPartyOverview(partyHashes) : null;
    const profile = buildPersonalRoleProfile({
      matches: currMatches,
      masteryMap: currMastery,
      preferences: currPrefs,
      dataset: state.dataset,
      currentPatch: patchVer,
      partyOverview,
    });
    roleProfileCache = {
      accountKey: currKey,
      matchesRef: currMatches,
      matchesLen: currMatches.length,
      masteryRef: currMastery,
      masterySize: currMastery.size,
      prefsRef: currPrefs,
      patchVer,
      partyKey,
      syncedStamp,
      profile,
    };
    return profile;
  }

  function setDatasetNotice(text) {
    state.datasetSync.notice = text;
    if (datasetNoticeTimer) {
      clearTimeout(datasetNoticeTimer);
      datasetNoticeTimer = null;
    }
    if (text && !disposed) {
      datasetNoticeTimer = setTimeout(() => {
        state.datasetSync.notice = null;
        datasetNoticeTimer = null;
      }, 12000);
      datasetNoticeTimer.unref?.();
    }
  }

  async function runDatasetSync(forceRefresh = false, hardForce = false) {
    if (state.datasetSync.syncing) return;
    state.datasetSync.syncing = true;
    state.datasetSync.lastError = null;
    setDatasetNotice(null);
    try {
      const result = await loadOrSyncDataset({
        cacheDir,
        forceRefresh,
        hardForce,
        onProgress: ({ message }) => {
          state.datasetSync.progress = message;
        },
      });
      state.dataset = result.dataset;
      state.datasetSync.source = result.source;
      state.datasetSync.progress = '';
      if (result.source === 'up-to-date') {
        setDatasetNotice('已是最新');
      } else if (result.source === 'downloaded') {
        setDatasetNotice('已更新');
      }
      logger.info('dataset', `DraftGap 数据已就绪 (${result.source})`, { patch: result.dataset?.patchVersion });
    } catch (err) {
      state.datasetSync.lastError = err.message;
      state.datasetSync.progress = '';
      logger.warn('dataset', err.message);
    } finally {
      state.datasetSync.syncing = false;
    }
  }

  async function ensureFreshEntitlements(clientRef = activeClient, expectedEpoch = accountEpoch) {
    if (!clientRef) return false;
    const now = Date.now();
    const needsRefresh =
      !entitlements.accessToken ||
      (entitlements.expMs && entitlements.expMs - now < 5 * 60 * 1000);
    if (!needsRefresh) return true;

    const ent = await hooks.getEntitlementsToken(clientRef);
    if (disposed || accountEpoch !== expectedEpoch || activeClient !== clientRef) return false;
    if (ent.ok) {
      entitlements = {
        accessToken: ent.accessToken,
        expMs: ent.expMs,
        jwtMeta: ent.jwtMeta,
      };
      return true;
    }
    return false;
  }

  async function runMatchesSync(fullResync = false) {
    if (state.sgp.syncing && syncingEpoch === accountEpoch) return;
    if (!activeClient || !selfPuuid || !activeAccountKey) {
      state.sgp.lastError = '客户端未连接，无法同步战绩';
      return;
    }

    const expectedEpoch = accountEpoch;
    const expectedKey = activeAccountKey;
    const expectedClient = activeClient;
    const expectedPuuid = selfPuuid;
    const expectedSgpServerId = sgpServer ? sgpServer.toUpperCase() : state.lcu.sgpServerId;
    const isStillActive = () =>
      !disposed &&
      accountEpoch === expectedEpoch &&
      activeAccountKey === expectedKey &&
      activeClient === expectedClient;

    syncingEpoch = expectedEpoch;
    state.sgp.syncing = true;
    state.sgp.lastError = null;
    let targetCacheFile = null;
    try {
      const tokenOk = await ensureFreshEntitlements(expectedClient, expectedEpoch);
      if (!isStillActive()) return;
      const baseUrl = hooks.getSgpBaseUrl(expectedSgpServerId);

      if (tokenOk && baseUrl) {
        targetCacheFile = buildMatchesCachePath(cacheDir, expectedSgpServerId, expectedPuuid);
        matchesCacheFile = targetCacheFile;
        const res = await hooks.syncSgpMatches({
          baseUrl,
          puuid: expectedPuuid,
          accessToken: entitlements.accessToken,
          cacheFile: targetCacheFile,
          fullResync,
          onProgress: ({ message }) => {
            if (isStillActive()) {
              state.sgp.progress = message;
            }
          },
        });
        if (!isStillActive()) return;
        matches = res.matches;
        matchesOwnerKey = expectedKey;
        state.sgp.source = 'sgp';
        state.sgp.totalMatches = res.totalCount;
        state.sgp.syncedAt = res.syncedAt;
        state.sgp.progress = '';
        attachRecentMatchToPendingTrial(res.matches);
        pushSquadSummary();
        return;
      }

      throw new Error(!baseUrl ? `未找到 SGP 节点: ${expectedSgpServerId || 'empty'}` : '无法获取 entitlements token');
    } catch (sgpErr) {
      if (!isStillActive()) return;
      if (targetCacheFile) {
        const partialCache = loadMatchesCache(targetCacheFile);
        if (partialCache?.matches?.length > 0) {
          matches = partialCache.matches;
          matchesOwnerKey = expectedKey;
          state.sgp.source = 'sgp';
          state.sgp.totalMatches = partialCache.matches.length;
          if (partialCache.syncedAt) state.sgp.syncedAt = partialCache.syncedAt;
          state.sgp.lastError = `SGP 部分同步中断(${sgpErr.message})，已保留本地 ${partialCache.matches.length} 场战绩`;
          logger.warn('sgp', sgpErr.message);
          state.sgp.progress = '';
          return;
        }
      }
      // 自动回退到 LCU 近期 20 局
      state.sgp.lastError = `SGP 失败(${sgpErr.message})，已尝试回退 LCU`;
      logger.warn('sgp', sgpErr.message);
      const lcuRes = await hooks.getLcuRecentMatches(expectedClient, expectedPuuid);
      if (!isStillActive()) return;
      if (lcuRes.ok && lcuRes.matches.length > 0 && (matchesOwnerKey !== expectedKey || matches.length === 0)) {
        matches = lcuRes.matches;
        matchesOwnerKey = expectedKey;
        state.sgp.source = 'lcu';
        state.sgp.totalMatches = matches.length;
        state.sgp.syncedAt = new Date().toISOString();
      }
      state.sgp.progress = '';
    } finally {
      if (accountEpoch === expectedEpoch && syncingEpoch === expectedEpoch) {
        state.sgp.syncing = false;
        syncingEpoch = null;
      }
    }
  }

  async function refreshMasteryIfNeeded(force = false) {
    if (!activeClient || !selfPuuid) return;
    if (!force && Date.now() - lastMasteryFetchMs < 5 * 60 * 1000) return;
    const expectedEpoch = accountEpoch;
    const expectedClient = activeClient;
    const expectedPuuid = selfPuuid;
    const res = await hooks.getChampionMastery(expectedClient, expectedPuuid);
    if (disposed || accountEpoch !== expectedEpoch || activeClient !== expectedClient) return;
    if (res.ok) {
      masteryMap = res.masteryMap;
      lastMasteryFetchMs = Date.now();
      pushSquadSummary();
    }
  }

  async function tickBackground({ scheduleNext = true } = {}) {
    if (disposed) return;
    let nextDelayMs = 5000;

    try {
      if (!activeClient) {
        const discovered = await hooks.discoverClient(lockfile);
        state.lcu.elevatedHint = Boolean(discovered.elevatedHint);
        if (discovered.found) {
          const sum = await hooks.getCurrentSummoner(discovered);
          if (sum.ok && !disposed) {
            const ent = await hooks.getEntitlementsToken(discovered);
            const nextEntitlements = ent.ok
              ? { accessToken: ent.accessToken, expMs: ent.expMs, jwtMeta: ent.jwtMeta }
              : { accessToken: null, expMs: null, jwtMeta: null };
            const resolved = await hooks.resolveRegionAndPlatform(discovered, nextEntitlements.jwtMeta);
            if (!disposed) {
              const resolvedSgpServerId = sgpServer ? sgpServer.toUpperCase() : resolved.sgpServerId || null;
              const nextAccountKey = `${resolvedSgpServerId || 'UNKNOWN'}:${hashPuuid(sum.puuid)}`;

              // 切换/连接账号前先彻底重置运行时状态并推进 accountEpoch，杜绝跨账号串号与旧异步写回
              resetLiveAccountState();

              activeClient = discovered;
              selfPuuid = sum.puuid;
              activeAccountKey = nextAccountKey;
              liveRolePrefs = loadRolePreferences(cacheDir, nextAccountKey);
              liveRolePrefsOwnerKey = nextAccountKey;
              roleProfileCache = null;
              entitlements = nextEntitlements;
              squadManager.setAccount({
                accountKey: nextAccountKey,
                memberHash: hashPuuid(sum.puuid),
                sgpServerId: resolvedSgpServerId,
              });
              state.lcu.connected = true;
              state.lcu.method = discovered.method;
              state.lcu.summonerLevel = sum.summonerLevel;
              state.lcu.region = resolved.region || null;
              state.lcu.rsoPlatformId = resolved.rsoPlatformId || null;
              state.lcu.sgpServerId = resolvedSgpServerId;
              state.lcu.lastError = null;

              // 仅预加载当前账号自己的本地缓存
              if (resolvedSgpServerId) {
                const ownCachePath = buildMatchesCachePath(cacheDir, resolvedSgpServerId, sum.puuid);
                const ownCache = loadMatchesCache(ownCachePath);
                if (ownCache?.matches?.length) {
                  matches = ownCache.matches;
                  matchesOwnerKey = nextAccountKey;
                  matchesCacheFile = ownCachePath;
                  state.sgp.source = 'cache';
                  state.sgp.totalMatches = matches.length;
                  state.sgp.syncedAt = ownCache.syncedAt || null;
                }
              }

              await refreshMasteryIfNeeded(true);
              pushSquadSummary();
              void runMatchesSync(false);
              nextDelayMs = 1500;
            }
          }
        }
      } else {
        const expectedEpoch = accountEpoch;
        const expectedClient = activeClient;
        const csRes = await hooks.getChampSelectSession(expectedClient);
        if (disposed || accountEpoch !== expectedEpoch || activeClient !== expectedClient) {
          // 账号已切换或断开，丢弃过期响应
        } else if (!csRes.ok && csRes.status === 0) {
          // 连接断开：彻底清空当前账号运行时数据
          resetLiveAccountState();
          nextDelayMs = 3000;
        } else if (csRes.ok && csRes.session) {
          // 轮询房间成员：大厅内持续同步；进入 ChampSelect 后仅拉一次并保留快照，避免每 1.2s 重复请求
          if (!csRes.session.inChampSelect) {
            lobbySyncedInCurrentCs = false;
          }
          if (!csRes.session.inChampSelect || !lobbySyncedInCurrentCs) {
            const lobbyRes = await hooks.getLobbyMembers(expectedClient);
            if (disposed || accountEpoch !== expectedEpoch || activeClient !== expectedClient) {
              // skip stale
            } else if (lobbyRes.ok && lobbyRes.inLobby) {
              partyMemberHashes.clear();
              for (const mp of lobbyRes.memberPuuids) {
                if (mp && mp !== selfPuuid) {
                  partyMemberHashes.add(hashPuuid(mp));
                }
              }
              lastLobbyPartyId = lobbyRes.partyId || null;
              state.party = {
                inLobby: true,
                partySize: lobbyRes.memberPuuids.length,
                premadeCount: partyMemberHashes.size,
              };
            } else if (lobbyRes.ok && !lobbyRes.inLobby && !csRes.session.inChampSelect) {
              partyMemberHashes.clear();
              lastLobbyPartyId = null;
              state.party = { inLobby: false, partySize: 0, premadeCount: 0 };
            }
            if (csRes.session.inChampSelect) {
              lobbySyncedInCurrentCs = true;
            }
          }

          if (!disposed && accountEpoch === expectedEpoch && activeClient === expectedClient) {
            // 为我方选人槽位打上房间开黑标记（支持 2/3/5 排，排除匹配路人）
            const taggedMyTeam = (csRes.session.myTeam || []).map((p) => ({
              ...p,
              isPartyMember: Boolean(!p.isSelf && p._puuid && partyMemberHashes.has(hashPuuid(p._puuid))),
            }));
            state.champSelect = { ...csRes.session, myTeam: taggedMyTeam };
            const allRoomHashes = [
              ...(selfPuuid ? [hashPuuid(selfPuuid)] : []),
              ...Array.from(partyMemberHashes),
            ];
            const bpSeatsByMemberHash = {};
            if (csRes.session.inChampSelect) {
              for (const p of taggedMyTeam) {
                if (!p.isSelf && !p.isPartyMember) continue;
                const h = p.isSelf && selfPuuid ? hashPuuid(selfPuuid) : p._puuid ? hashPuuid(p._puuid) : '';
                if (h) bpSeatsByMemberHash[h] = Number.isInteger(p.role) ? p.role : null;
              }
            }
            const bpActionGroups = Array.isArray(csRes.session.actionGroups) ? csRes.session.actionGroups : [];
            const bpBoard = csRes.session.inChampSelect
              ? {
                  queueId: csRes.session.queueId ?? null,
                  benchEnabled: Boolean(csRes.session.benchEnabled),
                  phase: csRes.session.phase ?? null,
                  myTeam: taggedMyTeam.map((p) => {
                    const isTrioMember = Boolean(p.isSelf || p.isPartyMember);
                    const memberHash = isTrioMember
                      ? p.isSelf && selfPuuid
                        ? hashPuuid(selfPuuid)
                        : p._puuid
                          ? hashPuuid(p._puuid)
                          : ''
                      : '';
                    return {
                      cellId: p.cellId ?? null,
                      role: Number.isInteger(p.role) ? p.role : null,
                      championId: Number(p.championId || 0),
                      pickIntent: Number(p.pickIntent || 0),
                      locked: Boolean(p.locked),
                      isTrioMember,
                      memberHash: memberHash || null,
                    };
                  }),
                  theirTeam: (csRes.session.theirTeam || []).map((p) => ({
                    cellId: p.cellId ?? null,
                    role: Number.isInteger(p.role) ? p.role : null,
                    championId: Number(p.championId || 0),
                    locked: Boolean(p.locked),
                  })),
                  bans: (Array.isArray(csRes.session.bans) ? csRes.session.bans : [])
                    .map((id) => Number(id || 0))
                    .filter((id) => id > 0),
                  actionGroups: bpActionGroups,
                }
              : null;
            const boardDigest = csRes.session.inChampSelect
              ? JSON.stringify([
                  taggedMyTeam.map((p) => [p.role, p.championId, p.locked]),
                  (csRes.session.theirTeam || []).map((p) => [p.championId, p.locked]),
                  csRes.session.bans || [],
                  bpActionGroups.map((g) =>
                    (Array.isArray(g) ? g : [])
                      .filter((a) => a?.type === 'pick')
                      .map((a) => [a.actorCellId, Boolean(a.isInProgress), Boolean(a.completed)]),
                  ),
                ])
              : '';
            squadManager.updateLocalRoom({
              inLobby: Boolean(state.party.inLobby),
              partyId: lastLobbyPartyId,
              memberHashes: allRoomHashes,
              inChampSelect: Boolean(csRes.session.inChampSelect),
              queueId: csRes.session.queueId ?? null,
              benchEnabled: Boolean(csRes.session.benchEnabled),
              bpSeatsByMemberHash,
              bpBoard,
              boardDigest,
            });
            if (csRes.session.inChampSelect && bpBoard) {
              captureLiveTrioTrialIfNeeded(bpBoard);
            }
            if (csRes.session.inChampSelect) {
              const snapActionGroups = Array.isArray(csRes.session.actionGroups) ? csRes.session.actionGroups : [];
              const snapSig = JSON.stringify([csRes.session.queueId, csRes.session.phase, snapActionGroups]);
              if (snapSig !== lastDraftSnapshotSig) {
                lastDraftSnapshotSig = snapSig;
                recentDraftSnapshots.push({
                  at: new Date().toISOString(),
                  queueId: csRes.session.queueId ?? null,
                  phase: csRes.session.phase ?? null,
                  localCellId: csRes.session.localCellId ?? null,
                  localRole: csRes.session.localRole ?? null,
                  myTeam: taggedMyTeam.map((p) => ({
                    cellId: p.cellId ?? null,
                    role: p.role ?? null,
                    championId: p.championId || 0,
                    locked: Boolean(p.locked),
                    isSelf: Boolean(p.isSelf),
                    isPartyMember: Boolean(p.isPartyMember),
                  })),
                  theirTeam: (csRes.session.theirTeam || []).map((p) => ({
                    cellId: p.cellId ?? null,
                    championId: p.championId || 0,
                    locked: Boolean(p.locked),
                  })),
                  actionGroups: snapActionGroups,
                });
                while (recentDraftSnapshots.length > DRAFT_SNAPSHOT_MAX) {
                  recentDraftSnapshots.shift();
                }
              }
            }
            nextDelayMs = csRes.session.inChampSelect ? 1200 : 2500;
            await ensureFreshEntitlements(expectedClient, expectedEpoch);
            await refreshMasteryIfNeeded(false);
            if (disposed || accountEpoch !== expectedEpoch || activeClient !== expectedClient) {
              // skip stale
            } else if (csRes.session.inChampSelect) {
              const enteredChampSelect = lastGameflowPhase !== 'ChampSelect';
              readyCheckAccepted = false;
              cancelPendingAutoAccept();
              lastGameflowPhase = 'ChampSelect';
              void fetchVisibleTeammatesIfNeeded();
              if (enteredChampSelect && state.ui.autoPopupOnChampSelect && autoConnect) {
                const nowMs = Date.now();
                if (nowMs - lastAutoPopupMs > 5000) {
                  lastAutoPopupMs = nowMs;
                  const actualPort = server.address()?.port || port;
                  void wakePanel({
                    isOpen: () => disposed || panelConnections.size > 0,
                    open: () => openAppWindow(`http://${host}:${actualPort}`),
                  }).catch((err) => logger.warn('panel', err.message));
                }
              }
            } else {
              const gf = await hooks.getGameflowPhase(expectedClient);
              if (disposed || accountEpoch !== expectedEpoch || activeClient !== expectedClient) {
                // skip stale
              } else if (gf.ok && gf.phase) {
                const prevPhase = lastGameflowPhase;
                const newPhase = gf.phase;
                if (newPhase === 'ReadyCheck') {
                  if (state.autoAccept.enabled) {
                    nextDelayMs = 900;
                    scheduleAutoAcceptIfNeeded();
                  }
                } else {
                  readyCheckAccepted = false;
                  cancelPendingAutoAccept();
                  if (state.autoAccept.enabled && newPhase === 'Matchmaking') {
                    nextDelayMs = 900;
                  }
                }
                const wasInGame =
                  prevPhase === 'InProgress' ||
                  prevPhase === 'WaitingForStats' ||
                  prevPhase === 'PreEndOfGame';
                const isPostGame =
                  newPhase === 'EndOfGame' || newPhase === 'Lobby' || newPhase === 'None';
                if (wasInGame && isPostGame) {
                  if (activeTrialId) {
                    const trialStore = getActiveTrialStore();
                    const cur = trialStore.entries.find((e) => e && e.trialId === activeTrialId);
                    if (cur) {
                      cur.awaitingFeedback = true;
                      persistActiveTrialStore();
                    }
                    activeTrialId = null;
                    activeTrialStartedAt = 0;
                    lastTrialCaptureSig = '';
                    lastTrialStaleSig = '';
                  }
                  if (postGameSyncTimer) clearTimeout(postGameSyncTimer);
                  postGameSyncTimer = setTimeout(() => {
                    postGameSyncTimer = null;
                    void runMatchesSync(false);
                  }, 4000);
                  postGameSyncTimer.unref?.();
                }
                lastGameflowPhase = newPhase;
                if (state.updater.deferredForChampSelect && isSafeToAutoUpdateNow()) {
                  maybeTriggerAutoUpdate();
                }
              }
            }
          }
        }
      }
    } catch (err) {
      state.lcu.lastError = err.message;
      logger.error('lcu', err);
    }

    if (scheduleNext && !disposed) {
      loopTimer = setTimeout(tickBackground, nextDelayMs);
      loopTimer.unref?.();
    }
  }

  function getCnStatsForTier(tier = state.dataSource.cnTier) {
    const safeTier = normalizeDataSourceConfig({ mode: 'hybrid', cnTier: tier }).cnTier;
    if (cnStatsByTier.has(safeTier)) return cnStatsByTier.get(safeTier);
    const disk = loadCnTierStatsCache(cacheDir, safeTier);
    if (disk) {
      cnStatsByTier.set(safeTier, disk);
      return disk;
    }
    return null;
  }

  async function syncCnStats(tier = state.dataSource.cnTier, { force = false } = {}) {
    const safeTier = normalizeDataSourceConfig({ mode: 'hybrid', cnTier: tier }).cnTier;
    if (cnStatsSyncInFlight.has(safeTier)) {
      return cnStatsSyncInFlight.get(safeTier);
    }
    state.dataSource.syncing = true;
    state.dataSource.lastError = null;
    const promise = (async () => {
      try {
        const res = await loadOrFetchCnTierStats({
          cacheDir,
          tier: safeTier,
          fallbackPatch: state.dataset?.patchVersion || '16.24',
          force,
          fetcher: cnStatsFetcher,
        });
        if (res.ok && res.stats) {
          cnStatsByTier.set(safeTier, res.stats);
          state.dataSource.lastError = res.stale ? res.error || null : null;
        } else {
          state.dataSource.lastError = res.error || '国服数据拉取失败，已回退 DraftGap';
        }
        return res;
      } catch (err) {
        state.dataSource.lastError = err?.message || '国服数据拉取异常';
        logger.warn('cn-stats', state.dataSource.lastError);
        return { ok: false, stats: null, error: state.dataSource.lastError };
      } finally {
        cnStatsSyncInFlight.delete(safeTier);
        if (cnStatsSyncInFlight.size === 0) {
          state.dataSource.syncing = false;
        }
      }
    })();
    cnStatsSyncInFlight.set(safeTier, promise);
    return promise;
  }

  function getPublicStatus() {
    const ds = state.dataset;
    const activeCnStats = getCnStatsForTier(state.dataSource.cnTier);
    const cnRoleCounts = activeCnStats?.laneSummary
      ? Object.fromEntries(
          [0, 1, 2, 3, 4].map((r) => [r, Number(activeCnStats.laneSummary[r]?.count || 0)]),
        )
      : null;
    let partyHistory = null;
    if (partyMemberHashes.size > 0) {
      const overview = getCachedPartyOverview(Array.from(partyMemberHashes));
      if (overview) {
        const getName = (cid) => ds?.champions?.[String(cid)]?.zhName || String(cid);
        partyHistory = {
          games: overview.roomTotalGames,
          wins: overview.roomTotalWins,
          winrate: overview.roomWinrate,
          topPairings: overview.roomTopPairings.map((tp) => ({
            selfChampId: tp.selfChampId,
            allyChampId: tp.allyChampId,
            selfZhName: getName(tp.selfChampId),
            allyZhName: getName(tp.allyChampId),
            games: tp.games,
            wins: tp.wins,
            winrate: tp.winrate,
          })),
        };
      }
    }
    return {
      appVersion: APP_VERSION,
      lcu: state.lcu,
      sgp: state.sgp,
      party: {
        ...state.party,
        history: partyHistory,
      },
      autoAccept: state.autoAccept,
      ui: state.ui,
      updater: {
        source: state.updater.source,
        mirrorPrefix: state.updater.mirrorPrefix,
        autoUpdate: state.updater.autoUpdate,
        checking: state.updater.checking,
        installing: state.updater.installing,
        autoInstalling: state.updater.autoInstalling,
        deferredForChampSelect: state.updater.deferredForChampSelect,
        progress: state.updater.progress,
        currentVersion: state.updater.currentVersion,
        latestVersion: state.updater.latestVersion,
        hasUpdate: state.updater.hasUpdate,
        fileName: state.updater.fileName,
        notes: state.updater.notes,
        checkedAt: state.updater.checkedAt,
        lastError: state.updater.lastError,
        isInstalledSea: state.updater.isInstalledSea,
        canHotUpdate: state.updater.canHotUpdate,
        canAutoUpdate: state.updater.canAutoUpdate,
      },
      masteryCount: masteryMap.size,
      dataSource: {
        mode: state.dataSource.mode,
        cnTier: state.dataSource.cnTier,
        cnTierLabel: state.dataSource.cnTierLabel,
        cnTierShortLabel: state.dataSource.cnTierShortLabel,
        cnStats: {
          ready: Boolean(activeCnStats),
          tier: activeCnStats?.tier || state.dataSource.cnTier,
          patchVersion: activeCnStats?.patchVersion || null,
          statDate: activeCnStats?.statDate || null,
          savedAt: activeCnStats?.savedAt || null,
          fresh: activeCnStats ? isCnStatsFresh(activeCnStats) : false,
          roleCounts: cnRoleCounts,
          ...summarizeCnCoverage(activeCnStats),
          syncing: state.dataSource.syncing,
          lastError: state.dataSource.lastError,
        },
      },
      dataset: {
        ready: Boolean(ds),
        patchVersion: ds?.patchVersion || null,
        patchDate: ds?.patchDate || null,
        fullDate: ds?.fullDate || null,
        savedAt: ds?.savedAt || null,
        fresh: ds ? isDatasetFresh(ds) : false,
        championCount: ds?.champions ? Object.keys(ds.champions).length : 0,
        syncing: state.datasetSync.syncing,
        progress: state.datasetSync.progress,
        lastError: state.datasetSync.lastError,
        notice: state.datasetSync.notice,
      },
    };
  }

  function getChampionsList() {
    if (!state.dataset?.champions) return [];
    return Object.values(state.dataset.champions)
      .map((c) => {
        const keyNum = Number(c.key);
        const totalGames = Object.values(c.full || {}).reduce((acc, pair) => acc + (pair?.[1] || 0), 0);
        const mainRole = Object.entries(c.full || {}).sort((a, b) => (b[1]?.[1] || 0) - (a[1]?.[1] || 0))[0]?.[0];
        return {
          key: String(c.key),
          id: c.id,
          name: c.name,
          zhName: c.zhName,
          totalGames,
          mainRole: mainRole !== undefined ? Number(mainRole) : 0,
          masteryPoints: masteryMap.get(keyNum)?.championPoints || 0,
        };
      })
      .sort((a, b) => a.zhName.localeCompare(b.zhName, 'zh-CN'));
  }

  const clientErrorTimestamps = [];

  const server = http.createServer(async (req, res) => {
    try {
      if (!isRequestOriginAllowed(req)) {
        return sendJson(res, 403, { ok: false, error: 'Forbidden: local access only' });
      }
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = reqUrl.pathname;

      if (pathname === '/api/diagnostics' && req.method === 'GET') {
        const mem = process.memoryUsage();
        return sendJson(res, 200, {
          appVersion: APP_VERSION,
          generatedAt: new Date().toISOString(),
          nodeVersion: process.version,
          platform: process.platform,
          uptimeSec: Math.round(process.uptime()),
          memory: {
            rssMB: round2(mem.rss / 1048576),
            heapUsedMB: round2(mem.heapUsed / 1048576),
            heapTotalMB: round2(mem.heapTotal / 1048576),
          },
          status: getPublicStatus(),
          recentLogs: logger.getRecentEntries(60),
          recentDraftSnapshots,
        });
      }

      if (pathname === '/api/client-error' && req.method === 'POST') {
        const now = Date.now();
        while (clientErrorTimestamps.length > 0 && now - clientErrorTimestamps[0] > 60000) {
          clientErrorTimestamps.shift();
        }
        if (clientErrorTimestamps.length >= 20) {
          return sendJson(res, 429, { ok: false, error: 'Too many error reports' });
        }
        clientErrorTimestamps.push(now);
        const body = await readJsonBody(req, 16 * 1024);
        logger.error('client', body?.message || 'Unknown client error', {
          source: body?.source || '',
          line: body?.line ?? null,
          col: body?.col ?? null,
          stack: typeof body?.stack === 'string' ? body.stack.slice(0, 600) : '',
        });
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/status' && req.method === 'GET') {
        return sendJson(res, 200, getPublicStatus());
      }

      if (pathname === '/api/champions' && req.method === 'GET') {
        return sendJson(res, 200, {
          patchVersion: state.dataset?.patchVersion || null,
          champions: getChampionsList(),
        });
      }

      // A live stream survives background timer throttling and closes with the page.
      if (pathname === '/api/panel-presence' && req.method === 'GET') {
        panelConnections.add(res);
        res.once('close', () => panelConnections.delete(res));
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
        res.write(': connected\n\n');
        return;
      }

      if (pathname === '/api/state' && req.method === 'GET') {
        return sendJson(res, 200, {
          status: getPublicStatus(),
          champSelect: sanitizeChampSelectForClient(state.champSelect),
          teammatesByCellId: buildTeammatesByCellId(),
          roleProfile: getCurrentRoleProfile(),
          squad: squadManager.getPublicState(),
          trial: getTrialPublicState(),
        });
      }

      if (pathname === '/api/role-profile' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          profile: getCurrentRoleProfile(),
        });
      }

      if (pathname === '/api/role-profile/preferences' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const isLive = Boolean(activeAccountKey);
        const targetAccountKey = isLive ? activeAccountKey : offlineAccountKey;
        const currentPrefs = isLive
          ? liveRolePrefsOwnerKey === activeAccountKey && liveRolePrefs
            ? liveRolePrefs
            : createDefaultRolePreferences()
          : offlineRolePrefs;
        const next = applyRolePreferenceAction(currentPrefs, body);
        if (!next.ok) {
          return sendJson(res, 400, { ok: false, error: next.error });
        }
        const saved = saveRolePreferences(cacheDir, targetAccountKey, next.preferences);
        if (isLive) {
          liveRolePrefs = saved;
          liveRolePrefsOwnerKey = targetAccountKey;
        } else {
          offlineRolePrefs = saved;
        }
        roleProfileCache = null;
        pushSquadSummary();
        return sendJson(res, 200, {
          ok: true,
          profile: getCurrentRoleProfile(),
        });
      }

      if (pathname === '/api/squad/state' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, squad: squadManager.getPublicState() });
      }

      if (pathname === '/api/squad/config' && req.method === 'POST') {
        const body = await readJsonBody(req);
        squadManager.updateConfig({
          enabled: typeof body?.enabled === 'boolean' ? body.enabled : undefined,
          relayUrl: typeof body?.relayUrl === 'string' ? body.relayUrl : undefined,
          displayLabel: typeof body?.displayLabel === 'string' ? body.displayLabel : undefined,
        });
        pushSquadSummary();
        return sendJson(res, 200, { ok: true, squad: squadManager.getPublicState() });
      }

      if (pathname === '/api/squad/pair' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const action = String(body?.action || '').trim();
        const peerAccountId = String(body?.peerAccountId || '').trim();
        let out;
        if (action === 'confirm') out = squadManager.confirmPair(peerAccountId, body?.pairingCode || '');
        else if (action === 'reject') out = squadManager.rejectPair(peerAccountId);
        else if (action === 'revoke') out = squadManager.revokePeer(peerAccountId);
        else out = { ok: false, error: '不支持的配对操作' };
        return sendJson(res, out.ok ? 200 : 400, { ...out, squad: squadManager.getPublicState() });
      }

      if (pathname === '/api/squad/bp-swap' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const action = String(body?.action || '').trim();
        let out;
        if (action === 'decline') out = squadManager.declineBpSwap(body?.proposalKey);
        else if (action === 'resetDeclined') out = squadManager.resetDeclinedBpSwaps();
        else out = { ok: false, error: '不支持的换位操作' };
        return sendJson(res, out.ok ? 200 : 400, { ...out, squad: squadManager.getPublicState() });
      }

      if (pathname === '/api/trial/summary' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, ...getTrialPublicState() });
      }

      if (pathname === '/api/trial/export' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, ...exportSanitizedTrialReport(getActiveTrialStore()) });
      }

      if (pathname === '/api/trial/capture' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const trialStore = getActiveTrialStore();
        const trialId = String(body?.trialId || activeTrialId || `trial-${Date.now()}`).trim();
        const entry = createOrUpdateTrialEntry(trialStore, {
          trialId,
          queueId: body?.queueId ?? state.champSelect?.queueId ?? null,
          planVersion: body?.planVersion ?? null,
          inputsDigest: body?.inputsDigest ?? null,
          trioDraft: body?.trioDraft || body?.trioPlan || null,
          bpSwap: body?.bpSwap || null,
          legacyBaseline: body?.legacyBaseline || null,
          staleDuringPick: Boolean(body?.staleDuringPick),
          awaitingFeedback: Boolean(body?.awaitingFeedback),
        });
        if (!entry) {
          return sendJson(res, 400, { ok: false, error: '缺少有效的试用记录信息' });
        }
        if (body?.board) {
          reconcileTrialLocks(entry, { board: body.board, dataset: state.dataset });
        }
        if (body?.auxiliaryOutcome) {
          attachAuxiliaryMatchOutcome(entry, body.auxiliaryOutcome);
        }
        persistActiveTrialStore();
        return sendJson(res, 200, { ok: true, trial: entry, ...getTrialPublicState() });
      }

      if (pathname === '/api/trial/feedback' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const trialStore = getActiveTrialStore();
        const squadSelf = squadManager.getPublicState()?.self;
        const accountId = String(body?.accountId || squadSelf?.accountId || getActiveTrialAccountKey());
        const label = String(body?.label || squadSelf?.displayLabel || '本机');
        const out = recordMemberTrialFeedback(trialStore, {
          trialId: body?.trialId,
          accountId,
          label,
          early10mOpportunity: body?.early10mOpportunity,
          neededOverperform: body?.neededOverperform,
          notAdoptedReason: body?.notAdoptedReason || null,
          issueTags: body?.issueTags || [],
          note: body?.note || '',
          observedPlanVersion: body?.observedPlanVersion ?? null,
          observedPlanDigest: body?.observedPlanDigest ?? null,
        });
        if (!out.ok) {
          return sendJson(res, 400, out);
        }
        persistActiveTrialStore();
        // 向同房已互信队友加密广播本机赛后复核（绝不发送给未互信成员）
        const syncPayload = {
          trialId: out.entry.trialId,
          triadId: out.entry.triadId,
          early10mOpportunity: out.entry.memberFeedbacks[accountId].early10mOpportunity,
          neededOverperform: out.entry.memberFeedbacks[accountId].neededOverperform,
          notAdoptedReason: out.entry.memberFeedbacks[accountId].notAdoptedReason,
          issueTags: out.entry.memberFeedbacks[accountId].issueTags,
          note: out.entry.memberFeedbacks[accountId].note,
          observedPlanVersion: out.entry.memberFeedbacks[accountId].observedPlanVersion,
          observedPlanDigest: out.entry.memberFeedbacks[accountId].observedPlanDigest,
          submittedAt: out.entry.memberFeedbacks[accountId].submittedAt,
        };
        const syncRes = squadManager.sendTrialFeedback(syncPayload);
        return sendJson(res, 200, {
          ok: true,
          trial: out.entry,
          syncedToPeers: syncRes.sentCount || 0,
          ...getTrialPublicState(),
        });
      }

      if (pathname === '/api/build' && req.method === 'GET') {
        const championId = Number(reqUrl.searchParams.get('championId'));
        const role = Number(reqUrl.searchParams.get('role'));
        const rawSource = String(reqUrl.searchParams.get('source') || 'auto').toLowerCase();
        const source = rawSource === 'qq101' || rawSource === 'opgg' ? rawSource : 'auto';
        const rawOpp = Number(reqUrl.searchParams.get('opponentId'));
        const opponentId = Number.isInteger(rawOpp) && rawOpp > 0 ? rawOpp : null;
        if (
          !Number.isInteger(championId) ||
          championId <= 0 ||
          !Number.isInteger(role) ||
          role < 0 ||
          role > 4
        ) {
          return sendJson(res, 400, { ok: false, error: '无效的 championId 或 role 参数' });
        }

        const patchVer = state.dataset?.patchVersion || '16.24.1';
        const rawItier = String(reqUrl.searchParams.get('itier') || '').trim();
        const qqItier = VALID_CN_TIER_IDS.has(rawItier)
          ? rawItier
          : state.dataSource.mode === 'hybrid'
            ? state.dataSource.cnTier
            : '255';
        let result;
        if (buildFetcher) {
          result = await buildFetcher(championId, role, source, opponentId, qqItier);
        } else if (source === 'qq101') {
          result = await qq101Service.getBuild(championId, role, patchVer, { itier: qqItier });
        } else if (source === 'opgg') {
          result = await opggService.getBuild(championId, role, patchVer, {
            opponentChampionId: opponentId,
          });
        } else {
          // auto: 优先走腾讯 101 国内免代理源，失败则自动回退到 OP.GG
          result = await qq101Service.getBuild(championId, role, patchVer, { itier: qqItier });
          if (!result?.ok) {
            const fallback = await opggService.getBuild(championId, role, patchVer, {
              opponentChampionId: opponentId,
            });
            if (fallback?.ok) {
              result = { ...fallback, fallbackFrom: 'qq101' };
            }
          }
        }
        return sendJson(res, result?.ok ? 200 : 502, result);
      }

      if (pathname === '/api/match-build' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const championId = Number(body?.championId);
        const role = Number(body?.role);
        const rawSource = String(body?.source || 'auto').toLowerCase();
        const source = rawSource === 'qq101' || rawSource === 'opgg' ? rawSource : 'auto';
        if (
          !Number.isInteger(championId) ||
          championId <= 0 ||
          !Number.isInteger(role) ||
          role < 0 ||
          role > 4
        ) {
          return sendJson(res, 400, { ok: false, error: '无效的 championId 或 role 参数' });
        }

        const enemyPicks = (Array.isArray(body?.enemyPicks) ? body.enemyPicks : [])
          .filter((p) => p && Number(p.championId || p.championKey) > 0)
          .map((p) => ({
            championKey: String(p.championKey || p.championId),
            role: typeof p.role === 'number' && p.role >= 0 && p.role <= 4 ? p.role : null,
          }));
        const reqDsMb = normalizeDataSourceConfig({
          mode: body?.dataSource ?? state.dataSource.mode,
          cnTier: body?.cnTier ?? state.dataSource.cnTier,
        });
        const activeCnStatsMb =
          reqDsMb.mode === 'hybrid' ? getCnStatsForTier(reqDsMb.cnTier) : null;
        const enemyPred = state.dataset
          ? predictTeamRoles(state.dataset, enemyPicks, { cnStats: activeCnStatsMb })
          : { bestComp: new Map(), weightedRoleProbabilities: {} };
        const enemyMap = enemyPred.bestComp || new Map();
        const predictedEnemyRoles = {};
        for (const [predRole, champKey] of enemyMap) {
          predictedEnemyRoles[champKey] = predRole;
        }
        const enemyRoleProbabilities = {};
        const probSource = enemyPred.weightedRoleProbabilities || enemyPred.roleProbabilities || {};
        for (const [champKey, roleMap] of Object.entries(probSource)) {
          const roundedMap = {};
          for (const [r, prob] of Object.entries(roleMap)) {
            const rp = Math.round(Number(prob || 0) * 1000) / 1000;
            if (rp > 0) roundedMap[r] = rp;
          }
          enemyRoleProbabilities[champKey] = roundedMap;
        }
        const opponentChampionId = enemyMap.has(role) ? Number(enemyMap.get(role)) : null;

        const patchVer = state.dataset?.patchVersion || '16.24.1';
        const qqItier = reqDsMb.mode === 'hybrid' ? reqDsMb.cnTier : '255';
        let result;
        if (buildFetcher) {
          result = await buildFetcher(championId, role, source, opponentChampionId, qqItier);
        } else if (source === 'opgg') {
          result = await opggService.getBuild(championId, role, patchVer, { opponentChampionId });
        } else if (source === 'qq101') {
          result = await qq101Service.getBuild(championId, role, patchVer, { itier: qqItier });
        } else {
          result = await qq101Service.getBuild(championId, role, patchVer, { itier: qqItier });
          if (!result?.ok) {
            const fallback = await opggService.getBuild(championId, role, patchVer, { opponentChampionId });
            if (fallback?.ok) {
              result = { ...fallback, fallbackFrom: 'qq101' };
            }
          }
        }

        if (!result?.ok || !result?.build) {
          return sendJson(res, 502, result || { ok: false, error: '获取出装数据失败' });
        }

        const tailored = tailorBuildForMatch({
          build: result.build,
          selfChampionKey: String(championId),
          myRole: role,
          dataset: state.dataset,
          enemyMap,
        });
        const champMeta = state.dataset?.champions?.[String(championId)];
        const oppMeta = opponentChampionId ? state.dataset?.champions?.[String(opponentChampionId)] : null;

        return sendJson(res, 200, {
          ok: true,
          championId,
          championKey: String(championId),
          zhName: champMeta?.zhName || String(championId),
          championNameId: champMeta?.id || '',
          role,
          roleLabel: ROLE_LABELS[role],
          source: result.source,
          sourceLabel: result.sourceLabel,
          fallbackFrom: result.fallbackFrom || null,
          matchupApplied: Boolean(result.matchupApplied),
          matchupFallback: Boolean(result.matchupFallback),
          opponent: opponentChampionId
            ? {
                championKey: String(opponentChampionId),
                zhName: oppMeta?.zhName || String(opponentChampionId),
              }
            : null,
          predictedEnemyRoles,
          enemyRoleProbabilities,
          build: result.build,
          ...tailored,
        });
      }

      if (pathname === '/api/recommend' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const effectiveMatches = body.mode === 'sim' && !activeClient ? offlineMatches : matches;
        const reqDs = normalizeDataSourceConfig({
          mode: body?.dataSource ?? state.dataSource.mode,
          cnTier: body?.cnTier ?? state.dataSource.cnTier,
        });
        const cnStatsForReq = reqDs.mode === 'hybrid' ? getCnStatsForTier(reqDs.cnTier) : null;
        const result = recommendDraftTurn({
          dataset: state.dataset,
          matches: effectiveMatches,
          masteryMap,
          teammatePools: body.mode === 'sim' ? [] : buildTeammatePoolsForGlobalBan(),
          partyMembers:
            body.mode === 'sim'
              ? []
              : buildPartyMembersForRecommend({ includeHovered: body.includeHovered !== false, withPools: true }),
          cnStats: cnStatsForReq,
          request: {
            ...body,
            dataSource: reqDs.mode,
            cnTier: reqDs.cnTier,
            unbounded: false,
            limit: Math.max(1, Math.min(100, Number(body?.limit ?? 40))),
          },
        }, state.champSelect);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (pathname === '/api/settings/data-source' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const nextCfg = normalizeDataSourceConfig({
          mode: body?.mode ?? body?.dataSource ?? state.dataSource.mode,
          cnTier: body?.cnTier ?? body?.tier ?? state.dataSource.cnTier,
        });
        state.dataSource.mode = nextCfg.mode;
        state.dataSource.cnTier = nextCfg.cnTier;
        state.dataSource.cnTierLabel = nextCfg.cnTierLabel;
        state.dataSource.cnTierShortLabel = nextCfg.cnTierShortLabel;
        state.dataSource.lastError = null;
        if (nextCfg.mode === 'hybrid') {
          const existing = getCnStatsForTier(nextCfg.cnTier);
          if (!existing || !isCnStatsFresh(existing) || Boolean(body?.forceRefresh)) {
            await syncCnStats(nextCfg.cnTier, { force: Boolean(body?.forceRefresh) });
          }
        }
        return sendJson(res, 200, { ok: true, dataSource: getPublicStatus().dataSource });
      }

      if (pathname === '/api/sync/cn-stats' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const targetTier = normalizeDataSourceConfig({
          mode: 'hybrid',
          cnTier: body?.cnTier ?? body?.tier ?? state.dataSource.cnTier,
        }).cnTier;
        const syncRes = await syncCnStats(targetTier, { force: body?.force !== false });
        return sendJson(res, syncRes.ok ? 200 : 502, {
          ok: syncRes.ok,
          error: syncRes.error || null,
          dataSource: getPublicStatus().dataSource,
        });
      }

      if (pathname === '/api/settings/auto-accept' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cfg = normalizeAutoAcceptConfig(body);
        state.autoAccept.enabled = cfg.enabled;
        state.autoAccept.maxDelaySec = cfg.maxDelaySec;
        if (!cfg.enabled) {
          cancelPendingAutoAccept();
        }
        return sendJson(res, 200, { ok: true, autoAccept: state.autoAccept });
      }

      if (pathname === '/api/settings/ui' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (typeof body?.autoPopupOnChampSelect === 'boolean') {
          state.ui.autoPopupOnChampSelect = body.autoPopupOnChampSelect;
        }
        return sendJson(res, 200, { ok: true, ui: state.ui });
      }

      if (pathname === '/api/apply-runes' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const check = validateRunePagePayload(body);
        if (!check.ok) {
          return sendJson(res, 400, { ok: false, error: check.error });
        }
        if (runeApplier) {
          const applied = await runeApplier(check.page);
          return sendJson(res, applied?.ok ? 200 : 502, applied || { ok: false, error: '符文写入失败' });
        }
        if (!activeClient) {
          return sendJson(res, 409, { ok: false, error: '未连接英雄联盟客户端，无法配置符文' });
        }
        const applied = await applyRunePage(activeClient, body);
        if (applied.ok) {
          logger.info('lcu', `已一键配置符文页: ${applied.pageName}`);
        } else {
          logger.warn('lcu', `一键配置符文失败: ${applied.error}`);
        }
        return sendJson(res, applied.ok ? 200 : 502, applied);
      }

      if (pathname === '/api/settings/update' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (typeof body?.autoUpdate === 'boolean') {
          const saved = saveUpdateConfig(cacheDir, {
            source: state.updater.source,
            mirrorPrefix: state.updater.mirrorPrefix,
            autoUpdate: body.autoUpdate,
          });
          state.updater.autoUpdate = saved.autoUpdate;
          if (saved.autoUpdate) {
            autoUpdateAttemptedVersion = null;
            if (state.updater.hasUpdate) {
              maybeTriggerAutoUpdate();
            }
          } else {
            state.updater.deferredForChampSelect = false;
          }
        }
        return sendJson(res, 200, { ok: true, updater: getPublicStatus().updater });
      }

      if (pathname === '/api/update/status' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, updater: getPublicStatus().updater });
      }

      if (pathname === '/api/update/check' && req.method === 'POST') {
        if (state.updater.checking || state.updater.installing) {
          return sendJson(res, 409, { ok: false, error: '正在检查或安装更新，请稍候' });
        }
        const body = await readJsonBody(req);
        if (body?.source !== undefined || body?.mirrorPrefix !== undefined) {
          const saved = saveUpdateConfig(cacheDir, {
            source: body?.source !== undefined ? body.source : state.updater.source,
            mirrorPrefix: body?.mirrorPrefix !== undefined ? body.mirrorPrefix : state.updater.mirrorPrefix,
            autoUpdate: state.updater.autoUpdate,
          });
          state.updater.source = saved.source;
          state.updater.mirrorPrefix = saved.mirrorPrefix;
        }
        state.updater.checking = true;
        state.updater.lastError = null;
        state.updater.progress = '正在检查新版本...';
        try {
          const runCheck = updateChecker || checkForUpdate;
          const resCheck = await runCheck({
            currentVersion: APP_VERSION,
            source: state.updater.source,
            mirrorPrefix: state.updater.mirrorPrefix,
          });
          state.updater.checkedAt = new Date().toISOString();
          if (resCheck.ok) {
            state.updater.latestVersion = resCheck.latestVersion;
            state.updater.hasUpdate = resCheck.hasUpdate;
            state.updater.fileName = resCheck.fileName || null;
            state.updater.notes = resCheck.notes || '';
            state.updater.downloadUrl = resCheck.downloadUrl || null;
            state.updater.downloadCandidates = resCheck.downloadCandidates || [];
            state.updater.localFilePath = resCheck.localFilePath || null;
            state.updater.sha256 = resCheck.sha256 || null;
            state.updater.appBundle = resCheck.appBundle || null;
            state.updater.lastError = null;
          } else {
            state.updater.lastError = resCheck.error || '检查更新失败';
            state.updater.hasUpdate = false;
          }
          state.updater.progress = '';
          return sendJson(res, resCheck.ok ? 200 : 400, {
            ok: resCheck.ok,
            error: resCheck.error || null,
            updater: getPublicStatus().updater,
          });
        } finally {
          state.updater.checking = false;
          state.updater.progress = '';
        }
      }

      if (pathname === '/api/update/install' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const allowSameVersion = Boolean(body?.force);
        const launched = launchUpdateInstall({ allowSameVersion, isAuto: false });
        if (!launched.ok) {
          return sendJson(res, launched.status, { ok: false, error: launched.error });
        }
        return sendJson(res, 202, { ok: true, started: true, updater: getPublicStatus().updater });
      }

      if (pathname === '/api/sync/matches' && req.method === 'POST') {
        const body = await readJsonBody(req);
        void runMatchesSync(Boolean(body?.full));
        return sendJson(res, 202, { ok: true, started: true });
      }

      if (pathname === '/api/sync/dataset' && req.method === 'POST') {
        const body = await readJsonBody(req);
        void runDatasetSync(true, Boolean(body?.force));
        if (state.dataSource.mode === 'hybrid') {
          void syncCnStats(state.dataSource.cnTier, { force: Boolean(body?.force) });
        }
        return sendJson(res, 202, { ok: true, started: true });
      }

      if (pathname === '/api/shutdown' && req.method === 'POST') {
        const remote = String(req.socket?.remoteAddress || '');
        const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
        if (!isLoopback) {
          return sendJson(res, 403, { ok: false, error: 'Forbidden' });
        }
        sendJson(res, 200, { ok: true, shuttingDown: true });
        if (typeof onShutdown === 'function') {
          onShutdown();
        } else if (autoConnect) {
          setTimeout(() => {
            void stop().finally(() => process.exit(0));
          }, 80);
        }
        return;
      }

      // 静态资源服务（严格防御目录穿越；SEA 模式优先从内嵌资源读取）
      const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const normalizedRel = path.posix.normalize(relPath.replace(/\\/g, '/'));
      if (normalizedRel.startsWith('..') || path.posix.isAbsolute(normalizedRel)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      if (IS_SEA) {
        const assetBuf = readEmbeddedAsset(`public/${normalizedRel}`);
        if (assetBuf) {
          const ext = path.extname(normalizedRel).toLowerCase();
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Cache-Control': 'no-store',
          });
          res.end(assetBuf);
          return;
        }
      }

      const fullPath = path.resolve(PUBLIC_DIR, normalizedRel);
      if (!fullPath.startsWith(PUBLIC_DIR + path.sep) && fullPath !== PUBLIC_DIR) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const ext = path.extname(fullPath).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Cache-Control': 'no-store',
        });
        fs.createReadStream(fullPath).pipe(res);
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    } catch (err) {
      logger.error('http', err);
      sendJson(res, 500, { ok: false, error: err.message });
    }
  });

  async function start() {
    await new Promise((resolve) => server.listen(port, host, resolve));
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;

    if (autoConnect) {
      if (!state.dataset || !isDatasetFresh(state.dataset)) {
        void runDatasetSync(false);
      }
      if (state.dataSource.mode === 'hybrid') {
        const curCn = getCnStatsForTier(state.dataSource.cnTier);
        if (!curCn || !isCnStatsFresh(curCn)) {
          void syncCnStats(state.dataSource.cnTier, { force: false });
        }
      }
      void tickBackground();
      if (state.updater.source) {
        const runSilentUpdateCheck = async () => {
          if (disposed || !state.updater.source || state.updater.checking || state.updater.installing) {
            return;
          }
          state.updater.checking = true;
          try {
            const runCheck = updateChecker || checkForUpdate;
            const resCheck = await runCheck({
              currentVersion: APP_VERSION,
              source: state.updater.source,
              mirrorPrefix: state.updater.mirrorPrefix,
            });
            if (!disposed && resCheck?.ok) {
              state.updater.checkedAt = new Date().toISOString();
              state.updater.latestVersion = resCheck.latestVersion || null;
              state.updater.hasUpdate = Boolean(resCheck.hasUpdate);
              state.updater.lastError = null;
              if (resCheck.hasUpdate) {
                state.updater.fileName = resCheck.fileName || null;
                state.updater.notes = resCheck.notes || '';
                state.updater.downloadUrl = resCheck.downloadUrl || null;
                state.updater.downloadCandidates = resCheck.downloadCandidates || [];
                state.updater.localFilePath = resCheck.localFilePath || null;
                state.updater.sha256 = resCheck.sha256 || null;
                state.updater.appBundle = resCheck.appBundle || null;
              }
            }
          } catch {
            // 后台静默检查失败不打扰用户
          } finally {
            state.updater.checking = false;
          }
          if (!disposed && state.updater.hasUpdate) {
            maybeTriggerAutoUpdate();
          }
        };
        startupUpdateTimer = setTimeout(() => {
          startupUpdateTimer = null;
          void runSilentUpdateCheck();
        }, startupUpdateDelayMs);
        startupUpdateTimer.unref?.();
        if (updateCheckIntervalMs > 0) {
          periodicUpdateTimer = setInterval(() => {
            void runSilentUpdateCheck();
          }, updateCheckIntervalMs);
          periodicUpdateTimer.unref?.();
        }
      }
    }

    return { port: actualPort, host, url: `http://${host}:${actualPort}` };
  }

  async function stop() {
    disposed = true;
    squadManager.dispose();
    for (const panel of panelConnections) panel.end();
    cancelPendingAutoAccept();
    if (loopTimer) clearTimeout(loopTimer);
    if (postGameSyncTimer) clearTimeout(postGameSyncTimer);
    if (datasetNoticeTimer) clearTimeout(datasetNoticeTimer);
    if (startupUpdateTimer) clearTimeout(startupUpdateTimer);
    if (periodicUpdateTimer) clearInterval(periodicUpdateTimer);
    await new Promise((resolve) => server.close(resolve));
  }

  return {
    server,
    start,
    stop,
    state,
    logger,
    squadManager,
    tickOnce: () => tickBackground({ scheduleNext: false }),
    getAccountSnapshot: () => ({
      accountEpoch,
      activeAccountKey,
      matchesOwnerKey,
      matchCount: matches.length,
      matchIds: matches.map((m) => m.gameId),
      masteryCount: masteryMap.size,
      offlineMatchCount: offlineMatches.length,
      offlineSyncedAt,
      rolePreferences: activeAccountKey ? liveRolePrefs : offlineRolePrefs,
    }),
  };
}

function openAppWindow(url) {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ];
  for (const exe of candidates) {
    if (fs.existsSync(exe)) {
      const child = spawn(exe, [`--app=${url}`, '--window-size=560,860'], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return;
    }
  }
  const fallback = spawn('cmd', ['/c', 'start', '', url], {
    detached: true,
    stdio: 'ignore',
  });
  fallback.unref();
}


function checkExistingInstance(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port,
        path: '/api/status',
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

function isProcessElevatedWindows() {
  if (process.platform !== 'win32') return true;
  try {
    const r = spawnSync('fltmc', [], { stdio: 'ignore', windowsHide: true });
    return r.status === 0;
  } catch {
    return false;
  }
}

function tryRelaunchElevatedWindows(forwardArgs) {
  const quotePs = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const exePath = quotePs(process.execPath);
  const workDir = quotePs(process.cwd());
  const argListExpr =
    forwardArgs.length > 0 ? forwardArgs.map(quotePs).join(', ') : '';
  const psCmd = argListExpr
    ? `Start-Process -FilePath ${exePath} -ArgumentList @(${argListExpr}) -WorkingDirectory ${workDir} -Verb RunAs -WindowStyle Minimized`
    : `Start-Process -FilePath ${exePath} -WorkingDirectory ${workDir} -Verb RunAs -WindowStyle Minimized`;

  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psCmd],
    { stdio: 'ignore', windowsHide: true }
  );
  return result.status === 0;
}

const isMain =
  IS_SEA ||
  Boolean(process.argv[1] && RUNTIME_FILENAME && path.resolve(process.argv[1]) === RUNTIME_FILENAME);

if (isMain) {
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: '3842' },
      open: { type: 'boolean', default: IS_SEA },
      'no-open': { type: 'boolean', default: false },
      'no-elevate': { type: 'boolean', default: false },
      'elevated-attempt': { type: 'boolean', default: false },
      lockfile: { type: 'string' },
      'sgp-server': { type: 'string' },
    },
    strict: true,
  });

  const targetPort = Number(values.port);
  const shouldOpen = Boolean(values.open) && !values['no-open'];
  const targetUrl = `http://127.0.0.1:${targetPort}`;

  const boot = async () => {
    // 单实例检测：已启动则直接拉起小窗并退出
    const alreadyRunning = await checkExistingInstance(targetPort);
    if (alreadyRunning) {
      if (shouldOpen) {
        openAppWindow(targetUrl);
      }
      return;
    }

    // Windows 单文件 exe 双击时自动请求管理员权限以读取 WeGame 提权客户端
    if (
      IS_SEA &&
      process.platform === 'win32' &&
      !values['no-elevate'] &&
      !values['elevated-attempt'] &&
      !isProcessElevatedWindows()
    ) {
      const forwardArgs = [...process.argv.slice(2), '--elevated-attempt'];
      if (tryRelaunchElevatedWindows(forwardArgs)) {
        process.exit(0);
      }
      console.warn('未获得管理员权限，将继续以普通模式启动（如需读取提权客户端，请右键“以管理员身份运行”）。');
    }

    const app = createServer({
      port: targetPort,
      lockfile: values.lockfile || null,
      sgpServer: values['sgp-server'] || null,
      autoConnect: true,
    });

    process.on('uncaughtException', (err) => {
      app.logger.error('crash', err);
      console.error('未捕获异常（已写入 logs/rift-draft.log）:', err?.message || err);
    });
    process.on('unhandledRejection', (reason) => {
      app.logger.error('unhandledRejection', reason instanceof Error ? reason : String(reason));
    });

    const { url } = await app.start();
    app.logger.info('app', `RiftDraft v${APP_VERSION} started at ${url} (sea=${IS_SEA})`);
    console.log(`RiftDraft v${APP_VERSION} 已启动: ${url}`);
    console.log('连接 LOL 客户端运行中，可随时 Ctrl+C 退出。');
    if (shouldOpen) {
      openAppWindow(url);
    }
  };

  boot().catch((err) => {
    console.error('启动失败:', err.message);
    process.exitCode = 1;
  });
}
