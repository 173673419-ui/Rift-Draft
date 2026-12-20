/**
 * DraftGap v5 数据集下载、精简与按天缓存
 * - 注意：DraftGap 服务端已经执行过 removeRankBias，本地绝不能重复执行！
 * - 标准 TLS 校验
 */

import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import zlib from 'node:zlib';

export const DRAFTGAP_CURRENT_PATCH_URL = 'https://bucket.draftgap.com/datasets/v5/current-patch.json';
export const DRAFTGAP_30_DAYS_URL = 'https://bucket.draftgap.com/datasets/v5/30-days.json';
export const SLIM_CACHE_FILENAME = 'draftgap-v5-slim.json';
export const SEED_GZ_FILENAME = 'draftgap-v5-slim.json.gz';
export const PACKED_CACHE_FILENAME = 'draftgap-v5-packed.bin';
export const PACKED_SEED_GZ_FILENAME = 'draftgap-v5-packed.bin.gz';
export const SLIM_SCHEMA_VERSION = 2;
export const DATASET_TTL_MS = 24 * 60 * 60 * 1000;

const PACKED_MAGIC = Buffer.from('AKDG', 'ascii');
const PACKED_FORMAT_VERSION = 1;

const ROLES = [0, 1, 2, 3, 4];

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function slimPairMap(roleMap) {
  const out = {};
  if (!roleMap || typeof roleMap !== 'object') return out;
  for (const r of ROLES) {
    const bucket = roleMap[r];
    if (!bucket || typeof bucket !== 'object') continue;
    const entries = {};
    let hasAny = false;
    for (const [champKey, stat] of Object.entries(bucket)) {
      const games = Math.round(Number(stat?.games || 0));
      if (games <= 0) continue;
      entries[champKey] = [round2(stat?.wins || 0), games];
      hasAny = true;
    }
    if (hasAny) {
      out[r] = entries;
    }
  }
  return out;
}

/**
 * 合并并精简 DraftGap 的 current-patch 与 30-days 数据集
 */
export function slimDatasets(currentPatchRaw, thirtyDaysRaw) {
  const patchChamps = currentPatchRaw?.championData || {};
  const fullChamps = thirtyDaysRaw?.championData || {};
  const allKeys = new Set([...Object.keys(patchChamps), ...Object.keys(fullChamps)]);

  const champions = {};
  for (const key of allKeys) {
    const pc = patchChamps[key];
    const fc = fullChamps[key];
    const base = pc || fc;
    if (!base) continue;

    const patch = {};
    const full = {};
    const dmg = {};
    const matchup = {};
    const synergy = {};

    for (const r of ROLES) {
      const pr = pc?.statsByRole?.[r];
      const pg = Math.round(Number(pr?.games || 0));
      if (pg > 0) {
        patch[r] = [round2(pr?.wins || 0), pg];
      }

      const fr = fc?.statsByRole?.[r];
      const fg = Math.round(Number(fr?.games || 0));
      if (fg > 0) {
        full[r] = [round2(fr?.wins || 0), fg];
      }

      const dp = fr?.damageProfile || pr?.damageProfile;
      if (dp && typeof dp === 'object') {
        const magic = Math.round(Number(dp.magic || 0));
        const physical = Math.round(Number(dp.physical || 0));
        const trueDmg = Math.round(Number(dp.true || 0));
        if (magic + physical + trueDmg > 0) {
          dmg[r] = [magic, physical, trueDmg];
        }
      }

      const m = slimPairMap(fr?.matchup);
      if (Object.keys(m).length > 0) {
        matchup[r] = m;
      }

      const s = slimPairMap(fr?.synergy);
      if (Object.keys(s).length > 0) {
        synergy[r] = s;
      }
    }

    const zhName =
      pc?.i18n?.zh_CN?.name ||
      fc?.i18n?.zh_CN?.name ||
      base.name ||
      base.id ||
      key;

    champions[key] = {
      id: base.id || key,
      key: String(base.key || key),
      name: base.name || base.id || key,
      zhName,
      patch,
      full,
      dmg,
      matchup,
      synergy,
    };
  }

  return {
    schemaVersion: SLIM_SCHEMA_VERSION,
    patchVersion: String(currentPatchRaw?.version || ''),
    patchDate: String(currentPatchRaw?.date || ''),
    fullDate: String(thirtyDaysRaw?.date || ''),
    savedAt: new Date().toISOString(),
    champions,
  };
}

function downloadJson(urlString, { timeoutMs = 90000, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      urlString,
      {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'akari-draft/0.1',
        },
        rejectUnauthorized: true,
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          resolve(downloadJson(res.headers.location, { timeoutMs, onProgress }));
          return;
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          reject(new Error(`下载失败 HTTP ${res.statusCode}: ${urlString}`));
          return;
        }
        const total = Number(res.headers['content-length'] || 0);
        let received = 0;
        const chunks = [];
        res.on('data', (chunk) => {
          chunks.push(chunk);
          received += chunk.length;
          if (onProgress && total > 0) {
            onProgress(received, total);
          }
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolve(parsed);
          } catch (err) {
            reject(new Error(`JSON 解析失败 (${urlString}): ${err.message}`));
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`下载超时 (${timeoutMs}ms): ${urlString}`));
    });
    req.on('error', reject);
  });
}

/**
 * 将 slimDataset 的嵌套 matchup / synergy 字典压缩为扁平 TypedArray，
 * 并删除约 80 万个嵌套 JS 对象以大幅降低 V8 堆内存与 GC 压力。
 * （磁盘 cache/draftgap-v5-slim.json 不受影响，exportSeedArchive 直接读磁盘）
 */
export function packDataset(dataset) {
  if (!dataset || typeof dataset.champions !== 'object' || dataset._packed) {
    return dataset;
  }

  const keys = Object.keys(dataset.champions);
  const keyToIndex = new Map();
  keys.forEach((k, i) => keyToIndex.set(k, i));

  const slots = keys.length * 5;
  const matrixLen = slots * slots;
  const matchupWins = new Float32Array(matrixLen);
  const matchupGames = new Uint32Array(matrixLen);
  const synergyWins = new Float32Array(matrixLen);
  const synergyGames = new Uint32Array(matrixLen);

  for (let i = 0; i < keys.length; i++) {
    const champ = dataset.champions[keys[i]];
    if (!champ) continue;

    if (champ.matchup) {
      for (const rStr of Object.keys(champ.matchup)) {
        const r1 = Number(rStr);
        const byEnemyRole = champ.matchup[rStr];
        if (!byEnemyRole) continue;
        const base1 = (i * 5 + r1) * slots;
        for (const r2Str of Object.keys(byEnemyRole)) {
          const r2 = Number(r2Str);
          const enemies = byEnemyRole[r2Str];
          if (!enemies) continue;
          for (const eKey of Object.keys(enemies)) {
            const j = keyToIndex.get(eKey);
            if (j === undefined) continue;
            const pair = enemies[eKey];
            if (!pair) continue;
            const off = base1 + (j * 5 + r2);
            matchupWins[off] = pair[0];
            matchupGames[off] = pair[1];
          }
        }
      }
      delete champ.matchup;
    }

    if (champ.synergy) {
      for (const rStr of Object.keys(champ.synergy)) {
        const r1 = Number(rStr);
        const byAllyRole = champ.synergy[rStr];
        if (!byAllyRole) continue;
        const base1 = (i * 5 + r1) * slots;
        for (const r2Str of Object.keys(byAllyRole)) {
          const r2 = Number(r2Str);
          const allies = byAllyRole[r2Str];
          if (!allies) continue;
          for (const aKey of Object.keys(allies)) {
            const j = keyToIndex.get(aKey);
            if (j === undefined) continue;
            const pair = allies[aKey];
            if (!pair) continue;
            const off = base1 + (j * 5 + r2);
            synergyWins[off] = pair[0];
            synergyGames[off] = pair[1];
          }
        }
      }
      delete champ.synergy;
    }
  }

  Object.defineProperty(dataset, '_packed', {
    value: {
      slots,
      keyToIndex,
      matchupWins,
      matchupGames,
      synergyWins,
      synergyGames,
    },
    enumerable: false,
    configurable: true,
  });

  return dataset;
}

/**
 * 将已打包的 dataset 编码为紧凑二进制格式（AKDG v1），
 * 启动时跳过 80 万嵌套对象的 JSON.parse，大幅降低冷启动内存峰值与 RSS。
 * 布局（little-endian）：
 *   [0..4)  ASCII magic "AKDG"
 *   [4..8)  uint32 formatVersion = 1
 *   [8..12) uint32 metaLen (UTF-8 元数据 JSON 字节长度)
 *   [12..16) uint32 slots (championKeys.length * 5)
 *   [16..16+metaLen) UTF-8 元数据 JSON
 *   padding to 4-byte boundary -> dataOffset
 *   4 段连续矩阵（各 slots*slots*4 字节）：matchupWins, matchupGames, synergyWins, synergyGames
 */
export function encodePackedDataset(dataset) {
  const packedDataset = dataset?._packed ? dataset : packDataset(dataset);
  const packed = packedDataset?._packed;
  if (!packed) {
    throw new Error('encodePackedDataset: 无法打包数据集');
  }

  const championKeys = Array.from(packed.keyToIndex.keys());
  const cleanChampions = {};
  for (const key of championKeys) {
    const c = packedDataset.champions[key];
    if (!c) continue;
    cleanChampions[key] = {
      key: c.key,
      id: c.id,
      name: c.name,
      zhName: c.zhName,
      patch: c.patch,
      full: c.full,
      dmg: c.dmg,
    };
  }

  const meta = {
    schemaVersion: packedDataset.schemaVersion,
    datasetVersion: packedDataset.datasetVersion,
    patchVersion: packedDataset.patchVersion,
    patchDate: packedDataset.patchDate,
    fullDate: packedDataset.fullDate,
    savedAt: packedDataset.savedAt,
    championKeys,
    champions: cleanChampions,
  };
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const slots = packed.slots;
  const matBytes = slots * slots * 4;
  const dataOffset = (16 + metaBuf.length + 3) & ~3;
  const totalBytes = dataOffset + matBytes * 4;

  const out = Buffer.allocUnsafe(totalBytes);
  // 清零 padding 字节
  if (dataOffset > 16 + metaBuf.length) {
    out.fill(0, 16 + metaBuf.length, dataOffset);
  }
  PACKED_MAGIC.copy(out, 0);
  out.writeUInt32LE(PACKED_FORMAT_VERSION, 4);
  out.writeUInt32LE(metaBuf.length, 8);
  out.writeUInt32LE(slots, 12);
  metaBuf.copy(out, 16);

  const views = [packed.matchupWins, packed.matchupGames, packed.synergyWins, packed.synergyGames];
  let cursor = dataOffset;
  for (const arr of views) {
    const src = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    out.set(src, cursor);
    cursor += matBytes;
  }

  return out;
}

/**
 * 解码 AKDG v1 二进制缓存（零嵌套对象解析，复制进 4 字节对齐的独立 ArrayBuffer）
 */
export function decodePackedDataset(buf) {
  if (!buf || buf.length < 16) return null;
  if (!buf.subarray(0, 4).equals(PACKED_MAGIC)) return null;
  const fmtVer = buf.readUInt32LE(4);
  if (fmtVer !== PACKED_FORMAT_VERSION) return null;

  const metaLen = buf.readUInt32LE(8);
  const slots = buf.readUInt32LE(12);
  if (metaLen <= 0 || slots <= 0) return null;

  const dataOffset = (16 + metaLen + 3) & ~3;
  const matElements = slots * slots;
  const matBytes = matElements * 4;
  const expectedTotal = dataOffset + matBytes * 4;
  if (buf.length !== expectedTotal) return null;

  let meta;
  try {
    meta = JSON.parse(buf.subarray(16, 16 + metaLen).toString('utf8'));
  } catch {
    return null;
  }
  if (!meta || meta.schemaVersion !== SLIM_SCHEMA_VERSION || !Array.isArray(meta.championKeys)) {
    return null;
  }
  if (meta.championKeys.length * 5 !== slots) {
    return null;
  }

  const alignedBuf = new ArrayBuffer(matBytes * 4);
  new Uint8Array(alignedBuf).set(buf.subarray(dataOffset, expectedTotal));

  const matchupWins = new Float32Array(alignedBuf, 0, matElements);
  const matchupGames = new Uint32Array(alignedBuf, matBytes, matElements);
  const synergyWins = new Float32Array(alignedBuf, matBytes * 2, matElements);
  const synergyGames = new Uint32Array(alignedBuf, matBytes * 3, matElements);

  const keyToIndex = new Map();
  meta.championKeys.forEach((k, i) => keyToIndex.set(String(k), i));

  const dataset = {
    schemaVersion: meta.schemaVersion,
    datasetVersion: meta.datasetVersion,
    patchVersion: meta.patchVersion,
    patchDate: meta.patchDate,
    fullDate: meta.fullDate,
    savedAt: meta.savedAt,
    champions: meta.champions || {},
  };

  Object.defineProperty(dataset, '_packed', {
    value: {
      slots,
      keyToIndex,
      matchupWins,
      matchupGames,
      synergyWins,
      synergyGames,
    },
    enumerable: false,
    configurable: true,
  });

  return dataset;
}

function writeAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, filePath);
}

export function loadCachedDataset(cacheDir, seedDir = null, { pack = true } = {}) {
  const packedCachePath = path.join(cacheDir, PACKED_CACHE_FILENAME);
  const legacyCachePath = path.join(cacheDir, SLIM_CACHE_FILENAME);

  // 1. 优先读取本地 cacheDir 的二进制缓存（极低启动内存与 RSS）
  if (pack && fs.existsSync(packedCachePath)) {
    try {
      const ds = decodePackedDataset(fs.readFileSync(packedCachePath));
      if (ds) return ds;
    } catch {
      // fall through to legacy cache / seed
    }
  }

  // 2. 其次读取本地 cacheDir 的旧版 slim JSON 缓存（本地缓存始终优先于随包种子）
  if (fs.existsSync(legacyCachePath)) {
    try {
      const data = JSON.parse(fs.readFileSync(legacyCachePath, 'utf8'));
      if (data && typeof data.champions === 'object' && data.schemaVersion === SLIM_SCHEMA_VERSION) {
        if (!pack) return data;
        const packed = packDataset(data);
        try {
          writeAtomic(packedCachePath, encodePackedDataset(packed));
        } catch {
          // ignore
        }
        return packed;
      }
    } catch {
      // fall through to seed
    }
  }

  // 3. 本地缓存不存在或损坏时，从随包二进制压缩种子解压初始化
  if (pack && seedDir) {
    const packedSeedPath = path.join(seedDir, PACKED_SEED_GZ_FILENAME);
    if (fs.existsSync(packedSeedPath)) {
      try {
        const binBuf = zlib.gunzipSync(fs.readFileSync(packedSeedPath));
        const ds = decodePackedDataset(binBuf);
        if (ds) {
          try {
            writeAtomic(packedCachePath, binBuf);
          } catch {
            // ignore cache write failure on read-only dirs
          }
          return ds;
        }
      } catch {
        // fall through to legacy seed
      }
    }
  }

  // 4. 兼容旧版 slim JSON gzip 种子
  if (seedDir) {
    const seedPath = path.join(seedDir, SEED_GZ_FILENAME);
    if (fs.existsSync(seedPath)) {
      try {
        const rawText = zlib.gunzipSync(fs.readFileSync(seedPath)).toString('utf8');
        const data = JSON.parse(rawText);
        if (data && typeof data.champions === 'object' && data.schemaVersion === SLIM_SCHEMA_VERSION) {
          if (!pack) {
            writeAtomic(legacyCachePath, rawText);
            return data;
          }
          const packed = packDataset(data);
          try {
            writeAtomic(packedCachePath, encodePackedDataset(packed));
          } catch {
            // ignore
          }
          return packed;
        }
      } catch {
        // ignore invalid seed archive
      }
    }
  }

  return null;
}

export function exportSeedArchive({ cacheDir, seedDir }) {
  const packedCachePath = path.join(cacheDir, PACKED_CACHE_FILENAME);
  const legacyCachePath = path.join(cacheDir, SLIM_CACHE_FILENAME);
  let binBuf = null;

  if (fs.existsSync(packedCachePath)) {
    const raw = fs.readFileSync(packedCachePath);
    if (decodePackedDataset(raw)) {
      binBuf = raw;
    }
  }

  if (!binBuf) {
    if (!fs.existsSync(legacyCachePath)) {
      throw new Error(`未找到精简缓存文件: ${packedCachePath} 或 ${legacyCachePath}`);
    }
    const parsed = JSON.parse(fs.readFileSync(legacyCachePath, 'utf8'));
    if (!parsed || typeof parsed.champions !== 'object' || parsed.schemaVersion !== SLIM_SCHEMA_VERSION) {
      throw new Error(`缓存文件 schemaVersion 不匹配，请先更新到 v${SLIM_SCHEMA_VERSION}`);
    }
    binBuf = encodePackedDataset(parsed);
    writeAtomic(packedCachePath, binBuf);
  }

  const gzBuf = zlib.gzipSync(binBuf, { level: 9 });
  fs.mkdirSync(seedDir, { recursive: true });
  const seedPath = path.join(seedDir, PACKED_SEED_GZ_FILENAME);
  writeAtomic(seedPath, gzBuf);

  // 清理旧版 JSON gzip 种子避免安装包重复携带
  const oldSeedPath = path.join(seedDir, SEED_GZ_FILENAME);
  if (fs.existsSync(oldSeedPath)) {
    try {
      fs.unlinkSync(oldSeedPath);
    } catch {
      // ignore
    }
  }

  return { bytesRaw: binBuf.length, bytesGz: gzBuf.length, seedPath };
}

export function isDatasetFresh(dataset, nowMs = Date.now()) {
  if (!dataset?.savedAt) return false;
  if (dataset.schemaVersion !== SLIM_SCHEMA_VERSION) return false;
  const savedMs = Date.parse(dataset.savedAt);
  if (!Number.isFinite(savedMs)) return false;
  return nowMs - savedMs < DATASET_TTL_MS;
}

function headUrl(urlString, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    const url = new URL(urlString);
    const req = https.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: 'HEAD',
        rejectUnauthorized: true,
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode ?? 0,
          etag: res.headers.etag || null,
          lastModified: res.headers['last-modified'] || null,
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`HEAD timeout (${timeoutMs}ms): ${urlString}`));
    });
    req.on('error', () => {
      resolve({ ok: false, status: 0, etag: null, lastModified: null });
    });
    req.end();
  });
}

/**
 * 对比轻量远端元数据与本地缓存，判断是否已是最新（避免每次盲目重下 52 MB 30-days.json）
 */
export function isRemoteDatasetUpToDate(cached, { currentPatchRaw, fullHead = null } = {}) {
  if (!cached || !currentPatchRaw) return false;
  if (cached.schemaVersion !== SLIM_SCHEMA_VERSION) return false;

  const remoteVer = String(currentPatchRaw.version || '');
  const localVer = String(cached.patchVersion || '');
  if (!remoteVer || remoteVer !== localVer) return false;

  const remoteDate = String(currentPatchRaw.date || '');
  const localDate = String(cached.patchDate || '');
  if (!remoteDate || remoteDate !== localDate) return false;

  if (fullHead?.ok && fullHead.lastModified && cached.fullDate) {
    const remoteModMs = Date.parse(fullHead.lastModified);
    const localFullMs = Date.parse(cached.fullDate);
    if (Number.isFinite(remoteModMs) && Number.isFinite(localFullMs)) {
      if (remoteModMs > localFullMs + 5 * 60 * 1000) {
        return false;
      }
    }
  }

  return true;
}

export async function loadOrSyncDataset({
  cacheDir,
  forceRefresh = false,
  hardForce = false,
  onProgress = () => {},
}) {
  const packedCachePath = path.join(cacheDir, PACKED_CACHE_FILENAME);
  const cached = loadCachedDataset(cacheDir);

  if (cached && !forceRefresh && !hardForce && isDatasetFresh(cached)) {
    return { dataset: cached, source: 'cache', cachePath: packedCachePath };
  }

  onProgress({ phase: 'dataset', message: '正在检查远端数据更新...' });
  const currentPatchRaw = await downloadJson(DRAFTGAP_CURRENT_PATCH_URL, { timeoutMs: 30000 });

  if (cached && !hardForce) {
    const fullHead = await headUrl(DRAFTGAP_30_DAYS_URL, { timeoutMs: 12000 });
    if (isRemoteDatasetUpToDate(cached, { currentPatchRaw, fullHead })) {
      cached.savedAt = new Date().toISOString();
      try {
        writeAtomic(packedCachePath, encodePackedDataset(cached));
      } catch {
        // ignore write failure on read-only dir
      }
      return { dataset: cached, source: 'up-to-date', cachePath: packedCachePath };
    }
  }

  onProgress({ phase: 'dataset', message: '发现新版，正在下载 30 天协同与克制数据 (~52MB)...' });
  const thirtyDaysRaw = await downloadJson(DRAFTGAP_30_DAYS_URL, {
    timeoutMs: 120000,
    onProgress: (received, total) => {
      const mb = (received / (1024 * 1024)).toFixed(1);
      const totalMb = (total / (1024 * 1024)).toFixed(1);
      onProgress({ phase: 'dataset', message: `正在下载 30 天数据 (${mb} / ${totalMb} MB)...` });
    },
  });

  onProgress({ phase: 'dataset', message: '正在精简并生成二进制缓存...' });
  const slim = slimDatasets(currentPatchRaw, thirtyDaysRaw);
  const packed = packDataset(slim);
  writeAtomic(packedCachePath, encodePackedDataset(packed));

  return { dataset: packed, source: 'downloaded', cachePath: packedCachePath };
}
