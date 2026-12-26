import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  attachAuxiliaryMatchOutcome,
  buildTrialCalibrationReport,
  createEmptyTrioTrialStore,
  createOrUpdateTrialEntry,
  exportSanitizedTrialReport,
  loadTrioTrialStore,
  reconcileTrialLocks,
  recordMemberTrialFeedback,
  saveTrioTrialStore,
} from '../src/lib/trio-trial.mjs';
import { hashPuuid } from '../src/lib/sgp.mjs';
import { createSquadRelayServer } from '../src/lib/squad-relay.mjs';
import { createSquadManager } from '../src/lib/squad-sync.mjs';
import { createServer } from '../src/server.mjs';

const MOCK_DATASET = {
  patchVersion: '16.24.1',
  champions: {
    103: { key: '103', zhName: '阿狸' },
    127: { key: '127', zhName: '冰霜女巫' },
    64: { key: '64', zhName: '李青' },
    54: { key: '54', zhName: '墨菲特' },
    238: { key: '238', zhName: '劫' },
    222: { key: '222', zhName: '金克丝' },
    360: { key: '360', zhName: '沙漠玫瑰' },
    111: { key: '111', zhName: '深海泰坦' },
  },
};

function makeSnapshot(trialId, triadId = 'top_jg_mid', overrides = {}) {
  return {
    trialId,
    queueId: 420,
    planVersion: 3,
    inputsDigest: 'digest-abc123',
    legacyBaseline: {
      role: 2,
      top1: { championKey: '103', zhName: '阿狸', tier: 1, tierLabel: 'T1', draftOnlyWinrate: 53.2 },
      top3: [{ championKey: '103', zhName: '阿狸', tier: 1 }],
    },
    trioDraft: {
      triad: { id: triadId, label: triadId === 'top_jg_mid' ? '上中野' : triadId === 'jg_bot_sup' ? '下野辅' : '中下辅' },
      turnMode: 'solo',
      activeSeats: [{ role: 2 }],
      primary: { championKey: '127', zhName: '冰霜女巫', tier: 2, tierLabel: 'T2', draftOnlyWinrate: 52.0 },
      alternatives: [{ championKey: '103', zhName: '阿狸', tier: 1, tierLabel: 'T1', draftOnlyWinrate: 53.2 }],
      crossTierPromotion: {
        promoted: true,
        fromTier: 2,
        originalTierLabel: 'T2',
        challengedT1ChampionKey: '103',
        challengedT1ZhName: '阿狸',
        draftGapFromT1BestElo: 11.5,
        reason: '绝活 + 强中野联动',
      },
      executionPlan: { oneLiner: '中野先动，上路接应；需要抢先推中线拿视野。' },
    },
    ...overrides,
  };
}

test('v0.19.0 records legacy baseline vs trio plan and reconciles selectable/adopted/banned locks', () => {
  const store = createEmptyTrioTrialStore('acc-1');
  const entry = createOrUpdateTrialEntry(store, makeSnapshot('t-1'));
  assert.equal(entry.lockCheck.differsFromBaseline, true);

  // 1. 推荐首选 冰霜女巫(127) 被禁，且玩家选了 劫(238) -> selectable=false, adopted=not_adopted, autoReason=banned_or_stolen
  reconcileTrialLocks(entry, {
    dataset: MOCK_DATASET,
    board: {
      bans: [127],
      myTeam: [
        { role: 0, championId: 54, locked: true },
        { role: 1, championId: 64, locked: true },
        { role: 2, championId: 238, locked: true },
      ],
      theirTeam: [],
    },
  });
  assert.equal(entry.lockCheck.selectable, false);
  assert.equal(entry.lockCheck.adopted, 'not_adopted');
  assert.equal(entry.lockCheck.autoNotAdoptedReason, 'banned_or_stolen');
  assert.equal(entry.lockCheck.actualZhName, '劫');

  // 2. 推荐可选且实际锁定首选 -> selectable=true, adopted=primary
  const entry2 = createOrUpdateTrialEntry(store, makeSnapshot('t-2'));
  reconcileTrialLocks(entry2, {
    dataset: MOCK_DATASET,
    board: {
      bans: [],
      myTeam: [
        { role: 2, championId: 127, locked: true },
      ],
      theirTeam: [],
    },
  });
  assert.equal(entry2.lockCheck.selectable, true);
  assert.equal(entry2.lockCheck.adopted, 'primary');
  assert.equal(entry2.lockCheck.autoNotAdoptedReason, null);
});

test('v0.19.0 never infers early 10m linkage from full-game outcomes and refuses to judge ready from small win streaks', () => {
  const store = createEmptyTrioTrialStore('acc-1');

  // 构造 4 场全胜（100% 胜率，但未满 5 局人工复核样本）
  for (let i = 1; i <= 4; i++) {
    const e = createOrUpdateTrialEntry(store, makeSnapshot(`win-${i}`, 'top_jg_mid'));
    attachAuxiliaryMatchOutcome(e, {
      win: true,
      durationSec: 1500,
      queueId: 420,
      goldDiffPerMin: 200, // 即使传入整局大优势也绝不推断前 10 分钟
    });
    assert.equal(e.early10mSource, 'missing_timeline');
  }

  const reportNoManual = buildTrialCalibrationReport(store.entries);
  const g1 = reportNoManual.byTriad.top_jg_mid;
  assert.equal(g1.early10mMarkedCount, 0);
  assert.equal(g1.early10mActionableRate, null);
  assert.equal(g1.normalPlaySufficientRate, null);
  assert.equal(g1.auxiliaryWinrate.winratePct, 100);
  assert.ok(g1.auxiliaryWinrate.disclaimer.includes('不能用少量连胜'));
  assert.equal(g1.verdict, 'continue_trial');

  // 4 局即便全员人工标记正向，样本 < 5 依然必须 continue_trial
  for (let i = 1; i <= 4; i++) {
    recordMemberTrialFeedback(store, {
      trialId: `win-${i}`,
      accountId: 'acc-a',
      early10mOpportunity: 'yes',
      neededOverperform: 'no_normal',
    });
  }
  const rep4 = buildTrialCalibrationReport(store.entries);
  assert.equal(rep4.byTriad.top_jg_mid.verdict, 'continue_trial');
});

test('v0.19.0 detects sync_mismatch automatically, tracks all 4 counterexamples, and separates triad verdicts', () => {
  const store = createEmptyTrioTrialStore('acc-1');

  // 上中野：5 局均正向 -> ready_for_v1
  for (let i = 1; i <= 5; i++) {
    createOrUpdateTrialEntry(store, makeSnapshot(`tj-${i}`, 'top_jg_mid'));
    recordMemberTrialFeedback(store, {
      trialId: `tj-${i}`,
      accountId: 'a',
      early10mOpportunity: 'yes',
      neededOverperform: 'no_normal',
      observedPlanVersion: 3,
      observedPlanDigest: 'digest-abc123',
    });
  }

  // 下野辅：5 局中同版本摘要不一致 -> 自动触发 sync_mismatch -> needs_calibration
  for (let i = 1; i <= 5; i++) {
    createOrUpdateTrialEntry(store, makeSnapshot(`jb-${i}`, 'jg_bot_sup'));
    recordMemberTrialFeedback(store, {
      trialId: `jb-${i}`,
      accountId: 'a',
      early10mOpportunity: 'yes',
      neededOverperform: 'no_normal',
      observedPlanVersion: 7,
      observedPlanDigest: 'digest-A',
    });
  }
  recordMemberTrialFeedback(store, {
    trialId: 'jb-1',
    accountId: 'b',
    early10mOpportunity: 'no',
    neededOverperform: 'yes_hard_carry',
    issueTags: ['invalid_swap', 'bad_cross_tier', 'too_late_to_execute'],
    note: '跨层 T2 实机很难打',
    observedPlanVersion: 7,
    observedPlanDigest: 'digest-B-CONFLICT',
  });

  const rep = buildTrialCalibrationReport(store.entries);
  assert.equal(rep.byTriad.top_jg_mid.verdict, 'ready_for_v1');
  assert.equal(rep.byTriad.jg_bot_sup.verdict, 'needs_calibration');
  assert.equal(rep.byTriad.mid_bot_sup.verdict, 'continue_trial');
  assert.equal(rep.byTriad.jg_bot_sup.counterexamples.sync_mismatch.count, 1);
  assert.equal(rep.byTriad.jg_bot_sup.counterexamples.invalid_swap.count, 1);
  assert.equal(rep.byTriad.jg_bot_sup.counterexamples.bad_cross_tier.count, 1);
  assert.equal(rep.byTriad.jg_bot_sup.counterexamples.too_late_to_execute.count, 1);
  assert.ok(rep.parameterHints.some((h) => h.includes('中下辅')));
  assert.ok(rep.parameterHints.some((h) => h.includes('摘要不一致')));
  assert.ok(rep.parameterHints.some((h) => h.includes('maxCrossTierGapElo')));
});

test('v0.19.0 isolates per-account trial persistence and exports sanitized report without PII', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v019-persist-'));
  try {
    const storeA = createEmptyTrioTrialStore('TENCENT_NJ100:acctA');
    createOrUpdateTrialEntry(storeA, makeSnapshot('trial-a1', 'mid_bot_sup'));
    saveTrioTrialStore(tmpDir, 'TENCENT_NJ100:acctA', storeA);

    const loadedA = loadTrioTrialStore(tmpDir, 'TENCENT_NJ100:acctA');
    const loadedB = loadTrioTrialStore(tmpDir, 'TENCENT_NJ100:acctB');
    assert.equal(loadedA.entries.length, 1);
    assert.equal(loadedB.entries.length, 0);

    const exported = exportSanitizedTrialReport(loadedA);
    const json = JSON.stringify(exported);
    assert.equal(json.includes('puuid'), false);
    assert.equal(json.includes('gameId'), false);
    assert.equal(exported.trials[0].trialId, 'trial-a1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.19.0 syncs encrypted TRIAL_FEEDBACK strictly across trusted room peers over blind relay', async () => {
  const observed = [];
  const relay = createSquadRelayServer({ port: 0, host: '127.0.0.1', onEnvelope: (e) => observed.push(e) });
  const { url: relayUrl } = await relay.start();
  const dirs = [0, 1, 2].map((i) => fs.mkdtempSync(path.join(os.tmpdir(), `rift-v019-sync-${i}-`)));
  const hashes = ['a', 'b', 'c'].map((x) => hashPuuid(`puuid-v019-${x}`));
  const accs = hashes.map((h) => `TENCENT_NJ100:${h}`);
  const partyId = 'trio-v019-party';

  const received = { 0: [], 1: [], 2: [] };
  const mgrs = dirs.map((d, i) =>
    createSquadManager({
      cacheDir: d,
      onTrialFeedback: (evt) => received[i].push(evt),
    }),
  );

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
    for (let i = 0; i < 3; i++) {
      mgrs[i].updateConfig({ enabled: true, relayUrl, displayLabel: ['甲', '乙', '丙'][i] });
      mgrs[i].setAccount({ accountKey: accs[i], memberHash: hashes[i], sgpServerId: 'TENCENT_NJ100' });
      mgrs[i].updateLocalRoom({ inLobby: true, partyId, memberHashes: hashes });
    }
    // 仅配对 A-B（C 未与 A 互信）
    await pairTwo(mgrs[0], accs[0], mgrs[1], accs[1]);

    const res1 = mgrs[0].sendTrialFeedback({
      trialId: 'trial-sync-1',
      early10mOpportunity: 'yes',
      neededOverperform: 'no_normal',
      note: 'SECRET_TRIAL_NOTE_XYZ',
    });
    assert.equal(res1.sentCount, 1);
    assert.ok(await waitFor(() => received[1].length === 1));
    assert.equal(received[2].length, 0);
    assert.equal(received[1][0].fromAccountId, accs[0]);
    assert.equal(received[1][0].feedback.early10mOpportunity, 'yes');

    // 验证线上密文不含明文备注或 puuid
    const wire = JSON.stringify(observed);
    assert.equal(wire.includes('SECRET_TRIAL_NOTE_XYZ'), false);
    assert.equal(wire.includes('puuid-v019-'), false);
  } finally {
    mgrs.forEach((m) => m.dispose());
    await relay.stop();
    dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
  }
});

test('v0.19.0 server HTTP trial endpoints capture, validate, export, and enforce Origin check', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v019-http-'));
  const app = createServer({ port: 0, cacheDir: tmpDir, seedDir: tmpDir, autoConnect: false });
  try {
    const info = await app.start();
    const base = `http://127.0.0.1:${info.port}`;

    // 1. Capture
    const capRes = await fetch(`${base}/api/trial/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...makeSnapshot('http-t1', 'top_jg_mid'),
        awaitingFeedback: true,
        board: { bans: [], myTeam: [{ role: 2, championId: 127, locked: true }], theirTeam: [] },
      }),
    });
    assert.equal(capRes.status, 200);
    const capData = await capRes.json();
    assert.equal(capData.ok, true);
    assert.equal(capData.pendingTrial.trialId, 'http-t1');
    assert.equal(capData.pendingTrial.lockCheck.adopted, 'primary');

    // 2. Reject invalid enum
    const badRes = await fetch(`${base}/api/trial/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trialId: 'http-t1', early10mOpportunity: 'hacked' }),
    });
    assert.equal(badRes.status, 400);

    // 3. Submit valid feedback
    const fbRes = await fetch(`${base}/api/trial/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trialId: 'http-t1',
        early10mOpportunity: 'partial',
        neededOverperform: 'no_normal',
        issueTags: ['too_late_to_execute'],
        note: '二楼锁之前刚看到提示',
      }),
    });
    assert.equal(fbRes.status, 200);
    const fbData = await fbRes.json();
    assert.equal(fbData.ok, true);
    assert.equal(fbData.pendingTrial, null);
    assert.equal(fbData.report.byTriad.top_jg_mid.reviewedTrials, 1);

    // 4. GET /api/state exposes trial summary, /api/trial/export returns sanitized report
    const stateRes = await fetch(`${base}/api/state`);
    const stateData = await stateRes.json();
    assert.equal(stateData.trial.report.overall.totalTrials, 1);

    const expRes = await fetch(`${base}/api/trial/export`);
    const expData = await expRes.json();
    assert.equal(expData.ok, true);
    assert.equal(expData.trials[0].trialId, 'http-t1');

    // 5. Foreign Origin blocked
    const foreign = await fetch(`${base}/api/trial/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ trialId: 'http-t1', early10mOpportunity: 'yes' }),
    });
    assert.equal(foreign.status, 403);
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
