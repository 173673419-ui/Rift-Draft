/**
 * v0.19.0 真实三排试用与校准引擎
 * - 零外部依赖、纯本地原子持久化（按账号隔离，最多保留最近 120 局）
 * - 记录同一选人局面下的旧榜本机基线与新榜三人方案、可选性、采纳情况及未采纳原因
 * - 严格遵守：缺少时间线数据时绝不用整局胜负/经济推断前 10 分钟；胜率仅作辅助观察
 * - 自动检测同一方案版本号下的多端摘要不一致（sync_mismatch）
 */

import fs from 'node:fs';
import path from 'node:path';

export const TRIO_TRIAL_SCHEMA_VERSION = 1;
export const MAX_TRIAL_ENTRIES = 120;

export const DEFAULT_CALIBRATION_THRESHOLDS = Object.freeze({
  minReviewedPerTriad: 5,
  maxBadCrossTierRate: 0.20,
  maxInvalidSwapRate: 0.25,
  maxTooLateRate: 0.25,
  minEarly10mActionableRate: 0.60,
  minNormalPlayRate: 0.50,
});

export const EARLY_10M_VALUES = Object.freeze(['yes', 'partial', 'no', 'unknown']);
export const OVERPERFORM_VALUES = Object.freeze(['no_normal', 'somewhat', 'yes_hard_carry', 'unknown']);
export const NOT_ADOPTED_REASONS = Object.freeze([
  'banned_or_stolen',
  'not_confident',
  'countered_by_enemy',
  'teammate_plan_changed',
  'swap_rejected',
  'too_late_to_react',
  'other',
]);
export const TRIAL_ISSUE_TAGS = Object.freeze([
  'sync_mismatch',
  'invalid_swap',
  'bad_cross_tier',
  'too_late_to_execute',
]);

const TRIAD_DEFS = [
  { id: 'top_jg_mid', label: '上中野' },
  { id: 'jg_bot_sup', label: '下野辅' },
  { id: 'mid_bot_sup', label: '中下辅' },
  { id: 'custom', label: '其他组合' },
];

const WINRATE_DISCLAIMER = '胜率仅作辅助观察，不能用少量连胜证明改进有效';

function round3(n) {
  return Math.round(Number(n || 0) * 1000) / 1000 + 0;
}

function round1(n) {
  return Math.round(Number(n || 0) * 10) / 10 + 0;
}

function sanitizeAccountKey(accountKey) {
  return String(accountKey || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'default';
}

function clampNote(val) {
  return String(val || '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

export function createEmptyTrioTrialStore(accountKey = '') {
  return {
    schemaVersion: TRIO_TRIAL_SCHEMA_VERSION,
    accountKey: String(accountKey || ''),
    updatedAt: null,
    entries: [],
  };
}

export function buildTrioTrialStorePath(cacheDir, accountKey) {
  return path.join(cacheDir, `trio-trial-${sanitizeAccountKey(accountKey)}.json`);
}

export function loadTrioTrialStore(cacheDir, accountKey) {
  if (!cacheDir || !accountKey) return createEmptyTrioTrialStore(accountKey);
  const filePath = buildTrioTrialStorePath(cacheDir, accountKey);
  if (!fs.existsSync(filePath)) return createEmptyTrioTrialStore(accountKey);
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.entries)) {
      return createEmptyTrioTrialStore(accountKey);
    }
    return {
      schemaVersion: TRIO_TRIAL_SCHEMA_VERSION,
      accountKey: String(accountKey),
      updatedAt: raw.updatedAt || null,
      entries: raw.entries.slice(-MAX_TRIAL_ENTRIES),
    };
  } catch {
    return createEmptyTrioTrialStore(accountKey);
  }
}

export function saveTrioTrialStore(cacheDir, accountKey, store) {
  if (!cacheDir || !accountKey || !store) return null;
  fs.mkdirSync(cacheDir, { recursive: true });
  const filePath = buildTrioTrialStorePath(cacheDir, accountKey);
  const trimmed = {
    schemaVersion: TRIO_TRIAL_SCHEMA_VERSION,
    accountKey: String(accountKey),
    updatedAt: new Date().toISOString(),
    entries: (Array.isArray(store.entries) ? store.entries : []).slice(-MAX_TRIAL_ENTRIES),
  };
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(trimmed, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
  store.updatedAt = trimmed.updatedAt;
  store.entries = trimmed.entries;
  return trimmed;
}

function normalizePickBrief(pick) {
  if (!pick || typeof pick !== 'object') return null;
  const championKey = pick.championKey != null ? String(pick.championKey) : pick.championId != null ? String(pick.championId) : '';
  if (!championKey) return null;
  return {
    championKey,
    zhName: String(pick.zhName || championKey),
    tier: Number.isInteger(pick.tier) ? pick.tier : null,
    tierLabel: pick.tierLabel || (Number.isInteger(pick.tier) ? `T${pick.tier}` : null),
    draftOnlyWinrate:
      typeof pick.draftOnlyWinrate === 'number' && Number.isFinite(pick.draftOnlyWinrate)
        ? pick.draftOnlyWinrate
        : null,
  };
}

function normalizeTriadId(id) {
  const s = String(id || '').trim();
  if (s === 'top_jg_mid' || s === 'jg_bot_sup' || s === 'mid_bot_sup') return s;
  return 'custom';
}

function labelForTriad(id) {
  return TRIAD_DEFS.find((d) => d.id === id)?.label || '其他组合';
}

function ensureStoreEntries(store) {
  if (!Array.isArray(store.entries)) store.entries = [];
  return store.entries;
}

function findEntry(store, trialId) {
  const id = String(trialId || '').trim();
  if (!id) return null;
  return ensureStoreEntries(store).find((e) => e && e.trialId === id) || null;
}

/**
 * 创建或更新单局三排试用记录（同选人盘面记录旧榜本机基线与新榜三人方案）
 */
export function createOrUpdateTrialEntry(store, snapshot = {}) {
  const entries = ensureStoreEntries(store);
  const trialId = String(snapshot.trialId || '').trim();
  if (!trialId) return null;

  const nowIso = snapshot.recordedAt || new Date().toISOString();
  let entry = entries.find((e) => e && e.trialId === trialId);
  const trioDraft = snapshot.trioDraft || snapshot.trioPlan || null;
  const triadId = normalizeTriadId(trioDraft?.triad?.id ?? trioDraft?.triadId ?? snapshot.triadId);
  const triadLabel = trioDraft?.triad?.label || trioDraft?.triadLabel || labelForTriad(triadId);

  const legacyBaseline = snapshot.legacyBaseline
    ? {
        role: Number.isInteger(snapshot.legacyBaseline.role) ? snapshot.legacyBaseline.role : null,
        top1: normalizePickBrief(snapshot.legacyBaseline.top1),
        top3: Array.isArray(snapshot.legacyBaseline.top3)
          ? snapshot.legacyBaseline.top3.slice(0, 3).map(normalizePickBrief).filter(Boolean)
          : [],
      }
    : null;

  const crossPromo = trioDraft?.crossTierPromotion?.promoted
    ? {
        promoted: true,
        fromTier: trioDraft.crossTierPromotion.fromTier ?? 2,
        originalTierLabel: trioDraft.crossTierPromotion.originalTierLabel || 'T2',
        challengedT1ChampionKey: String(trioDraft.crossTierPromotion.challengedT1ChampionKey || ''),
        challengedT1ZhName: String(trioDraft.crossTierPromotion.challengedT1ZhName || ''),
        draftGapFromT1BestElo:
          typeof trioDraft.crossTierPromotion.draftGapFromT1BestElo === 'number'
            ? trioDraft.crossTierPromotion.draftGapFromT1BestElo
            : null,
        reason: clampNote(trioDraft.crossTierPromotion.reason || ''),
      }
    : null;

  const activeRole = Number.isInteger(snapshot.activeRole)
    ? snapshot.activeRole
    : Number.isInteger(trioDraft?.activeSeats?.[0]?.role)
      ? trioDraft.activeSeats[0].role
      : legacyBaseline?.role ?? null;

  const compactPlan = trioDraft
    ? {
        planVersion: Number.isInteger(snapshot.planVersion) ? snapshot.planVersion : Number(trioDraft.planVersion || 0) || null,
        inputsDigest: typeof snapshot.inputsDigest === 'string' ? snapshot.inputsDigest : typeof trioDraft.inputsDigest === 'string' ? trioDraft.inputsDigest : null,
        triadId,
        triadLabel,
        turnMode: trioDraft.turnMode || 'solo',
        activeRole,
        primary: normalizePickBrief(trioDraft.primary),
        alternatives: Array.isArray(trioDraft.alternatives)
          ? trioDraft.alternatives.slice(0, 3).map(normalizePickBrief).filter(Boolean)
          : [],
        simultaneousPair: trioDraft.simultaneousPair?.sides
          ? {
              mode: trioDraft.simultaneousPair.mode || 'independent',
              sides: trioDraft.simultaneousPair.sides.map((s) => ({
                role: s.role,
                pick: normalizePickBrief(s.pick),
                alternatives: Array.isArray(s.alternatives)
                  ? s.alternatives.slice(0, 2).map(normalizePickBrief).filter(Boolean)
                  : [],
              })),
            }
          : null,
        crossTierPromotion: crossPromo,
        bpSwap: snapshot.bpSwap?.swapSuggested
          ? {
              swapSuggested: true,
              proposalKey: String(snapshot.bpSwap.suggestedSwap?.proposalKey || ''),
              netGain: Number(snapshot.bpSwap.suggestedSwap?.netGain || 0),
              pairs: Array.isArray(snapshot.bpSwap.suggestedSwap?.pairs)
                ? snapshot.bpSwap.suggestedSwap.pairs.slice(0, 2)
                : [],
            }
          : snapshot.bpSwap?.status === 'declined'
            ? { swapSuggested: false, declined: true }
            : null,
        executionOneLiner: clampNote(trioDraft.executionPlan?.oneLiner || trioDraft.executionOneLiner || ''),
      }
    : null;

  if (!entry) {
    entry = {
      trialId,
      createdAt: nowIso,
      updatedAt: nowIso,
      queueId: Number.isInteger(snapshot.queueId) ? snapshot.queueId : null,
      triadId,
      triadLabel,
      legacyBaseline,
      trioPlan: compactPlan,
      planHistory: [],
      lockCheck: {
        role: activeRole,
        actualChampionKey: null,
        actualZhName: null,
        selectable: null,
        adopted: null, // 'primary' | 'alternative' | 'not_adopted' | null
        differsFromBaseline: null,
        autoNotAdoptedReason: null,
      },
      staleDuringPick: Boolean(snapshot.staleDuringPick),
      early10mSource: 'missing_timeline',
      awaitingFeedback: Boolean(snapshot.awaitingFeedback),
      auxiliaryOutcome: null,
      autoIssues: [],
      autoIssueDetails: [],
      memberFeedbacks: {},
    };
    entries.push(entry);
    while (entries.length > MAX_TRIAL_ENTRIES) entries.shift();
  } else {
    entry.updatedAt = nowIso;
    if (triadId !== 'custom' || entry.triadId === 'custom') {
      entry.triadId = triadId;
      entry.triadLabel = triadLabel;
    }
    if (Number.isInteger(snapshot.queueId)) entry.queueId = snapshot.queueId;
    if (snapshot.staleDuringPick) entry.staleDuringPick = true;
    if (snapshot.awaitingFeedback !== undefined) entry.awaitingFeedback = Boolean(snapshot.awaitingFeedback);
    if (legacyBaseline) entry.legacyBaseline = legacyBaseline;
    if (compactPlan) entry.trioPlan = compactPlan;
  }

  // 记录关键出手快照（最多 6 条，按 version+turnMode+primary 去重）
  if (compactPlan) {
    const sig = `${compactPlan.planVersion}|${compactPlan.turnMode}|${compactPlan.activeRole}|${compactPlan.primary?.championKey || ''}`;
    const last = entry.planHistory[entry.planHistory.length - 1];
    if (!last || last.sig !== sig) {
      entry.planHistory.push({
        sig,
        at: nowIso,
        planVersion: compactPlan.planVersion,
        inputsDigest: compactPlan.inputsDigest,
        activeRole: compactPlan.activeRole,
        primary: compactPlan.primary,
        alternatives: compactPlan.alternatives,
        crossTierPromoted: Boolean(compactPlan.crossTierPromotion?.promoted),
        legacyTop1: legacyBaseline?.top1 || null,
      });
      if (entry.planHistory.length > 6) {
        entry.planHistory = entry.planHistory.slice(-6);
      }
    }
  }

  // 若新旧榜首选均存在，更新是否产生差异
  const newTopKey = entry.trioPlan?.primary?.championKey || null;
  const oldTopKey = entry.legacyBaseline?.top1?.championKey || null;
  if (newTopKey && oldTopKey) {
    entry.lockCheck.differsFromBaseline = newTopKey !== oldTopKey;
  }

  return entry;
}

/**
 * 锁人后核对推荐是否可选、是否采纳，以及是否因被禁/被抢而未采纳
 */
export function reconcileTrialLocks(entry, { board = null, dataset = null } = {}) {
  if (!entry || !board || !Array.isArray(board.myTeam)) return entry;
  const targetRole = Number.isInteger(entry.lockCheck?.role)
    ? entry.lockCheck.role
    : Number.isInteger(entry.trioPlan?.activeRole)
      ? entry.trioPlan.activeRole
      : null;

  const bansSet = new Set((Array.isArray(board.bans) ? board.bans : []).filter((id) => Number(id) > 0).map(String));
  const pickedOtherSet = new Set();
  let lockedSeat = null;

  for (const p of board.myTeam) {
    if (!p) continue;
    const isTarget = targetRole !== null && p.role === targetRole;
    if (p.locked && Number(p.championId || 0) > 0) {
      if (isTarget) lockedSeat = p;
      else pickedOtherSet.add(String(p.championId));
    }
  }
  for (const p of Array.isArray(board.theirTeam) ? board.theirTeam : []) {
    if (p?.locked && Number(p.championId || 0) > 0) {
      pickedOtherSet.add(String(p.championId));
    }
  }

  // 针对单人出手快照优先核对
  const plan = entry.trioPlan;
  let recPrimary = plan?.primary || null;
  let recAlts = Array.isArray(plan?.alternatives) ? plan.alternatives : [];

  if (!recPrimary && plan?.simultaneousPair?.sides && targetRole !== null) {
    const side = plan.simultaneousPair.sides.find((s) => s.role === targetRole);
    if (side) {
      recPrimary = side.pick || null;
      recAlts = Array.isArray(side.alternatives) ? side.alternatives : [];
    }
  }

  if (recPrimary?.championKey) {
    const k = String(recPrimary.championKey);
    const unavailable = bansSet.has(k) || pickedOtherSet.has(k);
    entry.lockCheck.selectable = !unavailable;
  }

  if (lockedSeat && Number(lockedSeat.championId) > 0) {
    const actualKey = String(lockedSeat.championId);
    entry.lockCheck.role = lockedSeat.role;
    entry.lockCheck.actualChampionKey = actualKey;
    entry.lockCheck.actualZhName = dataset?.champions?.[actualKey]?.zhName || actualKey;

    if (recPrimary?.championKey && actualKey === String(recPrimary.championKey)) {
      entry.lockCheck.adopted = 'primary';
      entry.lockCheck.autoNotAdoptedReason = null;
    } else if (recAlts.some((a) => String(a?.championKey) === actualKey)) {
      entry.lockCheck.adopted = 'alternative';
      entry.lockCheck.autoNotAdoptedReason = null;
    } else if (recPrimary?.championKey) {
      entry.lockCheck.adopted = 'not_adopted';
      if (entry.lockCheck.selectable === false) {
        entry.lockCheck.autoNotAdoptedReason = 'banned_or_stolen';
      }
    }
  }

  const newTopKey = recPrimary?.championKey || null;
  const oldTopKey = entry.legacyBaseline?.top1?.championKey || null;
  if (newTopKey && oldTopKey) {
    entry.lockCheck.differsFromBaseline = newTopKey !== oldTopKey;
  }
  return entry;
}

/**
 * 仅挂载赛后整局辅助胜负观察（绝不推断前十分钟机会或是否需要超常发挥）
 */
export function attachAuxiliaryMatchOutcome(entry, outcome = {}) {
  if (!entry || typeof outcome !== 'object' || outcome === null) return entry;
  if (typeof outcome.win !== 'boolean') return entry;
  entry.auxiliaryOutcome = {
    win: outcome.win,
    durationSec: Number.isFinite(Number(outcome.durationSec)) ? Math.max(0, Math.round(Number(outcome.durationSec))) : null,
    queueId: Number.isInteger(outcome.queueId) ? outcome.queueId : entry.queueId,
    matchedAt: outcome.matchedAt || new Date().toISOString(),
  };
  // 硬规则：没有人工赛后标记前始终保持 missing_timeline，禁止整局推断
  if (Object.keys(entry.memberFeedbacks || {}).length === 0) {
    entry.early10mSource = 'missing_timeline';
  }
  entry.updatedAt = new Date().toISOString();
  return entry;
}

function detectSyncMismatch(entry) {
  const byVersion = new Map();
  for (const fb of Object.values(entry.memberFeedbacks || {})) {
    const ver = fb?.observedPlanVersion;
    const digest = fb?.observedPlanDigest;
    if (!Number.isInteger(ver) || ver <= 0 || !digest) continue;
    const prev = byVersion.get(ver);
    if (!prev) {
      byVersion.set(ver, new Set([digest]));
    } else {
      prev.add(digest);
    }
  }
  for (const [ver, digests] of byVersion.entries()) {
    if (digests.size > 1) {
      if (!entry.autoIssues.includes('sync_mismatch')) {
        entry.autoIssues.push('sync_mismatch');
      }
      const msg = `方案 v${ver} 检测到多端摘要不一致（${digests.size} 个不同版本）`;
      if (!entry.autoIssueDetails.includes(msg)) {
        entry.autoIssueDetails.push(msg);
      }
    }
  }
}

/**
 * 写入某位三排成员的赛后人工复核标记
 */
export function recordMemberTrialFeedback(store, payload = {}) {
  const trialId = String(payload.trialId || '').trim();
  const accountId = String(payload.accountId || '').trim();
  if (!trialId) return { ok: false, error: '缺少 trialId' };
  if (!accountId) return { ok: false, error: '缺少 accountId' };

  const early10mOpportunity = payload.early10mOpportunity ?? 'unknown';
  if (!EARLY_10M_VALUES.includes(early10mOpportunity)) {
    return { ok: false, error: `无效的 early10mOpportunity: ${early10mOpportunity}` };
  }
  const neededOverperform = payload.neededOverperform ?? 'unknown';
  if (!OVERPERFORM_VALUES.includes(neededOverperform)) {
    return { ok: false, error: `无效的 neededOverperform: ${neededOverperform}` };
  }
  const notAdoptedReason = payload.notAdoptedReason ? String(payload.notAdoptedReason) : null;
  if (notAdoptedReason && !NOT_ADOPTED_REASONS.includes(notAdoptedReason)) {
    return { ok: false, error: `无效的 notAdoptedReason: ${notAdoptedReason}` };
  }
  const rawTags = Array.isArray(payload.issueTags) ? payload.issueTags : [];
  const issueTags = [...new Set(rawTags.map(String))];
  for (const tag of issueTags) {
    if (!TRIAL_ISSUE_TAGS.includes(tag)) {
      return { ok: false, error: `无效的反例标签: ${tag}` };
    }
  }

  let entry = findEntry(store, trialId);
  if (!entry) {
    // 兼容队友端尚未记录选人快照但收到同局复核的情况
    entry = createOrUpdateTrialEntry(store, {
      trialId,
      triadId: payload.triadId || 'custom',
      planVersion: payload.observedPlanVersion ?? null,
      inputsDigest: payload.observedPlanDigest ?? null,
    });
  }

  entry.memberFeedbacks[accountId] = {
    label: clampNote(payload.label || accountId.slice(-6)).slice(0, 24),
    early10mOpportunity,
    neededOverperform,
    notAdoptedReason,
    issueTags,
    note: clampNote(payload.note || ''),
    observedPlanVersion: Number.isInteger(payload.observedPlanVersion)
      ? payload.observedPlanVersion
      : entry.trioPlan?.planVersion ?? null,
    observedPlanDigest:
      typeof payload.observedPlanDigest === 'string' && payload.observedPlanDigest
        ? payload.observedPlanDigest
        : entry.trioPlan?.inputsDigest ?? null,
    submittedAt: payload.submittedAt || new Date().toISOString(),
  };

  if (early10mOpportunity !== 'unknown') {
    entry.early10mSource = 'manual_postgame';
  }
  if (payload.markReviewed !== false) {
    entry.awaitingFeedback = false;
  }
  detectSyncMismatch(entry);
  entry.updatedAt = new Date().toISOString();

  return { ok: true, entry };
}

function collectEntryIssues(entry) {
  const set = new Set(Array.isArray(entry.autoIssues) ? entry.autoIssues : []);
  for (const fb of Object.values(entry.memberFeedbacks || {})) {
    for (const tag of fb?.issueTags || []) {
      if (TRIAL_ISSUE_TAGS.includes(tag)) set.add(tag);
    }
  }
  return Array.from(set);
}

function summarizeGroup(id, label, list, cfg) {
  const totalTrials = list.length;
  let reviewedTrials = 0;
  let fullTrioReviewedTrials = 0;
  let diffFromBaselineCount = 0;
  let selectableTotal = 0;
  let selectableYes = 0;
  let adoptedTotal = 0;
  let adoptedAny = 0;
  let adoptedPrimary = 0;
  let bpSwapSuggestedCount = 0;
  let crossTierCount = 0;
  let crossTierAdoptedCount = 0;

  let early10mMarkedCount = 0;
  let early10mScoreSum = 0;
  let overperformMarkedCount = 0;
  let normalPlayCount = 0;

  let auxGames = 0;
  let auxWins = 0;

  const notAdoptedReasons = {};
  const counterexamples = {
    sync_mismatch: [],
    invalid_swap: [],
    bad_cross_tier: [],
    too_late_to_execute: [],
  };

  for (const e of list) {
    const fbs = Object.values(e.memberFeedbacks || {});
    if (fbs.length > 0) reviewedTrials += 1;
    if (fbs.length >= 3) fullTrioReviewedTrials += 1;

    if (e.lockCheck?.differsFromBaseline) diffFromBaselineCount += 1;
    if (typeof e.lockCheck?.selectable === 'boolean') {
      selectableTotal += 1;
      if (e.lockCheck.selectable) selectableYes += 1;
    }
    if (e.lockCheck?.adopted) {
      adoptedTotal += 1;
      if (e.lockCheck.adopted === 'primary') {
        adoptedAny += 1;
        adoptedPrimary += 1;
      } else if (e.lockCheck.adopted === 'alternative') {
        adoptedAny += 1;
      }
    }

    if (e.trioPlan?.bpSwap?.swapSuggested) bpSwapSuggestedCount += 1;
    if (e.trioPlan?.crossTierPromotion?.promoted) {
      crossTierCount += 1;
      if (e.lockCheck?.adopted === 'primary') crossTierAdoptedCount += 1;
    }

    // 收集人工未采纳原因（无人工则回退自动判定的 banned_or_stolen）
    const manualReasons = fbs.map((f) => f.notAdoptedReason).filter(Boolean);
    if (manualReasons.length > 0) {
      for (const r of new Set(manualReasons)) {
        notAdoptedReasons[r] = (notAdoptedReasons[r] || 0) + 1;
      }
    } else if (e.lockCheck?.autoNotAdoptedReason) {
      const r = e.lockCheck.autoNotAdoptedReason;
      notAdoptedReasons[r] = (notAdoptedReasons[r] || 0) + 1;
    }

    // 仅统计真实人工标记的前 10 分钟联动机会（绝不从整局统计推断）
    const earlyVals = fbs.map((f) => f.early10mOpportunity).filter((v) => v && v !== 'unknown');
    if (earlyVals.length > 0) {
      early10mMarkedCount += 1;
      const avg = earlyVals.reduce((s, v) => s + (v === 'yes' ? 1 : v === 'partial' ? 0.5 : 0), 0) / earlyVals.length;
      early10mScoreSum += avg;
    }

    const opVals = fbs.map((f) => f.neededOverperform).filter((v) => v && v !== 'unknown');
    if (opVals.length > 0) {
      overperformMarkedCount += 1;
      const normalVotes = opVals.filter((v) => v === 'no_normal').length;
      if (normalVotes >= opVals.length / 2) normalPlayCount += 1;
    }

    if (typeof e.auxiliaryOutcome?.win === 'boolean') {
      auxGames += 1;
      if (e.auxiliaryOutcome.win) auxWins += 1;
    }

    const issues = collectEntryIssues(e);
    if (issues.length > 0) {
      const notes = fbs.map((f) => f.note).filter(Boolean).slice(0, 2);
      const caseSummary = {
        trialId: e.trialId,
        triadLabel: e.triadLabel || label,
        planVersion: e.trioPlan?.planVersion ?? null,
        crossTierGapElo: e.trioPlan?.crossTierPromotion?.draftGapFromT1BestElo ?? null,
        reasons: e.autoIssueDetails || [],
        notes,
      };
      for (const tag of issues) {
        if (counterexamples[tag]) counterexamples[tag].push(caseSummary);
      }
    }
  }

  const syncCount = counterexamples.sync_mismatch.length;
  const swapCount = counterexamples.invalid_swap.length;
  const crossCount = counterexamples.bad_cross_tier.length;
  const lateCount = counterexamples.too_late_to_execute.length;

  const early10mActionableRate =
    early10mMarkedCount > 0 ? round3(early10mScoreSum / early10mMarkedCount) : null;
  const normalPlaySufficientRate =
    overperformMarkedCount > 0 ? round3(normalPlayCount / overperformMarkedCount) : null;

  let verdict = 'continue_trial';
  let verdictLabel = '继续试用';
  let verdictReason = `已复核 ${reviewedTrials}/${cfg.minReviewedPerTriad} 局，样本不足暂不下结论`;

  if (reviewedTrials >= cfg.minReviewedPerTriad) {
    const swapDen = Math.max(1, bpSwapSuggestedCount || reviewedTrials);
    const crossDen = Math.max(1, crossTierCount || reviewedTrials);
    const badProblems = [];
    if (syncCount > 0) badProblems.push(`同步不一致 ${syncCount} 例`);
    if (swapCount / swapDen > cfg.maxInvalidSwapRate) badProblems.push(`无效换位 ${swapCount} 例`);
    if (crossCount / crossDen > cfg.maxBadCrossTierRate) badProblems.push(`跨层误判 ${crossCount} 例`);
    if (lateCount / reviewedTrials > cfg.maxTooLateRate) badProblems.push(`来不及执行 ${lateCount} 例`);
    if (early10mActionableRate !== null && early10mActionableRate < 0.5) {
      badProblems.push(`前10分钟联动率偏低(${Math.round(early10mActionableRate * 100)}%)`);
    }

    if (badProblems.length > 0) {
      verdict = 'needs_calibration';
      verdictLabel = '需校准';
      verdictReason = badProblems.join('、');
    } else if (
      early10mActionableRate !== null &&
      early10mActionableRate >= cfg.minEarly10mActionableRate &&
      normalPlaySufficientRate !== null &&
      normalPlaySufficientRate >= cfg.minNormalPlayRate
    ) {
      verdict = 'ready_for_v1';
      verdictLabel = '试用达标';
      verdictReason = `前10分钟可执行联动 ${Math.round(early10mActionableRate * 100)}%，正常发挥占比 ${Math.round(normalPlaySufficientRate * 100)}%`;
    } else {
      verdict = 'continue_trial';
      verdictLabel = '继续试用';
      verdictReason = '无显著反例，等待更多前10分钟人工复核样本';
    }
  }

  return {
    id,
    label,
    totalTrials,
    reviewedTrials,
    fullTrioReviewedTrials,
    diffFromBaselineCount,
    selectableRate: selectableTotal > 0 ? round3(selectableYes / selectableTotal) : null,
    adoptionRate: adoptedTotal > 0 ? round3(adoptedAny / adoptedTotal) : null,
    primaryAdoptionRate: adoptedTotal > 0 ? round3(adoptedPrimary / adoptedTotal) : null,
    notAdoptedReasons,
    bpSwapSuggestedCount,
    crossTierCount,
    crossTierAdoptedCount,
    early10mMarkedCount,
    early10mActionableRate,
    overperformMarkedCount,
    normalPlaySufficientRate,
    counterexamples: {
      sync_mismatch: { count: syncCount, cases: counterexamples.sync_mismatch.slice(0, 5) },
      invalid_swap: { count: swapCount, cases: counterexamples.invalid_swap.slice(0, 5) },
      bad_cross_tier: { count: crossCount, cases: counterexamples.bad_cross_tier.slice(0, 5) },
      too_late_to_execute: { count: lateCount, cases: counterexamples.too_late_to_execute.slice(0, 5) },
    },
    auxiliaryWinrate: {
      games: auxGames,
      wins: auxWins,
      winratePct: auxGames > 0 ? round1((auxWins / auxGames) * 100) : null,
      disclaimer: WINRATE_DISCLAIMER,
    },
    verdict,
    verdictLabel,
    verdictReason,
  };
}

/**
 * 生成分三套组合的校准汇总报告与非破坏性参数调整建议
 */
export function buildTrialCalibrationReport(entries = [], thresholds = {}) {
  const cfg = { ...DEFAULT_CALIBRATION_THRESHOLDS, ...(thresholds || {}) };
  const list = Array.isArray(entries) ? entries : [];

  const byTriad = {};
  for (const def of TRIAD_DEFS) {
    const groupEntries = list.filter((e) => normalizeTriadId(e?.triadId) === def.id);
    byTriad[def.id] = summarizeGroup(def.id, def.label, groupEntries, cfg);
  }
  const overall = summarizeGroup('overall', '全部组合', list, cfg);

  const parameterHints = [];
  const missingCore = ['top_jg_mid', 'jg_bot_sup', 'mid_bot_sup']
    .map((id) => byTriad[id])
    .filter((g) => g.reviewedTrials < cfg.minReviewedPerTriad);
  if (missingCore.length > 0) {
    parameterHints.push(
      `样本不足需继续试用：${missingCore.map((g) => `${g.label}(${g.reviewedTrials}/${cfg.minReviewedPerTriad})`).join('、')}`,
    );
  }
  if (overall.counterexamples.sync_mismatch.count > 0) {
    parameterHints.push(`检测到 ${overall.counterexamples.sync_mismatch.count} 例多端方案摘要不一致，优先排查中继同步与版本水位`);
  }
  if (overall.counterexamples.bad_cross_tier.count > 0) {
    const gaps = overall.counterexamples.bad_cross_tier.cases
      .map((c) => c.crossTierGapElo)
      .filter((g) => typeof g === 'number' && Number.isFinite(g));
    const minGap = gaps.length > 0 ? Math.min(...gaps) : null;
    parameterHints.push(
      minGap !== null
        ? `跨层误判最小分差为 ${minGap} Elo，建议评估将 maxCrossTierGapElo 收紧至 ${Math.max(8, Math.floor(minGap) - 1)} Elo`
        : '存在跨层误判反馈，建议复核个人熟练与三人联动门槛',
    );
  }
  if (overall.counterexamples.invalid_swap.count > 0) {
    parameterHints.push(`检测到 ${overall.counterexamples.invalid_swap.count} 例无效换位，建议复核换位收益门槛与目标分路样本量要求`);
  }
  if (overall.counterexamples.too_late_to_execute.count > 0) {
    parameterHints.push(`检测到 ${overall.counterexamples.too_late_to_execute.count} 例建议来不及执行，建议提前在预选阶段展示推荐`);
  }
  if (parameterHints.length === 0) {
    parameterHints.push('三套核心组合暂未发现明显校准反例，可继续保持当前参数观察');
  }

  return {
    schemaVersion: TRIO_TRIAL_SCHEMA_VERSION,
    thresholds: cfg,
    generatedAt: new Date().toISOString(),
    overall,
    byTriad,
    parameterHints,
    winrateDisclaimer: WINRATE_DISCLAIMER,
  };
}

/**
 * 导出脱敏校准报告（不含任何 puuid 或原始对局明细）
 */
export function exportSanitizedTrialReport(store, thresholds = {}) {
  const entries = Array.isArray(store?.entries) ? store.entries : [];
  return {
    schemaVersion: TRIO_TRIAL_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    report: buildTrialCalibrationReport(entries, thresholds),
    trials: entries.map((e) => ({
      trialId: e.trialId,
      createdAt: e.createdAt,
      triadId: e.triadId,
      triadLabel: e.triadLabel,
      legacyTop1: e.legacyBaseline?.top1 || null,
      trioPrimary: e.trioPlan?.primary || null,
      planVersion: e.trioPlan?.planVersion ?? null,
      crossTierPromoted: Boolean(e.trioPlan?.crossTierPromotion?.promoted),
      crossTierGapElo: e.trioPlan?.crossTierPromotion?.draftGapFromT1BestElo ?? null,
      bpSwapSuggested: Boolean(e.trioPlan?.bpSwap?.swapSuggested),
      lockCheck: e.lockCheck,
      staleDuringPick: Boolean(e.staleDuringPick),
      early10mSource: e.early10mSource || 'missing_timeline',
      issues: collectEntryIssues(e),
      feedbackCount: Object.keys(e.memberFeedbacks || {}).length,
      auxiliaryOutcome: e.auxiliaryOutcome || null,
    })),
  };
}
