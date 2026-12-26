#!/usr/bin/env node
/**
 * 一键发布脚本：npm run release [-- --dry-run] [-- --message "xxx"] [-- --allow-branch] [-- --allow-new]
 * 自动完成：校验分支/版本号/隐私文件 -> 跑单元测试 -> 提交改动 -> 打 vX.Y.Z 标签 -> 推送 main 与 tag
 * 推送 tag 后由 GitHub Actions (.github/workflows/release.yml) 云端自动构建安装包并发布 Release。
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const PRIVATE_PATTERNS = [
  /(^|\/)cache(\/|$)/i,
  /(^|\/)logs(\/|$)/i,
  /matches-/i,
  /role-profile-/i,
  /squad-trust-/i,
  /trio-trial-/i,
  /squad-config\.json$/i,
  /probe-report/i,
  /-diagnostics\.json$/i,
];

// 发布使用 git add -A：新增文件只允许出现在这些目录，防止无关文件被一并公开
const RELEASE_DIRS = ['.github', 'assets', 'data', 'installer', 'public', 'scripts', 'src', 'tests'];

function runCapture(cmd, args) {
  const res = spawnSync(cmd, args, {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd),
  });
  return {
    status: res.status ?? 1,
    stdout: (res.stdout || '').trimEnd(), // 保留行首空格，git status 首行可能是 " M file"
    stderr: (res.stderr || '').trim(),
    error: res.error || null,
  };
}

function runInherit(cmd, args, label) {
  const res = spawnSync(cmd, args, {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd),
  });
  if (res.error) {
    throw new Error(`${label} 启动失败：${res.error.message}`);
  }
  if ((res.status ?? 1) !== 0) {
    throw new Error(`${label} 失败（退出码=${res.status ?? 1}）`);
  }
}

function parseDirtyFiles(statusOutput) {
  if (!statusOutput) return [];
  return statusOutput
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const filePart = line.slice(3).trim();
      const arrowIdx = filePart.lastIndexOf(' -> ');
      return (arrowIdx >= 0 ? filePart.slice(arrowIdx + 4) : filePart)
        .replace(/^"|"$/g, '')
        .replace(/\\/g, '/');
    });
}

function listNewFiles() {
  const list = (args) => {
    const res = runCapture('git', ['-c', 'core.quotePath=false', ...args]);
    if (res.status !== 0) throw new Error(`检查新增文件失败：${res.stderr || res.error?.message}`);
    return res.stdout.split(/\r?\n/).filter(Boolean);
  };
  return [
    ...list(['ls-files', '--others', '--exclude-standard']),
    ...list(['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=A', 'HEAD']),
  ];
}

function main() {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      message: { type: 'string', short: 'm', default: '' },
      'allow-branch': { type: 'boolean', default: false },
      'allow-new': { type: 'boolean', default: false },
    },
    strict: true,
  });

  const dryRun = Boolean(values['dry-run']);
  const allowBranch = Boolean(values['allow-branch']);

  const pkgPath = path.join(PROJECT_ROOT, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const version = String(pkg.version || '').trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`package.json 版本号格式非法：${version}`);
  }
  const repo = String(pkg.updateRepo || '173673419-ui/Rift-Draft').trim();
  const tag = `v${version}`;
  const commitMsg = String(values.message || '').trim() || `release: ${tag}`;

  // 1. 分支校验
  const branchRes = runCapture('git', ['branch', '--show-current']);
  if (branchRes.status !== 0) {
    throw new Error(`读取当前 Git 分支失败：${branchRes.stderr || branchRes.error?.message}`);
  }
  const currentBranch = branchRes.stdout;
  if (!allowBranch && currentBranch !== 'main') {
    throw new Error(`当前分支为 "${currentBranch}"，请在 main 分支执行发布（或加 --allow-branch 跳过）。`);
  }

  // 2. 标签重名校验
  const tagRes = runCapture('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`]);
  if (tagRes.status === 0) {
    throw new Error(`本地已存在标签 ${tag}，请先升级 package.json 中的 version 后再发布。`);
  }

  // 3. 隐私文件拦截
  const statusRes = runCapture('git', ['status', '--porcelain']);
  if (statusRes.status !== 0) {
    throw new Error(`检查 git status 失败：${statusRes.stderr || statusRes.error?.message}`);
  }
  const dirtyFiles = parseDirtyFiles(statusRes.stdout);
  const leaked = dirtyFiles.filter((f) => PRIVATE_PATTERNS.some((re) => re.test(f)));
  if (leaked.length > 0) {
    throw new Error(`安全拦截：检测到疑似隐私/临时文件，已中止发布：\n  - ${leaked.join('\n  - ')}`);
  }

  const unexpected = listNewFiles().filter((f) => !RELEASE_DIRS.includes(f.split('/')[0]) || !f.includes('/'));
  if (unexpected.length > 0 && !values['allow-new']) {
    throw new Error(
      `安全拦截：发现允许目录之外的新增文件，已中止发布：\n  - ${unexpected.join('\n  - ')}\n请移走或加入 .gitignore；确认需要公开时加 --allow-new。`,
    );
  }

  // 4. 运行自动化测试（避免 Node 24 shell:true + args 的 DEP0190 警告）
  console.log(`[1/5] 正在运行单元测试 (npm test)...`);
  const testFiles = fs
    .readdirSync(path.join(PROJECT_ROOT, 'tests'))
    .filter((f) => f.endsWith('.test.mjs'))
    .map((f) => path.join('tests', f));
  runInherit(process.execPath, ['--test', ...testFiles], '单元测试');

  if (dryRun) {
    console.log('\n[DRY-RUN] 检查全部通过，未修改任何 Git 状态。实际执行将完成以下操作：');
    console.log(`  - 分支：${currentBranch} / 目标版本：${tag}`);
    console.log(
      dirtyFiles.length > 0
        ? `  - 提交改动（${dirtyFiles.length} 个文件）：git add -A && git commit -m "${commitMsg}"`
        : '  - 工作区干净，跳过 git commit',
    );
    console.log(`  - 创建标签：git tag -a ${tag} -m "RiftDraft ${tag}"`);
    console.log(`  - 推送分支与标签：git push origin ${currentBranch} && git push origin ${tag}`);
    console.log(`  - 云端自动构建 Release：https://github.com/${repo}/actions`);
    return;
  }

  // 5. 提交、打标、推送
  if (dirtyFiles.length > 0) {
    console.log(`[2/5] 提交工作区改动（${dirtyFiles.length} 个文件）...`);
    runInherit('git', ['add', '-A'], 'git add');
    runInherit('git', ['commit', '-m', commitMsg], 'git commit');
  } else {
    console.log('[2/5] 工作区干净，跳过提交。');
  }

  console.log(`[3/5] 创建版本标签 ${tag}...`);
  runInherit('git', ['tag', '-a', tag, '-m', `RiftDraft ${tag}`], 'git tag');
  const tagCreated = true;

  try {
    console.log(`[4/5] 推送分支 ${currentBranch}...`);
    runInherit('git', ['push', 'origin', currentBranch], `git push origin ${currentBranch}`);

    console.log(`[5/5] 推送标签 ${tag}（触发 GitHub Actions 云端自动构建发布）...`);
    runInherit('git', ['push', 'origin', tag], `git push origin ${tag}`);
  } catch (pushErr) {
    if (tagCreated) {
      const rb = runCapture('git', ['tag', '-d', tag]);
      if (rb.status === 0) {
        console.error(`\n↩️  已自动回滚本地标签 ${tag}，排查网络后可直接重新执行 npm run release`);
      } else {
        console.error(`\n⚠️  本地标签 ${tag} 回滚失败：${rb.stderr || rb.stdout}`);
      }
    }
    throw pushErr;
  }

  console.log('\n✅ 推送完成！GitHub 云端正在自动构建安装包并创建 Release（通常 1~2 分钟）。');
  console.log(`   构建进度：https://github.com/${repo}/actions`);
  console.log(`   发布页面：https://github.com/${repo}/releases/tag/${tag}`);
}

try {
  main();
} catch (err) {
  console.error(`\n❌ 发布失败：${err?.message || err}`);
  process.exit(1);
}
