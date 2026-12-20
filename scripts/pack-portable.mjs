#!/usr/bin/env node
/**
 * 生成便携免代理分发包：
 * 1. 将 cache/draftgap-v5-slim.json 压缩为 data/draftgap-v5-slim.json.gz
 * 2. 复制静态中文目录缓存（gtimg-meta-zh.json / opgg-meta-zh.json）到 data/
 * 3. 构建干净的 dist/akari-draft-portable/（严格排除个人战绩 matches-*.json、probe-report.json、cache/、.git/）
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportSeedArchive } from '../src/lib/dataset.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(PROJECT_ROOT, 'cache');
const SEED_DIR = path.join(PROJECT_ROOT, 'data');
const DIST_DIR = path.join(PROJECT_ROOT, 'dist', 'akari-draft-portable');

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function fmtMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function main() {
  fs.mkdirSync(SEED_DIR, { recursive: true });

  const { bytesRaw, bytesGz, seedPath } = exportSeedArchive({
    cacheDir: CACHE_DIR,
    seedDir: SEED_DIR,
  });
  console.log(`种子缓存已生成: ${seedPath} (${fmtMb(bytesRaw)} -> ${fmtMb(bytesGz)})`);

  for (const metaFile of ['gtimg-meta-zh.json', 'opgg-meta-zh.json']) {
    const src = path.join(CACHE_DIR, metaFile);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(SEED_DIR, metaFile));
      console.log(`已复制静态目录: data/${metaFile}`);
    }
  }

  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  for (const f of ['package.json', 'start.bat', 'DESIGN.md']) {
    const src = path.join(PROJECT_ROOT, f);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(DIST_DIR, f));
    }
  }
  copyDirRecursive(path.join(PROJECT_ROOT, 'src'), path.join(DIST_DIR, 'src'));
  copyDirRecursive(path.join(PROJECT_ROOT, 'public'), path.join(DIST_DIR, 'public'));
  copyDirRecursive(SEED_DIR, path.join(DIST_DIR, 'data'));

  console.log(`便携免代理包已生成: ${DIST_DIR}`);
  console.log('已严格排除 cache/、matches-*.json、probe-report.json 等个人隐私文件。');
}

main();
