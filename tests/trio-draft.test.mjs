import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ROLE_LABELS, ratingToWinrate } from '../src/lib/draft-engine.mjs';
import { loadCachedDataset } from '../src/lib/dataset.mjs';
import { hashPuuid } from '../src/lib/sgp.mjs';
import { createSquadRelayServer } from '../src/lib/squad-relay.mjs';
import { createSquadManager } from '../src/lib/squad-sync.mjs';
import {
  DEFAULT_TRIO_DRAFT_CONFIG,
  computeTrioDraftPlan,
  evaluateBoundedCrossTier,
  evaluatePersonalMasteryEvidence,
} from '../src/lib/trio-draft.mjs';
import { runTrioReplayBenchmark } from '../src/lib/trio-replay.mjs';

function makeWrPair(games, wr) {
  return [Math.round(games * wr), games];
}

/**
 * 构造完全自包含的合成 DraftGap 数据集（零依赖 cache/）
 * - 英雄 ID 沿用真实 LoL 英雄 ID，确保 champion-archetypes.mjs 职责映射准确
 */
function buildSyntheticDataset() {
  const champs = {
    // Top: 54 墨菲特(tank) / 122 德莱厄斯(fighter)
    54: { key: '54', id: 'Malphite', name: 'Malphite', zhName: '墨菲特', dmg: { 0: [60, 30, 10] }, full: { 0: makeWrPair(25000, 0.51) }, patch: { 0: makeWrPair(8000, 0.51) }, synergy: { 0: {} }, matchup: { 0: {} } },
    122: { key: '122', id: 'Darius', name: 'Darius', zhName: '德莱厄斯', dmg: { 0: [5, 85, 10] }, full: { 0: makeWrPair(25000, 0.525) }, patch: { 0: makeWrPair(8000, 0.525) }, synergy: { 0: {} }, matchup: { 0: {} } },
    // Jungle: 64 李青(fighter) / 113 瑟庄妮(tank)
    64: { key: '64', id: 'LeeSin', name: 'LeeSin', zhName: '李青', dmg: { 1: [10, 85, 5] }, full: { 1: makeWrPair(25000, 0.52) }, patch: { 1: makeWrPair(8000, 0.52) }, synergy: { 1: {} }, matchup: { 1: {} } },
    113: { key: '113', id: 'Sejuani', name: 'Sejuani', zhName: '瑟庄妮', dmg: { 1: [55, 35, 10] }, full: { 1: makeWrPair(20000, 0.505) }, patch: { 1: makeWrPair(6000, 0.505) }, synergy: { 1: {} }, matchup: { 1: {} } },
    // Mid: 103 阿狸(T1 mage), 127 冰霜女巫(T2 mage, 计入协同后仍落后约 12 Elo), 238 劫(T3 assassin, 计入协同后仍落后 >25 Elo)
    103: { key: '103', id: 'Ahri', name: 'Ahri', zhName: '阿狸', dmg: { 2: [80, 10, 10] }, full: { 2: makeWrPair(30000, 0.535) }, patch: { 2: makeWrPair(10000, 0.535) }, synergy: { 2: {} }, matchup: { 2: {} } },
    127: { key: '127', id: 'Lissandra', name: 'Lissandra', zhName: '冰霜女巫', dmg: { 2: [90, 5, 5] }, full: { 2: makeWrPair(20000, 0.508) }, patch: { 2: makeWrPair(8000, 0.508) }, synergy: { 2: {} }, matchup: { 2: {} } },
    61: { key: '61', id: 'Orianna', name: 'Orianna', zhName: '发条魔灵', dmg: { 2: [85, 10, 5] }, full: { 2: makeWrPair(20000, 0.50) }, patch: { 2: makeWrPair(8000, 0.50) }, synergy: { 2: {} }, matchup: { 2: {} } },
    238: { key: '238', id: 'Zed', name: 'Zed', zhName: '劫', dmg: { 2: [5, 90, 5] }, full: { 2: makeWrPair(20000, 0.480) }, patch: { 2: makeWrPair(8000, 0.480) }, synergy: { 2: {} }, matchup: { 2: {} } },
    // Bot: 222 金克丝(T1), 360 沙漠玫瑰(T2)
    222: { key: '222', id: 'Jinx', name: 'Jinx', zhName: '金克丝', dmg: { 3: [10, 85, 5] }, full: { 3: makeWrPair(30000, 0.53) }, patch: { 3: makeWrPair(10000, 0.53) }, synergy: { 3: {} }, matchup: { 3: {} } },
    360: { key: '360', id: 'Samira', name: 'Samira', zhName: '沙漠玫瑰', dmg: { 3: [10, 85, 5] }, full: { 3: makeWrPair(20000, 0.512) }, patch: { 3: makeWrPair(8000, 0.512) }, synergy: { 3: {} }, matchup: { 3: {} } },
    // Support: 111 深海泰坦(T1 tank), 117 璐璐(enchanter)
    111: { key: '111', id: 'Nautilus', name: 'Nautilus', zhName: '深海泰坦', dmg: { 4: [65, 25, 10] }, full: { 4: makeWrPair(30000, 0.525) }, patch: { 4: makeWrPair(10000, 0.525) }, synergy: { 4: {} }, matchup: { 4: {} } },
    117: { key: '117', id: 'Lulu', name: 'Lulu', zhName: '璐璐', dmg: { 4: [75, 20, 5] }, full: { 4: makeWrPair(25000, 0.515) }, patch: { 4: makeWrPair(8000, 0.515) }, synergy: { 4: {} }, matchup: { 4: {} } },
  };

  // 设置强协同（双方对称写入，满足 computeDuoPair 样本与协同分）
  const setSyn = (rA, kA, rB, kB, games, expectedDeltaElo) => {
    const aStats = champs[kA].full[rA];
    const bStats = champs[kB].full[rB];
    const baseRating =
      -400 * Math.log10(1 / (aStats[0] / aStats[1]) - 1) +
      -400 * Math.log10(1 / (bStats[0] / bStats[1]) - 1);
    const wr = ratingToWinrate(baseRating + expectedDeltaElo);
    champs[kA].synergy[rA][rB] ||= {};
    champs[kB].synergy[rB][rA] ||= {};
    champs[kA].synergy[rA][rB][kB] = makeWrPair(games, wr);
    champs[kB].synergy[rB][rA][kA] = makeWrPair(games, wr);
  };

  // 冰霜女巫(127) + 李青(64) 强中野联动 (+12 Elo)
  setSyn(2, '127', 1, '64', 1200, 12);
  // 劫(238) + 李青(64) 也设置高协同（验证 T3 仍然被硬禁止跨层！）
  setSyn(2, '238', 1, '64', 1500, 20);
  // 沙漠玫瑰(360) + 深海泰坦(111) 强下路联动 (+14 Elo)
  setSyn(3, '360', 4, '111', 2000, 14);
  // 墨菲特(54) + 李青(64) + 冰霜女巫(127)
  setSyn(0, '54', 1, '64', 1000, 5);
  // 金克丝(222) + 璐璐(117)
  setSyn(3, '222', 4, '117', 1500, 8);
  // 李青(64) + 深海泰坦(111)
  setSyn(1, '64', 4, '111', 1200, 6);

  return { patchVersion: '16.24.1', champions: champs };
}

function makeSummary(primaryRole, topByRole = {}) {
  return {
    schemaVersion: 1,
    updatedAt: '2026-12-26T00:00:00Z',
    totalRankedGames: 120,
    totalRecentGames: 20,
    recentWindowLabel: '近30天',
    effective: {
      primaryRole,
      secondaryRole: null,
      primarySource: 'auto',
      secondarySource: 'none',
      lockedRoles: [],
      excludedRoles: [],
    },
    inferred: { primaryRole, secondaryRole: null, confidence: 'high', pattern: 'clear_main', patternLabel: '主位明确' },
    roles: [0, 1, 2, 3, 4].map((role) => ({
      role,
      roleLabel: ROLE_LABELS[role],
      longTerm: { games: 35, effGames: 28, winrate: 56, shrunkWinrate: 55, perfIndex: 0.25 },
      recent: { games: 10, winrate: 60, streak: 2, form: 'hot', formLabel: '手感火热' },
      strength: { score: 60, tier: 'strong', label: '较强' },
      confidence: { score: 86, level: 'high', label: '可信度高' },
      willingness: 'auto',
      competency: { status: 'ready', label: '可稳打', sampleInsufficient: false },
      topChampions: topByRole[role] || [],
    })),
    topPartyCombos: [],
  };
}

function entry(id, zhName, overrides = {}) {
  return {
    championId: id,
    zhName,
    games: 28,
    effGames: 22,
    wins: 18,
    winrate: 64,
    tag: '绝活',
    recentGames: 5,
    daysSinceLastPlay: 4,
    personalRating: 10.0,
    ...overrides,
  };
}

function makeMembers(roles, pools) {
  return roles.map((r, i) => ({
    accountId: `acc-${i}`,
    memberHash: `h-${i}`,
    label: ['甲', '乙', '丙'][i],
    summary: makeSummary(r, pools[i] || {}),
  }));
}

function makeBoard(seats, { bans = [], theirTeam = [], actionGroups = [], queueId = 420, benchEnabled = false } = {}) {
  return {
    queueId,
    benchEnabled,
    phase: 'PLANNING',
    myTeam: seats.map((s, idx) => ({
      cellId: idx,
      role: s.role,
      championId: s.championId || 0,
      pickIntent: 0,
      locked: Boolean(s.locked && s.championId > 0),
      isTrioMember: true,
      memberHash: `h-${idx}`,
    })),
    theirTeam,
    bans,
    actionGroups,
  };
}

test('v0.18.0 covers all 3 triads with one-sentence execution summary (initiator, followup, condition)', () => {
  const ds = buildSyntheticDataset();

  // 1. 上中野
  const topJgMid = computeTrioDraftPlan({
    members: makeMembers([0, 1, 2], [
      { 0: [entry(54, '墨菲特')] },
      { 1: [entry(64, '李青')] },
      { 2: [entry(103, '阿狸')] },
    ]),
    board: makeBoard(
      [{ role: 0 }, { role: 1, championId: 64, locked: true }, { role: 2 }],
      { actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]] },
    ),
    dataset: ds,
  });
  assert.equal(topJgMid.status, 'ready');
  assert.equal(topJgMid.triad.id, 'top_jg_mid');
  assert.ok(topJgMid.executionPlan.oneLiner.includes('中野先动'));
  assert.ok(topJgMid.executionPlan.oneLiner.includes('接应'));
  assert.ok(topJgMid.executionPlan.oneLiner.includes('需要'));

  // 2. 下野辅
  const jgBotSup = computeTrioDraftPlan({
    members: makeMembers([1, 3, 4], [
      { 1: [entry(64, '李青')] },
      { 3: [entry(222, '金克丝')] },
      { 4: [entry(111, '深海泰坦')] },
    ]),
    board: makeBoard(
      [{ role: 1 }, { role: 3, championId: 222, locked: true }, { role: 4 }],
      { actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]] },
    ),
    dataset: ds,
  });
  assert.equal(jgBotSup.triad.id, 'jg_bot_sup');
  assert.ok(jgBotSup.executionPlan.oneLiner.includes('野辅'));
  assert.ok(jgBotSup.executionPlan.oneLiner.includes('安全发育'));

  // 3. 中下辅
  const midBotSup = computeTrioDraftPlan({
    members: makeMembers([2, 3, 4], [
      { 2: [entry(103, '阿狸')] },
      { 3: [entry(222, '金克丝')] },
      { 4: [entry(111, '深海泰坦')] },
    ]),
    board: makeBoard(
      [{ role: 2 }, { role: 3 }, { role: 4, championId: 111, locked: true }],
      { actionGroups: [[{ type: 'pick', actorCellId: 1, isInProgress: true, completed: false, turnIdx: 2 }]] },
    ),
    dataset: ds,
  });
  assert.equal(midBotSup.triad.id, 'mid_bot_sup');
  assert.ok(midBotSup.executionPlan.oneLiner.includes('支援'));
  assert.ok(midBotSup.executionPlan.oneLiner.includes('接应'));
});

test('v0.18.0 allows bounded T2 -> T1 promotion while preserving original tier and draft winrate', () => {
  const ds = buildSyntheticDataset();
  const plan = computeTrioDraftPlan({
    members: makeMembers([0, 1, 2], [
      { 0: [entry(54, '墨菲特')] },
      { 1: [entry(64, '李青')] },
      { 2: [entry(127, '冰霜女巫', { games: 30, effGames: 24, winrate: 66, personalRating: 11 })] },
    ]),
    board: makeBoard(
      [{ role: 0 }, { role: 1, championId: 64, locked: true }, { role: 2 }],
      { actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]] },
    ),
    dataset: ds,
  });

  assert.equal(plan.pureT1Leader.championKey, '103');
  assert.equal(plan.pureT1Leader.tier, 1);
  assert.equal(plan.primary.championKey, '127');
  // 原始评级绝不被篡改为 T1
  assert.equal(plan.primary.tier, 2);
  assert.equal(plan.primary.tierLabel, 'T2');
  assert.ok(plan.primary.draftOnlyWinrate < plan.pureT1Leader.draftOnlyWinrate);
  assert.equal(plan.crossTierPromotion.promoted, true);
  assert.equal(plan.crossTierPromotion.fromTier, 2);
  assert.equal(plan.crossTierPromotion.challengedT1ChampionKey, '103');
  assert.ok(plan.crossTierPromotion.draftGapFromT1BestElo <= DEFAULT_TRIO_DRAFT_CONFIG.maxCrossTierGapElo);
  assert.ok(plan.crossTierPromotion.reason.includes('T2'));

  // 禁掉 冰霜女巫(127) 后自动重算回 T1 阿狸
  const afterBan = computeTrioDraftPlan({
    members: makeMembers([0, 1, 2], [
      { 0: [entry(54, '墨菲特')] },
      { 1: [entry(64, '李青')] },
      { 2: [entry(127, '冰霜女巫', { games: 30, effGames: 24, winrate: 66, personalRating: 11 })] },
    ]),
    board: makeBoard(
      [{ role: 0 }, { role: 1, championId: 64, locked: true }, { role: 2 }],
      { bans: [127], actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]] },
    ),
    dataset: ds,
  });
  assert.equal(afterBan.primary.championKey, '103');
  assert.equal(afterBan.crossTierPromotion, null);
});

test('v0.18.0 blocks T3+, low personal sample, stale mastery, excess gap, and low-pick T2 trap', () => {
  const ds = buildSyntheticDataset();

  // 1. T3 及以下绝对禁止跨层（即便个人 50 局 80% + 协同 +20 Elo）
  const t3Plan = computeTrioDraftPlan({
    members: makeMembers([0, 1, 2], [
      { 0: [entry(54, '墨菲特')] },
      { 1: [entry(64, '李青')] },
      { 2: [entry(238, '劫', { games: 50, effGames: 40, winrate: 80, personalRating: 12 })] },
    ]),
    board: makeBoard(
      [{ role: 0 }, { role: 1, championId: 64, locked: true }, { role: 2 }],
      { actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]] },
    ),
    dataset: ds,
  });
  assert.notEqual(t3Plan.primary.championKey, '238');
  assert.equal(t3Plan.crossTierPromotion, null);

  // 2. 个人场次不足禁止跨层
  const lowSamplePlan = computeTrioDraftPlan({
    members: makeMembers([0, 1, 2], [
      { 0: [entry(54, '墨菲特')] },
      { 1: [entry(64, '李青')] },
      { 2: [entry(127, '冰霜女巫', { games: 4, effGames: 3.5, winrate: 100, personalRating: 10 })] },
    ]),
    board: makeBoard(
      [{ role: 0 }, { role: 1, championId: 64, locked: true }, { role: 2 }],
      { actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]] },
    ),
    dataset: ds,
  });
  assert.equal(lowSamplePlan.primary.championKey, '103');
  assert.equal(lowSamplePlan.crossTierPromotion, null);

  // 3. 超过 90 天未玩禁止跨层
  const stalePlan = computeTrioDraftPlan({
    members: makeMembers([0, 1, 2], [
      { 0: [entry(54, '墨菲特')] },
      { 1: [entry(64, '李青')] },
      { 2: [entry(127, '冰霜女巫', { games: 30, effGames: 20, winrate: 66, personalRating: 10, daysSinceLastPlay: 120 })] },
    ]),
    board: makeBoard(
      [{ role: 0 }, { role: 1, championId: 64, locked: true }, { role: 2 }],
      { actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]] },
    ),
    dataset: ds,
  });
  assert.equal(stalePlan.primary.championKey, '103');
  assert.equal(stalePlan.crossTierPromotion, null);

  // 4. 分差超过 maxCrossTierGapElo 禁止跨层
  const tightGapPlan = computeTrioDraftPlan({
    members: makeMembers([0, 1, 2], [
      { 0: [entry(54, '墨菲特')] },
      { 1: [entry(64, '李青')] },
      { 2: [entry(127, '冰霜女巫', { games: 30, effGames: 24, winrate: 66, personalRating: 11 })] },
    ]),
    board: makeBoard(
      [{ role: 0 }, { role: 1, championId: 64, locked: true }, { role: 2 }],
      { actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]] },
    ),
    dataset: ds,
    config: { maxCrossTierGapElo: 3.0 },
  });
  assert.equal(tightGapPlan.primary.championKey, '103');
  assert.equal(tightGapPlan.crossTierPromotion, null);

  // 5. 低登场/冷门陷阱：即使 draftDeltaRating 高于 T1 锚点但 topTierEligible=false 落入 T2，也禁止跨层
  const lowPickRes = evaluateBoundedCrossTier([
    {
      championKey: '103',
      zhName: '阿狸',
      tier: 1,
      tierLabel: 'T1',
      topTierEligible: true,
      niche: false,
      lanePickShare: 0.08,
      draftDeltaRating: 20,
      personalEvidence: { reliable: false, score: 0, summaryText: '未知', failReasons: ['无记录'] },
      trioEvidence: { reliable: false, score: 0, summaryText: '', failReasons: [] },
    },
    {
      championKey: '999',
      zhName: '冷门陷阱',
      tier: 2,
      tierLabel: 'T2',
      topTierEligible: false,
      niche: true,
      lanePickShare: 0.005,
      draftDeltaRating: 25,
      personalEvidence: { reliable: true, score: 10, summaryText: '30局 70%', failReasons: [] },
      trioEvidence: { reliable: true, score: 12, summaryText: '强联动', failReasons: [] },
    },
  ]);
  assert.equal(lowPickRes.crossTierPromotion, null);
  assert.equal(lowPickRes.ordered[0].championKey, '103');
  assert.equal(lowPickRes.audit[0].rejectedReason, 'low_pick_protected');

  // 6. 缺少旧摘要字段时仍安全评估不报错
  const legacyEv = evaluatePersonalMasteryEvidence(
    {
      roles: [{ role: 2, confidence: { score: 80 }, topChampions: [{ championId: 127, games: 10, winrate: 62, tag: '熟练' }] }],
      effective: { excludedRoles: [] },
    },
    2,
    127,
  );
  assert.equal(legacyEv.reliable, true);
});

test('v0.18.0 distinguishes simultaneous 2-person turns from ungrouped empty slots and recomputes on lock', () => {
  const ds = buildSyntheticDataset();
  const members = makeMembers([2, 3, 4], [
    { 2: [entry(103, '阿狸')] },
    { 3: [entry(360, '沙漠玫瑰', { games: 30, effGames: 24, winrate: 66, personalRating: 11 })] },
    { 4: [entry(111, '深海泰坦', { games: 30, effGames: 24, winrate: 64, personalRating: 10 })] },
  ]);

  // 无 actionGroups 时绝不把两个空位臆测为同轮
  const ungrouped = computeTrioDraftPlan({
    members,
    board: makeBoard([{ role: 2, championId: 103, locked: true }, { role: 3 }, { role: 4 }]),
    dataset: ds,
  });
  assert.equal(ungrouped.turnMode, 'solo');

  // actionGroups 明确把下路与辅助放进同一 pick 组 -> 双人同轮
  const pairTurn = computeTrioDraftPlan({
    members,
    board: makeBoard(
      [{ role: 2, championId: 103, locked: true }, { role: 3 }, { role: 4 }],
      {
        actionGroups: [[
          { type: 'pick', actorCellId: 1, isInProgress: true, completed: false, turnIdx: 3 },
          { type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 3 },
        ]],
      },
    ),
    dataset: ds,
  });
  assert.equal(pairTurn.turnMode, 'simultaneous_pair');
  assert.equal(pairTurn.simultaneousPair.sides.length, 2);

  // 其中一人（辅助）锁了深海泰坦后，立即切换回单人推荐并重算
  const afterOneLock = computeTrioDraftPlan({
    members,
    board: makeBoard(
      [{ role: 2, championId: 103, locked: true }, { role: 3 }, { role: 4, championId: 111, locked: true }],
      {
        actionGroups: [[
          { type: 'pick', actorCellId: 1, isInProgress: true, completed: false, turnIdx: 3 },
          { type: 'pick', actorCellId: 2, isInProgress: false, completed: true, turnIdx: 3 },
        ]],
      },
    ),
    dataset: ds,
  });
  assert.equal(afterOneLock.turnMode, 'solo');
  assert.equal(afterOneLock.activeSeats[0].role, 3);
  assert.equal(afterOneLock.primary.championKey, '360');

  // 三人全锁 -> complete + 最终执行思路
  const done = computeTrioDraftPlan({
    members,
    board: makeBoard([
      { role: 2, championId: 103, locked: true },
      { role: 3, championId: 360, locked: true },
      { role: 4, championId: 111, locked: true },
    ]),
    dataset: ds,
  });
  assert.equal(done.status, 'complete');
  assert.equal(done.turnMode, 'complete');
  assert.ok(done.executionPlan.oneLiner.includes('沙漠玫瑰'));
});

test('v0.18.0 syncs canonical teamPlan.trioDraft identically across 3 PCs over blind relay', async () => {
  const ds = buildSyntheticDataset();
  const observed = [];
  const relay = createSquadRelayServer({ port: 0, host: '127.0.0.1', onEnvelope: (e) => observed.push(e) });
  const { url: relayUrl } = await relay.start();

  const dirs = [0, 1, 2].map((i) => fs.mkdtempSync(path.join(os.tmpdir(), `rift-v018-sync-${i}-`)));
  const hashes = ['a', 'b', 'c'].map((x) => hashPuuid(`puuid-v018-${x}`));
  const accs = hashes.map((h) => `TENCENT_NJ100:${h}`);
  const partyId = 'trio-v018-party';

  const mgrs = dirs.map((d) => createSquadManager({ cacheDir: d, getDataset: () => ds }));
  const waitFor = async (fn, ms = 4000) => {
    const start = Date.now();
    while (Date.now() - start < ms) {
      if (fn()) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  };
  const pairTwo = async (m1, a1, m2, a2) => {
    assert.ok(await waitFor(() => Boolean(m1.getPublicState().peers.find((p) => p.accountId === a2)?.pairingCode)));
    const code = m1.getPublicState().peers.find((p) => p.accountId === a2).pairingCode;
    m1.confirmPair(a2, code);
    m2.confirmPair(a1, code);
    assert.ok(await waitFor(() => m1.getPublicState().peers.find((p) => p.accountId === a2)?.status === 'trusted' && m2.getPublicState().peers.find((p) => p.accountId === a1)?.status === 'trusted'));
  };

  try {
    const pools = [
      { 0: [entry(54, '墨菲特')] },
      { 1: [entry(64, '李青')] },
      { 2: [entry(127, '冰霜女巫', { games: 30, effGames: 24, winrate: 66, personalRating: 11 })] },
    ];
    for (let i = 0; i < 3; i++) {
      mgrs[i].updateConfig({ enabled: true, relayUrl, displayLabel: ['甲', '乙', '丙'][i] });
      mgrs[i].setAccount({ accountKey: accs[i], memberHash: hashes[i], sgpServerId: 'TENCENT_NJ100' });
      mgrs[i].updateLocalSummary(makeSummary(i, pools[i]));
      mgrs[i].updateLocalRoom({ inLobby: true, partyId, memberHashes: hashes });
    }
    await pairTwo(mgrs[0], accs[0], mgrs[1], accs[1]);
    await pairTwo(mgrs[0], accs[0], mgrs[2], accs[2]);
    await pairTwo(mgrs[1], accs[1], mgrs[2], accs[2]);

    const bpSeats = { [hashes[0]]: 0, [hashes[1]]: 1, [hashes[2]]: 2 };
    const bpBoard = {
      queueId: 420,
      benchEnabled: false,
      phase: 'PLANNING',
      myTeam: [
        { cellId: 0, role: 0, championId: 0, locked: false, isTrioMember: true, memberHash: hashes[0] },
        { cellId: 1, role: 1, championId: 64, locked: true, isTrioMember: true, memberHash: hashes[1] },
        { cellId: 2, role: 2, championId: 0, locked: false, isTrioMember: true, memberHash: hashes[2] },
      ],
      theirTeam: [],
      bans: [],
      actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]],
    };
    for (const m of mgrs) {
      m.updateLocalRoom({
        inLobby: false,
        inChampSelect: true,
        queueId: 420,
        benchEnabled: false,
        partyId,
        memberHashes: hashes,
        bpSeatsByMemberHash: bpSeats,
        bpBoard,
        boardDigest: 'v018-b1',
      });
    }

    assert.ok(
      await waitFor(() => mgrs.every((m) => m.getPublicState().teamPlan?.trioDraft?.status === 'ready')),
      'All 3 PCs should receive synchronized teamPlan.trioDraft',
    );
    const td0 = mgrs[0].getPublicState().teamPlan.trioDraft;
    const td1 = mgrs[1].getPublicState().teamPlan.trioDraft;
    const td2 = mgrs[2].getPublicState().teamPlan.trioDraft;
    assert.equal(td0.primary.championKey, '127');
    assert.equal(td0.primary.tier, 2);
    assert.deepEqual(td0, td1);
    assert.deepEqual(td1, td2);

    // 确认线上报文不含明文摘要/英雄推荐/puuid
    const wire = JSON.stringify(observed);
    assert.equal(wire.includes('puuid-v018-'), false);
    assert.equal(wire.includes('冰霜女巫'), false);
  } finally {
    mgrs.forEach((m) => m.dispose());
    await relay.stop();
    dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
  }
});

test('v0.18.0 real dataset trio replay benchmark passes all cross-tier guardrails', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')), '..');
  const ds = loadCachedDataset(path.join(root, 'cache'), path.join(root, 'data'));
  if (!ds?.champions) return;
  const rep = runTrioReplayBenchmark({ dataset: ds });
  assert.ok(rep.scenarioCount >= 12);
  assert.equal(rep.violations.total, 0);
});
