import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CN_STATS_PARTIAL_TTL_MS,
  CN_STATS_SCHEMA_VERSION,
  buildCnTierStats,
  fetchCnTierStats,
  isCnStatsFresh,
  loadCnTierStatsCache,
  loadOrFetchCnTierStats,
  normalizeDataSourceConfig,
  parseCnRankRows,
  parseGuidesPositionJs,
  saveCnTierStatsCache,
} from '../src/lib/cn-stats.mjs';
import {
  PACKED_CACHE_FILENAME,
  PACKED_SEED_GZ_FILENAME,
  SLIM_SCHEMA_VERSION,
  decodePackedDataset,
  encodePackedDataset,
  exportSeedArchive,
  isDatasetFresh,
  isRemoteDatasetUpToDate,
  loadCachedDataset,
  packDataset,
  slimDatasets,
} from '../src/lib/dataset.mjs';

const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
import {
  DEFAULT_CANDIDATE_FILTER,
  DEFAULT_TIER_CONFIG,
  analyzeDraft,
  analyzeDraftWeighted,
  assignDraftTiers,
  classifyChampionDamage,
  computeBanSuggestions,
  computeDamageBalanceBonus,
  computeIntraTierAuxScore,
  computeTeamDamageDistribution,
  evaluateCandidateForRole,
  getChampionRoleSampleStats,
  isEligibleRoleCandidate,
  predictTeamRoles,
  rankCandidatesWithTiers,
  ratingToWinrate,
  winrateToRating,
} from '../src/lib/draft-engine.mjs';
import {
  buildDefaultReplayScenarios,
  buildReplayScenariosFromMatches,
  runDraftReplayBenchmark,
  sweepTierThresholds,
} from '../src/lib/draft-replay.mjs';
import { normalizeAutoAcceptConfig, sampleHumanDelayMs } from '../src/lib/auto-accept.mjs';
import { EMPTY_PUUID, normalizeChampSelectSession, normalizeRole, validateRunePagePayload } from '../src/lib/lcu.mjs';
import {
  DEFAULT_GH_MIRRORS,
  checkForUpdate,
  compareVersions,
  computeFileSha256,
  downloadAndPrepareInstaller,
  downloadAndStageAppBundle,
  launchInstallerUpgrade,
  loadUpdateConfig,
  saveUpdateConfig,
  verifyAppBundleZip,
  verifyInstallerFile,
} from '../src/lib/updater.mjs';
import { createLogger, sanitizeLogText } from '../src/lib/logger.mjs';
import { analyzeEnemyComposition, tailorBuildForMatch } from '../src/lib/match-build.mjs';
import { normalizeOpggBuild } from '../src/lib/opgg.mjs';
import { parseGtimgCatalogs, parseQq101CombinedBuild } from '../src/lib/qq101.mjs';
import {
  ALL_PERF_METRIC_KEYS,
  ARCHETYPE_LABELS,
  getPerformanceWeightProfile,
  resolveChampionArchetype,
} from '../src/lib/champion-archetypes.mjs';
import {
  buildRoleEnemyNemesisStats,
  buildRolePersonalModel,
  getTopPoolChamps,
  scoreChampionPersonal,
} from '../src/lib/personal-scorer.mjs';
import { buildPartyContext, scoreCandidatePartySynergy } from '../src/lib/party-synergy.mjs';
import {
  MATCHES_CACHE_SCHEMA_VERSION,
  extractCompactMatch,
  extractCompactTeammateRecords,
  hashPuuid,
  mergeCompactMatch,
  summarizeTeammateMatches,
  syncSgpMatches,
} from '../src/lib/sgp.mjs';
import { computeRecommendations, createServer, detectHotUpdateSupport, detectInstalledApp } from '../src/server.mjs';

function makeMockRawDatasets() {
  const mkRole = (wins, games, matchup = {}, synergy = {}, damageProfile = { magic: 10, physical: 80, true: 10 }) => ({
    wins,
    games,
    matchup: { 0: {}, 1: {}, 2: {}, 3: {}, 4: {}, ...matchup },
    synergy: { 0: {}, 1: {}, 2: {}, 3: {}, 4: {}, ...synergy },
    damageProfile,
    statsByTime: [],
  });

  const currentPatchRaw = {
    version: '16.24.1',
    date: '2026-12-18T17:00:00.000Z',
    championData: {
      122: {
        id: 'Darius',
        key: '122',
        name: 'Darius',
        i18n: { zh_CN: { name: '诺克萨斯之手' } },
        statsByRole: { 0: mkRole(520, 1000) },
      },
      266: {
        id: 'Aatrox',
        key: '266',
        name: 'Aatrox',
        i18n: { zh_CN: { name: '暗裔剑魔' } },
        statsByRole: { 0: mkRole(500, 1000) },
      },
      112: {
        id: 'Viktor',
        key: '112',
        name: 'Viktor',
        i18n: { zh_CN: { name: '机械先驱' } },
        statsByRole: { 0: mkRole(480, 1000), 2: mkRole(510, 1000) },
      },
      120: {
        id: 'Hecarim',
        key: '120',
        name: 'Hecarim',
        i18n: { zh_CN: { name: '战争之影' } },
        statsByRole: { 1: mkRole(505, 1000) },
      },
    },
    itemData: { 1001: { name: 'Boots' } },
    runeData: { 8000: { name: 'Precision' } },
  };

  const thirtyDaysRaw = {
    version: '30',
    date: '2026-12-18T17:00:00.000Z',
    championData: {
      122: {
        id: 'Darius',
        key: '122',
        name: 'Darius',
        i18n: { zh_CN: { name: '诺克萨斯之手' } },
        statsByRole: {
          0: mkRole(
            2600,
            5000,
            { 0: { 112: { wins: 290, games: 500 }, 266: { wins: 0, games: 0 } } },
            { 1: { 120: { wins: 280, games: 500 } } },
          ),
        },
      },
      266: {
        id: 'Aatrox',
        key: '266',
        name: 'Aatrox',
        i18n: { zh_CN: { name: '暗裔剑魔' } },
        statsByRole: {
          0: mkRole(
            2500,
            5000,
            { 0: { 112: { wins: 240, games: 500 } } },
            { 1: { 120: { wins: 250, games: 500 } } },
          ),
        },
      },
      112: {
        id: 'Viktor',
        key: '112',
        name: 'Viktor',
        i18n: { zh_CN: { name: '机械先驱' } },
        statsByRole: {
          0: mkRole(
            960,
            2000,
            { 0: { 122: { wins: 210, games: 500 }, 266: { wins: 260, games: 500 } } },
            {},
            { magic: 90, physical: 8, true: 2 },
          ),
          2: mkRole(4080, 8000, {}, {}, { magic: 92, physical: 6, true: 2 }),
        },
      },
      120: {
        id: 'Hecarim',
        key: '120',
        name: 'Hecarim',
        i18n: { zh_CN: { name: '战争之影' } },
        statsByRole: {
          1: mkRole(
            2525,
            5000,
            {},
            { 0: { 122: { wins: 280, games: 500 }, 266: { wins: 250, games: 500 } } },
            { magic: 15, physical: 80, true: 5 },
          ),
        },
      },
      238: {
        id: 'Zed',
        key: '238',
        name: 'Zed',
        i18n: { zh_CN: { name: '影流之主' } },
        statsByRole: {
          1: mkRole(2500, 5000, {}, {}, { magic: 5, physical: 93, true: 2 }),
        },
      },
      82: {
        id: 'Mordekaiser',
        key: '82',
        name: 'Mordekaiser',
        i18n: { zh_CN: { name: '铁铠冥魂' } },
        statsByRole: {
          0: mkRole(
            2600,
            5000,
            { 0: { 122: { wins: 310, games: 500 }, 266: { wins: 280, games: 500 } } },
            {},
            { magic: 85, physical: 10, true: 5 },
          ),
        },
      },
    },
  };

  return { currentPatchRaw, thirtyDaysRaw };
}

test('slimDatasets strips unused sections and drops zero-game pairs', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const slim = slimDatasets(currentPatchRaw, thirtyDaysRaw);

  assert.equal(slim.schemaVersion, SLIM_SCHEMA_VERSION);
  assert.equal(isDatasetFresh(slim), true);
  assert.equal(isDatasetFresh({ ...slim, schemaVersion: 1 }), false);
  assert.deepEqual(slim.champions['122'].dmg[0], [10, 80, 10]);
  assert.deepEqual(slim.champions['82'].dmg[0], [85, 10, 5]);
  assert.equal(slim.patchVersion, '16.24.1');
  assert.equal('itemData' in slim, false);
  assert.equal('runeData' in slim, false);
  assert.equal(slim.champions['122'].zhName, '诺克萨斯之手');
  assert.deepEqual(slim.champions['122'].patch[0], [520, 1000]);
  assert.deepEqual(slim.champions['122'].full[0], [2600, 5000]);
  assert.deepEqual(slim.champions['122'].matchup[0][0]['112'], [290, 500]);
  assert.equal('266' in slim.champions['122'].matchup[0][0], false);
  assert.deepEqual(slim.champions['122'].synergy[0][1]['120'], [280, 500]);
});

test('draft-engine Elo math, role prediction, and candidate evaluation', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const slim = slimDatasets(currentPatchRaw, thirtyDaysRaw);

  // Elo round-trip
  assert.ok(Math.abs(ratingToWinrate(winrateToRating(0.55)) - 0.55) < 1e-6);
  assert.equal(ratingToWinrate(0), 0.5);

  // 角色推测：维克托中单样本远大于上单
  const pred = predictTeamRoles(slim, [{ championKey: '112' }]);
  assert.equal(pred.bestComp.get(2), '112');

  // 阵容分析对称性
  const teamA = new Map([
    [0, '122'],
    [1, '120'],
  ]);
  const teamB = new Map([[0, '112']]);
  const ab = analyzeDraft(slim, teamA, teamB, { riskLevel: 'medium' });
  const ba = analyzeDraft(slim, teamB, teamA, { riskLevel: 'medium' });
  assert.ok(Math.abs(ab.totalRating + ba.totalRating) < 1e-6);

  // 诺手配人马打上单维克托，应该优于剑魔
  const dariusEval = evaluateCandidateForRole(slim, {
    myRole: 0,
    allyMapWithoutSelf: new Map([[1, '120']]),
    enemyMap: new Map([[0, '112']]),
    candidateKey: '122',
    config: { riskLevel: 'medium' },
  });
  const aatroxEval = evaluateCandidateForRole(slim, {
    myRole: 0,
    allyMapWithoutSelf: new Map([[1, '120']]),
    enemyMap: new Map([[0, '112']]),
    candidateKey: '266',
    config: { riskLevel: 'medium' },
  });
  assert.ok(dariusEval.draftDeltaRating > aatroxEval.draftDeltaRating);
  assert.ok(dariusEval.duoRating > 0);
  assert.ok(dariusEval.matchupRating > 0);
});

test('extractCompactMatch computes continuous lane-opponent deltas without PII', () => {
  const sgpGame = {
    json: {
      gameId: 9001,
      queueId: 420,
      gameCreation: 1797155782479,
      gameDuration: 1800, // 30 分钟
      gameVersion: '16.24.1',
      participants: [
        {
          puuid: 'self-secret-puuid',
          riotIdGameName: 'SecretPlayer',
          teamId: 100,
          teamPosition: 'TOP',
          championId: 122,
          win: true,
          kills: 5,
          deaths: 2,
          assists: 4,
          goldEarned: 13500,
          champExperience: 18000,
          totalMinionsKilled: 200,
          neutralMinionsKilled: 10,
          totalDamageDealtToChampions: 24000,
          visionScore: 20,
          gameEndedInEarlySurrender: false,
          challenges: {
            laningPhaseGoldExpAdvantage: 1,
            earlyLaningPhaseGoldExpAdvantage: 0,
            maxCsAdvantageOnLaneOpponent: 30,
            teamDamagePercentage: 0.28,
            killParticipation: 0.45,
            damagePerMinute: 800,
            soloKills: 2,
            visionScoreAdvantageLaneOpponent: 0.2,
          },
        },
        {
          puuid: 'enemy-secret-puuid',
          teamId: 200,
          teamPosition: 'TOP',
          championId: 112,
          win: false,
          goldEarned: 10500,
          champExperience: 15000,
          totalMinionsKilled: 170,
          neutralMinionsKilled: 0,
          totalDamageDealtToChampions: 18000,
          visionScore: 15,
        },
      ],
    },
  };

  const compact = extractCompactMatch(sgpGame, 'self-secret-puuid');
  assert.ok(compact);
  assert.equal(compact.opponentChampionId, 112);
  assert.equal(compact.goldDiffPerMin, 100);
  assert.equal(compact.xpDiffPerMin, 100);
  assert.equal(compact.csDiffPerMin, 1.333);
  assert.equal(compact.dpmDiff, 200);
  assert.equal(compact.laningAdvFlag, 1);
  assert.equal(JSON.stringify(compact).includes('self-secret-puuid'), false);
  assert.equal(JSON.stringify(compact).includes('SecretPlayer'), false);

  // 排除匹配征召 (queue 400)
  sgpGame.json.queueId = 400;
  assert.equal(extractCompactMatch(sgpGame, 'self-secret-puuid'), null);
});

test('personal-scorer clamps cleanly and keeps breakdown sum exact', () => {
  const nowMs = Date.UTC(2026, 11, 19);
  const day = 86400 * 1000;
  const matches = [];
  for (let i = 0; i < 16; i++) {
    matches.push({
      gameId: i + 1,
      queueId: 420,
      gameCreation: nowMs - i * day,
      gameDuration: 1800,
      gameVersion: '16.24.1',
      remake: false,
      win: i < 12,
      role: 0,
      championId: 122,
      opponentChampionId: 112,
      deathsPerMin: 0.1,
      goldDiffPerMin: 120,
      xpDiffPerMin: 100,
      csDiffPerMin: 1.5,
      dpmDiff: 250,
      teamDamagePct: 0.32,
      killParticipation: 0.55,
      laningAdvFlag: 1,
    });
  }
  for (let i = 0; i < 10; i++) {
    matches.push({
      gameId: 100 + i,
      queueId: 440,
      gameCreation: nowMs - i * 2 * day,
      gameDuration: 1800,
      gameVersion: '16.24.1',
      remake: false,
      win: i < 3,
      role: 0,
      championId: 266,
      opponentChampionId: 112,
      deathsPerMin: 0.25,
      goldDiffPerMin: -80,
      xpDiffPerMin: -60,
      csDiffPerMin: -1.0,
      dpmDiff: -180,
      teamDamagePct: 0.18,
      killParticipation: 0.35,
      laningAdvFlag: 0,
    });
  }

  const masteryMap = new Map([[122, { championId: 122, championLevel: 21, championPoints: 200000, lastPlayTime: nowMs - day }]]);
  const model = buildRolePersonalModel({ matches, masteryMap, targetRole: 0, currentPatch: '16.24.1', nowMs });

  const dariusScore = scoreChampionPersonal(model, {
    championId: 122,
    predictedEnemyLaneOppId: 112,
    personalWeight: 1.0,
    personalCapRating: 30,
    nowMs,
  });
  const unplayedScore = scoreChampionPersonal(model, {
    championId: 999,
    predictedEnemyLaneOppId: 112,
    personalWeight: 1.0,
    personalCapRating: 30,
    nowMs,
  });

  assert.equal(dariusScore.tag, '绝活');
  assert.ok(dariusScore.personalRating > 0 && dariusScore.personalRating <= 30);
  const sum = dariusScore.proficiencyRating + dariusScore.performanceRating + dariusScore.winrateRating;
  assert.ok(Math.abs(sum - dariusScore.personalRating) < 1e-6);
  assert.ok(dariusScore.personalMatchupHint);
  assert.equal(dariusScore.personalMatchupHint.games, 16);
  assert.equal(unplayedScore.tag, '未玩过');
  assert.ok(unplayedScore.personalRating < 0);
});

test('normalizeChampSelectSession extracts locked picks, pick intents, and bans', () => {
  const normalized = normalizeChampSelectSession({
    queueId: 420,
    timer: { phase: 'BAN_PICK' },
    localPlayerCellId: 0,
    myTeam: [
      { cellId: 0, assignedPosition: 'top', championId: 0, championPickIntent: 122, puuid: 'self-p' },
      { cellId: 1, assignedPosition: 'jungle', championId: 120, championPickIntent: 0, puuid: EMPTY_PUUID, nameVisibilityType: 'HIDDEN' },
      { cellId: 2, assignedPosition: 'middle', championId: 0, championPickIntent: 112, puuid: 'visible-ally-p', nameVisibilityType: 'VISIBLE' },
    ],
    theirTeam: [{ cellId: 5, assignedPosition: '', championId: 112, championPickIntent: 0 }],
    bans: { myTeamBans: [266], theirTeamBans: [] },
    actions: [
      [
        { type: 'pick', actorCellId: 1, championId: 120, completed: true },
        { type: 'ban', actorCellId: 5, championId: 82, completed: true },
      ],
    ],
  });

  assert.equal(normalized.inChampSelect, true);
  assert.equal(normalized.localRole, 0);
  assert.equal(normalized.myTeam[0].pickIntent, 122);
  assert.equal(normalized.myTeam[0].locked, false);
  assert.equal(normalized.myTeam[1].locked, true);
  assert.equal(normalized.myTeam[1].isAnonymous, true);
  assert.equal(normalized.myTeam[2].isAnonymous, false);
  assert.equal(normalized.myTeam[2]._puuid, 'visible-ally-p');
  assert.deepEqual(normalized.bans.sort((a, b) => a - b), [82, 266]);
});

test('server HTTP endpoints serve status, champions, and recommend cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-draft-test-'));
  try {
    const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
    const slim = slimDatasets(currentPatchRaw, thirtyDaysRaw);
    fs.writeFileSync(path.join(tmpDir, 'draftgap-v5-slim.json'), JSON.stringify(slim), 'utf8');

    const app = createServer({ port: 0, cacheDir: tmpDir, autoConnect: false });
    const { url } = await app.start();

    try {
      const statusRes = await fetch(`${url}/api/status`);
      assert.equal(statusRes.status, 200);
      const status = await statusRes.json();
      assert.equal(status.dataset.ready, true);
      assert.equal(status.dataset.patchVersion, '16.24.1');

      const champsRes = await fetch(`${url}/api/champions`);
      assert.equal(champsRes.status, 200);
      const champsData = await champsRes.json();
      assert.equal(champsData.champions.length, 6);

      // /api/state 不暴露任何 _puuid
      const stateRes = await fetch(`${url}/api/state`);
      assert.equal(stateRes.status, 200);
      const stateText = await stateRes.text();
      assert.equal(stateText.includes('_puuid'), false);
      const stateData = JSON.parse(stateText);
      assert.ok(stateData.teammatesByCellId && typeof stateData.teammatesByCellId === 'object');

      const recRes = await fetch(`${url}/api/recommend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          myRole: 0,
          myTeam: [{ role: 1, championId: 120, locked: true }],
          theirTeam: [{ championId: 112, locked: true }],
          bans: [],
          personalWeight: 1.0,
          personalCapRating: 30,
        }),
      });
      assert.equal(recRes.status, 200);
      const recData = await recRes.json();
      assert.equal(recData.ok, true);
      assert.ok(recData.recommendations.length >= 2);
      assert.equal(recData.predictedEnemyRoles['112'], 2);
      assert.ok(recData.teamDamage);
      assert.ok(Array.isArray(recData.banSuggestions));

      // 静态主页
      const indexRes = await fetch(`${url}/`);
      assert.equal(indexRes.status, 200);
      const html = await indexRes.text();
      assert.ok(html.includes('RiftDraft'));

      // 防目录穿越
      const travRes = await fetch(`${url}/../package.json`);
      assert.ok(travRes.status === 403 || travRes.status === 404);
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('computeRecommendations excludes banned and ally-picked champions', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const slim = slimDatasets(currentPatchRaw, thirtyDaysRaw);
  const res = computeRecommendations({
    dataset: slim,
    matches: [],
    masteryMap: new Map(),
    request: {
      myRole: 0,
      myTeam: [{ role: 1, championId: 120, locked: true }],
      theirTeam: [{ championId: 112, locked: true }],
      bans: [122],
    },
  });
  const keys = res.recommendations.map((r) => r.championKey);
  assert.equal(keys.includes('122'), false);
  assert.equal(keys.includes('120'), false);
  assert.equal(keys.includes('112'), false);
  assert.equal(keys.includes('266'), true);
});

test('teamDamage flags all-AD comp and attaches 补 AP tag to AP candidates', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const slim = slimDatasets(currentPatchRaw, thirtyDaysRaw);

  const dmg = computeTeamDamageDistribution(
    slim,
    new Map([
      [1, '120'],
      [2, '238'],
    ]),
  );
  assert.equal(dmg.imbalance, 'need_ap');
  assert.equal(classifyChampionDamage(slim, '82', 0).damageType, 'AP');

  const res = computeRecommendations({
    dataset: slim,
    matches: [],
    masteryMap: new Map(),
    request: {
      myRole: 0,
      myTeam: [
        { role: 1, championId: 120, locked: true },
        { role: 2, championId: 238, locked: true },
      ],
      theirTeam: [],
      bans: [],
    },
  });

  const morde = res.recommendations.find((r) => r.championKey === '82');
  const darius = res.recommendations.find((r) => r.championKey === '122');
  assert.equal(res.teamDamage.imbalance, 'need_ap');
  assert.equal(morde?.damageFillTag, '补 AP');
  assert.equal(darius?.damageFillTag, null);
});

test('computeBanSuggestions incorporates pool counter and personal nemesis', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const slim = slimDatasets(currentPatchRaw, thirtyDaysRaw);

  const nowMs = Date.UTC(2026, 11, 19);
  const matches = [0, 1, 2, 3].map((i) => ({
    gameId: 500 + i,
    queueId: 420,
    gameCreation: nowMs - i * 86400 * 1000,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win: i === 0, // 4局1胜
    role: 0,
    championId: 122,
    opponentChampionId: 82, // 铁男克制诺手 + 个人苦主
    deathsPerMin: 0.2,
    goldDiffPerMin: -55,
    xpDiffPerMin: -40,
    csDiffPerMin: -1.0,
    dpmDiff: -120,
    teamDamagePct: 0.2,
    killParticipation: 0.4,
    laningAdvFlag: 0,
  }));

  const roleModel = buildRolePersonalModel({ matches, masteryMap: new Map(), targetRole: 0, currentPatch: '16.24.1', nowMs });
  const poolChamps = getTopPoolChamps(roleModel, 5);
  const nemesisStats = buildRoleEnemyNemesisStats(roleModel);

  const bans = computeBanSuggestions(slim, {
    myRole: 0,
    allyMapWithoutSelf: new Map(),
    enemyMap: new Map(),
    bansSet: new Set(),
    pickedSet: new Set(),
    poolChamps,
    personalEnemyStats: nemesisStats,
    scope: 'lane',
    limit: 5,
  });

  assert.ok(bans.length > 0);
  const mordeBan = bans.find((b) => b.championKey === '82');
  assert.ok(mordeBan);
  assert.equal(bans[0].championKey, '82');
  assert.ok(mordeBan.personalNemesis);
  assert.equal(mordeBan.personalNemesis.games, 4);
  assert.equal(mordeBan.personalNemesis.wins, 1);
  assert.ok(mordeBan.poolThreat > 0);
});

test('summarizeTeammateMatches computes winrate, KDA, streak, and top champions', () => {
  const sgpGames = [
    { gameId: 1, win: true, cid: 122, k: 8, d: 2, a: 4, remake: false, ts: 500 },
    { gameId: 2, win: true, cid: 122, k: 6, d: 2, a: 6, remake: false, ts: 400 },
    { gameId: 3, win: true, cid: 266, k: 4, d: 4, a: 8, remake: false, ts: 300 },
    { gameId: 4, win: false, cid: 122, k: 2, d: 4, a: 2, remake: false, ts: 200 },
    { gameId: 5, win: false, cid: 82, k: 0, d: 0, a: 0, remake: true, ts: 100 },
  ].map((g) => ({
    json: {
      gameId: g.gameId,
      gameDuration: g.remake ? 180 : 1800,
      gameCreation: g.ts,
      participants: [
        {
          puuid: 'tm-1',
          championId: g.cid,
          win: g.win,
          kills: g.k,
          deaths: g.d,
          assists: g.a,
          gameEndedInEarlySurrender: g.remake,
        },
      ],
    },
  }));

  const summary = summarizeTeammateMatches(sgpGames, 'tm-1', 122, 'sgp');
  assert.equal(summary.games, 4);
  assert.equal(summary.wins, 3);
  assert.equal(summary.winrate, 75);
  assert.equal(summary.streak, 3);
  assert.equal(summary.kda, 3.33); // (20 + 20) / 12
  assert.equal(summary.topChampions[0].championId, 122);
  assert.equal(summary.topChampions[0].games, 3);
  assert.equal(summary.currentChampStats.wins, 2);
});

test('lane Ban caps nemesisThreat <= 1.1 and global Ban excludes single-lane nemesis', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const slim = slimDatasets(currentPatchRaw, thirtyDaysRaw);

  const nemesisStats = {
    82: { opponentChampionId: 82, games: 5, wins: 0, winrate: 0, avgGoldDiffPerMin: -120, avgCsDiffPerMin: -2 },
  };
  const laneBans = computeBanSuggestions(slim, {
    myRole: 0,
    allyMapWithoutSelf: new Map(),
    enemyMap: new Map(),
    personalEnemyStats: nemesisStats,
    scope: 'lane',
    limit: 5,
  });
  const mordeLane = laneBans.find((b) => b.championKey === '82');
  assert.ok(mordeLane);
  assert.ok(mordeLane.nemesisThreat > 0 && mordeLane.nemesisThreat <= 1.1);

  const globalBans = computeBanSuggestions(slim, {
    myRole: 0,
    allyMapWithoutSelf: new Map(),
    enemyMap: new Map(),
    personalEnemyStats: nemesisStats,
    scope: 'global',
    limit: 5,
  });
  const mordeGlobal = globalBans.find((b) => b.championKey === '82');
  assert.ok(mordeGlobal);
  assert.equal(mordeGlobal.nemesisThreat, 0);
  assert.equal(mordeGlobal.personalNemesis, null);
});

test('global Ban incorporates visible teammate pools and reports banContext', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  // 添加一个专门克制中单维克托 (112) 的对手英雄 157 (亚索)
  const addCounter = (raw) => {
    raw.championData[157] = {
      id: 'Yasuo',
      key: '157',
      name: 'Yasuo',
      i18n: { zh_CN: { name: '疾风剑豪' } },
      statsByRole: {
        2: {
          wins: 2500,
          games: 5000,
          matchup: { 0: {}, 1: {}, 2: { 112: { wins: 320, games: 500 } }, 3: {}, 4: {} },
          synergy: { 0: {}, 1: {}, 2: {}, 3: {}, 4: {} },
          damageProfile: { magic: 10, physical: 85, true: 5 },
        },
      },
    };
  };
  addCounter(currentPatchRaw);
  addCounter(thirtyDaysRaw);
  thirtyDaysRaw.championData[112].statsByRole[2].matchup[2] = { 157: { wins: 180, games: 500 } };

  const slim = slimDatasets(currentPatchRaw, thirtyDaysRaw);
  const res = computeRecommendations({
    dataset: slim,
    matches: [],
    masteryMap: new Map(),
    teammatePools: [
      {
        role: 2,
        champions: [{ championKey: '112', zhName: '机械先驱', games: 8, weight: 1 }],
      },
    ],
    request: {
      myRole: 0,
      myTeam: [],
      theirTeam: [],
      bans: [],
      banScope: 'global',
    },
  });

  assert.equal(res.banContext.scope, 'global');
  assert.equal(res.banContext.teammatePoolsUsed, 1);
  const yasuoBan = res.banSuggestions.find((b) => b.championKey === '157');
  assert.ok(yasuoBan);
  assert.ok(yasuoBan.poolThreat > 0);
  assert.ok(yasuoBan.reasons.some((r) => r.includes('克制中单常用(机械先驱)')));
});

test('computeBanSuggestions applies hoverThreat only when hoveredSelfKey is set and excludes self', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const slim = slimDatasets(currentPatchRaw, thirtyDaysRaw);

  const noHoverLane = computeBanSuggestions(slim, {
    myRole: 0,
    allyMapWithoutSelf: new Map(),
    enemyMap: new Map(),
    hoveredSelfKey: null,
    scope: 'lane',
    limit: 6,
  });
  assert.ok(noHoverLane.every((b) => b.hoverThreat === 0));

  const hoverLane = computeBanSuggestions(slim, {
    myRole: 0,
    allyMapWithoutSelf: new Map(),
    enemyMap: new Map(),
    hoveredSelfKey: '122', // 预选诺手，铁男(82)克制诺手
    scope: 'lane',
    limit: 6,
  });
  assert.equal(hoverLane.some((b) => b.championKey === '122'), false);
  const mordeLane = hoverLane.find((b) => b.championKey === '82');
  assert.ok(mordeLane);
  assert.ok(mordeLane.hoverThreat > 0);
  assert.ok(mordeLane.reasons.some((r) => r.includes('克制预选(诺克萨斯之手)')));

  const hoverGlobal = computeBanSuggestions(slim, {
    myRole: 0,
    allyMapWithoutSelf: new Map(),
    enemyMap: new Map(),
    hoveredSelfKey: '122',
    scope: 'global',
    limit: 6,
  });
  assert.equal(hoverGlobal.some((b) => b.championKey === '122'), false);
  const mordeGlobal = hoverGlobal.find((b) => b.championKey === '82');
  assert.ok(mordeGlobal);
  assert.ok(mordeGlobal.hoverThreat > 0);
});

test('normalizeOpggBuild maps runes, items, spells, skills and falls back to DDragon icon', () => {
  const raw = {
    runes: [
      {
        primary_page_id: 8000,
        primary_rune_ids: [8010, 9111],
        secondary_page_id: 8400,
        secondary_rune_ids: [8473, 8242],
        stat_mod_ids: [5005, 5008, 5001],
        play: 1000,
        win: 530,
        pick_rate: 0.65,
      },
    ],
    starter_items: [{ ids: [1055, 2003], play: 800, win: 420, pick_rate: 0.7 }],
    boots: [{ ids: [3047], play: 500, win: 260, pick_rate: 0.5 }],
    core_items: [{ ids: [6631, 3053, 3742], play: 400, win: 220, pick_rate: 0.4 }],
    last_items: [
      { ids: [3026], play: 200, win: 110, pick_rate: 0.2 },
      { ids: [3026], play: 150, win: 80, pick_rate: 0.15 },
    ],
    summoner_spells: [{ ids: [4, 6], play: 900, win: 470, pick_rate: 0.8 }],
    skill_masteries: [{ ids: ['Q', 'E', 'W'], builds: [{ order: ['Q', 'W', 'E', 'Q', 'Q', 'R'] }], play: 900, win: 470, pick_rate: 0.9 }],
  };

  const meta = {
    items: { 1055: { name: '多兰之刃', icon: 'https://img/1055.png' } },
    runes: { 8010: { name: '征服者', icon: 'https://img/8010.png' } },
    runePages: { 8000: { name: '精密', icon: 'https://img/8000.png' } },
    statMods: { 5005: { name: '攻速', icon: 'https://img/5005.png' } },
  };

  const out = normalizeOpggBuild(raw, meta, '16.24.1');
  assert.equal(out.runes.length, 1);
  assert.equal(out.runes[0].primaryPage.name, '精密');
  assert.equal(out.runes[0].primaryRunes[0].name, '征服者');
  assert.equal(out.runes[0].winratePct, 53);
  assert.equal(out.starterItems[0].items[0].name, '多兰之刃');
  assert.ok(out.starterItems[0].items[1].icon.includes('ddragon.leagueoflegends.com/cdn/16.24.1/img/item/2003.png'));
  assert.equal(out.boots[0].items[0].id, 3047);
  assert.equal(out.coreItems[0].items.length, 3);
  assert.equal(out.lastItems.length, 1); // 去重
  assert.equal(out.summonerSpells[0].spells[0].name, '闪现');
  assert.equal(out.summonerSpells[0].spells[1].name, '疾跑');
  assert.deepEqual(out.skillMastery[0].maxOrder, ['Q', 'E', 'W']);
  assert.equal(out.skillMastery[0].levelOrder.length, 6);
});

test('GET /api/build validates params and serves build from buildFetcher', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-draft-build-'));
  try {
    const app = createServer({
      port: 0,
      cacheDir: tmpDir,
      autoConnect: false,
      buildFetcher: async (championId, role) => ({
        ok: true,
        championId,
        role,
        position: 'top',
        cached: true,
        build: { runes: [], starterItems: [], boots: [], coreItems: [], lastItems: [], summonerSpells: [], skillMastery: [] },
      }),
    });
    const { url } = await app.start();
    try {
      const bad1 = await fetch(`${url}/api/build?championId=abc&role=0`);
      assert.equal(bad1.status, 400);
      const bad2 = await fetch(`${url}/api/build?championId=122&role=9`);
      assert.equal(bad2.status, 400);
      const okRes = await fetch(`${url}/api/build?championId=122&role=0`);
      assert.equal(okRes.status, 200);
      const data = await okRes.json();
      assert.equal(data.ok, true);
      assert.equal(data.championId, 122);
      assert.equal(data.position, 'top');
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('role-swap isolates explicit isSelf from teammate in target lane', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const slim = slimDatasets(currentPatchRaw, thirtyDaysRaw);

  const res = computeRecommendations({
    dataset: slim,
    matches: [],
    masteryMap: new Map(),
    request: {
      myRole: 0, // 玩家分到打野但切换查看上单（换路场景）
      myTeam: [
        { role: 1, championId: 0, pickIntent: 120, locked: false, isSelf: true },
        { role: 0, championId: 266, pickIntent: 0, locked: true, isSelf: false },
      ],
      theirTeam: [],
      bans: [],
      banScope: 'lane',
    },
  });

  // hoveredSelf 必须仍是玩家自己的 120，不能被上单队友 266 覆盖
  assert.equal(res.banContext.hoveredSelf?.championKey, '120');
  // 上单队友已锁定的 266 必须从推荐候选中排除
  assert.equal(res.recommendations.some((r) => r.championKey === '266'), false);
});

test('server blocks non-local Host and non-local POST Origin', async () => {
  const http = await import('node:http');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-draft-guard-'));
  try {
    const app = createServer({ port: 0, cacheDir: tmpDir, autoConnect: false });
    const { port, url } = await app.start();
    try {
      const okLocal = await fetch(`${url}/api/status`);
      assert.equal(okLocal.status, 200);

      const badOrigin = await fetch(`${url}/api/recommend`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ myRole: 0 }),
      });
      assert.equal(badOrigin.status, 403);

      const badHostStatus = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/status',
            method: 'GET',
            headers: { Host: 'evil.example' },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(badHostStatus, 403);
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('normalizeChampSelectSession preserves benchEnabled for ARAM detection', () => {
  const aram = normalizeChampSelectSession({
    benchEnabled: true,
    queueId: 450,
    localPlayerCellId: 0,
    myTeam: [{ cellId: 0, assignedPosition: '', championId: 122 }],
    theirTeam: [],
    bans: { myTeamBans: [], theirTeamBans: [] },
    actions: [],
  });
  assert.equal(aram.benchEnabled, true);
  assert.equal(normalizeChampSelectSession(null).benchEnabled, false);
});

test('exportSeedArchive and loadCachedDataset gunzip seed into empty cache dir', () => {
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-seed-cache-'));
  const tmpSeed = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-seed-dir-'));
  const freshCache = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-seed-fresh-'));
  try {
    const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
    const slim = slimDatasets(currentPatchRaw, thirtyDaysRaw);
    fs.writeFileSync(path.join(tmpCache, 'draftgap-v5-slim.json'), JSON.stringify(slim), 'utf8');

    const exported = exportSeedArchive({ cacheDir: tmpCache, seedDir: tmpSeed });
    assert.ok(exported.bytesGz > 0 && exported.bytesGz < exported.bytesRaw);
    assert.equal(fs.existsSync(path.join(tmpSeed, PACKED_SEED_GZ_FILENAME)), true);

    const restored = loadCachedDataset(freshCache, tmpSeed);
    assert.ok(restored);
    assert.equal(restored.schemaVersion, SLIM_SCHEMA_VERSION);
    assert.equal(restored.patchVersion, '16.24.1');
    assert.ok(restored._packed);
    assert.equal(fs.existsSync(path.join(freshCache, PACKED_CACHE_FILENAME)), true);
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true });
    fs.rmSync(tmpSeed, { recursive: true, force: true });
    fs.rmSync(freshCache, { recursive: true, force: true });
  }
});

test('parseGtimgCatalogs and parseQq101CombinedBuild normalize QQ101 data cleanly', () => {
  const catalog = parseGtimgCatalogs({
    itemsRaw: {
      items: [
        { itemId: '1055', name: '多兰之刃', iconPath: 'https://game.gtimg.cn/item/1055.png' },
        { itemId: '3047', name: '铁板靴', iconPath: 'https://game.gtimg.cn/item/3047.png' },
        { itemId: '6631', name: '挺进破坏者', iconPath: 'https://game.gtimg.cn/item/6631.png' },
        { itemId: '3026', name: '守护天使', iconPath: 'https://game.gtimg.cn/item/3026.png' },
      ],
    },
    perksRaw: {
      rune: {
        8000: {
          name: '精密',
          icon: 'https://game.gtimg.cn/rune/8000.png',
          childs: [
            { name: '基石', childs: { 8010: { name: '征服者', icon: 'https://game.gtimg.cn/rune/8010.png' } } },
          ],
        },
      },
    },
    spellsRaw: {
      summonerskill: {
        4: { name: '闪现', icon: 'https://game.gtimg.cn/spell/4.png' },
        6: { name: '疾跑', icon: 'https://game.gtimg.cn/spell/6.png' },
      },
    },
  });

  const build = parseQq101CombinedBuild(
    {
      buildRes: {
        code: 0,
        data: {
          result: JSON.stringify({
            starting_details: '1055,2003_1_60.5_52.1',
            shoes_details: '3047_1_45.0_51.8',
            core_details: '6631,3053,3742_1_30.2_54.3',
            forth_details: '3026_1_15.0_55.0',
            fifth_details: '3026_1_10.0_54.0',
            sixth_details: '',
          }),
        },
      },
      runesRes: {
        code: 0,
        data: {
          result: JSON.stringify({
            rune_top_details: '1_8010_ws_8010,9111,9104,8299,8224,8234,5005,5008,5011_42.5_52.45_3098',
          }),
        },
      },
      spellsRes: {
        code: 0,
        data: { result: JSON.stringify({ data_details: '6_4_52.3_65.2' }) },
      },
      skillsRes: {
        code: 0,
        data: { result: JSON.stringify({ detaildetails: '1,3,2:80.5:53.1@1,2,3,1,1,4_70.0_53.5' }) },
      },
    },
    catalog,
    '16.24.1',
  );

  assert.equal(build.runes[0].primaryPage.name, '精密');
  assert.equal(build.runes[0].primaryRunes[0].name, '征服者');
  assert.equal(build.runes[0].secondaryPage.name, '巫术');
  assert.equal(build.runes[0].winratePct, 52.5);
  assert.equal(build.starterItems[0].items[0].name, '多兰之刃');
  assert.equal(build.starterItems[0].items[1].icon.includes('ddragon.leagueoflegends.com/cdn/16.24.1/img/item/2003.png'), true);
  assert.equal(build.boots[0].items[0].name, '铁板靴');
  assert.equal(build.coreItems[0].items[0].name, '挺进破坏者');
  assert.equal(build.lastItems.length, 1); // 去重
  assert.equal(build.summonerSpells[0].spells[0].name, '闪现'); // 闪现前置
  assert.deepEqual(build.skillMastery[0].maxOrder, ['Q', 'E', 'W']);
  assert.deepEqual(build.skillMastery[0].levelOrder, ['Q', 'W', 'E', 'Q', 'Q', 'R']);
});

test('GET /api/build forwards source query parameter cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-draft-src-'));
  let capturedSource = null;
  try {
    const app = createServer({
      port: 0,
      cacheDir: tmpDir,
      autoConnect: false,
      buildFetcher: async (championId, role, source) => {
        capturedSource = source;
        return {
          ok: true,
          source: 'qq101',
          sourceLabel: '腾讯 101 国服',
          championId,
          role,
          position: 'top',
          cached: false,
          build: { runes: [], starterItems: [], boots: [], coreItems: [], lastItems: [], summonerSpells: [], skillMastery: [] },
        };
      },
    });
    const { url } = await app.start();
    try {
      const res = await fetch(`${url}/api/build?championId=122&role=0&source=qq101`);
      assert.equal(res.status, 200);
      assert.equal(capturedSource, 'qq101');
      const data = await res.json();
      assert.equal(data.source, 'qq101');
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('packDataset matches unpacked Elo math and removes nested matchup/synergy maps', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const unpacked = slimDatasets(currentPatchRaw, thirtyDaysRaw);
  const packed = packDataset(structuredClone(unpacked));

  assert.equal('matchup' in packed.champions['122'], false);
  assert.equal('synergy' in packed.champions['122'], false);
  assert.ok(packed._packed);

  const ally = new Map([[1, '120']]);
  const enemy = new Map([[0, '112']]);

  const d1 = analyzeDraft(unpacked, ally, enemy, { riskLevel: 'medium' });
  const d2 = analyzeDraft(packed, ally, enemy, { riskLevel: 'medium' });
  assert.ok(Math.abs(d1.totalRating - d2.totalRating) < 1e-4);

  const e1 = evaluateCandidateForRole(unpacked, {
    myRole: 0,
    allyMapWithoutSelf: ally,
    enemyMap: enemy,
    candidateKey: '122',
    config: { riskLevel: 'medium' },
  });
  const e2 = evaluateCandidateForRole(packed, {
    myRole: 0,
    allyMapWithoutSelf: ally,
    enemyMap: enemy,
    candidateKey: '122',
    config: { riskLevel: 'medium' },
    baseDraftRating: d2.totalRating,
  });
  assert.ok(Math.abs(e1.draftDeltaRating - e2.draftDeltaRating) < 1e-4);
  assert.ok(Math.abs(e1.fullDraftResult.totalRating - e2.fullDraftResult.totalRating) < 1e-4);

  const b1 = computeBanSuggestions(unpacked, { myRole: 0, allyMapWithoutSelf: ally, enemyMap: enemy, scope: 'global', limit: 6 });
  const b2 = computeBanSuggestions(packed, { myRole: 0, allyMapWithoutSelf: ally, enemyMap: enemy, scope: 'global', limit: 6 });
  assert.deepEqual(
    b1.map((x) => [x.championKey, x.score]),
    b2.map((x) => [x.championKey, x.score]),
  );
});

test('createLogger redacts secrets/UUIDs and rotates log files', () => {
  const tmpLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-draft-log-'));
  try {
    const clean = sanitizeLogText(
      'Authorization: Bearer eyJ.secret.tok --remoting-auth-token=abc_123 puuid=12345678-1234-1234-1234-123456789abc',
    );
    assert.equal(clean.includes('eyJ.secret.tok'), false);
    assert.equal(clean.includes('abc_123'), false);
    assert.equal(clean.includes('12345678-1234-1234-1234-123456789abc'), false);

    const logger = createLogger({ logDir: tmpLogDir, maxBytes: 100, ringSize: 5 });
    logger.error('test', 'Bearer supersecret123 failed');
    logger.warn('test', 'second line to force rotation 12345678-1234-1234-1234-123456789abc');
    logger.info('test', 'third line after rotate');

    assert.equal(fs.existsSync(path.join(tmpLogDir, 'rift-draft.log')), true);
    assert.equal(fs.existsSync(path.join(tmpLogDir, 'rift-draft.log.1')), true);
    const content =
      fs.readFileSync(path.join(tmpLogDir, 'rift-draft.log'), 'utf8') +
      fs.readFileSync(path.join(tmpLogDir, 'rift-draft.log.1'), 'utf8');
    assert.equal(content.includes('supersecret123'), false);
    assert.equal(content.includes('12345678-1234-1234-1234-123456789abc'), false);
    assert.equal(logger.getRecentEntries(10).length, 3);
  } finally {
    fs.rmSync(tmpLogDir, { recursive: true, force: true });
  }
});

test('GET /api/diagnostics and POST /api/client-error work and redact secrets', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-draft-diag-'));
  const tmpLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-draft-diaglog-'));
  try {
    const app = createServer({ port: 0, cacheDir: tmpDir, seedDir: tmpDir, logDir: tmpLogDir, autoConnect: false });
    const { url } = await app.start();
    try {
      const errRes = await fetch(`${url}/api/client-error`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: 'Boom with Bearer top_secret_jwt',
          source: 'app.js',
          line: 10,
          col: 2,
        }),
      });
      assert.equal(errRes.status, 200);

      const diagRes = await fetch(`${url}/api/diagnostics`);
      assert.equal(diagRes.status, 200);
      const diagText = await diagRes.text();
      assert.equal(diagText.includes('top_secret_jwt'), false);
      const diag = JSON.parse(diagText);
      assert.equal(diag.appVersion, PKG_VERSION);
      assert.ok(diag.memory.rssMB > 0);
      assert.ok(diag.recentLogs.some((e) => e.scope === 'client'));
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpLogDir, { recursive: true, force: true });
  }
});

test('extractCompactTeammateRecords preserves identical summary output', () => {
  const raw = [
    {
      json: {
        gameId: 1,
        gameDuration: 1800,
        gameCreation: 200,
        participants: [{ puuid: 'tm', championId: 122, win: true, kills: 6, deaths: 2, assists: 4, gameEndedInEarlySurrender: false }],
      },
    },
    {
      json: {
        gameId: 2,
        gameDuration: 180,
        gameCreation: 100,
        participants: [{ puuid: 'tm', championId: 266, win: false, kills: 0, deaths: 0, assists: 0, gameEndedInEarlySurrender: true }],
      },
    },
  ];
  const compact = extractCompactTeammateRecords(raw, 'tm', 'sgp');
  assert.equal(compact.length, 1);
  assert.equal('json' in compact[0], false);
  const s1 = summarizeTeammateMatches(raw, 'tm', 122, 'sgp');
  const s2 = summarizeTeammateMatches(compact, 'tm', 122, 'sgp');
  assert.deepEqual(s1, s2);
});

test('computeDamageBalanceBonus gives gentle AP/AD bonus and respects armor scalers and support role', () => {
  const needAp = { imbalance: 'need_ap', pickedCount: 3, physicalPct: 80, magicPct: 12 };
  const apChamp = { damageType: 'AP', magicPct: 82, physicalPct: 12 };
  const adChamp = { damageType: 'AD', magicPct: 5, physicalPct: 90 };
  const enemyWithArmor = new Map([[0, '54'], [1, '33']]); // Malphite + Rammus

  const apBonusBase = computeDamageBalanceBonus({ teamDamage: needAp, candidateDmgInfo: apChamp, myRole: 2, enemyMap: new Map() });
  const apBonusVsTanks = computeDamageBalanceBonus({ teamDamage: needAp, candidateDmgInfo: apChamp, myRole: 2, enemyMap: enemyWithArmor });
  const adPenalty = computeDamageBalanceBonus({ teamDamage: needAp, candidateDmgInfo: adChamp, myRole: 2, enemyMap: enemyWithArmor });
  const supportApBonus = computeDamageBalanceBonus({ teamDamage: needAp, candidateDmgInfo: apChamp, myRole: 4, enemyMap: enemyWithArmor });
  const balancedBonus = computeDamageBalanceBonus({ teamDamage: { imbalance: 'balanced', pickedCount: 3 }, candidateDmgInfo: apChamp, myRole: 2, enemyMap: enemyWithArmor });

  assert.equal(apBonusBase, 7.5);
  assert.equal(apBonusVsTanks, 10);
  assert.equal(adPenalty, -7);
  assert.ok(supportApBonus > 0 && supportApBonus < 4);
  assert.equal(balancedBonus, 0);

  // Symmetric need_ad check
  const needAd = { imbalance: 'need_ad', pickedCount: 2, physicalPct: 10, magicPct: 80 };
  const adBonus = computeDamageBalanceBonus({ teamDamage: needAd, candidateDmgInfo: adChamp, myRole: 1, enemyMap: new Map([[2, '3']]) }); // Galio
  assert.ok(adBonus > 5 && adBonus < 8);
});

test('analyzeEnemyComposition and tailorBuildForMatch re-rank runes, boots, and situational counters', () => {
  const dataset = {
    champions: {
      '266': { key: '266', id: 'Aatrox', zhName: '暗裔剑魔', dmg: { 0: [5, 90, 5] } },
      '516': { key: '516', id: 'Ornn', zhName: '山隐之焰', dmg: { 0: [35, 55, 10] } },
      '111': { key: '111', id: 'Nautilus', zhName: '深海泰坦', dmg: { 4: [55, 40, 5] } },
      '126': { key: '126', id: 'Jayce', zhName: '未来守护者', dmg: { 0: [10, 88, 2] } },
      '238': { key: '238', id: 'Zed', zhName: '影流之主', dmg: { 2: [5, 90, 5] } },
      '157': { key: '157', id: 'Yasuo', zhName: '疾风剑豪', dmg: { 2: [10, 85, 5] } },
      '222': { key: '222', id: 'Jinx', zhName: '暴走萝莉', dmg: { 3: [5, 90, 5] } },
      '122': { key: '122', id: 'Darius', zhName: '诺克萨斯之手', dmg: { 0: [5, 85, 10] } },
    },
  };

  // Heavy physical + heavy heal + multi-tank + heavy CC + lane poke
  const enemyMap = new Map([
    [0, '126'], // Jayce (poke + AD)
    [1, '266'], // Aatrox (heal + AD)
    [2, '238'], // Zed (burst + AD)
    [3, '222'], // Jinx (AD)
    [4, '111'], // Nautilus (CC + tank)
  ]);

  const profile = analyzeEnemyComposition(dataset, enemyMap, 0);
  assert.ok(profile.badges.some((b) => b.tone === 'ad'));
  assert.ok(profile.badges.some((b) => b.tone === 'heal'));
  assert.ok(profile.badges.some((b) => b.tone === 'poke'));

  const build = {
    runes: [
      {
        primaryPage: { id: 8100, name: '主宰', icon: '' },
        primaryRunes: [{ id: 8112, name: '电刑', icon: '' }],
        secondaryPage: { id: 8200, name: '巫术', icon: '' },
        secondaryRunes: [],
        winratePct: 50.5,
        pickRatePct: 40,
      },
      {
        primaryPage: { id: 8000, name: '精密', icon: '' },
        primaryRunes: [{ id: 8010, name: '征服者', icon: '' }],
        secondaryPage: { id: 8400, name: '坚决', icon: '' },
        secondaryRunes: [{ id: 8444, name: '复苏之风', icon: '' }],
        winratePct: 50.2,
        pickRatePct: 35,
      },
    ],
    boots: [
      { items: [{ id: 3006, name: '狂战士胫甲', icon: '' }], winratePct: 51.0, pickRatePct: 40 },
      { items: [{ id: 3047, name: '铁板靴', icon: '' }], winratePct: 50.5, pickRatePct: 35 },
    ],
    coreItems: [{ items: [{ id: 3078, name: '三相之力', icon: '' }], winratePct: 52, pickRatePct: 30 }],
    lastItems: [{ id: 6609, name: '炼金朋克链锯剑', icon: '' }, { id: 6333, name: '死亡之舞', icon: '' }],
  };

  const tailored = tailorBuildForMatch({
    build,
    selfChampionKey: '122',
    myRole: 0,
    dataset,
    enemyMap,
  });

  // Should pick Conquerer + Resolve Second Wind over Electrocute against lane poke
  assert.equal(tailored.recommendedRuneIdx, 1);
  // Should pick Plated Steelcaps (idx 1) against heavy AD
  assert.equal(tailored.recommendedBootIdx, 1);
  assert.ok(tailored.bootReason.includes('铁板靴'));
  assert.ok(tailored.starterTip && tailored.starterTip.includes('多兰之盾'));
  assert.ok(tailored.situationalItems.some((it) => it.reasonTag === '重伤' && it.id === 6609 && it.fromPool === true));
  assert.ok(tailored.situationalItems.some((it) => it.reasonTag === '护甲' && it.id === 6333));
});

test('POST /api/match-build forwards opponentChampionId and returns tailored build', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-mb-'));
  try {
    const slim = slimDatasets(makeMockRawDatasets());
    fs.writeFileSync(path.join(tmpDir, 'draftgap-v5-slim.json'), JSON.stringify(slim), 'utf8');

    const calls = [];
    const app = createServer({
      port: 0,
      cacheDir: tmpDir,
      autoConnect: false,
      buildFetcher: async (cid, role, source, oppId) => {
        calls.push({ cid, role, source, oppId });
        return {
          ok: true,
          source: source === 'opgg' ? 'opgg' : 'qq101',
          sourceLabel: source === 'opgg' ? 'OP.GG 对位' : '腾讯 101 国服',
          matchupApplied: source === 'opgg' && Boolean(oppId),
          build: {
            runes: [{ primaryPage: { id: 8000, name: '精密' }, primaryRunes: [{ id: 8010, name: '征服者' }], secondaryPage: { id: 8400, name: '坚决' }, secondaryRunes: [], winratePct: 51, pickRatePct: 60 }],
            boots: [{ items: [{ id: 3047, name: '铁板靴' }], winratePct: 51, pickRatePct: 55 }],
            starterItems: [],
            coreItems: [],
            lastItems: [],
            summonerSpells: [],
            skillMastery: [],
          },
        };
      },
    });
    const { url } = await app.start();
    try {
      const res = await fetch(`${url}/api/match-build`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          championId: 266,
          role: 0,
          source: 'opgg',
          enemyPicks: [{ championKey: '82', role: 0 }],
        }),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.matchupApplied, true);
      assert.equal(data.opponent?.championKey, '82');
      assert.equal(calls[0].oppId, 82);
      assert.equal(calls[0].source, 'opgg');
      assert.ok(Array.isArray(data.enemyProfile?.badges));
      assert.ok(data.enemyRoleProbabilities && typeof data.enemyRoleProbabilities === 'object');
      assert.ok(data.predictedEnemyRoles && typeof data.predictedEnemyRoles === 'object');
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('tailorBuildForMatch enforces item exclusivity, core dedupe, suppression, and clean CC', () => {
  const dataset = {
    champions: {
      '266': { key: '266', id: 'Aatrox', zhName: '暗裔剑魔', dmg: { 0: [5, 90, 5] } },
      '516': { key: '516', id: 'Ornn', zhName: '山隐之焰', dmg: { 0: [35, 55, 10] } },
      '86': { key: '86', id: 'Garen', zhName: '盖伦', dmg: { 0: [5, 75, 20] } },
      '75': { key: '75', id: 'Nasus', zhName: '内瑟斯', dmg: { 0: [20, 75, 5] } },
      '90': { key: '90', id: 'Malzahar', zhName: '玛尔扎哈', dmg: { 2: [90, 5, 5] } },
      '222': { key: '222', id: 'Jinx', zhName: '暴走萝莉', dmg: { 3: [5, 90, 5] } },
    },
  };

  // AD crit ADC vs Aatrox (heal) + Ornn (tank) + Garen + Nasus + Malzahar (suppression)
  const enemyMap = new Map([
    [0, '266'],
    [1, '516'],
    [2, '90'],
    [3, '86'],
    [4, '75'],
  ]);
  const build = {
    runes: [],
    boots: [],
    coreItems: [{ items: [{ id: 3031, name: '无尽之刃' }, { id: 3046, name: '幻影之舞' }, { id: 3153, name: '破败王者之刃' }], winratePct: 52, pickRatePct: 30 }],
    lastItems: [{ id: 3033, name: '凡性的提醒' }, { id: 3036, name: '多米尼克领主的致意' }],
  };

  const tailored = tailorBuildForMatch({ build, selfChampionKey: '222', myRole: 3, dataset, enemyMap });
  // Ornn (516) counts as 1 hard CC; Garen/Nasus/Malzahar must NOT inflate cleanable heavyCc count
  assert.equal(tailored.enemyProfile.counts.heavyCc, 1);
  assert.equal(tailored.enemyProfile.counts.suppression, 1);
  // Mortal Reminder (3033) and Lord Dominik (3036) must NOT both be recommended
  const has3033 = tailored.situationalItems.some((it) => it.id === 3033);
  const has3036 = tailored.situationalItems.some((it) => it.id === 3036);
  assert.equal(has3033, true);
  assert.equal(has3036, false);
  // Merged tag should mention both 重伤 and 穿甲 when tankFrontline >= 2
  const mortal = tailored.situationalItems.find((it) => it.id === 3033);
  assert.equal(mortal.reasonTag, '重伤+穿甲');
  // Core item (3153) must NOT be duplicated in situationalItems
  assert.equal(tailored.situationalItems.some((it) => it.id === 3153), false);
  // Suppression should suggest Quicksilver Sash / Mercurial Scimitar instead of Cleanse
  assert.ok(tailored.situationalItems.some((it) => it.id === 3139 && it.reasonTag === '解压制'));
  assert.ok(tailored.spellTip && tailored.spellTip.includes('水银饰带'));
  assert.equal(tailored.spellTip.includes('可考虑携带「净化」'), false);
});

test('POST /api/shutdown triggers onShutdown on localhost and rejects foreign Origin', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-sd-'));
  try {
    let called = 0;
    const app = createServer({
      port: 0,
      cacheDir: tmpDir,
      autoConnect: false,
      onShutdown: () => {
        called += 1;
      },
    });
    const { url } = await app.start();
    try {
      const blocked = await fetch(`${url}/api/shutdown`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example.com' },
      });
      assert.equal(blocked.status, 403);
      assert.equal(called, 0);

      const ok = await fetch(`${url}/api/shutdown`, { method: 'POST' });
      assert.equal(ok.status, 200);
      const body = await ok.json();
      assert.equal(body.ok, true);
      assert.equal(body.shuttingDown, true);
      assert.equal(called, 1);
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('normalizeRole recognizes carry and sup aliases', () => {
  assert.equal(normalizeRole('carry'), 3);
  assert.equal(normalizeRole('CARRY'), 3);
  assert.equal(normalizeRole('sup'), 4);
  assert.equal(normalizeRole('SUP'), 4);
});

test('encodePackedDataset and decodePackedDataset preserve exact Elo math and reject corrupt buffers', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const unpacked = slimDatasets(currentPatchRaw, thirtyDaysRaw);
  const bin = encodePackedDataset(structuredClone(unpacked));
  const decoded = decodePackedDataset(bin);

  assert.ok(decoded && decoded._packed);
  assert.equal(decoded.patchVersion, unpacked.patchVersion);
  assert.equal('matchup' in decoded.champions['122'], false);

  const ally = new Map([[1, '120']]);
  const enemy = new Map([[0, '112']]);
  const d1 = analyzeDraft(unpacked, ally, enemy, { riskLevel: 'medium' });
  const d2 = analyzeDraft(decoded, ally, enemy, { riskLevel: 'medium' });
  assert.ok(Math.abs(d1.totalRating - d2.totalRating) < 1e-4);
  assert.deepEqual(
    computeTeamDamageDistribution(unpacked, ally),
    computeTeamDamageDistribution(decoded, ally),
  );

  // Corrupt / truncated buffers safely return null
  assert.equal(decodePackedDataset(Buffer.alloc(8)), null);
  assert.equal(decodePackedDataset(bin.subarray(0, bin.length - 4)), null);
  const badMagic = Buffer.from(bin);
  badMagic[0] = 0x58;
  assert.equal(decodePackedDataset(badMagic), null);
});

test('isRemoteDatasetUpToDate detects unchanged vs newer remote dataset metadata', () => {
  const cached = {
    schemaVersion: SLIM_SCHEMA_VERSION,
    patchVersion: '16.24.1',
    patchDate: '2026-12-18T17:21:28.220Z',
    fullDate: '2026-12-18T17:21:44.592Z',
  };

  assert.equal(
    isRemoteDatasetUpToDate(cached, {
      currentPatchRaw: { version: '16.24.1', date: '2026-12-18T17:21:28.220Z' },
      fullHead: { ok: true, lastModified: 'Fri, 18 Dec 2026 17:21:44 GMT' },
    }),
    true,
  );
  // 忽略 HEAD 不支持的情况
  assert.equal(
    isRemoteDatasetUpToDate(cached, {
      currentPatchRaw: { version: '16.24.1', date: '2026-12-18T17:21:28.220Z' },
      fullHead: { ok: false, lastModified: null },
    }),
    true,
  );
  // 新版本号或新 patchDate 触发下载
  assert.equal(
    isRemoteDatasetUpToDate(cached, {
      currentPatchRaw: { version: '16.24.2', date: '2026-12-18T17:21:28.220Z' },
    }),
    false,
  );
  assert.equal(
    isRemoteDatasetUpToDate(cached, {
      currentPatchRaw: { version: '16.24.1', date: '2026-12-19T17:21:28.220Z' },
    }),
    false,
  );
  // 30-days.json Last-Modified 明显更新也触发下载
  assert.equal(
    isRemoteDatasetUpToDate(cached, {
      currentPatchRaw: { version: '16.24.1', date: '2026-12-18T17:21:28.220Z' },
      fullHead: { ok: true, lastModified: 'Sat, 19 Dec 2026 17:25:00 GMT' },
    }),
    false,
  );
});

test('scoreChampionPersonal uses ~8-game 0-baseline and caps OTP proficiency at +5 Elo', () => {
  const nowMs = Date.parse('2026-12-19T00:00:00Z');
  const mkMatch = (championId, idx) => ({
    gameId: idx,
    queueId: 420,
    gameCreation: nowMs - 1000 * 60 * 60 * 24,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win: idx % 2 === 0,
    role: 0,
    championId,
    opponentChampionId: 112,
    kills: 5,
    deaths: 4,
    assists: 5,
    deathsPerMin: 0.13,
    goldDiffPerMin: 0,
    xpDiffPerMin: 0,
    csDiffPerMin: 0,
    dpmDiff: 0,
    visionAdv: 0,
    teamDamagePct: 0.22,
    killParticipation: 0.5,
  });

  const matches = [
    ...Array.from({ length: 8 }, (_, i) => mkMatch(101, i + 1)),
    ...Array.from({ length: 100 }, (_, i) => mkMatch(102, i + 100)),
  ];
  const model = buildRolePersonalModel({ matches, masteryMap: new Map(), targetRole: 0, currentPatch: '16.24.1', nowMs });

  const regular = scoreChampionPersonal(model, { championId: 101, personalCapRating: 45, nowMs });
  const otp = scoreChampionPersonal(model, { championId: 102, personalCapRating: 45, nowMs });
  const unplayed = scoreChampionPersonal(model, { championId: 999, personalCapRating: 45, nowMs });

  assert.ok(Math.abs(regular.proficiencyRating) < 0.3, `expected ~0, got ${regular.proficiencyRating}`);
  assert.ok(otp.proficiencyRating > 4.5 && otp.proficiencyRating <= 5.01, `expected <=5, got ${otp.proficiencyRating}`);
  assert.equal(unplayed.proficiencyRating, -14);
});

test('extractCompactMatch stores hashed allies without plaintext puuid', () => {
  const selfPuuid = 'self-secret-puuid-1';
  const friendPuuid = 'friend-secret-puuid-2';
  const enemyPuuid = 'enemy-secret-puuid-3';
  const raw = {
    json: {
      gameId: 9001,
      queueId: 440,
      gameCreation: Date.now(),
      gameDuration: 1800,
      gameVersion: '16.24.1',
      participants: [
        { puuid: selfPuuid, teamId: 100, teamPosition: 'JUNGLE', championId: 59, win: true, kills: 5, deaths: 2, assists: 10, goldEarned: 12000, champExperience: 14000, totalDamageDealtToChampions: 20000, totalMinionsKilled: 180 },
        { puuid: friendPuuid, teamId: 100, teamPosition: 'MIDDLE', championId: 61, win: true, kills: 7, deaths: 1, assists: 9, goldEarned: 13000, champExperience: 15000, totalDamageDealtToChampions: 25000, totalMinionsKilled: 220 },
        { puuid: enemyPuuid, teamId: 200, teamPosition: 'JUNGLE', championId: 64, win: false, kills: 3, deaths: 5, assists: 4, goldEarned: 10000, champExperience: 12000, totalDamageDealtToChampions: 14000, totalMinionsKilled: 160 },
      ],
    },
  };

  const compact = extractCompactMatch(raw, selfPuuid);
  assert.ok(Array.isArray(compact.allies));
  assert.equal(compact.allies.length, 1);
  assert.equal(compact.allies[0].h, hashPuuid(friendPuuid));
  assert.equal(compact.allies[0].c, 61);
  assert.equal(compact.allies[0].r, 2);
  const serialized = JSON.stringify(compact);
  assert.equal(serialized.includes(selfPuuid), false);
  assert.equal(serialized.includes(friendPuuid), false);
  assert.equal(serialized.includes(enemyPuuid), false);
});

test('buildPartyContext and scoreCandidatePartySynergy support 3-stack deduplication and clamps', () => {
  const nowMs = Date.parse('2026-12-19T00:00:00Z');
  const h1 = hashPuuid('friend-a');
  const h2 = hashPuuid('friend-b');
  const hRandom = hashPuuid('random-c');

  const mkGame = (id, win, champId, allies) => ({
    gameId: id,
    queueId: 440,
    gameCreation: nowMs - 86400 * 1000,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win,
    role: 1,
    championId: champId,
    allies,
  });

  // 8 games with friend-a (61) + friend-b (54) all wins on champ 59 (Jarvan)
  // 10 baseline losses on champ 120 with friend-a only (so baseWr ~0.45, combo 59+61 stands out sharply)
  const matches = [
    ...Array.from({ length: 8 }, (_, i) => mkGame(i + 1, true, 59, [{ h: h1, c: 61, r: 2 }, { h: h2, c: 54, r: 0 }])),
    ...Array.from({ length: 10 }, (_, i) => mkGame(i + 50, false, 120, [{ h: h1, c: 112, r: 2 }])),
    // Random matched player must NOT be counted
    ...Array.from({ length: 5 }, (_, i) => mkGame(i + 100, true, 64, [{ h: hRandom, c: 103, r: 2 }])),
  ];

  const partyMembers = [
    { role: 2, championKey: '61', hash: h1 },
    { role: 0, championKey: '54', hash: h2 },
  ];
  const ctx = buildPartyContext({ matches, partyMembers, targetRole: 1, currentPatch: '16.24.1', nowMs });
  assert.equal(ctx.hasParty, true);
  assert.equal(ctx.premadeCount, 2);
  // Deduplicated count must be 18 (NOT 26 from double-counting the 8 3-stack games!)
  assert.equal(ctx.roomTotalGames, 18);
  assert.equal(ctx.styleByChamp[59].multiMemberGames, 8);
  assert.equal(ctx.styleByChamp[64], undefined);

  const mockDs = { champions: { '61': { zhName: '发条' }, '54': { zhName: '石头人' } } };
  const jarvan = scoreCandidatePartySynergy(ctx, {
    candidateChampionId: 59,
    partyVoiceSynergyRating: 12, // should clamp to +6
    dataset: mockDs,
  });
  assert.equal(jarvan.voiceRating, 6);
  assert.ok(jarvan.historyRating > 0 && jarvan.historyRating <= 6);
  assert.ok(jarvan.partyRating > 6 && jarvan.partyRating <= 10);
  assert.ok(jarvan.partyReasons.some((r) => r.includes('发条')));

  const randomChamp = scoreCandidatePartySynergy(ctx, { candidateChampionId: 64, dataset: mockDs });
  assert.equal(randomChamp.partyRating, 0);
});

test('computeRecommendations applies party synergy only when enabled and for room party members', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const dataset = slimDatasets(currentPatchRaw, thirtyDaysRaw);
  const friendHash = hashPuuid('my-lobby-friend');
  const nowMs = Date.now();
  const matches = Array.from({ length: 6 }, (_, i) => ({
    gameId: 500 + i,
    queueId: 440,
    gameCreation: nowMs - 86400 * 1000,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win: true,
    role: 0,
    championId: 122,
    allies: [{ h: friendHash, c: 120, r: 1 }],
  }));

  const resWithParty = computeRecommendations({
    dataset,
    matches,
    partyMembers: [{ role: 1, championKey: '120', hash: friendHash }],
    request: {
      myRole: 0,
      mode: 'live',
      myTeam: [{ role: 1, championId: 120, locked: true }],
      theirTeam: [],
      bans: [],
      enablePartySynergy: true,
    },
  });
  const resDisabled = computeRecommendations({
    dataset,
    matches,
    partyMembers: [{ role: 1, championKey: '120', hash: friendHash }],
    request: {
      myRole: 0,
      mode: 'live',
      myTeam: [{ role: 1, championId: 120, locked: true }],
      theirTeam: [],
      bans: [],
      enablePartySynergy: false,
    },
  });

  const d1 = resWithParty.recommendations.find((r) => r.championKey === '122');
  const d2 = resDisabled.recommendations.find((r) => r.championKey === '122');
  assert.ok(d1 && d2);
  assert.ok(d1.partyRating > 0);
  assert.equal(d2.partyRating, 0);
  // draftOnlyWinrate must remain identical regardless of party synergy toggle
  assert.equal(d1.draftOnlyWinrate, d2.draftOnlyWinrate);
  assert.equal(resWithParty.partySummary.premadeCount, 1);
  assert.equal(resDisabled.partySummary.enabled, false);
});

test('includeHovered: false ignores un-locked party member pickIntent for combo and voice synergy', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const dataset = slimDatasets(currentPatchRaw, thirtyDaysRaw);
  const friendHash = hashPuuid('hovered-friend');
  const nowMs = Date.now();
  const matches = Array.from({ length: 6 }, (_, i) => ({
    gameId: 700 + i,
    queueId: 440,
    gameCreation: nowMs - 86400 * 1000,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win: true,
    role: 0,
    championId: 122,
    allies: [{ h: friendHash, c: 120, r: 1 }],
  }));

  const resIgnored = computeRecommendations({
    dataset,
    matches,
    partyMembers: [{ role: 1, championKey: '120', locked: false, hash: friendHash }],
    request: {
      myRole: 0,
      mode: 'live',
      includeHovered: false,
      myTeam: [{ role: 1, championId: 0, pickIntent: 120, locked: false, isSelf: false }],
      theirTeam: [],
      bans: [],
      enablePartySynergy: true,
    },
  });
  const resIncluded = computeRecommendations({
    dataset,
    matches,
    partyMembers: [{ role: 1, championKey: '120', locked: false, hash: friendHash }],
    request: {
      myRole: 0,
      mode: 'live',
      includeHovered: true,
      myTeam: [{ role: 1, championId: 0, pickIntent: 120, locked: false, isSelf: false }],
      theirTeam: [],
      bans: [],
      enablePartySynergy: true,
    },
  });
  const resLocked = computeRecommendations({
    dataset,
    matches,
    partyMembers: [{ role: 1, championKey: '120', locked: true, hash: friendHash }],
    request: {
      myRole: 0,
      mode: 'live',
      includeHovered: false,
      myTeam: [{ role: 1, championId: 120, locked: true, isSelf: false }],
      theirTeam: [],
      bans: [],
      enablePartySynergy: true,
    },
  });

  const dIgnored = resIgnored.recommendations.find((r) => r.championKey === '122');
  const dIncluded = resIncluded.recommendations.find((r) => r.championKey === '122');
  const dLocked = resLocked.recommendations.find((r) => r.championKey === '122');
  assert.ok(dIgnored && dIncluded && dLocked);
  assert.equal(dIgnored.partyVoiceRating, 0);
  assert.equal(dIgnored.partyReasons.some((r) => r.startsWith('配')), false);
  assert.ok(dIncluded.partyReasons.some((r) => r.startsWith('配')));
  assert.ok(dLocked.partyReasons.some((r) => r.startsWith('配')));
  assert.ok(dLocked.partyRating > dIgnored.partyRating);
});

test('scoreCandidatePartySynergy discounts 3-stack overlap and sorts partyReasons by abs score', () => {
  const nowMs = Date.parse('2026-12-19T00:00:00Z');
  const hWeak = hashPuuid('friend-weak');
  const hStrong = hashPuuid('friend-strong');
  const mkGame = (id, win, champId, allies) => ({
    gameId: id,
    queueId: 440,
    gameCreation: nowMs - 86400 * 1000,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win,
    role: 1,
    championId: champId,
    allies,
  });

  // friend-weak 先插入对象键，但胜率与平时一致（~50%，接近 0 分）；friend-strong 组合 12 连胜强于基准
  const matches = [
    ...Array.from({ length: 4 }, (_, i) => mkGame(1 + i, i % 2 === 0, 59, [{ h: hWeak, c: 54, r: 0 }])),
    ...Array.from({ length: 12 }, (_, i) => mkGame(10 + i, true, 59, [{ h: hStrong, c: 61, r: 2 }])),
    ...Array.from({ length: 12 }, (_, i) => mkGame(50 + i, false, 120, [{ h: hStrong, c: 112, r: 2 }])),
    ...Array.from({ length: 10 }, (_, i) => mkGame(80 + i, i % 2 === 0, 120, [{ h: hWeak, c: 111, r: 0 }])),
  ];

  const ctx = buildPartyContext({
    matches,
    partyMembers: [
      { role: 0, championKey: '54', hash: hWeak },
      { role: 2, championKey: '61', hash: hStrong },
    ],
    targetRole: 1,
    currentPatch: '16.24.1',
    nowMs,
  });

  const mockDs = { champions: { '54': { zhName: '石头人' }, '61': { zhName: '发条' } } };
  const scored = scoreCandidatePartySynergy(ctx, {
    candidateChampionId: 59,
    partyVoiceSynergyRating: 0,
    dataset: mockDs,
  });

  assert.ok(scored.historyRating > 0 && scored.historyRating <= 10);
  // 强组合必须排在第一条，不能被排在前面的弱组合挤掉
  assert.ok(scored.partyReasons[0]?.includes('发条'), `expected 发条 first, got ${JSON.stringify(scored.partyReasons)}`);

  // 同批 3 排局重叠：同时命中两个组合 + style 时总分严格受控（<= 10）
  const overlapMatches = [
    ...Array.from({ length: 8 }, (_, i) =>
      mkGame(200 + i, true, 59, [
        { h: hStrong, c: 61, r: 2 },
        { h: hWeak, c: 54, r: 0 },
      ]),
    ),
    ...Array.from({ length: 10 }, (_, i) =>
      mkGame(300 + i, false, 120, [
        { h: hStrong, c: 112, r: 2 },
        { h: hWeak, c: 111, r: 0 },
      ]),
    ),
  ];
  const overlapCtx = buildPartyContext({
    matches: overlapMatches,
    partyMembers: [
      { role: 2, championKey: '61', hash: hStrong },
      { role: 0, championKey: '54', hash: hWeak },
    ],
    targetRole: 1,
    currentPatch: '16.24.1',
    nowMs,
  });
  const overlapScored = scoreCandidatePartySynergy(overlapCtx, {
    candidateChampionId: 59,
    partyVoiceSynergyRating: 0,
    dataset: mockDs,
    personalRawGames: 8,
  });
  // 即使两个组合同时 8 胜，经过强先验 + 双重重叠折扣后严格封顶 <= 6
  assert.ok(overlapScored.historyRating > 0.5 && overlapScored.historyRating <= 6, `got ${overlapScored.historyRating}`);
});

test('partyRoles tracks predicted/swapped ally slot when pm.role is null or matches previewed myRole', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const dataset = slimDatasets(currentPatchRaw, thirtyDaysRaw);
  const friendHash = hashPuuid('role-swap-friend');

  // 制造一个明确的正向 duo 协同（122 与 120 在 myRole=1 vs role=0 或其它空闲位上协同为正）
  dataset.champions['122'].synergy[0] = dataset.champions['122'].synergy[0] || {};
  dataset.champions['122'].synergy[1] = dataset.champions['122'].synergy[1] || {};
  dataset.champions['120'].synergy[0] = dataset.champions['120'].synergy[0] || {};
  for (const r of [0, 1, 2, 3, 4]) {
    dataset.champions['122'].synergy[0][r] = dataset.champions['122'].synergy[0][r] || {};
    dataset.champions['122'].synergy[0][r]['120'] = [650, 1000];
    dataset.champions['120'].synergy[r] = dataset.champions['120'].synergy[r] || {};
    dataset.champions['120'].synergy[r][0] = dataset.champions['120'].synergy[r][0] || {};
    dataset.champions['120'].synergy[r][0]['122'] = [650, 1000];
  }

  // 场景 A：队友 pm.role === null 但已锁定 120
  const resNullRole = computeRecommendations({
    dataset,
    matches: [],
    partyMembers: [{ role: null, championKey: '120', locked: true, hash: friendHash }],
    request: {
      myRole: 0,
      mode: 'live',
      myTeam: [{ role: null, championId: 120, locked: true, isSelf: false }],
      theirTeam: [],
      bans: [],
      enablePartySynergy: true,
    },
  });
  const dNull = resNullRole.recommendations.find((r) => r.championKey === '122');
  assert.ok(dNull);
  assert.ok(dNull.partyVoiceRating > 0, `expected voice synergy > 0 for null pm.role, got ${dNull.partyVoiceRating}`);

  // 场景 B：队友原始分路为 0，但我正在预览换路 myRole = 0（predictTeamRoles 会将队友移至空闲位）
  const resSwapped = computeRecommendations({
    dataset,
    matches: [],
    partyMembers: [{ role: 0, championKey: '120', locked: true, hash: friendHash }],
    request: {
      myRole: 0,
      mode: 'live',
      myTeam: [
        { role: 1, championId: 0, locked: false, isSelf: true },
        { role: 0, championId: 120, locked: true, isSelf: false },
      ],
      theirTeam: [],
      bans: [],
      enablePartySynergy: true,
    },
  });
  const dSwapped = resSwapped.recommendations.find((r) => r.championKey === '122');
  assert.ok(dSwapped);
  assert.ok(dSwapped.partyVoiceRating > 0, `expected voice synergy > 0 when swapped, got ${dSwapped.partyVoiceRating}`);
});

test('buildPartyContext computes deduplicated roomTotalWins, roomWinrate, and top 3 roomTopPairings', () => {
  const nowMs = Date.parse('2026-12-19T00:00:00Z');
  const h1 = hashPuuid('room-mate-1');
  const h2 = hashPuuid('room-mate-2');
  const mkGame = (id, win, champId, allies) => ({
    gameId: id,
    queueId: 440,
    gameCreation: nowMs - 86400 * 1000,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win,
    role: 1,
    championId: champId,
    allies,
  });

  const empty = buildPartyContext({ matches: [], partyMembers: [], targetRole: 1, nowMs });
  assert.equal(empty.roomTotalWins, 0);
  assert.equal(empty.roomWinrate, 0);
  assert.deepEqual(empty.roomTopPairings, []);

  // 4 局 3 排（59+61 与 59+54 同时出现）3 胜 1 负；3 局 120+112 全胜；2 局 64+103 全负；1 局 77+99 1 胜
  const matches = [
    mkGame(1, true, 59, [{ h: h1, c: 61, r: 2 }, { h: h2, c: 54, r: 0 }]),
    mkGame(2, true, 59, [{ h: h1, c: 61, r: 2 }, { h: h2, c: 54, r: 0 }]),
    mkGame(3, true, 59, [{ h: h1, c: 61, r: 2 }, { h: h2, c: 54, r: 0 }]),
    mkGame(4, false, 59, [{ h: h1, c: 61, r: 2 }, { h: h2, c: 54, r: 0 }]),
    mkGame(5, true, 120, [{ h: h1, c: 112, r: 2 }]),
    mkGame(6, true, 120, [{ h: h1, c: 112, r: 2 }]),
    mkGame(7, true, 120, [{ h: h1, c: 112, r: 2 }]),
    mkGame(8, false, 64, [{ h: h2, c: 103, r: 0 }]),
    mkGame(9, false, 64, [{ h: h2, c: 103, r: 0 }]),
    mkGame(10, true, 77, [{ h: h1, c: 99, r: 2 }]),
  ];

  const ctx = buildPartyContext({
    matches,
    partyMembers: [{ hash: h1 }, { hash: h2 }],
    targetRole: 1,
    nowMs,
  });

  // 按局去重：共 10 局，7 胜，胜率 70%
  assert.equal(ctx.roomTotalGames, 10);
  assert.equal(ctx.roomTotalWins, 7);
  assert.equal(ctx.roomWinrate, 70);
  // Top 3 按局数降序
  assert.equal(ctx.roomTopPairings.length, 3);
  assert.equal(ctx.roomTopPairings[0].games, 4);
  assert.equal(ctx.roomTopPairings[0].wins, 3);
  assert.equal(ctx.roomTopPairings[0].winrate, 75);
  assert.equal(ctx.roomTopPairings[1].games, 4);
  assert.equal(ctx.roomTopPairings[2].selfChampId, 120);
  assert.equal(ctx.roomTopPairings[2].allyChampId, 112);
  assert.equal(ctx.roomTopPairings[2].winrate, 100);
});

test('personal winrate smoothing prevents small-sample spikes and party style discounts personal overlap', () => {
  const nowMs = Date.parse('2026-12-20T00:00:00Z');
  const mkMatch = (id, champId, win, goldDiffPerMin = 0) => ({
    gameId: id,
    queueId: 420,
    gameCreation: nowMs - 86400 * 1000,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win,
    role: 0,
    championId: champId,
    goldDiffPerMin,
    xpDiffPerMin: goldDiffPerMin,
    csDiffPerMin: goldDiffPerMin / 50,
    dpmDiff: goldDiffPerMin * 2,
    teamDamagePct: 0.25,
    killParticipation: 0.5,
    deathsPerMin: 0.15,
    laningAdvFlag: goldDiffPerMin > 0 ? 1 : 0,
  });

  // 1 局侥幸赢球 + 20 局基线对局
  const matches = [
    mkMatch(1, 200, true, 0),
    ...Array.from({ length: 20 }, (_, i) => mkMatch(10 + i, 201 + (i % 4), i % 2 === 0, 0)),
  ];
  const model = buildRolePersonalModel({ matches, targetRole: 0, currentPatch: '16.24.1', nowMs });
  const oneWin = scoreChampionPersonal(model, { championId: 200, nowMs });
  // 旧版 1 局赢直接 +12 Elo；新版平滑阻尼后必须 < 1 Elo
  assert.ok(oneWin.winrateRating >= 0 && oneWin.winrateRating < 1.0, `expected <1, got ${oneWin.winrateRating}`);

  // 100% 重叠的开黑对局（14 局全胜且个人总排位也是 14 局）应被大幅折扣
  const h1 = hashPuuid('overlap-friend');
  const partyMatches = [
    ...Array.from({ length: 14 }, (_, i) => ({
      gameId: 500 + i,
      queueId: 440,
      gameCreation: nowMs - 86400 * 1000,
      gameDuration: 1800,
      gameVersion: '16.24.1',
      remake: false,
      win: true,
      role: 2,
      championId: 8,
      allies: [{ h: h1, c: 999, r: 1 }],
    })),
    ...Array.from({ length: 14 }, (_, i) => ({
      gameId: 600 + i,
      queueId: 440,
      gameCreation: nowMs - 86400 * 1000,
      gameDuration: 1800,
      gameVersion: '16.24.1',
      remake: false,
      win: false,
      role: 2,
      championId: 103,
      allies: [{ h: h1, c: 998, r: 1 }],
    })),
  ];
  const ctx = buildPartyContext({
    matches: partyMatches,
    partyMembers: [{ hash: h1, role: 1, championKey: '59' }],
    targetRole: 2,
    currentPatch: '16.24.1',
    nowMs,
  });
  const noOverlap = scoreCandidatePartySynergy(ctx, { candidateChampionId: 8, personalRawGames: 0 });
  const fullOverlap = scoreCandidatePartySynergy(ctx, { candidateChampionId: 8, personalRawGames: 14 });
  assert.ok(fullOverlap.historyRating > 0 && fullOverlap.historyRating <= 0.85, `expected <=0.85, got ${fullOverlap.historyRating}`);
  assert.ok(fullOverlap.historyRating < noOverlap.historyRating * 0.35);
});

test('summarizeTeammateMatches radar distinguishes carry vs low-quality winrate and detects autofill, practice, OTP, and tilt', () => {
  const nowMs = Date.parse('2026-12-20T00:00:00Z');
  const puuid = 'tm-radar-puuid';
  const mkSgpGame = (idx, { champId = 103, role = 'MIDDLE', win = true, k = 8, d = 2, a = 9, kp = 0.65, dmgPct = 0.29, ageMin = 30 }) => ({
    json: {
      gameCreation: nowMs - ageMin * 60 * 1000,
      gameDuration: 1800,
      participants: [
        {
          puuid,
          teamId: 100,
          championId: champId,
          teamPosition: role,
          win,
          kills: k,
          deaths: d,
          assists: a,
          totalDamageDealtToChampions: 25000,
          challenges: { killParticipation: kp, teamDamagePercentage: dmgPct },
        },
        { puuid: 'other', teamId: 100, championId: 54, teamPosition: 'TOP', win, kills: 2, deaths: 4, assists: 5, totalDamageDealtToChampions: 10000 },
      ],
    },
  });

  // 1. 大腿 + 绝活（即使只有 50% 胜率，高 KDA 低死高输出仍评 carry）
  const carryGames = Array.from({ length: 10 }, (_, i) =>
    mkSgpGame(i, { champId: 103, role: 'MIDDLE', win: i % 2 === 0, k: 9, d: 2, a: 8, kp: 0.68, dmgPct: 0.31 }),
  );
  const carrySum = summarizeTeammateMatches(carryGames, puuid, 103, 'sgp', { assignedRole: 2, nowMs });
  assert.equal(carrySum.tier, 'carry');
  assert.equal(carrySum.isCurrentChampOtp, true);
  assert.equal(carrySum.isAutofill, false);
  assert.ok(carrySum.tags.some((t) => t.label === '大腿'));
  assert.ok(carrySum.tags.some((t) => t.label === '绝活'));

  // 2. 躺赢/状态低迷 + 补位 + 练英雄（虽然 55% 胜率但 KDA 极低、场均死 9 次）
  const riskGames = Array.from({ length: 10 }, (_, i) =>
    mkSgpGame(i, { champId: 103, role: 'MIDDLE', win: i < 6, k: 2, d: 9, a: 5, kp: 0.32, dmgPct: 0.12 }),
  );
  const riskSum = summarizeTeammateMatches(riskGames, puuid, 59, 'sgp', { assignedRole: 1, nowMs });
  assert.equal(riskSum.tier, 'risk');
  assert.equal(riskSum.isAutofill, true);
  assert.equal(riskSum.isPracticing, true);
  assert.ok(riskSum.tags.some((t) => t.label === '补位'));
  assert.ok(riskSum.tags.some((t) => t.label === '练英雄'));

  // 3. 连败上头（近 3 小时秒排 4 连败 + 高死亡）
  const tiltGames = [
    mkSgpGame(1, { win: false, k: 1, d: 9, a: 2, ageMin: 15 }),
    mkSgpGame(2, { win: false, k: 2, d: 8, a: 3, ageMin: 55 }),
    mkSgpGame(3, { win: false, k: 1, d: 7, a: 4, ageMin: 95 }),
    mkSgpGame(4, { win: false, k: 2, d: 8, a: 2, ageMin: 135 }),
    mkSgpGame(5, { win: true, k: 6, d: 3, a: 6, ageMin: 200 }),
    mkSgpGame(6, { win: true, k: 5, d: 3, a: 6, ageMin: 240 }),
  ];
  const tiltSum = summarizeTeammateMatches(tiltGames, puuid, 103, 'sgp', { assignedRole: 2, nowMs });
  assert.equal(tiltSum.isTilted, true);
  assert.equal(tiltSum.tags[0]?.label, '连败上头');
});

test('sampleHumanDelayMs produces bounded CSPRNG human-like delays with anti-repeat spacing', () => {
  assert.equal(sampleHumanDelayMs(0), 0);
  for (const sec of [1, 2, 3]) {
    const maxMs = sec * 1000;
    const minMs = Math.min(280, Math.round(maxMs * 0.22));
    const samples = [];
    let prev = null;
    for (let i = 0; i < 500; i++) {
      const d = sampleHumanDelayMs(sec, { lastDelayMs: prev });
      assert.ok(Number.isInteger(d));
      assert.ok(d >= minMs && d <= maxMs, `delay ${d} out of [${minMs}, ${maxMs}]`);
      if (prev !== null) {
        assert.ok(Math.abs(d - prev) >= 40, `adjacent repeat too close: ${prev} -> ${d}`);
      }
      samples.push(d);
      prev = d;
    }
    const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
    const std = Math.sqrt(samples.reduce((a, b) => a + (b - mean) ** 2, 0) / samples.length);
    assert.ok(mean > minMs + (maxMs - minMs) * 0.3 && mean < maxMs - (maxMs - minMs) * 0.25, `unexpected mean ${mean}`);
    assert.ok(std > (maxMs - minMs) * 0.08, `std too narrow: ${std}`);
  }
});

test('POST /api/settings/auto-accept defaults disabled, normalizes invalid values, and blocks foreign Origin', async () => {
  assert.deepEqual(normalizeAutoAcceptConfig({ enabled: 1, maxDelaySec: 99 }), { enabled: true, maxDelaySec: 2 });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-auto-accept-'));
  try {
    const app = createServer({ port: 0, cacheDir: tmpDir, autoConnect: false });
    const { url } = await app.start();
    try {
      const st0 = await (await fetch(`${url}/api/status`)).json();
      assert.equal(st0.autoAccept.enabled, false);
      assert.equal(st0.autoAccept.maxDelaySec, 2);

      const upd = await (
        await fetch(`${url}/api/settings/auto-accept`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true, maxDelaySec: 3 }),
        })
      ).json();
      assert.equal(upd.ok, true);
      assert.equal(upd.autoAccept.enabled, true);
      assert.equal(upd.autoAccept.maxDelaySec, 3);

      const bad = await (
        await fetch(`${url}/api/settings/auto-accept`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false, maxDelaySec: 42 }),
        })
      ).json();
      assert.equal(bad.autoAccept.enabled, false);
      assert.equal(bad.autoAccept.maxDelaySec, 2);

      const blocked = await fetch(`${url}/api/settings/auto-accept`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ enabled: true, maxDelaySec: 1 }),
      });
      assert.equal(blocked.status, 403);
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('updater compareVersions, local directory manifest check, and PE/SHA-256 verification', async () => {
  assert.equal(compareVersions('0.7.4', '0.8.0'), -1);
  assert.equal(compareVersions('0.8.0', '0.8.0'), 0);
  assert.equal(compareVersions('1.0.0', '0.9.9'), 1);

  assert.ok(Array.isArray(DEFAULT_GH_MIRRORS) && DEFAULT_GH_MIRRORS.length >= 2);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-upd-test-'));
  try {
    const fakeExePath = path.join(tmpDir, 'RiftDraft-Setup-v0.9.0.exe');
    const fakeBuf = Buffer.alloc(4096, 0);
    fakeBuf[0] = 0x4d; // 'M'
    fakeBuf[1] = 0x5a; // 'Z'
    fs.writeFileSync(fakeExePath, fakeBuf);
    const sha = computeFileSha256(fakeExePath);

    assert.equal(verifyInstallerFile(fakeExePath, sha, { minBytes: 1024 }).ok, true);

    fs.writeFileSync(
      path.join(tmpDir, 'latest.json'),
      JSON.stringify({ version: '0.9.0', fileName: 'RiftDraft-Setup-v0.9.0.exe', sha256: sha, notes: 'test release' }),
      'utf8',
    );
    const found = await checkForUpdate({ currentVersion: '0.8.0', source: tmpDir });
    assert.equal(found.ok, true);
    assert.equal(found.mode, 'local');
    assert.equal(found.hasUpdate, true);
    assert.equal(found.latestVersion, '0.9.0');
    assert.equal(found.sha256, sha);

    const upToDate = await checkForUpdate({ currentVersion: '0.9.0', source: tmpDir });
    assert.equal(upToDate.ok, true);
    assert.equal(upToDate.hasUpdate, false);

    // SHA-256 不匹配必须拦截并删除文件
    assert.throws(() => verifyInstallerFile(fakeExePath, '0'.repeat(64), { minBytes: 1024 }));
    assert.equal(fs.existsSync(fakeExePath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('validateRunePagePayload and POST /api/apply-runes validate perks and block foreign Origin', async () => {
  assert.equal(validateRunePagePayload({ primaryStyleId: 8000, subStyleId: 8000, selectedPerkIds: [1, 2, 3, 4, 5, 6, 7, 8, 9] }).ok, false);
  assert.equal(validateRunePagePayload({ primaryStyleId: 8000, subStyleId: 8400, selectedPerkIds: [1, 2, 3] }).ok, false);
  const okValid = validateRunePagePayload({
    name: '诺克萨斯之手 上单',
    primaryStyleId: 8000,
    subStyleId: 8400,
    selectedPerkIds: [8010, 9111, 9104, 8299, 8473, 8242, 5005, 5008, 5001],
  });
  assert.equal(okValid.ok, true);
  assert.ok(okValid.page.name.startsWith('RiftDraft · '));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-runes-api-'));
  let captured = null;
  try {
    const app = createServer({
      port: 0,
      cacheDir: tmpDir,
      autoConnect: false,
      runeApplier: async (page) => {
        captured = page;
        return { ok: true, pageId: 77, pageName: page.name, replacedExisting: false };
      },
    });
    const { url } = await app.start();
    try {
      const bad = await fetch(`${url}/api/apply-runes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ primaryStyleId: 8000, subStyleId: 8400, selectedPerkIds: [1, 2] }),
      });
      assert.equal(bad.status, 400);

      const blocked = await fetch(`${url}/api/apply-runes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify(okValid.page),
      });
      assert.equal(blocked.status, 403);

      const res = await fetch(`${url}/api/apply-runes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(okValid.page),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.pageId, 77);
      assert.deepEqual(captured.selectedPerkIds, okValid.page.selectedPerkIds);
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/settings/ui and GET /api/update/status work cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'akari-ui-upd-'));
  try {
    const app = createServer({ port: 0, cacheDir: tmpDir, autoConnect: false });
    const { url } = await app.start();
    try {
      const updRes = await (await fetch(`${url}/api/update/status`)).json();
      assert.equal(updRes.ok, true);
      assert.equal(updRes.updater.currentVersion, PKG_VERSION);
      assert.equal(updRes.updater.source, '173673419-ui/Rift-Draft');

      const uiRes = await (
        await fetch(`${url}/api/settings/ui`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ autoPopupOnChampSelect: false }),
        })
      ).json();
      assert.equal(uiRes.ok, true);
      assert.equal(uiRes.ui.autoPopupOnChampSelect, false);
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ================= v0.8.2 安全与稳定性回归测试 =================

function makeFakePeBuffer(sizeBytes = 600 * 1024, fillByte = 0x55) {
  const buf = Buffer.alloc(sizeBytes, fillByte);
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  return buf;
}

async function startMockHttpServer(handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  return {
    server: srv,
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => srv.close(resolve)),
  };
}

test('verifyInstallerFile rejects missing/null/malformed SHA-256 by default and removes file', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v082-sha-'));
  try {
    for (const badHash of [null, undefined, '', 'not-a-hash', 'a'.repeat(63)]) {
      const f = path.join(tmpDir, 'dummy-512k.exe');
      fs.writeFileSync(f, makeFakePeBuffer(512 * 1024, 0x01));
      assert.throws(() => verifyInstallerFile(f, badHash));
      assert.equal(fs.existsSync(f), false, `expected file removed for badHash=${String(badHash)}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('checkForUpdate enforces SHA-256 in url mode and cross-source verification in github mode', async () => {
  const validSha = 'a'.repeat(64);
  const tamperedSha = 'b'.repeat(64);

  const manifestNoSha = await startMockHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '0.9.0', fileName: 'RiftDraft-Setup-v0.9.0.exe' }));
  });
  const officialOk = await startMockHttpServer((req, res) => {
    if (req.url.endsWith('/latest.json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.9.0', fileName: 'RiftDraft-Setup-v0.9.0.exe', sha256: validSha }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const officialDown = await startMockHttpServer((req, res) => {
    res.writeHead(502);
    res.end('down');
  });
  const apiNoDigest = await startMockHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      tag_name: 'v0.9.0',
      assets: [{ name: 'RiftDraft-Setup-v0.9.0.exe', browser_download_url: 'http://127.0.0.1/none.exe' }],
    }));
  });
  const apiWithDigest = await startMockHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      tag_name: 'v0.9.0',
      assets: [{
        name: 'RiftDraft-Setup-v0.9.0.exe',
        browser_download_url: 'http://127.0.0.1/ok.exe',
        digest: `sha256:${validSha}`,
      }],
    }));
  });
  const mirror1 = await startMockHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '0.9.0', fileName: 'RiftDraft-Setup-v0.9.0.exe', sha256: validSha }));
  });
  const mirror2Same = await startMockHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '0.9.0', fileName: 'RiftDraft-Setup-v0.9.0.exe', sha256: validSha }));
  });
  const mirror2Tampered = await startMockHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '0.9.0', fileName: 'RiftDraft-Setup-v0.9.0.exe', sha256: tamperedSha }));
  });

  try {
    // 1. url 模式缺少 sha256 必须拒绝
    const urlRes = await checkForUpdate({ currentVersion: '0.8.2', source: `${manifestNoSha.baseUrl}/latest.json`, timeoutMs: 2000 });
    assert.equal(urlRes.ok, false);

    // 2. github 官方源可用且哈希合法 → 通过
    const ghOfficial = await checkForUpdate({
      currentVersion: '0.8.2',
      source: 'test/Rift-Draft',
      releaseBaseUrl: officialOk.baseUrl,
      apiBaseUrl: apiNoDigest.baseUrl,
      mirrors: [],
      timeoutMs: 2000,
    });
    assert.equal(ghOfficial.ok, true);
    assert.equal(ghOfficial.sha256, validSha);

    // 3. github API 回退无 digest → 绝不返回 sha256: null，直接失败
    const ghApiNoDigest = await checkForUpdate({
      currentVersion: '0.8.2',
      source: 'test/Rift-Draft',
      releaseBaseUrl: officialDown.baseUrl,
      apiBaseUrl: apiNoDigest.baseUrl,
      mirrors: [],
      timeoutMs: 2000,
    });
    assert.equal(ghApiNoDigest.ok, false);

    // 4. github API 回退有官方 digest → 通过
    const ghApiDigest = await checkForUpdate({
      currentVersion: '0.8.2',
      source: 'test/Rift-Draft',
      releaseBaseUrl: officialDown.baseUrl,
      apiBaseUrl: apiWithDigest.baseUrl,
      mirrors: [],
      timeoutMs: 2000,
    });
    assert.equal(ghApiDigest.ok, true);
    assert.equal(ghApiDigest.sha256, validSha);

    // 5. 官方不可达、仅 1 个镜像 → 无法交叉校验，拒绝
    const ghOneMirror = await checkForUpdate({
      currentVersion: '0.8.2',
      source: 'test/Rift-Draft',
      releaseBaseUrl: officialDown.baseUrl,
      apiBaseUrl: officialDown.baseUrl,
      mirrors: [`${mirror1.baseUrl}/`],
      timeoutMs: 2000,
    });
    assert.equal(ghOneMirror.ok, false);

    // 6. 官方不可达、2 个独立镜像主机（127.0.0.1:port1 vs localhost:port2）一致 → 通过
    const ghTwoMirrors = await checkForUpdate({
      currentVersion: '0.8.2',
      source: 'test/Rift-Draft',
      releaseBaseUrl: officialDown.baseUrl,
      apiBaseUrl: officialDown.baseUrl,
      mirrors: [`http://127.0.0.1:${mirror1.port}/`, `http://localhost:${mirror2Same.port}/`],
      timeoutMs: 2000,
    });
    assert.equal(ghTwoMirrors.ok, true);
    assert.equal(ghTwoMirrors.sha256, validSha);

    // 7. 镜像哈希不一致（疑似被篡改） → 中止更新
    const ghConflict = await checkForUpdate({
      currentVersion: '0.8.2',
      source: 'test/Rift-Draft',
      releaseBaseUrl: officialDown.baseUrl,
      apiBaseUrl: officialDown.baseUrl,
      mirrors: [`http://127.0.0.1:${mirror1.port}/`, `http://localhost:${mirror2Tampered.port}/`],
      timeoutMs: 2000,
    });
    assert.equal(ghConflict.ok, false);

    // 8. 官方清单与 GitHub API 因 CDN 缓存存在新旧版本差（0.9.1 vs 0.9.0）→ 取更高版本且固定 tag 下载地址
    const officialNewer = await startMockHttpServer((req, res) => {
      if (req.url.endsWith('/latest.json')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '0.9.1', fileName: 'RiftDraft-Setup-v0.9.1.exe', sha256: tamperedSha }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const officialConflict = await startMockHttpServer((req, res) => {
      if (req.url.endsWith('/latest.json')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '0.9.0', fileName: 'RiftDraft-Setup-v0.9.0.exe', sha256: tamperedSha }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      const ghVersionSkew = await checkForUpdate({
        currentVersion: '0.8.2',
        source: 'test/Rift-Draft',
        releaseBaseUrl: officialNewer.baseUrl,
        apiBaseUrl: apiWithDigest.baseUrl,
        mirrors: [],
        timeoutMs: 2000,
      });
      assert.equal(ghVersionSkew.ok, true);
      assert.equal(ghVersionSkew.latestVersion, '0.9.1');
      assert.equal(ghVersionSkew.sha256, tamperedSha);
      assert.ok(ghVersionSkew.downloadUrl.includes('/releases/download/v0.9.1/RiftDraft-Setup-v0.9.1.exe'));

      // 同版本哈希不同 → 仍必须中止
      const ghSameVerConflict = await checkForUpdate({
        currentVersion: '0.8.2',
        source: 'test/Rift-Draft',
        releaseBaseUrl: officialConflict.baseUrl,
        apiBaseUrl: apiWithDigest.baseUrl,
        mirrors: [],
        timeoutMs: 2000,
      });
      assert.equal(ghSameVerConflict.ok, false);
    } finally {
      await Promise.all([officialNewer.close(), officialConflict.close()]);
    }
  } finally {
    await Promise.all([
      manifestNoSha.close(),
      officialOk.close(),
      officialDown.close(),
      apiNoDigest.close(),
      apiWithDigest.close(),
      mirror1.close(),
      mirror2Same.close(),
      mirror2Tampered.close(),
    ]);
  }
});

test('downloadAndPrepareInstaller fails over on HTTP 200 HTML and handles mid-stream socket abort without hanging', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v082-dl-'));
  const peBuf = makeFakePeBuffer(64 * 1024, 0x42);
  const peFile = path.join(tmpDir, 'valid.exe');
  fs.writeFileSync(peFile, peBuf);
  const expectedSha = computeFileSha256(peFile);

  const html200 = await startMockHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>mirror error page</body></html>'.repeat(200));
  });
  const abortMidStream = await startMockHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': peBuf.length });
    res.write(peBuf.subarray(0, 1024));
    setTimeout(() => {
      res.socket?.destroy();
    }, 20);
  });
  const goodServer = await startMockHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': peBuf.length });
    res.end(peBuf);
  });

  try {
    // 1. 主镜像返回 HTTP 200 HTML → 自动切换备用源成功
    const r1 = await downloadAndPrepareInstaller({
      tempDir: path.join(tmpDir, 't1'),
      minBytes: 1024,
      updateInfo: {
        latestVersion: '0.9.0',
        fileName: 'RiftDraft-Setup-v0.9.0.exe',
        sha256: expectedSha,
        downloadCandidates: [`${html200.baseUrl}/bad.exe`, `${goodServer.baseUrl}/ok.exe`],
      },
    });
    assert.equal(fs.existsSync(r1.installerPath), true);
    assert.equal(computeFileSha256(r1.installerPath), expectedSha);

    // 2. 主镜像中途断开连接 → 不卡死、清理半成品并切换备用源成功
    const r2 = await downloadAndPrepareInstaller({
      tempDir: path.join(tmpDir, 't2'),
      minBytes: 1024,
      updateInfo: {
        latestVersion: '0.9.0',
        fileName: 'RiftDraft-Setup-v0.9.0.exe',
        sha256: expectedSha,
        downloadCandidates: [`${abortMidStream.baseUrl}/cut.exe`, `${goodServer.baseUrl}/ok.exe`],
      },
    });
    assert.equal(fs.existsSync(r2.installerPath), true);
    assert.equal(computeFileSha256(r2.installerPath), expectedSha);

    // 3. 全部候选源中途断连 → 快速失败且不残留半成品文件
    const t3Dir = path.join(tmpDir, 't3');
    await assert.rejects(() =>
      downloadAndPrepareInstaller({
        tempDir: t3Dir,
        minBytes: 1024,
        updateInfo: {
          latestVersion: '0.9.0',
          fileName: 'RiftDraft-Setup-v0.9.0.exe',
          sha256: expectedSha,
          downloadCandidates: [`${abortMidStream.baseUrl}/cut.exe`],
        },
      }),
    );
    assert.equal(fs.existsSync(path.join(t3Dir, 'RiftDraft-Setup-v0.9.0.exe')), false);
  } finally {
    await Promise.all([html200.close(), abortMidStream.close(), goodServer.close()]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('launchInstallerUpgrade rejects missing executable and detectInstalledApp distinguishes installed vs portable', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v082-inst-'));
  try {
    await assert.rejects(
      () => launchInstallerUpgrade({ installerPath: path.join(tmpDir, 'does-not-exist.exe'), installDir: tmpDir, isInstalledSea: true }),
      /启动安装程序失败/,
    );

    // 便携单文件 exe（无 RiftDraft.exe / uninstall.exe）
    assert.equal(detectInstalledApp({ isSea: true, execPath: path.join(tmpDir, 'rift-draft.exe'), projectRoot: tmpDir }), false);
    assert.equal(detectInstalledApp({ isSea: true, execPath: path.join(tmpDir, 'rift-draft-server.exe'), projectRoot: tmpDir }), false);

    // 标准安装目录（rift-draft-server.exe + RiftDraft.exe + uninstall.exe）
    fs.writeFileSync(path.join(tmpDir, 'RiftDraft.exe'), '');
    fs.writeFileSync(path.join(tmpDir, 'uninstall.exe'), '');
    assert.equal(detectInstalledApp({ isSea: true, execPath: path.join(tmpDir, 'rift-draft-server.exe'), projectRoot: tmpDir }), true);
    assert.equal(detectInstalledApp({ isSea: false, execPath: path.join(tmpDir, 'rift-draft-server.exe'), projectRoot: tmpDir }), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createServer isolates multi-account matches/mastery and discards stale async sync responses', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v082-acct-'));
  let activeMockAccount = 'A';
  let connected = true;
  let releaseDelayedSyncA;
  const delayedSyncA = new Promise((resolve) => {
    releaseDelayedSyncA = resolve;
  });

  const matchA = { gameId: 1001, queueId: 420, gameCreation: Date.now(), gameDuration: 1800, win: true, role: 0, championId: 122 };
  const matchB = { gameId: 2002, queueId: 420, gameCreation: Date.now(), gameDuration: 1800, win: true, role: 0, championId: 266 };

  const app = createServer({
    port: 0,
    cacheDir: tmpDir,
    seedDir: tmpDir,
    autoConnect: false,
    lcuHooks: {
      discoverClient: async () =>
        connected ? { found: true, method: 'mock', port: 12345, token: 'tok' } : { found: false },
      getCurrentSummoner: async () => ({
        ok: true,
        puuid: activeMockAccount === 'A' ? 'puuid-account-a' : 'puuid-account-b',
        summonerLevel: activeMockAccount === 'A' ? 300 : 120,
      }),
      getEntitlementsToken: async () => ({
        ok: true,
        accessToken: 'mock-jwt',
        expMs: Date.now() + 3600_000,
        jwtMeta: {},
      }),
      resolveRegionAndPlatform: async () => ({
        region: 'TENCENT',
        rsoPlatformId: 'NJ100',
        sgpServerId: 'TENCENT_NJ100',
      }),
      getChampionMastery: async () => ({
        ok: true,
        masteryMap: new Map(
          activeMockAccount === 'A'
            ? [[122, { championPoints: 50000 }], [112, { championPoints: 30000 }]]
            : [[266, { championPoints: 90000 }]],
        ),
      }),
      getChampSelectSession: async () =>
        connected
          ? { ok: true, status: 200, session: { inChampSelect: false, myTeam: [], theirTeam: [], bans: [] } }
          : { ok: false, status: 0, session: null },
      getLobbyMembers: async () => ({ ok: true, inLobby: false, memberPuuids: [] }),
      getGameflowPhase: async () => ({ ok: true, phase: 'Lobby' }),
      getSgpBaseUrl: () => 'https://mock-sgp.local',
      syncSgpMatches: async ({ puuid }) => {
        if (puuid === 'puuid-account-a') {
          await delayedSyncA;
          return { matches: [matchA], totalCount: 1, syncedAt: new Date().toISOString() };
        }
        throw new Error('SGP offline for account B');
      },
      getLcuRecentMatches: async (_client, puuid) => {
        if (puuid === 'puuid-account-b') {
          return { ok: true, matches: [matchB] };
        }
        return { ok: true, matches: [matchA] };
      },
    },
  });

  try {
    // 1. 连接账号 A（触发慢 SGP 同步）
    await app.tickOnce();
    const snapA = app.getAccountSnapshot();
    assert.equal(snapA.masteryCount, 2);

    // 2. 断开账号 A → 清空战绩与熟练度
    connected = false;
    await app.tickOnce();
    const snapDisc = app.getAccountSnapshot();
    assert.equal(snapDisc.activeAccountKey, null);
    assert.equal(snapDisc.matchCount, 0);
    assert.equal(snapDisc.masteryCount, 0);

    // 3. 切换连接账号 B（SGP 失败，应成功回退 LCU 加载 B 的战绩，不被 A 阻挡）
    activeMockAccount = 'B';
    connected = true;
    await app.tickOnce();
    await new Promise((r) => setTimeout(r, 30));
    const snapB = app.getAccountSnapshot();
    assert.equal(snapB.masteryCount, 1);
    assert.deepEqual(snapB.matchIds, [2002]);
    assert.equal(app.state.sgp.source, 'lcu');

    // 4. 释放账号 A 延迟返回的旧 SGP 结果 → 必须被 epoch 守卫丢弃，绝不污染账号 B
    releaseDelayedSyncA();
    await new Promise((r) => setTimeout(r, 30));
    const snapAfter = app.getAccountSnapshot();
    assert.deepEqual(snapAfter.matchIds, [2002]);
    assert.equal(snapAfter.masteryCount, 1);
    assert.equal(app.state.sgp.source, 'lcu');
  } finally {
    releaseDelayedSyncA();
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('normalizeChampSelectSession preserves actionGroups and /api/diagnostics exposes anonymized recentDraftSnapshots', async () => {
  const session = normalizeChampSelectSession({
    queueId: 440,
    localPlayerCellId: 1,
    timer: { phase: 'BAN_PICK' },
    myTeam: [
      { cellId: 1, assignedPosition: 'top', championId: 122, puuid: 'secret-self-puuid' },
      { cellId: 2, assignedPosition: 'jungle', championId: 0, puuid: 'secret-ally-puuid' },
    ],
    theirTeam: [{ cellId: 6, championId: 266 }],
    bans: { myTeamBans: [112], theirTeamBans: [] },
    actions: [
      [{ actorCellId: 1, type: 'ban', championId: 112, completed: true, isInProgress: false, isAllyAction: true }],
      [
        { actorCellId: 1, type: 'pick', championId: 122, completed: true, isInProgress: false, isAllyAction: true },
        { actorCellId: 2, type: 'pick', championId: 0, completed: false, isInProgress: true, isAllyAction: true },
      ],
    ],
  });
  assert.equal(session.actionGroups.length, 2);
  assert.equal(session.actionGroups[1].length, 2);
  assert.equal(session.actionGroups[1][0].turnIdx, 1);
  assert.equal(session.actionGroups[1][0].completed, true);
  assert.equal(session.actionGroups[1][1].isInProgress, true);
  assert.equal(session.actionGroups[1][1].isAllyAction, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v083-snap-'));
  const app = createServer({
    port: 0,
    cacheDir: tmpDir,
    seedDir: tmpDir,
    autoConnect: false,
    lcuHooks: {
      discoverClient: async () => ({ found: true, method: 'mock', port: 12345, token: 'tok' }),
      getCurrentSummoner: async () => ({ ok: true, puuid: 'secret-self-puuid', summonerLevel: 200 }),
      getEntitlementsToken: async () => ({ ok: false }),
      resolveRegionAndPlatform: async () => ({ region: 'TENCENT', rsoPlatformId: 'NJ100', sgpServerId: 'TENCENT_NJ100' }),
      getChampionMastery: async () => ({ ok: true, masteryMap: new Map() }),
      getChampSelectSession: async () => ({ ok: true, status: 200, session }),
      getLobbyMembers: async () => ({ ok: true, inLobby: false, memberPuuids: [] }),
      getLcuRecentMatches: async () => ({ ok: true, matches: [] }),
    },
  });
  try {
    const { url } = await app.start();
    await app.tickOnce(); // connect
    await app.tickOnce(); // record champSelect snapshot
    const diagText = await (await fetch(`${url}/api/diagnostics`)).text();
    assert.equal(diagText.includes('secret-self-puuid'), false);
    assert.equal(diagText.includes('secret-ally-puuid'), false);
    const diag = JSON.parse(diagText);
    assert.equal(diag.recentDraftSnapshots.length, 1);
    assert.equal(diag.recentDraftSnapshots[0].actionGroups[1].length, 2);
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('hot-update detectHotUpdateSupport, verifyAppBundleZip, downloadAndStageAppBundle failover, and appBundle conflict check', async () => {
  const { spawnSync } = await import('node:child_process');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v084-hot-'));
  try {
    // 1. detectHotUpdateSupport 识别分离式安装目录
    const installDir = path.join(tmpDir, 'install');
    assert.equal(detectHotUpdateSupport({ projectRoot: installDir }).supported, false);
    fs.mkdirSync(path.join(installDir, 'runtime'), { recursive: true });
    fs.mkdirSync(path.join(installDir, 'app'), { recursive: true });
    fs.writeFileSync(path.join(installDir, 'RiftDraft.exe'), '');
    fs.writeFileSync(path.join(installDir, 'uninstall.exe'), '');
    fs.writeFileSync(path.join(installDir, 'runtime', 'rift-draft-node.exe'), '');
    fs.writeFileSync(path.join(installDir, 'runtime', 'runtime.json'), JSON.stringify({ runtimeVersion: '1' }));
    fs.writeFileSync(path.join(installDir, 'app', 'server.cjs'), '');
    assert.deepEqual(detectHotUpdateSupport({ projectRoot: installDir }), { supported: true, runtimeVersion: '1' });
    assert.equal(detectInstalledApp({ isSea: false, execPath: 'node.exe', projectRoot: installDir }), true);

    // 2. 构造合法 app-bundle zip（含 server.cjs 与 public/index.html）
    const srcBundle = path.join(tmpDir, 'src-bundle');
    fs.mkdirSync(path.join(srcBundle, 'public'), { recursive: true });
    fs.writeFileSync(path.join(srcBundle, 'server.cjs'), 'console.log("ok");'.repeat(400));
    fs.writeFileSync(path.join(srcBundle, 'app-meta.json'), JSON.stringify({ version: '0.9.0', minRuntime: '1' }));
    fs.writeFileSync(path.join(srcBundle, 'public', 'index.html'), '<html><body>RiftDraft</body></html>'.repeat(200));
    const zipPath = path.join(tmpDir, 'RiftDraft-App-v0.9.0.zip');
    const q = (s) => `'${s.replace(/'/g, "''")}'`;
    const ps = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory(${q(srcBundle)}, ${q(zipPath)})`;
    const zRes = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8' });
    assert.equal(zRes.status, 0, zRes.stderr || zRes.stdout);
    const zipBuf = fs.readFileSync(zipPath);
    const zipSha = computeFileSha256(zipPath);

    assert.equal(verifyAppBundleZip(zipPath, zipSha, { minBytes: 128 }).ok, true);
    const badZip = path.join(tmpDir, 'bad.zip');
    fs.writeFileSync(badZip, Buffer.alloc(6000, 0x20));
    assert.throws(() => verifyAppBundleZip(badZip, zipSha, { minBytes: 128 }));
    assert.equal(fs.existsSync(badZip), false);

    // 3. 主镜像返回 HTTP 200 HTML → 自动切换备用源下载、校验、解压至 app-pending
    const html200 = await startMockHttpServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>error</html>'.repeat(500));
    });
    const goodZipSrv = await startMockHttpServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': zipBuf.length });
      res.end(zipBuf);
    });

    // 4. checkForUpdate 解析 appBundle 并在两镜像 appBundle 哈希冲突时拦截
    const setupSha = 'c'.repeat(64);
    const m1 = await startMockHttpServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        version: '0.9.0',
        fileName: 'RiftDraft-Setup-v0.9.0.exe',
        sha256: setupSha,
        appBundle: { fileName: 'RiftDraft-App-v0.9.0.zip', sizeBytes: zipBuf.length, sha256: zipSha, minRuntime: '1' },
      }));
    });
    const m2Conflict = await startMockHttpServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        version: '0.9.0',
        fileName: 'RiftDraft-Setup-v0.9.0.exe',
        sha256: setupSha,
        appBundle: { fileName: 'RiftDraft-App-v0.9.0.zip', sizeBytes: zipBuf.length, sha256: 'd'.repeat(64), minRuntime: '1' },
      }));
    });
    const downSrv = await startMockHttpServer((req, res) => {
      res.writeHead(502);
      res.end();
    });

    try {
      const staged = await downloadAndStageAppBundle({
        installDir,
        tempDir: path.join(tmpDir, 'dl'),
        minBytes: 128,
        updateInfo: {
          latestVersion: '0.9.0',
          appBundle: {
            fileName: 'RiftDraft-App-v0.9.0.zip',
            sha256: zipSha,
            downloadCandidates: [`${html200.baseUrl}/bad.zip`, `${goodZipSrv.baseUrl}/ok.zip`],
          },
        },
      });
      assert.equal(fs.existsSync(path.join(staged.stagedDir, 'server.cjs')), true);
      assert.equal(fs.existsSync(path.join(staged.stagedDir, 'public', 'index.html')), true);

      const ghOk = await checkForUpdate({
        currentVersion: '0.8.4',
        source: 'test/Rift-Draft',
        releaseBaseUrl: m1.baseUrl,
        apiBaseUrl: downSrv.baseUrl,
        mirrors: [],
        timeoutMs: 2000,
      });
      assert.equal(ghOk.ok, true);
      assert.equal(ghOk.appBundle?.sha256, zipSha);
      assert.ok(ghOk.appBundle?.downloadUrl.includes('/releases/download/v0.9.0/RiftDraft-App-v0.9.0.zip'));

      const ghConflict = await checkForUpdate({
        currentVersion: '0.8.4',
        source: 'test/Rift-Draft',
        releaseBaseUrl: downSrv.baseUrl,
        apiBaseUrl: downSrv.baseUrl,
        mirrors: [`http://127.0.0.1:${m1.port}/`, `http://localhost:${m2Conflict.port}/`],
        timeoutMs: 2000,
      });
      assert.equal(ghConflict.ok, false);
    } finally {
      await Promise.all([html200.close(), goodZipSrv.close(), m1.close(), m2Conflict.close(), downSrv.close()]);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('常规榜按整路选取占比筛选后分层，禁选和包含冷门均不改变基础准入', () => {
  const champions = {};
  for (const [key, games, wr] of [['1', 195000, 0.5], ['2', 1500, 0.51], ['3', 1499, 0.6], ['4', 501, 0.62], ['5', 1500, 0.5]]) {
    const full = { 2: [games * wr, games] };
    champions[key] = { key, full, patch: full };
  }
  const recommend = (extra = {}, cnStats = null) => computeRecommendations({
    dataset: { champions }, cnStats, request: { myRole: 2, ...extra },
  }).recommendations;
  const normal = recommend();
  assert.deepEqual(normal.map(c => c.championKey).sort(), ['1', '2', '5']);
  assert.equal(normal[0].tier, 1);
  assert.ok(!recommend({ bans: [1] }).some(c => c.championKey === '3'));
  const expanded = recommend({ includeNiche: true });
  assert.equal(expanded[0].championKey, '1');
  const rare = expanded.find(c => c.championKey === '3');
  assert.equal(rare.niche, true);
  assert.equal(rare.tier, 2);
  assert.ok(rare.draftOnlyWinrate > expanded[0].draftOnlyWinrate);
  assert.ok(recommend({ minLanePickShare: 0.005 }).some(c => c.championKey === '3'));
  assert.ok(!expanded.some(c => c.championKey === '4'));
  const cnStats = { byRole: { 2: { 3: { centeredRating: 0, appearRate: 0.03 } } } };
  assert.ok(recommend({}, cnStats).some(c => c.championKey === '3' && !c.niche));
  cnStats.byRole[2][3].appearRate = 0.006;
  assert.ok(!recommend({}, cnStats).some(c => c.championKey === '3'));
});

test('低登场英雄须有净阵容优势才可竞争 T1，个人加分不能放行', () => {
  const regular = { championKey: '1', lanePickShare: 0.01, draftDeltaRating: 18 };
  const rare = { championKey: '2', lanePickShare: 0.008, draftDeltaRating: 20, rawPersonalRating: 100 };
  function rank(duoRating, matchupRating, meta = 20) {
    return rankCandidatesWithTiers([regular, {
      ...rare, duoRating, matchupRating, draftDeltaRating: meta + duoRating + matchupRating,
    }]).find(c => c.championKey === '2').tier;
  }
  assert.equal(rank(0, 0), 2);
  assert.equal(rank(6, -4), 2);
  assert.equal(rank(0, 3), 1);
  assert.equal(rank(3, 0), 1);
  assert.equal(rank(2, 1), 1);
  assert.equal(rank(3, 0, -5), 2);
  assert.equal(rankCandidatesWithTiers([rare])[0].tier, 2);
});

test('v0.9.0 unified role candidate filter decouples from personal games and tags unknown proficiency', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  // 添加两个应被统一过滤排除的英雄：
  // 1) 901: 该分路仅 150 场且占比 0.4%，即使个人玩了 80 局也不能进入主榜
  // 2) 902: 该分路 1200 场（>=1000），但占五路总场次 200000 的 0.6%（<1%），也应被排除
  thirtyDaysRaw.championData[901] = {
    id: 'OffMeta',
    key: '901',
    name: 'OffMeta',
    i18n: { zh_CN: { name: '冷门跨路' } },
    statsByRole: {
      0: { wins: 90, games: 150, matchup: {}, synergy: {}, damageProfile: { magic: 10, physical: 80, true: 10 } },
      2: { wins: 19000, games: 37350, matchup: {}, synergy: {}, damageProfile: { magic: 90, physical: 5, true: 5 } },
    },
  };
  thirtyDaysRaw.championData[902] = {
    id: 'LowShare',
    key: '902',
    name: 'LowShare',
    i18n: { zh_CN: { name: '低占比' } },
    statsByRole: {
      0: { wins: 650, games: 1200, matchup: {}, synergy: {}, damageProfile: { magic: 10, physical: 80, true: 10 } },
      4: { wins: 99400, games: 198800, matchup: {}, synergy: {}, damageProfile: { magic: 80, physical: 15, true: 5 } },
    },
  };
  const dataset = slimDatasets(currentPatchRaw, thirtyDaysRaw);

  const offStats = getChampionRoleSampleStats(dataset.champions['901'], 0);
  assert.equal(offStats.roleGames, 150);
  assert.ok(Math.abs(offStats.roleShare - 150 / 37500) < 1e-6);
  assert.equal(isEligibleRoleCandidate(dataset.champions['901'], 0).eligible, false);
  assert.equal(isEligibleRoleCandidate(dataset.champions['902'], 0).eligible, false);
  assert.equal(isEligibleRoleCandidate(dataset.champions['122'], 0).eligible, true);
  assert.equal(DEFAULT_CANDIDATE_FILTER.minRoleGames, 1000);
  assert.equal(DEFAULT_CANDIDATE_FILTER.minRoleShare, 0.01);

  const nowMs = Date.now();
  const heavyOffMetaMatches = Array.from({ length: 80 }, (_, i) => ({
    gameId: 9000 + i,
    queueId: 420,
    gameCreation: nowMs - 86400 * 1000,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win: true,
    role: 0,
    championId: 901,
    goldDiffPerMin: 150,
    xpDiffPerMin: 120,
    csDiffPerMin: 2.0,
    dpmDiff: 300,
    teamDamagePct: 0.3,
    killParticipation: 0.6,
    deathsPerMin: 0.1,
    laningAdvFlag: 1,
  }));

  const res = computeRecommendations({
    dataset,
    matches: heavyOffMetaMatches,
    masteryMap: new Map([[901, { championPoints: 500000, championLevel: 20 }]]),
    request: { myRole: 0, myTeam: [], theirTeam: [], bans: [] },
  });

  assert.equal(res.recommendations.some((r) => r.championKey === '901'), false);
  assert.equal(res.recommendations.some((r) => r.championKey === '902'), false);
  const darius = res.recommendations.find((r) => r.championKey === '122');
  assert.ok(darius);
  assert.equal(darius.personal.proficiencyUnknown, true);
  assert.equal(darius.personal.displayTag, '熟练度未知');
});

test('v0.9.0 flex-pick weighted comps preserve fixed roles, match analyzeDraftWeighted, and aggregate reasons', () => {
  const mkRole = (wins, games, matchup = {}, synergy = {}) => ({
    wins,
    games,
    matchup: { 0: {}, 1: {}, 2: {}, 3: {}, 4: {}, ...matchup },
    synergy: { 0: {}, 1: {}, 2: {}, 3: {}, 4: {}, ...synergy },
    damageProfile: { magic: 40, physical: 50, true: 10 },
  });
  const currentPatchRaw = {
    version: '16.24.1',
    date: '2026-12-20T00:00:00.000Z',
    championData: {
      100: { id: 'HeroA', key: '100', name: 'HeroA', i18n: { zh_CN: { name: '英雄甲' } }, statsByRole: { 0: mkRole(500, 1000) } },
      200: { id: 'FlexOne', key: '200', name: 'FlexOne', i18n: { zh_CN: { name: '摇摆一' } }, statsByRole: { 0: mkRole(500, 1000), 2: mkRole(500, 1000) } },
      300: { id: 'FlexTwo', key: '300', name: 'FlexTwo', i18n: { zh_CN: { name: '摇摆二' } }, statsByRole: { 0: mkRole(500, 1000), 2: mkRole(500, 1000) } },
      400: { id: 'FixedSup', key: '400', name: 'FixedSup', i18n: { zh_CN: { name: '固定辅' } }, statsByRole: { 4: mkRole(500, 1000), 0: mkRole(500, 1000) } },
    },
  };
  const thirtyDaysRaw = {
    version: '30',
    date: '2026-12-20T00:00:00.000Z',
    championData: {
      100: {
        id: 'HeroA',
        key: '100',
        name: 'HeroA',
        i18n: { zh_CN: { name: '英雄甲' } },
        statsByRole: {
          0: mkRole(2500, 5000, {
            0: { 200: { wins: 300, games: 1000 } }, // 打上单摇摆一 劣势 (30%)
            2: { 200: { wins: 700, games: 1000 } }, // 打中单摇摆一 优势 (70%)
          }),
        },
      },
      200: {
        id: 'FlexOne',
        key: '200',
        name: 'FlexOne',
        i18n: { zh_CN: { name: '摇摆一' } },
        statsByRole: {
          0: mkRole(2500, 5000, { 0: { 100: { wins: 700, games: 1000 } } }), // 50% 上单
          2: mkRole(2500, 5000, { 0: { 100: { wins: 300, games: 1000 } } }), // 50% 中单
        },
      },
      300: {
        id: 'FlexTwo',
        key: '300',
        name: 'FlexTwo',
        i18n: { zh_CN: { name: '摇摆二' } },
        statsByRole: {
          0: mkRole(3000, 6000), // 60% 上单
          2: mkRole(2000, 4000), // 40% 中单
        },
      },
      400: {
        id: 'FixedSup',
        key: '400',
        name: 'FixedSup',
        i18n: { zh_CN: { name: '固定辅' } },
        statsByRole: {
          4: mkRole(2500, 5000),
          0: mkRole(2500, 5000),
        },
      },
    },
  };
  const dataset = slimDatasets(currentPatchRaw, thirtyDaysRaw);

  // 1) 单摇摆位 50/50 敌方：代数等价性检查
  const predSingle = predictTeamRoles(dataset, [
    { championKey: '200' },
    { championKey: '400', role: 4 },
  ]);
  const wSumSingle = predSingle.weightedComps.reduce((s, c) => s + c.weight, 0);
  assert.ok(Math.abs(wSumSingle - 1) < 1e-9);
  assert.equal(predSingle.weightedComps.length, 2);
  for (const { comp } of predSingle.weightedComps) {
    assert.equal(comp.get(4), '400'); // 已固定位置绝不移动
  }

  const baseW = analyzeDraftWeighted(dataset, new Map(), predSingle.weightedComps, { riskLevel: 'medium' });
  const evalW = evaluateCandidateForRole(dataset, {
    myRole: 0,
    allyMapWithoutSelf: new Map(),
    enemyMap: predSingle.bestComp,
    enemyWeightedComps: predSingle.weightedComps,
    candidateKey: '100',
    config: { riskLevel: 'medium' },
    baseDraftRating: baseW.totalRating,
  });
  const directW = analyzeDraftWeighted(dataset, new Map([[0, '100']]), predSingle.weightedComps, { riskLevel: 'medium' });
  assert.ok(Math.abs(evalW.fullDraftResult.totalRating - directW.totalRating) < 1e-6);

  // 与仅用 bestComp (上单摇摆一，大劣) 相比，50/50 加权后明显更高（接近 0）
  const evalBestOnly = evaluateCandidateForRole(dataset, {
    myRole: 0,
    allyMapWithoutSelf: new Map(),
    enemyMap: predSingle.bestComp,
    candidateKey: '100',
    config: { riskLevel: 'medium' },
  });
  assert.ok(evalW.matchupRating > evalBestOnly.matchupRating + 20);
  assert.ok(Math.abs(evalW.matchupRating) < 1e-6);

  // 2) 双摇摆位竞争同一分路：无角色冲突、权重归一、reasons 按英雄仅出现一次且含 roleProb
  const predDual = predictTeamRoles(dataset, [
    { championKey: '200' },
    { championKey: '300' },
    { championKey: '400', role: 4 },
  ]);
  const wSumDual = predDual.weightedComps.reduce((s, c) => s + c.weight, 0);
  assert.ok(Math.abs(wSumDual - 1) < 1e-9);
  for (const { comp } of predDual.weightedComps) {
    assert.equal(comp.get(4), '400');
    assert.equal(new Set(comp.values()).size, comp.size);
  }
  const evalDual = evaluateCandidateForRole(dataset, {
    myRole: 0,
    allyMapWithoutSelf: new Map(),
    enemyMap: predDual.bestComp,
    enemyWeightedComps: predDual.weightedComps,
    candidateKey: '100',
    config: { riskLevel: 'medium' },
  });
  const hero200Reasons = evalDual.reasons.filter((r) => r.type === 'matchup' && r.championKey === '200');
  assert.ok(hero200Reasons.length <= 1);
  if (hero200Reasons.length === 1) {
    assert.equal(typeof hero200Reasons[0].roleProb, 'number');
  }
});

test('v0.9.0 draft tiering prevents cross-tier overrides, clamps aux scores, and preserves tiers under onlyMyPool', () => {
  // 1) 边界：分差恰好 10.0 Elo 时不误拆层
  const boundary = assignDraftTiers(
    [
      { championKey: '1', draftDeltaRating: 20.0, fullGames30d: 5000 },
      { championKey: '2', draftDeltaRating: 10.0, fullGames30d: 5000 },
      { championKey: '3', draftDeltaRating: 9.99, fullGames30d: 5000 },
    ],
    { tierGapElo: 10 },
  );
  assert.equal(boundary[0].tier, 1);
  assert.equal(boundary[1].tier, 1);
  assert.equal(boundary[2].tier, 2);

  // 2) computeIntraTierAuxScore 总上限与分项求和精确相等
  const capped = computeIntraTierAuxScore({
    personalRating: 30,
    damageBalanceRating: 15,
    partyRating: 15,
    config: { auxCapElo: 12 },
  });
  assert.equal(capped.auxiliaryRating, 12);
  const sum = capped.breakdown.personal + capped.breakdown.damageBalance + capped.breakdown.party;
  assert.ok(Math.abs(sum - capped.auxiliaryRating) < 1e-9);

  // 3) 跨层不可逆转 + 同层允许重排
  const ranked = rankCandidatesWithTiers(
    [
      { championKey: 'A', draftDeltaRating: 30, rawPersonalRating: -18, rawDamageBalanceRating: -7, rawPartyRating: -6, fullGames30d: 5000 },
      { championKey: 'B', draftDeltaRating: 27, rawPersonalRating: 18, rawDamageBalanceRating: 10, rawPartyRating: 10, fullGames30d: 5000 },
      { championKey: 'C', draftDeltaRating: 15, rawPersonalRating: 18, rawDamageBalanceRating: 10, rawPartyRating: 10, fullGames30d: 5000 },
    ],
    { tierGapElo: DEFAULT_TIER_CONFIG.tierGapElo, auxCapElo: DEFAULT_TIER_CONFIG.auxCapElo },
  );
  assert.deepEqual(ranked.map((r) => r.championKey), ['B', 'A', 'C']);
  assert.deepEqual(ranked.map((r) => r.tier), [1, 1, 2]);

  // 4) onlyMyPool 在分层之后过滤，保留真实全服 tier
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  // 给 266 大幅弱势，使其必然落入较低 tier；玩家仅玩过 266
  thirtyDaysRaw.championData[266].statsByRole[0].wins = 1800; // 36% 胜率
  currentPatchRaw.championData[266].statsByRole[0].wins = 360;
  const dataset = slimDatasets(currentPatchRaw, thirtyDaysRaw);
  const nowMs = Date.now();
  const poolMatches = Array.from({ length: 5 }, (_, i) => ({
    gameId: 8000 + i,
    queueId: 420,
    gameCreation: nowMs - 86400 * 1000,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win: true,
    role: 0,
    championId: 266,
  }));

  const fullRes = computeRecommendations({
    dataset,
    matches: poolMatches,
    request: { myRole: 0, onlyMyPool: false, tierGapElo: 10 },
  });
  const poolRes = computeRecommendations({
    dataset,
    matches: poolMatches,
    request: { myRole: 0, onlyMyPool: true, minPoolGames: 3, tierGapElo: 10 },
  });
  const aatroxFull = fullRes.recommendations.find((r) => r.championKey === '266');
  const aatroxPool = poolRes.recommendations.find((r) => r.championKey === '266');
  assert.ok(aatroxFull && aatroxPool);
  assert.ok(aatroxFull.tier >= 2, `expected aatrox tier >= 2, got ${aatroxFull.tier}`);
  assert.equal(aatroxPool.tier, aatroxFull.tier);
  assert.equal(poolRes.totalEligibleCandidates, fullRes.totalEligibleCandidates);
});

test('v0.9.0 draft replay benchmark reports zero cross-tier violations and strips PII from history scenarios', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const dataset = slimDatasets(currentPatchRaw, thirtyDaysRaw);

  const mockMatches = [
    {
      gameId: 777777,
      queueId: 420,
      remake: false,
      role: 0,
      opponentChampionId: 112,
      allies: [{ h: 'secret-hash-1', c: 120, r: 1 }],
    },
  ];
  const scenarios = buildReplayScenariosFromMatches(mockMatches, dataset);
  assert.equal(scenarios.length, 1);
  assert.equal(JSON.stringify(scenarios).includes('777777'), false);
  assert.equal(JSON.stringify(scenarios).includes('secret-hash-1'), false);

  const report = runDraftReplayBenchmark({
    dataset,
    scenarios: [...scenarios, { name: 'mock-flex', myRole: 0, myTeam: [{ role: 1, championId: 120, locked: true }], theirTeam: [{ role: null, championId: 112, locked: true }], bans: [] }],
    matches: mockMatches,
    tierGapElo: 10,
  });
  assert.equal(report.tieredVsPure.crossTierViolations, 0);
  assert.ok(report.tieredVsPure.maxTop1DraftLossElo <= 10 + 1e-6);

  const sweep = sweepTierThresholds({
    dataset,
    scenarios: buildDefaultReplayScenarios().slice(0, 3),
    tierGaps: [6, 10, 15],
  });
  assert.equal(sweep.length, 3);
  assert.ok(sweep.every((row) => row.crossTierViolations === 0));
});

test('v0.9.0 audit fixes: 120-comp flex fallback, unbounded replay vs HTTP cap, exact base wr loss, and no future leakage', async () => {
  // 1) P1 #2: 5 名无统计数据英雄应保留全部 120 种合法组合，各位置概率均约为 0.2；显式高 minCompWeight 也不得塌缩为 1 种
  const emptyDs = { champions: {} };
  const unknownPicks = ['901', '902', '903', '904', '905'].map((k) => ({ championKey: k }));
  const predDefault = predictTeamRoles(emptyDs, unknownPicks);
  assert.equal(predDefault.weightedComps.length, 120);
  for (const r of [0, 1, 2, 3, 4]) {
    assert.ok(Math.abs(predDefault.weightedRoleProbabilities['901'][r] - 0.2) < 1e-6);
  }
  const predHighThresh = predictTeamRoles(emptyDs, unknownPicks, { minCompWeight: 0.5 });
  assert.equal(predHighThresh.weightedComps.length, 120);
  assert.ok(Math.abs(predHighThresh.weightedRoleProbabilities['901'][0] - 0.2) < 1e-6);

  // 2) P1 #1: 超过 100 个合格候选时，unbounded: true 返回完整数量；HTTP /api/recommend 仍严格截断 <= 100
  const mkLargeRole = (wins, games) => ({
    wins,
    games,
    matchup: { 0: {}, 1: {}, 2: {}, 3: {}, 4: {} },
    synergy: { 0: {}, 1: {}, 2: {}, 3: {}, 4: {} },
    damageProfile: { magic: 20, physical: 75, true: 5 },
  });
  const largePatch = { version: '16.24.1', date: '2026-12-20T00:00:00.000Z', championData: {} };
  const largeFull = { version: '30', date: '2026-12-20T00:00:00.000Z', championData: {} };
  for (let i = 1; i <= 115; i += 1) {
    const k = String(i);
    const w = 2400 + (i % 17) * 15;
    largePatch.championData[k] = {
      id: `Champ${i}`,
      key: k,
      name: `Champ${i}`,
      i18n: { zh_CN: { name: `英雄${i}` } },
      statsByRole: { 0: mkLargeRole(Math.round(w / 5), 1000) },
    };
    largeFull.championData[k] = {
      id: `Champ${i}`,
      key: k,
      name: `Champ${i}`,
      i18n: { zh_CN: { name: `英雄${i}` } },
      statsByRole: { 0: mkLargeRole(w, 5000) },
    };
  }
  const largeDs = slimDatasets(largePatch, largeFull);
  const unboundedRes = computeRecommendations({
    dataset: largeDs,
    request: { myRole: 0, myTeam: [], theirTeam: [], bans: [], unbounded: true },
  });
  assert.equal(unboundedRes.recommendations.length, 115);

  const replayLarge = runDraftReplayBenchmark({
    dataset: largeDs,
    scenarios: [{ name: 'large-115', myRole: 0, myTeam: [], theirTeam: [], bans: [] }],
  });
  assert.equal(replayLarge.perScenario[0].eligibleCount, 115);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v090-cap-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'draftgap-v5-slim.json'), JSON.stringify(largeDs), 'utf8');
    const app = createServer({ port: 0, cacheDir: tmpDir, seedDir: tmpDir, autoConnect: false });
    const { url } = await app.start();
    try {
      const httpRes = await fetch(`${url}/api/recommend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ myRole: 0, myTeam: [], theirTeam: [], bans: [], unbounded: true, limit: 250 }),
      });
      assert.equal(httpRes.status, 200);
      const httpData = await httpRes.json();
      assert.equal(httpData.totalEligibleCandidates, 115);
      assert.equal(httpData.recommendations.length, 100);
      assert.equal(typeof httpData.recommendations[0].fullDraftRating, 'number');
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3) P2 #3: 基础盘面明显偏离 0（高胜率优势局）时，回放胜率损失使用 fullDraftRating 精确计算
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  // 添加一位高胜率队友（80% 胜率）拉高 currentDraftRating，使 ratingToWinrate 在非线性区计算
  const addStrongAlly = (raw, w, g) => {
    raw.championData[555] = {
      id: 'StrongAlly',
      key: '555',
      name: 'StrongAlly',
      i18n: { zh_CN: { name: '强队友' } },
      statsByRole: { 4: { wins: w, games: g, matchup: {}, synergy: {}, damageProfile: { magic: 60, physical: 30, true: 10 } } },
    };
  };
  addStrongAlly(currentPatchRaw, 800, 1000);
  addStrongAlly(thirtyDaysRaw, 4000, 5000);
  const skewDs = slimDatasets(currentPatchRaw, thirtyDaysRaw);
  const nowMs = Date.UTC(2026, 11, 20);
  // 给弱一点但同层的剑魔(266)注入个人绝活战绩，使其在 T1 内反超诺手(122)
  const skewMatches = Array.from({ length: 12 }, (_, i) => ({
    gameId: 5000 + i,
    queueId: 420,
    gameCreation: nowMs - (i + 1) * 86400 * 1000,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win: true,
    role: 0,
    championId: 266,
    goldDiffPerMin: 180,
    xpDiffPerMin: 150,
    csDiffPerMin: 2.0,
    dpmDiff: 350,
    teamDamagePct: 0.32,
    killParticipation: 0.6,
    deathsPerMin: 0.1,
    laningAdvFlag: 1,
  }));
  const skewSc = [{ name: 'skew-base', myRole: 0, myTeam: [{ role: 4, championId: 555, locked: true }], theirTeam: [], bans: ['82'] }];
  const skewRec = computeRecommendations({
    dataset: skewDs,
    matches: skewMatches,
    nowMs,
    request: { ...skewSc[0], unbounded: true, tierGapElo: 20 },
  });
  const pureSortedSkew = [...skewRec.recommendations].sort((a, b) => b.draftDeltaRating - a.draftDeltaRating);
  const expectedWrLoss = Math.max(
    0,
    (ratingToWinrate(pureSortedSkew[0].fullDraftRating) - ratingToWinrate(skewRec.recommendations[0].fullDraftRating)) * 100,
  );
  const deltaOnlyWrLoss = Math.max(
    0,
    (ratingToWinrate(pureSortedSkew[0].draftDeltaRating) - ratingToWinrate(skewRec.recommendations[0].draftDeltaRating)) * 100,
  );
  const skewReport = runDraftReplayBenchmark({
    dataset: skewDs,
    scenarios: skewSc,
    matches: skewMatches,
    tierGapElo: 20,
  });
  assert.ok(Math.abs(skewRec.currentDraftRating) > 100);
  assert.ok(Math.abs(skewReport.tieredVsPure.maxTop1DraftLossWrPct - expectedWrLoss) < 0.02);
  if (expectedWrLoss > 0) {
    assert.ok(Math.abs(expectedWrLoss - deltaOnlyWrLoss) > 0.2, `expected distinct full vs delta wr loss: ${expectedWrLoss} vs ${deltaOnlyWrLoss}`);
  }

  // 4) P2 #4: 历史回放严格按 asOfMs (< gameCreation) 截断，排除本局和未来极端战绩
  const pastMatch = {
    gameId: 100,
    queueId: 420,
    gameCreation: nowMs - 10 * 86400 * 1000,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win: true,
    role: 0,
    championId: 122,
    opponentChampionId: 112,
    allies: [{ h: 'h-past', c: 120, r: 1 }],
  };
  const replayTarget = {
    gameId: 200,
    queueId: 420,
    gameCreation: nowMs - 5 * 86400 * 1000,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win: true,
    role: 0,
    championId: 266,
    opponentChampionId: 112,
    allies: [{ h: 'h-cur', c: 120, r: 1 }],
  };
  const futureSpam = Array.from({ length: 20 }, (_, i) => ({
    gameId: 300 + i,
    queueId: 420,
    gameCreation: nowMs - 86400 * 1000,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win: true,
    role: 0,
    championId: 266,
    opponentChampionId: 112,
    goldDiffPerMin: 200,
    xpDiffPerMin: 200,
    csDiffPerMin: 2.5,
    dpmDiff: 400,
    teamDamagePct: 0.35,
    killParticipation: 0.65,
    deathsPerMin: 0.08,
    laningAdvFlag: 1,
  }));
  const histSc = buildReplayScenariosFromMatches([replayTarget], skewDs, { maxScenarios: 1 });
  assert.equal(histSc[0].asOfMs, replayTarget.gameCreation);
  const cleanReport = runDraftReplayBenchmark({
    dataset: skewDs,
    scenarios: histSc,
    matches: [pastMatch],
  });
  const withFutureReport = runDraftReplayBenchmark({
    dataset: skewDs,
    scenarios: histSc,
    matches: [pastMatch, replayTarget, ...futureSpam],
  });
  assert.equal(withFutureReport.perScenario[0].priorMatchCount, 1);
  assert.deepEqual(withFutureReport.perScenario, cleanReport.perScenario);
  assert.deepEqual(withFutureReport.tieredVsPure, cleanReport.tieredVsPure);
});

test('cn-stats parses QQ101 rows/positions, centers rank bias, and saves atomic cache', () => {
  const rawRows = '1_122_T1_TOP_52.00_10.00_8.00_6,84,62_1_0_0#2_266_T1_TOP_51.00_10.00_5.00_19,74,85_0_0_0#bad_row';
  const parsed = parseCnRankRows(rawRows, 0);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].championKey, '122');
  assert.equal(parsed[0].tierTag, 'T1');
  assert.equal(parsed[0].winRate, 0.52);
  assert.equal(parsed[0].appearRate, 0.1);
  assert.equal(parsed[0].banRate, 0.08);

  const posJs = 'var CHAMPION_POSITION={"status":"0","list":{"112":{"mid":"1062","bottom":"185","top":"146"}}};';
  const posMap = parseGuidesPositionJs(posJs);
  assert.deepEqual(posMap['112'], { 2: 1062, 3: 185, 0: 146 });

  const stats = buildCnTierStats({
    tier: '26',
    patchVersion: '16.24',
    statDate: '20261219',
    rowsByRole: { 0: parsed },
    positionWeights: posMap,
  });
  assert.equal(stats.schemaVersion, CN_STATS_SCHEMA_VERSION);
  assert.equal(isCnStatsFresh(stats), true);
  // 两名英雄登场率相同（10%），加权 centeredRating 之和必须严格接近 0（消除段位正偏移）
  const cSum = stats.byRole[0]['122'].centeredRating + stats.byRole[0]['266'].centeredRating;
  assert.ok(Math.abs(cSum) < 0.05, `expected centered sum ~0, got ${cSum}`);
  assert.ok(stats.byRole[0]['122'].centeredRating > 0);
  assert.ok(stats.byRole[0]['266'].centeredRating < 0);

  assert.deepEqual(normalizeDataSourceConfig({ mode: 'global', cnTier: '88' }), {
    mode: 'global',
    cnTier: '88',
    cnTierLabel: '峡谷之巅',
    cnTierShortLabel: '峡谷之巅',
  });
  assert.equal(normalizeDataSourceConfig({ mode: 'invalid', cnTier: '999' }).mode, 'hybrid');
  assert.equal(normalizeDataSourceConfig({ mode: 'invalid', cnTier: '999' }).cnTier, '26');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-cn-cache-'));
  try {
    saveCnTierStatsCache(tmpDir, stats);
    const loaded = loadCnTierStatsCache(tmpDir, '26');
    assert.ok(loaded);
    assert.equal(loaded.patchVersion, '16.24');
    assert.equal(loaded.byRole[0]['122'].rank, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('hybrid CN mode preserves DraftGap anti-symmetry, overrides flex weights, and allows CN-listed eligibility', () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  // 添加冷门跨路英雄 112 下路（全球 0 场，但国服翡翠+上榜 -> hybrid 放行，global 排除）
  const dataset = slimDatasets(currentPatchRaw, thirtyDaysRaw);
  const cnStats = buildCnTierStats({
    tier: '26',
    patchVersion: '16.24',
    statDate: '20261219',
    rowsByRole: {
      0: [
        { championKey: '122', role: 0, rank: 1, tierTag: 'T1', winRate: 0.48, appearRate: 0.12, banRate: 0.1 },
        { championKey: '266', role: 0, rank: 2, tierTag: 'T1', winRate: 0.54, appearRate: 0.12, banRate: 0.15 },
      ],
      2: [{ championKey: '112', role: 2, rank: 3, tierTag: 'T2', winRate: 0.505, appearRate: 0.08, banRate: 0.02 }],
      3: [{ championKey: '112', role: 3, rank: 1, tierTag: 'T1', winRate: 0.54, appearRate: 0.12, banRate: 0.04 }],
    },
  });

  // 1) 反对称性：analyzeDraft(A,B) + analyzeDraft(B,A) === 0
  const teamA = new Map([[0, '122'], [1, '120']]);
  const teamB = new Map([[0, '266']]);
  const ab = analyzeDraft(dataset, teamA, teamB, { riskLevel: 'medium', cnStats });
  const ba = analyzeDraft(dataset, teamB, teamA, { riskLevel: 'medium', cnStats });
  assert.ok(Math.abs(ab.totalRating + ba.totalRating) < 1e-6);

  // 2) 国服摇摆位概率覆盖：维克托 112 在外服偏中路，在 mock 国服数据中下路(12%) > 中路(8%)
  const predGlobal = predictTeamRoles(dataset, [{ championKey: '112' }]);
  const predHybrid = predictTeamRoles(dataset, [{ championKey: '112' }], { cnStats });
  assert.equal(predGlobal.bestComp.get(2), '112');
  assert.equal(predHybrid.bestComp.get(3), '112');

  // 3) 国服上榜英雄放行（global 不合格，hybrid 合格），未上榜冷门英雄仍平滑回退 draftgap
  assert.equal(isEligibleRoleCandidate(dataset.champions['112'], 3).eligible, false);
  assert.equal(isEligibleRoleCandidate(dataset.champions['112'], 3, { cnStats }).eligible, true);
  assert.equal(isEligibleRoleCandidate(dataset.champions['112'], 3, { cnStats }).cnListed, true);

  // 4) 推荐排序响应国服胜率校准（266 54% > 122 48%）且冷门 82 平滑回退 draftgap
  const resGlobal = computeRecommendations({
    dataset,
    request: { myRole: 0, myTeam: [], theirTeam: [], bans: [], dataSource: 'global' },
  });
  const resHybrid = computeRecommendations({
    dataset,
    cnStats,
    request: { myRole: 0, myTeam: [], theirTeam: [], bans: [], dataSource: 'hybrid' },
  });
  assert.equal(resGlobal.dataSourceUsed.mode, 'global');
  assert.equal(resHybrid.dataSourceUsed.mode, 'hybrid');
  const dG = resGlobal.recommendations.find((r) => r.championKey === '122');
  const aG = resGlobal.recommendations.find((r) => r.championKey === '266');
  const dH = resHybrid.recommendations.find((r) => r.championKey === '122');
  const aH = resHybrid.recommendations.find((r) => r.championKey === '266');
  const mH = resHybrid.recommendations.find((r) => r.championKey === '82');
  assert.ok(dG.metaRating > aG.metaRating);
  assert.ok(aH.metaRating > dH.metaRating);
  assert.equal(aH.metaSource, 'cn_hybrid');
  assert.equal(mH.metaSource, 'draftgap');
});

test('server data-source endpoints switch hybrid/global, forward itier, and fall back cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-ds-srv-'));
  try {
    const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
    const slim = slimDatasets(currentPatchRaw, thirtyDaysRaw);
    fs.writeFileSync(path.join(tmpDir, 'draftgap-v5-slim.json'), JSON.stringify(slim), 'utf8');

    const fetchedTiers = [];
    const buildCalls = [];
    let shouldFail = false;

    const app = createServer({
      port: 0,
      cacheDir: tmpDir,
      seedDir: tmpDir,
      autoConnect: false,
      cnStatsFetcher: async ({ tier }) => {
        fetchedTiers.push(tier);
        if (shouldFail) return { ok: false, error: 'mock 101 offline' };
        return {
          ok: true,
          stats: buildCnTierStats({
            tier,
            patchVersion: '16.24',
            statDate: '20261219',
            rowsByRole: {
              0: [{ championKey: '266', role: 0, rank: 1, tierTag: 'T1', winRate: 0.55, appearRate: 0.1, banRate: 0.1 }],
            },
          }),
        };
      },
      buildFetcher: async (cid, role, source, oppId, itier) => {
        buildCalls.push({ cid, role, source, oppId, itier });
        return {
          ok: true,
          source: 'qq101',
          sourceLabel: '腾讯 101 国服',
          build: { runes: [], boots: [], starterItems: [], coreItems: [], lastItems: [], summonerSpells: [], skillMastery: [] },
        };
      },
    });
    const { url } = await app.start();
    try {
      // Origin 拦截
      const blocked = await fetch(`${url}/api/settings/data-source`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ mode: 'global' }),
      });
      assert.equal(blocked.status, 403);

      // 切换到峡谷之巅 (88)
      const sw = await (
        await fetch(`${url}/api/settings/data-source`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'hybrid', cnTier: '88' }),
        })
      ).json();
      assert.equal(sw.ok, true);
      assert.equal(sw.dataSource.mode, 'hybrid');
      assert.equal(sw.dataSource.cnTier, '88');
      assert.equal(sw.dataSource.cnStats.ready, true);
      assert.deepEqual(fetchedTiers, ['88']);

      // /api/recommend 与 /api/match-build 正确使用 88 口径
      const rec = await (
        await fetch(`${url}/api/recommend`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ myRole: 0, myTeam: [], theirTeam: [], bans: [] }),
        })
      ).json();
      assert.equal(rec.dataSourceUsed.mode, 'hybrid');
      assert.equal(rec.dataSourceUsed.cnTier, '88');

      await fetch(`${url}/api/match-build`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ championId: 266, role: 0, source: 'qq101', enemyPicks: [] }),
      });
      assert.equal(buildCalls[0].itier, '88');

      // 切换到一个拉取失败的段位 (28)，应优雅回退 DraftGap 并在状态中保留错误
      shouldFail = true;
      const fb = await (
        await fetch(`${url}/api/settings/data-source`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'hybrid', cnTier: '28' }),
        })
      ).json();
      assert.equal(fb.ok, true);
      assert.equal(fb.dataSource.cnStats.ready, false);
      assert.ok(fb.dataSource.cnStats.lastError.includes('mock 101 offline'));
      const recFb = await (
        await fetch(`${url}/api/recommend`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ myRole: 0, myTeam: [], theirTeam: [], bans: [] }),
        })
      ).json();
      assert.equal(recFb.dataSourceUsed.mode, 'global');
      assert.equal(recFb.dataSourceUsed.fallbackToGlobal, true);
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('qq101 getBuild forwards itier and falls back to 255 when high tier returns empty build', async () => {
  const httpsMod = (await import('node:https')).default;
  const { EventEmitter } = await import('node:events');
  const { createQq101BuildService } = await import('../src/lib/qq101.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-qq-itier-'));
  const origRequest = httpsMod.request;
  const seenUrls = [];

  // 预写入新鲜的 gtimg 目录缓存，避免触发静态目录网络请求
  fs.writeFileSync(
    path.join(tmpDir, 'gtimg-meta-zh.json'),
    JSON.stringify({ savedAt: new Date().toISOString(), items: { 1055: { name: '多兰之刃', icon: '' } }, perks: {}, spells: {} }),
    'utf8',
  );

  httpsMod.request = (opts, cb) => {
    const req = new EventEmitter();
    req.destroy = (err) => req.emit('error', err || new Error('destroyed'));
    req.end = () => {
      const fullPath = String(opts.path || '');
      seenUrls.push(fullPath);
      const res = new EventEmitter();
      res.statusCode = 200;
      let bodyObj;
      if (fullPath.includes('versionlist')) {
        bodyObj = { code: 0, data: [{ name: '16.24' }] };
      } else if (fullPath.includes('itier=88')) {
        // 峡谷之巅返回空出装，触发回退 255
        bodyObj = { code: 0, data: { result: JSON.stringify({}) } };
      } else if (fullPath.includes('lol_101strategy_build')) {
        bodyObj = {
          code: 0,
          data: { result: JSON.stringify({ starting_details: '1055_1_60.0_52.0' }) },
        };
      } else {
        bodyObj = { code: 0, data: { result: JSON.stringify({}) } };
      }
      process.nextTick(() => {
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify(bodyObj)));
        res.emit('end');
      });
    };
    return req;
  };

  try {
    const svc = createQq101BuildService({ cacheDir: tmpDir });
    const res = await svc.getBuild(122, 0, '16.24.1', { itier: '88' });
    assert.equal(res.ok, true);
    assert.equal(res.itier, '255');
    assert.equal(res.itierFallback, true);
    assert.ok(seenUrls.some((u) => u.includes('itier=88')));
    assert.ok(seenUrls.some((u) => u.includes('itier=255')));
  } finally {
    httpsMod.request = origRequest;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('predictTeamRoles merges CN leaderboard, positionWeights, and DraftGap per-lane with cutoff cap', () => {
  const dataset = {
    champions: {
      // Ahri (dominant Mid)
      '103': {
        key: '103',
        zhName: '阿狸',
        full: { 0: [50, 100], 1: [5, 10], 2: [5000, 10000], 3: [50, 100], 4: [50, 100] },
      },
      // Ryze (only Mid on CN leaderboard, Top+Mid in positionWeights, all 5 in DraftGap)
      '13': {
        key: '13',
        zhName: '瑞兹',
        full: { 0: [1100, 2273], 1: [9, 18], 2: [3700, 7566], 3: [60, 121], 4: [11, 22] },
      },
      // Galio-like champ with two missing lanes in positionWeights (Top=213, Sup=92) where Mid=940 is on leaderboard
      '3': {
        key: '3',
        zhName: '加里奥',
        full: { 0: [300, 614], 1: [9, 18], 2: [3600, 7197], 3: [15, 29], 4: [1070, 2142] },
      },
      // Sentinel for lane cutoff check: Top=0.0052, JG=0.0051, Mid=0.0052, Bot=0.0050, Sup=0.0051
      '999': {
        key: '999',
        zhName: '测试哨兵',
        full: { 0: [50, 100], 1: [50, 100], 2: [50, 100], 3: [50, 100], 4: [50, 100] },
      },
    },
  };

  const cnStats = buildCnTierStats({
    tier: '26',
    patchVersion: '16.24',
    rowsByRole: {
      0: [{ championKey: '999', role: 0, rank: 50, tierTag: 'T3', winRate: 0.5, appearRate: 0.0052, banRate: 0.01 }],
      1: [{ championKey: '999', role: 1, rank: 49, tierTag: 'T3', winRate: 0.5, appearRate: 0.0051, banRate: 0.01 }],
      2: [
        { championKey: '103', role: 2, rank: 1, tierTag: 'T1', winRate: 0.51, appearRate: 0.09, banRate: 0.05 },
        { championKey: '13', role: 2, rank: 20, tierTag: 'T2', winRate: 0.49, appearRate: 0.0118, banRate: 0.01 },
        { championKey: '3', role: 2, rank: 2, tierTag: 'T1', winRate: 0.52, appearRate: 0.0814, banRate: 0.03 },
      ],
      3: [{ championKey: '999', role: 3, rank: 28, tierTag: 'T3', winRate: 0.5, appearRate: 0.005, banRate: 0.01 }],
      4: [{ championKey: '3', role: 4, rank: 30, tierTag: 'T2', winRate: 0.5, appearRate: 0.006, banRate: 0.01 }],
    },
    positionWeights: {
      '13': { 0: 72, 2: 166 },
      '3': { 0: 213, 2: 940, 4: 92 },
    },
  });

  // Ryze + Ahri fixed Mid must place Ryze Top > 90% (not 25% uniform)
  const predRyzeFixed = predictTeamRoles(dataset, [{ championKey: '103', role: 2 }, { championKey: '13' }], { cnStats });
  assert.ok(
    (predRyzeFixed.roleProbabilities['13']?.[0] || 0) > 0.9,
    `Expected Ryze Top > 90% when Ahri fixed Mid, got ${predRyzeFixed.roleProbabilities['13']?.[0]}`,
  );
  assert.ok((predRyzeFixed.roleProbabilities['13']?.[1] || 0) < 0.02);

  // Ryze + Ahri unfixed must still strongly favor Ryze Top (> 80%)
  const predRyze = predictTeamRoles(dataset, [{ championKey: '103' }, { championKey: '13' }], { cnStats });
  assert.ok(
    (predRyze.roleProbabilities['13']?.[0] || 0) > 0.8,
    `Expected Ryze Top > 80% when Ahri unfixed, got ${predRyze.roleProbabilities['13']?.[0]}`,
  );
  assert.ok((predRyze.roleProbabilities['13']?.[1] || 0) < 0.02);

  // Galio: Mid > Sup (on-leaderboard 0.006) > Top (missing from Top leaderboard, capped < 0.0052)
  const predGalio = predictTeamRoles(dataset, [{ championKey: '3' }], { cnStats });
  const gp = predGalio.roleProbabilities['3'];
  assert.ok(gp[2] > gp[4], `Expected Galio Mid (${gp[2]}) > Sup (${gp[4]})`);
  assert.ok(gp[4] > gp[0], `Expected Galio Sup (${gp[4]}) > Top (${gp[0]}) due to lane cutoff cap`);
  assert.ok(gp[0] > 0.03, `Expected Galio Top (${gp[0]}) to retain meaningful weight`);

  // Missing/failed lane (byRole[0] empty) must NOT apply cutoff cap
  const cnNoTop = buildCnTierStats({
    tier: '26',
    patchVersion: '16.24',
    rowsByRole: {
      0: [],
      1: [{ championKey: '999', role: 1, rank: 1, tierTag: 'T3', winRate: 0.5, appearRate: 0.0051, banRate: 0.01 }],
      2: [{ championKey: '13', role: 2, rank: 1, tierTag: 'T2', winRate: 0.49, appearRate: 0.0118, banRate: 0.01 }],
      3: [{ championKey: '999', role: 3, rank: 1, tierTag: 'T3', winRate: 0.5, appearRate: 0.005, banRate: 0.01 }],
      4: [{ championKey: '999', role: 4, rank: 1, tierTag: 'T3', winRate: 0.5, appearRate: 0.0051, banRate: 0.01 }],
    },
    positionWeights: {
      '13': { 0: 72, 2: 166 },
    },
  });
  const predNoTop = predictTeamRoles(dataset, [{ championKey: '13' }], { cnStats: cnNoTop });
  // Uncapped Top/Mid ratio follows 72/166 (~0.30 Top vs ~0.70 Mid)
  assert.ok(predNoTop.roleProbabilities['13'][0] > 0.28);
});

test('fetchCnTierStats retries failed lanes once, carries over prevStats, and enforces 10-min partial TTL', async () => {
  const mkLaneResp = (roleIdx, champId = 100 + roleIdx, wr = 51.0, ap = 3.0) => ({
    ok: true,
    text: JSON.stringify({
      code: 0,
      data: {
        result: JSON.stringify({
          dtstatdate: '20261220',
          datadetails: `1_${champId}_T1_LANE_${wr}_${ap}_1.0_1,2,3_1_0_0`,
        }),
      },
    }),
  });

  // Case 1: Lane 2 fails once and succeeds on retry -> 5/5 fresh, isPartial=false
  const attempts1 = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 };
  const resRetryOk = await fetchCnTierStats({
    tier: '26',
    fallbackPatch: '16.24',
    retryDelayMs: 0,
    laneFetcher: async ({ roleIdx }) => {
      attempts1[roleIdx] += 1;
      if (roleIdx === 2 && attempts1[roleIdx] === 1) {
        return { ok: false, text: '', error: 'timeout' };
      }
      return mkLaneResp(roleIdx);
    },
    posFetcher: async () => ({ ok: true, text: 'var CHAMPION_POSITION={"status":"0","list":{"100":{"top":"100"}}}' }),
  });
  assert.equal(resRetryOk.ok, true);
  assert.equal(resRetryOk.stats.validLaneCount, 5);
  assert.equal(resRetryOk.stats.freshLaneCount, 5);
  assert.equal(resRetryOk.stats.isPartial, false);
  assert.equal(attempts1[2], 2);
  assert.equal(attempts1[0], 1);

  // Case 2: Lanes 0 & 4 fail both attempts with prevStats -> carried over, isPartial=true, 10-min TTL
  const prevStats = resRetryOk.stats;
  const resCarry = await fetchCnTierStats({
    tier: '26',
    fallbackPatch: '16.24',
    retryDelayMs: 0,
    prevStats,
    laneFetcher: async ({ roleIdx }) => {
      if (roleIdx === 0 || roleIdx === 4) return { ok: false, text: '', error: '502' };
      return mkLaneResp(roleIdx);
    },
    posFetcher: async () => ({ ok: false, text: '', error: '502' }),
  });
  assert.equal(resCarry.ok, true);
  assert.equal(resCarry.stats.validLaneCount, 5);
  assert.equal(resCarry.stats.freshLaneCount, 3);
  assert.deepEqual(resCarry.stats.carriedOverLanes, [0, 4]);
  assert.equal(resCarry.stats.isPartial, true);
  assert.ok(resCarry.stats.positionWeights['100'], 'positionWeights should be carried over when posFetcher fails');

  const baseNow = Date.parse(resCarry.stats.savedAt);
  assert.equal(isCnStatsFresh(resCarry.stats, undefined, baseNow + 5 * 60 * 1000), true);
  assert.equal(isCnStatsFresh(resCarry.stats, undefined, baseNow + 15 * 60 * 1000), false);
  assert.equal(CN_STATS_PARTIAL_TTL_MS, 10 * 60 * 1000);

  // Case 3: Without prevStats, 1 lane permanently fails -> 4/5 valid, missingLanes=[3], isPartial=true
  const resMissing = await fetchCnTierStats({
    tier: '26',
    fallbackPatch: '16.24',
    retryDelayMs: 0,
    laneFetcher: async ({ roleIdx }) => (roleIdx === 3 ? { ok: false, text: '', error: 'err' } : mkLaneResp(roleIdx)),
    posFetcher: async () => ({ ok: true, text: 'var CHAMPION_POSITION={"status":"0","list":{}}' }),
  });
  assert.equal(resMissing.ok, true);
  assert.equal(resMissing.stats.validLaneCount, 4);
  assert.deepEqual(resMissing.stats.missingLanes, [3]);
  assert.equal(resMissing.stats.isPartial, true);

  // Case 4: loadOrFetchCnTierStats passes prevStats into fetcher when cache is stale
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-cn-prev-'));
  try {
    saveCnTierStatsCache(tmpDir, {
      ...prevStats,
      savedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
      isPartial: true,
    });
    let sawPrev = false;
    await loadOrFetchCnTierStats({
      cacheDir: tmpDir,
      tier: '26',
      fetcher: async ({ prevStats: passed }) => {
        sawPrev = Boolean(passed?.byRole?.[0]?.['100']);
        return { ok: false, error: 'offline' };
      },
    });
    assert.equal(sawPrev, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('server /api/build?itier=, /api/match-build cnTier, and /api/status partial coverage fields work', async () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const dataset = slimDatasets(currentPatchRaw, thirtyDaysRaw);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-srv-cov-'));
  const buildCalls = [];
  try {
    fs.writeFileSync(path.join(tmpDir, 'draftgap-v5-slim.json'), JSON.stringify(dataset), 'utf8');
    saveCnTierStatsCache(
      tmpDir,
      buildCnTierStats({
        tier: '88',
        patchVersion: '16.24',
        rowsByRole: {
          0: [{ championKey: '266', role: 0, rank: 1, tierTag: 'T1', winRate: 0.54, appearRate: 0.1, banRate: 0.1 }],
          1: [{ championKey: '266', role: 1, rank: 1, tierTag: 'T1', winRate: 0.5, appearRate: 0.05, banRate: 0.05 }],
          2: [{ championKey: '266', role: 2, rank: 1, tierTag: 'T1', winRate: 0.5, appearRate: 0.05, banRate: 0.05 }],
          3: [],
          4: [],
        },
        carriedOverLanes: [],
      }),
    );

    const app = createServer({
      port: 0,
      cacheDir: tmpDir,
      seedDir: tmpDir,
      autoConnect: false,
      cnStatsFetcher: async ({ tier }) => ({
        ok: true,
        stats: buildCnTierStats({
          tier,
          patchVersion: '16.24',
          rowsByRole: {
            0: [{ championKey: '266', role: 0, rank: 1, tierTag: 'T1', winRate: 0.54, appearRate: 0.1, banRate: 0.1 }],
            1: [{ championKey: '266', role: 1, rank: 1, tierTag: 'T1', winRate: 0.5, appearRate: 0.05, banRate: 0.05 }],
            2: [{ championKey: '266', role: 2, rank: 1, tierTag: 'T1', winRate: 0.5, appearRate: 0.05, banRate: 0.05 }],
            3: [],
            4: [],
          },
        }),
      }),
      buildFetcher: async (cid, role, source, oppId, itier) => {
        buildCalls.push({ cid, role, source, oppId, itier });
        return {
          ok: true,
          source: 'qq101',
          sourceLabel: '腾讯 101 国服',
          build: { runes: [], boots: [], starterItems: [], coreItems: [], lastItems: [], summonerSpells: [], skillMastery: [] },
        };
      },
    });
    const { url } = await app.start();
    try {
      await fetch(`${url}/api/settings/data-source`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'hybrid', cnTier: '88' }),
      });

      const status = await (await fetch(`${url}/api/status`)).json();
      assert.equal(status.dataSource.cnStats.validLaneCount, 3);
      assert.equal(status.dataSource.cnStats.isPartial, true);
      assert.deepEqual(status.dataSource.cnStats.missingLanes, [3, 4]);
      assert.deepEqual(status.dataSource.cnStats.carriedOverLanes, []);

      // GET /api/build?itier=27 overrides server's active tier (88)
      await fetch(`${url}/api/build?championId=266&role=0&source=qq101&itier=27`);
      assert.equal(buildCalls[0].itier, '27');

      // POST /api/match-build with explicit dataSource + cnTier=28 overrides server's active tier (88)
      await fetch(`${url}/api/match-build`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ championId: 266, role: 0, source: 'qq101', dataSource: 'hybrid', cnTier: '28', enemyPicks: [] }),
      });
      assert.equal(buildCalls[1].itier, '28');
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('server silent update auto-check runs on startup and interval without auto-installing', async () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const dataset = slimDatasets(currentPatchRaw, thirtyDaysRaw);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-upd-auto-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'draftgap-v5-slim.json'), JSON.stringify(dataset), 'utf8');
    saveCnTierStatsCache(
      tmpDir,
      buildCnTierStats({
        tier: '26',
        patchVersion: '16.24',
        rowsByRole: {
          0: [{ championKey: '266', role: 0, rank: 1, tierTag: 'T1', winRate: 0.54, appearRate: 0.1, banRate: 0.1 }],
          1: [{ championKey: '266', role: 1, rank: 1, tierTag: 'T1', winRate: 0.5, appearRate: 0.05, banRate: 0.05 }],
          2: [{ championKey: '266', role: 2, rank: 1, tierTag: 'T1', winRate: 0.5, appearRate: 0.05, banRate: 0.05 }],
          3: [{ championKey: '266', role: 3, rank: 1, tierTag: 'T1', winRate: 0.5, appearRate: 0.05, banRate: 0.05 }],
          4: [{ championKey: '266', role: 4, rank: 1, tierTag: 'T1', winRate: 0.5, appearRate: 0.05, banRate: 0.05 }],
        },
      }),
    );

    let checkCalls = 0;
    const app = createServer({
      port: 0,
      cacheDir: tmpDir,
      seedDir: tmpDir,
      autoConnect: true,
      startupUpdateDelayMs: 15,
      updateCheckIntervalMs: 35,
      lcuHooks: { discoverClient: () => null },
      updateChecker: async () => {
        checkCalls += 1;
        if (checkCalls === 1) {
          return { ok: true, hasUpdate: false, latestVersion: PKG_VERSION };
        }
        return { ok: true, hasUpdate: true, latestVersion: '9.9.9', notes: '测试新版本说明' };
      },
    });
    const { url } = await app.start();
    try {
      let status;
      for (let i = 0; i < 20; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        status = await (await fetch(`${url}/api/update/status`)).json();
        if (status.updater.hasUpdate) break;
      }
      assert.ok(checkCalls >= 2, `Expected at least 2 auto-checks, got ${checkCalls}`);
      assert.equal(status.updater.hasUpdate, true);
      assert.equal(status.updater.latestVersion, '9.9.9');
      assert.equal(status.updater.installing, false);
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('frontend updateNotice shows prompt box on new version, respects dismiss, and hides when installing', async () => {
  const vm = await import('node:vm');
  const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const nodes = new Map();
  const makeNode = (hidden = false) => ({
    textContent: '',
    className: '',
    classList: {
      _hidden: hidden,
      toggle(cls, force) {
        if (cls === 'hidden') this._hidden = force !== undefined ? Boolean(force) : !this._hidden;
      },
      contains(cls) {
        return cls === 'hidden' ? this._hidden : false;
      },
    },
  });
  const el = (id) => {
    if (!nodes.has(id)) nodes.set(id, makeNode(id === 'updateModal' || id === 'updateNotice'));
    return nodes.get(id);
  };
  const appState = {
    initialAppVersion: null,
    upgradingFromVersion: null,
    upgradeReloadScheduled: false,
    dismissedUpdateVersion: '',
  };
  const ctx = vm.createContext({ appState, el, setTimeout, window: { location: { reload() {} } } });
  for (const name of ['renderUpdateNotice', 'renderUpdaterStatus']) {
    const start = src.indexOf(`function ${name}(`);
    const end = src.indexOf('\n}', start) + 2;
    vm.runInContext(src.slice(start, end), ctx);
  }

  ctx.renderUpdaterStatus({ currentVersion: '0.10.0', latestVersion: '0.10.0', hasUpdate: false, installing: false });
  assert.equal(el('updateNotice').classList.contains('hidden'), true);

  ctx.renderUpdaterStatus({
    currentVersion: '0.10.0',
    latestVersion: '0.10.1',
    hasUpdate: true,
    installing: false,
    notes: '修复若干问题\n第二行细节',
  });
  assert.equal(el('updateNotice').classList.contains('hidden'), false);
  assert.equal(el('updNoticeTitle').textContent, '发现新版本 v0.10.1');
  assert.ok(el('updNoticeBody').textContent.includes('修复若干问题'));

  appState.dismissedUpdateVersion = '0.10.1';
  ctx.renderUpdaterStatus({ currentVersion: '0.10.0', latestVersion: '0.10.1', hasUpdate: true, installing: false });
  assert.equal(el('updateNotice').classList.contains('hidden'), true);

  ctx.renderUpdaterStatus({ currentVersion: '0.10.0', latestVersion: '0.10.2', hasUpdate: true, installing: false });
  assert.equal(el('updateNotice').classList.contains('hidden'), false);
  assert.equal(el('updNoticeTitle').textContent, '发现新版本 v0.10.2');

  ctx.renderUpdaterStatus({ currentVersion: '0.10.0', latestVersion: '0.10.2', hasUpdate: true, installing: true });
  assert.equal(el('updateNotice').classList.contains('hidden'), true);
});

test('loadUpdateConfig and saveUpdateConfig persist autoUpdate boolean', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-upd-cfg-'));
  try {
    const def = loadUpdateConfig(tmpDir, 'owner/repo');
    assert.equal(def.autoUpdate, true);
    saveUpdateConfig(tmpDir, { source: 'owner/repo', mirrorPrefix: '', autoUpdate: false });
    const reloaded = loadUpdateConfig(tmpDir, 'owner/repo');
    assert.equal(reloaded.autoUpdate, false);
    assert.equal(reloaded.source, 'owner/repo');
    assert.equal(reloaded.mirrorPrefix, '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('server auto-update triggers when idle, defers during ChampSelect, resumes on exit, and prevents retry loops', async () => {
  const { currentPatchRaw, thirtyDaysRaw } = makeMockRawDatasets();
  const dataset = slimDatasets(currentPatchRaw, thirtyDaysRaw);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-upd-auto-inst-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'draftgap-v5-slim.json'), JSON.stringify(dataset), 'utf8');
    saveCnTierStatsCache(
      tmpDir,
      buildCnTierStats({
        tier: '26',
        patchVersion: '16.24',
        rowsByRole: {
          0: [{ championKey: '266', role: 0, rank: 1, tierTag: 'T1', winRate: 0.54, appearRate: 0.1, banRate: 0.1 }],
          1: [{ championKey: '266', role: 1, rank: 1, tierTag: 'T1', winRate: 0.5, appearRate: 0.05, banRate: 0.05 }],
          2: [{ championKey: '266', role: 2, rank: 1, tierTag: 'T1', winRate: 0.5, appearRate: 0.05, banRate: 0.05 }],
          3: [{ championKey: '266', role: 3, rank: 1, tierTag: 'T1', winRate: 0.5, appearRate: 0.05, banRate: 0.05 }],
          4: [{ championKey: '266', role: 4, rank: 1, tierTag: 'T1', winRate: 0.5, appearRate: 0.05, banRate: 0.05 }],
        },
      }),
    );

    const installs = [];
    let shouldFailInstall = false;
    const app = createServer({
      port: 0,
      cacheDir: tmpDir,
      seedDir: tmpDir,
      autoConnect: true,
      canAutoUpdateOverride: true,
      startupUpdateDelayMs: 20,
      updateCheckIntervalMs: 0,
      lcuHooks: { discoverClient: () => null },
      updateChecker: async () => ({
        ok: true,
        hasUpdate: true,
        latestVersion: '9.8.7',
        notes: 'auto update test',
      }),
      updateInstaller: async ({ updateInfo, isAuto }) => {
        installs.push({ ver: updateInfo.latestVersion, isAuto });
        if (shouldFailInstall) throw new Error('mock install failed');
      },
    });
    const { url } = await app.start();
    try {
      // Origin guard on /api/settings/update
      const blocked = await fetch(`${url}/api/settings/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ autoUpdate: false }),
      });
      assert.equal(blocked.status, 403);

      // Simulate active ChampSelect before startup check fires -> must defer
      app.state.champSelect.inChampSelect = true;
      for (let i = 0; i < 20; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
        if (app.state.updater.deferredForChampSelect) break;
      }
      assert.equal(app.state.updater.hasUpdate, true);
      assert.equal(app.state.updater.deferredForChampSelect, true);
      assert.equal(installs.length, 0);

      // Toggle off clears deferred flag
      const offRes = await (
        await fetch(`${url}/api/settings/update`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ autoUpdate: false }),
        })
      ).json();
      assert.equal(offRes.updater.autoUpdate, false);
      assert.equal(offRes.updater.deferredForChampSelect, false);

      // Leave ChampSelect, re-enable autoUpdate -> triggers install once even if it fails
      app.state.champSelect.inChampSelect = false;
      shouldFailInstall = true;
      await fetch(`${url}/api/settings/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoUpdate: true }),
      });
      for (let i = 0; i < 20; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
        if (app.state.updater.lastError) break;
      }
      assert.equal(installs.length, 1);
      assert.deepEqual(installs[0], { ver: '9.8.7', isAuto: true });
      assert.ok(app.state.updater.lastError.includes('mock install failed'));

      // Subsequent silent check / tick must not retry-loop on failed version 9.8.7
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(installs.length, 1);
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('frontend updateNotice handles autoInstalling, deferredForChampSelect, and upgradedToNewVer states', async () => {
  const vm = await import('node:vm');
  const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const nodes = new Map();
  const makeNode = (hidden = false) => ({
    textContent: '',
    className: '',
    checked: false,
    disabled: false,
    title: '',
    classList: {
      _flags: new Set(hidden ? ['hidden'] : []),
      toggle(cls, force) {
        const next = force !== undefined ? Boolean(force) : !this._flags.has(cls);
        if (next) this._flags.add(cls);
        else this._flags.delete(cls);
      },
      contains(cls) {
        return this._flags.has(cls);
      },
    },
  });
  const el = (id) => {
    if (!nodes.has(id)) nodes.set(id, makeNode(id === 'updateModal' || id === 'updateNotice'));
    return nodes.get(id);
  };
  const appState = {
    initialAppVersion: '0.10.3',
    upgradingFromVersion: null,
    upgradeReloadScheduled: false,
    dismissedUpdateVersion: '',
  };
  const ctx = vm.createContext({ appState, el, setTimeout, window: { location: { reload() {} } } });
  for (const name of ['renderUpdateNotice', 'renderUpdaterStatus']) {
    const start = src.indexOf(`function ${name}(`);
    const end = src.indexOf('\n}', start) + 2;
    vm.runInContext(src.slice(start, end), ctx);
  }

  // Deferred during ChampSelect -> notice stays hidden, top button shows 待更新
  ctx.renderUpdaterStatus({
    currentVersion: '0.10.3',
    latestVersion: '0.10.4',
    hasUpdate: true,
    autoUpdate: true,
    canAutoUpdate: true,
    deferredForChampSelect: true,
    installing: false,
  });
  assert.equal(el('updateNotice').classList.contains('hidden'), true);
  assert.equal(el('checkUpdateBtn').textContent, '待更新 v0.10.4');
  assert.equal(el('autoUpdateChk').checked, true);
  assert.equal(el('autoUpdateChk').disabled, false);

  // Active autoInstalling -> shows info notice without install button
  ctx.renderUpdaterStatus({
    currentVersion: '0.10.3',
    latestVersion: '0.10.4',
    hasUpdate: true,
    autoUpdate: true,
    canAutoUpdate: true,
    installing: true,
    autoInstalling: true,
    progress: '正在下载增量包...',
  });
  assert.equal(el('updateNotice').classList.contains('hidden'), false);
  assert.equal(el('updateNotice').classList.contains('info'), true);
  assert.equal(el('updNoticeTitle').textContent, '正在自动更新 v0.10.4');
  assert.equal(el('updNoticeInstallBtn').classList.contains('hidden'), true);
  assert.equal(el('checkUpdateBtn').textContent, '更新中...');

  // Upgraded to new version -> shows completion info notice
  ctx.renderUpdaterStatus({
    currentVersion: '0.10.4',
    latestVersion: '0.10.4',
    hasUpdate: false,
    autoUpdate: true,
    canAutoUpdate: true,
    installing: false,
  });
  assert.equal(el('updateNotice').classList.contains('hidden'), false);
  assert.equal(el('updateNotice').classList.contains('info'), true);
  assert.equal(el('updNoticeTitle').textContent, '已自动更新至 v0.10.4');
});

test('v0.11.0 extractCompactMatch extracts 7 extended fields and distinguishes 0 from null', () => {
  const mkGame = ({ withExtended = true, zeroValues = false } = {}) => ({
    json: {
      gameId: withExtended ? 9001 : 9002,
      queueId: 420,
      gameCreation: 1700000000000,
      gameDuration: 1800, // 30 min
      gameVersion: '16.24.1',
      participants: [
        {
          puuid: 'self-ext',
          teamId: 100,
          championId: 54,
          teamPosition: 'TOP',
          win: true,
          kills: 2,
          deaths: 3,
          assists: 10,
          totalMinionsKilled: 180,
          neutralMinionsKilled: 0,
          goldEarned: 11000,
          champExperience: 14000,
          totalDamageDealtToChampions: 18000,
          ...(withExtended
            ? {
                totalDamageTaken: zeroValues ? 0 : 30000,
                damageSelfMitigated: zeroValues ? 0 : 45000,
                timeCCingOthers: zeroValues ? 0 : 90,
                totalHealsOnTeammates: zeroValues ? 0 : 1200,
                totalDamageShieldedOnTeammates: zeroValues ? 0 : 1800,
                damageDealtToTurrets: zeroValues ? 0 : 4500,
                damageDealtToObjectives: zeroValues ? 0 : 9000,
              }
            : {}),
          challenges: withExtended
            ? {
                damageTakenOnTeamPercentage: zeroValues ? 0 : 0.32,
                ...(zeroValues ? { effectiveHealAndShielding: 0 } : {}),
              }
            : {},
        },
        {
          puuid: 'ally-1',
          teamId: 100,
          championId: 103,
          teamPosition: 'MIDDLE',
          totalDamageTaken: 15000,
        },
      ],
    },
  });

  const full = extractCompactMatch(mkGame({ withExtended: true }), 'self-ext');
  assert.equal(full.damageTakenPerMin, 1000);
  assert.equal(full.damageMitigatedPerMin, 1500);
  assert.equal(full.damageTakenPct, 0.32);
  assert.equal(full.ccTimePerMin, 3);
  assert.equal(full.allyHealShieldPerMin, 100);
  assert.equal(full.turretDamagePerMin, 150);
  assert.equal(full.objectiveDamagePerMin, 300);

  const zeros = extractCompactMatch(mkGame({ withExtended: true, zeroValues: true }), 'self-ext');
  assert.equal(zeros.damageTakenPerMin, 0);
  assert.equal(zeros.damageMitigatedPerMin, 0);
  assert.equal(zeros.damageTakenPct, 0);
  assert.equal(zeros.ccTimePerMin, 0);
  assert.equal(zeros.allyHealShieldPerMin, 0);
  assert.equal(zeros.turretDamagePerMin, 0);
  assert.equal(zeros.objectiveDamagePerMin, 0);

  const missing = extractCompactMatch(mkGame({ withExtended: false }), 'self-ext');
  assert.equal(missing.damageTakenPerMin, null);
  assert.equal(missing.damageMitigatedPerMin, null);
  assert.equal(missing.damageTakenPct, null);
  assert.equal(missing.ccTimePerMin, null);
  assert.equal(missing.allyHealShieldPerMin, null);
  assert.equal(missing.turretDamagePerMin, null);
  assert.equal(missing.objectiveDamagePerMin, null);
});

test('v0.11.0 syncSgpMatches safely backfills schema v2->v3, keeps old games, and survives interruption', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-sgp-v3-'));
  const cacheFile = path.join(tmpDir, 'matches-test.json');
  try {
    // Seed v2 cache with 1 ancient game (not returned by SGP anymore) and 1 recent game missing extended fields
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({
        version: 1,
        schemaVersion: 2,
        syncedAt: '2026-12-01T00:00:00Z',
        totalCount: 2,
        matches: [
          { gameId: 1001, queueId: 420, gameCreation: 1700000000000, gameDuration: 1800, win: true, role: 0, championId: 54, allies: [{ h: 'abc', c: 103, r: 2 }] },
          { gameId: 2002, queueId: 420, gameCreation: 1710000000000, gameDuration: 1800, win: false, role: 0, championId: 122, allies: [] },
        ],
      }),
      'utf8',
    );

    const sgpGame2002 = {
      json: {
        gameId: 2002,
        queueId: 420,
        gameCreation: 1710000000000,
        gameDuration: 1800,
        gameVersion: '16.24.1',
        participants: [
          {
            puuid: 'me',
            teamId: 100,
            championId: 122,
            teamPosition: 'TOP',
            win: false,
            totalDamageTaken: 36000,
            damageSelfMitigated: 27000,
            timeCCingOthers: 60,
            damageDealtToTurrets: 5400,
            damageDealtToObjectives: 7200,
          },
          { puuid: 'ally-2', teamId: 100, championId: 117, teamPosition: 'UTILITY' },
        ],
      },
    };

    // Interrupt on q_440: 2002 merged, 1001 preserved, schemaVersion NOT bumped above 2
    await assert.rejects(
      syncSgpMatches({
        baseUrl: 'https://mock',
        puuid: 'me',
        accessToken: 'tok',
        cacheFile,
        delayMs: 0,
        httpGetJson: async (url) => {
          if (url.includes('q_420')) return { ok: true, status: 200, data: { games: [sgpGame2002] } };
          return { ok: false, status: 500, error: 'HTTP 500' };
        },
      }),
    );
    const midCache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(midCache.schemaVersion, 2);
    assert.equal(midCache.matches.length, 2);
    assert.equal(midCache.matches.find((m) => m.gameId === 2002).damageTakenPerMin, 1200);
    assert.equal(midCache.matches.find((m) => m.gameId === 1001).allies.length, 1);

    // Retry cleanly: completes backfill and upgrades schemaVersion to 3 while still keeping 1001
    const res = await syncSgpMatches({
      baseUrl: 'https://mock',
      puuid: 'me',
      accessToken: 'tok',
      cacheFile,
      delayMs: 0,
      httpGetJson: async (url) => {
        if (url.includes('q_420')) return { ok: true, status: 200, data: { games: [sgpGame2002] } };
        return { ok: true, status: 200, data: { games: [] } };
      },
    });
    assert.equal(res.mode, 'backfill');
    assert.equal(res.totalCount, 2);
    assert.equal(res.updatedCount, 1);
    const finalCache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(finalCache.schemaVersion, MATCHES_CACHE_SCHEMA_VERSION);
    assert.equal(mergeCompactMatch({ gameId: 1, damageTakenPerMin: 500, allies: [{ h: 'x', c: 1, r: 0 }] }, { gameId: 1, damageTakenPerMin: null, allies: [] }).damageTakenPerMin, 500);
    assert.equal(mergeCompactMatch({ gameId: 1, damageTakenPerMin: 500 }, { gameId: 1, damageTakenPerMin: 0 }).damageTakenPerMin, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.11.0 personal-scorer weights queue 420 and 440 equally with smooth rustiness decay', () => {
  const nowMs = Date.parse('2026-12-23T00:00:00Z');
  const day = 86400 * 1000;
  const mkMatches = (queueId, ageDays) =>
    Array.from({ length: 20 }, (_, i) => ({
      gameId: queueId * 100 + i,
      queueId,
      gameCreation: nowMs - (ageDays + i * 0.01) * day,
      gameDuration: 1800,
      gameVersion: '16.24.1',
      remake: false,
      win: i < 15,
      role: 0,
      championId: 54,
      goldDiffPerMin: 80,
      xpDiffPerMin: 60,
      csDiffPerMin: 1.0,
      dpmDiff: 100,
      deathsPerMin: 0.12,
      killParticipation: 0.55,
      laningAdvFlag: 1,
    }));

  const m420 = buildRolePersonalModel({ matches: mkMatches(420, 5), targetRole: 0, currentPatch: '16.24.1', nowMs });
  const m440 = buildRolePersonalModel({ matches: mkMatches(440, 5), targetRole: 0, currentPatch: '16.24.1', nowMs });
  const s420 = scoreChampionPersonal(m420, { championId: 54, nowMs });
  const s440 = scoreChampionPersonal(m440, { championId: 54, nowMs });
  assert.ok(Math.abs(s420.personalRating - s440.personalRating) < 1e-6);
  assert.equal(s420.tag, s440.tag);

  // Smooth transition across day 90 -> day 91 (no 0.65 cliff)
  const d90 = scoreChampionPersonal(buildRolePersonalModel({ matches: mkMatches(420, 90), targetRole: 0, currentPatch: '16.24.1', nowMs }), { championId: 54, nowMs });
  const d91 = scoreChampionPersonal(buildRolePersonalModel({ matches: mkMatches(420, 91), targetRole: 0, currentPatch: '16.24.1', nowMs }), { championId: 54, nowMs });
  assert.ok(Math.abs(d90.personalRating - d91.personalRating) < 0.15, `Unexpected cliff: ${d90.personalRating} vs ${d91.personalRating}`);
  assert.equal(d90.tag, '绝活');
  assert.equal(d91.tag, '很久没玩');
});

test('v0.11.0 personal-scorer evaluates by role+archetype, falls back for unknown champs, and discounts missing metrics', () => {
  const nowMs = Date.parse('2026-12-23T00:00:00Z');
  const day = 86400 * 1000;
  // Intra-archetype comparisons: enchanters (117 Lulu strong vs 267 Nami weak) and tanks (89 Leona strong vs 111 Nautilus weak)
  const supMatches = [
    ...Array.from({ length: 10 }, (_, i) => ({
      gameId: i + 1,
      queueId: 420,
      gameCreation: nowMs - i * day,
      gameDuration: 1800,
      gameVersion: '16.24.1',
      remake: false,
      win: true,
      role: 4,
      championId: 117,
      visionAdv: 0.25,
      killParticipation: 0.65,
      deathsPerMin: 0.12,
      goldDiffPerMin: 15,
      xpDiffPerMin: 15,
      dpmDiff: -50,
      allyHealShieldPerMin: 420,
      ccTimePerMin: 1.4,
      damageTakenPerMin: 350,
      damageMitigatedPerMin: 250,
    })),
    ...Array.from({ length: 10 }, (_, i) => ({
      gameId: 20 + i,
      queueId: 420,
      gameCreation: nowMs - i * day,
      gameDuration: 1800,
      gameVersion: '16.24.1',
      remake: false,
      win: i < 4,
      role: 4,
      championId: 267,
      visionAdv: 0.05,
      killParticipation: 0.5,
      deathsPerMin: 0.2,
      goldDiffPerMin: -10,
      xpDiffPerMin: -10,
      dpmDiff: -80,
      allyHealShieldPerMin: 210,
      ccTimePerMin: 0.8,
      damageTakenPerMin: 380,
      damageMitigatedPerMin: 220,
    })),
    ...Array.from({ length: 10 }, (_, i) => ({
      gameId: 50 + i,
      queueId: 420,
      gameCreation: nowMs - i * day,
      gameDuration: 1800,
      gameVersion: '16.24.1',
      remake: false,
      win: true,
      role: 4,
      championId: 89,
      visionAdv: 0.25,
      killParticipation: 0.65,
      deathsPerMin: 0.12,
      goldDiffPerMin: 15,
      xpDiffPerMin: 15,
      dpmDiff: -50,
      allyHealShieldPerMin: 0,
      ccTimePerMin: 5.0,
      damageTakenPerMin: 1200,
      damageTakenPct: 0.28,
      damageMitigatedPerMin: 1500,
    })),
    ...Array.from({ length: 10 }, (_, i) => ({
      gameId: 70 + i,
      queueId: 420,
      gameCreation: nowMs - i * day,
      gameDuration: 1800,
      gameVersion: '16.24.1',
      remake: false,
      win: i < 4,
      role: 4,
      championId: 111,
      visionAdv: 0.05,
      killParticipation: 0.5,
      deathsPerMin: 0.2,
      goldDiffPerMin: -10,
      xpDiffPerMin: -10,
      dpmDiff: -80,
      allyHealShieldPerMin: 0,
      ccTimePerMin: 2.8,
      damageTakenPerMin: 850,
      damageTakenPct: 0.18,
      damageMitigatedPerMin: 900,
    })),
    // Future unknown champion missing extended metrics
    ...Array.from({ length: 10 }, (_, i) => ({
      gameId: 100 + i,
      queueId: 420,
      gameCreation: nowMs - i * day,
      gameDuration: 1800,
      gameVersion: '16.24.1',
      remake: false,
      win: true,
      role: 4,
      championId: 99999,
      visionAdv: 0.2,
      killParticipation: 0.6,
      deathsPerMin: 0.12,
      goldDiffPerMin: 10,
      xpDiffPerMin: 10,
      dpmDiff: -50,
    })),
  ];

  const supModel = buildRolePersonalModel({ matches: supMatches, targetRole: 4, currentPatch: '16.24.1', nowMs });
  const lulu = scoreChampionPersonal(supModel, { championId: 117, nowMs });
  const nami = scoreChampionPersonal(supModel, { championId: 267, nowMs });
  const leona = scoreChampionPersonal(supModel, { championId: 89, nowMs });
  const nautilus = scoreChampionPersonal(supModel, { championId: 111, nowMs });
  const unknown = scoreChampionPersonal(supModel, { championId: 99999, nowMs });
  const unplayed = scoreChampionPersonal(supModel, { championId: 16, nowMs });

  assert.equal(lulu.archetype, 'enchanter');
  assert.equal(lulu.archetypeLabel, '软辅');
  assert.equal(leona.archetype, 'tank');
  assert.equal(leona.archetypeLabel, '前排坦克');
  assert.ok(lulu.performanceRating > 0 && nami.performanceRating < 0, `Expected Lulu>0 & Nami<0, got ${lulu.performanceRating}, ${nami.performanceRating}`);
  assert.ok(leona.performanceRating > 0 && nautilus.performanceRating < 0, `Expected Leona>0 & Nautilus<0, got ${leona.performanceRating}, ${nautilus.performanceRating}`);
  assert.equal(unknown.archetype, null);
  assert.equal(unknown.archetypeLabel, null);
  assert.equal(unplayed.perfConfidence, null);

  // Extended metrics missing on an enchanter lowers perfConfidence below 1.0
  const missingExt = supMatches.filter((m) => m.championId === 117).map(({ allyHealShieldPerMin, ccTimePerMin, damageTakenPerMin, damageMitigatedPerMin, ...rest }) => rest);
  const partialModel = buildRolePersonalModel({ matches: missingExt, targetRole: 4, currentPatch: '16.24.1', nowMs });
  const luluPartial = scoreChampionPersonal(partialModel, { championId: 117, nowMs });
  assert.ok(luluPartial.perfConfidence < 0.8, `Expected reduced perfConfidence, got ${luluPartial.perfConfidence}`);
});

test('v0.11.0 personal-scorer prevents cross-archetype baseline inflation and false 绝活 tags', () => {
  const nowMs = Date.parse('2026-12-23T00:00:00Z');
  const day = 86400 * 1000;
  const mkSup = (idStart, count, cid, extra) =>
    Array.from({ length: count }, (_, i) => ({
      gameId: idStart + i,
      queueId: 420,
      gameCreation: nowMs - i * day,
      gameDuration: 1800,
      gameVersion: '16.24.1',
      remake: false,
      win: i < Math.floor(count / 2),
      role: 4,
      championId: cid,
      visionAdv: 0.1,
      killParticipation: 0.6,
      deathsPerMin: 0.18,
      goldDiffPerMin: 0,
      xpDiffPerMin: 0,
      dpmDiff: 0,
      teamDamagePct: 0.1,
      ...extra,
    }));

  // A. Balanced Support pool across 3 different archetypes: identical universal stats, normal class stats
  const balancedMatches = [
    ...mkSup(1, 10, 117, { allyHealShieldPerMin: 350, ccTimePerMin: 1.0, damageTakenPerMin: 400, damageMitigatedPerMin: 300, teamDamagePct: 0.08, dpmDiff: -80 }),
    ...mkSup(100, 10, 89, { allyHealShieldPerMin: 0, ccTimePerMin: 4.0, damageTakenPerMin: 1100, damageTakenPct: 0.25, damageMitigatedPerMin: 1300, teamDamagePct: 0.07, dpmDiff: -100 }),
    ...mkSup(200, 10, 63, { allyHealShieldPerMin: 0, ccTimePerMin: 1.2, damageTakenPerMin: 500, damageMitigatedPerMin: 250, teamDamagePct: 0.24, dpmDiff: 260 }),
  ];
  const balancedModel = buildRolePersonalModel({ matches: balancedMatches, targetRole: 4, currentPatch: '16.24.1', nowMs });
  for (const cid of [117, 89, 63]) {
    const s = scoreChampionPersonal(balancedModel, { championId: cid, nowMs });
    assert.ok(Math.abs(s.performanceRating) < 0.1, `Expected near-0 rating for cid=${cid}, got ${s.performanceRating}`);
  }

  // B. Enchanter main trying a 16-game tank support badly must score negative and NOT earn 绝活
  const feedingTankMatches = [
    ...mkSup(1, 10, 117, { allyHealShieldPerMin: 350, ccTimePerMin: 1.0, damageTakenPerMin: 400, damageMitigatedPerMin: 300, visionAdv: 0.2, killParticipation: 0.65, deathsPerMin: 0.14 }),
    ...mkSup(100, 10, 267, { allyHealShieldPerMin: 320, ccTimePerMin: 1.1, damageTakenPerMin: 380, damageMitigatedPerMin: 280, visionAdv: 0.2, killParticipation: 0.65, deathsPerMin: 0.14 }),
    ...mkSup(200, 16, 89, { allyHealShieldPerMin: 0, ccTimePerMin: 3.2, damageTakenPerMin: 1050, damageTakenPct: 0.24, damageMitigatedPerMin: 1100, visionAdv: 0.0, killParticipation: 0.5, deathsPerMin: 0.28 }),
  ];
  const feedingModel = buildRolePersonalModel({ matches: feedingTankMatches, targetRole: 4, currentPatch: '16.24.1', nowMs });
  const badLeona = scoreChampionPersonal(feedingModel, { championId: 89, nowMs });
  assert.ok(badLeona.performanceRating < 0, `Expected negative rating for feeding Leona, got ${badLeona.performanceRating}`);
  assert.notEqual(badLeona.tag, '绝活');

  // C. Archetype catalog sanity: Yasuo->fighter, Singed->tank, every metric key used, all profiles sum to 1.0
  assert.equal(resolveChampionArchetype(157, 2)?.archetype, 'fighter');
  assert.equal(resolveChampionArchetype(27, 0)?.archetype, 'tank');
  const usedKeys = new Set();
  for (const r of [0, 1, 2, 3, 4]) {
    for (const a of [null, ...Object.keys(ARCHETYPE_LABELS)]) {
      const prof = getPerformanceWeightProfile(r, a);
      const sum = Object.values(prof).reduce((s, w) => s + w, 0);
      assert.ok(Math.abs(sum - 1) < 1e-6, `Profile (${r}, ${a}) weight sum=${sum}`);
      for (const k of Object.keys(prof)) usedKeys.add(k);
    }
  }
  const unused = ALL_PERF_METRIC_KEYS.filter((k) => !usedKeys.has(k));
  assert.deepEqual(unused, [], `Unused metric keys: ${unused.join(', ')}`);
});

test('v0.11.0 server preserves partially backfilled SGP cache instead of overwriting with LCU fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v0110-partial-'));
  const puuid = 'puuid-partial-sync';
  const nowMs = Date.now();
  const q420Games = Array.from({ length: 35 }, (_, i) => ({
    json: {
      gameId: 5000 + i,
      queueId: 420,
      gameCreation: nowMs - i * 3600_000,
      gameDuration: 1800,
      gameVersion: '16.24.1',
      participants: [
        {
          puuid,
          teamId: 100,
          championId: 122,
          teamPosition: 'TOP',
          win: i % 2 === 0,
          kills: 5,
          deaths: 3,
          assists: 4,
          totalDamageTaken: 24000,
          damageSelfMitigated: 21000,
          timeCCingOthers: 18,
          damageDealtToTurrets: 3200,
          damageDealtToObjectives: 6400,
        },
      ],
    },
  }));
  const lcuGames = Array.from({ length: 5 }, (_, i) => ({
    gameId: 9000 + i,
    queueId: 420,
    gameCreation: nowMs - i * 3600_000,
    gameDuration: 1800,
    win: true,
    role: 0,
    championId: 54,
  }));

  const app = createServer({
    port: 0,
    cacheDir: tmpDir,
    seedDir: tmpDir,
    autoConnect: false,
    lcuHooks: {
      discoverClient: async () => ({ found: true, method: 'mock', port: 12345, token: 'tok' }),
      getCurrentSummoner: async () => ({ ok: true, puuid, summonerLevel: 200 }),
      getEntitlementsToken: async () => ({
        ok: true,
        accessToken: 'mock-jwt',
        expMs: Date.now() + 3600_000,
        jwtMeta: {},
      }),
      resolveRegionAndPlatform: async () => ({
        region: 'TENCENT',
        rsoPlatformId: 'NJ100',
        sgpServerId: 'TENCENT_NJ100',
      }),
      getChampionMastery: async () => ({ ok: true, masteryMap: new Map() }),
      getChampSelectSession: async () => ({ ok: true, status: 200, session: { inChampSelect: false, myTeam: [], theirTeam: [], bans: [] } }),
      getLobbyMembers: async () => ({ ok: true, inLobby: false, memberPuuids: [] }),
      getGameflowPhase: async () => ({ ok: true, phase: 'Lobby' }),
      getSgpBaseUrl: () => 'https://mock-sgp.local',
      syncSgpMatches: (opts) =>
        syncSgpMatches({
          ...opts,
          delayMs: 0,
          httpGetJson: async (url) => {
            if (url.includes('tag=q_420')) {
              return { ok: true, status: 200, data: { games: q420Games } };
            }
            return { ok: false, status: 500, data: null, error: 'HTTP 500' };
          },
        }),
      getLcuRecentMatches: async () => ({ ok: true, matches: lcuGames }),
    },
  });

  try {
    await app.tickOnce();
    const waitStart = Date.now();
    while (app.state.sgp.syncing && Date.now() - waitStart < 3000) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const { url } = await app.start();
    const statusRes = await fetch(`${url}/api/status`);
    const status = await statusRes.json();
    assert.equal(status.sgp.source, 'sgp');
    assert.equal(status.sgp.totalMatches, 35);
    assert.match(status.sgp.lastError || '', /部分同步中断/);
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.11.0 tightens 绝活 tag against 12-game 7-win small samples', () => {
  const nowMs = Date.parse('2026-12-23T00:00:00Z');
  const day = 86400 * 1000;
  const matches = [
    ...Array.from({ length: 12 }, (_, i) => ({
      gameId: i + 1,
      queueId: 420,
      gameCreation: nowMs - i * day,
      gameDuration: 1800,
      gameVersion: '16.24.1',
      remake: false,
      win: i < 7,
      role: 0,
      championId: 122,
      goldDiffPerMin: 20,
      xpDiffPerMin: 10,
      csDiffPerMin: 0.1,
      dpmDiff: 20,
      deathsPerMin: 0.15,
      killParticipation: 0.5,
      laningAdvFlag: 0,
    })),
    ...Array.from({ length: 16 }, (_, i) => ({
      gameId: 100 + i,
      queueId: 420,
      gameCreation: nowMs - i * day,
      gameDuration: 1800,
      gameVersion: '16.24.1',
      remake: false,
      win: i < 12,
      role: 0,
      championId: 54,
      goldDiffPerMin: 120,
      xpDiffPerMin: 100,
      csDiffPerMin: 1.4,
      dpmDiff: 220,
      deathsPerMin: 0.08,
      killParticipation: 0.65,
      laningAdvFlag: 1,
    })),
  ];

  const model = buildRolePersonalModel({ matches, targetRole: 0, currentPatch: '16.24.1', nowMs });
  const smallSample = scoreChampionPersonal(model, { championId: 122, nowMs });
  const realOtp = scoreChampionPersonal(model, { championId: 54, nowMs });
  assert.equal(smallSample.tag, '熟练');
  assert.equal(realOtp.tag, '绝活');
});

test('v0.11.0 backfill protects existing historical base fields from incomplete SGP records', () => {
  const existing = {
    gameId: 7777,
    queueId: 420,
    gameCreation: 1710000000000,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win: true,
    role: 0,
    championId: 54,
    opponentChampionId: 122,
    kills: 7,
    deaths: 2,
    assists: 10,
    deathsPerMin: 0.067,
    goldDiffPerMin: 80,
    allies: [{ h: 'allyhash', c: 103, r: 2 }],
  };

  // 1. Incomplete SGP payload parsed by extractCompactMatch
  const incompleteSgp = extractCompactMatch(
    {
      json: {
        gameId: 7777,
        queueId: 420,
        participants: [{ puuid: 'self-me', teamId: 100, totalDamageTaken: 30000 }],
      },
    },
    'self-me',
  );
  assert.equal(incompleteSgp.gameCreation, null);
  assert.equal(incompleteSgp.gameDuration, null);
  assert.equal(incompleteSgp.championId, null);
  assert.equal(incompleteSgp.role, -1);
  assert.equal(incompleteSgp.win, null);
  assert.equal(incompleteSgp.kills, null);
  assert.equal(incompleteSgp.damageTakenPerMin, null);

  const mergedFromIncomplete = mergeCompactMatch(existing, incompleteSgp);
  assert.equal(mergedFromIncomplete.gameCreation, 1710000000000);
  assert.equal(mergedFromIncomplete.gameDuration, 1800);
  assert.equal(mergedFromIncomplete.gameVersion, '16.24.1');
  assert.equal(mergedFromIncomplete.championId, 54);
  assert.equal(mergedFromIncomplete.opponentChampionId, 122);
  assert.equal(mergedFromIncomplete.role, 0);
  assert.equal(mergedFromIncomplete.win, true);
  assert.equal(mergedFromIncomplete.remake, false);
  assert.equal(mergedFromIncomplete.kills, 7);
  assert.equal(mergedFromIncomplete.deaths, 2);
  assert.equal(mergedFromIncomplete.assists, 10);
  assert.equal(mergedFromIncomplete.deathsPerMin, 0.067);
  assert.equal(mergedFromIncomplete.goldDiffPerMin, 80);
  assert.equal(mergedFromIncomplete.allies.length, 1);

  // 2. Direct mergeCompactMatch with zeroed/corrupt base fields and corrupt duration
  const mergedFromZeroed = mergeCompactMatch(existing, {
    gameId: 7777,
    queueId: 420,
    gameCreation: 0,
    gameDuration: 0,
    gameVersion: '',
    championId: 0,
    role: -1,
    win: false,
    kills: 0,
    deaths: 0,
    damageTakenPerMin: 9999,
  });
  assert.equal(mergedFromZeroed.gameCreation, 1710000000000);
  assert.equal(mergedFromZeroed.gameDuration, 1800);
  assert.equal(mergedFromZeroed.gameVersion, '16.24.1');
  assert.equal(mergedFromZeroed.championId, 54);
  assert.equal(mergedFromZeroed.role, 0);
  assert.equal(mergedFromZeroed.win, true);
  assert.equal(mergedFromZeroed.kills, 7);
  assert.equal(mergedFromZeroed.deaths, 2);
  assert.equal(mergedFromZeroed.damageTakenPerMin, null);

  // 3. Valid-duration backfill fills extended fields (including genuine 0) while keeping base fields intact
  const mergedValid = mergeCompactMatch(existing, {
    gameId: 7777,
    gameDuration: 1800,
    win: false,
    kills: 0,
    damageTakenPerMin: 1100,
    allyHealShieldPerMin: 0,
  });
  assert.equal(mergedValid.win, true);
  assert.equal(mergedValid.kills, 7);
  assert.equal(mergedValid.damageTakenPerMin, 1100);
  assert.equal(mergedValid.allyHealShieldPerMin, 0);
});

test('v0.11.0 syncSgpMatches rejects malformed HTTP 200 responses without bumping schemaVersion', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-sgp-bad200-'));
  const cacheFile = path.join(tmpDir, 'matches-v2.json');
  try {
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({
        version: 1,
        schemaVersion: 2,
        syncedAt: '2026-12-01T00:00:00Z',
        totalCount: 1,
        matches: [{ gameId: 1001, queueId: 420, gameCreation: 1700000000000, gameDuration: 1800, win: true, role: 0, championId: 54, allies: [] }],
      }),
      'utf8',
    );

    for (const badData of [null, {}, { games: 'not-an-array' }]) {
      await assert.rejects(
        syncSgpMatches({
          baseUrl: 'https://mock',
          puuid: 'me',
          accessToken: 'tok',
          cacheFile,
          delayMs: 0,
          httpGetJson: async () => ({ ok: true, status: 200, data: badData }),
        }),
        /响应结构异常/,
      );
      const afterBad = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      assert.equal(afterBad.schemaVersion, 2);
      assert.equal(afterBad.matches.length, 1);
    }

    const okRes = await syncSgpMatches({
      baseUrl: 'https://mock',
      puuid: 'me',
      accessToken: 'tok',
      cacheFile,
      delayMs: 0,
      httpGetJson: async () => ({ ok: true, status: 200, data: { games: [] } }),
    });
    assert.equal(okRes.mode, 'backfill');
    const afterOk = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(afterOk.schemaVersion, MATCHES_CACHE_SCHEMA_VERSION);
    assert.equal(afterOk.matches.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.11.0 personal-scorer separates true perfCoverage from perfConfidence floor and excludes unscored metrics', () => {
  const nowMs = Date.parse('2026-12-23T00:00:00Z');
  const day = 86400 * 1000;

  // 1. 0% usable metrics
  const zeroMatches = Array.from({ length: 10 }, (_, i) => ({
    gameId: 1 + i,
    queueId: 420,
    gameCreation: nowMs - i * day,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win: i < 5,
    role: 4,
    championId: 89,
  }));
  const zeroModel = buildRolePersonalModel({ matches: zeroMatches, targetRole: 4, currentPatch: '16.24.1', nowMs });
  const zeroScore = scoreChampionPersonal(zeroModel, { championId: 89, nowMs });
  assert.equal(zeroScore.perfCoverage, 0);
  assert.equal(zeroScore.perfConfidence, 0);
  assert.equal(zeroScore.performanceRating, 0);

  // 2. Low (~5%) usable metrics: real perfCoverage stays 0.05 while perfConfidence floors at 0.35
  const lowMatches = Array.from({ length: 10 }, (_, i) => ({
    gameId: 100 + i,
    queueId: 420,
    gameCreation: nowMs - i * day,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win: i < 5,
    role: 4,
    championId: 89,
    goldDiffPerMin: i % 2 === 0 ? 50 : -50,
  }));
  const lowModel = buildRolePersonalModel({ matches: lowMatches, targetRole: 4, currentPatch: '16.24.1', nowMs });
  const lowScore = scoreChampionPersonal(lowModel, { championId: 89, nowMs });
  assert.equal(lowScore.perfCoverage, 0.05);
  assert.equal(lowScore.perfConfidence, 0.35);

  // 3. Single tank support with full raw extended metrics (no 2nd tank to benchmark): only universal weights (0.56) are active
  const singleTankMatches = Array.from({ length: 10 }, (_, i) => ({
    gameId: 200 + i,
    queueId: 420,
    gameCreation: nowMs - i * day,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win: i < 5,
    role: 4,
    championId: 89,
    visionAdv: 0.1,
    killParticipation: 0.6,
    deathsPerMin: 0.15,
    goldDiffPerMin: 10,
    xpDiffPerMin: 10,
    damageTakenPerMin: 1000,
    damageTakenPct: 0.25,
    damageMitigatedPerMin: 1200,
    ccTimePerMin: 4.0,
  }));
  const tankModel = buildRolePersonalModel({ matches: singleTankMatches, targetRole: 4, currentPatch: '16.24.1', nowMs });
  const tankScore = scoreChampionPersonal(tankModel, { championId: 89, nowMs });
  assert.equal(tankScore.perfCoverage, 0.56);
  assert.equal(tankScore.perfConfidence, 0.56);
});

test('v0.11.0 extractCompactMatch requires all 5 teammates before computing damageTakenPct fallback', () => {
  const mkTeamGame = (allyTakenList) => ({
    json: {
      gameId: 8888,
      queueId: 420,
      gameCreation: 1710000000000,
      gameDuration: 1800,
      gameVersion: '16.24.1',
      participants: [
        { puuid: 'self-me', teamId: 100, championId: 54, teamPosition: 'TOP', win: true, totalDamageTaken: 20000 },
        ...allyTakenList.map((val, idx) => ({
          puuid: `ally-${idx}`,
          teamId: 100,
          championId: 10 + idx,
          teamPosition: ['JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'][idx] || '',
          ...(val !== undefined ? { totalDamageTaken: val } : {}),
        })),
      ],
    },
  });

  // 4 teammates missing totalDamageTaken -> must NOT report 100%
  assert.equal(extractCompactMatch(mkTeamGame([undefined, undefined, undefined, undefined]), 'self-me').damageTakenPct, null);
  // Only 1 teammate missing totalDamageTaken -> still null
  assert.equal(extractCompactMatch(mkTeamGame([20000, 20000, 20000, undefined]), 'self-me').damageTakenPct, null);
  // Truncated roster (fewer than 5 teammates) -> null
  assert.equal(extractCompactMatch(mkTeamGame([20000, 20000]), 'self-me').damageTakenPct, null);
  // All 5 teammates present totaling 100000 -> exact 0.2
  assert.equal(extractCompactMatch(mkTeamGame([20000, 20000, 20000, 20000]), 'self-me').damageTakenPct, 0.2);
});
