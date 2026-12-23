/**
 * 软件内检查更新与安装（国内免代理友好）
 * 支持三类更新源：
 *  1. 本地 / 局域网目录路径（优先读 latest.json，否则扫描 RiftDraft-Setup-v*.exe）
 *  2. 自定义 HTTP/HTTPS latest.json 清单 URL（如 Gitee / OSS / COS / R2）
 *  3. GitHub 仓库简写 owner/repo（优先走国内加速镜像，失败自动回退直连）
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_GH_MIRRORS = [
  'https://gh-proxy.com/',
  'https://ghfast.top/',
  'https://ghproxy.net/',
];
export const DEFAULT_GH_MIRROR = DEFAULT_GH_MIRRORS[0];
export const UPDATE_CONFIG_FILENAME = 'update-config.json';
const SETUP_FILE_RE = /^(?:RiftDraft|AkariDraft)-Setup-v(\d+\.\d+\.\d+)\.exe$/i;
const GH_REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const DEFAULT_RELEASE_BASE_URL = 'https://github.com';
const DEFAULT_API_BASE_URL = 'https://api.github.com';

function normalizeSha256(value) {
  if (typeof value !== 'string') return null;
  let s = value.trim().toLowerCase();
  if (s.startsWith('sha256:')) s = s.slice(7).trim();
  return SHA256_HEX_RE.test(s) ? s : null;
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

function trimTrailingSlash(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function getHostKey(urlString) {
  try {
    return new URL(urlString).host.toLowerCase();
  } catch {
    return String(urlString || '').trim().toLowerCase();
  }
}

export function parseSemver(ver) {
  const clean = String(ver || '').trim().replace(/^v/i, '').split('-')[0];
  const parts = clean.split('.').map((p) => Number(p));
  if (parts.length === 0 || parts.some((n) => !Number.isInteger(n) || n < 0)) return null;
  while (parts.length < 3) parts.push(0);
  return parts.slice(0, 3);
}

/**
 * 比较三段语义化版本号：a < b 返回 -1，相等返回 0，a > b 返回 1
 */
export function compareVersions(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

export function normalizeMirrorPrefix(prefix) {
  const raw = String(prefix ?? '').trim();
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) return DEFAULT_GH_MIRROR;
  return raw.endsWith('/') ? raw : `${raw}/`;
}

export function loadUpdateConfig(cacheDir, builtinUrl = '') {
  const fallback = {
    source: String(builtinUrl || '').trim(),
    mirrorPrefix: DEFAULT_GH_MIRROR,
    autoUpdate: true,
  };
  if (!cacheDir) return fallback;
  const cfgPath = path.join(cacheDir, UPDATE_CONFIG_FILENAME);
  if (!fs.existsSync(cfgPath)) return fallback;
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return fallback;
    return {
      source: typeof parsed.source === 'string' && parsed.source.trim() ? parsed.source.trim() : fallback.source,
      mirrorPrefix:
        typeof parsed.mirrorPrefix === 'string'
          ? parsed.mirrorPrefix.trim()
            ? normalizeMirrorPrefix(parsed.mirrorPrefix)
            : ''
          : fallback.mirrorPrefix,
      autoUpdate: typeof parsed.autoUpdate === 'boolean' ? parsed.autoUpdate : fallback.autoUpdate,
    };
  } catch {
    return fallback;
  }
}

export function saveUpdateConfig(cacheDir, { source = '', mirrorPrefix = DEFAULT_GH_MIRROR, autoUpdate = true } = {}) {
  const normalized = {
    source: String(source || '').trim(),
    mirrorPrefix: String(mirrorPrefix || '').trim() ? normalizeMirrorPrefix(mirrorPrefix) : '',
    autoUpdate: Boolean(autoUpdate),
  };
  if (cacheDir) {
    fs.mkdirSync(cacheDir, { recursive: true });
    const cfgPath = path.join(cacheDir, UPDATE_CONFIG_FILENAME);
    const tmp = `${cfgPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2), 'utf8');
    fs.renameSync(tmp, cfgPath);
  }
  return normalized;
}

function getHttpModule(urlString) {
  return new URL(urlString).protocol === 'http:' ? http : https;
}

function httpGetText(urlString, { timeoutMs = 12000, maxRedirects = 5, headers = {} } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let activeReq = null;
    let activeRes = null;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let url;
    try {
      url = new URL(urlString);
    } catch (err) {
      return done({ ok: false, status: 0, text: '', error: `无效 URL: ${err.message}` });
    }
    const mod = getHttpModule(urlString);
    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'http:' ? 80 : 443),
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: {
          'User-Agent': 'rift-draft-updater',
          Accept: 'application/json, text/plain, */*',
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        activeRes = res;
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location && maxRedirects > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, urlString).toString();
          httpGetText(nextUrl, { timeoutMs, maxRedirects: maxRedirects - 1, headers }).then(done);
          return;
        }
        const chunks = [];
        let ended = false;
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          ended = true;
          const text = Buffer.concat(chunks).toString('utf8');
          done({
            ok: status >= 200 && status < 300,
            status,
            text,
            finalUrl: urlString,
            error: status >= 200 && status < 300 ? null : `HTTP ${status}`,
          });
        });
        res.on('error', (err) => {
          done({ ok: false, status: 0, text: '', error: err?.message || '响应流读取失败' });
        });
        res.on('aborted', () => {
          done({ ok: false, status: 0, text: '', error: '连接提前中断' });
        });
        res.on('close', () => {
          if (!ended && !res.complete) {
            done({ ok: false, status: 0, text: '', error: '连接提前中断' });
          }
        });
      },
    );
    activeReq = req;
    req.on('timeout', () => {
      if (activeRes && !activeRes.destroyed) activeRes.destroy();
      req.destroy(new Error(`请求超时 (${timeoutMs}ms)`));
    });
    req.on('error', (err) => {
      if (activeReq && !activeReq.destroyed) activeReq.destroy();
      done({ ok: false, status: 0, text: '', error: err?.message || '请求失败' });
    });
    req.end();
  });
}

function downloadFileStream(urlString, destPath, { timeoutMs = 120000, maxRedirects = 5, onProgress = () => {} } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let activeReq = null;
    let activeRes = null;
    let ws = null;
    let resComplete = false;

    const cleanupFile = () => safeUnlink(destPath);

    const fail = (errorMsg) => {
      if (settled) return;
      settled = true;
      if (activeRes && !activeRes.destroyed) {
        try {
          activeRes.destroy();
        } catch {
          // ignore
        }
      }
      if (activeReq && !activeReq.destroyed) {
        try {
          activeReq.destroy();
        } catch {
          // ignore
        }
      }
      if (ws && !ws.destroyed) {
        ws.once('close', () => {
          cleanupFile();
          resolve({ ok: false, error: errorMsg });
        });
        try {
          ws.destroy();
        } catch {
          cleanupFile();
          resolve({ ok: false, error: errorMsg });
        }
        return;
      }
      cleanupFile();
      resolve({ ok: false, error: errorMsg });
    };

    const succeed = (bytes) => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, bytes });
    };

    let url;
    try {
      url = new URL(urlString);
    } catch (err) {
      return fail(`无效 URL: ${err.message}`);
    }
    const mod = getHttpModule(urlString);
    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'http:' ? 80 : 443),
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: {
          'User-Agent': 'rift-draft-updater',
          Accept: '*/*',
        },
        timeout: timeoutMs,
      },
      (res) => {
        activeRes = res;
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location && maxRedirects > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, urlString).toString();
          downloadFileStream(nextUrl, destPath, { timeoutMs, maxRedirects: maxRedirects - 1, onProgress }).then((r) => {
            if (settled) return;
            settled = true;
            resolve(r);
          });
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          return fail(`HTTP ${status}`);
        }

        const total = Number(res.headers['content-length'] || 0);
        let received = 0;
        let lastPct = -1;
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        ws = fs.createWriteStream(destPath);
        res.on('data', (chunk) => {
          received += chunk.length;
          if (total > 0) {
            const pct = Math.min(100, Math.floor((received / total) * 100));
            if (pct !== lastPct) {
              lastPct = pct;
              onProgress({ received, total, pct });
            }
          } else {
            onProgress({ received, total: 0, pct: 0 });
          }
        });
        res.on('end', () => {
          resComplete = true;
        });
        res.on('aborted', () => {
          fail('下载连接提前中断');
        });
        res.on('error', (err) => {
          fail(err?.message || '下载响应流异常');
        });
        res.on('close', () => {
          if (!resComplete && !res.complete) {
            fail('下载连接提前关闭');
          }
        });
        res.pipe(ws);
        ws.on('finish', () => {
          if (!resComplete && !res.complete) {
            return fail('下载连接提前中断');
          }
          if (total > 0 && received !== total) {
            return fail(`下载不完整（预期 ${total} B，实际 ${received} B）`);
          }
          ws.close(() => succeed(received));
        });
        ws.on('error', (err) => {
          fail(err?.message || '写入安装包失败');
        });
      },
    );
    activeReq = req;
    req.on('timeout', () => {
      fail(`下载超时 (${timeoutMs}ms)`);
    });
    req.on('error', (err) => {
      fail(err?.message || '下载请求失败');
    });
    req.end();
  });
}

function isLocalDirPath(source) {
  if (!source || /^https?:\/\//i.test(source)) return false;
  if (GH_REPO_RE.test(source) && !fs.existsSync(source)) return false;
  try {
    return fs.existsSync(source) && fs.statSync(source).isDirectory();
  } catch {
    return false;
  }
}

export function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  const data = fs.readFileSync(filePath);
  hash.update(data);
  return hash.digest('hex').toLowerCase();
}

export function verifyInstallerFile(
  filePath,
  expectedSha256 = null,
  { minBytes = 512 * 1024, requireSha256 = true } = {},
) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('安装包文件不存在');
  }
  const exp = normalizeSha256(expectedSha256);
  if (requireSha256 && !exp) {
    safeUnlink(filePath);
    throw new Error('缺少有效的安装包 SHA-256 校验值，已拒绝安装');
  }
  const st = fs.statSync(filePath);
  if (st.size < minBytes) {
    safeUnlink(filePath);
    throw new Error(`安装包体积异常 (${st.size} B)，可能下载不完整`);
  }
  const fd = fs.openSync(filePath, 'r');
  const magic = Buffer.alloc(2);
  try {
    fs.readSync(fd, magic, 0, 2, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (magic[0] !== 0x4d || magic[1] !== 0x5a) {
    safeUnlink(filePath);
    throw new Error('安装包文件头无效（非有效 Windows PE 可执行文件）');
  }
  const actualSha = computeFileSha256(filePath);
  if (exp && actualSha !== exp) {
    safeUnlink(filePath);
    throw new Error(`安装包 SHA-256 校验不匹配（预期 ${exp.slice(0, 12)}...，实际 ${actualSha.slice(0, 12)}...）`);
  }
  return { ok: true, sizeBytes: st.size, sha256: actualSha };
}

function resolveManifestDownloadUrls(manifest, manifestUrl) {
  const urls = [];
  if (Array.isArray(manifest.mirrors)) {
    for (const u of manifest.mirrors) {
      if (typeof u === 'string' && /^https?:\/\//i.test(u.trim())) urls.push(u.trim());
    }
  }
  if (typeof manifest.downloadUrl === 'string' && manifest.downloadUrl.trim()) {
    urls.push(new URL(manifest.downloadUrl.trim(), manifestUrl).toString());
  } else if (typeof manifest.fileName === 'string' && manifest.fileName.trim()) {
    urls.push(new URL(manifest.fileName.trim(), manifestUrl).toString());
  }
  return [...new Set(urls)];
}

function parseAppBundleMeta(manifest, latestVersion) {
  const ab = manifest?.appBundle;
  if (!ab || typeof ab !== 'object') return null;
  const sha256 = normalizeSha256(ab.sha256);
  const fileName = String(ab.fileName || `RiftDraft-App-v${latestVersion}.zip`).trim();
  if (!sha256 || !fileName || /[\\/]/.test(fileName) || fileName.includes('..')) return null;
  return {
    fileName,
    sizeBytes: Number(ab.sizeBytes) > 0 ? Number(ab.sizeBytes) : 0,
    sha256,
    minRuntime: String(ab.minRuntime || '1').trim(),
  };
}

export function verifyAppBundleZip(filePath, expectedSha256 = null, { minBytes = 4096 } = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('轻量增量包文件不存在');
  }
  const exp = normalizeSha256(expectedSha256);
  if (!exp) {
    safeUnlink(filePath);
    throw new Error('缺少有效的轻量增量包 SHA-256 校验值');
  }
  const st = fs.statSync(filePath);
  if (st.size < minBytes) {
    safeUnlink(filePath);
    throw new Error(`轻量增量包体积异常 (${st.size} B)`);
  }
  const fd = fs.openSync(filePath, 'r');
  const magic = Buffer.alloc(4);
  try {
    fs.readSync(fd, magic, 0, 4, 0);
  } finally {
    fs.closeSync(fd);
  }
  // ZIP local file header magic: PK\x03\x04
  if (magic[0] !== 0x50 || magic[1] !== 0x4b || magic[2] !== 0x03 || magic[3] !== 0x04) {
    safeUnlink(filePath);
    throw new Error('轻量增量包文件头无效（非有效 ZIP 压缩包）');
  }
  const actualSha = computeFileSha256(filePath);
  if (actualSha !== exp) {
    safeUnlink(filePath);
    throw new Error(`轻量增量包 SHA-256 校验不匹配（预期 ${exp.slice(0, 12)}...，实际 ${actualSha.slice(0, 12)}...）`);
  }
  return { ok: true, sizeBytes: st.size, sha256: actualSha };
}

function extractZipSafely(zipPath, destDir) {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  const quotePs = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.IO.Compression',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `$destFull = [System.IO.Path]::GetFullPath(${quotePs(destDir)})`,
    `$zip = [System.IO.Compression.ZipFile]::OpenRead(${quotePs(zipPath)})`,
    'try {',
    '  foreach ($entry in $zip.Entries) {',
    '    $rel = $entry.FullName -replace "/", "\\"',
    '    if ([string]::IsNullOrEmpty($rel)) { continue }',
    '    $outPath = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($destFull, $rel))',
    '    if (-not $outPath.StartsWith($destFull + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase) -and -not [string]::Equals($outPath, $destFull, [System.StringComparison]::OrdinalIgnoreCase)) {',
    '      throw "Zip slip detected: $($entry.FullName)"',
    '    }',
    '    if ($rel.EndsWith("\\")) { [System.IO.Directory]::CreateDirectory($outPath) | Out-Null; continue }',
    '    $parent = [System.IO.Path]::GetDirectoryName($outPath)',
    '    if ($parent) { [System.IO.Directory]::CreateDirectory($parent) | Out-Null }',
    '    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $outPath, $true)',
    '  }',
    '} finally { $zip.Dispose() }',
  ].join('; ');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.status !== 0) {
    fs.rmSync(destDir, { recursive: true, force: true });
    throw new Error(`解压轻量增量包失败：${(res.stderr || res.stdout || `exit ${res.status}`).trim()}`);
  }
}

export async function checkForUpdate({
  currentVersion,
  source,
  mirrorPrefix = DEFAULT_GH_MIRROR,
  mirrors = null,
  releaseBaseUrl = DEFAULT_RELEASE_BASE_URL,
  apiBaseUrl = DEFAULT_API_BASE_URL,
  timeoutMs = 8000,
} = {}) {
  const src = String(source || '').trim();
  const mirror = String(mirrorPrefix || '').trim() ? normalizeMirrorPrefix(mirrorPrefix) : '';
  if (!src) {
    return {
      ok: false,
      currentVersion,
      hasUpdate: false,
      error: '尚未配置更新源。国内无代理环境建议填写：国内对象存储/Gitee 的 latest.json 地址、局域网/本地安装包目录路径，或 GitHub 仓库（如 owner/repo，默认尝试镜像加速）。',
    };
  }

  // 1. 本地 / 局域网目录源
  if (isLocalDirPath(src)) {
    const manifestPath = path.join(src, 'latest.json');
    if (fs.existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        const latestVersion = String(manifest.version || '').trim().replace(/^v/i, '');
        const fileName = String(manifest.fileName || `RiftDraft-Setup-v${latestVersion}.exe`).trim();
        const candidatePath = path.join(src, fileName);
        if (latestVersion && fs.existsSync(candidatePath)) {
          const abMeta = parseAppBundleMeta(manifest, latestVersion);
          const localAppZip = abMeta ? path.join(src, abMeta.fileName) : null;
          const appBundle =
            abMeta && localAppZip && fs.existsSync(localAppZip)
              ? { ...abMeta, localFilePath: localAppZip, downloadUrl: null, downloadCandidates: [] }
              : null;
          return {
            ok: true,
            mode: 'local',
            currentVersion,
            latestVersion,
            hasUpdate: compareVersions(latestVersion, currentVersion) > 0,
            fileName,
            localFilePath: candidatePath,
            downloadUrl: null,
            downloadCandidates: [],
            sha256: normalizeSha256(manifest.sha256),
            appBundle,
            notes: typeof manifest.notes === 'string' ? manifest.notes : '',
          };
        }
      } catch {
        // fall back to directory scan
      }
    }

    let best = null;
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const m = entry.name.match(SETUP_FILE_RE);
      if (!m) continue;
      const ver = m[1];
      if (!best || compareVersions(ver, best.latestVersion) > 0) {
        best = {
          latestVersion: ver,
          fileName: entry.name,
          localFilePath: path.join(src, entry.name),
        };
      }
    }
    if (!best) {
      return { ok: false, currentVersion, hasUpdate: false, error: '该目录下未找到 latest.json 或 RiftDraft-Setup-v*.exe 安装包' };
    }
    return {
      ok: true,
      mode: 'local',
      currentVersion,
      latestVersion: best.latestVersion,
      hasUpdate: compareVersions(best.latestVersion, currentVersion) > 0,
      fileName: best.fileName,
      localFilePath: best.localFilePath,
      downloadUrl: null,
      downloadCandidates: [],
      sha256: null,
      notes: '从本地/局域网目录检测到安装包',
    };
  }

  // 2. 自定义 HTTP/HTTPS latest.json URL
  if (/^https?:\/\//i.test(src)) {
    const res = await httpGetText(src, { timeoutMs: Math.max(timeoutMs, 12000) });
    if (!res.ok) {
      return { ok: false, currentVersion, hasUpdate: false, error: `拉取更新清单失败：${res.error}` };
    }
    let manifest;
    try {
      manifest = JSON.parse(res.text);
    } catch (err) {
      return { ok: false, currentVersion, hasUpdate: false, error: `更新清单 JSON 解析失败：${err.message}` };
    }
    const latestVersion = String(manifest.version || '').trim().replace(/^v/i, '');
    if (!latestVersion) {
      return { ok: false, currentVersion, hasUpdate: false, error: '更新清单缺少 version 字段' };
    }
    const sha256 = normalizeSha256(manifest.sha256);
    if (!sha256) {
      return { ok: false, currentVersion, hasUpdate: false, error: '更新清单缺少有效的 sha256 校验值，已拒绝该更新源' };
    }
    const downloadCandidates = resolveManifestDownloadUrls(manifest, res.finalUrl || src);
    if (downloadCandidates.length === 0) {
      return { ok: false, currentVersion, hasUpdate: false, error: '更新清单缺少 downloadUrl / fileName' };
    }
    const abMeta = parseAppBundleMeta(manifest, latestVersion);
    const appBundle = abMeta
      ? (() => {
          const url = new URL(abMeta.fileName, res.finalUrl || src).toString();
          return { ...abMeta, localFilePath: null, downloadUrl: url, downloadCandidates: [url] };
        })()
      : null;
    return {
      ok: true,
      mode: 'url',
      currentVersion,
      latestVersion,
      hasUpdate: compareVersions(latestVersion, currentVersion) > 0,
      fileName: String(manifest.fileName || `RiftDraft-Setup-v${latestVersion}.exe`),
      localFilePath: null,
      downloadUrl: downloadCandidates[0],
      downloadCandidates,
      sha256,
      appBundle,
      notes: typeof manifest.notes === 'string' ? manifest.notes : '',
    };
  }

  // 3. GitHub 仓库简写 owner/repo（多独立通道交叉校验 + 官方源优先 + 强制 SHA-256）
  const ghMatch = src.match(GH_REPO_RE);
  if (ghMatch) {
    const [, owner, repo] = ghMatch;
    const baseMirrors = Array.isArray(mirrors) ? mirrors : [mirror, ...DEFAULT_GH_MIRRORS];
    const mirrorList = [
      ...new Set(
        baseMirrors
          .filter(Boolean)
          .map((m) => normalizeMirrorPrefix(m))
          .filter(Boolean),
      ),
    ];
    const relBase = trimTrailingSlash(releaseBaseUrl) || DEFAULT_RELEASE_BASE_URL;
    const apiBase = trimTrailingSlash(apiBaseUrl) || DEFAULT_API_BASE_URL;
    const rawManifestUrl = `${relBase}/${owner}/${repo}/releases/latest/download/latest.json`;
    const apiUrl = `${apiBase}/repos/${owner}/${repo}/releases/latest`;

    const fetchManifestChannel = async (url, { isOfficial, channelKey }) => {
      const res = await httpGetText(url, { timeoutMs });
      if (!res.ok) return { ok: false, isOfficial, channelKey, error: res.error || 'fetch error' };
      try {
        const manifest = JSON.parse(res.text);
        const latestVersion = String(manifest.version || '').trim().replace(/^v/i, '');
        if (!latestVersion) return { ok: false, isOfficial, channelKey, error: '缺少 version' };
        const sha256 = normalizeSha256(manifest.sha256);
        if (!sha256) return { ok: false, isOfficial, channelKey, error: '缺少有效 sha256' };
        const fileName = String(manifest.fileName || `RiftDraft-Setup-v${latestVersion}.exe`);
        const directExeUrl = `${relBase}/${owner}/${repo}/releases/download/v${latestVersion}/${fileName}`;
        return {
          ok: true,
          isOfficial,
          channelKey,
          sourceType: 'manifest',
          latestVersion,
          fileName,
          directExeUrl,
          sha256,
          appBundleMeta: parseAppBundleMeta(manifest, latestVersion),
          notes: typeof manifest.notes === 'string' ? manifest.notes : '',
        };
      } catch (err) {
        return { ok: false, isOfficial, channelKey, error: err.message };
      }
    };

    const fetchOfficialApiChannel = async () => {
      const apiRes = await httpGetText(apiUrl, {
        timeoutMs,
        headers: { Accept: 'application/vnd.github+json' },
      });
      if (!apiRes.ok) {
        return { ok: false, isOfficial: true, channelKey: 'official-api', error: apiRes.error || 'API fetch error' };
      }
      try {
        const rel = JSON.parse(apiRes.text);
        const latestVersion = String(rel.tag_name || '').trim().replace(/^v/i, '');
        const asset = (rel.assets || []).find((a) => a && SETUP_FILE_RE.test(a.name || ''));
        if (!latestVersion || !asset?.browser_download_url) {
          return { ok: false, isOfficial: true, channelKey: 'official-api', error: 'API 未找到安装包资产' };
        }
        const sha256 = normalizeSha256(asset.digest);
        if (!sha256) {
          return { ok: false, isOfficial: true, channelKey: 'official-api', error: 'GitHub API 资产缺少 sha256 digest' };
        }
        return {
          ok: true,
          isOfficial: true,
          channelKey: 'official-api',
          sourceType: 'api',
          latestVersion,
          fileName: asset.name,
          directExeUrl: asset.browser_download_url,
          sha256,
          notes: typeof rel.body === 'string' ? rel.body.slice(0, 600) : '',
        };
      } catch (err) {
        return { ok: false, isOfficial: true, channelKey: 'official-api', error: err.message };
      }
    };

    const tasks = [
      fetchManifestChannel(rawManifestUrl, { isOfficial: true, channelKey: 'official-release' }),
      fetchOfficialApiChannel(),
      ...mirrorList.map((m) =>
        fetchManifestChannel(`${m}${rawManifestUrl}`, { isOfficial: false, channelKey: getHostKey(m) }),
      ),
    ];

    const results = await Promise.all(tasks);
    const validOfficial = results.filter((r) => r.ok && r.isOfficial);
    const validMirrors = results.filter((r) => r.ok && !r.isOfficial);
    const lastErr = results.filter((r) => !r.ok).map((r) => r.error).filter(Boolean)[0] || '所有通道均不可用';

    let chosen = null;

    if (validOfficial.length > 0) {
      // 按版本分组校验 SHA-256：发布刚完成时官方清单与 GitHub API 可能短时存在新旧版本缓存差，仅在同版本哈希冲突时中止
      const officialVersionHashes = new Map();
      for (const r of validOfficial) {
        if (!officialVersionHashes.has(r.latestVersion)) officialVersionHashes.set(r.latestVersion, new Set());
        officialVersionHashes.get(r.latestVersion).add(r.sha256);
      }
      for (const set of officialVersionHashes.values()) {
        if (set.size > 1) {
          return {
            ok: false,
            currentVersion,
            hasUpdate: false,
            error: '官方清单与 GitHub API 返回的 SHA-256 不一致，已中止更新',
          };
        }
      }
      validOfficial.sort((a, b) => compareVersions(b.latestVersion, a.latestVersion));
      const topVersion = validOfficial[0].latestVersion;
      const topOfficial = validOfficial.filter((r) => r.latestVersion === topVersion);
      chosen = topOfficial.find((r) => r.sourceType === 'manifest') || topOfficial[0];
      const conflictingMirror = validMirrors.find(
        (m) => m.latestVersion === chosen.latestVersion && m.sha256 !== chosen.sha256,
      );
      if (conflictingMirror) {
        return {
          ok: false,
          currentVersion,
          hasUpdate: false,
          error: '检测到镜像返回的安装包校验值与官方不一致，已中止更新',
        };
      }
    } else if (validMirrors.length > 0) {
      // 按独立镜像域名去重，防止同一域名的不同前缀被重复计数
      const byHost = new Map();
      for (const m of validMirrors) {
        const existing = byHost.get(m.channelKey);
        if (!existing) {
          byHost.set(m.channelKey, m);
        } else if (existing.latestVersion === m.latestVersion && existing.sha256 !== m.sha256) {
          return {
            ok: false,
            currentVersion,
            hasUpdate: false,
            error: '检测到不同镜像返回的安装包校验值不一致，已中止更新',
          };
        }
      }
      const uniqueMirrors = [...byHost.values()];
      // 按版本分组校验是否存在同版本不同哈希
      const versionHashes = new Map();
      for (const m of uniqueMirrors) {
        if (!versionHashes.has(m.latestVersion)) versionHashes.set(m.latestVersion, new Set());
        versionHashes.get(m.latestVersion).add(m.sha256);
      }
      for (const set of versionHashes.values()) {
        if (set.size > 1) {
          return {
            ok: false,
            currentVersion,
            hasUpdate: false,
            error: '检测到不同镜像返回的安装包校验值不一致，已中止更新',
          };
        }
      }
      // 选择版本号最高的候选，要求至少 2 个独立镜像主机对 (version, sha256) 达成一致
      uniqueMirrors.sort((a, b) => compareVersions(b.latestVersion, a.latestVersion));
      const topVersion = uniqueMirrors[0].latestVersion;
      const agreeing = uniqueMirrors.filter(
        (m) => m.latestVersion === topVersion && m.sha256 === uniqueMirrors[0].sha256,
      );
      if (agreeing.length < 2) {
        return {
          ok: false,
          currentVersion,
          hasUpdate: false,
          error: '仅 1 条镜像通道可用，无法交叉验证安装包校验值，请稍后重试',
        };
      }
      chosen = agreeing[0];
    }

    if (!chosen) {
      return { ok: false, currentVersion, hasUpdate: false, error: `检查更新失败（已自动尝试全部加速通道与直连）：${lastErr}` };
    }

    const candidates = [...new Set([...mirrorList.map((m) => `${m}${chosen.directExeUrl}`), chosen.directExeUrl])];
    const sameVerBundles = results
      .filter((r) => r.ok && r.latestVersion === chosen.latestVersion && r.appBundleMeta?.sha256)
      .map((r) => r.appBundleMeta);
    let appBundle = null;
    if (sameVerBundles.length > 0) {
      const abHashes = new Set(sameVerBundles.map((b) => b.sha256));
      if (abHashes.size > 1) {
        return {
          ok: false,
          currentVersion,
          hasUpdate: false,
          error: '检测到不同通道返回的轻量增量包 SHA-256 不一致，已中止更新',
        };
      }
      const picked = chosen.appBundleMeta || sameVerBundles[0];
      const directAppUrl = `${relBase}/${owner}/${repo}/releases/download/v${chosen.latestVersion}/${picked.fileName}`;
      const appCandidates = [...new Set([...mirrorList.map((m) => `${m}${directAppUrl}`), directAppUrl])];
      appBundle = {
        ...picked,
        localFilePath: null,
        downloadUrl: appCandidates[0],
        downloadCandidates: appCandidates,
      };
    }
    return {
      ok: true,
      mode: 'github',
      currentVersion,
      latestVersion: chosen.latestVersion,
      hasUpdate: compareVersions(chosen.latestVersion, currentVersion) > 0,
      fileName: chosen.fileName,
      localFilePath: null,
      downloadUrl: candidates[0],
      downloadCandidates: candidates,
      sha256: chosen.sha256,
      appBundle,
      notes: chosen.notes || '',
    };
  }

  return { ok: false, currentVersion, hasUpdate: false, error: '无法识别的更新源格式（支持本地目录、http/https latest.json 地址，或 owner/repo）' };
}

export async function downloadAndPrepareInstaller({
  updateInfo,
  onProgress = () => {},
  tempDir = path.join(os.tmpdir(), 'rift-draft-update'),
  minBytes = 512 * 1024,
} = {}) {
  if (!updateInfo?.latestVersion) {
    throw new Error('缺少更新信息，请先检查更新');
  }
  const safeName = String(updateInfo.fileName || `RiftDraft-Setup-v${updateInfo.latestVersion}.exe`).replace(/[^A-Za-z0-9._-]/g, '_');
  fs.mkdirSync(tempDir, { recursive: true });
  const destPath = path.join(tempDir, safeName);

  if (updateInfo.localFilePath) {
    onProgress('正在复制并校验本地安装包...');
    fs.copyFileSync(updateInfo.localFilePath, destPath);
    verifyInstallerFile(destPath, updateInfo.sha256, {
      minBytes,
      requireSha256: Boolean(updateInfo.sha256),
    });
    return { installerPath: destPath };
  }

  const expectedSha = normalizeSha256(updateInfo.sha256);
  if (!expectedSha) {
    throw new Error('缺少有效的安装包 SHA-256 校验值，已拒绝下载安装');
  }

  const candidates =
    Array.isArray(updateInfo.downloadCandidates) && updateInfo.downloadCandidates.length > 0
      ? updateInfo.downloadCandidates
      : updateInfo.downloadUrl
        ? [updateInfo.downloadUrl]
        : [];
  if (candidates.length === 0) {
    throw new Error('未找到可用的安装包下载地址');
  }

  let lastErr = '';
  for (let i = 0; i < candidates.length; i++) {
    const url = candidates[i];
    onProgress(i === 0 ? '正在下载新版本安装包...' : `主源失败，切换备用源下载 (${i + 1}/${candidates.length})...`);
    const dl = await downloadFileStream(url, destPath, {
      onProgress: ({ received, total, pct }) => {
        if (total > 0) {
          onProgress(`正在下载 (${pct}% · ${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB)...`);
        } else {
          onProgress(`正在下载 (${(received / 1048576).toFixed(1)} MB)...`);
        }
      },
    });
    if (dl.ok) {
      onProgress('正在校验安装包完整性...');
      try {
        verifyInstallerFile(destPath, expectedSha, { minBytes, requireSha256: true });
        return { installerPath: destPath };
      } catch (verErr) {
        safeUnlink(destPath);
        lastErr = verErr?.message || '安装包校验失败';
        continue;
      }
    }
    lastErr = dl.error || 'download failed';
  }

  throw new Error(`安装包下载失败：${lastErr}`);
}

export async function downloadAndStageAppBundle({
  updateInfo,
  installDir,
  onProgress = () => {},
  tempDir = path.join(os.tmpdir(), 'rift-draft-update'),
  minBytes = 4096,
} = {}) {
  const ab = updateInfo?.appBundle;
  if (!ab || !installDir) {
    throw new Error('缺少轻量增量包信息或安装目录');
  }
  const safeName = String(ab.fileName || `RiftDraft-App-v${updateInfo.latestVersion}.zip`).replace(/[^A-Za-z0-9._-]/g, '_');
  fs.mkdirSync(tempDir, { recursive: true });
  const destZip = path.join(tempDir, safeName);

  if (ab.localFilePath) {
    onProgress('正在复制并校验本地轻量更新包...');
    fs.copyFileSync(ab.localFilePath, destZip);
    verifyAppBundleZip(destZip, ab.sha256, { minBytes });
  } else {
    const expectedSha = normalizeSha256(ab.sha256);
    if (!expectedSha) {
      throw new Error('缺少有效的轻量增量包 SHA-256 校验值');
    }
    const candidates =
      Array.isArray(ab.downloadCandidates) && ab.downloadCandidates.length > 0
        ? ab.downloadCandidates
        : ab.downloadUrl
          ? [ab.downloadUrl]
          : [];
    if (candidates.length === 0) {
      throw new Error('未找到可用的轻量增量包下载地址');
    }

    let ok = false;
    let lastErr = '';
    for (let i = 0; i < candidates.length; i++) {
      const url = candidates[i];
      onProgress(
        i === 0 ? '正在下载轻量增量包...' : `主源失败，切换备用源下载轻量增量包 (${i + 1}/${candidates.length})...`,
      );
      const dl = await downloadFileStream(url, destZip, {
        onProgress: ({ received, total, pct }) => {
          if (total > 0) {
            onProgress(`正在下载轻量更新 (${pct}% · ${(received / 1024).toFixed(0)} / ${(total / 1024).toFixed(0)} KB)...`);
          } else {
            onProgress(`正在下载轻量更新 (${(received / 1024).toFixed(0)} KB)...`);
          }
        },
      });
      if (dl.ok) {
        onProgress('正在校验轻量更新包...');
        try {
          verifyAppBundleZip(destZip, expectedSha, { minBytes });
          ok = true;
          break;
        } catch (verErr) {
          safeUnlink(destZip);
          lastErr = verErr?.message || '增量包校验失败';
          continue;
        }
      }
      lastErr = dl.error || 'download failed';
    }
    if (!ok) {
      throw new Error(`轻量增量包下载失败：${lastErr}`);
    }
  }

  const stagingDir = path.join(installDir, 'app-staging');
  const pendingDir = path.join(installDir, 'app-pending');
  onProgress('正在解压轻量更新包...');
  extractZipSafely(destZip, stagingDir);

  if (
    !fs.existsSync(path.join(stagingDir, 'server.cjs')) ||
    !fs.existsSync(path.join(stagingDir, 'public', 'index.html'))
  ) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw new Error('轻量增量包内容不完整（缺少 server.cjs 或 public/index.html）');
  }

  fs.rmSync(pendingDir, { recursive: true, force: true });
  fs.renameSync(stagingDir, pendingDir);
  safeUnlink(destZip);
  return { stagedDir: pendingDir, version: updateInfo.latestVersion };
}

export function launchInstallerUpgrade({ installerPath, installDir, isInstalledSea = false } = {}) {
  const args = isInstalledSea && installDir
    ? ['--silent', '--install-dir', installDir, '--no-shortcut']
    : [];
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };
    let child;
    try {
      child = spawn(installerPath, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: Boolean(isInstalledSea),
      });
    } catch (err) {
      return finish(reject, new Error(`启动安装程序失败：${err?.message || err}`));
    }
    child.once('error', (err) => {
      finish(reject, new Error(`启动安装程序失败：${err?.message || err}`));
    });
    child.once('spawn', () => {
      try {
        child.unref();
      } catch {
        // ignore
      }
      finish(resolve, { launched: true, silent: args.length > 0, pid: child.pid });
    });
  });
}
