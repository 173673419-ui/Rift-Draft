#!/usr/bin/env node
/**
 * akari-draft 第 0 步：只读探测脚本
 *
 * - 零外部依赖，仅使用 Node.js 24 内置模块
 * - 严格只读：所有 HTTP 请求强制硬编码为 GET
 * - 不会打印或保存任何 token、authToken、accessToken 或个人隐私信息
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const BUILTIN_TENCENT_SGP_SERVERS = {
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

const KEY_CHALLENGE_METRICS = [
  'laningPhaseGoldExpAdvantage',
  'earlyLaningPhaseGoldExpAdvantage',
  'maxCsAdvantageOnLaneOpponent',
  'teamDamagePercentage',
  'killParticipation',
  'damagePerMinute',
  'visionScorePerMinute',
  'soloKills',
  'kda',
];

const QUEUES_TO_PROBE = [
  { tag: 'q_420', queueId: 420, label: '单双排 (420)' },
  { tag: 'q_440', queueId: 440, label: '灵活排位 (440)' },
];

const DEFAULT_PAGE_SIZE = 100;
const REQUEST_TIMEOUT_MS = 15000;

function printUsage() {
  console.log(`用法: node probe.mjs [选项]

选项:
  -h, --help             显示帮助信息并退出
  --lockfile <path>      手动指定 lockfile 文件路径
  --sgp-server <id>      手动指定 SGP 节点 ID（例如 TENCENT_HN1）
  --max-games <n>        每种排位队列最多扫描局数（默认 1000，每页 100）
  --delay-ms <n>         SGP 连续分页请求间隔毫秒数（默认 600）
  --out <path>           输出脱敏报告路径（默认 probe-report.json）
  --self-test            运行内置单元测试（无需启动 LOL 客户端）
`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toIsoSafe(timestampMs) {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return null;
  }
  const d = new Date(timestampMs);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * 参照 LeagueAkari src/main/shards/league-client-ux/ux-command-line-parser.ts
 */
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

/**
 * 解析 lockfile: name:pid:port:password:protocol
 */
export function parseLockfileContent(content) {
  if (typeof content !== 'string') {
    return null;
  }
  const trimmed = content.trim();
  if (!trimmed) {
    return null;
  }
  const parts = trimmed.split(':');
  if (parts.length < 5) {
    return null;
  }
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

/**
 * 参照 LeagueAkari src/shared/utils/sgp.ts
 */
export function getSgpServerId(region, rsoPlatformId) {
  const r = (region || '').toUpperCase();
  const p = (rsoPlatformId || '').toUpperCase();

  if (!r) {
    return '';
  }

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

function getSgpSubId(sgpServerId, fallbackPlatformId) {
  if (sgpServerId.startsWith('TENCENT_')) {
    return sgpServerId.slice('TENCENT_'.length);
  }
  return (fallbackPlatformId || sgpServerId || '').toUpperCase();
}

/**
 * 仅解码 JWT payload 用于检查非敏感元数据，不校验签名、不暴露原始 token
 */
export function decodeJwtPayload(token) {
  if (typeof token !== 'string') {
    return null;
  }
  const parts = token.split('.');
  if (parts.length < 2) {
    return null;
  }
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const json = Buffer.from(padded, 'base64').toString('utf8');
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function extractSafeJwtMeta(token) {
  const payload = decodeJwtPayload(token);
  if (!payload) {
    return null;
  }
  const meta = {
    iss: typeof payload.iss === 'string' ? payload.iss : null,
    iatIso: typeof payload.iat === 'number' ? toIsoSafe(payload.iat * 1000) : null,
    expIso: typeof payload.exp === 'number' ? toIsoSafe(payload.exp * 1000) : null,
    datRegion: typeof payload.dat?.r === 'string' ? payload.dat.r : null,
    datPlatform: typeof payload.dat?.p === 'string' ? payload.dat.p : null,
    cpid: typeof payload.cpid === 'string' ? payload.cpid : null,
    hasSub: typeof payload.sub === 'string' && payload.sub.length > 0,
  };
  return meta;
}

/**
 * 递归脱敏 SUMMARY 样本：保留 queueId / platformId / gameVersion / gameDuration / teamPosition / challenges
 */
export function sanitizeGameSample(sample, selfPuuid) {
  const puuidMap = new Map();
  let nextPlayerIdx = 1;

  function maskPuuid(value) {
    if (typeof value !== 'string' || !value) {
      return value;
    }
    if (selfPuuid && value === selfPuuid) {
      return '<SELF_PUUID>';
    }
    if (!puuidMap.has(value)) {
      puuidMap.set(value, `<PLAYER_${nextPlayerIdx++}_PUUID>`);
    }
    return puuidMap.get(value);
  }

  function walk(node, keyName, parentKey) {
    if (node === null || node === undefined) {
      return node;
    }
    if (Array.isArray(node)) {
      if (parentKey === 'metadata' && keyName === 'participants') {
        return node.map((v) => (typeof v === 'string' ? maskPuuid(v) : v));
      }
      return node.map((item) => walk(item, keyName, parentKey));
    }
    if (typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        if (k === 'puuid') {
          out[k] = maskPuuid(v);
        } else if (
          k === 'riotIdGameName' ||
          k === 'riotIdTagline' ||
          k === 'summonerName' ||
          k === 'gameName' ||
          k === 'tagLine'
        ) {
          out[k] = '<REDACTED>';
        } else if (k === 'summonerId' || k === 'accountId') {
          out[k] = '<REDACTED_ID>';
        } else if (
          k === 'accessToken' ||
          k === 'authToken' ||
          k === 'leagueSessionToken' ||
          k === 'token'
        ) {
          out[k] = '<REDACTED_TOKEN>';
        } else {
          out[k] = walk(v, k, keyName);
        }
      }
      return out;
    }
    return node;
  }

  return walk(sample, '', '');
}

/**
 * 统计单个队列的字段覆盖率与分布
 */
export function computeQueueStats(games, selfPuuid) {
  const queueIdDistribution = {};
  const teamPositionDistribution = {};
  const metricPresentCounts = Object.fromEntries(KEY_CHALLENGE_METRICS.map((m) => [m, 0]));

  let newestGameCreation = null;
  let oldestGameCreation = null;
  let remakeCount = 0;
  let nonRemakeCount = 0;
  let selfFoundCount = 0;

  for (const game of games) {
    const json = game?.json;
    if (!json || typeof json !== 'object') {
      continue;
    }

    const qid = String(json.queueId ?? 'unknown');
    queueIdDistribution[qid] = (queueIdDistribution[qid] || 0) + 1;

    if (typeof json.gameCreation === 'number' && Number.isFinite(json.gameCreation)) {
      if (newestGameCreation === null || json.gameCreation > newestGameCreation) {
        newestGameCreation = json.gameCreation;
      }
      if (oldestGameCreation === null || json.gameCreation < oldestGameCreation) {
        oldestGameCreation = json.gameCreation;
      }
    }

    const participants = Array.isArray(json.participants) ? json.participants : [];
    const selfParticipant = selfPuuid
      ? participants.find((p) => p && p.puuid === selfPuuid)
      : null;

    if (!selfParticipant) {
      continue;
    }
    selfFoundCount++;

    const isRemake = Boolean(selfParticipant.gameEndedInEarlySurrender);
    if (isRemake) {
      remakeCount++;
      continue;
    }
    nonRemakeCount++;

    const pos = selfParticipant.teamPosition || selfParticipant.individualPosition || 'UNKNOWN';
    teamPositionDistribution[pos] = (teamPositionDistribution[pos] || 0) + 1;

    const challenges =
      selfParticipant.challenges && typeof selfParticipant.challenges === 'object'
        ? selfParticipant.challenges
        : {};

    for (const metric of KEY_CHALLENGE_METRICS) {
      const value = challenges[metric];
      if (typeof value === 'number' && Number.isFinite(value)) {
        metricPresentCounts[metric]++;
      }
    }
  }

  const challengesCoverage = {};
  for (const metric of KEY_CHALLENGE_METRICS) {
    const count = metricPresentCounts[metric];
    const pct = nonRemakeCount > 0 ? Math.round((count / nonRemakeCount) * 1000) / 10 : 0;
    challengesCoverage[metric] = { count, total: nonRemakeCount, pct };
  }

  return {
    newestGameDate: toIsoSafe(newestGameCreation),
    oldestGameDate: toIsoSafe(oldestGameCreation),
    queueIdDistribution,
    selfFoundCount,
    remakeCount,
    nonRemakeCount,
    teamPositionDistribution,
    challengesCoverage,
  };
}

/**
 * 严格只读 HTTPS GET 请求
 * 仅对本地 LCU (127.0.0.1) 允许关闭自签名证书校验
 */
function httpsGetJson(urlString, { headers = {}, allowSelfSigned = false, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const url = new URL(urlString);
    const isLocalLcu = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
    const rejectUnauthorized = allowSelfSigned && isLocalLcu ? false : true;

    const req = https.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers,
        rejectUnauthorized,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          let parseError = null;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch (err) {
              parseError = err.message;
            }
          }
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode ?? 0,
            data,
            rawLength: text.length,
            parseError,
            error: null,
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Request timeout after ${timeoutMs}ms`));
    });

    req.on('error', (err) => {
      resolve({
        ok: false,
        status: 0,
        data: null,
        rawLength: 0,
        parseError: null,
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

async function queryLeagueClientProcesses() {
  const script =
    "Get-CimInstance -ClassName Win32_Process -Filter \"Name='LeagueClientUx.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";
  try {
    const out = await runPowerShell(script);
    if (!out) {
      return { processes: [], error: null };
    }
    const parsed = JSON.parse(out);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return { processes: list, error: null };
  } catch (err) {
    return { processes: [], error: err.message };
  }
}

async function queryTencentInstallPath() {
  try {
    const out = await runPowerShell(
      "Get-ItemPropertyValue -Path 'HKCU:\\Software\\Tencent\\LOL' -Name 'InstallPath'",
    );
    return { installPath: out || null, error: null };
  } catch (err) {
    return { installPath: null, error: err.message };
  }
}

async function discoverClient(manualLockfile) {
  const result = {
    found: false,
    method: null,
    port: null,
    authToken: null,
    pid: null,
    region: '',
    rsoPlatformId: '',
    hints: [],
    processQuery: null,
    lockfileAttempted: [],
  };

  if (manualLockfile) {
    result.lockfileAttempted.push(manualLockfile);
    try {
      const content = fs.readFileSync(manualLockfile, 'utf8');
      const parsed = parseLockfileContent(content);
      if (parsed) {
        return {
          ...result,
          found: true,
          method: 'manual_lockfile',
          port: parsed.port,
          authToken: parsed.authToken,
          pid: parsed.pid,
        };
      }
      result.hints.push(`指定的 lockfile 内容无法解析: ${manualLockfile}`);
    } catch (err) {
      result.hints.push(`无法读取指定的 lockfile (${manualLockfile}): ${err.message}`);
    }
  }

  // 主方式：读取 LeagueClientUx.exe 命令行参数
  const procRes = await queryLeagueClientProcesses();
  result.processQuery = {
    count: procRes.processes.length,
    hasCommandLine: procRes.processes.some((p) => typeof p?.CommandLine === 'string' && p.CommandLine.length > 0),
    error: procRes.error,
  };

  for (const proc of procRes.processes) {
    const parsed = parseUxCommandLine(proc?.CommandLine || '');
    if (parsed) {
      return {
        ...result,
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

  if (procRes.processes.length > 0 && !result.processQuery.hasCommandLine) {
    result.hints.push(
      '检测到 LeagueClientUx.exe 正在运行，但无法读取命令行参数（很可能是由 WeGame 以管理员权限启动）。正在尝试 lockfile 兜底。',
    );
  }

  // 兜底方式：从注册表 HKCU\Software\Tencent\LOL 找 lockfile
  const regRes = await queryTencentInstallPath();
  const candidates = [];
  if (regRes.installPath) {
    const base = regRes.installPath.trim();
    candidates.push(
      path.join(base, 'LeagueClient', 'lockfile'),
      path.join(base, 'lockfile'),
      path.join(base, 'WeGameApps', '英雄联盟', 'LeagueClient', 'lockfile'),
      path.join(base, '英雄联盟', 'LeagueClient', 'lockfile'),
    );
  } else {
    result.hints.push('未在注册表 HKCU\\Software\\Tencent\\LOL 找到 InstallPath。');
  }

  for (const candidate of candidates) {
    result.lockfileAttempted.push(candidate);
    if (!fs.existsSync(candidate)) {
      continue;
    }
    try {
      const content = fs.readFileSync(candidate, 'utf8');
      const parsed = parseLockfileContent(content);
      if (parsed) {
        return {
          ...result,
          found: true,
          method: 'registry_lockfile',
          port: parsed.port,
          authToken: parsed.authToken,
          pid: parsed.pid,
        };
      }
      result.hints.push(`找到 lockfile 但内容无法解析: ${candidate}`);
    } catch (err) {
      result.hints.push(`读取 lockfile 失败 (${candidate}): ${err.message}`);
    }
  }

  return result;
}

function lcuGet(client, endpoint) {
  const basic = Buffer.from(`riot:${client.authToken}`, 'utf8').toString('base64');
  return httpsGetJson(`https://127.0.0.1:${client.port}${endpoint}`, {
    headers: {
      Authorization: `Basic ${basic}`,
      Accept: 'application/json',
    },
    allowSelfSigned: true,
  });
}

function sgpGet(baseUrl, pathAndQuery, accessToken) {
  return httpsGetJson(`${baseUrl}${pathAndQuery}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
    allowSelfSigned: false,
  });
}

function inferRegionAndPlatformFromFallbacks({ initialRegion, initialPlatform, regionLocale, rsoAuth, loginSession, jwtMeta }) {
  let region = initialRegion || '';
  let rsoPlatformId = initialPlatform || '';
  const sources = [];

  if (region) {
    sources.push('command_line:region');
  }
  if (rsoPlatformId) {
    sources.push('command_line:rsoPlatformId');
  }

  if (!region && typeof regionLocale?.region === 'string' && regionLocale.region) {
    region = regionLocale.region;
    sources.push('lcu:/riotclient/region-locale');
  }

  if (!rsoPlatformId && typeof rsoAuth?.country === 'string' && rsoAuth.country) {
    // 仅作记录，不把国家码当 platformId
  }

  if (!region && typeof rsoAuth?.region === 'string' && rsoAuth.region) {
    region = rsoAuth.region;
    sources.push('lcu:/lol-rso-auth/v1/authorization');
  }

  if (!rsoPlatformId && typeof rsoAuth?.platformId === 'string' && rsoAuth.platformId) {
    rsoPlatformId = rsoAuth.platformId;
    sources.push('lcu:/lol-rso-auth/v1/authorization');
  }

  if (!region && typeof loginSession?.region === 'string' && loginSession.region) {
    region = loginSession.region;
    sources.push('lcu:/lol-login/v1/session');
  }

  if (!rsoPlatformId && typeof loginSession?.platformId === 'string' && loginSession.platformId) {
    rsoPlatformId = loginSession.platformId;
    sources.push('lcu:/lol-login/v1/session');
  }

  if (!rsoPlatformId && typeof jwtMeta?.cpid === 'string' && jwtMeta.cpid) {
    rsoPlatformId = jwtMeta.cpid;
    sources.push('jwt:cpid');
  }

  if (!rsoPlatformId && typeof jwtMeta?.datPlatform === 'string' && jwtMeta.datPlatform) {
    rsoPlatformId = jwtMeta.datPlatform;
    sources.push('jwt:dat.p');
  }

  if (!region && typeof jwtMeta?.datRegion === 'string' && jwtMeta.datRegion) {
    region = jwtMeta.datRegion;
    sources.push('jwt:dat.r');
  }

  return { region, rsoPlatformId, sources };
}

async function probeSgpQueue({ baseUrl, puuid, accessToken, tag, maxGames, delayMs }) {
  const games = [];
  const statuses = [];
  let pagesFetched = 0;
  let stopReason = 'exhausted';
  let lastError = null;

  for (let startIndex = 0; startIndex < maxGames; startIndex += DEFAULT_PAGE_SIZE) {
    const count = Math.min(DEFAULT_PAGE_SIZE, maxGames - startIndex);
    const qs = new URLSearchParams({
      startIndex: String(startIndex),
      count: String(count),
      tag,
    });
    const endpoint = `/match-history-query/v1/products/lol/player/${encodeURIComponent(puuid)}/SUMMARY?${qs.toString()}`;

    if (pagesFetched > 0 && delayMs > 0) {
      await sleep(delayMs);
    }

    const res = await sgpGet(baseUrl, endpoint, accessToken);
    pagesFetched++;
    statuses.push(res.status);

    if (!res.ok) {
      stopReason = res.status === 0 ? 'network_error' : 'http_error';
      lastError = res.error || `HTTP ${res.status}`;
      break;
    }

    const pageGames = Array.isArray(res.data?.games) ? res.data.games : [];
    games.push(...pageGames);

    if (pageGames.length === 0 || pageGames.length < count) {
      stopReason = 'exhausted';
      break;
    }

    if (games.length >= maxGames) {
      stopReason = 'reached_max';
      break;
    }
  }

  const stats = computeQueueStats(games, puuid);
  const sampleCandidate =
    games.find((g) => {
      const ps = g?.json?.participants;
      if (!Array.isArray(ps)) return false;
      const self = ps.find((p) => p && p.puuid === puuid);
      return self && !self.gameEndedInEarlySurrender;
    }) ||
    games[0] ||
    null;

  return {
    report: {
      tag,
      totalGames: games.length,
      pagesFetched,
      statuses,
      stopReason,
      lastError,
      ...stats,
    },
    sampleCandidate,
  };
}

function formatSummaryLine(name, status, detail) {
  return `| ${name.padEnd(20, ' ')} | ${status.padEnd(8, ' ')} | ${detail}`;
}

function printSummaryTable(report) {
  console.log('\n================ akari-draft 只读探测结果 ================');
  console.log(formatSummaryLine('检查项', '状态', '详情'));
  console.log('-'.repeat(78));

  const disc = report.discovery;
  console.log(
    formatSummaryLine(
      '客户端连接',
      disc.found ? 'OK' : 'FAIL',
      disc.found
        ? `方式=${disc.method}, port=${disc.port}, pid=${disc.pid ?? 'unknown'}`
        : `未找到客户端（${disc.hints.join('；') || '请确认已登录国服 LOL 客户端'}）`,
    ),
  );

  if (report.lcu) {
    const s = report.lcu.currentSummoner;
    console.log(
      formatSummaryLine(
        'current-summoner',
        s.ok ? 'OK' : 'FAIL',
        s.ok ? `level=${s.summonerLevel}, puuid已获取(已脱敏)` : `status=${s.status} ${s.error || ''}`,
      ),
    );

    const cs = report.lcu.champSelect;
    const csLabel = cs.status === 'in_champ_select' ? 'OK' : cs.status === 'not_in_champ_select' ? 'SKIP' : 'FAIL';
    console.log(
      formatSummaryLine(
        'champ-select',
        csLabel,
        cs.status === 'in_champ_select'
          ? `phase=${cs.phase}, myTeam=${cs.myTeamSize}, theirTeam=${cs.theirTeamSize}, pos=${cs.assignedPosition || 'none'}`
          : cs.status === 'not_in_champ_select'
            ? '当前不在选人界面（正常）'
            : `status=${cs.httpStatus} ${cs.error || ''}`,
      ),
    );

    const m = report.lcu.mastery;
    console.log(
      formatSummaryLine(
        'champion-mastery',
        m.ok ? 'OK' : 'FAIL',
        m.ok ? `共 ${m.totalCount} 个英雄` : `status=${m.status} ${m.error || ''}`,
      ),
    );

    const mh = report.lcu.matchHistory;
    console.log(
      formatSummaryLine(
        'LCU 近期战绩',
        mh.ok ? 'OK' : 'FAIL',
        mh.ok
          ? `返回 ${mh.gameCount} 局 (${mh.endpointUsed})`
          : `status=${mh.status} ${mh.error || ''}`,
      ),
    );

    const ent = report.lcu.entitlements;
    console.log(
      formatSummaryLine(
        'entitlements token',
        ent.hasAccessToken ? 'OK' : 'FAIL',
        ent.hasAccessToken
          ? `已获取(已脱敏), exp=${ent.jwtMeta?.expIso || 'unknown'}`
          : `status=${ent.status} ${ent.error || '缺少 accessToken'}`,
      ),
    );

    const ls = report.lcu.leagueSessionToken;
    console.log(
      formatSummaryLine(
        'league-session-token',
        ls.hasToken ? 'OK' : 'FAIL',
        ls.hasToken ? '已获取(已脱敏)' : `status=${ls.status} ${ls.error || '缺少 token'}`,
      ),
    );
  }

  if (report.sgp) {
    console.log(
      formatSummaryLine(
        'SGP 节点解析',
        report.sgp.baseUrl ? 'OK' : 'FAIL',
        `serverId=${report.sgp.sgpServerId || 'unknown'}, baseUrl=${report.sgp.baseUrl || '未匹配'}`,
      ),
    );

    if (report.sgp.queues) {
      for (const q of QUEUES_TO_PROBE) {
        const qr = report.sgp.queues[q.tag];
        if (!qr) continue;
        const ok = qr.stopReason === 'exhausted' || qr.stopReason === 'reached_max';
        const detail = ok
          ? `${qr.totalGames} 局 / ${qr.pagesFetched} 页 (${qr.stopReason}), 最早=${qr.oldestGameDate?.slice(0, 10) || 'N/A'}`
          : `失败(${qr.stopReason}): ${qr.lastError || ''}`;
        console.log(formatSummaryLine(`SGP ${q.label}`, ok ? 'OK' : 'FAIL', detail));
      }
    }

    if (report.sgp.unfilteredSanityCheck) {
      const uc = report.sgp.unfilteredSanityCheck;
      console.log(
        formatSummaryLine(
          'SGP 无过滤对照',
          uc.ok ? 'OK' : 'FAIL',
          uc.ok ? `返回 ${uc.gameCount} 局` : `status=${uc.status} ${uc.error || ''}`,
        ),
      );
    }
  }

  console.log('==========================================================');
}

function saveReport(outPath, report) {
  const absPath = path.resolve(outPath);
  fs.writeFileSync(absPath, JSON.stringify(report, null, 2), 'utf8');
  return absPath;
}

function runSelfTest() {
  // 1. 命令行解析（包括 --rso_platform_id 和 --rso-platform-id 两种写法）
  const cmd1 = parseUxCommandLine(
    '"LeagueClientUx.exe" --app-port=54321 --remoting-auth-token=AbC_12-3 --app-pid=9876 --region=TENCENT --rso_platform_id=HN1',
  );
  assert.deepEqual(cmd1, {
    port: 54321,
    authToken: 'AbC_12-3',
    pid: 9876,
    rsoPlatformId: 'HN1',
    region: 'TENCENT',
  });

  const cmd2 = parseUxCommandLine('--app-port=12345 --remoting-auth-token=tok99 --rso-platform-id=BGP2 --region=TENCENT');
  assert.equal(cmd2.rsoPlatformId, 'BGP2');
  assert.equal(cmd2.pid, null);
  assert.equal(parseUxCommandLine('no args here'), null);

  // 2. lockfile 解析
  const lf = parseLockfileContent('LeagueClient:4321:55555:my-secret_tok:https\r\n');
  assert.deepEqual(lf, {
    name: 'LeagueClient',
    pid: 4321,
    port: 55555,
    authToken: 'my-secret_tok',
    protocol: 'https',
    region: '',
    rsoPlatformId: '',
  });
  assert.equal(parseLockfileContent('bad:data'), null);

  // 3. getSgpServerId
  assert.equal(getSgpServerId('TENCENT', 'HN1'), 'TENCENT_HN1');
  assert.equal(getSgpServerId('tencent', 'bgp2'), 'TENCENT_BGP2');
  assert.equal(getSgpServerId('NA', ''), 'NA1');
  assert.equal(getSgpServerId('', 'HN1'), '');
  assert.equal(getSgpSubId('TENCENT_HN1', ''), 'HN1');

  // 4. JWT payload 解码（仅非敏感字段）
  const fakePayload = Buffer.from(
    JSON.stringify({ iss: 'https://auth.example', iat: 1700000000, exp: 1700003600, dat: { r: 'TENCENT', p: 'HN1' }, sub: 'secret-sub' }),
  )
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const meta = extractSafeJwtMeta(`hdr.${fakePayload}.sig`);
  assert.equal(meta.iss, 'https://auth.example');
  assert.equal(meta.datRegion, 'TENCENT');
  assert.equal(meta.datPlatform, 'HN1');
  assert.equal(meta.hasSub, true);
  assert.equal('sub' in meta, false);

  // 5. 隐私脱敏
  const rawSample = {
    metadata: {
      data_version: '2',
      match_id: 'HN1_12345',
      participants: ['self-id', 'other-id'],
    },
    json: {
      platformId: 'HN1',
      queueId: 420,
      gameVersion: '16.24.1',
      gameDuration: 1800,
      accessToken: 'SHOULD_NOT_LEAK',
      participants: [
        {
          puuid: 'self-id',
          riotIdGameName: 'Alice',
          riotIdTagline: '0001',
          summonerName: 'Alice',
          summonerId: 'sum-1',
          accountId: 'acc-1',
          teamPosition: 'MIDDLE',
          gameEndedInEarlySurrender: false,
          challenges: { laningPhaseGoldExpAdvantage: 420, kda: 4.5 },
        },
        {
          puuid: 'other-id',
          riotIdGameName: 'Bob',
          riotIdTagline: '0002',
          teamPosition: 'JUNGLE',
          gameEndedInEarlySurrender: false,
          challenges: { kda: 2.1 },
        },
      ],
    },
  };
  const sanitized = sanitizeGameSample(rawSample, 'self-id');
  const serialized = JSON.stringify(sanitized);
  assert.equal(serialized.includes('self-id'), false);
  assert.equal(serialized.includes('other-id'), false);
  assert.equal(serialized.includes('Alice'), false);
  assert.equal(serialized.includes('Bob'), false);
  assert.equal(serialized.includes('SHOULD_NOT_LEAK'), false);
  assert.equal(sanitized.metadata.participants[0], '<SELF_PUUID>');
  assert.equal(sanitized.metadata.participants[1], '<PLAYER_1_PUUID>');
  assert.equal(sanitized.json.platformId, 'HN1');
  assert.equal(sanitized.json.queueId, 420);
  assert.equal(sanitized.json.participants[0].teamPosition, 'MIDDLE');
  assert.equal(sanitized.json.participants[0].challenges.laningPhaseGoldExpAdvantage, 420);

  // 6. challenges 字段覆盖率计算
  const stats = computeQueueStats(
    [
      rawSample,
      {
        json: {
          queueId: 420,
          gameCreation: 1700000000000,
          participants: [
            {
              puuid: 'self-id',
              teamPosition: 'MIDDLE',
              gameEndedInEarlySurrender: true,
              challenges: { kda: 0 },
            },
          ],
        },
      },
      {
        json: {
          queueId: 420,
          gameCreation: 1700005000000,
          participants: [
            {
              puuid: 'self-id',
              teamPosition: 'TOP',
              gameEndedInEarlySurrender: false,
              challenges: { kda: 3.0 },
            },
          ],
        },
      },
    ],
    'self-id',
  );
  assert.equal(stats.remakeCount, 1);
  assert.equal(stats.nonRemakeCount, 2);
  assert.deepEqual(stats.teamPositionDistribution, { MIDDLE: 1, TOP: 1 });
  assert.deepEqual(stats.challengesCoverage.laningPhaseGoldExpAdvantage, {
    count: 1,
    total: 2,
    pct: 50,
  });
  assert.deepEqual(stats.challengesCoverage.kda, {
    count: 2,
    total: 2,
    pct: 100,
  });

  console.log('self-test OK: 命令行解析、lockfile、SGP 节点、JWT 元数据、脱敏与覆盖率统计全部通过。');
}

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h', default: false },
      lockfile: { type: 'string' },
      'sgp-server': { type: 'string' },
      'max-games': { type: 'string', default: '1000' },
      'delay-ms': { type: 'string', default: '600' },
      out: { type: 'string', default: 'probe-report.json' },
      'self-test': { type: 'boolean', default: false },
    },
    strict: true,
  });

  if (values.help) {
    printUsage();
    return;
  }

  if (values['self-test']) {
    runSelfTest();
    return;
  }

  const maxGames = Number(values['max-games']);
  const delayMs = Number(values['delay-ms']);
  if (!Number.isInteger(maxGames) || maxGames <= 0) {
    throw new Error('--max-games 必须是正整数');
  }
  if (!Number.isInteger(delayMs) || delayMs < 0) {
    throw new Error('--delay-ms 必须是非负整数');
  }

  const report = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    config: {
      maxGames,
      pageSize: DEFAULT_PAGE_SIZE,
      delayMs,
      sgpServerOverride: values['sgp-server'] || null,
    },
    discovery: null,
    lcu: null,
    sgp: null,
    sanitizedSummarySample: null,
  };

  console.log('正在探测本地英雄联盟客户端...');
  const client = await discoverClient(values.lockfile);
  report.discovery = {
    found: client.found,
    method: client.method,
    port: client.port,
    pid: client.pid,
    region: client.region || null,
    rsoPlatformId: client.rsoPlatformId || null,
    hints: client.hints,
    processQuery: client.processQuery,
    lockfileAttempted: client.lockfileAttempted,
  };

  if (!client.found) {
    printSummaryTable(report);
    const saved = saveReport(values.out, report);
    console.error('\n未连接到国服 LOL 客户端。请先启动并登录到客户端大厅后重试。');
    console.error('如果客户端由 WeGame 以管理员权限启动，可尝试用管理员终端运行本脚本，或使用 --lockfile <路径>。');
    console.error(`诊断报告已保存: ${saved}`);
    process.exitCode = 1;
    return;
  }

  // LCU 只读探测
  const summonerRes = await lcuGet(client, '/lol-summoner/v1/current-summoner');
  const puuid = summonerRes.ok && typeof summonerRes.data?.puuid === 'string' ? summonerRes.data.puuid : null;

  const champSelectRes = await lcuGet(client, '/lol-champ-select/v1/session');
  let champSelectReport;
  if (champSelectRes.ok && champSelectRes.data) {
    const cs = champSelectRes.data;
    const localPlayer = Array.isArray(cs.myTeam)
      ? cs.myTeam.find((p) => p && p.cellId === cs.localPlayerCellId)
      : null;
    const bansCount =
      (Array.isArray(cs.bans?.myTeamBans) ? cs.bans.myTeamBans.length : 0) +
      (Array.isArray(cs.bans?.theirTeamBans) ? cs.bans.theirTeamBans.length : 0);
    champSelectReport = {
      status: 'in_champ_select',
      httpStatus: champSelectRes.status,
      phase: cs.timer?.phase || null,
      myTeamSize: Array.isArray(cs.myTeam) ? cs.myTeam.length : 0,
      theirTeamSize: Array.isArray(cs.theirTeam) ? cs.theirTeam.length : 0,
      bansCount,
      assignedPosition: localPlayer?.assignedPosition || null,
    };
  } else if (champSelectRes.status === 404) {
    champSelectReport = {
      status: 'not_in_champ_select',
      httpStatus: 404,
      error: null,
    };
  } else {
    champSelectReport = {
      status: 'error',
      httpStatus: champSelectRes.status,
      error: champSelectRes.error || `HTTP ${champSelectRes.status}`,
    };
  }

  let masteryReport = { ok: false, status: 0, totalCount: 0, top5: [], error: 'missing puuid' };
  if (puuid) {
    const masteryRes = await lcuGet(client, `/lol-champion-mastery/v1/${encodeURIComponent(puuid)}/champion-mastery`);
    if (masteryRes.ok && Array.isArray(masteryRes.data)) {
      const sorted = [...masteryRes.data].sort((a, b) => (b.championPoints || 0) - (a.championPoints || 0));
      masteryReport = {
        ok: true,
        status: masteryRes.status,
        totalCount: sorted.length,
        top5: sorted.slice(0, 5).map((m) => ({
          championId: m.championId,
          championLevel: m.championLevel,
          championPoints: m.championPoints,
          lastPlayTimeIso: toIsoSafe(m.lastPlayTime),
        })),
        error: null,
      };
    } else {
      masteryReport = {
        ok: false,
        status: masteryRes.status,
        totalCount: 0,
        top5: [],
        error: masteryRes.error || `HTTP ${masteryRes.status}`,
      };
    }
  }

  const lcuMhEndpoints = ['/lol-match-history/v1/products/lol/current-summoner/matches?begIndex=0&endIndex=19'];
  if (puuid) {
    lcuMhEndpoints.push(`/lol-match-history/v1/products/lol/${encodeURIComponent(puuid)}/matches?begIndex=0&endIndex=19`);
  }
  let lcuMhReport = { ok: false, status: 0, endpointUsed: null, gameCount: 0, newestGameDate: null, oldestGameDate: null, error: null };
  for (const ep of lcuMhEndpoints) {
    const res = await lcuGet(client, ep);
    if (res.ok) {
      const games = Array.isArray(res.data?.games?.games) ? res.data.games.games : [];
      const times = games.map((g) => g?.gameCreation).filter((t) => typeof t === 'number' && Number.isFinite(t));
      lcuMhReport = {
        ok: true,
        status: res.status,
        endpointUsed: ep.replace(puuid || '__NONE__', '<SELF_PUUID>'),
        gameCount: games.length,
        newestGameDate: times.length ? toIsoSafe(Math.max(...times)) : null,
        oldestGameDate: times.length ? toIsoSafe(Math.min(...times)) : null,
        error: null,
      };
      break;
    }
    lcuMhReport = {
      ok: false,
      status: res.status,
      endpointUsed: ep.replace(puuid || '__NONE__', '<SELF_PUUID>'),
      gameCount: 0,
      newestGameDate: null,
      oldestGameDate: null,
      error: res.error || `HTTP ${res.status}`,
    };
  }

  const entitlementsRes = await lcuGet(client, '/entitlements/v1/token');
  const accessToken =
    entitlementsRes.ok && typeof entitlementsRes.data?.accessToken === 'string'
      ? entitlementsRes.data.accessToken
      : null;
  const jwtMeta = accessToken ? extractSafeJwtMeta(accessToken) : null;

  const leagueSessionRes = await lcuGet(client, '/lol-league-session/v1/league-session-token');
  const hasLeagueSessionToken =
    leagueSessionRes.ok && typeof leagueSessionRes.data === 'string' && leagueSessionRes.data.length > 0;

  // 若命令行未提供 region / rsoPlatformId（如 lockfile 兜底），尝试只读回退
  let regionLocale = null;
  let rsoAuth = null;
  let loginSession = null;
  if (!client.region || !client.rsoPlatformId) {
    const rl = await lcuGet(client, '/riotclient/region-locale');
    if (rl.ok && rl.data) regionLocale = rl.data;
    const ra = await lcuGet(client, '/lol-rso-auth/v1/authorization');
    if (ra.ok && ra.data) rsoAuth = ra.data;
    const ls = await lcuGet(client, '/lol-login/v1/session');
    if (ls.ok && ls.data) loginSession = ls.data;
  }

  const resolvedRegion = inferRegionAndPlatformFromFallbacks({
    initialRegion: client.region,
    initialPlatform: client.rsoPlatformId,
    regionLocale,
    rsoAuth,
    loginSession,
    jwtMeta,
  });

  report.lcu = {
    currentSummoner: {
      ok: Boolean(puuid),
      status: summonerRes.status,
      summonerLevel: summonerRes.ok ? summonerRes.data?.summonerLevel ?? null : null,
      hasPuuid: Boolean(puuid),
      error: summonerRes.error || (summonerRes.ok ? null : `HTTP ${summonerRes.status}`),
    },
    regionResolution: resolvedRegion,
    champSelect: champSelectReport,
    mastery: masteryReport,
    matchHistory: lcuMhReport,
    entitlements: {
      ok: entitlementsRes.ok,
      status: entitlementsRes.status,
      hasAccessToken: Boolean(accessToken),
      jwtMeta,
      error: entitlementsRes.error || (entitlementsRes.ok ? null : `HTTP ${entitlementsRes.status}`),
    },
    leagueSessionToken: {
      ok: leagueSessionRes.ok,
      status: leagueSessionRes.status,
      hasToken: hasLeagueSessionToken,
      error: leagueSessionRes.error || (leagueSessionRes.ok ? null : `HTTP ${leagueSessionRes.status}`),
    },
  };

  // SGP 节点解析与分页探测
  const sgpServerId = values['sgp-server']
    ? values['sgp-server'].toUpperCase()
    : getSgpServerId(resolvedRegion.region, resolvedRegion.rsoPlatformId);
  const baseUrl = BUILTIN_TENCENT_SGP_SERVERS[sgpServerId] || null;

  report.sgp = {
    sgpServerId: sgpServerId || null,
    subId: sgpServerId ? getSgpSubId(sgpServerId, resolvedRegion.rsoPlatformId) : null,
    baseUrl,
    queues: {},
    unfilteredSanityCheck: null,
  };

  if (baseUrl && puuid && accessToken) {
    let rawSample = null;
    for (let i = 0; i < QUEUES_TO_PROBE.length; i++) {
      const q = QUEUES_TO_PROBE[i];
      if (i > 0 && delayMs > 0) {
        await sleep(delayMs);
      }
      console.log(`正在探测 SGP ${q.label} 分页（最多 ${maxGames} 局，间隔 ${delayMs}ms）...`);
      const { report: qReport, sampleCandidate } = await probeSgpQueue({
        baseUrl,
        puuid,
        accessToken,
        tag: q.tag,
        maxGames,
        delayMs,
      });
      report.sgp.queues[q.tag] = qReport;
      if (!rawSample && sampleCandidate) {
        rawSample = sampleCandidate;
      }
    }

    const q420 = report.sgp.queues.q_420;
    const q440 = report.sgp.queues.q_440;
    const bothEmptyOrFailed = (q420?.totalGames || 0) === 0 && (q440?.totalGames || 0) === 0;
    if (bothEmptyOrFailed) {
      if (delayMs > 0) {
        await sleep(delayMs);
      }
      console.log('两个排位队列均为 0 局或失败，正在执行 1 次无 tag 过滤对照请求...');
      const sanityRes = await sgpGet(
        baseUrl,
        `/match-history-query/v1/products/lol/player/${encodeURIComponent(puuid)}/SUMMARY?startIndex=0&count=20`,
        accessToken,
      );
      const sanityGames = sanityRes.ok && Array.isArray(sanityRes.data?.games) ? sanityRes.data.games : [];
      report.sgp.unfilteredSanityCheck = {
        ok: sanityRes.ok,
        status: sanityRes.status,
        gameCount: sanityGames.length,
        queueIdDistribution: computeQueueStats(sanityGames, puuid).queueIdDistribution,
        error: sanityRes.error || (sanityRes.ok ? null : `HTTP ${sanityRes.status}`),
      };
      if (!rawSample && sanityGames.length > 0) {
        rawSample = sanityGames[0];
      }
    }

    if (rawSample) {
      report.sanitizedSummarySample = sanitizeGameSample(rawSample, puuid);
    }
  } else {
    const reasons = [];
    if (!baseUrl) reasons.push(`未找到 SGP 节点地址 (serverId=${sgpServerId || 'empty'})`);
    if (!puuid) reasons.push('缺少 puuid');
    if (!accessToken) reasons.push('缺少 entitlements accessToken');
    report.sgp.skipReason = reasons.join('；');
  }

  printSummaryTable(report);
  const saved = saveReport(values.out, report);
  console.log(`\n脱敏报告已保存: ${saved}`);
}

main().catch((err) => {
  console.error('探测脚本异常退出:', err.message);
  process.exitCode = 1;
});
