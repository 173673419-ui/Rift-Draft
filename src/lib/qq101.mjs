/**
 * 严格只读的腾讯官方 101 数据 (mlol.qt.qq.com) 与 gtimg 静态资源 (game.gtimg.cn)
 * - 国内裸连免代理，标准 TLS 校验
 * - 归一化为与 OP.GG 完全一致的出装/符文/技能加点结构
 */

import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';

export const QQ101_BASE_URL = 'https://mlol.qt.qq.com';
export const GTIMG_BASE_URL = 'https://game.gtimg.cn';
export const GTIMG_CACHE_FILENAME = 'gtimg-meta-zh.json';
export const GTIMG_META_TTL_MS = 24 * 60 * 60 * 1000;
export const QQ101_PATCH_TTL_MS = 6 * 60 * 60 * 1000;
export const QQ101_BUILD_TTL_MS = 30 * 60 * 1000;
export const QQ101_BUILD_CACHE_MAX = 60;

export const ROLE_TO_QQ101_LANE = {
  0: 'TOP',
  1: 'JUNGLE',
  2: 'MIDDLE',
  3: 'BOTTOM',
  4: 'SUPPORT',
};

const ABILITY_KEYS = { 1: 'Q', 2: 'W', 3: 'E', 4: 'R' };

const RUNE_STYLE_BY_CODE = {
  jm: 8000,
  zz: 8100,
  zj: 8100,
  ws: 8200,
  qd: 8300,
  jj: 8400,
};

const KEYSTONE_STYLES = {
  8005: 8000,
  8008: 8000,
  8021: 8000,
  8010: 8000,
  8112: 8100,
  8124: 8100,
  8128: 8100,
  9923: 8100,
  8214: 8200,
  8229: 8200,
  8230: 8200,
  8992: 8200,
  8437: 8400,
  8439: 8400,
  8465: 8400,
  8351: 8300,
  8360: 8300,
  8369: 8300,
};

const SUMMONER_SPELLS_FALLBACK = {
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

const RUNE_STYLE_NAMES = {
  8000: '精密',
  8100: '主宰',
  8200: '巫术',
  8300: '启迪',
  8400: '坚决',
};

const STAT_MOD_NAMES = {
  5001: '成长生命值',
  5002: '护甲',
  5003: '魔法抗性',
  5005: '攻击速度',
  5007: '技能急速',
  5008: '适应之力',
  5010: '移动速度',
  5011: '生命值',
  5012: '成长双抗',
  5013: '韧性与减速抗性',
};

const REQUEST_TIMEOUT_MS = 10000;

function round1(n) {
  return Math.round(Number(n || 0) * 10) / 10;
}

function splitClean(value, sep) {
  if (typeof value !== 'string' || !value || value === '-1') return [];
  return value.split(sep).filter(Boolean);
}

function parseRows(value, sep = '_', delim = '#') {
  return splitClean(value, delim).map((row) => row.split(sep));
}

function parseIds(value, sep = ',') {
  return splitClean(value, sep).map(Number).filter((n) => Number.isFinite(n) && n > 0);
}

function parsePct100(value) {
  if (value === undefined || value === null || value === '' || value === '-1') return 0;
  const n = Number(value);
  return Number.isFinite(n) ? round1(n) : 0;
}

function unwrapQq101Payload(resp) {
  if (!resp || resp.code !== 0 || typeof resp.data?.result !== 'string') return null;
  if (!resp.data.result) return null;
  try {
    return JSON.parse(resp.data.result);
  } catch {
    return null;
  }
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
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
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
      req.destroy(new Error(`QQ101 request timeout after ${timeoutMs}ms`));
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
 * 解析 gtimg 物品 / 符文 / 召唤师技能静态目录
 */
export function parseGtimgCatalogs({ itemsRaw, perksRaw, spellsRaw } = {}) {
  const items = {};
  for (const item of itemsRaw?.items || []) {
    if (!item?.itemId) continue;
    items[String(item.itemId)] = {
      name: item.name || String(item.itemId),
      icon: item.iconPath || '',
    };
  }

  const perks = {};
  const runeTree = perksRaw?.rune || {};
  for (const [id, style] of Object.entries(runeTree)) {
    if (!style || typeof style !== 'object') continue;
    perks[String(id)] = { name: style.name || String(id), icon: style.icon || '' };
    for (const slot of style.childs || []) {
      for (const [cid, leaf] of Object.entries(slot?.childs || {})) {
        if (!leaf || typeof leaf !== 'object') continue;
        perks[String(cid)] = { name: leaf.name || String(cid), icon: leaf.icon || '' };
      }
    }
  }

  const spells = {};
  for (const [id, sp] of Object.entries(spellsRaw?.summonerskill || {})) {
    if (!sp || typeof sp !== 'object') continue;
    spells[String(id)] = { name: sp.name || String(id), icon: sp.icon || '' };
  }

  return { items, perks, spells };
}

function loadJsonIfValid(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isFresh(obj, ttlMs, nowMs = Date.now()) {
  if (!obj?.savedAt) return false;
  const ts = Date.parse(obj.savedAt);
  return Number.isFinite(ts) && nowMs - ts < ttlMs;
}

export async function loadOrFetchGtimgCatalog({ cacheDir, seedDir = null, forceRefresh = false }) {
  const cachePath = cacheDir ? path.join(cacheDir, GTIMG_CACHE_FILENAME) : null;
  const cached = loadJsonIfValid(cachePath);
  if (cached?.items && !forceRefresh && isFresh(cached, GTIMG_META_TTL_MS)) {
    return cached;
  }

  const seed = seedDir ? loadJsonIfValid(path.join(seedDir, GTIMG_CACHE_FILENAME)) : null;

  const [itemsRes, perksRes, spellsRes] = await Promise.all([
    httpsGetJson(`${GTIMG_BASE_URL}/images/lol/act/img/js/items/items.js`),
    httpsGetJson(`${GTIMG_BASE_URL}/images/lol/act/img/js/runeList/rune_list2.js`),
    httpsGetJson(`${GTIMG_BASE_URL}/images/lol/act/img/js/summonerskillList/summonerskill_list.js`),
  ]);

  if (!itemsRes.ok && !perksRes.ok && !spellsRes.ok) {
    if (cached?.items) return cached;
    if (seed?.items) return seed;
    throw new Error(`gtimg 静态资源加载失败: ${itemsRes.error || perksRes.error || 'network error'}`);
  }

  const parsed = parseGtimgCatalogs({
    itemsRaw: itemsRes.ok ? itemsRes.data : null,
    perksRaw: perksRes.ok ? perksRes.data : null,
    spellsRaw: spellsRes.ok ? spellsRes.data : null,
  });

  const catalog = {
    version: 1,
    savedAt: new Date().toISOString(),
    items: Object.keys(parsed.items).length ? parsed.items : cached?.items || seed?.items || {},
    perks: Object.keys(parsed.perks).length ? parsed.perks : cached?.perks || seed?.perks || {},
    spells: Object.keys(parsed.spells).length ? parsed.spells : cached?.spells || seed?.spells || {},
  };

  if (cachePath) {
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      const tmp = `${cachePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(catalog), 'utf8');
      fs.renameSync(tmp, cachePath);
    } catch {
      // ignore disk cache error
    }
  }

  return catalog;
}

/**
 * 将腾讯 101 四个接口响应归一化为与 OP.GG 完全一致的 build 结构
 */
export function parseQq101CombinedBuild(
  { buildRes, runesRes, spellsRes, skillsRes },
  catalog = {},
  patchVersion = '16.24.1',
) {
  const ver = patchVersion || '16.24.1';
  const itemsCat = catalog?.items || {};
  const perksCat = catalog?.perks || {};
  const spellsCat = catalog?.spells || {};

  const mapItem = (id) => {
    const key = String(id);
    const m = itemsCat[key];
    return {
      id: Number(id),
      name: m?.name || key,
      icon: m?.icon || `https://ddragon.leagueoflegends.com/cdn/${ver}/img/item/${id}.png`,
    };
  };

  const mapRune = (id) => {
    const key = String(id);
    const m = perksCat[key];
    return {
      id: Number(id),
      name: m?.name || RUNE_STYLE_NAMES[Number(id)] || STAT_MOD_NAMES[Number(id)] || key,
      icon: m?.icon || '',
    };
  };

  const mapSpell = (id) => {
    const key = String(id);
    const m = spellsCat[key];
    const fb = SUMMONER_SPELLS_FALLBACK[Number(id)];
    return {
      id: Number(id),
      name: m?.name || fb?.name || key,
      icon: m?.icon || (fb?.key ? `https://ddragon.leagueoflegends.com/cdn/${ver}/img/spell/${fb.key}.png` : ''),
    };
  };

  // 1. 符文
  const runesData = unwrapQq101Payload(runesRes);
  const runes = parseRows(runesData?.rune_top_details || '')
    .map((row) => {
      const runeIds = parseIds(row[3] || '');
      const keystoneId = Number(row[1] || runeIds[0] || 0);
      const primaryStyleId = KEYSTONE_STYLES[keystoneId] || 8000;
      const secondaryStyleId = RUNE_STYLE_BY_CODE[row[2]] || 8400;
      return {
        rank: Number(row[0] || 99),
        primaryPage: mapRune(primaryStyleId),
        primaryRunes: runeIds.slice(0, 4).map(mapRune),
        secondaryPage: mapRune(secondaryStyleId),
        secondaryRunes: runeIds.slice(4, 6).map(mapRune),
        statMods: runeIds.slice(6, 9).map(mapRune),
        play: Number(row[6] || 0),
        win: 0,
        pickRatePct: parsePct100(row[4]),
        winratePct: parsePct100(row[5]),
      };
    })
    .filter((r) => r.primaryRunes.length > 0)
    .sort((a, b) => a.rank - b.rank)
    .slice(0, 3)
    .map(({ rank, ...rest }) => rest);

  // 2. 出装
  const buildData = unwrapQq101Payload(buildRes);
  const mapBuildSlot = (raw, limit) =>
    parseRows(raw || '')
      .map(([itemIdsStr, rankStr, pickStr, winStr]) => ({
        rank: Number(rankStr || 99),
        items: parseIds(itemIdsStr || '').map(mapItem),
        play: 0,
        pickRatePct: parsePct100(pickStr),
        winratePct: parsePct100(winStr),
      }))
      .filter((x) => x.items.length > 0)
      .sort((a, b) => a.rank - b.rank)
      .slice(0, limit)
      .map(({ rank, ...rest }) => rest);

  const starterItems = mapBuildSlot(buildData?.starting_details, 2);
  const boots = mapBuildSlot(buildData?.shoes_details, 3);
  const coreItems = mapBuildSlot(buildData?.core_details, 3);

  const lastItemsSeen = new Set();
  const lastItems = [];
  for (const field of ['forth_details', 'fifth_details', 'sixth_details']) {
    for (const [itemIdsStr, , pickStr, winStr] of parseRows(buildData?.[field] || '')) {
      const firstId = parseIds(itemIdsStr || '')[0];
      if (!firstId || lastItemsSeen.has(firstId)) continue;
      lastItemsSeen.add(firstId);
      const info = mapItem(firstId);
      lastItems.push({
        ...info,
        play: 0,
        pickRatePct: parsePct100(pickStr),
        winratePct: parsePct100(winStr),
      });
      if (lastItems.length >= 6) break;
    }
    if (lastItems.length >= 6) break;
  }

  // 3. 召唤师技能
  const spellsData = unwrapQq101Payload(spellsRes);
  const summonerSpells = parseRows(spellsData?.data_details || '')
    .map(([first, second, winStr, pickStr]) => {
      const pair = second === '4' ? [Number(second), Number(first)] : [Number(first), Number(second)];
      return {
        spells: pair.filter((n) => Number.isFinite(n) && n > 0).map(mapSpell),
        play: 0,
        winratePct: parsePct100(winStr),
        pickRatePct: parsePct100(pickStr),
      };
    })
    .filter((s) => s.spells.length > 0)
    .sort((a, b) => b.pickRatePct - a.pickRatePct)
    .slice(0, 2);

  // 4. 技能加点
  const skillsData = unwrapQq101Payload(skillsRes);
  const skillMastery = splitClean(skillsData?.detaildetails || '', '$')
    .map((group) => {
      const [header, ...builds] = group.split('@');
      const [abilitiesStr, pickStr, winStr] = (header || '').split(':');
      const maxOrder = parseIds(abilitiesStr || '')
        .map((id) => ABILITY_KEYS[id])
        .filter(Boolean);
      const firstBuildOrder = (builds[0] || '').split('_')[0] || '';
      const levelOrder = parseIds(firstBuildOrder)
        .map((id) => ABILITY_KEYS[id])
        .filter(Boolean)
        .slice(0, 15);
      return {
        maxOrder,
        levelOrder,
        play: 0,
        pickRatePct: parsePct100(pickStr),
        winratePct: parsePct100(winStr),
      };
    })
    .filter((s) => s.maxOrder.length > 0)
    .sort((a, b) => b.pickRatePct - a.pickRatePct)
    .slice(0, 2);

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

export function createQq101BuildService({ cacheDir, seedDir = null }) {
  const buildCache = new Map();
  let catalogMem = null;
  let catalogPromise = null;
  let patchMem = { value: null, fetchedAt: 0 };

  async function ensureCatalog() {
    if (catalogMem && isFresh(catalogMem, GTIMG_META_TTL_MS)) return catalogMem;
    if (!catalogPromise) {
      catalogPromise = loadOrFetchGtimgCatalog({ cacheDir, seedDir })
        .then((c) => {
          catalogMem = c;
          return c;
        })
        .finally(() => {
          catalogPromise = null;
        });
    }
    return catalogPromise;
  }

  async function ensurePatch(fallbackPatch) {
    if (patchMem.value && Date.now() - patchMem.fetchedAt < QQ101_PATCH_TTL_MS) {
      return patchMem.value;
    }
    const res = await httpsGetJson(`${QQ101_BASE_URL}/go/database/versionlist?zone=lol&from=h5`);
    if (res.ok && res.data?.code === 0 && res.data?.data?.[0]?.name) {
      patchMem = { value: String(res.data.data[0].name), fetchedAt: Date.now() };
      return patchMem.value;
    }
    return String(fallbackPatch || '16.24').split('.').slice(0, 2).join('.');
  }

  async function fetchBuildForTier(cid, r, lane, patch, catalog, patchVersion, itier) {
    const qs = new URLSearchParams({
      itier,
      version_id: patch,
      lane,
      championid: String(cid),
    }).toString();

    const base = `${QQ101_BASE_URL}/go/battle_info/odp_proxy/lol_101strategy`;
    const [bRes, rRes, spRes, skRes] = await Promise.all([
      httpsGetJson(`${base}_build?${qs}`),
      httpsGetJson(`${base}_runeinfo?${qs}`),
      httpsGetJson(`${base}_skill?${qs}`),
      httpsGetJson(`${base}_skill_point?${qs}`),
    ]);

    if (!bRes.ok && !rRes.ok) {
      return { ok: false, error: `腾讯 101 请求失败: ${bRes.error || rRes.error || 'network error'}`, build: null };
    }

    const build = parseQq101CombinedBuild(
      {
        buildRes: bRes.ok ? bRes.data : null,
        runesRes: rRes.ok ? rRes.data : null,
        spellsRes: spRes.ok ? spRes.data : null,
        skillsRes: skRes.ok ? skRes.data : null,
      },
      catalog,
      patchVersion,
    );

    const hasContent =
      build.runes.length > 0 || build.coreItems.length > 0 || build.starterItems.length > 0;
    if (!hasContent) {
      return { ok: false, error: '腾讯 101 暂无该位置出装数据', build: null, empty: true };
    }
    return { ok: true, error: null, build };
  }

  async function getBuild(championId, role, patchVersion = '16.24.1', options = {}) {
    const cid = Number(championId);
    const r = Number(role);
    const lane = ROLE_TO_QQ101_LANE[r];
    if (!Number.isInteger(cid) || cid <= 0 || !lane) {
      return { ok: false, source: 'qq101', error: '无效的 championId 或 role 参数' };
    }

    const requestedTier = String(options?.itier || '255').replace(/[^0-9]/g, '') || '255';
    const cacheKey = `${cid}-${r}-${requestedTier}`;
    const cached = buildCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < QQ101_BUILD_TTL_MS) {
      return {
        ok: true,
        source: 'qq101',
        sourceLabel: cached.itierFallback ? '腾讯 101 国服 (全段位回退)' : '腾讯 101 国服',
        patch: cached.patch,
        itier: cached.itier,
        itierFallback: Boolean(cached.itierFallback),
        championId: cid,
        role: r,
        position: lane.toLowerCase(),
        cached: true,
        build: cached.build,
      };
    }

    try {
      const [catalog, patch] = await Promise.all([
        ensureCatalog().catch(() => ({})),
        ensurePatch(patchVersion),
      ]);

      let effectiveTier = requestedTier;
      let itierFallback = false;
      let fetched = await fetchBuildForTier(cid, r, lane, patch, catalog, patchVersion, requestedTier);
      if (!fetched.ok && fetched.empty && requestedTier !== '255') {
        const fb = await fetchBuildForTier(cid, r, lane, patch, catalog, patchVersion, '255');
        if (fb.ok) {
          fetched = fb;
          effectiveTier = '255';
          itierFallback = true;
        }
      }

      if (!fetched.ok || !fetched.build) {
        return {
          ok: false,
          source: 'qq101',
          championId: cid,
          role: r,
          position: lane.toLowerCase(),
          error: fetched.error || '腾讯 101 暂无该位置出装数据',
        };
      }

      if (buildCache.has(cacheKey)) {
        buildCache.delete(cacheKey);
      }
      buildCache.set(cacheKey, {
        fetchedAt: Date.now(),
        patch,
        itier: effectiveTier,
        itierFallback,
        build: fetched.build,
      });
      while (buildCache.size > QQ101_BUILD_CACHE_MAX) {
        buildCache.delete(buildCache.keys().next().value);
      }

      return {
        ok: true,
        source: 'qq101',
        sourceLabel: itierFallback ? '腾讯 101 国服 (全段位回退)' : '腾讯 101 国服',
        patch,
        itier: effectiveTier,
        itierFallback,
        championId: cid,
        role: r,
        position: lane.toLowerCase(),
        cached: false,
        build: fetched.build,
      };
    } catch (err) {
      return {
        ok: false,
        source: 'qq101',
        championId: cid,
        role: r,
        position: lane.toLowerCase(),
        error: err.message,
      };
    }
  }

  return { getBuild };
}
