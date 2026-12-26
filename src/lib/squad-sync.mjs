/**
 * 三人小队加密摘要同步与统一团队方案管理器（v0.16.0 + v0.17.0）
 * - 仅在「双方已绑定互信 + 当前均在本机 LCU 同房成员列表中」时共享加密分析摘要
 * - 绝不经第三方转发未授权档案；两两互信正常同步，三组全部互信才启用三人统一决策
 * - 由字典序最小 accountId 作为确定性协调者计算带版本号与轮次的 teamPlan，断线/乱序/版本不兼容不阻塞本地 BP
 */

import crypto from 'node:crypto';
import {
  SQUAD_PROTOCOL_VERSION,
  bindingFingerprint,
  decryptPairwisePayload,
  derivePairingCode,
  deriveRoomLookupId,
  encryptPairwisePayload,
  getPublicIdentityCard,
  loadOrCreateSquadIdentity,
  loadSquadConfig,
  recordTrustedPeer,
  revokeTrustedPeer,
  saveSquadConfig,
  saveSquadTrustStore,
  signEnvelope,
  verifyEnvelopeSignature,
  verifyTrustedPeerBinding,
} from './squad-trust.mjs';
import { createSquadRelayClient } from './squad-relay.mjs';
import { evaluateBpTrioSwap, isRoleAssignedQueue, planLobbyTrioRoles } from './trio-roles.mjs';
import { computeTrioDraftPlan } from './trio-draft.mjs';

const DEFAULT_MAX_ENVELOPE_SKEW_MS = 2 * 60 * 1000;
const MAX_SEEN_MSG_IDS = 2000;

function digestJson(val) {
  return crypto.createHash('sha256').update(JSON.stringify(val ?? null)).digest('hex').slice(0, 16);
}

function summaryContentDigest(summary) {
  if (!summary || typeof summary !== 'object') return '';
  const { updatedAt, ...rest } = summary;
  return digestJson(rest);
}

export function createSquadManager({
  cacheDir,
  getDataset = () => null,
  getCnStats = () => null,
  onStateChange = () => {},
  onTrialFeedback = () => {},
  logger = null,
  relayClientFactory = null,
  maxEnvelopeSkewMs = DEFAULT_MAX_ENVELOPE_SKEW_MS,
  relayIdleTimeoutMs = 45000,
} = {}) {
  const createRelay = relayClientFactory || createSquadRelayClient;
  let config = loadSquadConfig(cacheDir);

  let store = null; // per-account identity & trust store
  let sgpServerId = null;
  let clientId = crypto.randomBytes(8).toString('hex');

  let roomState = {
    inLobby: false,
    inChampSelect: false,
    queueId: null,
    benchEnabled: false,
    partyId: null,
    roomLookupId: null,
    memberHashes: new Set(),
    bpSeatsByMemberHash: {},
    bpBoard: null,
    boardDigest: '',
  };

  let relayClient = null;
  let relayConnected = false;
  let relayError = null;
  let helloTimer = null;

  let localSummary = null;
  let localSummaryContentDigest = '';
  let localSummaryVersion = 0;

  /**
   * @type {Map<string, {
   *   card: any,
   *   nonce: string,
   *   localNonce: string,
   *   pairingCode: string,
   *   fingerprint: string,
   *   status: 'discovered'|'trusted'|'rejected'|'mismatch'|'wrong_room',
   *   reason: string|null,
   *   localConfirmed: boolean,
   *   remoteConfirmed: boolean,
   *   remoteConfirmedCode: string|null,
   *   remoteConfirmedFp: string|null,
   *   summary: any|null,
   *   summaryVersion: number,
   *   summaryUpdatedAt: string|null,
   *   trustedAccountsClaim: string[],
   * }>}
   */
  const peers = new Map();
  const incompatiblePeers = new Map(); // accountId -> { protocolVersion, seenAt }
  const declinedProposalKeys = new Set();
  const seenMsgIds = new Map(); // msgId -> seenAtMs

  function rememberMsgId(msgId, nowMs) {
    for (const [id, ts] of seenMsgIds.entries()) {
      if (nowMs - ts > maxEnvelopeSkewMs * 2) seenMsgIds.delete(id);
    }
    if (seenMsgIds.has(msgId)) return false;
    seenMsgIds.set(msgId, nowMs);
    if (seenMsgIds.size > MAX_SEEN_MSG_IDS) {
      const oldestKey = seenMsgIds.keys().next().value;
      seenMsgIds.delete(oldestKey);
    }
    return true;
  }

  let teamPlan = null;
  let localPlanVersion = 0;
  let lastAcceptedPlanVersion = 0;
  let turnSeq = 0;

  function logWarn(msg) {
    logger?.warn?.('squad', msg);
  }

  function notify() {
    try {
      onStateChange(getPublicState());
    } catch {
      // ignore listener errors
    }
  }

  function getMyCard() {
    if (!store) return null;
    return getPublicIdentityCard(store, config.displayLabel || store.accountId.slice(-6));
  }

  function makeSignedEnvelope(type, body, extra = {}) {
    if (!store || !roomState.roomLookupId) return null;
    const card = getMyCard();
    const payload = {
      protocolVersion: SQUAD_PROTOCOL_VERSION,
      type,
      roomLookupId: roomState.roomLookupId,
      fromAccountId: store.accountId,
      senderCard: card,
      msgId: crypto.randomBytes(12).toString('hex'),
      ts: Date.now(),
      body,
      ...extra,
    };
    const sig = signEnvelope(store, payload);
    return { ...payload, sig };
  }

  function isPeerAuthorizedNow(peer) {
    if (!peer || !store || !roomState.roomLookupId) return false;
    if (peer.status !== 'trusted') return false;
    if (!roomState.memberHashes.has(peer.card.memberHash)) return false;
    return verifyTrustedPeerBinding(store, peer.card).trusted;
  }

  function sendEncryptedToPeer(peer, type, plainObj) {
    if (!relayClient || !isPeerAuthorizedNow(peer)) return false;
    const cipherBox = encryptPairwisePayload(store, peer.card, roomState.roomLookupId, plainObj);
    const env = makeSignedEnvelope(type, { cipherBox, toAccountId: peer.card.accountId });
    if (!env) return false;
    void relayClient.send(peer.card.accountId, env);
    return true;
  }

  function sendDirectSigned(peerCard, type, body) {
    if (!relayClient || !store || !roomState.roomLookupId) return false;
    const env = makeSignedEnvelope(type, { ...body, toAccountId: peerCard.accountId });
    if (!env) return false;
    void relayClient.send(peerCard.accountId, env);
    return true;
  }

  function broadcastHello() {
    if (!relayClient || !store || !roomState.roomLookupId) return;
    // 为每位已知对端保持本端 nonce 稳定，新发现时再生成
    const env = makeSignedEnvelope('HELLO', {
      helloNonce: getLocalHelloNonce(),
    });
    if (env) {
      void relayClient.send(null, env);
    }
  }

  let myHelloNonce = crypto.randomBytes(12).toString('hex');
  function getLocalHelloNonce() {
    return myHelloNonce;
  }

  function pushSummaryToPeer(peer) {
    if (!localSummary || !isPeerAuthorizedNow(peer)) return;
    sendEncryptedToPeer(peer, 'SUMMARY_SYNC', {
      summaryVersion: localSummaryVersion,
      sentAt: new Date().toISOString(),
      summary: localSummary,
    });
  }

  function pushSummaryToAllTrusted() {
    if (!localSummary) return;
    for (const peer of peers.values()) {
      if (isPeerAuthorizedNow(peer)) {
        pushSummaryToPeer(peer);
      }
    }
  }

  function buildMyTrustedClaimList() {
    const out = [];
    for (const peer of peers.values()) {
      if (isPeerAuthorizedNow(peer)) out.push(peer.card.accountId);
    }
    out.sort();
    return out;
  }

  function pushTrustClaimToAllTrusted() {
    const trustedIds = buildMyTrustedClaimList();
    for (const peer of peers.values()) {
      if (isPeerAuthorizedNow(peer)) {
        sendEncryptedToPeer(peer, 'TRUST_GRAPH_CLAIM', { trustedIds });
      }
    }
  }

  function computeTrustGraph() {
    if (!store) {
      return {
        fullTrioTrusted: false,
        trioAccountIds: [],
        electedCoordinator: null,
        missingTrustPairs: [],
        verifiedEdges: [],
      };
    }
    const myId = store.accountId;
    const roomTrustedPeers = Array.from(peers.values())
      .filter((p) => isPeerAuthorizedNow(p))
      .sort((a, b) => a.card.accountId.localeCompare(b.card.accountId));

    const labelOf = (id) => {
      if (id === myId) return config.displayLabel || myId.slice(-6);
      const p = peers.get(id);
      return p?.card?.displayLabel || id.slice(-6);
    };

    const verifiedEdges = [];
    for (const p of roomTrustedPeers) {
      verifiedEdges.push([myId, p.card.accountId].sort());
    }

    const roomPeerIds = Array.from(peers.values())
      .filter((p) => roomState.memberHashes.has(p.card.memberHash) && p.status !== 'wrong_room')
      .map((p) => p.card.accountId)
      .sort();

    if (roomTrustedPeers.length === 2) {
      const [p1, p2] = roomTrustedPeers;
      const p1TrustsP2 = p1.trustedAccountsClaim.includes(p2.card.accountId);
      const p2TrustsP1 = p2.trustedAccountsClaim.includes(myId) && p2.trustedAccountsClaim.includes(p1.card.accountId);
      const p1TrustsMe = p1.trustedAccountsClaim.includes(myId);
      if (p1TrustsP2 && p2TrustsP1 && p1TrustsMe) {
        const trioAccountIds = [myId, p1.card.accountId, p2.card.accountId].sort();
        return {
          fullTrioTrusted: true,
          trioAccountIds,
          electedCoordinator: trioAccountIds[0],
          missingTrustPairs: [],
          verifiedEdges: [
            [myId, p1.card.accountId].sort(),
            [myId, p2.card.accountId].sort(),
            [p1.card.accountId, p2.card.accountId].sort(),
          ],
        };
      }
      const missingTrustPairs = [];
      if (!p1TrustsP2 || !p2TrustsP1) {
        missingTrustPairs.push({
          aAccountId: p1.card.accountId,
          bAccountId: p2.card.accountId,
          label: `${labelOf(p1.card.accountId)} 与 ${labelOf(p2.card.accountId)}`,
        });
      }
      return {
        fullTrioTrusted: false,
        trioAccountIds: [myId, p1.card.accountId, p2.card.accountId].sort(),
        electedCoordinator: null,
        missingTrustPairs,
        verifiedEdges,
      };
    }

    const missingTrustPairs = [];
    for (const pid of roomPeerIds) {
      const p = peers.get(pid);
      if (!p || !isPeerAuthorizedNow(p)) {
        missingTrustPairs.push({
          aAccountId: myId,
          bAccountId: pid,
          label: `你与 ${labelOf(pid)}`,
        });
      }
    }
    return {
      fullTrioTrusted: false,
      trioAccountIds: [],
      electedCoordinator: null,
      missingTrustPairs,
      verifiedEdges,
    };
  }

  function invalidatePlan(reason) {
    if (teamPlan && !teamPlan.stale) {
      teamPlan = {
        ...teamPlan,
        stale: true,
        invalidatedReason: reason,
      };
    }
  }

  function maybeRecomputeAndBroadcastPlan({ bumpTurn = false } = {}) {
    if (!store || !roomState.roomLookupId) return;
    if (bumpTurn) turnSeq += 1;

    const tg = computeTrustGraph();
    if (!tg.fullTrioTrusted) {
      if (teamPlan) invalidatePlan('trust_incomplete');
      return;
    }
    if (tg.electedCoordinator !== store.accountId) {
      return;
    }

    const trioMembers = [];
    for (const accId of tg.trioAccountIds) {
      if (accId === store.accountId) {
        if (!localSummary) return;
        trioMembers.push({
          accountId: accId,
          memberHash: store.memberHash,
          label: config.displayLabel || accId.slice(-6),
          summary: localSummary,
        });
      } else {
        const peer = peers.get(accId);
        if (!peer || !isPeerAuthorizedNow(peer) || !peer.summary) return;
        trioMembers.push({
          accountId: accId,
          memberHash: peer.card.memberHash,
          label: peer.card.displayLabel || accId.slice(-6),
          summary: peer.summary,
        });
      }
    }

    const dataset = getDataset?.() || null;
    const cnStats = getCnStats?.() || null;
    const declinedArr = Array.from(declinedProposalKeys).sort();
    const inputsDigest = digestJson({
      roomLookupId: roomState.roomLookupId,
      trioAccountIds: tg.trioAccountIds,
      summaries: trioMembers.map((m) => [m.accountId, summaryContentDigest(m.summary)]),
      inChampSelect: roomState.inChampSelect,
      queueId: roomState.queueId,
      benchEnabled: roomState.benchEnabled,
      bpSeats: roomState.bpSeatsByMemberHash,
      boardDigest: roomState.boardDigest,
      bpBoardDigest: roomState.bpBoard ? digestJson(roomState.bpBoard) : '',
      cnStatsStamp: cnStats?.fetchedAt || null,
      declinedArr,
    });

    // 先比对输入摘要，内容未变化时跳过完整的分路规划与换位计算
    if (
      teamPlan &&
      !teamPlan.stale &&
      teamPlan.inputsDigest === inputsDigest &&
      teamPlan.coordinatorAccountId === store.accountId
    ) {
      return;
    }

    const lobbyPlan = planLobbyTrioRoles({ members: trioMembers, dataset });

    let bpSwap = null;
    let trioDraft = null;
    if (roomState.inChampSelect && isRoleAssignedQueue(roomState.queueId, roomState.benchEnabled)) {
      const assignedRolesByAccountId = {};
      for (const m of trioMembers) {
        const r = roomState.bpSeatsByMemberHash[m.memberHash];
        assignedRolesByAccountId[m.accountId] = Number.isInteger(r) && r >= 0 && r <= 4 ? r : null;
      }
      bpSwap = evaluateBpTrioSwap({
        members: trioMembers,
        assignedRolesByAccountId,
        dataset,
        declinedProposalKeys: declinedArr,
      });
      if (dataset && roomState.bpBoard) {
        trioDraft = computeTrioDraftPlan({
          members: trioMembers,
          board: roomState.bpBoard,
          dataset,
          cnStats,
        });
      }
    }

    localPlanVersion = Math.max(localPlanVersion, lastAcceptedPlanVersion) + 1;
    lastAcceptedPlanVersion = localPlanVersion;
    const nextPlan = {
      protocolVersion: SQUAD_PROTOCOL_VERSION,
      roomLookupId: roomState.roomLookupId,
      planVersion: localPlanVersion,
      turnSeq,
      coordinatorAccountId: store.accountId,
      inputsDigest,
      generatedAt: new Date().toISOString(),
      inChampSelect: roomState.inChampSelect,
      declinedProposalKeys: declinedArr,
      lobbyPlan,
      bpSwap,
      trioDraft,
      stale: false,
      invalidatedReason: null,
    };
    teamPlan = nextPlan;

    for (const accId of tg.trioAccountIds) {
      if (accId === store.accountId) continue;
      const peer = peers.get(accId);
      if (peer && isPeerAuthorizedNow(peer)) {
        sendEncryptedToPeer(peer, 'TEAM_PLAN', { plan: nextPlan });
      }
    }
  }

  function promoteIfMutuallyConfirmed(peer) {
    if (!peer || !store) return;
    if (!peer.localConfirmed || !peer.remoteConfirmed) return;
    const myFp = bindingFingerprint(getMyCard());
    if (
      peer.remoteConfirmedCode !== peer.pairingCode ||
      peer.remoteConfirmedSenderFp !== peer.fingerprint ||
      peer.remoteConfirmedTargetFp !== myFp
    ) {
      return;
    }
    if (!roomState.memberHashes.has(peer.card.memberHash)) {
      peer.status = 'wrong_room';
      peer.reason = '对方不在当前本机房间成员列表中';
      return;
    }
    recordTrustedPeer(store, peer.card, peer.pairingCode);
    saveSquadTrustStore(cacheDir, store.accountId, store);
    peer.status = 'trusted';
    peer.reason = null;
    pushSummaryToPeer(peer);
    pushTrustClaimToAllTrusted();
    maybeRecomputeAndBroadcastPlan();
  }

  function handleEnvelope(env) {
    if (!env || typeof env !== 'object' || !store || !roomState.roomLookupId) return;
    const senderCard = env.senderCard;
    if (!senderCard?.accountId || senderCard.accountId === store.accountId) return;

    if (env.protocolVersion !== SQUAD_PROTOCOL_VERSION) {
      incompatiblePeers.set(senderCard.accountId, {
        protocolVersion: env.protocolVersion ?? 'unknown',
        seenAt: new Date().toISOString(),
      });
      logWarn(`收到不兼容协议版本 ${env.protocolVersion}（来自 ${senderCard.accountId.slice(-6)}），已忽略`);
      notify();
      return;
    }

    if (env.roomLookupId !== roomState.roomLookupId) return;
    if (env.fromAccountId !== senderCard.accountId) return;

    const { sig, ...unsignedPayload } = env;
    if (!verifyEnvelopeSignature(senderCard.signPubKey, unsignedPayload, sig)) {
      logWarn(`签名校验失败，已丢弃消息 ${env.type}（来自 ${senderCard.accountId.slice(-6)}）`);
      return;
    }

    // 防重放校验：要求有效时间窗口与唯一一次性 msgId（签名已覆盖）
    const nowMs = Date.now();
    const envTs = Number(env.ts);
    const msgId = typeof env.msgId === 'string' ? env.msgId.trim() : '';
    if (!Number.isFinite(envTs) || Math.abs(nowMs - envTs) > maxEnvelopeSkewMs) {
      logWarn(`消息时间戳超出允许窗口，已丢弃 ${env.type}（来自 ${senderCard.accountId.slice(-6)}）`);
      return;
    }
    if (msgId.length < 12 || !rememberMsgId(msgId, nowMs)) {
      logWarn(`检测到重复或无效 msgId，已丢弃 ${env.type}（来自 ${senderCard.accountId.slice(-6)}）`);
      return;
    }

    // 房间成员核验：必须出现在本机 LCU 当前房间成员名单中
    const inLocalRoom = roomState.memberHashes.has(senderCard.memberHash);
    if (!inLocalRoom) {
      peers.set(senderCard.accountId, {
        card: senderCard,
        nonce: env.body?.helloNonce || '',
        localNonce: myHelloNonce,
        pairingCode: '',
        fingerprint: bindingFingerprint(senderCard),
        status: 'wrong_room',
        reason: '未在本机 LCU 同房成员列表中找到该成员，已禁止共享',
        localConfirmed: false,
        remoteConfirmed: false,
        remoteConfirmedCode: null,
        remoteConfirmedSenderFp: null,
        remoteConfirmedTargetFp: null,
        summary: null,
        summaryVersion: 0,
        summaryUpdatedAt: null,
        trustedAccountsClaim: [],
      });
      notify();
      return;
    }

    // 若消息带定向收件人且不是本机，直接丢弃（绝不转发或越权读取）
    if (env.body?.toAccountId && env.body.toAccountId !== store.accountId) {
      return;
    }

    const type = env.type;
    if (type === 'HELLO') {
      const helloNonce = String(env.body?.helloNonce || '');
      const existing = peers.get(senderCard.accountId);
      const trustCheck = verifyTrustedPeerBinding(store, senderCard);
      const myCard = getMyCard();
      const pairingCode = derivePairingCode(myCard, myHelloNonce, senderCard, helloNonce);
      const fp = bindingFingerprint(senderCard);

      const nextPeer = existing
        ? {
            ...existing,
            card: senderCard,
            nonce: helloNonce,
            localNonce: myHelloNonce,
            pairingCode,
            fingerprint: fp,
            lastHelloTs: envTs,
          }
        : {
            card: senderCard,
            nonce: helloNonce,
            localNonce: myHelloNonce,
            pairingCode,
            fingerprint: fp,
            lastHelloTs: envTs,
            status: 'discovered',
            reason: null,
            localConfirmed: false,
            remoteConfirmed: false,
            remoteConfirmedCode: null,
            remoteConfirmedSenderFp: null,
            remoteConfirmedTargetFp: null,
            summary: null,
            summaryVersion: 0,
            summaryUpdatedAt: null,
            trustedAccountsClaim: [],
          };

      if (trustCheck.trusted) {
        nextPeer.status = 'trusted';
        nextPeer.reason = null;
        nextPeer.localConfirmed = true;
        nextPeer.remoteConfirmed = true;
        peers.set(senderCard.accountId, nextPeer);
        // 协调者重启（新 helloNonce 且时间戳严格更新）时重置已接受方案版本号
        if (existing && existing.nonce !== helloNonce && envTs > (existing.lastHelloTs || 0)) {
          const tgAfter = computeTrustGraph();
          if (tgAfter.electedCoordinator === senderCard.accountId) {
            lastAcceptedPlanVersion = 0;
          }
        }
        // 仅在首次发现或对方 nonce 变化时回发 HELLO 与加密摘要，避免循环风暴
        if (!existing || existing.nonce !== helloNonce || existing.status !== 'trusted') {
          sendDirectSigned(senderCard, 'HELLO', { helloNonce: myHelloNonce });
          pushSummaryToPeer(nextPeer);
          pushTrustClaimToAllTrusted();
          maybeRecomputeAndBroadcastPlan();
        }
      } else if (trustCheck.reason === 'not_paired') {
        if (nextPeer.status !== 'rejected') {
          nextPeer.status = 'discovered';
          nextPeer.reason = null;
        }
        peers.set(senderCard.accountId, nextPeer);
        if (!existing || existing.nonce !== helloNonce) {
          sendDirectSigned(senderCard, 'HELLO', { helloNonce: myHelloNonce });
        }
      } else {
        // 已绑定身份但密钥/设备/成员哈希不匹配 → 停止共享并警告
        nextPeer.status = 'mismatch';
        nextPeer.reason =
          trustCheck.reason === 'device_mismatch'
            ? '对方设备已变化，请重新核对配对码绑定'
            : '对方身份密钥与本地绑定记录不一致，已停止共享';
        nextPeer.summary = null;
        nextPeer.trustedAccountsClaim = [];
        peers.set(senderCard.accountId, nextPeer);
        invalidatePlan('identity_mismatch');
      }
      notify();
      return;
    }

    const peer = peers.get(senderCard.accountId);
    if (!peer) return;

    // 防止已绑定对端被中途替换密钥
    if (peer.fingerprint !== bindingFingerprint(senderCard)) {
      peer.status = 'mismatch';
      peer.reason = '收到不一致的身份指纹，已停止共享';
      peer.summary = null;
      peer.trustedAccountsClaim = [];
      invalidatePlan('identity_mismatch');
      notify();
      return;
    }

    if (type === 'PAIR_CONFIRM') {
      peer.remoteConfirmed = true;
      peer.remoteConfirmedCode = String(env.body?.pairingCode || '');
      peer.remoteConfirmedSenderFp = String(env.body?.senderFingerprint || '');
      peer.remoteConfirmedTargetFp = String(env.body?.targetFingerprint || '');
      promoteIfMutuallyConfirmed(peer);
      notify();
      return;
    }

    if (type === 'PAIR_REJECT') {
      peer.status = 'rejected';
      peer.reason = '对方拒绝了配对请求';
      peer.localConfirmed = false;
      peer.remoteConfirmed = false;
      peer.summary = null;
      peer.trustedAccountsClaim = [];
      invalidatePlan('pair_rejected');
      notify();
      return;
    }

    if (type === 'TRUST_REVOKE') {
      revokeTrustedPeer(store, senderCard.accountId);
      saveSquadTrustStore(cacheDir, store.accountId, store);
      peer.status = 'discovered';
      peer.reason = '对方已解除信任';
      peer.localConfirmed = false;
      peer.remoteConfirmed = false;
      peer.remoteConfirmedCode = null;
      peer.remoteConfirmedSenderFp = null;
      peer.remoteConfirmedTargetFp = null;
      peer.summary = null;
      peer.summaryVersion = 0;
      peer.summaryUpdatedAt = null;
      peer.trustedAccountsClaim = [];
      invalidatePlan('trust_revoked');
      pushTrustClaimToAllTrusted();
      notify();
      return;
    }

    // 以下全部加密业务消息均要求严格互信且同房
    if (!isPeerAuthorizedNow(peer)) return;

    let decrypted;
    try {
      decrypted = decryptPairwisePayload(store, peer.card, roomState.roomLookupId, env.body?.cipherBox);
    } catch {
      logWarn(`解密失败，已丢弃消息 ${type}（来自 ${senderCard.accountId.slice(-6)}）`);
      return;
    }

    if (type === 'SUMMARY_SYNC') {
      const ver = Number(decrypted?.summaryVersion || 0);
      if (ver >= peer.summaryVersion && decrypted?.summary && typeof decrypted.summary === 'object') {
        peer.summary = decrypted.summary;
        peer.summaryVersion = ver;
        peer.summaryUpdatedAt = decrypted.sentAt || new Date().toISOString();
        maybeRecomputeAndBroadcastPlan();
        notify();
      }
      return;
    }

    if (type === 'TRUST_GRAPH_CLAIM') {
      const list = Array.isArray(decrypted?.trustedIds)
        ? decrypted.trustedIds.filter((id) => typeof id === 'string')
        : [];
      peer.trustedAccountsClaim = list;
      maybeRecomputeAndBroadcastPlan();
      notify();
      return;
    }

    if (type === 'BP_SWAP_DECLINE') {
      const pk = typeof decrypted?.proposalKey === 'string' ? decrypted.proposalKey : '';
      if (pk) {
        declinedProposalKeys.add(pk);
        maybeRecomputeAndBroadcastPlan();
        notify();
      }
      return;
    }

    if (type === 'TRIAL_FEEDBACK') {
      const fb = decrypted?.feedback;
      if (fb && typeof fb === 'object' && typeof fb.trialId === 'string' && fb.trialId.trim()) {
        try {
          onTrialFeedback({
            fromAccountId: senderCard.accountId,
            senderLabel: peer.card.displayLabel || senderCard.accountId.slice(-6),
            feedback: fb,
          });
        } catch {
          // ignore listener errors
        }
        notify();
      }
      return;
    }

    if (type === 'TEAM_PLAN') {
      const incoming = decrypted?.plan;
      if (!incoming || typeof incoming !== 'object') return;
      if (incoming.protocolVersion !== SQUAD_PROTOCOL_VERSION) return;
      if (incoming.roomLookupId !== roomState.roomLookupId) return;

      const tg = computeTrustGraph();
      if (!tg.fullTrioTrusted || incoming.coordinatorAccountId !== tg.electedCoordinator) {
        return;
      }
      // 丢弃乱序或过期方案
      const ver = Number(incoming.planVersion || 0);
      if (!Number.isInteger(ver) || ver <= lastAcceptedPlanVersion) {
        return;
      }
      lastAcceptedPlanVersion = ver;
      if (Array.isArray(incoming.declinedProposalKeys)) {
        for (const k of incoming.declinedProposalKeys) declinedProposalKeys.add(k);
      }
      teamPlan = { ...incoming, stale: false, invalidatedReason: null };
      notify();
    }
  }

  function handlePeerLeft(evt) {
    const accId = String(evt?.accountId || '');
    if (!accId || !peers.has(accId)) return;
    const p = peers.get(accId);
    p.summary = null;
    p.summaryVersion = 0;
    p.trustedAccountsClaim = [];
    peers.delete(accId);
    invalidatePlan('peer_left');
    pushTrustClaimToAllTrusted();
    notify();
  }

  function closeRelay() {
    if (helloTimer) {
      clearTimeout(helloTimer);
      helloTimer = null;
    }
    if (relayClient) {
      relayClient.close();
      relayClient = null;
    }
    relayConnected = false;
  }

  function ensureRelayConnection() {
    if (!config.enabled || !config.relayUrl || !store || !roomState.roomLookupId) {
      closeRelay();
      return;
    }
    if (relayClient) return;
    relayClient = createRelay({
      relayUrl: config.relayUrl,
      roomLookupId: roomState.roomLookupId,
      accountId: store.accountId,
      clientId,
      idleTimeoutMs: relayIdleTimeoutMs,
      onEnvelope: handleEnvelope,
      onPeerLeft: handlePeerLeft,
      onPeerJoined: () => broadcastHello(),
      onStatus: ({ connected, error }) => {
        const wasConnected = relayConnected;
        relayConnected = connected;
        relayError = error || null;
        if (!connected && wasConnected) {
          invalidatePlan('disconnected');
        }
        if (connected && !wasConnected) {
          broadcastHello();
          pushSummaryToAllTrusted();
          pushTrustClaimToAllTrusted();
          maybeRecomputeAndBroadcastPlan();
        }
        notify();
      },
    });
  }

  function resetRoomRuntime(reason = 'left_room') {
    closeRelay();
    peers.clear();
    declinedProposalKeys.clear();
    incompatiblePeers.clear();
    seenMsgIds.clear();
    teamPlan = null;
    localPlanVersion = 0;
    lastAcceptedPlanVersion = 0;
    turnSeq = 0;
    myHelloNonce = crypto.randomBytes(12).toString('hex');
    if (reason) notify();
  }

  function setAccount({ accountKey, memberHash, sgpServerId: serverId, displayLabel = '' }) {
    if (!accountKey) {
      clearAccount();
      return;
    }
    if (store?.accountId === accountKey && store.memberHash === memberHash) return;
    resetRoomRuntime('account_switched');
    store = loadOrCreateSquadIdentity(cacheDir, accountKey, memberHash);
    sgpServerId = serverId || null;
    clientId = crypto.randomBytes(8).toString('hex');
    if (displayLabel && !config.displayLabel) {
      // keep displayLabel transient only if config has none
      store._transientLabel = displayLabel;
    }
    notify();
  }

  function clearAccount() {
    resetRoomRuntime('disconnected');
    store = null;
    sgpServerId = null;
    localSummary = null;
    localSummaryContentDigest = '';
    localSummaryVersion = 0;
    roomState = {
      inLobby: false,
      inChampSelect: false,
      queueId: null,
      benchEnabled: false,
      partyId: null,
      roomLookupId: null,
      memberHashes: new Set(),
      bpSeatsByMemberHash: {},
      bpBoard: null,
      boardDigest: '',
    };
    notify();
  }

  function updateConfig(patch) {
    const prevUrl = config.relayUrl;
    const prevEnabled = config.enabled;
    config = saveSquadConfig(cacheDir, {
      enabled: patch?.enabled !== undefined ? patch.enabled : config.enabled,
      relayUrl: patch?.relayUrl !== undefined ? patch.relayUrl : config.relayUrl,
      displayLabel: patch?.displayLabel !== undefined ? patch.displayLabel : config.displayLabel,
    });
    if (prevEnabled !== config.enabled || prevUrl !== config.relayUrl) {
      closeRelay();
      if (config.enabled && config.relayUrl && store && roomState.roomLookupId) {
        ensureRelayConnection();
      } else {
        invalidatePlan('sync_disabled');
      }
    }
    notify();
    return config;
  }

  function updateLocalRoom({
    inLobby = false,
    partyId = null,
    memberHashes = [],
    inChampSelect = false,
    queueId = null,
    benchEnabled = false,
    bpSeatsByMemberHash = {},
    bpBoard = null,
    boardDigest = '',
  } = {}) {
    const nextHashes = new Set((Array.isArray(memberHashes) ? memberHashes : []).filter(Boolean));
    const enteringNewParty = Boolean(inLobby && partyId && partyId !== roomState.partyId);
    const leavingAll = !inLobby && !inChampSelect;
    const prevBpSig = JSON.stringify(roomState.bpSeatsByMemberHash);
    const nextBpSig = JSON.stringify(bpSeatsByMemberHash || {});
    const prevBoardSig = roomState.bpBoard ? digestJson(roomState.bpBoard) : '';
    const nextBoardSig = bpBoard ? digestJson(bpBoard) : '';
    const nextQueueId = queueId !== undefined ? queueId : roomState.queueId;
    const nextBench = Boolean(benchEnabled);
    const bpChanged =
      prevBpSig !== nextBpSig ||
      prevBoardSig !== nextBoardSig ||
      roomState.boardDigest !== boardDigest ||
      roomState.inChampSelect !== Boolean(inChampSelect) ||
      roomState.queueId !== nextQueueId ||
      roomState.benchEnabled !== nextBench;

    if (leavingAll || enteringNewParty) {
      const nextRoomLookupId = inLobby && partyId ? deriveRoomLookupId(sgpServerId, partyId) : null;
      resetRoomRuntime(leavingAll ? 'left_room' : 'room_changed');
      roomState = {
        inLobby: Boolean(inLobby),
        inChampSelect: Boolean(inChampSelect),
        queueId: nextQueueId ?? null,
        benchEnabled: nextBench,
        partyId: inLobby && partyId ? String(partyId) : null,
        roomLookupId: nextRoomLookupId,
        memberHashes: nextHashes,
        bpSeatsByMemberHash: { ...(bpSeatsByMemberHash || {}) },
        bpBoard: bpBoard || null,
        boardDigest: String(boardDigest || ''),
      };
      if (nextRoomLookupId && config.enabled && config.relayUrl && store) {
        ensureRelayConnection();
      }
      notify();
      return;
    }

    // 选人阶段从大厅延续同一个 partyId 与 roomLookupId
    const wasInCs = roomState.inChampSelect;
    roomState.inLobby = Boolean(inLobby);
    roomState.inChampSelect = Boolean(inChampSelect);
    roomState.queueId = nextQueueId ?? null;
    roomState.benchEnabled = nextBench;
    if (nextHashes.size > 0) {
      roomState.memberHashes = nextHashes;
    }
    roomState.bpSeatsByMemberHash = { ...(bpSeatsByMemberHash || {}) };
    roomState.bpBoard = bpBoard || null;
    roomState.boardDigest = String(boardDigest || '');

    // 离开选人回到大厅时清理单局已拒绝的 BP 换位记录
    if (wasInCs && !roomState.inChampSelect) {
      declinedProposalKeys.clear();
    }

    // 立即踢出已不在本机房间成员名单里的对端并失效旧方案
    let memberDropped = false;
    for (const [accId, peer] of peers.entries()) {
      if (!roomState.memberHashes.has(peer.card.memberHash)) {
        peers.delete(accId);
        memberDropped = true;
      }
    }
    if (memberDropped) {
      invalidatePlan('member_changed');
      pushTrustClaimToAllTrusted();
    }

    if (bpChanged || memberDropped) {
      maybeRecomputeAndBroadcastPlan({ bumpTurn: bpChanged });
      notify();
    }
    if (roomState.roomLookupId && config.enabled && config.relayUrl && store) {
      ensureRelayConnection();
    }
  }

  function updateLocalSummary(shareableSummary) {
    if (!shareableSummary || typeof shareableSummary !== 'object') return;
    const contentDigest = summaryContentDigest(shareableSummary);
    if (contentDigest === localSummaryContentDigest) {
      return;
    }
    localSummary = shareableSummary;
    localSummaryContentDigest = contentDigest;
    localSummaryVersion += 1;
    pushSummaryToAllTrusted();
    maybeRecomputeAndBroadcastPlan();
    notify();
  }

  function confirmPair(peerAccountId, suppliedCode = '') {
    if (!store) return { ok: false, error: '当前未登录账号' };
    const peer = peers.get(peerAccountId);
    if (!peer) return { ok: false, error: '未在当前房间发现该成员' };
    if (peer.status === 'wrong_room') return { ok: false, error: '对方不在当前本机房间内，禁止配对' };
    const code = String(suppliedCode || '').trim();
    if (!code || code !== peer.pairingCode) {
      return { ok: false, error: '请先与对方核对并输入正确的 6 位配对码' };
    }
    peer.localConfirmed = true;
    sendDirectSigned(peer.card, 'PAIR_CONFIRM', {
      pairingCode: peer.pairingCode,
      senderFingerprint: bindingFingerprint(getMyCard()),
      targetFingerprint: peer.fingerprint,
    });
    promoteIfMutuallyConfirmed(peer);
    notify();
    return { ok: true };
  }

  function rejectPair(peerAccountId) {
    const peer = peers.get(peerAccountId);
    if (!peer) return { ok: false, error: '未找到该成员' };
    peer.status = 'rejected';
    peer.reason = '已拒绝配对请求';
    peer.localConfirmed = false;
    peer.remoteConfirmed = false;
    peer.summary = null;
    peer.trustedAccountsClaim = [];
    sendDirectSigned(peer.card, 'PAIR_REJECT', {});
    invalidatePlan('pair_rejected');
    notify();
    return { ok: true };
  }

  function revokePeer(peerAccountId) {
    if (!store) return { ok: false, error: '当前未登录账号' };
    const removed = revokeTrustedPeer(store, peerAccountId);
    saveSquadTrustStore(cacheDir, store.accountId, store);
    const peer = peers.get(peerAccountId);
    if (peer) {
      sendDirectSigned(peer.card, 'TRUST_REVOKE', {});
      peer.status = 'discovered';
      peer.reason = '已解除信任，停止共享';
      peer.localConfirmed = false;
      peer.remoteConfirmed = false;
      peer.remoteConfirmedCode = null;
      peer.remoteConfirmedSenderFp = null;
      peer.remoteConfirmedTargetFp = null;
      peer.summary = null;
      peer.summaryVersion = 0;
      peer.summaryUpdatedAt = null;
      peer.trustedAccountsClaim = [];
    }
    if (removed || peer) {
      invalidatePlan('trust_revoked');
      pushTrustClaimToAllTrusted();
      notify();
    }
    return { ok: true };
  }

  function declineBpSwap(proposalKey) {
    const pk = String(proposalKey || '').trim();
    if (!pk) return { ok: false, error: '缺少方案标识 proposalKey' };
    declinedProposalKeys.add(pk);
    for (const peer of peers.values()) {
      if (isPeerAuthorizedNow(peer)) {
        sendEncryptedToPeer(peer, 'BP_SWAP_DECLINE', { proposalKey: pk });
      }
    }
    maybeRecomputeAndBroadcastPlan();
    notify();
    return { ok: true };
  }

  function resetDeclinedBpSwaps() {
    declinedProposalKeys.clear();
    maybeRecomputeAndBroadcastPlan();
    notify();
    return { ok: true };
  }

  function sendTrialFeedback(feedbackPayload) {
    if (!store || !feedbackPayload || typeof feedbackPayload !== 'object' || !feedbackPayload.trialId) {
      return { ok: false, sentCount: 0 };
    }
    let sentCount = 0;
    for (const peer of peers.values()) {
      if (isPeerAuthorizedNow(peer)) {
        if (sendEncryptedToPeer(peer, 'TRIAL_FEEDBACK', { feedback: feedbackPayload })) {
          sentCount += 1;
        }
      }
    }
    return { ok: true, sentCount };
  }

  function getPublicState() {
    const tg = computeTrustGraph();
    const peerList = Array.from(peers.values())
      .sort((a, b) => a.card.accountId.localeCompare(b.card.accountId))
      .map((p) => ({
        accountId: p.card.accountId,
        displayLabel: p.card.displayLabel || p.card.accountId.slice(-6),
        deviceIdShort: p.card.deviceId.slice(0, 8),
        status: p.status,
        reason: p.reason,
        pairingCode:
          p.status === 'discovered' || p.status === 'mismatch' || p.status === 'rejected'
            ? p.pairingCode
            : null,
        localConfirmed: p.localConfirmed,
        remoteConfirmed: p.remoteConfirmed,
        hasSummary: Boolean(p.summary),
        summaryUpdatedAt: p.summaryUpdatedAt,
        summaryGames: p.summary?.totalRankedGames ?? null,
        primaryRole: p.summary?.effective?.primaryRole ?? null,
      }));

    const rawBpSwap = teamPlan?.bpSwap || null;
    const projectedBpSwap =
      rawBpSwap?.swapSuggested &&
      rawBpSwap?.suggestedSwap?.proposalKey &&
      declinedProposalKeys.has(rawBpSwap.suggestedSwap.proposalKey)
        ? {
            ...rawBpSwap,
            status: 'declined',
            swapSuggested: false,
            declinedProposalKey: rawBpSwap.suggestedSwap.proposalKey,
            suggestedSwap: null,
            message: '已暂不换位，按当前实际分路推荐',
          }
        : rawBpSwap;

    return {
      protocolVersion: SQUAD_PROTOCOL_VERSION,
      config: { ...config },
      connection: {
        connected: relayConnected,
        error: relayError,
      },
      room: {
        inLobby: roomState.inLobby,
        inChampSelect: roomState.inChampSelect,
        hasRoom: Boolean(roomState.roomLookupId),
        memberCount: roomState.memberHashes.size,
      },
      self: store
        ? {
            accountId: store.accountId,
            deviceIdShort: store.deviceId.slice(0, 8),
            displayLabel: config.displayLabel || store.accountId.slice(-6),
            trustedCount: Object.keys(store.trustedPeers || {}).length,
          }
        : null,
      peers: peerList,
      trustGraph: tg,
      unifiedTeamPlanEnabled: Boolean(tg.fullTrioTrusted && teamPlan && !teamPlan.stale),
      teamPlan: teamPlan
        ? {
            planVersion: teamPlan.planVersion,
            turnSeq: teamPlan.turnSeq,
            coordinatorAccountId: teamPlan.coordinatorAccountId,
            inputsDigest: teamPlan.inputsDigest || null,
            generatedAt: teamPlan.generatedAt,
            inChampSelect: teamPlan.inChampSelect,
            stale: Boolean(teamPlan.stale),
            invalidatedReason: teamPlan.invalidatedReason || null,
            lobbyPlan: teamPlan.lobbyPlan || null,
            bpSwap: projectedBpSwap,
            trioDraft: teamPlan.trioDraft || null,
          }
        : null,
      incompatiblePeers: Array.from(incompatiblePeers.entries()).map(([accountId, info]) => ({
        accountId,
        ...info,
      })),
    };
  }

  return {
    setAccount,
    clearAccount,
    updateConfig,
    updateLocalRoom,
    updateLocalSummary,
    confirmPair,
    rejectPair,
    revokePeer,
    declineBpSwap,
    resetDeclinedBpSwaps,
    sendTrialFeedback,
    getPublicState,
    dispose: () => {
      closeRelay();
      peers.clear();
    },
  };
}
