/**
 * 腾讯 101 国服分路统计与段位/峡谷之巅口径（严格只读、免代理、零登录态）
 * - 使用 mlol.qt.qq.com/go/battle_info/odp_proxy/lol_101strategy（5 次 GET 覆盖 5 路）
 * - 辅以 lol.qq.com/act/lbp/common/guides/guideschampion_position.js 补全冷门英雄摇摆位分布
 * - 按分路执行 appearRate 加权 Elo 均值归零（去 rankBias）
 */

import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';

export const CN_STATS_SCHEMA_VERSION = 1;
export const CN_STATS_TTL_MS = 6 * 60 * 60 * 1000;
export const CN_STATS_PARTIAL_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_CN_TIER = '26';

export const QQ101_API_BASE = 'https://mlol.qt.qq.com';
export const GUIDES_POSITION_URL = 'https://lol.qq.com/act/lbp/common/guides/guideschampion_position.js';

export const CN_LANES = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'SUPPORT'];

export const CN_TIER_OPTIONS = Object.freeze([
  Object.freeze({ id: '26', label: '翡翠+', shortLabel: '国服翡翠+' }),
  Object.freeze({ id: '27', label: '钻石+', shortLabel: '国服钻石+' }),
  Object.freeze({ id: '28', label: '大师+', shortLabel: '国服大师+' }),
  Object.freeze({ id: '88', label: '峡谷之巅', shortLabel: '峡谷之巅' }),
  Object.freeze({ id: '25', label: '铂金+', shortLabel: '国服铂金+' }),
  Object.freeze({ id: '255', label: '所有段位', shortLabel: '国服全段位' }),
]);

const CN_TIER_MAP = new Map(CN_TIER_OPTIONS.map((t) => [t.id, t]));
const ROLE_NAME_TO_INDEX = {
  top: 0,
  jungle: 1,
  mid: 2,
  middle: 2,
  bottom: 3,
  bot: 3,
  carry: 3,
  support: 4,
  sup: 4,
  utility: 4,
};

const EPS = 1e-6;
const REQUEST_TIMEOUT_MS = 10000;

function winrateToRating(w) {
  const clamped = Math.min(1 - EPS, Math.max(EPS, Number(w || 0.5)));
  return -400 * Math.log10(1 / clamped - 1);
}

function ratingToWinrate(d) {
  return 1 / (1 + Math.pow(10, -Number(d || 0) / 400));
}

function round4(n) {
  return Math.round(Number(n || 0) * 10000) / 10000;
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

export function extractMajorMinorPatch(ver) {
  if (typeof ver !== 'string' || !ver.trim()) return null;
  const parts = ver.trim().split('.');
  if (parts.length < 2) return null;
  if (!/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) return null;
  return `${parts[0]}.${parts[1]}`;
}

export function normalizeDataSourceConfig(input = {}) {
  const rawMode = String(input?.mode ?? input?.dataSource ?? 'hybrid').toLowerCase();
  const mode = rawMode === 'global' ? 'global' : 'hybrid';
  const rawTier = String(input?.cnTier ?? input?.tier ?? DEFAULT_CN_TIER).trim();
  const tierMeta = CN_TIER_MAP.get(rawTier) || CN_TIER_MAP.get(DEFAULT_CN_TIER);
  return {
    mode,
    cnTier: tierMeta.id,
    cnTierLabel: tierMeta.label,
    cnTierShortLabel: tierMeta.shortLabel,
  };
}

/**
 * 解析 lol_101strategy 的 datadetails 字符串
 * 格式示例：1_41_T1_TOP_53.22_3.39_4.06_10,240,48_1_0_0#2_164_T1_TOP_52.22_5.38_2.54_...
 */
export function parseCnRankRows(datadetailsStr, role) {
  if (typeof datadetailsStr !== 'string' || !datadetailsStr.trim()) return [];
  const roleIdx = Number(role);
  if (!Number.isInteger(roleIdx) || roleIdx < 0 || roleIdx > 4) return [];

  const rows = [];
  const seen = new Set();
  for (const rawRow of datadetailsStr.split('#')) {
    if (!rawRow) continue;
    const f = rawRow.split('_');
    if (f.length < 7) continue;
    const rank = Number(f[0]);
    const champId = Number(f[1]);
    const tierTag = String(f[2] || '').trim();
    const winRatePct = Number(f[4]);
    const appearRatePct = Number(f[5]);
    const banRatePct = Number(f[6]);
    if (!Number.isInteger(champId) || champId <= 0) continue;
    if (!Number.isFinite(winRatePct) || winRatePct <= 0 || winRatePct >= 100) continue;
    if (!Number.isFinite(appearRatePct) || appearRatePct <= 0) continue;

    const championKey = String(champId);
    if (seen.has(championKey)) continue;
    seen.add(championKey);

    rows.push({
      championKey,
      role: roleIdx,
      rank: Number.isInteger(rank) && rank > 0 ? rank : rows.length + 1,
      tierTag,
      winRate: round4(winRatePct / 100),
      appearRate: round4(appearRatePct / 100),
      banRate: Number.isFinite(banRatePct) && banRatePct >= 0 ? round4(banRatePct / 100) : 0,
    });
  }
  return rows;
}

/**
 * 解析 guideschampion_position.js
 * 格式示例：var CHAMPION_POSITION={"status":"0","list":{"112":{"mid":"1062","bottom":"185","top":"146"},...}}
 */
export function parseGuidesPositionJs(text) {
  if (typeof text !== 'string' || !text.trim()) return {};
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return {};
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return {};
  }
  const list = parsed?.list;
  if (!list || typeof list !== 'object') return {};

  const out = {};
  for (const [champKey, roleObj] of Object.entries(list)) {
    if (!/^\d+$/.test(champKey) || !roleObj || typeof roleObj !== 'object') continue;
    const weights = {};
    let hasPositive = false;
    for (const [roleName, rawVal] of Object.entries(roleObj)) {
      const roleIdx = ROLE_NAME_TO_INDEX[String(roleName).toLowerCase()];
      if (roleIdx === undefined) continue;
      const w = Number(rawVal);
      if (Number.isFinite(w) && w > 0) {
        weights[roleIdx] = (weights[roleIdx] || 0) + w;
        hasPositive = true;
      }
    }
    if (hasPositive) {
      out[champKey] = weights;
    }
  }
  return out;
}

/**
 * 构建去段位偏差（rankBias）后的国服分路统计快照
 */
export function buildCnTierStats({
  tier = DEFAULT_CN_TIER,
  patchVersion = null,
  statDate = null,
  rowsByRole = {},
  positionWeights = {},
  failedLanes = [],
  carriedOverLanes = [],
  savedAt = new Date().toISOString(),
} = {}) {
  const tierMeta = CN_TIER_MAP.get(String(tier)) || CN_TIER_MAP.get(DEFAULT_CN_TIER);
  const byRole = { 0: {}, 1: {}, 2: {}, 3: {}, 4: {} };
  const lanesByChamp = {};
  const laneSummary = {};

  for (let r = 0; r <= 4; r += 1) {
    const rows = Array.isArray(rowsByRole[r]) ? rowsByRole[r] : [];
    let appearSum = 0;
    let weightedWrSum = 0;
    let weightedEloSum = 0;

    for (const row of rows) {
      if (!row || !row.championKey) continue;
      const wr = Number(row.winRate);
      const pr = Number(row.appearRate);
      if (!Number.isFinite(wr) || wr <= 0 || wr >= 1 || !Number.isFinite(pr) || pr <= 0) continue;
      appearSum += pr;
      weightedWrSum += wr * pr;
      weightedEloSum += winrateToRating(wr) * pr;
    }

    const meanWinRate = appearSum > 0 ? weightedWrSum / appearSum : 0.5;
    const meanElo = appearSum > 0 ? weightedEloSum / appearSum : 0;

    let count = 0;
    for (const row of rows) {
      if (!row || !row.championKey) continue;
      const wr = Number(row.winRate);
      const pr = Number(row.appearRate);
      if (!Number.isFinite(wr) || wr <= 0 || wr >= 1 || !Number.isFinite(pr) || pr <= 0) continue;
      const rawRating = winrateToRating(wr);
      const centeredRating = rawRating - meanElo;
      const centeredWinRate = ratingToWinrate(centeredRating);
      byRole[r][row.championKey] = {
        championKey: row.championKey,
        role: r,
        rank: row.rank || count + 1,
        tierTag: row.tierTag || '',
        winRate: round4(wr),
        centeredWinRate: round4(centeredWinRate),
        rawRating: round2(rawRating),
        centeredRating: round2(centeredRating),
        appearRate: round4(pr),
        banRate: round4(Number(row.banRate || 0)),
      };
      if (!lanesByChamp[row.championKey]) lanesByChamp[row.championKey] = {};
      lanesByChamp[row.championKey][r] = round4(pr);
      count += 1;
    }

    laneSummary[r] = {
      count,
      meanWinRate: round4(meanWinRate),
      meanElo: round2(meanElo),
      appearRateSum: round4(appearSum),
    };
  }

  const carried = [
    ...new Set(
      (Array.isArray(carriedOverLanes) ? carriedOverLanes : [])
        .map(Number)
        .filter((r) => Number.isInteger(r) && r >= 0 && r <= 4 && laneSummary[r].count > 0),
    ),
  ].sort((a, b) => a - b);
  const validLaneCount = [0, 1, 2, 3, 4].filter((r) => laneSummary[r].count > 0).length;
  const missingLanes = [0, 1, 2, 3, 4].filter((r) => laneSummary[r].count === 0);
  const freshLaneCount = Math.max(0, validLaneCount - carried.length);
  const normalizedFailed = [
    ...new Set(
      (Array.isArray(failedLanes) ? failedLanes : [])
        .map(Number)
        .filter((r) => Number.isInteger(r) && r >= 0 && r <= 4),
    ),
  ].sort((a, b) => a - b);
  const isPartial = validLaneCount < 5 || carried.length > 0;

  return {
    schemaVersion: CN_STATS_SCHEMA_VERSION,
    tier: tierMeta.id,
    tierLabel: tierMeta.label,
    tierShortLabel: tierMeta.shortLabel,
    patchVersion: extractMajorMinorPatch(patchVersion) || patchVersion || null,
    statDate: statDate || null,
    savedAt,
    validLaneCount,
    freshLaneCount,
    missingLanes,
    failedLanes: normalizedFailed,
    carriedOverLanes: carried,
    isPartial,
    byRole,
    lanesByChamp,
    laneSummary,
    positionWeights: positionWeights && typeof positionWeights === 'object' ? positionWeights : {},
  };
}

export function buildCnStatsCachePath(cacheDir, tier = DEFAULT_CN_TIER) {
  const safeTier = String(tier || DEFAULT_CN_TIER).replace(/[^0-9]/g, '') || DEFAULT_CN_TIER;
  return path.join(cacheDir, `cn-stats-101-${safeTier}.json`);
}

export function isCnStatsFresh(stats, ttlMs = CN_STATS_TTL_MS, nowMs = Date.now()) {
  if (!stats || stats.schemaVersion !== CN_STATS_SCHEMA_VERSION || !stats.byRole) return false;
  if (!stats.savedAt) return false;
  const ts = Date.parse(stats.savedAt);
  if (!Number.isFinite(ts)) return false;
  const validLanes = Number.isInteger(stats.validLaneCount)
    ? stats.validLaneCount
    : [0, 1, 2, 3, 4].filter((r) => Number(stats.laneSummary?.[r]?.count || 0) > 0).length;
  const isPartial =
    Boolean(stats.isPartial) ||
    validLanes < 5 ||
    (Array.isArray(stats.carriedOverLanes) && stats.carriedOverLanes.length > 0);
  const effectiveTtl = isPartial ? Math.min(ttlMs, CN_STATS_PARTIAL_TTL_MS) : ttlMs;
  return nowMs - ts < effectiveTtl;
}

export function loadCnTierStatsCache(cacheDir, tier = DEFAULT_CN_TIER) {
  if (!cacheDir) return null;
  const filePath = buildCnStatsCachePath(cacheDir, tier);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed?.schemaVersion !== CN_STATS_SCHEMA_VERSION || !parsed?.byRole) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveCnTierStatsCache(cacheDir, stats) {
  if (!cacheDir || !stats?.tier) return null;
  fs.mkdirSync(cacheDir, { recursive: true });
  const filePath = buildCnStatsCachePath(cacheDir, stats.tier);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(stats), 'utf8');
  fs.renameSync(tmpPath, filePath);
  return filePath;
}

function httpsGetText(urlString, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let url;
    try {
      url = new URL(urlString);
    } catch (err) {
      return done({ ok: false, status: 0, text: '', error: err.message });
    }
    const req = https.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: {
          Accept: 'application/json,text/javascript,*/*',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        },
        rejectUnauthorized: true,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', (err) => done({ ok: false, status: res.statusCode || 0, text: '', error: err.message }));
        res.on('aborted', () => done({ ok: false, status: res.statusCode || 0, text: '', error: 'Response aborted' }));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const ok = (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300;
          done({
            ok,
            status: res.statusCode || 0,
            text,
            error: ok ? null : `HTTP ${res.statusCode}`,
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`CN stats timeout after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      done({ ok: false, status: 0, text: '', error: `${err.code ? `${err.code}: ` : ''}${err.message}` });
    });
    req.end();
  });
}

async function fetchCnPatchVersion(fallbackPatch, timeoutMs) {
  const res = await httpsGetText(`${QQ101_API_BASE}/go/database/versionlist?zone=lol&from=h5`, timeoutMs);
  if (res.ok && res.text) {
    try {
      const json = JSON.parse(res.text);
      const latest = json?.code === 0 ? json?.data?.[0]?.name : null;
      const mm = extractMajorMinorPatch(String(latest || ''));
      if (mm) return mm;
    } catch {
      // ignore parse error and fall back
    }
  }
  return extractMajorMinorPatch(fallbackPatch) || '16.24';
}

function parseLaneResponse(res, roleIdx) {
  if (!res?.ok || !res.text) {
    return { rows: [], statDate: null, error: res?.error || 'empty response' };
  }
  try {
    const outer = JSON.parse(res.text);
    if (outer?.code !== 0 || typeof outer?.data?.result !== 'string' || !outer.data.result) {
      return { rows: [], statDate: null, error: outer?.message || outer?.errMsg || 'empty result' };
    }
    const payload = JSON.parse(outer.data.result);
    const statDate = payload?.dtstatdate ? String(payload.dtstatdate) : null;
    const rows = parseCnRankRows(payload?.datadetails || '', roleIdx);
    if (rows.length === 0) {
      return { rows: [], statDate, error: 'empty lane rows' };
    }
    return { rows, statDate, error: null };
  } catch (err) {
    return { rows: [], statDate: null, error: err.message };
  }
}

export async function fetchCnTierStats({
  tier = DEFAULT_CN_TIER,
  fallbackPatch = '16.24',
  timeoutMs = REQUEST_TIMEOUT_MS,
  prevStats = null,
  retryFailedLanes = true,
  retryDelayMs = 300,
  laneFetcher = null,
  posFetcher = null,
} = {}) {
  const tierMeta = CN_TIER_MAP.get(String(tier)) || CN_TIER_MAP.get(DEFAULT_CN_TIER);
  const cnPatch = laneFetcher
    ? extractMajorMinorPatch(fallbackPatch) || '16.24'
    : await fetchCnPatchVersion(fallbackPatch, timeoutMs);

  const fetchOneLane = (roleIdx) => {
    const lane = CN_LANES[roleIdx];
    if (laneFetcher) {
      return Promise.resolve()
        .then(() => laneFetcher({ roleIdx, lane, tier: tierMeta.id, patch: cnPatch }))
        .then((res) => ({ roleIdx, res }))
        .catch((err) => ({ roleIdx, res: { ok: false, text: '', error: err?.message || String(err) } }));
    }
    const qs = new URLSearchParams({
      itier: tierMeta.id,
      version_id: cnPatch,
      lane,
      sort_metric: '1',
      sort_order: '2',
    }).toString();
    return httpsGetText(`${QQ101_API_BASE}/go/battle_info/odp_proxy/lol_101strategy?${qs}`, timeoutMs).then((res) => ({
      roleIdx,
      res,
    }));
  };

  const posRequest = posFetcher
    ? Promise.resolve()
        .then(() => posFetcher())
        .catch((err) => ({ ok: false, text: '', error: err?.message || String(err) }))
    : httpsGetText(GUIDES_POSITION_URL, timeoutMs);

  const [initialLaneResults, posRes] = await Promise.all([
    Promise.all([0, 1, 2, 3, 4].map((roleIdx) => fetchOneLane(roleIdx))),
    posRequest,
  ]);

  const rowsByRole = { 0: [], 1: [], 2: [], 3: [], 4: [] };
  const freshRoles = new Set();
  let statDate = null;
  let lastError = null;
  const failedRoles = [];

  for (const { roleIdx, res } of initialLaneResults) {
    const parsed = parseLaneResponse(res, roleIdx);
    if (parsed.rows.length > 0) {
      rowsByRole[roleIdx] = parsed.rows;
      freshRoles.add(roleIdx);
      if (parsed.statDate && !statDate) statDate = parsed.statDate;
    } else {
      lastError = parsed.error || lastError;
      failedRoles.push(roleIdx);
    }
  }

  // 对失败的分路单独重试一次
  let stillFailedRoles = failedRoles;
  if (retryFailedLanes && failedRoles.length > 0 && failedRoles.length < 5) {
    if (retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
    const retryResults = await Promise.all(failedRoles.map((roleIdx) => fetchOneLane(roleIdx)));
    stillFailedRoles = [];
    for (const { roleIdx, res } of retryResults) {
      const parsed = parseLaneResponse(res, roleIdx);
      if (parsed.rows.length > 0) {
        rowsByRole[roleIdx] = parsed.rows;
        freshRoles.add(roleIdx);
        if (parsed.statDate && !statDate) statDate = parsed.statDate;
      } else {
        lastError = parsed.error || lastError;
        stillFailedRoles.push(roleIdx);
      }
    }
  }

  const freshLaneCount = freshRoles.size;
  const carriedOverLanes = [];
  for (const roleIdx of stillFailedRoles) {
    const prevRoleMap = prevStats?.byRole?.[roleIdx];
    if (!prevRoleMap || typeof prevRoleMap !== 'object') continue;
    const prevRows = Object.values(prevRoleMap)
      .filter(
        (entry) =>
          entry &&
          entry.championKey &&
          Number.isFinite(Number(entry.winRate)) &&
          Number(entry.winRate) > 0 &&
          Number(entry.winRate) < 1 &&
          Number.isFinite(Number(entry.appearRate)) &&
          Number(entry.appearRate) > 0,
      )
      .map((entry) => ({
        championKey: String(entry.championKey),
        role: roleIdx,
        rank: Number(entry.rank || 0),
        tierTag: String(entry.tierTag || ''),
        winRate: Number(entry.winRate),
        appearRate: Number(entry.appearRate),
        banRate: Number(entry.banRate || 0),
      }));
    if (prevRows.length > 0) {
      rowsByRole[roleIdx] = prevRows;
      carriedOverLanes.push(roleIdx);
    }
  }

  const validLaneCount = [0, 1, 2, 3, 4].filter((r) => rowsByRole[r].length > 0).length;
  if (freshLaneCount < 1 || validLaneCount < 3) {
    return {
      ok: false,
      error: `腾讯 101 国服数据不足（仅 ${validLaneCount}/5 路有效，本次新拉取 ${freshLaneCount}/5 路${lastError ? `：${lastError}` : ''}）`,
    };
  }

  let positionWeights = posRes?.ok && posRes.text ? parseGuidesPositionJs(posRes.text) : {};
  if (
    Object.keys(positionWeights).length === 0 &&
    prevStats?.positionWeights &&
    typeof prevStats.positionWeights === 'object' &&
    Object.keys(prevStats.positionWeights).length > 0
  ) {
    positionWeights = prevStats.positionWeights;
  }

  const stats = buildCnTierStats({
    tier: tierMeta.id,
    patchVersion: cnPatch,
    statDate: statDate || prevStats?.statDate || null,
    rowsByRole,
    positionWeights,
    failedLanes: stillFailedRoles,
    carriedOverLanes,
  });

  return { ok: true, stats };
}

export async function loadOrFetchCnTierStats({
  cacheDir,
  tier = DEFAULT_CN_TIER,
  fallbackPatch = '16.24',
  force = false,
  ttlMs = CN_STATS_TTL_MS,
  fetcher = null,
} = {}) {
  const tierMeta = CN_TIER_MAP.get(String(tier)) || CN_TIER_MAP.get(DEFAULT_CN_TIER);
  const cached = loadCnTierStatsCache(cacheDir, tierMeta.id);
  if (!force && cached && isCnStatsFresh(cached, ttlMs)) {
    return { ok: true, stats: cached, fromCache: true, stale: false, error: null };
  }

  const runFetch = fetcher || fetchCnTierStats;
  const fetched = await runFetch({ tier: tierMeta.id, fallbackPatch, prevStats: cached });
  if (fetched?.ok && fetched.stats) {
    try {
      saveCnTierStatsCache(cacheDir, fetched.stats);
    } catch {
      // ignore read-only cache dir errors
    }
    return { ok: true, stats: fetched.stats, fromCache: false, stale: false, error: null };
  }

  if (cached) {
    return {
      ok: true,
      stats: cached,
      fromCache: true,
      stale: true,
      error: fetched?.error || '国服数据更新失败，继续沿用本地缓存',
    };
  }

  return {
    ok: false,
    stats: null,
    fromCache: false,
    stale: false,
    error: fetched?.error || '获取腾讯 101 国服数据失败',
  };
}
