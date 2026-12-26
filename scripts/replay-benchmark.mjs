#!/usr/bin/env node
/**
 * RiftDraft 纯阵容分层、摇摆位与开黑协同回放基准 CLI
 * 用法：node scripts/replay-benchmark.mjs [--json] [--cache <战绩缓存目录>]
 * 例如用已安装版本的真实战绩：--cache "%LOCALAPPDATA%\\RiftDraft\\cache"（只读）
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCnTierStatsCache } from '../src/lib/cn-stats.mjs';
import { loadCachedDataset } from '../src/lib/dataset.mjs';
import { DEFAULT_CANDIDATE_FILTER, ROLE_LABELS } from '../src/lib/draft-engine.mjs';
import {
  buildDefaultReplayScenarios,
  buildReplayScenariosFromMatches,
  runDraftReplayBenchmark,
  runPartyReplay,
  sweepTierThresholds,
} from '../src/lib/draft-replay.mjs';
import { runTrioReplayBenchmark, sweepTrioCrossTierGap } from '../src/lib/trio-replay.mjs';
import { buildTrialCalibrationReport } from '../src/lib/trio-trial.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(ROOT, 'cache');
const DATA_DIR = path.join(ROOT, 'data');
const AS_JSON = process.argv.includes('--json');
const cacheArg = process.argv.indexOf('--cache');
const MATCHES_DIR = cacheArg > 0 && process.argv[cacheArg + 1] ? path.resolve(process.argv[cacheArg + 1]) : CACHE_DIR;

function loadOptionalMatches() {
  if (!fs.existsSync(MATCHES_DIR)) return [];
  const files = fs
    .readdirSync(MATCHES_DIR)
    .filter((f) => f.startsWith('matches-') && f.endsWith('.json'))
    .map((f) => {
      const fullPath = path.join(MATCHES_DIR, f);
      return { fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (files.length === 0) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(files[0].fullPath, 'utf8'));
    return Array.isArray(raw?.matches) ? raw.matches : [];
  } catch {
    return [];
  }
}

function loadOptionalTrialEntries() {
  if (!fs.existsSync(MATCHES_DIR)) return [];
  const files = fs
    .readdirSync(MATCHES_DIR)
    .filter((f) => f.startsWith('trio-trial-') && f.endsWith('.json'))
    .map((f) => path.join(MATCHES_DIR, f));
  const out = [];
  for (const fullPath of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      if (Array.isArray(raw?.entries)) out.push(...raw.entries);
    } catch {
      // ignore corrupt optional trial file
    }
  }
  return out;
}

const dataset = loadCachedDataset(CACHE_DIR, DATA_DIR);
if (!dataset?.champions) {
  console.error('未找到本地 DraftGap 数据集（cache/ 或 data/），无法运行回放基准。');
  process.exit(1);
}

const matches = loadOptionalMatches();
const defaultScenarios = buildDefaultReplayScenarios();
const defaultReport = runDraftReplayBenchmark({
  dataset,
  scenarios: defaultScenarios,
  matches,
});
const sweep = sweepTierThresholds({
  dataset,
  scenarios: defaultScenarios,
  matches,
});

const historyScenarios = buildReplayScenariosFromMatches(matches, dataset, { maxScenarios: 40 });
const historyReport =
  historyScenarios.length > 0
    ? runDraftReplayBenchmark({
        dataset,
        scenarios: historyScenarios,
        matches,
      })
    : null;

const cnStats = loadCnTierStatsCache(CACHE_DIR, '26');
const hybridReport = cnStats
  ? runDraftReplayBenchmark({
      dataset,
      scenarios: defaultScenarios,
      matches,
      cnStats,
      dataSource: 'hybrid',
    })
  : null;

const partyReport = matches.length > 0 ? runPartyReplay({ dataset, matches, cnStats }) : null;
const trioSweep = sweepTrioCrossTierGap({ dataset, cnStats });
const trioReport = runTrioReplayBenchmark({ dataset, cnStats });
const trialEntries = loadOptionalTrialEntries();
const trialReport = trialEntries.length > 0 ? buildTrialCalibrationReport(trialEntries) : null;

const invariantViolations = partyReport
  ? partyReport.blindRisk.scoreInvariantViolations + partyReport.futurePairing.scoreInvariantViolations
  : 0;
const trioViolations = trioReport.violations.total;
const violations =
  (partyReport ? partyReport.blindRisk.crossTierViolations + partyReport.futurePairing.crossTierViolations : 0) +
  defaultReport.tieredVsPure.crossTierViolations +
  (historyReport ? historyReport.tieredVsPure.crossTierViolations : 0) +
  (hybridReport ? hybridReport.tieredVsPure.crossTierViolations : 0) +
  trioViolations;

if (AS_JSON) {
  console.log(
    JSON.stringify(
      {
        patchVersion: dataset.patchVersion,
        championCount: Object.keys(dataset.champions).length,
        filterCoverageByRole: defaultReport.filterCoverageByRole,
        defaultReport,
        hybridReport,
        sweep,
        historyReport,
        partyReport,
        trioSweep,
        trioReport,
        trialReport,
      },
      null,
      2,
    ),
  );
  process.exit(violations + invariantViolations > 0 ? 1 : 0);
}

console.log(`=== RiftDraft v0.9.0 纯阵容评分回放基准 (patch ${dataset.patchVersion}, ${Object.keys(dataset.champions).length} 英雄) ===`);
const cov = [0, 1, 2, 3, 4]
  .map((r) => `${ROLE_LABELS[r]}:${defaultReport.filterCoverageByRole[r]}`)
  .join(' | ');
console.log(`外服常规榜覆盖 (>=${defaultReport.config.minRoleGames}场，自身分路占比 >=${defaultReport.config.minRoleShare * 100}%，整路选取占比 >=${DEFAULT_CANDIDATE_FILTER.minLanePickShare * 100}%): ${cov}`);

console.log('\n--- 阈值扫描 (默认 20 场景, auxCapElo=' + defaultReport.config.auxCapElo + ') ---');
for (const row of sweep) {
  console.log(
    `gap=${String(row.tierGapElo).padStart(2)} | avgT1=${String(row.avgTier1Size).padStart(4)} | top1Chg=${row.top1ChangeCount}/${defaultReport.scenarioCount} (${(row.top1ChangeRate * 100).toFixed(0)}%) | avgLoss=${row.avgTop1DraftLossElo.toFixed(2)} Elo | maxLoss=${row.maxTop1DraftLossElo.toFixed(2)} Elo | crossViol=${row.crossTierViolations} (legacy=${row.legacyCrossTierViolations})`,
  );
}

console.log('\n--- 默认 20 场景对比 (gap=' + defaultReport.config.tierGapElo + ' Elo) ---');
console.log(
  `tiered(v0.9.0) vs pure : top1Chg=${defaultReport.tieredVsPure.top1ChangeCount}/${defaultReport.scenarioCount} | avgLoss=${defaultReport.tieredVsPure.avgTop1DraftLossElo} Elo (${defaultReport.tieredVsPure.avgTop1DraftLossWrPct.toFixed(2)}%) | maxLoss=${defaultReport.tieredVsPure.maxTop1DraftLossElo} Elo | top3Overlap=${(defaultReport.tieredVsPure.top3OverlapRate * 100).toFixed(1)}% | crossViol=${defaultReport.tieredVsPure.crossTierViolations}`,
);
console.log(
  `legacyAdditive vs pure : top1Chg=${defaultReport.legacyVsPure.top1ChangeCount}/${defaultReport.scenarioCount} | avgLoss=${defaultReport.legacyVsPure.avgTop1DraftLossElo} Elo (${defaultReport.legacyVsPure.avgTop1DraftLossWrPct.toFixed(2)}%) | maxLoss=${defaultReport.legacyVsPure.maxTop1DraftLossElo} Elo | top3Overlap=${(defaultReport.legacyVsPure.top3OverlapRate * 100).toFixed(1)}% | crossViol=${defaultReport.legacyVsPure.crossTierViolations}`,
);
console.log(
  `flexWeighted vs best   : flexScenarios=${defaultReport.flexVsBestComp.flexScenarioCount} | avgComps=${defaultReport.flexVsBestComp.avgEnemyCompCount} | top1Chg=${defaultReport.flexVsBestComp.top1ChangeCount} | meanDiff=${defaultReport.flexVsBestComp.meanAbsDeltaDiffElo} Elo | maxDiff=${defaultReport.flexVsBestComp.maxAbsDeltaDiffElo} Elo`,
);

if (hybridReport) {
  let top1Diffs = 0;
  for (let i = 0; i < Math.min(defaultReport.perScenario.length, hybridReport.perScenario.length); i += 1) {
    if (defaultReport.perScenario[i].tieredTop1 !== hybridReport.perScenario[i].tieredTop1) {
      top1Diffs += 1;
    }
  }
  console.log(`\n--- 混合模式对照 (国服翡翠+ 101 校准 + DraftGap 交互 vs 纯外服 DraftGap, ${hybridReport.scenarioCount} 场景) ---`);
  console.log(
    `hybrid(v0.9.1) vs pure : avgT1=${hybridReport.avgTier1Size} | top1Chg=${hybridReport.tieredVsPure.top1ChangeCount}/${hybridReport.scenarioCount} | avgLoss=${hybridReport.tieredVsPure.avgTop1DraftLossElo} Elo (${hybridReport.tieredVsPure.avgTop1DraftLossWrPct.toFixed(2)}%) | maxLoss=${hybridReport.tieredVsPure.maxTop1DraftLossElo} Elo | crossViol=${hybridReport.tieredVsPure.crossTierViolations}`,
  );
  console.log(
    `hybrid vs global       : tieredTop1Diff=${top1Diffs}/${hybridReport.scenarioCount} | legacyCrossViol=${hybridReport.legacyVsPure.crossTierViolations} | flexMeanDiff=${hybridReport.flexVsBestComp.meanAbsDeltaDiffElo} Elo`,
  );
}

if (historyReport) {
  console.log(`\n--- 本地脱敏历史战绩回放 (${historyReport.scenarioCount} 场景，按对局时间严格截断既往战绩) ---`);
  console.log(
    `tiered(v0.9.0) vs pure : avgT1=${historyReport.avgTier1Size} | top1Chg=${historyReport.tieredVsPure.top1ChangeCount}/${historyReport.scenarioCount} | avgLoss=${historyReport.tieredVsPure.avgTop1DraftLossElo} Elo (${historyReport.tieredVsPure.avgTop1DraftLossWrPct.toFixed(2)}%) | maxLoss=${historyReport.tieredVsPure.maxTop1DraftLossElo} Elo | crossViol=${historyReport.tieredVsPure.crossTierViolations}`,
  );
  console.log(
    `legacyAdditive vs pure : top1Chg=${historyReport.legacyVsPure.top1ChangeCount}/${historyReport.scenarioCount} | avgLoss=${historyReport.legacyVsPure.avgTop1DraftLossElo} Elo (${historyReport.legacyVsPure.avgTop1DraftLossWrPct.toFixed(2)}%) | maxLoss=${historyReport.legacyVsPure.maxTop1DraftLossElo} Elo | crossViol=${historyReport.legacyVsPure.crossTierViolations}`,
  );
  console.log(
    `flexWeighted vs best   : flexScenarios=${historyReport.flexVsBestComp.flexScenarioCount} | avgComps=${historyReport.flexVsBestComp.avgEnemyCompCount} | top1Chg=${historyReport.flexVsBestComp.top1ChangeCount} | meanDiff=${historyReport.flexVsBestComp.meanAbsDeltaDiffElo} Elo | maxDiff=${historyReport.flexVsBestComp.maxAbsDeltaDiffElo} Elo`,
  );
} else {
  console.log('\n--- 未检测到本地战绩缓存，跳过历史对局回放 ---');
}

if (partyReport) {
  const pct = (n) => `${(n * 100).toFixed(1)}%`;
  const ab = (r) => `top1Chg=${r.top1Changes}/${r.samples}（${r.distinctSwaps} 种换人） | 变化时实战得分 ${r.avgGainWhenChanged} − 阵容代价 ${r.avgDraftCostWhenChanged} = 净 ${r.avgNetWhenChanged} ± ${r.netStandardError ?? '--'} Elo | crossViol=${r.crossTierViolations}`;
  console.log('\n--- v0.12.0 开黑英雄池 / 盲选风险 / 后续搭配 (按对局时间截断) ---');
  const { pool } = partyReport;
  if (pool.samples > 0) {
    const row = (r) => `${pct(r.hitRate)} (${r.hits}/${pool.samples}，平均 ${r.avgListSize} 名)`;
    console.log(`队友英雄命中率   : 样本=${pool.samples} | 队友=${pool.distinctTeammates} 名 | 每名队友至少 ${pool.conditions.minPriorSharedGames} 局既往共同排位`);
    for (const r of pool.equalSize) {
      console.log(`  等长 Top ${r.size}     : 分路池=${row(r.rolePool)} | 最近20局共同对局=${row(r.sharedLast20)}`);
    }
    console.log(`  旧口径（不等长）: 分路池 Top ${pool.legacyListSizes.rolePool}=${pct(pool.hitRate)} | 最近20局共同对局 Top ${pool.legacyListSizes.sharedLast20}=${pct(pool.last20HitRate)}（仅供对照历史数据）`);
    console.log('  条件           : 两者只用当局之前的共同对局；缓存不含队友与他人的对局，因此不代表队友个人近 20 局。分路池已知当局分路，基线不分分路');
  } else {
    console.log('队友英雄命中率   : 战绩缓存没有足够的共同对局');
  }
  console.log(`盲选风险 开/关    : ${ab(partyReport.blindRisk)}`);
  console.log(`后续搭配 开/关    : ${ab(partyReport.futurePairing)}`);
  console.log(`评分不变性       : 对比 ${partyReport.blindRisk.comparedCandidates + partyReport.futurePairing.comparedCandidates} 个候选，开关前后分层 / 纯阵容 / 预测胜率不一致=${invariantViolations}`);
} else {
  console.log('\n--- 未检测到本地战绩缓存，跳过开黑英雄池 / 盲选风险 / 后续搭配回放（无实测结果） ---');
}

console.log(`\n--- v0.18.0 三人英雄推荐与有限跨层回放 (${trioReport.scenarioCount} 场景, maxCrossTierGapElo=${trioReport.config.maxCrossTierGapElo}) ---`);
for (const row of trioSweep) {
  console.log(
    `gapCap=${String(row.maxCrossTierGapElo).padStart(2)} | promoted=${row.promotedCount}/${row.scenarioCount} | avgGap=${row.avgPromotedGapElo.toFixed(2)} Elo | maxGap=${row.maxPromotedGapElo.toFixed(2)} Elo | violations=${row.violations}`,
  );
}
for (const c of trioReport.cases) {
  const tag = c.promoted ? `跨层 T2→#1 (-${c.draftGapElo} Elo)` : '未跨层';
  console.log(
    `  [${c.name}] ${c.triad}/${c.turnMode} | T1=${c.pureT1Lead || '-'} | 推荐=${c.trioTop || '-'} | ${tag}${c.reason ? ` | ${c.reason}` : ''}`,
  );
}
console.log(
  `护栏核查: t3=${trioReport.violations.t3Violations} | lowSample=${trioReport.violations.lowSampleViolations} | excessGap=${trioReport.violations.excessGapViolations} | niche=${trioReport.violations.nicheProtectionViolations} | tierMut=${trioReport.violations.tierMutationViolations}`,
);

console.log('\n--- v0.19.0 真实三排试用与校准汇总 ---');
if (trialReport) {
  for (const id of ['top_jg_mid', 'jg_bot_sup', 'mid_bot_sup']) {
    const g = trialReport.byTriad[id];
    const earlyTxt = g.early10mActionableRate !== null ? `${Math.round(g.early10mActionableRate * 100)}%` : '待标记';
    const ce = g.counterexamples;
    console.log(
      `  ${g.label}: 样本=${g.totalTrials} | 复核=${g.reviewedTrials} | 判定=${g.verdictLabel} | 前10分联动=${earlyTxt} | 反例(同步${ce.sync_mismatch.count}/换位${ce.invalid_swap.count}/跨层${ce.bad_cross_tier.count}/太晚${ce.too_late_to_execute.count})`,
    );
  }
  for (const h of trialReport.parameterHints) {
    console.log(`  建议: ${h}`);
  }
} else {
  console.log('  尚无真实三排试用记录（进入真实三排选人后自动在 cache/trio-trial-*.json 记录，零 PII）。');
}

if (violations > 0) {
  console.error(`\n[FAIL] 检测到跨层违规: ${violations}`);
  process.exit(1);
}
if (invariantViolations > 0) {
  console.error(`\n[FAIL] 盲选风险或后续搭配改变了分层或胜率: ${invariantViolations}`);
  process.exit(1);
}
