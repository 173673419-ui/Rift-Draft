/**
 * 严格只读的 OP.GG 出装/符文/技能加点按需查询与本地元数据缓存
 * - 标准 TLS 校验，绝不禁用证书校验
 * - 零启动开销：仅当用户展开某个英雄的下拉面板时才发起请求
 */

import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';

export const OPGG_BASE_URL = 'https://lol-api-champion.op.gg';
export const OPGG_META_CACHE_FILENAME = 'opgg-meta-zh.json';
export const OPGG_META_TTL_MS = 24 * 60 * 60 * 1000;
export const OPGG_BUILD_TTL_MS = 30 * 60 * 1000;
export const OPGG_BUILD_CACHE_MAX = 60;

export const ROLE_TO_OPGG_POS = {
  0: 'top',
  1: 'jungle',
  2: 'mid',
  3: 'adc',
  4: 'support',
};

export const SUMMONER_SPELLS = {
  1: { name: '净化', key: 'SummonerBoost' },
  3: { name: '虚弱', key: 'SummonerExhaust' },
  4: { name: '闪现', key: 'SummonerFlash' },
  6: { name: '疾跑', key: 'SummonerHaste' },
  7: { name: '治疗', key: 'SummonerHeal' },
  11: { name: '惩戒', key: 'SummonerSmite' },
  12: { name: '传送', key: 'SummonerTeleport' },
  14: { name: '引燃', key: 'SummonerDot' },
  21: { name: '屏障', key: 'SummonerBarrier' },
};

const REQUEST_TIMEOUT_MS = 12000;

function round1(n) {
  return Math.round(Number(n || 0) * 10) / 10;
}

function calcWinratePct(win, play) {
  const p = Number(play || 0);
  if (p <= 0) return 0;
  return round1((Number(win || 0) / p) * 100);
}

function httpsGetJson(urlString, timeoutMs = REQUEST_TIMEOUT_MS) {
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
          Accept: 'application/json',
          'User-Agent': 'akari-draft/0.3',
        },
        rejectUnauthorized: true,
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
      req.destroy(new Error(`OP.GG request timeout after ${timeoutMs}ms`));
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

function indexMetaList(list) {
  const out = {};
  for (const item of list || []) {
    if (!item || item.id === undefined || item.id === null) continue;
    out[String(item.id)] = {
      name: item.name || String(item.id),
      icon: item.image_url || item.icon || '',
    };
  }
  return out;
}

function loadCachedMeta(cacheDir) {
  if (!cacheDir) return null;
  const cachePath = path.join(cacheDir, OPGG_META_CACHE_FILENAME);
  if (!fs.existsSync(cachePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.items) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isMetaFresh(meta, nowMs = Date.now()) {
  if (!meta?.savedAt) return false;
  const ts = Date.parse(meta.savedAt);
  if (!Number.isFinite(ts)) return false;
  return nowMs - ts < OPGG_META_TTL_MS;
}

export async function loadOrFetchOpggMeta({ cacheDir, seedDir = null, forceRefresh = false }) {
  const cached = loadCachedMeta(cacheDir);
  if (cached && !forceRefresh && isMetaFresh(cached)) {
    return cached;
  }
  const seed = seedDir ? loadCachedMeta(seedDir) : null;

  const [itemsRes, runesRes, pagesRes, modsRes] = await Promise.all([
    httpsGetJson(`${OPGG_BASE_URL}/api/meta/items?hl=zh_CN`),
    httpsGetJson(`${OPGG_BASE_URL}/api/meta/runes?hl=zh_CN`),
    httpsGetJson(`${OPGG_BASE_URL}/api/meta/rune-pages?hl=zh_CN`),
    httpsGetJson(`${OPGG_BASE_URL}/api/meta/stat-mods?hl=zh_CN`),
  ]);

  if (!itemsRes.ok && !runesRes.ok && !pagesRes.ok && !modsRes.ok) {
    if (cached) return cached;
    if (seed) return seed;
    throw new Error(`OP.GG 元数据加载失败: ${itemsRes.error || runesRes.error || 'network error'}`);
  }

  const meta = {
    version: 1,
    savedAt: new Date().toISOString(),
    items: itemsRes.ok ? indexMetaList(itemsRes.data?.data) : cached?.items || seed?.items || {},
    runes: runesRes.ok ? indexMetaList(runesRes.data?.data) : cached?.runes || seed?.runes || {},
    runePages: pagesRes.ok ? indexMetaList(pagesRes.data?.data) : cached?.runePages || seed?.runePages || {},
    statMods: modsRes.ok ? indexMetaList(modsRes.data?.data) : cached?.statMods || seed?.statMods || {},
  };

  if (cacheDir) {
    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      const cachePath = path.join(cacheDir, OPGG_META_CACHE_FILENAME);
      const tmpPath = `${cachePath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(meta), 'utf8');
      fs.renameSync(tmpPath, cachePath);
    } catch {
      // ignore disk cache write failure
    }
  }

  return meta;
}

/**
 * 归一化单个 OP.GG 英雄出装符文响应（纯函数，便于单元测试）
 */
export function normalizeOpggBuild(rawData, meta = {}, patchVersion = '16.24.1') {
  const data = rawData && typeof rawData === 'object' ? rawData : {};
  const ver = patchVersion || '16.24.1';
  const itemsMeta = meta?.items || {};
  const runesMeta = meta?.runes || {};
  const pagesMeta = meta?.runePages || {};
  const modsMeta = meta?.statMods || {};

  const mapItem = (id) => {
    const key = String(id);
    const m = itemsMeta[key];
    return {
      id: Number(id),
      name: m?.name || key,
      icon: m?.icon || `https://ddragon.leagueoflegends.com/cdn/${ver}/img/item/${id}.png`,
    };
  };

  const mapRune = (id) => {
    const key = String(id);
    const m = runesMeta[key];
    return { id: Number(id), name: m?.name || key, icon: m?.icon || '' };
  };

  const mapPage = (id) => {
    const key = String(id);
    const m = pagesMeta[key];
    return { id: Number(id), name: m?.name || key, icon: m?.icon || '' };
  };

  const mapMod = (id) => {
    const key = String(id);
    const m = modsMeta[key];
    return { id: Number(id), name: m?.name || key, icon: m?.icon || '' };
  };

  const mapSpell = (id) => {
    const s = SUMMONER_SPELLS[Number(id)];
    return {
      id: Number(id),
      name: s?.name || String(id),
      icon: s?.key ? `https://ddragon.leagueoflegends.com/cdn/${ver}/img/spell/${s.key}.png` : '',
    };
  };

  const sortByPick = (arr) =>
    [...(Array.isArray(arr) ? arr : [])].sort((a, b) => Number(b?.pick_rate || 0) - Number(a?.pick_rate || 0));

  const runes = sortByPick(data.runes)
    .slice(0, 3)
    .map((r) => ({
      primaryPage: mapPage(r.primary_page_id),
      primaryRunes: (r.primary_rune_ids || []).map(mapRune),
      secondaryPage: mapPage(r.secondary_page_id),
      secondaryRunes: (r.secondary_rune_ids || []).map(mapRune),
      statMods: (r.stat_mod_ids || []).map(mapMod),
      play: Number(r.play || 0),
      win: Number(r.win || 0),
      winratePct: calcWinratePct(r.win, r.play),
      pickRatePct: round1(Number(r.pick_rate || 0) * 100),
    }));

  const mapItemBuildList = (arr, limit) =>
    sortByPick(arr)
      .slice(0, limit)
      .map((entry) => ({
        items: (entry.ids || []).map(mapItem),
        play: Number(entry.play || 0),
        winratePct: calcWinratePct(entry.win, entry.play),
        pickRatePct: round1(Number(entry.pick_rate || 0) * 100),
      }));

  const starterItems = mapItemBuildList(data.starter_items, 2);
  const boots = mapItemBuildList(data.boots, 3);
  const coreItems = mapItemBuildList(data.core_items, 3);

  const lastItemsSeen = new Set();
  const lastItems = [];
  for (const entry of sortByPick(data.last_items)) {
    const firstId = Array.isArray(entry?.ids) ? entry.ids[0] : null;
    if (!firstId || lastItemsSeen.has(firstId)) continue;
    lastItemsSeen.add(firstId);
    const info = mapItem(firstId);
    lastItems.push({
      ...info,
      play: Number(entry.play || 0),
      winratePct: calcWinratePct(entry.win, entry.play),
      pickRatePct: round1(Number(entry.pick_rate || 0) * 100),
    });
    if (lastItems.length >= 6) break;
  }

  const summonerSpells = sortByPick(data.summoner_spells)
    .slice(0, 2)
    .map((sp) => ({
      spells: (sp.ids || []).map(mapSpell),
      play: Number(sp.play || 0),
      winratePct: calcWinratePct(sp.win, sp.play),
      pickRatePct: round1(Number(sp.pick_rate || 0) * 100),
    }));

  const skillMastery = sortByPick(data.skill_masteries)
    .slice(0, 2)
    .map((sk) => ({
      maxOrder: Array.isArray(sk.ids) ? sk.ids : [],
      levelOrder: Array.isArray(sk.builds?.[0]?.order) ? sk.builds[0].order.slice(0, 15) : [],
      play: Number(sk.play || 0),
      winratePct: calcWinratePct(sk.win, sk.play),
      pickRatePct: round1(Number(sk.pick_rate || 0) * 100),
    }));

  return {
    runes,
    starterItems,
    boots,
    coreItems,
    lastItems,
    summonerSpells,
    skillMastery,
  };
}

export function createOpggBuildService({ cacheDir, seedDir = null }) {
  const buildCache = new Map();
  let metaMem = null;
  let metaPromise = null;

  async function ensureMeta() {
    if (metaMem && isMetaFresh(metaMem)) return metaMem;
    if (!metaPromise) {
      metaPromise = loadOrFetchOpggMeta({ cacheDir, seedDir })
        .then((m) => {
          metaMem = m;
          return m;
        })
        .finally(() => {
          metaPromise = null;
        });
    }
    return metaPromise;
  }

  async function getBuild(championId, role, patchVersion = '16.24.1', options = {}) {
    const cid = Number(championId);
    const r = Number(role);
    const position = ROLE_TO_OPGG_POS[r];
    if (!Number.isInteger(cid) || cid <= 0 || !position) {
      return { ok: false, source: 'opgg', error: '无效的 championId 或 role 参数' };
    }

    const oppRaw = Number(options?.opponentChampionId);
    const hasOpp = Number.isInteger(oppRaw) && oppRaw > 0 && oppRaw !== cid;
    const oppId = hasOpp ? oppRaw : null;
    const cacheKey = hasOpp ? `${cid}-${r}-vs-${oppId}` : `${cid}-${r}`;
    const cached = buildCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < OPGG_BUILD_TTL_MS) {
      return {
        ok: true,
        source: 'opgg',
        sourceLabel: hasOpp ? 'OP.GG 对位' : 'OP.GG 翡翠+',
        championId: cid,
        role: r,
        position,
        opponentChampionId: oppId,
        matchupApplied: hasOpp,
        cached: true,
        build: cached.build,
      };
    }

    try {
      const meta = await ensureMeta().catch(() => ({}));
      const query = hasOpp
        ? `?tier=emerald_plus&target_champion=${encodeURIComponent(String(oppId))}`
        : '?tier=emerald_plus';
      const url = `${OPGG_BASE_URL}/api/global/champions/ranked/${cid}/${position}${query}`;
      const res = await httpsGetJson(url);
      if (!res.ok || !res.data?.data) {
        if (hasOpp) {
          const fallback = await getBuild(cid, r, patchVersion, { opponentChampionId: null });
          if (fallback?.ok) {
            return { ...fallback, opponentChampionId: oppId, matchupApplied: false, matchupFallback: true };
          }
        }
        return {
          ok: false,
          source: 'opgg',
          championId: cid,
          role: r,
          position,
          opponentChampionId: oppId,
          matchupApplied: false,
          error: `OP.GG 请求失败: ${res.error || 'empty data'}`,
        };
      }

      const build = normalizeOpggBuild(res.data.data, meta, patchVersion);
      if (hasOpp) {
        const hasEnoughSample =
          build.runes.length > 0 &&
          (build.coreItems.length > 0 || build.boots.length > 0) &&
          ((build.runes[0]?.play || 0) >= 15 || (build.coreItems[0]?.play || 0) >= 10);
        if (!hasEnoughSample) {
          const fallback = await getBuild(cid, r, patchVersion, { opponentChampionId: null });
          if (fallback?.ok) {
            return { ...fallback, opponentChampionId: oppId, matchupApplied: false, matchupFallback: true };
          }
        }
      }

      if (buildCache.has(cacheKey)) {
        buildCache.delete(cacheKey);
      }
      buildCache.set(cacheKey, { fetchedAt: Date.now(), build });
      while (buildCache.size > OPGG_BUILD_CACHE_MAX) {
        buildCache.delete(buildCache.keys().next().value);
      }

      return {
        ok: true,
        source: 'opgg',
        sourceLabel: hasOpp ? 'OP.GG 对位' : 'OP.GG 翡翠+',
        championId: cid,
        role: r,
        position,
        opponentChampionId: oppId,
        matchupApplied: hasOpp,
        cached: false,
        build,
      };
    } catch (err) {
      if (hasOpp) {
        const fallback = await getBuild(cid, r, patchVersion, { opponentChampionId: null });
        if (fallback?.ok) {
          return { ...fallback, opponentChampionId: oppId, matchupApplied: false, matchupFallback: true };
        }
      }
      return {
        ok: false,
        source: 'opgg',
        championId: cid,
        role: r,
        position,
        opponentChampionId: oppId,
        matchupApplied: false,
        error: err.message,
      };
    }
  }

  return { getBuild };
}
