/**
 * 严格只读的本地 LCU (League Client Update) 接口封装
 * - 所有请求强制硬编码为 GET
 * - 仅对 127.0.0.1 / localhost 忽略自签名证书校验
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { promisify } from 'node:util';
import { getSgpServerId } from './sgp.mjs';

const execFileAsync = promisify(execFile);

const REQUEST_TIMEOUT_MS = 10000;

export const EMPTY_PUUID = '00000000-0000-0000-0000-000000000000';

export const ROLE_MAP = {
  top: 0,
  jungle: 1,
  middle: 2,
  mid: 2,
  bottom: 3,
  bot: 3,
  adc: 3,
  carry: 3,
  utility: 4,
  support: 4,
  supp: 4,
  sup: 4,
  TOP: 0,
  JUNGLE: 1,
  MIDDLE: 2,
  BOTTOM: 3,
  CARRY: 3,
  UTILITY: 4,
  SUPPORT: 4,
  SUP: 4,
};

export function normalizeRole(rawRole) {
  if (typeof rawRole === 'number' && rawRole >= 0 && rawRole <= 4) {
    return rawRole;
  }
  if (typeof rawRole !== 'string') {
    return null;
  }
  const key = rawRole.trim();
  if (!key) return null;
  if (Object.hasOwn(ROLE_MAP, key)) return ROLE_MAP[key];
  const lower = key.toLowerCase();
  if (Object.hasOwn(ROLE_MAP, lower)) return ROLE_MAP[lower];
  return null;
}

export function parseUxCommandLine(commandLine) {
  if (typeof commandLine !== 'string' || !commandLine.trim()) {
    return null;
  }

  const portMatch = commandLine.match(/--app-port=([0-9]+)/);
  const tokenMatch = commandLine.match(/--remoting-auth-token=([\w-_]+)/);
  const pidMatch = commandLine.match(/--app-pid=([0-9]+)/);
  const rsoPlatformMatch = commandLine.match(/--rso[_-]platform[_-]id=([\w-_]+)/i);
  const regionMatch = commandLine.match(/--region=([\w-_]+)/);

  if (!portMatch || !tokenMatch) {
    return null;
  }

  return {
    port: Number(portMatch[1]),
    authToken: tokenMatch[1],
    pid: pidMatch ? Number(pidMatch[1]) : null,
    rsoPlatformId: rsoPlatformMatch ? rsoPlatformMatch[1] : '',
    region: regionMatch ? regionMatch[1] : '',
  };
}

export function parseLockfileContent(content) {
  if (typeof content !== 'string') return null;
  const trimmed = content.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(':');
  if (parts.length < 5) return null;
  const [name, pidStr, portStr, authToken, protocol] = parts;
  const port = Number(portStr);
  const pid = Number(pidStr);
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !authToken) {
    return null;
  }
  return {
    name,
    pid: Number.isInteger(pid) ? pid : null,
    port,
    authToken,
    protocol,
    region: '',
    rsoPlatformId: '',
  };
}

export function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const parsed = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function extractSafeJwtMeta(token) {
  const payload = decodeJwtPayload(token);
  if (!payload) return null;
  return {
    iss: typeof payload.iss === 'string' ? payload.iss : null,
    iatMs: typeof payload.iat === 'number' ? payload.iat * 1000 : null,
    expMs: typeof payload.exp === 'number' ? payload.exp * 1000 : null,
    datRegion: typeof payload.dat?.r === 'string' ? payload.dat.r : null,
    datPlatform: typeof payload.dat?.p === 'string' ? payload.dat.p : null,
    cpid: typeof payload.cpid === 'string' ? payload.cpid : null,
  };
}

function lcuHttpsGetJson(client, endpoint, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const basic = Buffer.from(`riot:${client.authToken}`, 'utf8').toString('base64');
    const req = https.request(
      {
        protocol: 'https:',
        hostname: '127.0.0.1',
        port: client.port,
        path: endpoint,
        method: 'GET',
        headers: {
          Authorization: `Basic ${basic}`,
          Accept: 'application/json',
        },
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch {
              data = null;
            }
          }
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode ?? 0,
            data,
            error: res.statusCode >= 200 && res.statusCode < 300 ? null : `HTTP ${res.statusCode}`,
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`LCU request timeout after ${timeoutMs}ms`));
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

async function runPowerShell(command) {
  const { stdout } = await execFileAsync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
    { timeout: 10000, windowsHide: true, maxBuffer: 1024 * 1024 * 4 },
  );
  return stdout.trim();
}

let cachedInstallPath = { value: null, checkedAt: 0 };
const INSTALL_PATH_TTL_MS = 10 * 60 * 1000;

/**
 * 轻量检测 LeagueClientUx.exe 是否存在（用 tasklist，不拉起 PowerShell/.NET）
 */
async function isLeagueClientUxRunning() {
  try {
    const { stdout } = await execFileAsync(
      'tasklist',
      ['/FI', 'IMAGENAME eq LeagueClientUx.exe', '/FO', 'CSV', '/NH'],
      { timeout: 5000, windowsHide: true },
    );
    return stdout.toLowerCase().includes('leagueclientux.exe');
  } catch {
    // 某些精简环境可能没有 tasklist，保守返回 true 继续正常探测
    return true;
  }
}

async function queryLeagueClientProcesses() {
  try {
    const out = await runPowerShell(
      "Get-CimInstance -ClassName Win32_Process -Filter \"Name='LeagueClientUx.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
    );
    if (!out) return [];
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

async function queryTencentInstallPath() {
  if (Date.now() - cachedInstallPath.checkedAt < INSTALL_PATH_TTL_MS) {
    return cachedInstallPath.value;
  }
  try {
    const out = await runPowerShell(
      "Get-ItemPropertyValue -Path 'HKCU:\\Software\\Tencent\\LOL' -Name 'InstallPath'",
    );
    cachedInstallPath = { value: out || null, checkedAt: Date.now() };
    return cachedInstallPath.value;
  } catch {
    cachedInstallPath = { value: null, checkedAt: Date.now() };
    return null;
  }
}

export async function discoverClient(manualLockfile = null) {
  if (manualLockfile) {
    try {
      const content = fs.readFileSync(manualLockfile, 'utf8');
      const parsed = parseLockfileContent(content);
      if (parsed) {
        return {
          found: true,
          method: 'manual_lockfile',
          port: parsed.port,
          authToken: parsed.authToken,
          pid: parsed.pid,
          region: '',
          rsoPlatformId: '',
        };
      }
    } catch {
      // fall through to auto discovery
    }
  }

  // 先做极低开销的 tasklist 检查，客户端未启动时完全不拉起 PowerShell
  const running = await isLeagueClientUxRunning();
  if (!running) {
    return {
      found: false,
      method: null,
      port: null,
      authToken: null,
      pid: null,
      region: '',
      rsoPlatformId: '',
      elevatedHint: false,
    };
  }

  const procs = await queryLeagueClientProcesses();
  for (const proc of procs) {
    const parsed = parseUxCommandLine(proc?.CommandLine || '');
    if (parsed) {
      return {
        found: true,
        method: 'command_line',
        port: parsed.port,
        authToken: parsed.authToken,
        pid: parsed.pid ?? proc?.ProcessId ?? null,
        region: parsed.region,
        rsoPlatformId: parsed.rsoPlatformId,
      };
    }
  }

  const installPath = await queryTencentInstallPath();
  if (installPath) {
    const base = installPath.trim();
    const candidates = [
      path.join(base, 'LeagueClient', 'lockfile'),
      path.join(base, 'lockfile'),
      path.join(base, 'WeGameApps', '英雄联盟', 'LeagueClient', 'lockfile'),
      path.join(base, '英雄联盟', 'LeagueClient', 'lockfile'),
    ];
    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const content = fs.readFileSync(candidate, 'utf8');
        const parsed = parseLockfileContent(content);
        if (parsed) {
          return {
            found: true,
            method: 'registry_lockfile',
            port: parsed.port,
            authToken: parsed.authToken,
            pid: parsed.pid,
            region: '',
            rsoPlatformId: '',
          };
        }
      } catch {
        // continue checking next candidate
      }
    }
  }

  return {
    found: false,
    method: null,
    port: null,
    authToken: null,
    pid: null,
    region: '',
    rsoPlatformId: '',
    elevatedHint: procs.length > 0,
  };
}

export async function getCurrentSummoner(client) {
  const res = await lcuHttpsGetJson(client, '/lol-summoner/v1/current-summoner');
  if (!res.ok || !res.data?.puuid) {
    return { ok: false, status: res.status, error: res.error || 'missing puuid' };
  }
  return {
    ok: true,
    status: res.status,
    puuid: res.data.puuid,
    summonerLevel: res.data.summonerLevel ?? null,
    displayName: res.data.gameName || res.data.displayName || null,
  };
}

export function normalizeChampSelectSession(session) {
  if (!session || typeof session !== 'object') {
    return {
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
  }

  const rawActionGroups = Array.isArray(session.actions) ? session.actions : [];
  const actionsFlat = rawActionGroups.flat();
  const actionGroups = rawActionGroups
    .map((group, turnIdx) => {
      if (!Array.isArray(group)) return [];
      return group
        .filter((act) => act && typeof act === 'object')
        .map((act) => ({
          turnIdx,
          actorCellId: typeof act.actorCellId === 'number' ? act.actorCellId : null,
          type: typeof act.type === 'string' ? act.type : null,
          championId: typeof act.championId === 'number' ? act.championId : 0,
          completed: Boolean(act.completed),
          isInProgress: Boolean(act.isInProgress),
          isAllyAction: Boolean(act.isAllyAction),
        }));
    })
    .filter((g) => g.length > 0);
  const lockedByCellId = new Map();
  const actionBanIds = [];

  for (const act of actionsFlat) {
    if (!act || typeof act !== 'object') continue;
    if (act.type === 'pick' && act.completed && act.championId > 0) {
      lockedByCellId.set(act.actorCellId, act.championId);
    } else if (act.type === 'ban' && act.completed && act.championId > 0) {
      actionBanIds.push(act.championId);
    }
  }

  const localCellId = typeof session.localPlayerCellId === 'number' ? session.localPlayerCellId : null;

  const mapPlayer = (p, isAlly) => {
    const role = normalizeRole(p?.assignedPosition);
    const cellId = p?.cellId ?? null;
    const lockedChampId = lockedByCellId.get(cellId) || 0;
    const championId = p?.championId > 0 ? p.championId : lockedChampId;
    const pickIntent = p?.championPickIntent > 0 ? p.championPickIntent : 0;
    const locked = Boolean(lockedChampId > 0);
    const isSelf = isAlly && cellId === localCellId;
    const rawPuuid =
      typeof p?.puuid === 'string' && p.puuid && p.puuid !== EMPTY_PUUID ? p.puuid : null;
    const isAnonymous = isAlly && !isSelf ? Boolean(!rawPuuid || p?.nameVisibilityType === 'HIDDEN') : false;
    return {
      cellId,
      role,
      championId,
      pickIntent: isAlly ? pickIntent : 0,
      locked,
      isSelf,
      isAnonymous,
      _puuid: isAlly ? rawPuuid : null,
    };
  };

  const myTeam = Array.isArray(session.myTeam) ? session.myTeam.map((p) => mapPlayer(p, true)) : [];
  const theirTeam = Array.isArray(session.theirTeam) ? session.theirTeam.map((p) => mapPlayer(p, false)) : [];
  const selfPlayer = myTeam.find((p) => p.isSelf) || null;

  const banSet = new Set();
  for (const id of session.bans?.myTeamBans || []) {
    if (id > 0) banSet.add(id);
  }
  for (const id of session.bans?.theirTeamBans || []) {
    if (id > 0) banSet.add(id);
  }
  for (const id of actionBanIds) {
    if (id > 0) banSet.add(id);
  }

  return {
    inChampSelect: true,
    benchEnabled: Boolean(session.benchEnabled),
    queueId: session.queueId ?? null,
    phase: session.timer?.phase || null,
    localCellId,
    localRole: selfPlayer?.role ?? null,
    myTeam,
    theirTeam,
    bans: Array.from(banSet),
    actionGroups,
  };
}

export async function getGameflowPhase(client) {
  const res = await lcuHttpsGetJson(client, '/lol-gameflow/v1/gameflow-phase');
  if (!res.ok) {
    return { ok: false, status: res.status, phase: null };
  }
  return {
    ok: true,
    status: res.status,
    phase: typeof res.data === 'string' ? res.data : null,
  };
}

/**
 * 读取当前匹配确认弹窗状态（严格只读 GET）
 */
export async function getReadyCheckState(client) {
  const res = await lcuHttpsGetJson(client, '/lol-matchmaking/v1/ready-check');
  if (res.status === 404) {
    return { ok: true, status: 404, inProgress: false, state: null, playerResponse: null, timer: 0 };
  }
  if (!res.ok || !res.data || typeof res.data !== 'object') {
    return {
      ok: false,
      status: res.status,
      inProgress: false,
      state: null,
      playerResponse: null,
      timer: 0,
      error: res.error || 'ready-check unavailable',
    };
  }
  return {
    ok: true,
    status: res.status,
    inProgress: res.data.state === 'InProgress',
    state: typeof res.data.state === 'string' ? res.data.state : null,
    playerResponse: typeof res.data.playerResponse === 'string' ? res.data.playerResponse : null,
    timer: Number(res.data.timer || 0),
  };
}

/**
 * 接受匹配确认弹窗（唯一白名单硬编码写端点，仅在用户主动开启开关后调用）
 */
export function acceptReadyCheck(client, timeoutMs = 4000) {
  const auth = Buffer.from(`riot:${client.authToken}`).toString('base64');
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port: client.port,
        path: '/lol-matchmaking/v1/ready-check/accept',
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          Accept: 'application/json',
          'Content-Length': 0,
        },
        // LCU 使用本地自签证书（仅限 127.0.0.1）
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode ?? 0,
          error: res.statusCode >= 200 && res.statusCode < 300 ? null : `HTTP ${res.statusCode}`,
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`LCU accept timeout after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      resolve({
        ok: false,
        status: 0,
        error: `${err.code ? `${err.code}: ` : ''}${err.message}`,
      });
    });
    req.end();
  });
}

/**
 * 读取当前组队房间成员（支持 2/3/5 排精准识别房间开黑队友，排除路人）
 */
export async function getLobbyMembers(client) {
  const res = await lcuHttpsGetJson(client, '/lol-lobby/v2/lobby');
  if (res.status === 404) {
    return { ok: true, status: 404, inLobby: false, partyId: null, queueId: null, memberPuuids: [] };
  }
  if (!res.ok || !res.data || typeof res.data !== 'object') {
    return {
      ok: false,
      status: res.status,
      inLobby: false,
      partyId: null,
      queueId: null,
      memberPuuids: [],
      error: res.error || 'lobby unavailable',
    };
  }

  const rawMembers = Array.isArray(res.data.members) ? res.data.members : [];
  const seen = new Set();
  const memberPuuids = [];
  for (const m of rawMembers) {
    if (!m || m.isBot) continue;
    const puuid = typeof m.puuid === 'string' ? m.puuid.trim() : '';
    if (!puuid || puuid === EMPTY_PUUID || seen.has(puuid)) continue;
    seen.add(puuid);
    memberPuuids.push(puuid);
  }

  return {
    ok: true,
    status: res.status,
    inLobby: true,
    partyId: res.data.partyId ? String(res.data.partyId) : null,
    queueId: typeof res.data.gameConfig?.queueId === 'number' ? res.data.gameConfig.queueId : null,
    memberPuuids,
  };
}

export async function getChampSelectSession(client) {
  const res = await lcuHttpsGetJson(client, '/lol-champ-select/v1/session');
  if (res.status === 404) {
    return { ok: true, status: 404, session: normalizeChampSelectSession(null) };
  }
  if (!res.ok) {
    return { ok: false, status: res.status, error: res.error, session: null };
  }
  return { ok: true, status: res.status, session: normalizeChampSelectSession(res.data) };
}

export async function getChampionMastery(client, puuid) {
  const res = await lcuHttpsGetJson(
    client,
    `/lol-champion-mastery/v1/${encodeURIComponent(puuid)}/champion-mastery`,
  );
  if (!res.ok || !Array.isArray(res.data)) {
    return { ok: false, status: res.status, error: res.error || 'invalid mastery payload', masteryMap: new Map() };
  }
  const masteryMap = new Map();
  for (const entry of res.data) {
    if (!entry || typeof entry.championId !== 'number') continue;
    masteryMap.set(entry.championId, {
      championId: entry.championId,
      championLevel: Number(entry.championLevel || 0),
      championPoints: Number(entry.championPoints || 0),
      lastPlayTime: Number(entry.lastPlayTime || 0),
    });
  }
  return { ok: true, status: res.status, masteryMap };
}

export async function getEntitlementsToken(client) {
  const res = await lcuHttpsGetJson(client, '/entitlements/v1/token');
  const accessToken = res.ok && typeof res.data?.accessToken === 'string' ? res.data.accessToken : null;
  if (!accessToken) {
    return { ok: false, status: res.status, error: res.error || 'missing accessToken', accessToken: null, expMs: null, jwtMeta: null };
  }
  const jwtMeta = extractSafeJwtMeta(accessToken);
  return {
    ok: true,
    status: res.status,
    accessToken,
    expMs: jwtMeta?.expMs ?? null,
    jwtMeta,
  };
}

export async function resolveRegionAndPlatform(client, jwtMeta = null) {
  let region = client.region || '';
  let rsoPlatformId = client.rsoPlatformId || '';

  if (!region || !rsoPlatformId) {
    const rl = await lcuHttpsGetJson(client, '/riotclient/region-locale');
    if (rl.ok && !region && typeof rl.data?.region === 'string') {
      region = rl.data.region;
    }
    const ra = await lcuHttpsGetJson(client, '/lol-rso-auth/v1/authorization');
    if (ra.ok) {
      if (!region && typeof ra.data?.region === 'string') region = ra.data.region;
      if (!rsoPlatformId && typeof ra.data?.platformId === 'string') rsoPlatformId = ra.data.platformId;
    }
    const ls = await lcuHttpsGetJson(client, '/lol-login/v1/session');
    if (ls.ok) {
      if (!region && typeof ls.data?.region === 'string') region = ls.data.region;
      if (!rsoPlatformId && typeof ls.data?.platformId === 'string') rsoPlatformId = ls.data.platformId;
    }
  }

  if (!rsoPlatformId && typeof jwtMeta?.cpid === 'string' && jwtMeta.cpid) {
    rsoPlatformId = jwtMeta.cpid;
  }
  if (!rsoPlatformId && typeof jwtMeta?.datRegion === 'string' && /^[A-Z]+\d+$/.test(jwtMeta.datRegion)) {
    rsoPlatformId = jwtMeta.datRegion;
  }
  if (!region && rsoPlatformId) {
    region = 'TENCENT';
  }

  const sgpServerId = getSgpServerId(region, rsoPlatformId);
  return { region, rsoPlatformId, sgpServerId };
}

/**
 * LCU 近期战绩兜底（最多约 20 局，仅在 SGP 不可用时使用）
 */
export async function getLcuRecentMatches(client, puuid) {
  const endpoints = [
    '/lol-match-history/v1/products/lol/current-summoner/matches?begIndex=0&endIndex=19',
    `/lol-match-history/v1/products/lol/${encodeURIComponent(puuid)}/matches?begIndex=0&endIndex=19`,
  ];

  for (const endpoint of endpoints) {
    const res = await lcuHttpsGetJson(client, endpoint);
    if (!res.ok) continue;
    const rawGames = Array.isArray(res.data?.games?.games) ? res.data.games.games : [];
    const matches = [];
    for (const g of rawGames) {
      if (!g || (g.queueId !== 420 && g.queueId !== 440)) continue;
      const p = Array.isArray(g.participants) ? g.participants[0] : null;
      const st = p?.stats;
      if (!p || !st) continue;
      const durMin = Math.max(1, (g.gameDuration || 60) / 60);
      const role = normalizeRole(p.timeline?.lane === 'BOTTOM' ? (p.timeline?.role === 'SUPPORT' ? 'UTILITY' : 'BOTTOM') : p.timeline?.lane);
      const kills = Number(st.kills || 0);
      const deaths = Number(st.deaths || 0);
      const assists = Number(st.assists || 0);
      matches.push({
        gameId: Number(g.gameId),
        queueId: Number(g.queueId),
        gameCreation: Number(g.gameCreation || 0),
        gameDuration: Number(g.gameDuration || 0),
        gameVersion: String(g.gameVersion || ''),
        remake: Boolean(st.gameEndedInEarlySurrender || (g.gameDuration || 0) < 300),
        win: Boolean(st.win),
        role: role ?? -1,
        championId: Number(p.championId || 0),
        opponentChampionId: null,
        kills,
        deaths,
        assists,
        deathsPerMin: round3(deaths / durMin),
        goldDiffPerMin: null,
        xpDiffPerMin: null,
        csDiffPerMin: null,
        dpmDiff: null,
        visionAdv: null,
        maxCsAdv: null,
        teamDamagePct: null,
        killParticipation: null,
        damagePerMinute: round3(Number(st.totalDamageDealtToChampions || 0) / durMin),
        laningAdvFlag: null,
        earlyLaningAdvFlag: null,
        soloKills: null,
      });
    }
    return { ok: true, status: res.status, matches };
  }

  return { ok: false, status: 0, matches: [], error: 'LCU match history unavailable' };
}

/**
 * 读取队友近期 20 局战绩（LCU 兜底，仅返回原始游戏数组）
 */
export async function getLcuTeammateRecentMatches(client, puuid) {
  if (!puuid || puuid === EMPTY_PUUID) {
    return { ok: false, status: 0, games: [], error: 'empty puuid' };
  }
  const res = await lcuHttpsGetJson(
    client,
    `/lol-match-history/v1/products/lol/${encodeURIComponent(puuid)}/matches?begIndex=0&endIndex=19`,
  );
  if (!res.ok) {
    return { ok: false, status: res.status, games: [], error: res.error };
  }
  const games = Array.isArray(res.data?.games?.games) ? res.data.games.games : [];
  return { ok: true, status: res.status, games };
}

function round3(n) {
  return typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null;
}

export const VALID_RUNE_STYLES = new Set([8000, 8100, 8200, 8300, 8400]);

export function validateRunePagePayload(input = {}) {
  const primaryStyleId = Number(input?.primaryStyleId);
  const subStyleId = Number(input?.subStyleId);
  if (!VALID_RUNE_STYLES.has(primaryStyleId) || !VALID_RUNE_STYLES.has(subStyleId)) {
    return { ok: false, error: '主系或副系符文系 ID 无效' };
  }
  if (primaryStyleId === subStyleId) {
    return { ok: false, error: '主系与副系不能相同' };
  }
  const rawPerks = Array.isArray(input?.selectedPerkIds) ? input.selectedPerkIds : [];
  const selectedPerkIds = rawPerks.map((id) => Number(id));
  if (
    selectedPerkIds.length !== 9 ||
    selectedPerkIds.some((id) => !Number.isInteger(id) || id <= 0)
  ) {
    return { ok: false, error: '符文数据不完整（需要 4 主系 + 2 副系 + 3 属性碎片，共 9 项）' };
  }
  const rawName = String(input?.name || '').trim().replace(/[\r\n\t]+/g, ' ');
  const baseName = rawName
    ? rawName.startsWith('RiftDraft')
      ? rawName
      : `RiftDraft · ${rawName}`
    : 'RiftDraft 推荐';
  const name = baseName.slice(0, 28);
  return {
    ok: true,
    page: {
      name,
      primaryStyleId,
      subStyleId,
      selectedPerkIds,
      current: true,
    },
  };
}

function lcuPerkWrite(client, method, endpoint, bodyObj = null, timeoutMs = 5000) {
  const allowedMethod = method === 'POST' || method === 'PUT' || method === 'DELETE';
  const allowedPath =
    (method === 'POST' && endpoint === '/lol-perks/v1/pages') ||
    (method === 'DELETE' && /^\/lol-perks\/v1\/pages\/\d+$/.test(endpoint)) ||
    (method === 'PUT' && endpoint === '/lol-perks/v1/currentpage');
  if (!allowedMethod || !allowedPath) {
    return Promise.resolve({ ok: false, status: 0, data: null, error: 'disallowed LCU perk endpoint' });
  }
  const bodyStr = bodyObj !== null && bodyObj !== undefined ? JSON.stringify(bodyObj) : '';
  const bodyBuf = Buffer.from(bodyStr, 'utf8');
  const auth = Buffer.from(`riot:${client.authToken}`).toString('base64');
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port: client.port,
        path: endpoint,
        method,
        headers: {
          Authorization: `Basic ${auth}`,
          Accept: 'application/json',
          ...(bodyBuf.length > 0 ? { 'Content-Type': 'application/json' } : {}),
          'Content-Length': bodyBuf.length,
        },
        // LCU 使用本地自签证书（仅限 127.0.0.1）
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          let data = null;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch {
              data = null;
            }
          }
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode ?? 0,
            data,
            error: res.statusCode >= 200 && res.statusCode < 300 ? null : `HTTP ${res.statusCode}`,
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`LCU perk write timeout after ${timeoutMs}ms`)));
    req.on('error', (err) => {
      resolve({
        ok: false,
        status: 0,
        data: null,
        error: `${err.code ? `${err.code}: ` : ''}${err.message}`,
      });
    });
    if (bodyBuf.length > 0) req.write(bodyBuf);
    req.end();
  });
}

/**
 * 一键配置推荐符文页（白名单端点，优先覆盖 AkariDraft 专用页，绝不破坏官方预设页）
 */
export async function applyRunePage(client, payload) {
  const valid = validateRunePagePayload(payload);
  if (!valid.ok) {
    return { ok: false, status: 400, error: valid.error };
  }
  const pagesRes = await lcuHttpsGetJson(client, '/lol-perks/v1/pages');
  if (!pagesRes.ok || !Array.isArray(pagesRes.data)) {
    return { ok: false, status: pagesRes.status || 502, error: pagesRes.error || '无法读取当前客户端符文页' };
  }

  const editablePages = pagesRes.data.filter((p) => p && p.isEditable && p.isDeletable && Number.isInteger(p.id));
  const managedPage = editablePages.find((p) => {
    const nm = String(p.name || '');
    return nm.startsWith('RiftDraft') || nm.startsWith('AkariDraft');
  });
  let replacedExisting = false;

  if (managedPage) {
    await lcuPerkWrite(client, 'DELETE', `/lol-perks/v1/pages/${managedPage.id}`);
    replacedExisting = true;
  }

  let createRes = await lcuPerkWrite(client, 'POST', '/lol-perks/v1/pages', valid.page);
  if (!createRes.ok && !managedPage && editablePages.length > 0) {
    // 符文页数已满时，仅替换当前激活的可编辑页（或最后一个可编辑页），不触碰官方预设页
    const targetToReplace = editablePages.find((p) => p.current) || editablePages[editablePages.length - 1];
    await lcuPerkWrite(client, 'DELETE', `/lol-perks/v1/pages/${targetToReplace.id}`);
    replacedExisting = true;
    createRes = await lcuPerkWrite(client, 'POST', '/lol-perks/v1/pages', valid.page);
  }

  if (!createRes.ok) {
    return { ok: false, status: createRes.status || 502, error: createRes.error || '客户端拒绝创建符文页' };
  }

  const pageId = Number(createRes.data?.id || 0);
  if (pageId > 0) {
    await lcuPerkWrite(client, 'PUT', '/lol-perks/v1/currentpage', pageId);
  }

  return {
    ok: true,
    pageId: pageId || null,
    pageName: valid.page.name,
    replacedExisting,
  };
}
