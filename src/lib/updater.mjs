/**
 * 软件内检查更新与安装（国内免代理友好）
 * 支持三类更新源：
 *  1. 本地 / 局域网目录路径（优先读 latest.json，否则扫描 AkariDraft-Setup-v*.exe）
 *  2. 自定义 HTTP/HTTPS latest.json 清单 URL（如 Gitee / OSS / COS / R2）
 *  3. GitHub 仓库简写 owner/repo（优先走国内加速镜像，失败自动回退直连）
 */

import { spawn } from 'node:child_process';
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
    };
  } catch {
    return fallback;
  }
}

export function saveUpdateConfig(cacheDir, { source = '', mirrorPrefix = DEFAULT_GH_MIRROR } = {}) {
  const normalized = {
    source: String(source || '').trim(),
    mirrorPrefix: String(mirrorPrefix || '').trim() ? normalizeMirrorPrefix(mirrorPrefix) : '',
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
    let url;
    try {
      url = new URL(urlString);
    } catch (err) {
      return resolve({ ok: false, status: 0, text: '', error: `无效 URL: ${err.message}` });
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
          'User-Agent': 'akari-draft-updater',
          Accept: 'application/json, text/plain, */*',
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location && maxRedirects > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, urlString).toString();
          httpGetText(nextUrl, { timeoutMs, maxRedirects: maxRedirects - 1, headers }).then(resolve);
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            ok: status >= 200 && status < 300,
            status,
            text,
            finalUrl: urlString,
            error: status >= 200 && status < 300 ? null : `HTTP ${status}`,
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`请求超时 (${timeoutMs}ms)`)));
    req.on('error', (err) => resolve({ ok: false, status: 0, text: '', error: err.message }));
    req.end();
  });
}

function downloadFileStream(urlString, destPath, { timeoutMs = 120000, maxRedirects = 5, onProgress = () => {} } = {}) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(urlString);
    } catch (err) {
      return resolve({ ok: false, error: `无效 URL: ${err.message}` });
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
          'User-Agent': 'akari-draft-updater',
          Accept: '*/*',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location && maxRedirects > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, urlString).toString();
          downloadFileStream(nextUrl, destPath, { timeoutMs, maxRedirects: maxRedirects - 1, onProgress }).then(resolve);
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          return resolve({ ok: false, error: `HTTP ${status}` });
        }

        const total = Number(res.headers['content-length'] || 0);
        let received = 0;
        let lastPct = -1;
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        const ws = fs.createWriteStream(destPath);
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
        res.pipe(ws);
        ws.on('finish', () => {
          ws.close(() => resolve({ ok: true, bytes: received }));
        });
        ws.on('error', (err) => {
          try {
            fs.unlinkSync(destPath);
          } catch {
            // ignore
          }
          resolve({ ok: false, error: err.message });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`下载超时 (${timeoutMs}ms)`)));
    req.on('error', (err) => {
      try {
        if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
      } catch {
        // ignore
      }
      resolve({ ok: false, error: err.message });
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

export function verifyInstallerFile(filePath, expectedSha256 = null, { minBytes = 512 * 1024 } = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('安装包文件不存在');
  }
  const st = fs.statSync(filePath);
  if (st.size < minBytes) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // ignore
    }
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
    try {
      fs.unlinkSync(filePath);
    } catch {
      // ignore
    }
    throw new Error('安装包文件头无效（非有效 Windows PE 可执行文件）');
  }
  const actualSha = computeFileSha256(filePath);
  if (expectedSha256 && typeof expectedSha256 === 'string') {
    const exp = expectedSha256.trim().toLowerCase();
    if (exp && actualSha !== exp) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // ignore
      }
      throw new Error(`安装包 SHA-256 校验不匹配（预期 ${exp.slice(0, 12)}...，实际 ${actualSha.slice(0, 12)}...）`);
    }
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

export async function checkForUpdate({ currentVersion, source, mirrorPrefix = DEFAULT_GH_MIRROR } = {}) {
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
            sha256: typeof manifest.sha256 === 'string' ? manifest.sha256 : null,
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
    const res = await httpGetText(src, { timeoutMs: 12000 });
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
    const downloadCandidates = resolveManifestDownloadUrls(manifest, res.finalUrl || src);
    if (downloadCandidates.length === 0) {
      return { ok: false, currentVersion, hasUpdate: false, error: '更新清单缺少 downloadUrl / fileName' };
    }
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
      sha256: typeof manifest.sha256 === 'string' ? manifest.sha256 : null,
      notes: typeof manifest.notes === 'string' ? manifest.notes : '',
    };
  }

  // 3. GitHub 仓库简写 owner/repo（内置多条国内加速通道自动切换 + 直连兜底）
  const ghMatch = src.match(GH_REPO_RE);
  if (ghMatch) {
    const [, owner, repo] = ghMatch;
    const mirrorList = [
      ...new Set(
        [mirror, ...DEFAULT_GH_MIRRORS]
          .filter(Boolean)
          .map((m) => normalizeMirrorPrefix(m))
          .filter(Boolean),
      ),
    ];
    const rawManifestUrl = `https://github.com/${owner}/${repo}/releases/latest/download/latest.json`;
    const manifestUrls = [...mirrorList.map((m) => `${m}${rawManifestUrl}`), rawManifestUrl];
    let lastErr = '';

    for (const mUrl of manifestUrls) {
      const res = await httpGetText(mUrl, { timeoutMs: 8000 });
      if (!res.ok) {
        lastErr = res.error || 'fetch error';
        continue;
      }
      try {
        const manifest = JSON.parse(res.text);
        const latestVersion = String(manifest.version || '').trim().replace(/^v/i, '');
        if (!latestVersion) continue;
        const fileName = String(manifest.fileName || `RiftDraft-Setup-v${latestVersion}.exe`);
        const directExeUrl = `https://github.com/${owner}/${repo}/releases/latest/download/${fileName}`;
        const candidates = [...mirrorList.map((m) => `${m}${directExeUrl}`), directExeUrl];
        return {
          ok: true,
          mode: 'github',
          currentVersion,
          latestVersion,
          hasUpdate: compareVersions(latestVersion, currentVersion) > 0,
          fileName,
          localFilePath: null,
          downloadUrl: candidates[0],
          downloadCandidates: candidates,
          sha256: typeof manifest.sha256 === 'string' ? manifest.sha256 : null,
          notes: typeof manifest.notes === 'string' ? manifest.notes : '',
        };
      } catch (err) {
        lastErr = err.message;
      }
    }

    // 回退 GitHub Releases API
    const apiRes = await httpGetText(`https://api.github.com/repos/${owner}/${repo}/releases/latest`, {
      timeoutMs: 8000,
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (apiRes.ok) {
      try {
        const rel = JSON.parse(apiRes.text);
        const latestVersion = String(rel.tag_name || '').trim().replace(/^v/i, '');
        const asset = (rel.assets || []).find((a) => a && SETUP_FILE_RE.test(a.name || ''));
        if (latestVersion && asset?.browser_download_url) {
          const direct = asset.browser_download_url;
          const candidates = [...mirrorList.map((m) => `${m}${direct}`), direct];
          return {
            ok: true,
            mode: 'github',
            currentVersion,
            latestVersion,
            hasUpdate: compareVersions(latestVersion, currentVersion) > 0,
            fileName: asset.name,
            localFilePath: null,
            downloadUrl: candidates[0],
            downloadCandidates: candidates,
            sha256: null,
            notes: typeof rel.body === 'string' ? rel.body.slice(0, 600) : '',
          };
        }
      } catch (err) {
        lastErr = err.message;
      }
    } else {
      lastErr = apiRes.error || lastErr;
    }

    return { ok: false, currentVersion, hasUpdate: false, error: `检查更新失败（已自动尝试全部加速通道与直连）：${lastErr}` };
  }

  return { ok: false, currentVersion, hasUpdate: false, error: '无法识别的更新源格式（支持本地目录、http/https latest.json 地址，或 owner/repo）' };
}

export async function downloadAndPrepareInstaller({
  updateInfo,
  onProgress = () => {},
  tempDir = path.join(os.tmpdir(), 'rift-draft-update'),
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
    verifyInstallerFile(destPath, updateInfo.sha256);
    return { installerPath: destPath };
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
      verifyInstallerFile(destPath, updateInfo.sha256);
      return { installerPath: destPath };
    }
    lastErr = dl.error || 'download failed';
  }

  throw new Error(`安装包下载失败：${lastErr}`);
}

export function launchInstallerUpgrade({ installerPath, installDir, isInstalledSea = false } = {}) {
  const args = isInstalledSea && installDir
    ? ['--silent', '--install-dir', installDir, '--no-shortcut', '--no-registry']
    : [];
  const child = spawn(installerPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: Boolean(isInstalledSea),
  });
  child.unref();
  return { launched: true, silent: args.length > 0 };
}
