import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { hashPuuid } from '../src/lib/sgp.mjs';
import { createSquadRelayServer } from '../src/lib/squad-relay.mjs';
import { createSquadManager } from '../src/lib/squad-sync.mjs';
import { SQUAD_PROTOCOL_VERSION } from '../src/lib/squad-trust.mjs';

async function waitFor(predicate, timeoutMs = 4000, stepMs = 20) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

function makeRichSummary(primaryRole, secondaryRole, games = 42, secretMarker = 'SECRET_TOP_CHAMP') {
  return {
    schemaVersion: 1,
    updatedAt: '2026-12-26T00:00:00Z',
    totalRankedGames: games,
    totalRecentGames: 12,
    recentWindowLabel: '近30天',
    effective: {
      primaryRole,
      secondaryRole,
      primarySource: 'auto',
      secondarySource: 'auto',
      lockedRoles: [],
      excludedRoles: [],
    },
    inferred: {
      primaryRole,
      secondaryRole,
      confidence: 'high',
      pattern: 'clear_main',
      patternLabel: '主位明确',
    },
    roles: [0, 1, 2, 3, 4].map((role) => ({
      role,
      roleLabel: ['上单', '打野', '中单', '下路', '辅助'][role],
      longTerm: { games: role === primaryRole ? games : 8, effGames: role === primaryRole ? games * 0.8 : 6, winrate: 56, shrunkWinrate: 54, perfIndex: 0.2 },
      recent: { games: role === primaryRole ? 8 : 2, winrate: 55, streak: 0, form: 'steady', formLabel: '状态平稳' },
      strength: { score: role === primaryRole ? 60 : 50, tier: 'solid', label: '稳定' },
      confidence: { score: role === primaryRole ? 82 : 50, level: 'high', label: '可信度高' },
      willingness: 'auto',
      competency: { status: 'ready', label: '可稳打', sampleInsufficient: false },
      topChampions: [{ championId: 54 + role, zhName: secretMarker, archetype: 'tank', games: 10, winrate: 60, tag: '熟练' }],
    })),
    topPartyCombos: [],
  };
}

async function pairTwo(mgr1, acc1, mgr2, acc2) {
  assert.ok(
    await waitFor(
      () =>
        Boolean(mgr1.getPublicState().peers.find((p) => p.accountId === acc2)?.pairingCode) &&
        Boolean(mgr2.getPublicState().peers.find((p) => p.accountId === acc1)?.pairingCode),
    ),
  );
  const code = mgr1.getPublicState().peers.find((p) => p.accountId === acc2).pairingCode;
  mgr1.confirmPair(acc2, code);
  mgr2.confirmPair(acc1, code);
  assert.ok(
    await waitFor(
      () =>
        mgr1.getPublicState().peers.find((p) => p.accountId === acc2)?.status === 'trusted' &&
        mgr2.getPublicState().peers.find((p) => p.accountId === acc1)?.status === 'trusted',
    ),
  );
}

test('v0.16.0 enforces pairwise-only sync when 2/3 pairs trusted, E2EE on wire, and unified plan on 3/3 trust', async () => {
  const observed = [];
  const relay = createSquadRelayServer({
    port: 0,
    host: '127.0.0.1',
    onEnvelope: (evt) => observed.push(evt),
  });
  const { url: relayUrl } = await relay.start();

  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v016-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v016-b-'));
  const dirC = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v016-c-'));

  const hashA = hashPuuid('puuid-sync-a');
  const hashB = hashPuuid('puuid-sync-b');
  const hashC = hashPuuid('puuid-sync-c');
  const accA = `TENCENT_NJ100:${hashA}`;
  const accB = `TENCENT_NJ100:${hashB}`;
  const accC = `TENCENT_NJ100:${hashC}`;
  const partyId = 'trio-party-sync-1';
  const allHashes = [hashA, hashB, hashC];

  const mgrA = createSquadManager({ cacheDir: dirA });
  const mgrB = createSquadManager({ cacheDir: dirB });
  const mgrC = createSquadManager({ cacheDir: dirC });

  try {
    for (const [m, acc, h, lbl, pr, sec, marker] of [
      [mgrA, accA, hashA, '上单甲', 0, 1, 'SECRET_A_ONLY'],
      [mgrB, accB, hashB, '打野乙', 1, 2, 'SECRET_B_ONLY'],
      [mgrC, accC, hashC, '中单丙', 2, 1, 'SECRET_C_ONLY'],
    ]) {
      m.updateConfig({ enabled: true, relayUrl, displayLabel: lbl });
      m.setAccount({ accountKey: acc, memberHash: h, sgpServerId: 'TENCENT_NJ100' });
      m.updateLocalSummary(makeRichSummary(pr, sec, 40, marker));
      m.updateLocalRoom({ inLobby: true, partyId, memberHashes: allHashes });
    }

    // 仅配对 A-B 和 A-C（B 与 C 尚未互信）
    await pairTwo(mgrA, accA, mgrB, accB);
    await pairTwo(mgrA, accA, mgrC, accC);

    assert.ok(
      await waitFor(
        () =>
          mgrA.getPublicState().peers.find((p) => p.accountId === accB)?.hasSummary === true &&
          mgrA.getPublicState().peers.find((p) => p.accountId === accC)?.hasSummary === true,
      ),
    );

    // 验证：B 与 C 不能经 A 转发收到对方摘要，且统一团队方案尚未启用
    assert.equal(mgrB.getPublicState().peers.find((p) => p.accountId === accC).hasSummary, false);
    assert.equal(mgrC.getPublicState().peers.find((p) => p.accountId === accB).hasSummary, false);
    assert.equal(mgrA.getPublicState().unifiedTeamPlanEnabled, false);
    assert.equal(mgrA.getPublicState().trustGraph.missingTrustPairs.length, 1);

    // 补齐最后一组 B-C 互信 → 三组全部互信，三端得到完全一致的团队方案
    await pairTwo(mgrB, accB, mgrC, accC);
    assert.ok(
      await waitFor(
        () =>
          mgrA.getPublicState().unifiedTeamPlanEnabled === true &&
          mgrB.getPublicState().unifiedTeamPlanEnabled === true &&
          mgrC.getPublicState().unifiedTeamPlanEnabled === true,
      ),
      'All 3 trusted peers should receive identical unified teamPlan',
    );

    const planA = mgrA.getPublicState().teamPlan;
    const planB = mgrB.getPublicState().teamPlan;
    const planC = mgrC.getPublicState().teamPlan;
    assert.equal(planA.planVersion, planB.planVersion);
    assert.equal(planB.planVersion, planC.planVersion);
    assert.equal(planA.coordinatorAccountId, planB.coordinatorAccountId);
    assert.deepEqual(planA.lobbyPlan, planB.lobbyPlan);
    assert.deepEqual(planB.lobbyPlan, planC.lobbyPlan);

    // 验证中继线上报文不含明文摘要标记、puuid 或私钥
    const wireText = JSON.stringify(observed);
    assert.equal(wireText.includes('SECRET_A_ONLY'), false);
    assert.equal(wireText.includes('SECRET_B_ONLY'), false);
    assert.equal(wireText.includes('SECRET_C_ONLY'), false);
    assert.equal(wireText.includes('puuid-sync-'), false);
    assert.equal(wireText.includes('PrivKey'), false);
  } finally {
    mgrA.dispose();
    mgrB.dispose();
    mgrC.dispose();
    await relay.stop();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(dirC, { recursive: true, force: true });
  }
});

test('v0.16.0 marks teamPlan stale on disconnect, ignores incompatible protocol versions, and recovers cleanly', async () => {
  let relay = createSquadRelayServer({ port: 0, host: '127.0.0.1' });
  const { port, url: relayUrl } = await relay.start();

  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v016-rec-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v016-rec-b-'));
  const dirC = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v016-rec-c-'));

  const hashA = hashPuuid('puuid-rec-a');
  const hashB = hashPuuid('puuid-rec-b');
  const hashC = hashPuuid('puuid-rec-c');
  const accA = `TENCENT_NJ100:${hashA}`;
  const accB = `TENCENT_NJ100:${hashB}`;
  const accC = `TENCENT_NJ100:${hashC}`;
  const partyId = 'trio-party-rec';
  const allHashes = [hashA, hashB, hashC];

  const mgrA = createSquadManager({ cacheDir: dirA });
  const mgrB = createSquadManager({ cacheDir: dirB });
  const mgrC = createSquadManager({ cacheDir: dirC });

  try {
    for (const [m, acc, h, pr] of [
      [mgrA, accA, hashA, 0],
      [mgrB, accB, hashB, 1],
      [mgrC, accC, hashC, 2],
    ]) {
      m.updateConfig({ enabled: true, relayUrl, displayLabel: `M${pr}` });
      m.setAccount({ accountKey: acc, memberHash: h, sgpServerId: 'TENCENT_NJ100' });
      m.updateLocalSummary(makeRichSummary(pr, null, 30, `MK_${pr}`));
      m.updateLocalRoom({ inLobby: true, partyId, memberHashes: allHashes });
    }

    await pairTwo(mgrA, accA, mgrB, accB);
    await pairTwo(mgrA, accA, mgrC, accC);
    await pairTwo(mgrB, accB, mgrC, accC);
    assert.ok(await waitFor(() => mgrA.getPublicState().unifiedTeamPlanEnabled === true));

    // 向中继注入一条不兼容协议版本消息 → 仅记录告警，不崩溃、不阻塞本地状态
    const { deriveRoomLookupId } = await import('../src/lib/squad-trust.mjs');
    const roomLookup = deriveRoomLookupId('TENCENT_NJ100', partyId);
    await fetch(`${relayUrl}/relay/v1/rooms/${roomLookup}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fromAccountId: 'TENCENT_NJ100:futurepeer99',
        fromClientId: 'future-client',
        toAccountId: null,
        envelope: {
          protocolVersion: 99,
          type: 'HELLO',
          roomLookupId: roomLookup,
          fromAccountId: 'TENCENT_NJ100:futurepeer99',
          senderCard: { accountId: 'TENCENT_NJ100:futurepeer99' },
        },
      }),
    });
    assert.ok(
      await waitFor(() => mgrA.getPublicState().incompatiblePeers.length === 1),
      'Incompatible protocol version should be recorded without blocking local state',
    );
    assert.equal(mgrA.getPublicState().incompatiblePeers[0].protocolVersion, 99);
    assert.equal(mgrA.getPublicState().unifiedTeamPlanEnabled, true);

    // 模拟中继断开 -> 旧方案标记 stale
    await relay.stop();
    assert.ok(await waitFor(() => mgrA.getPublicState().teamPlan?.stale === true, 3000));
    assert.equal(mgrA.getPublicState().unifiedTeamPlanEnabled, false);

    // 确认断线期间不阻塞本地房间或协议状态读取
    assert.equal(mgrA.getPublicState().protocolVersion, SQUAD_PROTOCOL_VERSION);

    // 重启同端口中继 -> 自动重连并恢复统一方案
    relay = createSquadRelayServer({ port, host: '127.0.0.1' });
    await relay.start();
    assert.ok(
      await waitFor(() => mgrA.getPublicState().unifiedTeamPlanEnabled === true && mgrB.getPublicState().unifiedTeamPlanEnabled === true, 9000),
      'Squad should reconnect and restore unified team plan after relay restart',
    );
  } finally {
    mgrA.dispose();
    mgrB.dispose();
    mgrC.dispose();
    await relay.stop().catch(() => {});
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(dirC, { recursive: true, force: true });
  }
});

test('v0.16.0 rejects out-of-order TEAM_PLAN and v0.17.0 propagates declined BP swap across all 3 PCs', async () => {
  const relay = createSquadRelayServer({ port: 0, host: '127.0.0.1' });
  const { url: relayUrl } = await relay.start();
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v017-sync-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v017-sync-b-'));
  const dirC = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v017-sync-c-'));

  const hashA = hashPuuid('puuid-bp-a');
  const hashB = hashPuuid('puuid-bp-b');
  const hashC = hashPuuid('puuid-bp-c');
  const accA = `TENCENT_NJ100:${hashA}`;
  const accB = `TENCENT_NJ100:${hashB}`;
  const accC = `TENCENT_NJ100:${hashC}`;
  const partyId = 'trio-bp-party';
  const allHashes = [hashA, hashB, hashC];

  const mkSwapSummary = (pr, sec, overrides) => {
    const base = makeRichSummary(pr, sec, 40, 'MK');
    for (const [role, [score, games]] of Object.entries(overrides)) {
      const entry = base.roles[Number(role)];
      entry.longTerm.games = games;
      entry.strength.score = score;
      entry.confidence.score = 88;
    }
    return base;
  };

  const mgrA = createSquadManager({ cacheDir: dirA });
  const mgrB = createSquadManager({ cacheDir: dirB });
  const mgrC = createSquadManager({ cacheDir: dirC });

  try {
    mgrA.updateConfig({ enabled: true, relayUrl, displayLabel: '甲' });
    mgrB.updateConfig({ enabled: true, relayUrl, displayLabel: '乙' });
    mgrC.updateConfig({ enabled: true, relayUrl, displayLabel: '丙' });

    mgrA.setAccount({ accountKey: accA, memberHash: hashA, sgpServerId: 'TENCENT_NJ100' });
    mgrB.setAccount({ accountKey: accB, memberHash: hashB, sgpServerId: 'TENCENT_NJ100' });
    mgrC.setAccount({ accountKey: accC, memberHash: hashC, sgpServerId: 'TENCENT_NJ100' });

    mgrA.updateLocalSummary(mkSwapSummary(0, 1, { 0: [72, 45], 1: [34, 35] }));
    mgrB.updateLocalSummary(mkSwapSummary(1, 0, { 1: [74, 45], 0: [33, 35] }));
    mgrC.updateLocalSummary(mkSwapSummary(2, 4, { 2: [58, 30] }));

    for (const m of [mgrA, mgrB, mgrC]) {
      m.updateLocalRoom({ inLobby: true, partyId, memberHashes: allHashes });
    }
    await pairTwo(mgrA, accA, mgrB, accB);
    await pairTwo(mgrA, accA, mgrC, accC);
    await pairTwo(mgrB, accB, mgrC, accC);

    // 进入选人且 A/B 分路互换（A 打野, B 上单, C 中单）
    const bpSeats = { [hashA]: 1, [hashB]: 0, [hashC]: 2 };
    for (const m of [mgrA, mgrB, mgrC]) {
      m.updateLocalRoom({ inLobby: false, inChampSelect: true, partyId, memberHashes: allHashes, bpSeatsByMemberHash: bpSeats, boardDigest: 'b1' });
    }

    assert.ok(
      await waitFor(
        () =>
          mgrA.getPublicState().teamPlan?.bpSwap?.swapSuggested === true &&
          mgrB.getPublicState().teamPlan?.bpSwap?.swapSuggested === true &&
          mgrC.getPublicState().teamPlan?.bpSwap?.swapSuggested === true,
      ),
      'All 3 PCs should agree on the BP internal swap suggestion',
    );
    const proposalKey = mgrA.getPublicState().teamPlan.bpSwap.suggestedSwap.proposalKey;
    assert.equal(mgrB.getPublicState().teamPlan.bpSwap.suggestedSwap.proposalKey, proposalKey);
    assert.equal(mgrC.getPublicState().teamPlan.bpSwap.suggestedSwap.proposalKey, proposalKey);

    // 任意一端（丙）点击「暂不换位」→ 本端立即变为 declined（零闪烁），且三端同步收敛
    assert.equal(mgrC.declineBpSwap(proposalKey).ok, true);
    assert.equal(mgrC.getPublicState().teamPlan?.bpSwap?.status, 'declined');
    assert.ok(
      await waitFor(
        () =>
          mgrA.getPublicState().teamPlan?.bpSwap?.status === 'declined' &&
          mgrB.getPublicState().teamPlan?.bpSwap?.status === 'declined' &&
          mgrC.getPublicState().teamPlan?.bpSwap?.status === 'declined',
      ),
      'Declining BP swap on one PC should propagate to all 3 PCs',
    );
    const vAfterDecline = mgrA.getPublicState().teamPlan.planVersion;
    assert.ok(vAfterDecline >= 2);
    assert.equal(mgrB.getPublicState().teamPlan.planVersion, vAfterDecline);
    assert.equal(mgrC.getPublicState().teamPlan.planVersion, vAfterDecline);

    // 验证：真正合法签名且端到端加密的旧版本 TEAM_PLAN（planVersion = 1）被版本单调性检查丢弃
    const {
      deriveRoomLookupId,
      encryptPairwisePayload,
      getPublicIdentityCard,
      loadOrCreateSquadIdentity,
      signEnvelope,
    } = await import('../src/lib/squad-trust.mjs');
    const rl = deriveRoomLookupId('TENCENT_NJ100', partyId);
    const coordId = mgrA.getPublicState().teamPlan.coordinatorAccountId;
    const coordDir = coordId === accA ? dirA : coordId === accB ? dirB : dirC;
    const coordHash = coordId === accA ? hashA : coordId === accB ? hashB : hashC;
    const targetId = coordId === accC ? accA : accC;
    const targetDir = targetId === accA ? dirA : dirC;
    const targetHash = targetId === accA ? hashA : hashC;
    const coordStore = loadOrCreateSquadIdentity(coordDir, coordId, coordHash);
    const targetStore = loadOrCreateSquadIdentity(targetDir, targetId, targetHash);
    const stalePlan = {
      ...mgrA.getPublicState().teamPlan,
      protocolVersion: SQUAD_PROTOCOL_VERSION,
      roomLookupId: rl,
      planVersion: vAfterDecline - 1,
      inputsDigest: 'old-stale-digest',
      lobbyPlan: { status: 'tampered_stale_plan', assignment: null },
    };
    const cipherBox = encryptPairwisePayload(
      coordStore,
      getPublicIdentityCard(targetStore, 'T'),
      rl,
      { plan: stalePlan },
    );
    const unsignedStale = {
      protocolVersion: SQUAD_PROTOCOL_VERSION,
      type: 'TEAM_PLAN',
      roomLookupId: rl,
      fromAccountId: coordId,
      senderCard: getPublicIdentityCard(coordStore, '甲'),
      msgId: 'valid-signed-stale-plan-msg-01',
      ts: Date.now(),
      body: { cipherBox, toAccountId: targetId },
    };
    await fetch(`${relayUrl}/relay/v1/rooms/${rl}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fromAccountId: coordId,
        fromClientId: 'stale-replayer',
        toAccountId: targetId,
        envelope: { ...unsignedStale, sig: signEnvelope(coordStore, unsignedStale) },
      }),
    });
    await new Promise((r) => setTimeout(r, 80));
    const targetMgr = targetId === accA ? mgrA : mgrC;
    assert.equal(targetMgr.getPublicState().teamPlan.planVersion, vAfterDecline);
    assert.notEqual(targetMgr.getPublicState().teamPlan.lobbyPlan.status, 'tampered_stale_plan');

    // 验证：离开选人回到大厅后清理单局拒绝记录，再次进入选人会重新提示换位
    for (const m of [mgrA, mgrB, mgrC]) {
      m.updateLocalRoom({ inLobby: true, inChampSelect: false, partyId, memberHashes: allHashes });
    }
    await new Promise((r) => setTimeout(r, 60));
    for (const m of [mgrA, mgrB, mgrC]) {
      m.updateLocalRoom({ inLobby: false, inChampSelect: true, queueId: 420, benchEnabled: false, partyId, memberHashes: allHashes, bpSeatsByMemberHash: bpSeats, boardDigest: 'b2' });
    }
    assert.ok(
      await waitFor(() => mgrC.getPublicState().teamPlan?.bpSwap?.swapSuggested === true),
      'Leaving ChampSelect should clear declined BP swaps for the next game',
    );

    // 验证：非分路队列（大乱斗 450, benchEnabled=true）不触发分路待确认
    for (const m of [mgrA, mgrB, mgrC]) {
      m.updateLocalRoom({ inLobby: false, inChampSelect: true, queueId: 450, benchEnabled: true, partyId, memberHashes: allHashes, bpSeatsByMemberHash: { [hashA]: null, [hashB]: null, [hashC]: null }, boardDigest: 'aram' });
    }
    assert.ok(
      await waitFor(() => mgrA.getPublicState().teamPlan?.bpSwap === null),
      'ARAM queue should not prompt for role confirmation',
    );
  } finally {
    mgrA.dispose();
    mgrB.dispose();
    mgrC.dispose();
    await relay.stop();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(dirC, { recursive: true, force: true });
  }
});

test('v0.16.0 audit fixes: summary dedup, relay stale-close guard, and heartbeat/idle timeout', async () => {
  // 1. 重复推送内容相同的摘要（仅 updatedAt 变化）不会重发 SUMMARY_SYNC
  const observed = [];
  const relay = createSquadRelayServer({ port: 0, host: '127.0.0.1', heartbeatMs: 120, onEnvelope: (e) => observed.push(e) });
  const { url: relayUrl } = await relay.start();
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v016-dedup-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v016-dedup-b-'));
  const hashA = hashPuuid('puuid-dedup-a');
  const hashB = hashPuuid('puuid-dedup-b');
  const accA = `TENCENT_NJ100:${hashA}`;
  const accB = `TENCENT_NJ100:${hashB}`;
  const partyId = 'party-dedup-test';

  const mgrA = createSquadManager({ cacheDir: dirA, relayIdleTimeoutMs: 400 });
  const mgrB = createSquadManager({ cacheDir: dirB, relayIdleTimeoutMs: 400 });

  try {
    mgrA.updateConfig({ enabled: true, relayUrl, displayLabel: '甲' });
    mgrB.updateConfig({ enabled: true, relayUrl, displayLabel: '乙' });
    mgrA.setAccount({ accountKey: accA, memberHash: hashA, sgpServerId: 'TENCENT_NJ100' });
    mgrB.setAccount({ accountKey: accB, memberHash: hashB, sgpServerId: 'TENCENT_NJ100' });
    mgrA.updateLocalSummary(makeRichSummary(0, 1, 40, 'DD'));
    mgrB.updateLocalSummary(makeRichSummary(1, 0, 40, 'DD'));
    mgrA.updateLocalRoom({ inLobby: true, partyId, memberHashes: [hashA, hashB] });
    mgrB.updateLocalRoom({ inLobby: true, partyId, memberHashes: [hashA, hashB] });
    await pairTwo(mgrA, accA, mgrB, accB);
    assert.ok(await waitFor(() => mgrB.getPublicState().peers.find((p) => p.accountId === accA)?.hasSummary === true));

    const beforeCount = observed.filter((e) => e.envelope?.type === 'SUMMARY_SYNC' && e.fromAccountId === accA).length;
    mgrA.updateLocalSummary({ ...makeRichSummary(0, 1, 40, 'DD'), updatedAt: '2026-12-26T99:99:99Z' });
    mgrA.updateLocalSummary({ ...makeRichSummary(0, 1, 40, 'DD'), updatedAt: '2026-12-27T00:00:00Z' });
    await new Promise((r) => setTimeout(r, 80));
    const afterCount = observed.filter((e) => e.envelope?.type === 'SUMMARY_SYNC' && e.fromAccountId === accA).length;
    assert.equal(afterCount, beforeCount, 'Unchanged summary content must not re-send SUMMARY_SYNC');

    // 2. 服务端心跳 (120ms) 持续保活，超过客户端 idleTimeout (400ms) 后依然在线
    await new Promise((r) => setTimeout(r, 550));
    assert.equal(mgrA.getPublicState().connection.connected, true);
  } finally {
    mgrA.dispose();
    mgrB.dispose();
    await relay.stop();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }

  // 3. 同 clientId 重连时，旧连接关闭不能误删新连接或广播 peer_left
  const { createSquadRelayClient } = await import('../src/lib/squad-relay.mjs');
  const relay2 = createSquadRelayServer({ port: 0, host: '127.0.0.1', heartbeatMs: 0 });
  const { url: relayUrl2 } = await relay2.start();
  let peerLeftCount = 0;
  const observer = createSquadRelayClient({
    relayUrl: relayUrl2,
    roomLookupId: 'room-reconnect-guard',
    accountId: 'acc-observer',
    clientId: 'cli-observer',
    idleTimeoutMs: 0,
    onPeerLeft: () => { peerLeftCount += 1; },
  });
  const first = createSquadRelayClient({
    relayUrl: relayUrl2,
    roomLookupId: 'room-reconnect-guard',
    accountId: 'acc-same',
    clientId: 'cli-same',
    idleTimeoutMs: 0,
  });
  await waitFor(() => relay2.getStats().clients === 2);
  // 用同一个 clientId 建立第二条连接
  const second = createSquadRelayClient({
    relayUrl: relayUrl2,
    roomLookupId: 'room-reconnect-guard',
    accountId: 'acc-same',
    clientId: 'cli-same',
    idleTimeoutMs: 0,
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(relay2.getStats().clients, 2, 'New connection must remain registered when old connection closes');
  assert.equal(peerLeftCount, 0, 'Delayed close of superseded connection must not emit peer_left');
  observer.close();
  first.close();
  second.close();
  await relay2.stop();

  // 4. 静默挂起的服务端（无心跳）触发客户端 idleTimeoutMs 主动断线重连
  const http = await import('node:http');
  const silentServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(': connected\n\n');
    // 故意不再发送任何数据或心跳
  });
  await new Promise((resolve) => silentServer.listen(0, '127.0.0.1', resolve));
  const silentPort = silentServer.address().port;
  const statuses = [];
  const client = createSquadRelayClient({
    relayUrl: `http://127.0.0.1:${silentPort}`,
    roomLookupId: 'room-silent-test',
    accountId: 'acc-s',
    clientId: 'cli-s',
    idleTimeoutMs: 250,
    onStatus: (s) => statuses.push(s),
  });
  try {
    assert.ok(await waitFor(() => statuses.some((s) => s.connected === false && s.error === '中继心跳超时'), 2000));
  } finally {
    client.close();
    await new Promise((resolve) => {
      silentServer.close(resolve);
      silentServer.closeAllConnections?.();
    });
  }
});
