import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { computeRecommendations, createServer, recommendDraftTurn } from '../src/server.mjs';
import {
  computeBlindRisk, computeIntraTierAuxScore, getLaneOpponentShares, getOpenLaneProbability, rankCandidatesWithTiers,
} from '../src/lib/draft-engine.mjs';
import { runPartyReplay } from '../src/lib/draft-replay.mjs';
import {
  buildRolePool, getTrustedPool, scoreFuturePairing, scorePoolFamiliarity,
} from '../src/lib/party-pool.mjs';
import { extractCompactTeammateRecords, hashPuuid } from '../src/lib/sgp.mjs';

const NOW = Date.UTC(2026, 11, 24);
const DAY = 86400000;
const FRIEND = 'aaaaaaaaaaaa';

function game(i, { c = 10, r = 2, h = FRIEND, days = 1, win = true, ...rest } = {}) {
  return {
    gameId: 1000 + i, queueId: 420, gameCreation: NOW - days * DAY - i * 1000, gameVersion: '16.24.1',
    role: 1, championId: 1, win, allies: [{ h, c, r }], ...rest,
  };
}

// 打野 1/2 强度相同；中单 10/11 为队友英雄；1 配 10 很强，2 配 10 与 11 都不错
function dataset() {
  const champions = {};
  const add = (key, role, wins = 5000, games = 10000) => {
    const full = { [role]: [wins, games] };
    champions[key] = { key: String(key), zhName: `英雄${key}`, full, patch: full };
  };
  add(1, 1); add(2, 1); add(3, 1); add(4, 1);
  add(10, 2); add(11, 2); add(12, 2);
  const link = (a, ra, b, rb, wins) => {
    ((((champions[a].synergy ??= {})[ra] ??= {})[rb] ??= {}))[b] = [wins, 1000];
    ((((champions[b].synergy ??= {})[rb] ??= {})[ra] ??= {}))[a] = [wins, 1000];
  };
  link(1, 1, 10, 2, 600);
  link(1, 1, 11, 2, 400);
  link(2, 1, 10, 2, 570);
  link(2, 1, 11, 2, 570);
  return { champions, patchVersion: '16.24.1' };
}

test('英雄池只统计该成员该分路的排位，重开和其他队列不计', () => {
  const matches = [
    ...Array.from({ length: 12 }, (_, i) => game(i)),
    game(20, { r: 4, c: 77 }),
    game(21, { h: 'bbbbbbbbbbbb', c: 88 }),
    game(22, { c: 99, remake: true }),
    game(23, { c: 99, queueId: 450 }),
    game(24, { c: 11, win: false }),
  ];
  const pool = buildRolePool({ matches, memberHash: FRIEND, role: 2, nowMs: NOW });
  assert.equal(pool.sampleGames, 13);
  assert.deepEqual(pool.champions.map((c) => [c.championId, c.games, c.wins]), [[10, 12, 12], [11, 1, 0]]);
  // 样本充足时，只玩过一局的英雄不进入可信池
  assert.deepEqual(getTrustedPool(pool).map((c) => c.championId), [10]);
  assert.equal(JSON.stringify(pool).includes(FRIEND), false);
});

test('共同对局与近 20 局合并时同一局只计一次，近期对局权重更高', () => {
  const matches = [game(1, { days: 200 }), game(2, { days: 200 }), game(3, { days: 200 }), game(4)];
  const recentRecords = [
    { gameId: 1004, gameCreation: matches[3].gameCreation, championId: 10, role: 2, win: true },
    // LCU 兜底记录可能没有 gameId，按开局时间去重
    { gameCreation: matches[2].gameCreation, championId: 10, role: 2, win: true },
    { gameId: 5001, gameCreation: NOW - DAY, championId: 11, role: 2, win: true },
    { gameId: 5002, gameCreation: NOW - DAY, championId: 11, role: 2, win: false },
    { gameId: 5003, gameCreation: NOW - DAY, championId: 12, role: 3, win: true },
  ];
  const pool = buildRolePool({ matches, memberHash: FRIEND, recentRecords, role: 2, nowMs: NOW });
  assert.equal(pool.sharedGames, 4);
  assert.equal(pool.recentGames, 2);
  assert.equal(pool.sampleGames, 6);
  assert.equal(pool.champions[0].championId, 11, '近期 2 局应排在半年多前的 3 局之前');
  const records = extractCompactTeammateRecords([{ json: {
    gameId: 42, gameCreation: 1, gameDuration: 1800, participants: [{ puuid: 'p', teamId: 100, championId: 10, teamPosition: 'MIDDLE', win: true }],
  } }], 'p');
  assert.equal(records[0].gameId, 42);
});

test('未知分路或无样本返回空池，不推断队友不会玩', () => {
  assert.equal(buildRolePool({ matches: [game(1)], memberHash: FRIEND, role: null }).sampleGames, 0);
  assert.equal(scorePoolFamiliarity(null, 10), null);
  const small = buildRolePool({ matches: [game(1)], memberHash: FRIEND, role: 2, nowMs: NOW });
  const unseen = scorePoolFamiliarity(small, 11);
  assert.deepEqual([unseen.rating, unseen.known, unseen.tag], [0, false, '熟练度未知']);
  const big = buildRolePool({ matches: Array.from({ length: 30 }, (_, i) => game(i)), memberHash: FRIEND, role: 2, nowMs: NOW });
  assert.ok(scorePoolFamiliarity(big, 11).rating < 0);
  assert.equal(scorePoolFamiliarity(big, 10).tag, '队友常用');
  assert.ok(scorePoolFamiliarity(big, 10).rating > 5);
});

test('后续搭配兼顾最佳与次佳，最佳被禁后重算，无英雄池不加分', () => {
  const ds = dataset();
  const matches = Array.from({ length: 20 }, (_, i) => game(i, { c: i % 2 ? 10 : 11 }));
  const partners = [{ role: 2, pool: buildRolePool({ matches, memberHash: FRIEND, role: 2, nowMs: NOW }) }];
  const score = (key, unavailable = new Set()) =>
    scoreFuturePairing({ dataset: ds, role: 1, candidateKey: key, partners, unavailable, priorGames: 1000 });
  assert.equal(score('1').partners[0].best.championKey, '10');
  assert.ok(score('2').rating > score('1').rating, '两个搭档都合适应优于只有一个合适');
  assert.ok(score('1', new Set(['10'])).rating < 0, '唯一好搭档被禁后不应再加分');
  assert.ok(score('2', new Set(['10'])).rating > 0);
  assert.equal(score('10').partners[0].best.championKey, '11', '候选自身占用的英雄须移出队友池');
  assert.deepEqual(scoreFuturePairing({ dataset: ds, role: 1, candidateKey: '1', partners: [{ role: 2, pool: null }] }).partners, []);
});

test('盲选风险按出场率累计净劣势，优势对位只计入总场次', () => {
  const ds = dataset();
  ds.champions[1].matchup = { 1: { 1: { 3: [300, 1000], 4: [700, 1000], 2: [500, 1000] } } };
  ds.champions[3].matchup = { 1: { 1: { 1: [700, 1000] } } };
  ds.champions[4].matchup = { 1: { 1: { 1: [300, 1000] } } };
  ds.champions[2].matchup = { 1: { 1: { 1: [500, 1000] } } };
  const risk = (over = {}) => computeBlindRisk(ds, {
    role: 1, candidateKey: '1', priorGames: 1000,
    opponents: [{ key: '3', share: 0.5 }, { key: '4', share: 0.3 }, { key: '2', share: 0.2 }], ...over,
  });
  const r = risk();
  assert.equal(r.known, true);
  assert.deepEqual(r.threats.map((t) => t.championKey), ['3']);
  assert.ok(Math.abs(r.expectedLoss - -r.threats[0].rating * 0.5) < 1e-9);
  // 热门克制比同等克制的冷门英雄影响更大
  assert.ok(risk({ opponents: [{ key: '3', share: 0.1 }, { key: '4', share: 0.9 }] }).expectedLoss < r.expectedLoss);
  assert.ok(Math.abs(risk({ openProbability: 0.4 }).rating - r.rating * 0.4) < 1e-9);
  const none = risk({ opponents: [{ key: '99', share: 1 }] });
  assert.deepEqual([none.known, none.rating], [false, 0]);
});

test('对手分路未定概率来自摇摆组合，禁选英雄不参与估计', () => {
  const comps = [{ comp: new Map([[1, '3']]), weight: 0.6 }, { comp: new Map([[2, '3']]), weight: 0.4 }];
  assert.ok(Math.abs(getOpenLaneProbability(1, comps) - 0.4) < 1e-9);
  assert.equal(getOpenLaneProbability(1, []), 1);
  assert.equal(getOpenLaneProbability(1, [{ comp: new Map([[1, '3']]), weight: 1 }]), 0);
  const shares = getLaneOpponentShares(dataset(), 1, { unavailable: new Set(['3']) });
  assert.deepEqual(shares.map((s) => s.key).sort(), ['1', '2', '4']);
  assert.ok(Math.abs(shares.reduce((s, x) => s + x.share, 0) - 1) < 1e-9);
});

test('盲选与后续搭配分别限幅，并计入层内辅助总上限', () => {
  const only = computeIntraTierAuxScore({ blindRiskRating: -50, futureRating: 0 });
  assert.equal(only.breakdown.blindRisk, -5);
  assert.equal(computeIntraTierAuxScore({ blindRiskRating: 50 }).breakdown.blindRisk, 0);
  assert.equal(computeIntraTierAuxScore({ futureRating: 50 }).breakdown.future, 5);
  assert.equal(computeIntraTierAuxScore({ futureRating: -50 }).breakdown.future, -2);
  const all = computeIntraTierAuxScore({ personalRating: 30, damageBalanceRating: 15, partyRating: 15, futureRating: 50 });
  assert.equal(all.auxiliaryRating, 12);
  assert.ok(Math.abs(Object.values(all.breakdown).reduce((s, v) => s + v, 0) - 12) < 1e-9);
});

test('推荐接口：后续搭配改变层内顺序但不改变分层与胜率，关闭开黑协同后失效', () => {
  const ds = dataset();
  const matches = Array.from({ length: 30 }, (_, i) => game(i, { c: i % 2 ? 10 : 11, championId: 4, role: 0 }));
  const pool = buildRolePool({ matches, memberHash: FRIEND, role: 2, nowMs: NOW });
  const run = (request = {}, member = {}) => computeRecommendations({
    dataset: ds, matches: [], nowMs: NOW,
    partyMembers: [{ hash: FRIEND, role: 2, championKey: null, locked: false, pool, ...member }],
    request: { mode: 'live', myRole: 1, ...request },
  });
  const on = run();
  const off = run({ enablePartySynergy: false });
  assert.equal(on.recommendations[0].championKey, '2');
  assert.ok(on.recommendations[0].auxiliaryBreakdown.future > 0);
  assert.ok(off.recommendations.every((r) => r.futurePairing === null && r.auxiliaryBreakdown.future === 0));
  for (const r of on.recommendations) {
    const o = off.recommendations.find((x) => x.championKey === r.championKey);
    assert.deepEqual([r.tier, r.draftOnlyWinrate, r.predictedWinrate], [o.tier, o.draftOnlyWinrate, o.predictedWinrate]);
  }
  // 队友已选后由实际协同计分，不再预估
  const picked = run({ myTeam: [{ role: 2, championId: 10, locked: true }] }, { championKey: '10', locked: true });
  assert.ok(picked.recommendations.every((r) => r.futurePairing === null));
  assert.equal(JSON.stringify(on).includes(FRIEND), false);
});

test('推荐接口：对手分路确定后停止估计盲选风险，可单独关闭', () => {
  const run = (request) => computeRecommendations({ dataset: dataset(), nowMs: NOW, request: { mode: 'sim', myRole: 1, ...request } });
  assert.ok(run({}).recommendations.every((r) => r.blindRisk));
  assert.ok(run({ theirTeam: [{ role: 1, championId: 3, locked: true }] }).recommendations.every((r) => r.blindRisk === null));
  assert.ok(run({ enableBlindRisk: false }).recommendations.every((r) => r.blindRisk === null));
});

test('轮到队友时使用其本人英雄池，并考虑尚未选人的本人英雄池', () => {
  const ds = dataset();
  const matches = Array.from({ length: 24 }, (_, i) => game(i, { c: 11, championId: 2, role: 1 }));
  const pool = buildRolePool({ matches, memberHash: FRIEND, role: 2, nowMs: NOW });
  const session = {
    inChampSelect: true, bans: [], theirTeam: [],
    myTeam: [
      { cellId: 0, role: 1, isSelf: true, championId: 0, locked: false },
      { cellId: 1, role: 2, isPartyMember: true, championId: 0, locked: false },
    ],
    actionGroups: [[{ actorCellId: 1, type: 'pick', isInProgress: true }], [{ actorCellId: 0, type: 'pick' }]],
  };
  const res = recommendDraftTurn({
    dataset: ds, matches, nowMs: NOW,
    partyMembers: [{ cellId: 1, hash: FRIEND, role: 2, championKey: null, locked: false, pool }],
    request: { mode: 'live', myRole: 1 },
  }, session);
  assert.equal(res.turn.teammate, true);
  assert.equal(res.myRole, 2);
  const top = res.recommendations[0];
  assert.equal(top.championKey, '11');
  assert.equal(top.personal.displayTag, '队友常用');
  assert.deepEqual([top.teammateFamiliarity.games, top.teammateFamiliarity.sampleGames], [24, 24]);
  assert.equal(top.futurePairing[0].isSelf, true);
  assert.equal(top.futurePairing[0].best.championKey, '2');
  assert.equal(res.partySummary.premadeCount, 0, '本人不应计入开黑队友人数');
});

test('实机状态：英雄池来自全部共同对局，且不泄露 puuid 或短哈希', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v12-'));
  const hash = hashPuuid('friend-puuid');
  const now = Date.now();
  const matches = Array.from({ length: 40 }, (_, i) => ({ ...game(i, { h: hash, c: i % 4 ? 10 : 11 }), gameCreation: now - (i + 1) * DAY }));
  const app = createServer({
    port: 0, cacheDir: tmp, seedDir: tmp, logDir: tmp, autoConnect: false,
    lcuHooks: {
      discoverClient: async () => ({ found: true, method: 'mock', port: 1, token: 'tok' }),
      getCurrentSummoner: async () => ({ ok: true, puuid: 'self-puuid', summonerLevel: 1 }),
      getEntitlementsToken: async () => ({ ok: true, accessToken: 'jwt', expMs: now + 3600_000, jwtMeta: {} }),
      resolveRegionAndPlatform: async () => ({ region: 'TENCENT', rsoPlatformId: 'NJ100', sgpServerId: 'TENCENT_NJ100' }),
      getChampionMastery: async () => ({ ok: true, masteryMap: new Map() }),
      getSgpBaseUrl: () => 'https://127.0.0.1:1',
      syncSgpMatches: async () => ({ matches, totalCount: 40, syncedAt: new Date().toISOString() }),
      getLcuRecentMatches: async () => ({ ok: true, matches: [] }),
      getGameflowPhase: async () => ({ ok: true, phase: 'ChampSelect' }),
      getLobbyMembers: async () => ({ ok: true, inLobby: true, memberPuuids: ['self-puuid', 'friend-puuid'] }),
      getChampSelectSession: async () => ({ ok: true, status: 200, session: {
        inChampSelect: true, queueId: 440, localCellId: 0, localRole: 1, theirTeam: [], bans: [], actionGroups: [],
        myTeam: [
          { cellId: 0, role: 1, championId: 0, pickIntent: 0, locked: false, isSelf: true, isAnonymous: false, _puuid: 'self-puuid' },
          { cellId: 1, role: 2, championId: 0, pickIntent: 0, locked: false, isSelf: false, isAnonymous: false, _puuid: 'friend-puuid' },
          { cellId: 2, role: 3, championId: 0, pickIntent: 0, locked: false, isSelf: false, isAnonymous: true, _puuid: null },
        ],
      } }),
    },
  });
  try {
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    app.state.dataset = dataset();
    await app.tickOnce();
    await new Promise((r) => setTimeout(r, 20));
    await app.tickOnce();
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const text = await (await fetch(`${base}/api/state`)).text();
    const data = JSON.parse(text);
    const pool = data.teammatesByCellId[1].rolePool;
    assert.equal(pool.sampleGames, 40);
    assert.deepEqual(pool.champions.map((c) => [c.championId, c.games]), [[10, 30], [11, 10]]);
    assert.equal(data.teammatesByCellId[2].rolePool, null);
    const recText = await (await fetch(`${base}/api/recommend`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'live', myRole: 1, dataSource: 'global', banScope: 'global' }),
    })).text();
    const rec = JSON.parse(recText);
    assert.equal(rec.recommendations[0].futurePairing[0].sampleGames, 40);
    assert.equal(rec.banContext.teammatePoolsUsed, 1);
    for (const secret of ['friend-puuid', 'self-puuid', hash]) {
      assert.equal(text.includes(secret), false);
      assert.equal(recText.includes(secret), false);
    }
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('开黑回放按时间截断既往战绩，层间零违规', () => {
  const matches = Array.from({ length: 40 }, (_, i) => game(i, { days: i + 1, c: i % 2 ? 10 : 11, opponentChampionId: 3 }));
  const report = runPartyReplay({ dataset: dataset(), matches, minPriorGames: 10 });
  assert.equal(report.pool.samples, 30);
  assert.equal(report.pool.hitRate, 1);
  assert.equal(report.blindRisk.crossTierViolations + report.futurePairing.crossTierViolations, 0);
  // 首次出现的英雄不能被当局自身数据命中
  const leak = runPartyReplay({ dataset: dataset(), matches: [game(0, { c: 12 }), ...matches.slice(1)], minPriorGames: 10, maxGames: 1 });
  assert.deepEqual([leak.pool.samples, leak.pool.hitRate], [1, 0]);
});

// —— 预测胜率不受盲选风险与后续搭配影响 ——
// 以各项限幅后的实际贡献（Elo）构造输入
const auxOf = ({ personal = 0, damage = 0, party = 0, blind = 0, future = 0 }, config) => computeIntraTierAuxScore({
  personalRating: personal / 0.5, damageBalanceRating: damage / 0.6, partyRating: party / 0.6,
  blindRiskRating: blind / 0.75, futureRating: future / 0.35, config,
});
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg || ''} ${a} ≠ ${b}`);

test('预测辅助分在共用上限缩放前独立计算：正负触顶与正负混合', () => {
  const cases = [
    // [贡献, 预测辅助分, 层内辅助分]
    [{ personal: 8, damage: 3, future: 5 }, 11, 12],
    [{ personal: 8, damage: 3 }, 11, 11],
    [{ personal: 9, damage: 6, party: 6, future: 5 }, 12, 12],
    [{ personal: -7, damage: -3, blind: -5 }, -10, -12],
    [{ personal: -9, damage: -4, party: -4, blind: -5, future: -2 }, -12, -12],
    [{ personal: 9, damage: 5, blind: -5 }, 12, 9],
    [{ personal: 9, damage: -4, party: 6, blind: -5, future: 5 }, 11, 11],
    [{ personal: -9, party: 2, future: 5 }, -7, -2],
    [{ blind: -5, future: 5 }, 0, 0],
  ];
  for (const [input, prediction, ranking] of cases) {
    const r = auxOf(input);
    near(r.predictionAuxiliaryRating, prediction, JSON.stringify(input));
    near(r.auxiliaryRating, ranking, JSON.stringify(input));
    near(Object.values(r.breakdown).reduce((s, v) => s + v, 0), ranking, '分项之和');
    // 任意组合的盲选风险与后续搭配都不改变预测辅助分
    for (const blind of [0, -2, -5]) {
      for (const future of [-2, 0, 3, 5]) near(auxOf({ ...input, blind, future }).predictionAuxiliaryRating, prediction);
    }
  }
  assert.equal(auxOf({ personal: 8, future: 5 }, { auxCapElo: 0 }).predictionAuxiliaryRating, 0);
  const [ranked] = rankCandidatesWithTiers([{ championKey: '1', draftDeltaRating: 0, rawPersonalRating: 16, rawDamageBalanceRating: 5, rawFutureRating: 100 }]);
  near(ranked.predictionAuxiliaryRating, 11);
  near(ranked.auxiliaryRating, 12);
});

test('推荐接口：辅助分触顶时开关盲选风险与后续搭配，分层与两种胜率完全不变', () => {
  const ds = dataset();
  // 1/2 为 AP，3/4 为 AD；队友全 AD，因此 1/2 补伤害、3/4 加剧失衡
  for (const [key, c] of Object.entries(ds.champions)) c.dmg = { [key < 10 ? 1 : 2]: ['1', '2'].includes(key) ? [90, 10, 0] : [5, 95, 0] };
  for (const [key, role] of [[20, 0], [21, 3], [22, 4]]) {
    const full = { [role]: [5000, 10000] };
    ds.champions[key] = { key: String(key), zhName: `英雄${key}`, full, patch: full, dmg: { [role]: [5, 95, 0] } };
  }
  // 3 被 1/2 严重克制；1/2 与队友 10 协同极高
  ds.champions[3].matchup = { 1: { 1: { 1: [200, 1000], 2: [200, 1000], 4: [200, 1000] } } };
  for (const a of [1, 2]) ds.champions[a].synergy[1][2][10] = ds.champions[10].synergy[2][1][a] = [700, 1000];
  const familiar = buildRolePool({ matches: Array.from({ length: 40 }, (_, i) => game(i, { r: 1, c: 1 })), memberHash: FRIEND, role: 1, nowMs: NOW });
  const pool = buildRolePool({ matches: Array.from({ length: 40 }, (_, i) => game(i)), memberHash: FRIEND, role: 2, nowMs: NOW });
  const run = ({ blind, future, ...request }) => computeRecommendations({
    dataset: ds, nowMs: NOW, targetPool: familiar,
    partyMembers: [{ hash: 'cccccccccccc', role: 2, championKey: null, locked: false, pool: future ? pool : null }],
    request: {
      mode: 'live', myRole: 1, enableBlindRisk: blind, ...request,
      myTeam: [[0, 20], [3, 21], [4, 22]].map(([role, championId]) => ({ role, championId, locked: true })),
    },
  }).recommendations;
  const sum = (r) => Object.values(r.auxiliaryBreakdown).reduce((s, v) => s + v, 0);
  // 默认上限下正负两侧都确实触顶，否则本测试没有意义
  const full = run({ blind: true, future: true });
  assert.ok(Math.abs(sum(full.find((r) => r.championKey === '1')) - 12) < 0.05);
  assert.ok(Math.abs(sum(full.find((r) => r.championKey === '3')) + 12) < 0.05);
  for (const extra of [{}, { auxCapElo: 3 }]) {
    const base = run({ blind: false, future: false, ...extra });
    assert.ok(base.length >= 4);
    for (const [blind, future] of [[true, false], [false, true], [true, true]]) {
      const on = run({ blind, future, ...extra });
      assert.equal(on.length, base.length);
      assert.ok(on.every((r, i) => i === 0 || r.tier >= on[i - 1].tier));
      for (const r of on) {
        const o = base.find((x) => x.championKey === r.championKey);
        for (const f of ['tier', 'draftDeltaRating', 'fullDraftRating', 'draftOnlyWinrate', 'predictedWinrate']) {
          assert.equal(r[f], o[f], `${f} 英雄${r.championKey} 盲选=${blind} 搭配=${future}`);
        }
      }
    }
  }
});

// —— 同一局判重 ——
const recentGame = (over = {}) => ({ gameId: 9001, gameCreation: NOW - 5 * DAY, gameVersion: '16.24.1', championId: 10, role: 2, win: true, ...over });
const poolOf = (matches, recentRecords, role = 2) => buildRolePool({ matches, recentRecords, memberHash: FRIEND, role, currentPatch: '16.24.1', nowMs: NOW });
const counts = (p) => [p.sampleGames, p.sharedGames, p.recentGames];

test('判重：每个来源内部的重复记录只计一次，场次、胜场与权重一致', () => {
  const shared = poolOf([game(1), game(1), { ...game(1), gameId: '1001' }], []);
  assert.deepEqual(counts(shared), [1, 1, 0]);
  const recent = poolOf([], [recentGame(), recentGame(), recentGame({ gameId: '9001' })]);
  assert.deepEqual(counts(recent), [1, 0, 1]);
  const once = poolOf([], [recentGame()]);
  assert.deepEqual(recent, once, '重复传入不应改变任何统计');
  assert.deepEqual([recent.champions[0].games, recent.champions[0].wins], [1, 1]);
  near(recent.effGames, Math.pow(0.5, 5 / 90));
});

test('判重：跨来源重复只计入共同对局，不同有效 gameId 不会因开局时间相同被合并', () => {
  const m = game(1);
  const same = recentGame({ gameId: m.gameId, gameCreation: m.gameCreation });
  assert.deepEqual(counts(poolOf([m, m], [same, same, recentGame()])), [2, 1, 1]);
  const t = NOW - 3 * DAY;
  const sameTime = [recentGame({ gameId: 1, gameCreation: t }), recentGame({ gameId: 2, gameCreation: t, win: false })];
  assert.deepEqual(counts(poolOf([], sameTime)), [2, 0, 2]);
  assert.deepEqual(counts(poolOf([{ ...game(3), gameId: 3, gameCreation: t }], sameTime)), [3, 1, 2]);
});

test('判重：缺少或无效 gameId 时按开局时间判断，两者都缺失时不合并', () => {
  const t = NOW - 3 * DAY;
  for (const gameId of [undefined, null, 0, -1, NaN, 'x']) {
    const noId = recentGame({ gameId, gameCreation: t });
    assert.deepEqual(counts(poolOf([], [noId, { ...noId }])), [1, 0, 1], String(gameId));
    assert.deepEqual(counts(poolOf([{ ...game(1), gameCreation: t }], [noId])), [1, 1, 0]);
    // 缺 gameId 的共同对局与带 gameId 的近期记录是同一局；同时间的另一局仍独立
    const shared = { ...game(1), gameId, gameCreation: t };
    assert.deepEqual(counts(poolOf([shared], [recentGame({ gameId: 7, gameCreation: t })])), [1, 1, 0]);
    assert.deepEqual(counts(poolOf([shared], [7, 8, 7].map((id) => recentGame({ gameId: id, gameCreation: t })))), [2, 1, 1]);
  }
  const unknown = recentGame({ gameId: 0, gameCreation: 0 });
  assert.equal(poolOf([], [unknown, { ...unknown }]).sampleGames, 2);
});

test('判重：分路不一致时以共同对局为准，同一来源内以完整记录为准', () => {
  const m = game(1, { r: 3 });
  const conflict = recentGame({ gameId: m.gameId, gameCreation: m.gameCreation, role: 2 });
  assert.equal(poolOf([m], [conflict], 2).sampleGames, 0);
  assert.deepEqual(counts(poolOf([m], [conflict], 3)), [1, 1, 0]);
  // 近期记录自相矛盾：只归入先出现的分路，不会在两个分路各计一次
  const pair = [recentGame({ role: 2 }), recentGame({ role: 3 })];
  assert.deepEqual([poolOf([], pair, 2).sampleGames, poolOf([], pair, 3).sampleGames], [1, 0]);
  // 缺少分路或英雄的记录不会挡住同一局的完整记录
  assert.equal(poolOf([], [recentGame({ role: -1 }), recentGame()]).sampleGames, 1);
  assert.equal(poolOf([], [recentGame({ championId: 0 }), recentGame()]).sampleGames, 1);
  assert.equal(poolOf([game(1, { r: -1 }), game(1)], []).sampleGames, 1);
});

// —— 近期战绩版本 ——
test('近期战绩保留版本信息，跨大版本衰减对 SGP、LCU 与共同对局一致', () => {
  const sgp = (gameVersion) => extractCompactTeammateRecords([{ json: {
    gameId: 1, gameCreation: NOW - 10 * DAY, gameDuration: 1800, gameVersion,
    participants: [{ puuid: 'friend-puuid', summonerName: '某人', teamId: 100, championId: 10, teamPosition: 'MIDDLE', win: true }],
  } }], 'friend-puuid', 'sgp');
  const lcu = (gameVersion) => extractCompactTeammateRecords([{
    gameId: 1, gameCreation: NOW - 10 * DAY, gameDuration: 1800, gameVersion,
    participantIdentities: [{ player: { puuid: 'friend-puuid', summonerName: '某人' } }],
    participants: [{ championId: 10, stats: { win: true }, timeline: { lane: 'MIDDLE', role: 'SOLO' } }],
  }], 'friend-puuid', 'lcu');
  const base = Math.pow(0.5, 10 / 90);
  const cases = [
    ['16.24.1', '16.24.1', 1], ['16.1.500.1234', '16.1.500.1234', 1],
    ['15.24.1', '15.24.1', 0.75],
    [undefined, null, 1], [null, null, 1], ['', null, 1], ['  ', null, 1], [16.24, null, 1], [{}, null, 1],
    ['unknown', 'unknown', 1], ['v15.1', 'v15.1', 1], ['.15', '.15', 1],
  ];
  for (const [input, stored, factor] of cases) {
    for (const [source, extract] of [['sgp', sgp], ['lcu', lcu]]) {
      const records = extract(input);
      assert.equal(records.length, 1);
      assert.equal(records[0].gameVersion, stored, `${source} ${String(input)}`);
      near(poolOf([], records).effGames, base * factor, `${source} ${String(input)}`);
      const text = JSON.stringify(records);
      assert.equal(text.includes('friend-puuid') || text.includes('某人'), false);
    }
    near(poolOf([{ ...game(1), gameCreation: NOW - 10 * DAY, gameVersion: input }], []).effGames, base * factor, '共同对局');
  }
  // 升级前已在内存中的精简记录没有 gameVersion 字段
  const { gameVersion, ...old } = sgp('15.24.1')[0];
  near(poolOf([], extractCompactTeammateRecords([old], null, 'compact')).effGames, base);
});

// —— 回放口径 ——
test('开黑回放等长对照：同一批样本、相同名单长度，旧字段保持不变', () => {
  // 队友在中单轮换 7 名英雄；最近 20 局改打下路，因此共同对局基线与分路池名单不同
  const ds = dataset();
  const mid = Array.from({ length: 70 }, (_, i) => game(100 + i, { days: 40 + i, c: 30 + (i % 7) }));
  const bot = Array.from({ length: 20 }, (_, i) => game(i, { days: 5 + i, c: 50 + (i % 7), r: 3 }));
  const run = (c, extra = []) => runPartyReplay({ dataset: ds, matches: [game(999, { days: 1, c }), ...bot, ...mid, ...extra], maxGames: 1 }).pool;
  const sizes = (p) => p.equalSize.map((r) => [r.size, r.samples, r.rolePool.hits, r.rolePool.avgListSize, r.sharedLast20.hits, r.sharedLast20.avgListSize]);
  // 名单按同一上限截断：第 7 名只有 Top 8 能命中
  const hits = Array.from({ length: 7 }, (_, i) => run(30 + i));
  assert.equal(hits.filter((p) => p.equalSize[0].rolePool.hits).length, 6);
  assert.equal(hits.filter((p) => p.equalSize[1].rolePool.hits).length, 7);
  const base = Array.from({ length: 7 }, (_, i) => run(50 + i));
  assert.equal(base.filter((p) => p.equalSize[0].sharedLast20.hits).length, 6);
  assert.equal(base.filter((p) => p.equalSize[1].sharedLast20.hits).length, 7);
  assert.deepEqual(sizes(hits[0]), [[6, 1, 1, 6, 0, 6], [8, 1, 1, 7, 0, 7]]);
  for (const p of [...hits, ...base]) {
    // 旧字段口径：分路池 Top 8、基线 Top 6
    assert.equal(p.hitRate, p.equalSize[1].rolePool.hitRate);
    assert.equal(p.last20HitRate, p.equalSize[0].sharedLast20.hitRate);
    assert.deepEqual(p.legacyListSizes, { rolePool: 8, sharedLast20: 6 });
    assert.equal(p.conditions.includesPersonalHistory, false);
    assert.equal(p.conditions.chronologicalCutoff, true);
    assert.equal(JSON.stringify(p).includes(FRIEND), false);
  }
  // 评估局当时及之后的对局（含相同开局时间）不得进入任何一种名单
  const t = game(999, { days: 1 }).gameCreation;
  const future = Array.from({ length: 30 }, (_, i) => ({ ...game(2000 + i, { c: 77 }), gameCreation: t + i * 1000, championId: 0, role: -1 }));
  assert.deepEqual(run(77, future).equalSize.map((r) => [r.rolePool.hits, r.sharedLast20.hits]), [[0, 0], [0, 0]]);
  const none = runPartyReplay({ dataset: ds, matches: [] });
  assert.deepEqual([none.pool.samples, none.pool.hitRate, none.pool.equalSize[0].rolePool.hitRate], [0, 0, null]);
});

test('开黑回放逐个候选核对：盲选风险与后续搭配不改变分层与胜率', () => {
  const matches = Array.from({ length: 40 }, (_, i) => game(i, { days: i + 1, c: i % 2 ? 10 : 11, opponentChampionId: 3 }));
  const report = runPartyReplay({ dataset: dataset(), matches, minPriorGames: 10 });
  for (const r of [report.blindRisk, report.futurePairing]) {
    assert.ok(r.comparedCandidates > 0);
    assert.equal(r.scoreInvariantViolations, 0);
  }
});
