import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { hashPuuid } from '../src/lib/sgp.mjs';
import { createSquadRelayServer } from '../src/lib/squad-relay.mjs';
import { createSquadManager } from '../src/lib/squad-sync.mjs';
import {
  buildSquadTrustCachePath,
  deriveRoomLookupId,
  loadOrCreateSquadIdentity,
  recordTrustedPeer,
  saveSquadTrustStore,
} from '../src/lib/squad-trust.mjs';

async function waitFor(predicate, timeoutMs = 4000, stepMs = 20) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

function makeSummary(primaryRole, secondaryRole = null) {
  return {
    schemaVersion: 1,
    updatedAt: '2026-12-26T00:00:00Z',
    totalRankedGames: 30,
    totalRecentGames: 10,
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
      longTerm: { games: role === primaryRole ? 20 : 5, effGames: role === primaryRole ? 16 : 4, winrate: 55, shrunkWinrate: 53, perfIndex: 0.2 },
      recent: { games: role === primaryRole ? 6 : 2, winrate: 55, streak: 0, form: 'steady', formLabel: '状态平稳' },
      strength: { score: role === primaryRole ? 58 : 50, tier: 'solid', label: '稳定' },
      confidence: { score: role === primaryRole ? 75 : 40, level: role === primaryRole ? 'high' : 'medium', label: '可信度高' },
      willingness: 'auto',
      competency: { status: 'ready', label: '可稳打', sampleInsufficient: false },
      topChampions: [],
    })),
    topPartyCombos: [],
  };
}

test('v0.15.0 room discovery, 6-digit pairing code, mutual confirm, reject, re-entry, leave, revoke, and account switch', async () => {
  const relay = createSquadRelayServer({ port: 0, host: '127.0.0.1' });
  const { url: relayUrl } = await relay.start();
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v015-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v015-b-'));
  const dirC = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v015-c-'));

  const hashA = hashPuuid('puuid-real-a');
  const hashB = hashPuuid('puuid-real-b');
  const hashC = hashPuuid('puuid-real-c');
  const accA = `TENCENT_NJ100:${hashA}`;
  const accB = `TENCENT_NJ100:${hashB}`;
  const accC = `TENCENT_NJ100:${hashC}`;
  const partyId = 'party-xyz-123';
  const roomHashes = [hashA, hashB, hashC];

  const mgrA = createSquadManager({ cacheDir: dirA });
  const mgrB = createSquadManager({ cacheDir: dirB });
  const mgrC = createSquadManager({ cacheDir: dirC });

  try {
    for (const [m, acc, h, lbl, pr] of [
      [mgrA, accA, hashA, '甲', 0],
      [mgrB, accB, hashB, '乙', 1],
      [mgrC, accC, hashC, '丙', 2],
    ]) {
      m.updateConfig({ enabled: true, relayUrl, displayLabel: lbl });
      m.setAccount({ accountKey: acc, memberHash: h, sgpServerId: 'TENCENT_NJ100' });
      m.updateLocalSummary(makeSummary(pr));
      m.updateLocalRoom({ inLobby: true, partyId, memberHashes: roomHashes });
    }

    // 1. 互信前发现彼此，且产生完全一致的 6 位配对码
    assert.ok(
      await waitFor(() => mgrA.getPublicState().peers.length === 2 && mgrB.getPublicState().peers.length === 2),
      'Peers should discover each other via relay',
    );
    const codeAB = mgrA.getPublicState().peers.find((p) => p.accountId === accB).pairingCode;
    const codeBA = mgrB.getPublicState().peers.find((p) => p.accountId === accA).pairingCode;
    assert.match(codeAB, /^\d{3}-\d{3}$/);
    assert.equal(codeAB, codeBA);

    // 2. 配对码填错必须被拒绝
    assert.equal(mgrA.confirmPair(accB, '000-000').ok, false);

    // 3. 单边确认不会触发信任与共享
    assert.equal(mgrA.confirmPair(accB, codeAB).ok, true);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(mgrA.getPublicState().peers.find((p) => p.accountId === accB).status, 'discovered');
    assert.equal(mgrB.getPublicState().peers.find((p) => p.accountId === accA).hasSummary, false);

    // 4. 双方确认后自动成为 trusted 并完成摘要共享
    assert.equal(mgrB.confirmPair(accA, codeBA).ok, true);
    assert.ok(
      await waitFor(
        () =>
          mgrA.getPublicState().peers.find((p) => p.accountId === accB)?.status === 'trusted' &&
          mgrB.getPublicState().peers.find((p) => p.accountId === accA)?.hasSummary === true &&
          mgrA.getPublicState().peers.find((p) => p.accountId === accB)?.hasSummary === true,
      ),
      'Mutually confirmed peers should become trusted and sync summaries',
    );

    // 5. A 拒绝 C 后不能共享
    assert.equal(mgrA.rejectPair(accC).ok, true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(mgrA.getPublicState().peers.find((p) => p.accountId === accC).status, 'rejected');
    assert.equal(mgrC.getPublicState().peers.find((p) => p.accountId === accA).status, 'rejected');
    assert.equal(mgrC.getPublicState().peers.find((p) => p.accountId === accA).hasSummary, false);

    // 6. 退房后清理 peers 与摘要，再次同房时 A 与 B 自动恢复信任并同步，不需要重新核对配对码
    mgrA.updateLocalRoom({ inLobby: false, partyId: null, memberHashes: [] });
    mgrB.updateLocalRoom({ inLobby: false, partyId: null, memberHashes: [] });
    assert.equal(mgrA.getPublicState().peers.length, 0);

    mgrA.updateLocalRoom({ inLobby: true, partyId: 'party-next-456', memberHashes: [hashA, hashB] });
    mgrB.updateLocalRoom({ inLobby: true, partyId: 'party-next-456', memberHashes: [hashA, hashB] });
    assert.ok(
      await waitFor(
        () =>
          mgrA.getPublicState().peers.find((p) => p.accountId === accB)?.status === 'trusted' &&
          mgrA.getPublicState().peers.find((p) => p.accountId === accB)?.hasSummary === true,
      ),
      'Previously trusted peers should auto-trust on re-entry',
    );

    // 7. 撤销信任立即生效并清除双方摘要
    assert.equal(mgrA.revokePeer(accB).ok, true);
    assert.ok(
      await waitFor(
        () =>
          mgrA.getPublicState().peers.find((p) => p.accountId === accB)?.status === 'discovered' &&
          mgrB.getPublicState().peers.find((p) => p.accountId === accA)?.status === 'discovered' &&
          mgrB.getPublicState().peers.find((p) => p.accountId === accA)?.hasSummary === false,
      ),
      'Revocation should immediately drop trust and clear summaries on both sides',
    );

    // 8. 切换账号不串用信任记录与私钥
    const altHash = hashPuuid('puuid-alt-a');
    const altAcc = `TENCENT_NJ100:${altHash}`;
    mgrA.setAccount({ accountKey: altAcc, memberHash: altHash, sgpServerId: 'TENCENT_NJ100' });
    assert.equal(mgrA.getPublicState().self.trustedCount, 0);
    assert.equal(mgrA.getPublicState().peers.length, 0);
    // 验证持久化文件无私钥泄露到 public state
    const pubJson = JSON.stringify(mgrA.getPublicState());
    assert.equal(pubJson.includes('PrivKey'), false);
    assert.equal(pubJson.includes('puuid-real'), false);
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

test('v0.15.0 blocks wrong-room peers and detects mismatched bound identity keys', async () => {
  const relay = createSquadRelayServer({ port: 0, host: '127.0.0.1' });
  const { url: relayUrl } = await relay.start();
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v015-wr-a-'));
  const dirIntruder = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v015-wr-i-'));
  const dirClone = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v015-wr-c-'));

  const hashA = hashPuuid('puuid-wr-a');
  const hashB = hashPuuid('puuid-wr-b');
  const hashIntruder = hashPuuid('puuid-wr-intruder');
  const accA = `TENCENT_NJ100:${hashA}`;
  const accB = `TENCENT_NJ100:${hashB}`;
  const accIntruder = `TENCENT_NJ100:${hashIntruder}`;
  const partyId = 'same-party-room';

  // 给 A 预绑定一个旧设备密钥的 B
  const storeA = loadOrCreateSquadIdentity(dirA, accA, hashA);
  const oldStoreB = loadOrCreateSquadIdentity(dirClone, accB, hashB);
  recordTrustedPeer(storeA, {
    accountId: accB,
    memberHash: hashB,
    deviceId: 'old-device-id',
    signPubKey: oldStoreB.signPubKey,
    kxPubKey: oldStoreB.kxPubKey,
    displayLabel: '旧乙',
  });
  saveSquadTrustStore(dirA, accA, storeA);
  fs.rmSync(buildSquadTrustCachePath(dirClone, accB), { force: true });

  const mgrA = createSquadManager({ cacheDir: dirA });
  const mgrIntruder = createSquadManager({ cacheDir: dirIntruder });
  const mgrSpoofB = createSquadManager({ cacheDir: dirClone });

  try {
    mgrA.updateConfig({ enabled: true, relayUrl, displayLabel: '甲' });
    mgrA.setAccount({ accountKey: accA, memberHash: hashA, sgpServerId: 'TENCENT_NJ100' });
    mgrA.updateLocalSummary(makeSummary(0));
    // A 的本机 LCU 房间只有 A 和 B，没有 intruder
    mgrA.updateLocalRoom({ inLobby: true, partyId, memberHashes: [hashA, hashB] });

    // Intruder 即使猜到 partyId 并连入同一个中继房间，也必须被标为 wrong_room 拒绝共享
    mgrIntruder.updateConfig({ enabled: true, relayUrl, displayLabel: '陌生人' });
    mgrIntruder.setAccount({ accountKey: accIntruder, memberHash: hashIntruder, sgpServerId: 'TENCENT_NJ100' });
    mgrIntruder.updateLocalSummary(makeSummary(4));
    mgrIntruder.updateLocalRoom({ inLobby: true, partyId, memberHashes: [hashA, hashIntruder] });

    // B 换了新设备/密钥连入同房 -> A 必须识别 mismatch 并停止共享
    mgrSpoofB.updateConfig({ enabled: true, relayUrl, displayLabel: '新设备乙' });
    mgrSpoofB.setAccount({ accountKey: accB, memberHash: hashB, sgpServerId: 'TENCENT_NJ100' });
    mgrSpoofB.updateLocalSummary(makeSummary(1));
    mgrSpoofB.updateLocalRoom({ inLobby: true, partyId, memberHashes: [hashA, hashB] });

    assert.ok(
      await waitFor(
        () =>
          mgrA.getPublicState().peers.find((p) => p.accountId === accIntruder)?.status === 'wrong_room' &&
          mgrA.getPublicState().peers.find((p) => p.accountId === accB)?.status === 'mismatch',
      ),
      'Wrong room intruder and mismatched device key must be blocked',
    );
    assert.equal(mgrA.confirmPair(accIntruder, '123-456').ok, false);
    assert.equal(mgrA.getPublicState().peers.find((p) => p.accountId === accB).hasSummary, false);
    // 密钥变更时必须展示新配对码，且空配对码被拒绝，只有双方核对同一新码确认后才重新绑定
    const mismatchPeerA = mgrA.getPublicState().peers.find((p) => p.accountId === accB);
    assert.match(mismatchPeerA.pairingCode, /^\d{3}-\d{3}$/);
    assert.equal(mgrA.confirmPair(accB, '').ok, false);
    assert.equal(mgrA.getPublicState().peers.find((p) => p.accountId === accB).status, 'mismatch');

    assert.ok(await waitFor(() => Boolean(mgrSpoofB.getPublicState().peers.find((p) => p.accountId === accA)?.pairingCode)));
    const newCodeB = mgrSpoofB.getPublicState().peers.find((p) => p.accountId === accA).pairingCode;
    assert.equal(mismatchPeerA.pairingCode, newCodeB);
    assert.equal(mgrA.confirmPair(accB, mismatchPeerA.pairingCode).ok, true);
    await new Promise((r) => setTimeout(r, 60));
    // 仅单方确认新码时仍处于 mismatch，不允许提前覆盖绑定
    assert.equal(mgrA.getPublicState().peers.find((p) => p.accountId === accB).status, 'mismatch');
    assert.equal(mgrSpoofB.confirmPair(accA, newCodeB).ok, true);
    assert.ok(
      await waitFor(
        () =>
          mgrA.getPublicState().peers.find((p) => p.accountId === accB)?.status === 'trusted' &&
          mgrA.getPublicState().peers.find((p) => p.accountId === accB)?.hasSummary === true,
      ),
      'Mismatched peer should re-bind only after both sides verify the new pairing code',
    );
    assert.equal(deriveRoomLookupId('TENCENT_NJ100', ''), null);
  } finally {
    mgrA.dispose();
    mgrIntruder.dispose();
    mgrSpoofB.dispose();
    await relay.stop();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirIntruder, { recursive: true, force: true });
    fs.rmSync(dirClone, { recursive: true, force: true });
  }
});

test('v0.15.0 anti-replay rejects duplicate msgId and expired timestamp envelopes', async () => {
  const captured = [];
  const relay = createSquadRelayServer({
    port: 0,
    host: '127.0.0.1',
    onEnvelope: (evt) => captured.push(evt),
  });
  const { url: relayUrl } = await relay.start();
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v015-rep-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v015-rep-b-'));

  const hashA = hashPuuid('puuid-rep-a');
  const hashB = hashPuuid('puuid-rep-b');
  const accA = `TENCENT_NJ100:${hashA}`;
  const accB = `TENCENT_NJ100:${hashB}`;
  const partyId = 'party-replay-test';
  const rl = deriveRoomLookupId('TENCENT_NJ100', partyId);

  const mgrA = createSquadManager({ cacheDir: dirA, maxEnvelopeSkewMs: 5000 });
  const mgrB = createSquadManager({ cacheDir: dirB, maxEnvelopeSkewMs: 5000 });

  try {
    mgrA.updateConfig({ enabled: true, relayUrl, displayLabel: '甲' });
    mgrB.updateConfig({ enabled: true, relayUrl, displayLabel: '乙' });
    mgrA.setAccount({ accountKey: accA, memberHash: hashA, sgpServerId: 'TENCENT_NJ100' });
    mgrB.setAccount({ accountKey: accB, memberHash: hashB, sgpServerId: 'TENCENT_NJ100' });
    mgrA.updateLocalSummary(makeSummary(0));
    mgrB.updateLocalSummary(makeSummary(1));
    mgrA.updateLocalRoom({ inLobby: true, partyId, memberHashes: [hashA, hashB] });
    mgrB.updateLocalRoom({ inLobby: true, partyId, memberHashes: [hashA, hashB] });

    assert.ok(await waitFor(() => Boolean(mgrA.getPublicState().peers.find((p) => p.accountId === accB)?.pairingCode)));
    const code = mgrA.getPublicState().peers.find((p) => p.accountId === accB).pairingCode;
    mgrA.confirmPair(accB, code);
    mgrB.confirmPair(accA, code);
    assert.ok(await waitFor(() => mgrA.getPublicState().peers.find((p) => p.accountId === accB)?.status === 'trusted'));

    // 1. 触发一次撤销并捕获真实已签名的 TRUST_REVOKE 信封
    mgrA.revokePeer(accB);
    assert.ok(await waitFor(() => mgrB.getPublicState().peers.find((p) => p.accountId === accA)?.status === 'discovered'));
    const revokeEvt = captured.find((e) => e.envelope?.type === 'TRUST_REVOKE' && e.fromAccountId === accA);
    assert.ok(revokeEvt);

    // 重新互信
    const newCode = mgrA.getPublicState().peers.find((p) => p.accountId === accB).pairingCode;
    mgrA.confirmPair(accB, newCode);
    mgrB.confirmPair(accA, newCode);
    assert.ok(await waitFor(() => mgrB.getPublicState().peers.find((p) => p.accountId === accA)?.status === 'trusted'));

    // 2. 重放刚才那条合法签名的 TRUST_REVOKE → 必须因重复 msgId 被丢弃，信任保持不变
    await fetch(`${relayUrl}/relay/v1/rooms/${rl}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fromAccountId: accA,
        fromClientId: 'replay-attacker',
        toAccountId: accB,
        envelope: revokeEvt.envelope,
      }),
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(mgrB.getPublicState().peers.find((p) => p.accountId === accA)?.status, 'trusted');

    // 3. 构造一条有效签名但时间戳已过期的 TRUST_REVOKE → 必须因超时间窗口被丢弃
    const { getPublicIdentityCard, signEnvelope } = await import('../src/lib/squad-trust.mjs');
    const storeA = loadOrCreateSquadIdentity(dirA, accA, hashA);
    const expiredPayload = {
      protocolVersion: 1,
      type: 'TRUST_REVOKE',
      roomLookupId: rl,
      fromAccountId: accA,
      senderCard: getPublicIdentityCard(storeA, '甲'),
      msgId: 'expired-unique-msg-id-0001',
      ts: Date.now() - 60_000,
      body: { toAccountId: accB },
    };
    const expiredEnv = { ...expiredPayload, sig: signEnvelope(storeA, expiredPayload) };
    await fetch(`${relayUrl}/relay/v1/rooms/${rl}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fromAccountId: accA,
        fromClientId: 'replay-attacker',
        toAccountId: accB,
        envelope: expiredEnv,
      }),
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(mgrB.getPublicState().peers.find((p) => p.accountId === accA)?.status, 'trusted');
  } finally {
    mgrA.dispose();
    mgrB.dispose();
    await relay.stop();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});
