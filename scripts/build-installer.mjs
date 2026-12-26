#!/usr/bin/env node
/**
 * 构建 Windows 原生 GUI 安装器 dist/AkariDraft-Setup-v<version>.exe
 * - 使用系统内置 .NET Framework 4.x csc.exe 编译卸载器与安装器，无需额外安装 Inno Setup / NSIS
 * - 严格排除 cache/、matches-*.json、probe-report.json、logs/ 等个人隐私文件
 */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(PROJECT_ROOT, 'dist');
const BUILD_DIR = path.join(DIST_DIR, 'build');
const PAYLOAD_DIR = path.join(BUILD_DIR, 'payload');
const PAYLOAD_ZIP = path.join(BUILD_DIR, 'payload.zip');
const SEED_DIR = path.join(PROJECT_ROOT, 'data');
const ICON_PATH = path.join(PROJECT_ROOT, 'assets', 'icon.ico');
const APP_EXE = path.join(DIST_DIR, 'rift-draft.exe');
const APP_BUNDLE_SRC = path.join(BUILD_DIR, 'sea-bundle.cjs');
const APP_BUNDLE_DIR = path.join(BUILD_DIR, 'app-bundle');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const TRAY_EXE = path.join(BUILD_DIR, 'RiftDraft.exe');
const UNINSTALL_EXE = path.join(BUILD_DIR, 'uninstall.exe');
const RUNTIME_VERSION = '1';
const CSC_PATH = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';

function fmtMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function assertCleanPayload(dir) {
  const walk = (curr) => {
    for (const entry of fs.readdirSync(curr, { withFileTypes: true })) {
      const full = path.join(curr, entry.name);
      const rel = path.relative(dir, full).replace(/\\/g, '/').toLowerCase();
      if (
        rel.includes('matches-') ||
        rel.includes('role-profile-') ||
        rel.includes('squad-trust-') ||
        rel.includes('trio-trial-') ||
        rel.includes('squad-config') ||
        rel.includes('probe-report') ||
        rel.startsWith('cache/') ||
        rel.startsWith('logs/')
      ) {
        throw new Error(`安全拦截：安装包 payload 中包含隐私文件 ${rel}`);
      }
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
}

function runChecked(exe, args, label) {
  const res = spawnSync(exe, args, { stdio: 'inherit', cwd: PROJECT_ROOT });
  if (res.status !== 0) {
    throw new Error(`${label} 失败，退出码=${res.status}`);
  }
}

function createZipArchive(sourceDir, zipPath) {
  if (fs.existsSync(zipPath)) {
    fs.unlinkSync(zipPath);
  }
  const quotePs = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const psScript = [
    'Add-Type -AssemblyName System.IO.Compression',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `[System.IO.Compression.ZipFile]::CreateFromDirectory(${quotePs(sourceDir)}, ${quotePs(zipPath)}, [System.IO.Compression.CompressionLevel]::Optimal, $false)`,
  ].join('; ');
  runChecked(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    '压缩 payload.zip'
  );
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  const version = pkg.version || '0.5.0';
  const setupExe = path.join(DIST_DIR, `RiftDraft-Setup-v${version}.exe`);

  if (!fs.existsSync(CSC_PATH)) {
    throw new Error(`未找到 .NET Framework csc.exe: ${CSC_PATH}`);
  }
  if (!fs.existsSync(APP_EXE)) {
    throw new Error(`未找到 ${APP_EXE}，请先运行 npm run build:exe`);
  }
  if (!fs.existsSync(APP_BUNDLE_SRC)) {
    throw new Error(`未找到 ${APP_BUNDLE_SRC}，请先运行 npm run build:exe`);
  }
  if (!fs.existsSync(ICON_PATH)) {
    throw new Error(`未找到 ${ICON_PATH}，请先运行 npm run build:icon`);
  }

  fs.mkdirSync(BUILD_DIR, { recursive: true });

  // 0. 由 package.json 单点生成 C# 版本常量文件
  const buildVersionCs = path.join(BUILD_DIR, 'BuildVersion.cs');
  fs.writeFileSync(
    buildVersionCs,
    `namespace RiftDraftMeta { internal static class BuildVersion { public const string Value = "${version.replace(/"/g, '')}"; } }\r\n`,
    'utf8'
  );

  // 1. 编译系统托盘后台宿主 RiftDraft.exe（无黑框 WinForms 启动器）
  runChecked(
    CSC_PATH,
    [
      '/nologo',
      '/utf8output',
      '/codepage:65001',
      '/optimize+',
      '/target:winexe',
      '/platform:x64',
      `/win32icon:${ICON_PATH}`,
      `/resource:${ICON_PATH},RiftDraft.icon.ico`,
      '/r:System.Windows.Forms.dll',
      '/r:System.Drawing.dll',
      `/out:${TRAY_EXE}`,
      buildVersionCs,
      path.join(PROJECT_ROOT, 'installer', 'TrayHost.cs'),
    ],
    '编译 RiftDraft.exe'
  );
  console.log(`[1/5] 托盘宿主已编译: ${TRAY_EXE} (${Math.round(fs.statSync(TRAY_EXE).size / 1024)} KB)`);

  // 2. 编译卸载器
  runChecked(
    CSC_PATH,
    [
      '/nologo',
      '/utf8output',
      '/codepage:65001',
      '/optimize+',
      '/target:winexe',
      '/platform:x64',
      `/win32icon:${ICON_PATH}`,
      '/r:System.Windows.Forms.dll',
      '/r:System.Drawing.dll',
      `/out:${UNINSTALL_EXE}`,
      path.join(PROJECT_ROOT, 'installer', 'Uninstaller.cs'),
    ],
    '编译 uninstall.exe'
  );
  console.log(`[2/5] 卸载器已编译: ${UNINSTALL_EXE} (${Math.round(fs.statSync(UNINSTALL_EXE).size / 1024)} KB)`);

  // 3. 组装轻量业务增量包 app-bundle (server.cjs + public/ + app-meta.json) 与干净的 payload 目录
  const appZipName = `RiftDraft-App-v${version}.zip`;
  const appZipPath = path.join(DIST_DIR, appZipName);
  fs.rmSync(APP_BUNDLE_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(APP_BUNDLE_DIR, 'public'), { recursive: true });
  fs.copyFileSync(APP_BUNDLE_SRC, path.join(APP_BUNDLE_DIR, 'server.cjs'));
  const publicFiles = ['index.html', 'styles.css', 'app.js', 'icon.png', 'favicon.ico'];
  for (const name of publicFiles) {
    const src = path.join(PUBLIC_DIR, name);
    if (!fs.existsSync(src)) {
      throw new Error(`缺少静态资源: ${src}`);
    }
    fs.copyFileSync(src, path.join(APP_BUNDLE_DIR, 'public', name));
  }
  fs.writeFileSync(
    path.join(APP_BUNDLE_DIR, 'app-meta.json'),
    JSON.stringify({ version, minRuntime: RUNTIME_VERSION }, null, 2),
    'utf8'
  );
  assertCleanPayload(APP_BUNDLE_DIR);
  createZipArchive(APP_BUNDLE_DIR, appZipPath);
  const appZipBytes = fs.readFileSync(appZipPath);
  const appZipSha256 = crypto.createHash('sha256').update(appZipBytes).digest('hex');
  console.log(`[3/6] 轻量增量包已生成: ${appZipPath} (${Math.round(appZipBytes.length / 1024)} KB)`);

  fs.rmSync(PAYLOAD_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(PAYLOAD_DIR, 'data'), { recursive: true });
  fs.mkdirSync(path.join(PAYLOAD_DIR, 'runtime'), { recursive: true });
  fs.mkdirSync(path.join(PAYLOAD_DIR, 'app', 'public'), { recursive: true });
  fs.copyFileSync(TRAY_EXE, path.join(PAYLOAD_DIR, 'RiftDraft.exe'));
  fs.copyFileSync(UNINSTALL_EXE, path.join(PAYLOAD_DIR, 'uninstall.exe'));
  fs.copyFileSync(ICON_PATH, path.join(PAYLOAD_DIR, 'icon.ico'));

  // 分离式运行时（直接复用原始 node.exe，保留官方 Authenticode 签名）
  fs.copyFileSync(process.execPath, path.join(PAYLOAD_DIR, 'runtime', 'rift-draft-node.exe'));
  fs.writeFileSync(
    path.join(PAYLOAD_DIR, 'runtime', 'runtime.json'),
    JSON.stringify({ runtimeVersion: RUNTIME_VERSION }, null, 2),
    'utf8'
  );

  // 内置首版 app-bundle
  fs.copyFileSync(path.join(APP_BUNDLE_DIR, 'server.cjs'), path.join(PAYLOAD_DIR, 'app', 'server.cjs'));
  fs.copyFileSync(path.join(APP_BUNDLE_DIR, 'app-meta.json'), path.join(PAYLOAD_DIR, 'app', 'app-meta.json'));
  for (const name of publicFiles) {
    fs.copyFileSync(path.join(APP_BUNDLE_DIR, 'public', name), path.join(PAYLOAD_DIR, 'app', 'public', name));
  }

  const seedFiles = ['draftgap-v5-packed.bin.gz', 'opgg-meta-zh.json', 'gtimg-meta-zh.json'];
  for (const name of seedFiles) {
    const src = path.join(SEED_DIR, name);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(PAYLOAD_DIR, 'data', name));
    }
  }
  assertCleanPayload(PAYLOAD_DIR);
  console.log('[4/6] payload 目录组装完成（已通过隐私安全校验，已启用运行时/业务分离）');

  // 5. 压缩 payload.zip
  createZipArchive(PAYLOAD_DIR, PAYLOAD_ZIP);
  console.log(`[5/6] payload.zip 已生成 (${fmtMb(fs.statSync(PAYLOAD_ZIP).size)})`);

  // 6. 编译 GUI 安装器
  if (fs.existsSync(setupExe)) {
    fs.unlinkSync(setupExe);
  }
  runChecked(
    CSC_PATH,
    [
      '/nologo',
      '/utf8output',
      '/codepage:65001',
      '/optimize+',
      '/target:winexe',
      '/platform:x64',
      `/win32icon:${ICON_PATH}`,
      `/resource:${PAYLOAD_ZIP},RiftDraft.payload.zip`,
      `/resource:${ICON_PATH},RiftDraft.icon.ico`,
      '/r:System.Windows.Forms.dll',
      '/r:System.Drawing.dll',
      '/r:System.IO.Compression.dll',
      '/r:System.IO.Compression.FileSystem.dll',
      `/out:${setupExe}`,
      buildVersionCs,
      path.join(PROJECT_ROOT, 'installer', 'Installer.cs'),
    ],
    '编译安装器'
  );
  console.log(`[6/6] 安装包构建完成: ${setupExe} (${fmtMb(fs.statSync(setupExe).size)})`);

  // 生成配套更新清单 dist/latest.json（同时包含整包与 ~150 KB 增量热更新包信息）
  const setupBytes = fs.readFileSync(setupExe);
  const sha256 = crypto.createHash('sha256').update(setupBytes).digest('hex');
  const latestJson = {
    version,
    fileName: path.basename(setupExe),
    sizeBytes: setupBytes.length,
    sha256,
    appBundle: {
      fileName: appZipName,
      sizeBytes: appZipBytes.length,
      sha256: appZipSha256,
      minRuntime: RUNTIME_VERSION,
    },
    publishedAt: new Date().toISOString(),
    notes: pkg.description || `RiftDraft v${version}`,
  };
  const latestPath = path.join(DIST_DIR, 'latest.json');
  fs.writeFileSync(latestPath, JSON.stringify(latestJson, null, 2), 'utf8');
  console.log(
    `[+] 更新清单已生成: ${latestPath} (setup=${sha256.slice(0, 12)}..., appBundle=${appZipSha256.slice(0, 12)}...)`
  );
}

main();
