#!/usr/bin/env node
/**
 * RiftDraft v0.9.0 纯阵容分层与摇摆位回放基准 CLI
 * 用法：node scripts/replay-benchmark.mjs [--json]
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
  sweepTierThresholds,
} from '../src/lib/draft-replay.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(ROOT, 'cache');
const DATA_DIR = path.join(ROOT, 'data');
const AS_JSON = process.argv.includes('--json');

function loadOptionalMatches() {
  if (!fs.existsSync(CACHE_DIR)) return [];
  const files = fs
    .readdirSync(CACHE_DIR)
    .filter((f) => f.startsWith('matches-') && f.endsWith('.json'))
    .map((f) => {
      const fullPath = path.join(CACHE_DIR, f);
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

const violations =
  defaultReport.tieredVsPure.crossTierViolations +
  (historyReport ? historyReport.tieredVsPure.crossTierViolations : 0) +
  (hybridReport ? hybridReport.tieredVsPure.crossTierViolations : 0);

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
      },
      null,
      2,
    ),
  );
  process.exit(violations > 0 ? 1 : 0);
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

if (violations > 0) {
  console.error(`\n[FAIL] 检测到跨层违规: ${violations}`);
  process.exit(1);
}
