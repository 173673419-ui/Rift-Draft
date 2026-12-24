/**
 * 严格只读的腾讯 SGP 战绩拉取与精简本地缓存
 * - 所有请求强制硬编码为 GET，标准 TLS 校验（不禁用证书校验）
 * - 缓存仅保存计算所需的脱敏精简字段（无 puuid / 昵称 / token）
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';

export const BUILTIN_TENCENT_SGP_SERVERS = {
  TENCENT_HN1: 'https://hn1-k8s-sgp.lol.qq.com:21019',
  TENCENT_HN10: 'https://hn10-k8s-sgp.lol.qq.com:21019',
  TENCENT_TJ100: 'https://tj100-sgp.lol.qq.com:21019',
  TENCENT_TJ101: 'https://tj101-sgp.lol.qq.com:21019',
  TENCENT_NJ100: 'https://nj100-sgp.lol.qq.com:21019',
  TENCENT_GZ100: 'https://gz100-sgp.lol.qq.com:21019',
  TENCENT_CQ100: 'https://cq100-sgp.lol.qq.com:21019',
  TENCENT_BGP2: 'https://bgp2-k8s-sgp.lol.qq.com:21019',
  TENCENT_PBE: 'https://pbe-sgp.lol.qq.com:21019',
  TENCENT_PREPBE: 'https://prepbe-sgp.lol.qq.com:21019',
};

export const MATCHES_CACHE_SCHEMA_VERSION = 3;

const ZERO_PUUID = '00000000-0000-0000-0000-000000000000';

export function hashPuuid(puuid) {
  if (!puuid || typeof puuid !== 'string') return '';
  return crypto.createHash('sha256').update(puuid).digest('hex').slice(0, 12);
}

const POS_TO_ROLE = {
  TOP: 0,
  JUNGLE: 1,
  MIDDLE: 2,
  BOTTOM: 3,
  UTILITY: 4,
};

const QUEUE_TAGS = [
  { tag: 'q_420', queueId: 420 },
  { tag: 'q_440', queueId: 440 },
];

const REQUEST_TIMEOUT_MS = 15000;

export function getSgpServerId(region, rsoPlatformId) {
  const r = (region || '').toUpperCase();
  const p = (rsoPlatformId || '').toUpperCase();
  if (!r) return '';
  if (r === 'TENCENT') {
    return `TENCENT_${p}`.toUpperCase();
  }
  const aliases = {
    NA: 'NA1',
    BR: 'BR1',
    TR: 'TR1',
    LAN: 'LA1',
    LAS: 'LA2',
    OCE: 'OC1',
    EUW1: 'EUW',
    JP1: 'JP',
  };
  return (aliases[r] || r).toUpperCase();
}

export function getSgpBaseUrl(sgpServerId) {
  return BUILTIN_TENCENT_SGP_SERVERS[(sgpServerId || '').toUpperCase()] || null;
}

export function buildMatchesCachePath(cacheDir, sgpServerId, puuid) {
  const hash = crypto.createHash('sha256').update(String(puuid || '')).digest('hex').slice(0, 12);
  const safeServer = String(sgpServerId || 'UNKNOWN').replace(/[^A-Za-z0-9_-]/g, '_');
  return path.join(cacheDir, `matches-${safeServer}-${hash}.json`);
}

function round(val, digits = 3) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

function normalizeGameVersion(version) {
  return typeof version === 'string' && version.trim() ? version : null;
}

function finiteOrNull(val) {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sgpHttpsGetJson(urlString, accessToken, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const url = new URL(urlString);
    const req = https.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
        rejectUnauthorized: true,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const httpOk = res.statusCode >= 200 && res.statusCode < 300;
          let data = null;
          let parseFailed = false;
          if (text.trim()) {
            try {
              data = JSON.parse(text);
            } catch {
              data = null;
              parseFailed = true;
            }
          } else if (httpOk) {
            parseFailed = true;
          }
          const ok = httpOk && !parseFailed;
          resolve({
            ok,
            status: res.statusCode ?? 0,
            data,
            error: !httpOk ? `HTTP ${res.statusCode}` : parseFailed ? 'Invalid JSON response' : null,
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`SGP request timeout after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      resolve({
        ok: false,
        status: 0,
        data: null,
        error: `${err.code ? `${err.code}: ` : ''}${err.message}`,
      });
    });
    req.end();
  });
}

/**
 * 将单局 SGP SUMMARY 压缩为精简记录（约 250 字节，零 PII），
 * 并直接由同局 10 名玩家数据计算连续对位差值。
 */
export function extractCompactMatch(sgpGame, selfPuuid) {
  const json = sgpGame?.json;
  if (!json || typeof json !== 'object') return null;

  const gameId = finiteOrNull(Number(json.gameId));
  if (!gameId || gameId <= 0) return null;

  const queueId = Number(json.queueId);
  if (queueId !== 420 && queueId !== 440) return null;

  const participants = Array.isArray(json.participants) ? json.participants : [];
  const self = participants.find((p) => p && p.puuid === selfPuuid);
  if (!self) return null;

  const posStr = self.teamPosition || self.individualPosition || '';
  const role = Object.hasOwn(POS_TO_ROLE, posStr) ? POS_TO_ROLE[posStr] : -1;
  const rawGameCreation = finiteOrNull(json.gameCreation);
  const gameCreation = rawGameCreation !== null && rawGameCreation > 0 ? rawGameCreation : null;
  const rawGameDuration = finiteOrNull(json.gameDuration);
  const hasValidDuration = rawGameDuration !== null && rawGameDuration > 0;
  const gameDuration = hasValidDuration ? rawGameDuration : null;
  const durMin = hasValidDuration ? Math.max(1, gameDuration / 60) : null;
  const remake =
    typeof self.gameEndedInEarlySurrender === 'boolean' || hasValidDuration
      ? Boolean(self.gameEndedInEarlySurrender || (hasValidDuration && gameDuration < 300))
      : null;
  const win = typeof self.win === 'boolean' ? self.win : null;
  const rawChampId = finiteOrNull(self.championId);
  const championId = rawChampId !== null && rawChampId > 0 ? rawChampId : null;
  const gameVersion = normalizeGameVersion(json.gameVersion);

  // 同位置敌方对线对手
  const opp =
    role >= 0
      ? participants.find(
          (p) =>
            p &&
            p.teamId !== self.teamId &&
            (p.teamPosition || p.individualPosition || '') === posStr,
        ) || null
      : null;
  const rawOppChampId = opp ? finiteOrNull(opp.championId) : null;
  const opponentChampionId = rawOppChampId !== null && rawOppChampId > 0 ? rawOppChampId : null;

  const selfMinions = finiteOrNull(self.totalMinionsKilled);
  const selfNeutral = finiteOrNull(self.neutralMinionsKilled);
  const selfCs = selfMinions !== null || selfNeutral !== null ? (selfMinions ?? 0) + (selfNeutral ?? 0) : null;
  const oppMinions = opp ? finiteOrNull(opp.totalMinionsKilled) : null;
  const oppNeutral = opp ? finiteOrNull(opp.neutralMinionsKilled) : null;
  const oppCs = opp && (oppMinions !== null || oppNeutral !== null) ? (oppMinions ?? 0) + (oppNeutral ?? 0) : null;

  const selfGold = finiteOrNull(self.goldEarned);
  const oppGold = opp ? finiteOrNull(opp.goldEarned) : null;
  const selfXp = finiteOrNull(self.champExperience);
  const oppXp = opp ? finiteOrNull(opp.champExperience) : null;
  const selfDmg = finiteOrNull(self.totalDamageDealtToChampions);
  const oppDmg = opp ? finiteOrNull(opp.totalDamageDealtToChampions) : null;
  const rawDmgTaken = finiteOrNull(self.totalDamageTaken);
  const rawDmgMitigated = finiteOrNull(self.damageSelfMitigated);
  const rawCcTime = finiteOrNull(self.timeCCingOthers);
  const rawAllyHeals = finiteOrNull(self.totalHealsOnTeammates);
  const rawAllyShields = finiteOrNull(self.totalDamageShieldedOnTeammates);
  const rawTurretDmg = finiteOrNull(self.damageDealtToTurrets);
  const rawObjDmg = finiteOrNull(self.damageDealtToObjectives);
  const teamParticipants = participants.filter((p) => p && p.teamId === self.teamId);
  const hasFullTeamDmgTaken =
    teamParticipants.length === 5 && teamParticipants.every((p) => finiteOrNull(p.totalDamageTaken) !== null);
  const teamDmgTaken = hasFullTeamDmgTaken
    ? teamParticipants.reduce((sum, p) => sum + Number(p.totalDamageTaken), 0)
    : null;

  const goldDiffPerMin =
    durMin !== null && selfGold !== null && oppGold !== null ? round((selfGold - oppGold) / durMin, 2) : null;
  const xpDiffPerMin =
    durMin !== null && selfXp !== null && oppXp !== null ? round((selfXp - oppXp) / durMin, 2) : null;
  const csDiffPerMin =
    durMin !== null && selfCs !== null && oppCs !== null ? round((selfCs - oppCs) / durMin, 3) : null;
  const dpmDiff =
    durMin !== null && selfDmg !== null && oppDmg !== null ? round((selfDmg - oppDmg) / durMin, 2) : null;

  const ch = self.challenges && typeof self.challenges === 'object' ? self.challenges : {};
  const visionAdv =
    finiteOrNull(ch.visionScoreAdvantageLaneOpponent) !== null
      ? round(ch.visionScoreAdvantageLaneOpponent, 3)
      : opp && finiteOrNull(self.visionScore) !== null && finiteOrNull(opp.visionScore) !== null
        ? round((Number(self.visionScore) - Number(opp.visionScore)) / Math.max(1, Number(opp.visionScore || 1)), 3)
        : null;
  const rawEffHealShield = finiteOrNull(ch.effectiveHealAndShielding);
  const allyHealShieldPerMin =
    durMin === null
      ? null
      : rawEffHealShield !== null
        ? round(rawEffHealShield / durMin, 2)
        : rawAllyHeals !== null || rawAllyShields !== null
          ? round(((rawAllyHeals ?? 0) + (rawAllyShields ?? 0)) / durMin, 2)
          : null;
  const rawDmgTakenPct = finiteOrNull(ch.damageTakenOnTeamPercentage);
  const damageTakenPct =
    rawDmgTakenPct !== null
      ? round(rawDmgTakenPct, 4)
      : rawDmgTaken !== null && teamDmgTaken !== null && teamDmgTaken > 0
        ? round(rawDmgTaken / teamDmgTaken, 4)
        : null;
  const damageTakenPerMin = durMin !== null && rawDmgTaken !== null ? round(rawDmgTaken / durMin, 2) : null;
  const damageMitigatedPerMin =
    durMin !== null && rawDmgMitigated !== null ? round(rawDmgMitigated / durMin, 2) : null;
  const ccTimePerMin = durMin !== null && rawCcTime !== null ? round(rawCcTime / durMin, 2) : null;
  const turretDamagePerMin = durMin !== null && rawTurretDmg !== null ? round(rawTurretDmg / durMin, 2) : null;
  const objectiveDamagePerMin = durMin !== null && rawObjDmg !== null ? round(rawObjDmg / durMin, 2) : null;

  const kills = finiteOrNull(self.kills);
  const deaths = finiteOrNull(self.deaths);
  const assists = finiteOrNull(self.assists);
  const deathsPerMin = deaths !== null && durMin !== null ? round(deaths / durMin, 3) : null;
  const damagePerMinute =
    finiteOrNull(ch.damagePerMinute) !== null
      ? round(ch.damagePerMinute, 2)
      : durMin !== null && selfDmg !== null
        ? round(selfDmg / durMin, 2)
        : null;

  // 同队队友脱敏记录（仅存不可逆 12 位短哈希 + 英雄 + 位置，用于房间开黑配合分析）
  const allies = [];
  for (const p of participants) {
    if (!p || p.teamId !== self.teamId) continue;
    const pPuuid = typeof p.puuid === 'string' ? p.puuid : '';
    if (!pPuuid || pPuuid === selfPuuid || pPuuid === ZERO_PUUID) continue;
    const allyPos = p.teamPosition || p.individualPosition || '';
    const allyRole = Object.hasOwn(POS_TO_ROLE, allyPos) ? POS_TO_ROLE[allyPos] : -1;
    allies.push({
      h: hashPuuid(pPuuid),
      c: Number(p.championId || 0),
      r: allyRole,
    });
  }

  return {
    gameId,
    queueId,
    gameCreation,
    gameDuration,
    gameVersion,
    remake,
    win,
    role,
    championId,
    opponentChampionId,
    kills,
    deaths,
    assists,
    deathsPerMin,
    goldDiffPerMin,
    xpDiffPerMin,
    csDiffPerMin,
    dpmDiff,
    visionAdv,
    maxCsAdv: round(finiteOrNull(ch.maxCsAdvantageOnLaneOpponent), 2),
    teamDamagePct: round(finiteOrNull(ch.teamDamagePercentage), 4),
    killParticipation: round(finiteOrNull(ch.killParticipation), 4),
    damagePerMinute,
    laningAdvFlag: finiteOrNull(ch.laningPhaseGoldExpAdvantage),
    earlyLaningAdvFlag: finiteOrNull(ch.earlyLaningPhaseGoldExpAdvantage),
    soloKills: finiteOrNull(ch.soloKills),
    damageTakenPerMin,
    damageMitigatedPerMin,
    damageTakenPct,
    ccTimePerMin,
    allyHealShieldPerMin,
    turretDamagePerMin,
    objectiveDamagePerMin,
    allies,
  };
}

const POSITIVE_ID_TIME_FIELDS = new Set([
  'gameId',
  'queueId',
  'gameCreation',
  'gameDuration',
  'championId',
  'opponentChampionId',
]);
const IMMUTABLE_BOOL_FIELDS = new Set(['win', 'remake']);
const IMMUTABLE_CORE_NUM_FIELDS = new Set([
  'kills',
  'deaths',
  'assists',
  'deathsPerMin',
  'goldDiffPerMin',
  'xpDiffPerMin',
  'csDiffPerMin',
  'dpmDiff',
  'visionAdv',
  'maxCsAdv',
  'teamDamagePct',
  'killParticipation',
  'damagePerMinute',
  'laningAdvFlag',
  'earlyLaningAdvFlag',
  'soloKills',
]);
const EXTENDED_PER_MIN_FIELDS = new Set([
  'damageTakenPerMin',
  'damageMitigatedPerMin',
  'ccTimePerMin',
  'allyHealShieldPerMin',
  'turretDamagePerMin',
  'objectiveDamagePerMin',
]);

/**
 * 合并同一对局的新旧精简记录：
 * - 优先保护已有历史基础字段，不被不完整补采数据覆盖
 * - 扩展指标区分真实 0 与 null/undefined，且在补采时长损坏时跳过每分钟派生值
 */
export function mergeCompactMatch(oldRecord, newRecord) {
  if (!oldRecord || typeof oldRecord !== 'object') return newRecord;
  if (!newRecord || typeof newRecord !== 'object') return oldRecord;
  const merged = { ...oldRecord };
  const newHasCorruptDuration =
    Object.hasOwn(newRecord, 'gameDuration') &&
    !(typeof newRecord.gameDuration === 'number' && Number.isFinite(newRecord.gameDuration) && newRecord.gameDuration > 0);

  for (const [key, val] of Object.entries(newRecord)) {
    const oldVal = merged[key];
    if (key === 'allies') {
      if (Array.isArray(val) && val.length > 0) {
        merged.allies = val;
      } else if (!Array.isArray(oldVal)) {
        merged.allies = Array.isArray(val) ? val : [];
      }
      continue;
    }
    if (POSITIVE_ID_TIME_FIELDS.has(key)) {
      if (typeof oldVal === 'number' && Number.isFinite(oldVal) && oldVal > 0) continue;
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        merged[key] = val;
      } else if (!Object.hasOwn(merged, key)) {
        merged[key] = val;
      }
      continue;
    }
    if (key === 'role') {
      if (Number.isInteger(oldVal) && oldVal >= 0 && oldVal <= 4) continue;
      if (Number.isInteger(val) && val >= 0 && val <= 4) {
        merged.role = val;
      } else if (!Object.hasOwn(merged, key)) {
        merged.role = val;
      }
      continue;
    }
    if (key === 'gameVersion') {
      if (typeof oldVal === 'string' && oldVal.trim().length > 0) continue;
      if (typeof val === 'string' && val.trim().length > 0) {
        merged.gameVersion = val;
      } else if (!Object.hasOwn(merged, key)) {
        merged.gameVersion = val;
      }
      continue;
    }
    if (IMMUTABLE_BOOL_FIELDS.has(key)) {
      if (typeof oldVal === 'boolean') continue;
      if (typeof val === 'boolean') {
        merged[key] = val;
      } else if (!Object.hasOwn(merged, key)) {
        merged[key] = val;
      }
      continue;
    }
    if (IMMUTABLE_CORE_NUM_FIELDS.has(key)) {
      if (typeof oldVal === 'number' && Number.isFinite(oldVal)) continue;
      if (typeof val === 'number' && Number.isFinite(val)) {
        merged[key] = val;
      } else if (!Object.hasOwn(merged, key)) {
        merged[key] = val;
      }
      continue;
    }
    if (EXTENDED_PER_MIN_FIELDS.has(key) && newHasCorruptDuration) {
      if (!Object.hasOwn(merged, key)) {
        merged[key] = null;
      }
      continue;
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      merged[key] = val;
    } else if (val !== null && val !== undefined) {
      merged[key] = val;
    } else if (!Object.hasOwn(merged, key)) {
      merged[key] = val;
    }
  }
  return merged;
}

export function loadMatchesCache(cacheFile) {
  if (!cacheFile || !fs.existsSync(cacheFile)) {
    return null;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (!raw || !Array.isArray(raw.matches)) return null;
    return raw;
  } catch {
    return null;
  }
}

export function saveMatchesCacheAtomic(cacheFile, payload) {
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  const tmpFile = `${cacheFile}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload), 'utf8');
  fs.renameSync(tmpFile, cacheFile);
}

/**
 * 同步腾讯 SGP 排位战绩（420 + 440）并原子写入精简本地缓存
 * - 无缓存或 fullResync=true 时按 pageSize=100 扫描至耗尽或 maxGamesPerQueue
 * - 已有缓存时按 pageSize=40 增量拉取，遇全已缓存页即停止
 */
export async function syncSgpMatches({
  baseUrl,
  puuid,
  accessToken,
  cacheFile,
  fullResync = false,
  maxGamesPerQueue = 600,
  delayMs = 600,
  httpGetJson = null,
  onProgress = () => {},
}) {
  const fetchJson = httpGetJson || sgpHttpsGetJson;
  const loadedExisting = loadMatchesCache(cacheFile);
  const needsSchemaBackfill = Boolean(
    loadedExisting &&
      ((loadedExisting.schemaVersion || 0) < MATCHES_CACHE_SCHEMA_VERSION ||
        (loadedExisting.matches?.length > 0 &&
          (!Array.isArray(loadedExisting.matches[0]?.allies) ||
            loadedExisting.matches[0]?.damageTakenPerMin === undefined))),
  );
  const byGameId = new Map();
  // 无论是否全量补采，始终先保留全部旧缓存记录，防止无法重新拉取的历史对局丢失
  if (loadedExisting?.matches) {
    for (const m of loadedExisting.matches) {
      if (m && Number.isFinite(m.gameId)) {
        byGameId.set(m.gameId, m);
      }
    }
  }

  const isIncremental = Boolean(loadedExisting && byGameId.size > 0 && !fullResync && !needsSchemaBackfill);
  const pageSize = isIncremental ? 40 : 100;
  let newCount = 0;
  let updatedCount = 0;
  let requestsMade = 0;

  const persistSnapshot = (schemaVersion) => {
    if (!cacheFile) return null;
    const matches = Array.from(byGameId.values()).sort((a, b) => (b.gameCreation || 0) - (a.gameCreation || 0));
    const syncedAt = new Date().toISOString();
    saveMatchesCacheAtomic(cacheFile, {
      version: 1,
      schemaVersion,
      syncedAt,
      totalCount: matches.length,
      matches,
    });
    return { matches, syncedAt };
  };

  for (const q of QUEUE_TAGS) {
    onProgress({ phase: 'sgp', message: `正在同步${q.queueId === 420 ? '单双排' : '灵活排位'}战绩...` });
    for (let startIndex = 0; startIndex < maxGamesPerQueue; startIndex += pageSize) {
      if (requestsMade > 0 && delayMs > 0) {
        await sleep(delayMs);
      }
      const count = Math.min(pageSize, maxGamesPerQueue - startIndex);
      const qs = new URLSearchParams({
        startIndex: String(startIndex),
        count: String(count),
        tag: q.tag,
      });
      const url = `${baseUrl}/match-history-query/v1/products/lol/player/${encodeURIComponent(puuid)}/SUMMARY?${qs.toString()}`;
      requestsMade++;

      const res = await fetchJson(url, accessToken);
      const hasValidGamesArray = Boolean(res.ok && res.data && typeof res.data === 'object' && Array.isArray(res.data.games));
      if (!hasValidGamesArray) {
        // 补采中断或响应异常时保存已合并的新数据，但不提升 schemaVersion 以便下次继续补全
        if (cacheFile && (newCount > 0 || updatedCount > 0)) {
          try {
            persistSnapshot(loadedExisting?.schemaVersion || 1);
          } catch {
            // ignore save failure while surfacing original sync error
          }
        }
        throw new Error(
          !res.ok
            ? `SGP ${q.tag} 请求失败: ${res.error || `HTTP ${res.status}`}`
            : `SGP ${q.tag} 响应结构异常: 缺少 games 数组`,
        );
      }

      const pageGames = res.data.games;
      if (pageGames.length === 0) break;

      let pageNewCount = 0;
      for (const rawGame of pageGames) {
        const compact = extractCompactMatch(rawGame, puuid);
        if (!compact) continue;
        if (!byGameId.has(compact.gameId)) {
          byGameId.set(compact.gameId, compact);
          pageNewCount++;
          newCount++;
        } else if (!isIncremental) {
          byGameId.set(compact.gameId, mergeCompactMatch(byGameId.get(compact.gameId), compact));
          updatedCount++;
        }
      }

      if (pageGames.length < count) break;
      if (isIncremental && pageNewCount === 0) break;
    }
  }

  const saved = persistSnapshot(MATCHES_CACHE_SCHEMA_VERSION);
  const matches = saved
    ? saved.matches
    : Array.from(byGameId.values()).sort((a, b) => (b.gameCreation || 0) - (a.gameCreation || 0));
  const syncedAt = saved ? saved.syncedAt : new Date().toISOString();

  return {
    matches,
    newCount,
    updatedCount,
    totalCount: matches.length,
    syncedAt,
    requestsMade,
    mode: isIncremental ? 'incremental' : needsSchemaBackfill ? 'backfill' : 'full',
  };
}

/**
 * 查询单个队友近期排位/对局（严格只读单次 GET）
 */
export async function fetchTeammateRecentMatches({
  baseUrl,
  puuid,
  accessToken,
  queueId = null,
  count = 20,
}) {
  const qs = new URLSearchParams({
    startIndex: '0',
    count: String(count),
  });
  if (queueId === 420 || queueId === 440) {
    qs.set('tag', `q_${queueId}`);
  }
  const url = `${baseUrl}/match-history-query/v1/products/lol/player/${encodeURIComponent(puuid)}/SUMMARY?${qs.toString()}`;
  const res = await sgpHttpsGetJson(url, accessToken);
  if (!res.ok) {
    return { ok: false, status: res.status, games: [], error: res.error };
  }
  const games = Array.isArray(res.data?.games) ? res.data.games : [];
  return { ok: true, status: res.status, games };
}

function normalizeLegacyLaneRole(lane, role) {
  const l = String(lane || '').toUpperCase();
  const r = String(role || '').toUpperCase();
  if (l === 'TOP') return 0;
  if (l === 'JUNGLE') return 1;
  if (l === 'MIDDLE' || l === 'MID') return 2;
  if (l === 'BOTTOM' || l === 'BOT') {
    if (r === 'SUPPORT' || r === 'DUO_SUPPORT') return 4;
    return 3;
  }
  return -1;
}

function clampNum(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * 将队友原始 SGP/LCU 对局压缩为极简记录（过滤重开），保留数据质量分析所需字段
 */
export function extractCompactTeammateRecords(rawGames, teammatePuuid, source = 'sgp') {
  const records = [];
  for (const g of rawGames || []) {
    if (!g || typeof g !== 'object') continue;
    if (source === 'compact' || (g.championId !== undefined && g.gameCreation !== undefined && g.win !== undefined && !g.json && !g.participants)) {
      records.push(g);
      continue;
    }
    if (g.json && typeof g.json === 'object') {
      const json = g.json;
      const participants = Array.isArray(json.participants) ? json.participants : [];
      const self = participants.find((p) => p && p.puuid === teammatePuuid);
      if (!self) continue;
      const gameDuration = Number(json.gameDuration || 0);
      if (self.gameEndedInEarlySurrender || gameDuration < 300) continue;

      const kills = Number(self.kills || 0);
      const deaths = Number(self.deaths || 0);
      const assists = Number(self.assists || 0);
      const durMin = Math.max(1, gameDuration / 60);
      const posKey = String(self.teamPosition || self.individualPosition || '').toUpperCase();
      const role = POS_TO_ROLE[posKey] ?? -1;

      const allies = participants.filter((p) => p && p.teamId === self.teamId);
      const teamKills = allies.reduce((s, p) => s + Number(p.kills || 0), 0);
      const teamDmg = allies.reduce((s, p) => s + Number(p.totalDamageDealtToChampions || 0), 0);
      const ch = self.challenges || {};
      const kp = finiteOrNull(ch.killParticipation) ?? (teamKills > 0 ? clampNum((kills + assists) / teamKills, 0, 1) : null);
      const dmgPct =
        finiteOrNull(ch.teamDamagePercentage) ??
        (teamDmg > 0 ? clampNum(Number(self.totalDamageDealtToChampions || 0) / teamDmg, 0, 1) : null);

      records.push({
        gameId: Number(json.gameId || 0),
        gameCreation: Number(json.gameCreation || 0),
        gameDuration,
        gameVersion: normalizeGameVersion(json.gameVersion),
        championId: Number(self.championId || 0),
        role,
        win: Boolean(self.win),
        kills,
        deaths,
        assists,
        deathsPerMin: round(deaths / durMin, 3),
        killParticipation: round(kp, 3),
        teamDamagePct: round(dmgPct, 3),
      });
    } else if (Array.isArray(g.participants)) {
      const p = g.participants[0];
      const st = p?.stats;
      if (!p || !st) continue;
      const gameDuration = Number(g.gameDuration || 0);
      if (st.gameEndedInEarlySurrender || gameDuration < 300) continue;

      const kills = Number(st.kills || 0);
      const deaths = Number(st.deaths || 0);
      const assists = Number(st.assists || 0);
      const durMin = Math.max(1, gameDuration / 60);
      const role = normalizeLegacyLaneRole(p.timeline?.lane, p.timeline?.role);

      records.push({
        gameId: Number(g.gameId || 0),
        gameCreation: Number(g.gameCreation || 0),
        gameDuration,
        gameVersion: normalizeGameVersion(g.gameVersion),
        championId: Number(p.championId || 0),
        role,
        win: Boolean(st.win),
        kills,
        deaths,
        assists,
        deathsPerMin: round(deaths / durMin, 3),
        killParticipation: null,
        teamDamagePct: null,
      });
    }
  }
  records.sort((a, b) => b.gameCreation - a.gameCreation);
  return records;
}

/**
 * 汇总队友近期对局数据（数据质量优先于胜率；兼容 compact、SGP SUMMARY 与 LCU games）
 */
export function summarizeTeammateMatches(
  rawGames,
  teammatePuuid,
  currentChampionId = 0,
  source = 'sgp',
  options = {},
) {
  const assignedRole =
    typeof options?.assignedRole === 'number' && options.assignedRole >= 0 && options.assignedRole <= 4
      ? options.assignedRole
      : null;
  const nowMs = typeof options?.nowMs === 'number' ? options.nowMs : Date.now();
  const records = extractCompactTeammateRecords(rawGames, teammatePuuid, source);
  const games = records.length;
  if (games === 0) {
    return {
      status: 'loaded',
      source,
      games: 0,
      wins: 0,
      winrate: 0,
      kda: 0,
      avgDeaths: 0,
      avgDeathsPerMin: null,
      avgKp: null,
      avgDmgPct: null,
      streak: 0,
      qualityScore: 50,
      tier: 'neutral',
      isAutofill: false,
      isCurrentChampOtp: false,
      isPracticing: false,
      isTilted: false,
      mainRole: null,
      tags: [],
      topChampions: [],
      poolChampions: [],
      currentChampStats: null,
    };
  }

  let wins = 0;
  let kills = 0;
  let deaths = 0;
  let assists = 0;
  let dpmSum = 0;
  let dpmCount = 0;
  let kpSum = 0;
  let kpCount = 0;
  let dmgSum = 0;
  let dmgCount = 0;
  const byChamp = new Map();
  const roleCounts = new Map();

  for (const r of records) {
    if (r.win) wins += 1;
    kills += r.kills;
    deaths += r.deaths;
    assists += r.assists;
    if (typeof r.deathsPerMin === 'number' && Number.isFinite(r.deathsPerMin)) {
      dpmSum += r.deathsPerMin;
      dpmCount += 1;
    }
    if (typeof r.killParticipation === 'number' && Number.isFinite(r.killParticipation)) {
      kpSum += r.killParticipation;
      kpCount += 1;
    }
    if (typeof r.teamDamagePct === 'number' && Number.isFinite(r.teamDamagePct)) {
      dmgSum += r.teamDamagePct;
      dmgCount += 1;
    }
    if (typeof r.role === 'number' && r.role >= 0 && r.role <= 4) {
      roleCounts.set(r.role, (roleCounts.get(r.role) || 0) + 1);
    }
    if (r.championId > 0) {
      const c = byChamp.get(r.championId) || { championId: r.championId, games: 0, wins: 0 };
      c.games += 1;
      if (r.win) c.wins += 1;
      byChamp.set(r.championId, c);
    }
  }

  // 连胜 / 连败
  const firstWin = records[0].win;
  let run = 0;
  for (const r of records) {
    if (r.win === firstWin) run += 1;
    else break;
  }
  const streak = run >= 2 ? (firstWin ? run : -run) : 0;

  // 最近 3 局场均死亡与近 3 小时连续秒排连败
  const recent3 = records.slice(0, 3);
  const recent3AvgDeaths = recent3.reduce((s, r) => s + Number(r.deaths || 0), 0) / recent3.length;
  let recentSessionLosses = 0;
  if (records[0].gameCreation > 0 && nowMs - records[0].gameCreation <= 6 * 3600 * 1000) {
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      if (r.win) break;
      if (i > 0 && records[i - 1].gameCreation - r.gameCreation > 3 * 3600 * 1000) break;
      recentSessionLosses += 1;
    }
  }

  const sortedChamps = Array.from(byChamp.values()).sort(
    (a, b) => b.games - a.games || b.wins - a.wins,
  );
  const mapChamp = (c) => ({
    championId: c.championId,
    games: c.games,
    wins: c.wins,
    winrate: Math.round((c.wins / c.games) * 1000) / 10,
  });
  const topChampions = sortedChamps.slice(0, 3).map(mapChamp);
  const poolChampions = sortedChamps.slice(0, 6).map(mapChamp);

  const targetCid = Number(currentChampionId || 0);
  const curEntry = targetCid > 0 ? byChamp.get(targetCid) : null;
  const currentChampStats = curEntry ? mapChamp(curEntry) : null;

  const winrate = Math.round((wins / games) * 1000) / 10;
  const kda = Math.round(((kills + assists) / Math.max(1, deaths)) * 100) / 100;
  const avgDeaths = Math.round((deaths / games) * 10) / 10;
  const avgDeathsPerMin = dpmCount > 0 ? Math.round((dpmSum / dpmCount) * 1000) / 1000 : null;
  const avgKp = kpCount > 0 ? Math.round((kpSum / kpCount) * 1000) / 10 : null;
  const avgDmgPct = dmgCount > 0 ? Math.round((dmgSum / dmgCount) * 1000) / 10 : null;

  // 补位检测
  const roleEntries = Array.from(roleCounts.entries()).sort((a, b) => b[1] - a[1]);
  const roleGamesTotal = roleEntries.reduce((s, [, cnt]) => s + cnt, 0);
  const mainRole = roleEntries.length > 0 ? roleEntries[0][0] : null;
  const assignedRoleGames = assignedRole !== null ? roleCounts.get(assignedRole) || 0 : 0;
  const isAutofill = Boolean(
    assignedRole !== null && roleGamesTotal >= 6 && assignedRoleGames / roleGamesTotal < 0.15,
  );

  // 绝活 / 练英雄 / 红温连败检测
  const isCurrentChampOtp = Boolean(
    currentChampStats && currentChampStats.games >= 5 && (currentChampStats.winrate >= 55 || kda >= 3.0),
  );
  const isPracticing = Boolean(targetCid > 0 && games >= 6 && !currentChampStats);
  const isTilted = Boolean(
    streak <= -3 && (recent3AvgDeaths >= 6.5 || kda < 1.8 || recentSessionLosses >= 3),
  );

  // 数据优先综合评分（0~100，基准 50；KDA/死亡/参团/输出为主导，胜率仅作微弱参考）
  const kdaScore = clampNum((kda - 2.3) * 14, -22, 24);
  const deathScore =
    avgDeathsPerMin !== null
      ? clampNum((0.21 - avgDeathsPerMin) * 140, -18, 16)
      : clampNum((6.0 - avgDeaths) * 4.5, -18, 16);
  const kpBonus = avgKp !== null ? clampNum((avgKp - 48) * 0.45, -8, 10) : 0;
  const dmgBonus = avgDmgPct !== null && assignedRole !== 4 ? clampNum((avgDmgPct - 20) * 0.9, -8, 10) : 0;
  const wrBonus = clampNum((winrate - 50) * 0.25, -6, 6);
  const qualityScore = Math.round(clampNum(50 + kdaScore + deathScore + kpBonus + dmgBonus + wrBonus, 0, 100));

  // 档位（需 >= 5 局样本）
  let tier = 'neutral';
  if (games >= 5) {
    if (qualityScore >= 66 && kda >= 3.0 && avgDeaths <= 5.8) {
      tier = 'carry';
    } else if (qualityScore <= 36 || (kda < 1.6 && avgDeaths >= 6.5)) {
      tier = 'risk';
    } else if (qualityScore >= 54 && avgDeaths <= 6.2 && !isAutofill && !isTilted) {
      tier = 'solid';
    }
  }

  // 标签优先级（最多展示 2 个）
  const tags = [];
  if (isTilted) {
    tags.push({
      label: '连败上头',
      tone: 'bad',
      tip: `${Math.abs(streak)}连败，近3场场均死 ${recent3AvgDeaths.toFixed(1)} 次`,
    });
  }
  if (isAutofill) {
    tags.push({
      label: '补位',
      tone: 'warn',
      tip: `近 ${roleGamesTotal} 场仅 ${assignedRoleGames} 场打当前位置`,
    });
  }
  if (isCurrentChampOtp) {
    tags.push({
      label: '绝活',
      tone: 'gold',
      tip: `当前英雄近 ${currentChampStats.games} 场 ${currentChampStats.wins} 胜 (${currentChampStats.winrate.toFixed(0)}%)`,
    });
  } else if (isPracticing) {
    tags.push({
      label: '练英雄',
      tone: 'warn',
      tip: `近 ${games} 场未见当前所选英雄记录`,
    });
  }
  if (tier === 'carry') {
    tags.push({
      label: '大腿',
      tone: 'good',
      tip: `数据评分 ${qualityScore} · KDA ${kda.toFixed(1)} · 场均死 ${avgDeaths.toFixed(1)}`,
    });
  } else if (tier === 'risk') {
    tags.push({
      label: '状态低迷',
      tone: 'bad',
      tip: `数据评分 ${qualityScore} · KDA ${kda.toFixed(1)} · 场均死 ${avgDeaths.toFixed(1)}`,
    });
  } else if (tier === 'solid') {
    tags.push({
      label: '稳健',
      tone: 'info',
      tip: `数据评分 ${qualityScore} · KDA ${kda.toFixed(1)} · 场均死 ${avgDeaths.toFixed(1)}`,
    });
  }

  return {
    status: 'loaded',
    source,
    games,
    wins,
    winrate,
    kda,
    avgDeaths,
    avgDeathsPerMin,
    avgKp,
    avgDmgPct,
    streak,
    qualityScore,
    tier,
    isAutofill,
    isCurrentChampOtp,
    isPracticing,
    isTilted,
    mainRole,
    tags: tags.slice(0, 2),
    topChampions,
    poolChampions,
    currentChampStats,
  };
}
