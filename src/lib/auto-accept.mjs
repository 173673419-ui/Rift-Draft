/**
 * 自动接受对局配置归一化与拟人随机延迟采样
 * - 使用 crypto.randomBytes (CSPRNG) 避免伪随机周期
 * - 采用 Box-Muller 正态变换 + 右偏逻辑-对数反应时间曲线，混合少量尾部均匀抖动
 * - 内置防连拍重值保护，避免连续两局落到几乎相同的毫秒数
 */

import crypto from 'node:crypto';

export const ALLOWED_AUTO_ACCEPT_DELAYS = [0, 1, 2, 3];

export function normalizeAutoAcceptConfig(input = {}) {
  const enabled = Boolean(input?.enabled);
  const parsed = Number(input?.maxDelaySec);
  const maxDelaySec = ALLOWED_AUTO_ACCEPT_DELAYS.includes(parsed) ? parsed : 2;
  return { enabled, maxDelaySec };
}

function readCsprngUnit(buf, offset) {
  const raw = buf.readUInt32BE(offset);
  // 严格映射到 (0, 1) 开区间，避免 Math.log(0)
  return (raw + 0.5) / 4294967296;
}

/**
 * 在 [minMs, maxDelaySec * 1000] 内采样一个拟人随机反应延迟（毫秒）
 * - maxDelaySec === 0 时返回 0
 */
export function sampleHumanDelayMs(maxDelaySec, { lastDelayMs = null } = {}) {
  const sec = Number(maxDelaySec);
  if (!Number.isFinite(sec) || sec <= 0) return 0;

  const maxMs = Math.round(sec * 1000);
  const minMs = Math.min(280, Math.round(maxMs * 0.22));
  const span = Math.max(0, maxMs - minMs);
  if (span <= 0) return maxMs;

  const buf = crypto.randomBytes(16);
  const u1 = readCsprngUnit(buf, 0);
  const u2 = readCsprngUnit(buf, 4);
  const u3 = readCsprngUnit(buf, 8);

  // Box-Muller 标准正态采样 -> 略微右偏的反应时间逻辑曲线（峰值自然落在 40%～60%）
  const z = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  const skewedCurve = 1.0 / (1.0 + Math.exp(-(0.72 * z - 0.12)));

  // 混合 82% 拟人曲线 + 18% CSPRNG 尾部均匀抖动
  const mixed = Math.max(0, Math.min(1, 0.82 * skewedCurve + 0.18 * u3));
  let delayMs = Math.round(minMs + mixed * span);

  // 防连拍重值保护：若与上一局延迟差值 < 40ms，以 lastDelayMs 为基准施加 CSPRNG 偏移拉开间距
  if (typeof lastDelayMs === 'number' && Number.isFinite(lastDelayMs) && Math.abs(delayMs - lastDelayMs) < 40) {
    const jitter = 65 + Math.round(readCsprngUnit(buf, 12) * Math.min(180, Math.max(60, Math.round(span * 0.22))));
    const preferUp = lastDelayMs <= minMs + span / 2;
    if (preferUp && lastDelayMs + jitter <= maxMs) {
      delayMs = lastDelayMs + jitter;
    } else if (!preferUp && lastDelayMs - jitter >= minMs) {
      delayMs = lastDelayMs - jitter;
    } else if (lastDelayMs + jitter <= maxMs) {
      delayMs = lastDelayMs + jitter;
    } else if (lastDelayMs - jitter >= minMs) {
      delayMs = lastDelayMs - jitter;
    } else {
      delayMs = preferUp ? maxMs : minMs;
    }
  }

  return Math.max(minMs, Math.min(maxMs, delayMs));
}
