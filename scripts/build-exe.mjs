#!/usr/bin/env node
/**
 * 构建免装 Node.js 的单文件 dist/akari-draft.exe (Node 24 SEA)
 *
 * 关键步骤与顺序：
 * 1. 确保离线种子 data/draftgap-v5-slim.json.gz 与图标 assets/icon.ico 存在
 * 2. 用 esbuild 将多文件 ESM 打包为单个 CJS 文件 dist/build/sea-bundle.cjs
 * 3. 用 node --experimental-sea-config 生成 SEA blob 并内嵌 public/ 与 data/ 种子资源
 * 4. 复制 node.exe -> dist/akari-draft.exe 并剥离旧的 Authenticode 签名
 * 5. 先用 rcedit 写入自定义图标与版本信息
 * 6. 再用 postject 注入 NODE_SEA_BLOB（顺序不能颠倒，避免 PE 资源重写破坏 SEA blob）
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import { exportSeedArchive } from '../src/lib/dataset.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(PROJECT_ROOT, 'cache');
const SEED_DIR = path.join(PROJECT_ROOT, 'data');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const ASSETS_DIR = path.join(PROJECT_ROOT, 'assets');
const DIST_DIR = path.join(PROJECT_ROOT, 'dist');
const BUILD_DIR = path.join(DIST_DIR, 'build');
const OUT_EXE = path.join(DIST_DIR, 'rift-draft.exe');
const ICON_PATH = path.join(ASSETS_DIR, 'icon.ico');
const SEA_SENTINEL = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

function fmtMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function stripPeSignature(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) {
    throw new Error('无效的 PE 文件（缺少 MZ 头）');
  }
  const eLfanew = buf.readUInt32LE(0x3c);
  if (buf.readUInt32LE(eLfanew) !== 0x00004550) {
    throw new Error('无效的 PE 文件（缺少 PE\\0\\0 签名）');
  }
  const optHeader = eLfanew + 24;
  const magic = buf.readUInt16LE(optHeader);
  const isPe32Plus = magic === 0x20b;
  if (!isPe32Plus && magic !== 0x10b) {
    throw new Error(`不支持的 PE OptionalHeader magic: 0x${magic.toString(16)}`);
  }

  const dataDirOffset = optHeader + (isPe32Plus ? 112 : 96);
  const numDataDirs = buf.readUInt32LE(optHeader + (isPe32Plus ? 108 : 92));
  if (numDataDirs <= 4) {
    return { stripped: false, bytesRemoved: 0 };
  }

  // IMAGE_DIRECTORY_ENTRY_SECURITY = index 4 (offset 32)
  const secDirOffset = dataDirOffset + 32;
  const certOffset = buf.readUInt32LE(secDirOffset);
  const certSize = buf.readUInt32LE(secDirOffset + 4);
  if (certOffset === 0 || certSize === 0) {
    return { stripped: false, bytesRemoved: 0 };
  }

  // 清空 Security DataDirectory 与 PE CheckSum
  buf.writeUInt32LE(0, secDirOffset);
  buf.writeUInt32LE(0, secDirOffset + 4);
  buf.writeUInt32LE(0, optHeader + 64);

  if (certOffset + certSize === buf.length) {
    fs.writeFileSync(filePath, buf.subarray(0, certOffset));
    return { stripped: true, bytesRemoved: certSize };
  }
  fs.writeFileSync(filePath, buf);
  return { stripped: true, bytesRemoved: 0 };
}

function collectEmbeddedAssets() {
  const assets = {};
  const publicFiles = ['index.html', 'styles.css', 'app.js', 'icon.png', 'favicon.ico'];
  for (const name of publicFiles) {
    const full = path.join(PUBLIC_DIR, name);
    if (!fs.existsSync(full)) {
      throw new Error(`缺少静态资源: ${full}`);
    }
    assets[`public/${name}`] = full;
  }

  const seedRequired = path.join(SEED_DIR, 'draftgap-v5-packed.bin.gz');
  if (!fs.existsSync(seedRequired)) {
    throw new Error(`缺少离线种子: ${seedRequired}`);
  }
  assets['data/draftgap-v5-packed.bin.gz'] = seedRequired;

  for (const metaName of ['opgg-meta-zh.json', 'gtimg-meta-zh.json']) {
    const full = path.join(SEED_DIR, metaName);
    if (fs.existsSync(full)) {
      assets[`data/${metaName}`] = full;
    }
  }

  // 严格隐私断言：禁止打包任何个人战绩、探测报告或日志
  for (const key of Object.keys(assets)) {
    const lower = key.toLowerCase();
    if (
      lower.includes('matches-') ||
      lower.includes('trio-trial-') ||
      lower.includes('probe-report') ||
      lower.startsWith('logs/') ||
      lower.startsWith('cache/')
    ) {
      throw new Error(`安全拦截：检测到禁止打包的隐私文件 key=${key}`);
    }
  }
  return assets;
}

async function applyRcedit(exePath, iconPath, version) {
  const mod = await import('rcedit');
  const rceditFn = typeof mod.rcedit === 'function' ? mod.rcedit : mod.default;
  if (typeof rceditFn !== 'function') {
    throw new Error('无法找到 rcedit 可调用函数');
  }
  const winVer = `${version}.0`;
  await rceditFn(exePath, {
    icon: iconPath,
    'file-version': winVer,
    'product-version': winVer,
    'version-string': {
      CompanyName: 'RiftDraft',
      FileDescription: 'RiftDraft 国服 BP 助手',
      ProductName: 'RiftDraft',
      OriginalFilename: 'rift-draft.exe',
      InternalName: 'rift-draft',
    },
  });
}

async function injectSeaBlob(exePath, blobPath) {
  const blobBuf = fs.readFileSync(blobPath);
  const mod = await import('postject');
  const injectFn = typeof mod.inject === 'function' ? mod.inject : mod.default?.inject;
  if (typeof injectFn === 'function') {
    await injectFn(exePath, 'NODE_SEA_BLOB', blobBuf, {
      sentinelFuse: SEA_SENTINEL,
      overwrite: true,
    });
    return;
  }

  // Fallback to CLI binary if programmatic export isn't present
  const binPath = path.join(PROJECT_ROOT, 'node_modules', 'postject', 'dist', 'cli.js');
  const res = spawnSync(
    process.execPath,
    [
      binPath,
      exePath,
      'NODE_SEA_BLOB',
      blobPath,
      '--sentinel-fuse',
      SEA_SENTINEL,
      '--overwrite',
    ],
    { stdio: 'inherit' }
  );
  if (res.status !== 0) {
    throw new Error(`postject 注入失败，退出码=${res.status}`);
  }
}

async function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  const version = pkg.version || '0.5.0';

  if (!fs.existsSync(ICON_PATH)) {
    throw new Error(`缺少应用图标 ${ICON_PATH}，请先运行 npm run build:icon`);
  }

  fs.mkdirSync(SEED_DIR, { recursive: true });
  fs.mkdirSync(BUILD_DIR, { recursive: true });

  // 若本地已有 cache/draftgap-v5-packed.bin 或 draftgap-v5-slim.json，刷新二进制种子压缩包；若无则沿用现有 data/
  const packedCache = path.join(CACHE_DIR, 'draftgap-v5-packed.bin');
  const rawSlimCache = path.join(CACHE_DIR, 'draftgap-v5-slim.json');
  if (fs.existsSync(packedCache) || fs.existsSync(rawSlimCache)) {
    const exported = exportSeedArchive({ cacheDir: CACHE_DIR, seedDir: SEED_DIR });
    console.log(`[1/6] 已刷新二进制种子缓存 (${fmtMb(exported.bytesRaw)} -> ${fmtMb(exported.bytesGz)})`);
  } else {
    console.log('[1/6] 沿用现有 data/ 种子缓存');
  }
  for (const metaFile of ['gtimg-meta-zh.json', 'opgg-meta-zh.json']) {
    const src = path.join(CACHE_DIR, metaFile);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(SEED_DIR, metaFile));
    }
  }

  // Step 2: esbuild 单文件 CJS 打包
  const bundlePath = path.join(BUILD_DIR, 'sea-bundle.cjs');
  await esbuild({
    entryPoints: [path.join(PROJECT_ROOT, 'src', 'server.mjs')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    outfile: bundlePath,
    define: {
      'import.meta.url': '""',
      __APP_VERSION__: JSON.stringify(version),
      __APP_UPDATE_REPO__: JSON.stringify(pkg.updateRepo || '173673419-ui/Rift-Draft'),
      __AKARI_VERSION__: JSON.stringify(version),
    },
    logLevel: 'warning',
  });
  console.log(`[2/6] esbuild 打包完成: ${bundlePath} (${fmtMb(fs.statSync(bundlePath).size)})`);

  // Step 3: 生成 SEA 配置与 blob
  const assets = collectEmbeddedAssets();
  const seaConfigPath = path.join(BUILD_DIR, 'sea-config.json');
  const seaBlobPath = path.join(BUILD_DIR, 'sea-prep.blob');
  const seaConfig = {
    main: bundlePath,
    output: seaBlobPath,
    disableExperimentalSEAWarning: true,
    useCodeCache: false,
    assets,
  };
  fs.writeFileSync(seaConfigPath, JSON.stringify(seaConfig, null, 2), 'utf8');

  const seaRes = spawnSync(
    process.execPath,
    ['--experimental-sea-config', seaConfigPath],
    { stdio: 'inherit' }
  );
  if (seaRes.status !== 0) {
    throw new Error(`生成 SEA blob 失败，退出码=${seaRes.status}`);
  }
  console.log(
    `[3/6] SEA blob 已生成: ${seaBlobPath} (${fmtMb(fs.statSync(seaBlobPath).size)}, 内嵌 ${Object.keys(assets).length} 个资源)`
  );

  // Step 4: 复制 node.exe 并剥离旧签名
  if (fs.existsSync(OUT_EXE)) {
    fs.unlinkSync(OUT_EXE);
  }
  fs.copyFileSync(process.execPath, OUT_EXE);
  const sigInfo = stripPeSignature(OUT_EXE);
  console.log(
    `[4/6] 已复制 node.exe 并剥离签名 (stripped=${sigInfo.stripped}, removed=${sigInfo.bytesRemoved} B)`
  );

  // Step 5: 先写入图标与版本信息
  await applyRcedit(OUT_EXE, ICON_PATH, version);
  console.log(`[5/6] rcedit 已写入图标与版本信息 (v${version})`);

  // Step 6: 最后注入 NODE_SEA_BLOB
  await injectSeaBlob(OUT_EXE, seaBlobPath);
  const finalSize = fs.statSync(OUT_EXE).size;
  console.log(`[6/6] 构建完成: ${OUT_EXE} (${fmtMb(finalSize)})`);
}

main().catch((err) => {
  console.error('构建失败:', err.message || err);
  process.exit(1);
});
