import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { recommendDraftTurn } from '../src/server.mjs';
import { displayMode, evaluateTurnPairs, resolveDraftTurn } from '../src/lib/draft-turn.mjs';
import { analyzeDraft, rankCandidatesWithTiers } from '../src/lib/draft-engine.mjs';

function fixture() {
  const champions = {};
  for (const [key, role, wins] of [['1', 1, 5200], ['2', 1, 5100], ['3', 2, 5200], ['4', 2, 5100], ['5', 2, 5300], ['6', 1, 5500]]) {
    const full = { [role]: [wins, 10000] };
    champions[key] = { key, zhName: key, full, patch: full };
  }
  champions[2].synergy = { 1: { 2: { 4: [650, 1000] } } };
  champions[4].synergy = { 2: { 1: { 2: [650, 1000] } } };
  const session = {
    inChampSelect: true, bans: [5], theirTeam: [{ role: 1, championId: 6, locked: true }],
    myTeam: [
      { cellId: 0, role: 1, isSelf: true, pickIntent: 2 },
      { cellId: 1, role: 2, isPartyMember: true, pickIntent: 4 },
    ],
    actionGroups: [[1, 0].map(actorCellId => ({ actorCellId, type: 'pick', turnIdx: 4, isInProgress: true }))],
  };
  const options = { dataset: { champions }, request: { mode: 'live', myRole: 1, limit: 1 } };
  return { options, session, run: () => recommendDraftTurn(options, session) };
}

test('3 和 8 Elo 两端均给出搭配提示', () => {
  assert.deepEqual([2.99, 3, 8, 8.01].map(displayMode), ['independent', 'hint', 'hint', 'joint']);
});

test('同轮遍历完整合法候选，排除禁选、对方已选和双人预选占位，协同只记一次', () => {
  const { options, run } = fixture();
  const res = run();
  assert.equal(res.recommendations.length, 1);
  const pair = res.turn.pair;
  assert.equal(pair.count, 4);
  assert.equal(pair.mode, 'joint');
  assert.deepEqual(pair.sides.map(s => s.pick.championKey), ['2', '4']);
  assert.deepEqual(pair.sides.map(s => s.alternatives[0].championKey), ['1', '3']);
  const score = (a, b) => analyzeDraft(options.dataset, new Map([[1, a], [2, b]]), new Map([[1, '6']])).totalRating;
  assert.ok(Math.abs(pair.gain - (score('2', '4') - score('1', '3'))) < 0.01);
  assert.ok(Math.abs(pair.combinations[0].draftDelta + res.currentDraftRating - score('2', '4')) < 0.02);
});

test('无协同仍计算组合，独立推荐不会争抢同一英雄', () => {
  const { options, run } = fixture();
  const c = options.dataset.champions;
  delete c[2].synergy;
  delete c[4].synergy;
  c[1].full[2] = [5400, 10000];
  const pair = run().turn.pair;
  assert.equal(pair.mode, 'independent');
  assert.equal(pair.count, 5);
  assert.notEqual(pair.sides[0].pick.championKey, pair.sides[1].pick.championKey);
  assert.ok(pair.combinations.every(p => p.left.championKey !== p.right.championKey));
});

test('本人锁定非推荐英雄后切回 BP，按实际选择给队友重算，不套用本人英雄池', () => {
  const { session, options, run } = fixture();
  Object.assign(session.myTeam[0], { locked: true, championId: 1 });
  options.request.onlyMyPool = true;
  const res = run();
  assert.equal(res.turn.teammate, true);
  assert.equal(res.turn.pair, null);
  assert.equal(res.myRole, 2);
  assert.equal(res.recommendations[0].championKey, '3');
  assert.ok(Math.abs(res.currentDraftRating - analyzeDraft(options.dataset, new Map([[1, '1']]), new Map([[1, '6']])).totalRating) < 0.01);
  Object.assign(session.myTeam[1], { locked: true, championId: 3 });
  const done = run();
  assert.equal(done.turn.phase, 'complete');
  assert.equal(done.recommendations.length, 0);
});

test('队友先锁定后恢复单人榜，不跨轮、跨路人或禁用轮次拼组合', () => {
  const { options, session, run } = fixture();
  const [other, self] = session.actionGroups[0];
  session.actionGroups = [[self], [other]];
  assert.equal(run().turn.pair, null);
  session.actionGroups = [[other, self]];
  session.myTeam[1].isPartyMember = false;
  assert.equal(run().turn.pair, null);
  session.myTeam[1].isPartyMember = true;
  Object.assign(session.myTeam[1], { championId: 4, locked: true });
  assert.equal(run().recommendations[0].championKey, '2');
  self.type = 'ban';
  assert.equal(resolveDraftTurn(session, options.request), null);
});

test('离线模拟支持同轮和任一人先选，清除同轮设置后恢复原榜', () => {
  const { options, session, run } = fixture();
  Object.assign(options.request, session, { mode: 'sim', partnerRole: 2 });
  assert.equal(run().turn.pair.count, 4);
  Object.assign(session.myTeam[0], { championId: 2, locked: true });
  assert.equal(run().myRole, 2);
  options.request.partnerRole = null;
  assert.equal(run().turn, undefined);
});

test('本人已锁时预览下一组开黑队友，轮到该组时继续联合计算', () => {
  const { session, run } = fixture();
  session.myTeam.unshift({ cellId: 3, role: 0, championId: 7, locked: true, isSelf: true });
  Object.assign(session.myTeam[1], { isSelf: false, isPartyMember: true });
  const group = session.actionGroups[0];
  group.forEach(a => { a.isInProgress = false; });
  session.actionGroups.unshift([{ actorCellId: 8, type: 'pick', isInProgress: true }]);
  const preview = run();
  assert.equal(preview.turn.phase, 'preview');
  assert.equal(preview.turn.teammate, true);
  assert.equal(preview.turn.pair.count, 4);
  group.forEach(a => { a.isInProgress = true; });
  assert.equal(run().turn.phase, 'active');
});

test('离线同轮按角色补齐本人身份，12 局英雄池仅作用于本人', () => {
  const { options, run } = fixture();
  options.matches = Array.from({ length: 12 }, () => ({ queueId: 420, championId: 2, role: 1, win: true }));
  const myTeam = [0, 1, 2, 3, 4].map(role => ({ role, championId: 0, locked: true }));
  Object.assign(options.request, { mode: 'sim', partnerRole: 2, myTeam, onlyMyPool: true });
  const res = run();
  assert.equal(res.turn.teammate, false);
  assert.equal(res.roleTotalRawGames, 12);
  assert.equal(res.totalCandidates, 1);
  assert.equal(res.turn.pair.sides[0].pick.championKey, '2');
  myTeam[1].championId = 2;
  assert.equal(run().turn.teammate, true);
  assert.equal(run().roleTotalRawGames, 0);
  assert.equal(run().totalCandidates, 3);
});

test('零协同不因个人分偏移触发组合，冷门基础分也不能放大协同', () => {
  const c = (championKey, draftDeltaRating, rawPersonalRating) => ({
    championKey, draftDeltaRating, rawPersonalRating, lanePickShare: 0.02,
    rawDamageBalanceRating: 0, rawPartyRating: 0, matchupRating: 0, duoRating: 0,
  });
  const evaluate = (dataset, other) => evaluateTurnPairs(dataset, [
    { role: 1, list: rankCandidatesWithTiers([c('1', 0, 18), other]) },
    { role: 2, list: [c('4', 0, 18)] },
  ], 'medium');
  const zero = evaluate({ champions: {} }, c('2', 9.5, -14));
  assert.equal(zero.draftGain, 9.5);
  assert.equal(zero.gain, 0);
  assert.equal(zero.mode, 'independent');
  const { options: { dataset } } = fixture();
  dataset.champions[2].synergy[1][2][4][0] = 537;
  dataset.champions[4].synergy[2][1][2][0] = 537;
  const rare = evaluate(dataset, { ...c('2', 17, 0), lanePickShare: 0.002 });
  assert.ok(rare.draftGain > 8 && rare.synergyGain > 3 && rare.synergyGain < 8);
  assert.equal(rare.mode, 'hint');
  assert.equal(rare.gain, rare.synergyGain);
});

test('摆脱独立首选的负协同也可触发优先组合', () => {
  const { options, run } = fixture();
  const c = options.dataset.champions;
  delete c[2].synergy;
  delete c[4].synergy;
  c[1].synergy = { 1: { 2: { 3: [350, 1000] } } };
  c[3].synergy = { 2: { 1: { 1: [350, 1000] } } };
  const p = run().turn.pair;
  assert.equal(p.mode, 'joint');
  assert.equal(p.combinations[0].synergy, 0);
  assert.ok(p.synergyGain > 8 && p.draftGain > 8);
});

test('禁用和敌方行动时可预览本人同轮，单排不拼接路人', () => {
  const { session, run } = fixture();
  session.actionGroups[0].forEach(a => { a.isInProgress = false; });
  session.actionGroups.unshift([{ type: 'ban', actorCellId: 0, isInProgress: true }]);
  assert.equal(run().turn.phase, 'preview');
  session.actionGroups[0] = [{ type: 'pick', actorCellId: 7, isInProgress: true }];
  assert.equal(run().turn.pair.count, 4);
  session.myTeam[1].isPartyMember = false;
  assert.equal(run().turn, undefined);
});

test('两名物理队友在场，双 AP 与一 AP 一 AD 都只奖励一次补齐', () => {
  const { options, session, run } = fixture();
  const c = options.dataset.champions;
  for (const role of [0, 3]) {
    const championId = 10 + role;
    session.myTeam.push({ role, championId, locked: true });
    c[championId] = { key: String(championId), dmg: { [role]: [0, 100, 0] } };
  }
  for (const id of [1, 2, 3, 4]) c[id].dmg = { [id < 3 ? 1 : 2]: [100, 0, 0] };
  const bonus = () => run().turn.pair.combinations.find(p => p.left.championKey === '2' && p.right.championKey === '4').damageBonus;
  assert.equal(bonus(), 5.4);
  c[4].dmg[2] = [0, 100, 0];
  assert.equal(bonus(), 5.4);
  c[2].dmg[1] = [0, 100, 0];
  assert.equal(bonus(), -3.6);
});

test('锁定后手动查看分路优先于自动跟随，可恢复队友榜', () => {
  const { session, options, run } = fixture();
  Object.assign(session.myTeam[0], { locked: true, championId: 2 });
  Object.assign(options.request, { myRole: 4, roleManuallyPicked: true });
  assert.equal(run().myRole, 4);
  assert.equal(run().turn.phase, 'manual');
  options.request.roleManuallyPicked = false;
  assert.equal(run().myRole, 2);
});

test('本人锁定切到备战，手动回 BP 后轮询不覆盖当前页', async () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const panels = new Map();
  function el(id) {
    if (!panels.has(id)) panels.set(id, { dataset: {}, classList: {
      toggle(k, on) { this[k] = on; }, add(k) { this[k] = true; },
    } });
    return panels.get(id);
  }
  const { session } = fixture();
  let teammatesByCellId = {};
  let refreshes = 0;
  const appState = { mode: 'live', autoStage: true, stageView: 'lobby', liveStatus: {}, matchBuild: {}, expandedKeys: new Set() };
  const ctx = vm.createContext({
    appState, el, document: { querySelector: el, querySelectorAll: () => [] },
    fetch: async () => ({ json: async () => ({ champSelect: structuredClone(session), teammatesByCellId, status: {} }) }),
    renderStatus() {}, renderBoard() {}, renderRoleTabs() {}, getCnStatsSig() {}, schedulePoll() {},
    syncMatchBuildPanel() {}, fetchRecommendations() { refreshes += 1; }, clearTimeout() {},
  });
  for (const name of ['getRolePoolSig', 'setStageView', 'renderStageLayout', 'resolveLockedSelfContext', 'pollState']) {
    const start = src.indexOf((name === 'pollState' ? 'async ' : '') + 'function ' + name + '(');
    vm.runInContext(src.slice(start, src.indexOf('\n}', start) + 2), ctx);
  }
  await ctx.pollState();
  assert.equal(appState.stageView, 'draft');
  Object.assign(session.myTeam[0], { locked: true, championId: 1 });
  await ctx.pollState();
  assert.equal(appState.stageView, 'build');
  ctx.setStageView('draft', true);
  Object.assign(session.myTeam[1], { locked: true, championId: 3 });
  await ctx.pollState();
  assert.equal(appState.stageView, 'draft');
  assert.equal(el('.rec-panel').classList.hidden, false);
  assert.equal(el('matchBuildPanel').classList.hidden, true);

  // 队友英雄池变化才重算推荐，其他战绩卡片变化只刷新阵容板
  refreshes = 0;
  teammatesByCellId = { 1: { status: 'loading', rolePool: null } };
  await ctx.pollState();
  assert.equal(refreshes, 1);
  teammatesByCellId = { 1: { status: 'loaded', rolePool: null } };
  await ctx.pollState();
  assert.equal(refreshes, 1);
  teammatesByCellId = { 1: { status: 'loaded', rolePool: { role: 2, champions: [{ championId: 3, games: 9 }] } } };
  await ctx.pollState();
  assert.equal(refreshes, 2);
});
