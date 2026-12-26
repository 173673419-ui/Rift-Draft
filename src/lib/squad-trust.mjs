/**
 * 三人小队房间识别、设备身份与双向信任密码学原语（v0.15.0）
 * - 零外部依赖，仅使用 Node 内置 node:crypto
 * - 私钥与信任表按账号严格隔离持久化在本地，绝不上传或跨账号共用
 * - 所有配对与摘要传输均使用 Ed25519 签名 + X25519/HKDF/AES-256-GCM 端到端加密
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SQUAD_PROTOCOL_VERSION = 1;
export const SQUAD_TRUST_SCHEMA_VERSION = 1;

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue;
    out[key] = canonicalize(value[key]);
  }
  return out;
}

export function canonicalJsonStringify(value) {
  return JSON.stringify(canonicalize(value));
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex');
}

function atomicWriteJson(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpFile = `${filePath}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpFile, filePath);
}

/**
 * 从 (sgpServerId, partyId) 派生中继查找用的房间 ID（不可逆短哈希，不泄露原始 partyId）
 * 房间 ID 仅用于中继查找，绝不能单独用于授权共享。
 */
export function deriveRoomLookupId(sgpServerId, partyId) {
  const pid = String(partyId || '').trim();
  if (!pid) return null;
  const server = String(sgpServerId || 'UNKNOWN').trim().toUpperCase();
  return sha256Hex(`rift-room-v1:${server}:${pid}`).slice(0, 32);
}

export function buildSquadTrustCachePath(cacheDir, accountKey) {
  const safeKey = String(accountKey || 'UNKNOWN').replace(/[^A-Za-z0-9_-]/g, '_');
  return path.join(cacheDir, `squad-trust-${safeKey}.json`);
}

export function buildSquadConfigPath(cacheDir) {
  return path.join(cacheDir, 'squad-config.json');
}

export function normalizeSquadConfig(raw) {
  const enabled = Boolean(raw?.enabled);
  const rawUrl = typeof raw?.relayUrl === 'string' ? raw.relayUrl.trim().replace(/\/+$/, '') : '';
  let relayUrl = '';
  if (rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        relayUrl = rawUrl;
      }
    } catch {
      relayUrl = '';
    }
  }
  const displayLabel = typeof raw?.displayLabel === 'string' ? raw.displayLabel.trim().slice(0, 24) : '';
  return { enabled, relayUrl, displayLabel };
}

export function loadSquadConfig(cacheDir) {
  if (!cacheDir) return normalizeSquadConfig({});
  const file = buildSquadConfigPath(cacheDir);
  if (!fs.existsSync(file)) return normalizeSquadConfig({});
  try {
    return normalizeSquadConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return normalizeSquadConfig({});
  }
}

export function saveSquadConfig(cacheDir, cfg) {
  const normalized = normalizeSquadConfig(cfg);
  if (cacheDir) {
    atomicWriteJson(buildSquadConfigPath(cacheDir), normalized);
  }
  return normalized;
}

export function createFreshIdentityStore(accountKey, memberHash) {
  const signKp = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  const kxKp = crypto.generateKeyPairSync('x25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  return {
    schemaVersion: SQUAD_TRUST_SCHEMA_VERSION,
    accountId: String(accountKey || 'UNKNOWN'),
    memberHash: String(memberHash || ''),
    deviceId: crypto.randomBytes(16).toString('hex'),
    signPubKey: signKp.publicKey.toString('base64'),
    signPrivKey: signKp.privateKey.toString('base64'),
    kxPubKey: kxKp.publicKey.toString('base64'),
    kxPrivKey: kxKp.privateKey.toString('base64'),
    trustedPeers: {},
    updatedAt: new Date().toISOString(),
  };
}

export function loadOrCreateSquadIdentity(cacheDir, accountKey, memberHash) {
  const safeAccount = String(accountKey || '').trim();
  if (!safeAccount) {
    throw new Error('accountKey is required for squad identity');
  }
  const file = cacheDir ? buildSquadTrustCachePath(cacheDir, safeAccount) : null;
  if (file && fs.existsSync(file)) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (
        raw &&
        raw.accountId === safeAccount &&
        typeof raw.deviceId === 'string' &&
        typeof raw.signPubKey === 'string' &&
        typeof raw.signPrivKey === 'string' &&
        typeof raw.kxPubKey === 'string' &&
        typeof raw.kxPrivKey === 'string'
      ) {
        return {
          schemaVersion: SQUAD_TRUST_SCHEMA_VERSION,
          accountId: safeAccount,
          memberHash: String(memberHash || raw.memberHash || ''),
          deviceId: raw.deviceId,
          signPubKey: raw.signPubKey,
          signPrivKey: raw.signPrivKey,
          kxPubKey: raw.kxPubKey,
          kxPrivKey: raw.kxPrivKey,
          trustedPeers: raw.trustedPeers && typeof raw.trustedPeers === 'object' ? { ...raw.trustedPeers } : {},
          updatedAt: raw.updatedAt || new Date().toISOString(),
        };
      }
    } catch {
      // Fall through to regenerate fresh identity if corrupt
    }
  }
  const fresh = createFreshIdentityStore(safeAccount, memberHash);
  if (file) {
    atomicWriteJson(file, fresh);
  }
  return fresh;
}

export function saveSquadTrustStore(cacheDir, accountKey, store) {
  if (!cacheDir || !accountKey || !store) return;
  store.updatedAt = new Date().toISOString();
  atomicWriteJson(buildSquadTrustCachePath(cacheDir, accountKey), store);
}

export function getPublicIdentityCard(store, displayLabel = '') {
  if (!store) return null;
  return {
    accountId: store.accountId,
    memberHash: store.memberHash,
    deviceId: store.deviceId,
    signPubKey: store.signPubKey,
    kxPubKey: store.kxPubKey,
    displayLabel: String(displayLabel || '').trim().slice(0, 24),
  };
}

export function bindingFingerprint(card) {
  if (!card) return '';
  return sha256Hex(
    canonicalJsonStringify({
      accountId: String(card.accountId || ''),
      memberHash: String(card.memberHash || ''),
      deviceId: String(card.deviceId || ''),
      signPubKey: String(card.signPubKey || ''),
      kxPubKey: String(card.kxPubKey || ''),
    }),
  );
}

export function signEnvelope(store, payload) {
  const privKey = crypto.createPrivateKey({
    key: Buffer.from(store.signPrivKey, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const data = Buffer.from(canonicalJsonStringify(payload), 'utf8');
  return crypto.sign(null, data, privKey).toString('base64');
}

export function verifyEnvelopeSignature(pubKeyB64, payload, signatureB64) {
  if (!pubKeyB64 || !signatureB64 || typeof pubKeyB64 !== 'string' || typeof signatureB64 !== 'string') {
    return false;
  }
  try {
    const pubKey = crypto.createPublicKey({
      key: Buffer.from(pubKeyB64, 'base64'),
      format: 'der',
      type: 'spki',
    });
    const data = Buffer.from(canonicalJsonStringify(payload), 'utf8');
    return crypto.verify(null, data, pubKey, Buffer.from(signatureB64, 'base64'));
  } catch {
    return false;
  }
}

/**
 * 双方独立派生完全相同的 6 位核对码（NNN-NNN）
 */
export function derivePairingCode(cardA, nonceA, cardB, nonceB) {
  const entries = [
    { fp: bindingFingerprint(cardA), accountId: String(cardA?.accountId || ''), nonce: String(nonceA || '') },
    { fp: bindingFingerprint(cardB), accountId: String(cardB?.accountId || ''), nonce: String(nonceB || '') },
  ].sort((x, y) => x.accountId.localeCompare(y.accountId));
  const digest = sha256Hex(`rift-pair-v1:${entries[0].fp}:${entries[0].nonce}:${entries[1].fp}:${entries[1].nonce}`);
  const num = parseInt(digest.slice(0, 8), 16) % 1000000;
  const s = String(num).padStart(6, '0');
  return `${s.slice(0, 3)}-${s.slice(3)}`;
}

function derivePairwiseKey(store, peerCard, roomLookupId) {
  const myPriv = crypto.createPrivateKey({
    key: Buffer.from(store.kxPrivKey, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const peerPub = crypto.createPublicKey({
    key: Buffer.from(peerCard.kxPubKey, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const shared = crypto.diffieHellman({ privateKey: myPriv, publicKey: peerPub });
  const sortedIds = [store.accountId, peerCard.accountId].sort().join('|');
  const salt = Buffer.from(sha256Hex(`salt:${roomLookupId}`), 'hex');
  const info = Buffer.from(`rift-squad-e2ee-v1:${roomLookupId}:${sortedIds}`, 'utf8');
  return Buffer.from(crypto.hkdfSync('sha256', shared, salt, info, 32));
}

export function encryptPairwisePayload(store, peerCard, roomLookupId, plainObj) {
  const key = derivePairwiseKey(store, peerCard, roomLookupId);
  const iv = crypto.randomBytes(12);
  const aad = Buffer.from(`${roomLookupId}:${store.accountId}:${peerCard.accountId}`, 'utf8');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const plainBuf = Buffer.from(JSON.stringify(plainObj), 'utf8');
  const ct = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
  };
}

export function decryptPairwisePayload(store, peerCard, roomLookupId, cipherBox) {
  if (!cipherBox?.iv || !cipherBox?.tag || !cipherBox?.ct) {
    throw new Error('Malformed cipherBox');
  }
  const key = derivePairwiseKey(store, peerCard, roomLookupId);
  const iv = Buffer.from(cipherBox.iv, 'base64');
  const tag = Buffer.from(cipherBox.tag, 'base64');
  const ct = Buffer.from(cipherBox.ct, 'base64');
  const aad = Buffer.from(`${roomLookupId}:${peerCard.accountId}:${store.accountId}`, 'utf8');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const plainBuf = Buffer.concat([decipher.update(ct), decipher.final()]);
  return JSON.parse(plainBuf.toString('utf8'));
}

export function verifyTrustedPeerBinding(store, peerCard) {
  if (!store || !peerCard?.accountId) {
    return { trusted: false, reason: 'not_paired' };
  }
  const record = store.trustedPeers?.[peerCard.accountId];
  if (!record) {
    return { trusted: false, reason: 'not_paired' };
  }
  if (record.memberHash !== peerCard.memberHash) {
    return { trusted: false, reason: 'member_mismatch' };
  }
  if (record.deviceId !== peerCard.deviceId) {
    return { trusted: false, reason: 'device_mismatch' };
  }
  if (record.signPubKey !== peerCard.signPubKey || record.kxPubKey !== peerCard.kxPubKey) {
    return { trusted: false, reason: 'key_mismatch' };
  }
  return { trusted: true, record };
}

export function recordTrustedPeer(store, peerCard, pairingCode = '', nowIso = new Date().toISOString()) {
  if (!store || !peerCard?.accountId) return null;
  const entry = {
    accountId: peerCard.accountId,
    memberHash: peerCard.memberHash,
    deviceId: peerCard.deviceId,
    signPubKey: peerCard.signPubKey,
    kxPubKey: peerCard.kxPubKey,
    displayLabel: String(peerCard.displayLabel || '').trim().slice(0, 24),
    fingerprint: bindingFingerprint(peerCard),
    pairedAt: nowIso,
    lastPairingCode: String(pairingCode || ''),
  };
  store.trustedPeers[peerCard.accountId] = entry;
  return entry;
}

export function revokeTrustedPeer(store, peerAccountId) {
  if (!store?.trustedPeers || !peerAccountId) return false;
  if (!Object.hasOwn(store.trustedPeers, peerAccountId)) return false;
  delete store.trustedPeers[peerAccountId];
  return true;
}
