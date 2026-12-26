/**
 * 三人开黑大厅分路分配与 BP 内部换位建议引擎（v0.17.0）
 * - 纯函数、确定性、零网络：相同 3 份脱敏摘要在三台电脑上输出完全一致的方案
 * - 主位置优先，仅在个人实力/胜任度与三人早期联动明显优于现状时才建议换位
 * - BP 换位严格限定在三人实际分到的位置内部，绝不要求路人让位，也不反复提示已拒绝方案
 */

import { ROLE_LABELS, computeDuoPair } from './draft-engine.mjs';

export const TRIO_TRIADS = Object.freeze([
  Object.freeze({
    id: 'top_jg_mid',
    label: '上中野',
    roles: Object.freeze([0, 1, 2]),
    earlyLinkage: 6.0,
    style: '中野先动带节奏，上路接应控上半区',
  }),
  Object.freeze({
    id: 'jg_bot_sup',
    label: '下野辅',
    roles: Object.freeze([1, 3, 4]),
    earlyLinkage: 5.5,
    style: '野辅联动控下半区与小龙，保护下路发育',
  }),
  Object.freeze({
    id: 'mid_bot_sup',
    label: '中下辅',
    roles: Object.freeze([2, 3, 4]),
    earlyLinkage: 4.5,
    style: '中路游走支援下路，快速扩大下半区优势',
  }),
]);

const ROLE_IDS = [0, 1, 2, 3, 4];
const ROLE_ASSIGNED_QUEUE_IDS = new Set([400, 420, 440, 700]);

/**
 * 判断当前队列是否分配五路位置（大乱斗 / 盲选等不分路模式返回 false）
 */
export function isRoleAssignedQueue(queueId, benchEnabled = false) {
  if (benchEnabled) return false;
  const q = Number(queueId);
  if (Number.isInteger(q) && q > 0) {
    return ROLE_ASSIGNED_QUEUE_IDS.has(q);
  }
  return true;
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100 + 0;
}

function isValidRole(r) {
  return Number.isInteger(r) && r >= 0 && r <= 4;
}

function permutations3(arr) {
  const [a, b, c] = arr;
  return [
    [a, b, c],
    [a, c, b],
    [b, a, c],
    [b, c, a],
    [c, a, b],
    [c, b, a],
  ];
}

function getRoleEntry(summary, role) {
  const roles = Array.isArray(summary?.roles) ? summary.roles : [];
  return roles.find((r) => r && r.role === role) || null;
}

function isRoleExcluded(summary, role) {
  const excl = summary?.effective?.excludedRoles;
  return Array.isArray(excl) && excl.includes(role);
}

function isRoleLocked(summary, role) {
  const locked = summary?.effective?.lockedRoles;
  return Array.isArray(locked) && locked.includes(role);
}

function hasSufficientSwapEvidence(summary, role) {
  if (isRoleLocked(summary, role)) return true;
  const eff = summary?.effective || {};
  if (eff.primaryRole === role && eff.primarySource === 'manual') return true;
  if (eff.secondaryRole === role && eff.secondarySource === 'manual') return true;
  if (eff.primaryRole === role || eff.secondaryRole === role) {
    const entry = getRoleEntry(summary, role);
    if ((entry?.longTerm?.games || 0) >= 5 && (entry?.confidence?.score || 0) >= 30) return true;
  }
  const entry = getRoleEntry(summary, role);
  const games = Number(entry?.longTerm?.games || 0);
  const conf = Number(entry?.confidence?.score || 0);
  return games >= 8 && conf >= 45;
}

function scoreMemberRole(member, role, { isBp = false } = {}) {
  const summary = member?.summary;
  const entry = getRoleEntry(summary, role);
  const eff = summary?.effective || {};
  const excluded = isRoleExcluded(summary, role);
  const locked = isRoleLocked(summary, role);
  const isPrimary = eff.primaryRole === role;
  const isSecondary = eff.secondaryRole === role;

  const games = Number(entry?.longTerm?.games || 0);
  const conf = Number(entry?.confidence?.score || 0);
  const strengthScore = entry?.strength?.score;
  const hasStrength = typeof strengthScore === 'number' && Number.isFinite(strengthScore);

  let prefBonus = 0;
  if (isPrimary) prefBonus += 14;
  else if (isSecondary) prefBonus += 5;
  if (locked) prefBonus += 8;

  // 实力 × 可信度（无评估时记 0，绝不把缺失数据当作偏弱惩罚）
  const strengthPart = hasStrength ? (strengthScore - 50) * 0.45 * (conf / 100) : 0;

  // 样本不足轻微不确定性折扣（但不触发仅因连败强行换位）
  const sampleNote = games === 0 ? '无排位记录' : games < 8 ? `样本少(${games}局)` : null;
  const lowSamplePenalty = games === 0 ? (isPrimary || locked ? 0 : -4.5) : games < 5 && !isPrimary && !locked ? -3.0 : 0;

  // 连败本身绝不强制换走主位置
  const coldOnly = entry?.recent?.form === 'cold';
  const exclPenalty = excluded ? (isBp ? -35 : -100) : 0;

  return {
    total: prefBonus + strengthPart + lowSamplePenalty + exclPenalty,
    prefBonus,
    strengthPart,
    lowSamplePenalty,
    excluded,
    locked,
    isPrimary,
    isSecondary,
    games,
    conf,
    strengthScore: hasStrength ? strengthScore : null,
    strengthLabel: entry?.strength?.label || '暂无评估',
    coldOnly,
    sampleNote,
  };
}

function scorePairPoolSynergy(dataset, memberA, roleA, memberB, roleB, priorGames = 1000) {
  if (!dataset?.champions) return { rating: 0, bestPair: null };
  const champsA = (getRoleEntry(memberA?.summary, roleA)?.topChampions || []).slice(0, 3);
  const champsB = (getRoleEntry(memberB?.summary, roleB)?.topChampions || []).slice(0, 3);
  if (champsA.length === 0 || champsB.length === 0) return { rating: 0, bestPair: null };

  const scores = [];
  for (const ca of champsA) {
    for (const cb of champsB) {
      if (ca.championId === cb.championId) continue;
      const keyA = String(ca.championId);
      const keyB = String(cb.championId);
      if (!dataset.champions[keyA]?.full?.[roleA] || !dataset.champions[keyB]?.full?.[roleB]) continue;
      const pair = computeDuoPair(dataset, roleA, keyA, roleB, keyB, priorGames);
      if (pair && Number.isFinite(pair.rating)) {
        scores.push({
          rating: pair.rating,
          aName: ca.zhName || dataset.champions[keyA]?.zhName || keyA,
          bName: cb.zhName || dataset.champions[keyB]?.zhName || keyB,
        });
      }
    }
  }
  if (scores.length === 0) return { rating: 0, bestPair: null };
  scores.sort((x, y) => y.rating - x.rating);
  const top = scores.slice(0, 2);
  const avg = top.reduce((s, item) => s + item.rating, 0) / top.length;
  return {
    rating: Math.max(-4, Math.min(6, avg * 0.45)),
    bestPair: top[0],
  };
}

function evaluateAssignment(members, rolesTuple, dataset, { isBp = false, triad = null, priorGames = 1000 } = {}) {
  const slots = members.map((m, i) => ({
    accountId: m.accountId,
    label: m.label || m.accountId.slice(-6),
    role: rolesTuple[i],
    roleLabel: ROLE_LABELS[rolesTuple[i]],
    detail: scoreMemberRole(m, rolesTuple[i], { isBp }),
  }));

  const memberScore = slots.reduce((s, sl) => s + sl.detail.total, 0);
  let synergyScore = 0;
  const synergyHighlights = [];
  for (let i = 0; i < 3; i++) {
    for (let j = i + 1; j < 3; j++) {
      const syn = scorePairPoolSynergy(dataset, members[i], rolesTuple[i], members[j], rolesTuple[j], priorGames);
      synergyScore += syn.rating;
      if (syn.bestPair && syn.rating >= 0.8) {
        synergyHighlights.push(
          `${slots[i].roleLabel}${syn.bestPair.aName} + ${slots[j].roleLabel}${syn.bestPair.bName}`,
        );
      }
    }
  }
  synergyScore = Math.max(-6, Math.min(10, synergyScore));

  const linkageBonus = triad ? triad.earlyLinkage : 0;
  const totalScore = round2(memberScore + synergyScore + linkageBonus);
  const hasExclusionViolation = slots.some((sl) => sl.detail.excluded);
  const hasLockConflict = members.some((m, i) => {
    const locked = m.summary?.effective?.lockedRoles;
    if (!Array.isArray(locked) || locked.length === 0) return false;
    // 大厅模式下，锁定位置必须满足（即使不在该三人组合内也算冲突）；
    // BP 模式下仅当锁定位置在系统实际分配的三个席位内时才视为冲突。
    if (!isBp) return !locked.includes(rolesTuple[i]);
    return !locked.includes(rolesTuple[i]) && locked.some((lr) => rolesTuple.includes(lr));
  });
  const unprovenCount = members.reduce(
    (cnt, m, i) => cnt + (hasSufficientSwapEvidence(m?.summary, rolesTuple[i]) ? 0 : 1),
    0,
  );

  return {
    triadId: triad?.id || null,
    triadLabel: triad?.label || rolesTuple.map((r) => ROLE_LABELS[r]).join(' / '),
    style: triad?.style || '按实际分路发挥个人优势并保持联动',
    rolesTuple,
    slots: slots.map((sl) => ({
      accountId: sl.accountId,
      label: sl.label,
      role: sl.role,
      roleLabel: sl.roleLabel,
      strengthScore: sl.detail.strengthScore,
      strengthLabel: sl.detail.strengthLabel,
      confidenceScore: sl.detail.conf,
      games: sl.detail.games,
      isPrimary: sl.detail.isPrimary,
      isSecondary: sl.detail.isSecondary,
      excluded: sl.detail.excluded,
      locked: sl.detail.locked,
      coldOnly: sl.detail.coldOnly,
      sampleNote: sl.detail.sampleNote,
    })),
    memberScore: round2(memberScore),
    synergyScore: round2(synergyScore),
    linkageBonus: round2(linkageBonus),
    totalScore,
    hasExclusionViolation,
    hasLockConflict,
    unprovenCount,
    synergyHighlights: synergyHighlights.slice(0, 2),
  };
}

function buildProposalKey(scope, assignmentA, assignmentB) {
  const sig = (a) =>
    a.slots
      .map((sl) => `${sl.accountId}:${sl.role}`)
      .sort()
      .join('|');
  return `${scope}:${sig(assignmentA)}->${sig(assignmentB)}`;
}

function describeSwapDiff(members, fromAssign, toAssign) {
  const swaps = [];
  const benefits = [];
  const costs = [];
  const memberById = new Map(members.map((m) => [m.accountId, m]));

  for (let i = 0; i < fromAssign.slots.length; i++) {
    const f = fromAssign.slots[i];
    const t = toAssign.slots.find((sl) => sl.accountId === f.accountId);
    if (!t || f.role === t.role) continue;
    swaps.push({
      accountId: f.accountId,
      label: f.label,
      fromRole: f.role,
      fromRoleLabel: f.roleLabel,
      toRole: t.role,
      toRoleLabel: t.roleLabel,
    });
    const m = memberById.get(f.accountId);
    const fGames = f.games;
    const tGames = t.games;
    if (f.excluded && !t.excluded) {
      benefits.push(`${f.label} 避开已排除的 ${f.roleLabel}，改打 ${t.roleLabel}`);
    } else if (t.strengthScore !== null && f.strengthScore !== null && t.strengthScore > f.strengthScore + 4) {
      benefits.push(`${f.label} 改打 ${t.roleLabel}（实力 ${t.strengthScore} 高于 ${f.roleLabel} ${f.strengthScore}）`);
    } else if (t.isPrimary) {
      benefits.push(`${f.label} 回到主位置 ${t.roleLabel}`);
    }
    if (f.isPrimary && !t.isPrimary) {
      costs.push(`${f.label} 暂时离开主位置 ${f.roleLabel}`);
    }
    if (tGames < fGames && tGames < 15) {
      costs.push(`${f.label} 的 ${t.roleLabel} 样本较 ${f.roleLabel} 少（${tGames} 局）`);
    }
    if (!hasSufficientSwapEvidence(m?.summary, t.role)) {
      costs.push(`${f.label} 的 ${t.roleLabel} 历史证据不足`);
    }
  }

  if (toAssign.synergyScore > fromAssign.synergyScore + 0.8) {
    benefits.push(
      `三人组合配合度提升（+${round2(toAssign.synergyScore - fromAssign.synergyScore)}）` +
        (toAssign.synergyHighlights.length ? `：${toAssign.synergyHighlights.join('、')}` : ''),
    );
  }
  if (toAssign.linkageBonus > fromAssign.linkageBonus) {
    benefits.push(`切换至更早联动的「${toAssign.triadLabel}」结构（${toAssign.style}）`);
  }
  if (toAssign.synergyScore < fromAssign.synergyScore - 0.8) {
    costs.push(`常用英雄组合配合略有下降（${round2(toAssign.synergyScore - fromAssign.synergyScore)}）`);
  }

  return { swaps, benefits, costs };
}

function buildHumanPairs(swaps) {
  const used = new Set();
  const pairs = [];
  for (let i = 0; i < swaps.length; i++) {
    if (used.has(i)) continue;
    const a = swaps[i];
    const matchIdx = swaps.findIndex(
      (b, j) => j > i && !used.has(j) && a.toRole === b.fromRole && b.toRole === a.fromRole,
    );
    if (matchIdx >= 0) {
      const b = swaps[matchIdx];
      used.add(i);
      used.add(matchIdx);
      pairs.push(`${a.label}（${a.fromRoleLabel}）与 ${b.label}（${b.fromRoleLabel}）互换`);
    } else {
      used.add(i);
      pairs.push(`${a.label}：${a.fromRoleLabel} → ${a.toRoleLabel}`);
    }
  }
  return pairs;
}

/**
 * 大厅三人分路分配（确定性，优先保留各自意愿与主位置）
 */
export function planLobbyTrioRoles({ members = [], dataset = null, priorGames = 1000 } = {}) {
  if (!Array.isArray(members) || members.length !== 3) {
    return { status: 'incomplete', swapSuggested: false, assignment: null, alternativeSwap: null };
  }
  const sorted = [...members].sort((a, b) => String(a.accountId).localeCompare(String(b.accountId)));

  // 基准方案：尽可能保留每人各自的主位置
  const rawPrimaries = sorted.map((m) => m.summary?.effective?.primaryRole);
  const primariesValid = rawPrimaries.every(isValidRole) && new Set(rawPrimaries).size === 3;
  const matchedBaselineTriad = primariesValid
    ? TRIO_TRIADS.find((t) => t.roles.every((r) => rawPrimaries.includes(r))) || null
    : null;
  const customBaselineTriad =
    primariesValid && matchedBaselineTriad === null
      ? {
          id: 'custom_primary',
          label: rawPrimaries.map((r) => ROLE_LABELS[r]).join(' / '),
          roles: rawPrimaries,
          earlyLinkage: 3.5,
          style: '保留三人各自当前主位置',
        }
      : null;
  const effectiveBaselineTriad = matchedBaselineTriad || customBaselineTriad;
  const baselineAssignment = primariesValid
    ? evaluateAssignment(sorted, rawPrimaries, dataset, {
        isBp: false,
        triad: effectiveBaselineTriad,
        priorGames,
      })
    : null;

  // 在三套常用三人组合（上中野 / 下野辅 / 中下辅）、基准组合及包含全部锁定位置的组合内穷举
  const candidateTriads = [...TRIO_TRIADS];
  const triadKeySet = new Set(TRIO_TRIADS.map((t) => [...t.roles].sort((a, b) => a - b).join(',')));
  const pushCustomTriad = (roles, id, style) => {
    const key = [...roles].sort((a, b) => a - b).join(',');
    if (triadKeySet.has(key)) return;
    triadKeySet.add(key);
    candidateTriads.push({
      id,
      label: roles.map((r) => ROLE_LABELS[r]).join(' / '),
      roles,
      earlyLinkage: 3.5,
      style,
    });
  };
  if (customBaselineTriad) {
    pushCustomTriad(customBaselineTriad.roles, customBaselineTriad.id, customBaselineTriad.style);
  }
  const requiredLocked = new Set();
  for (const m of sorted) {
    const locked = m.summary?.effective?.lockedRoles;
    if (Array.isArray(locked) && locked.length === 1 && isValidRole(locked[0])) {
      requiredLocked.add(locked[0]);
    }
  }
  if (requiredLocked.size > 0 && requiredLocked.size <= 3) {
    const lockedArr = Array.from(requiredLocked);
    const remainingPool = ROLE_IDS.filter((r) => !requiredLocked.has(r));
    const need = 3 - lockedArr.length;
    if (need === 0) {
      pushCustomTriad(lockedArr, 'custom_locked', '满足三人锁定位置');
    } else if (need === 1) {
      for (const r1 of remainingPool) {
        pushCustomTriad([...lockedArr, r1], 'custom_locked', '满足锁定位置并匹配可用分路');
      }
    } else if (need === 2) {
      for (let i = 0; i < remainingPool.length; i++) {
        for (let j = i + 1; j < remainingPool.length; j++) {
          pushCustomTriad([...lockedArr, remainingPool[i], remainingPool[j]], 'custom_locked', '满足锁定位置并匹配可用分路');
        }
      }
    }
  }

  const allCandidates = [];
  for (const triad of candidateTriads) {
    for (const perm of permutations3(triad.roles)) {
      const ev = evaluateAssignment(sorted, perm, dataset, { isBp: false, triad, priorGames });
      if (ev.hasExclusionViolation || ev.hasLockConflict) continue;
      allCandidates.push(ev);
    }
  }
  allCandidates.sort((a, b) => b.totalScore - a.totalScore);

  if (allCandidates.length === 0) {
    return {
      status: 'conflict',
      swapSuggested: false,
      assignment: baselineAssignment,
      alternativeSwap: null,
      message: '三人锁定或排除位置存在冲突，请在大厅调整手动偏好',
    };
  }

  const best = allCandidates[0];
  if (!baselineAssignment || baselineAssignment.hasExclusionViolation || baselineAssignment.hasLockConflict) {
    const provenSorted = [...allCandidates].sort(
      (a, b) => a.unprovenCount - b.unprovenCount || b.totalScore - a.totalScore,
    );
    const resolved = provenSorted[0];
    const hasUnprovenSlots = resolved.unprovenCount > 0;
    return {
      status: 'resolved_conflict',
      swapSuggested: false,
      hasUnprovenSlots,
      assignment: resolved,
      alternativeSwap: null,
      message: hasUnprovenSlots
        ? '原主位置存在冲突或排除限制，已优先满足锁定偏好；部分分路样本不足，请手动核对'
        : '原主位置存在冲突或排除限制，已按胜任能力与锁定偏好生成可行分工',
    };
  }

  const sameAsBaseline = best.slots.every(
    (sl, i) => sl.role === baselineAssignment.slots[i].role,
  );
  if (sameAsBaseline) {
    return {
      status: 'primary_kept',
      swapSuggested: false,
      assignment: baselineAssignment,
      alternativeSwap: null,
      message: `保留三人主位置（${baselineAssignment.triadLabel}）：${baselineAssignment.style}`,
    };
  }

  const netGain = round2(best.totalScore - baselineAssignment.totalScore);
  const diff = describeSwapDiff(sorted, baselineAssignment, best);
  const allTargetsProven = diff.swaps.every((sw) => {
    const member = sorted.find((m) => m.accountId === sw.accountId);
    return hasSufficientSwapEvidence(member?.summary, sw.toRole);
  });

  // 样本不足或仅因连败不主动建议换位，默认保留主位置
  if (!allTargetsProven || netGain < 6.0) {
    return {
      status: 'primary_kept',
      swapSuggested: false,
      assignment: baselineAssignment,
      alternativeSwap: null,
      message: !allTargetsProven
        ? '替代分路样本不足，默认保留三人主位置'
        : '替代方案优势不明显，默认保留三人主位置',
    };
  }

  const proposalKey = buildProposalKey('lobby', baselineAssignment, best);
  return {
    status: 'swap_suggested',
    swapSuggested: true,
    assignment: baselineAssignment,
    alternativeSwap: {
      proposalKey,
      targetAssignment: best,
      pairs: buildHumanPairs(diff.swaps),
      swaps: diff.swaps,
      netGain,
      benefits: diff.benefits,
      costs: diff.costs,
    },
    message: `建议大厅考虑换位（净提升 +${netGain}），未采纳前仍以主位置为准`,
  };
}

/**
 * 选人阶段（BP）三人内部换位评估：
 * - 绝不涉及路人位置
 * - 实际分路缺失或重复时提示确认，绝不沿用大厅过期方案
 * - 已拒绝过的方案不再重复提示
 */
export function evaluateBpTrioSwap({
  members = [],
  assignedRolesByAccountId = {},
  dataset = null,
  declinedProposalKeys = [],
  priorGames = 1000,
} = {}) {
  if (!Array.isArray(members) || members.length !== 3) {
    return {
      status: 'inactive',
      needsRoleConfirmation: false,
      swapSuggested: false,
      currentAssignment: null,
      suggestedSwap: null,
      message: '',
    };
  }
  const sorted = [...members].sort((a, b) => String(a.accountId).localeCompare(String(b.accountId)));
  const assignedRoles = sorted.map((m) => {
    const raw = assignedRolesByAccountId?.[m.accountId];
    return isValidRole(raw) ? raw : null;
  });

  if (assignedRoles.some((r) => r === null) || new Set(assignedRoles).size !== 3) {
    return {
      status: 'awaiting_roles',
      needsRoleConfirmation: true,
      swapSuggested: false,
      currentAssignment: null,
      suggestedSwap: null,
      message: '部分成员实际分路尚未确认或存在冲突，请先确认实际分路，不沿用大厅过期方案',
    };
  }

  const matchedTriad =
    TRIO_TRIADS.find((t) => t.roles.every((r) => assignedRoles.includes(r))) || null;
  const currentAssignment = evaluateAssignment(sorted, assignedRoles, dataset, {
    isBp: true,
    triad: matchedTriad,
    priorGames,
  });

  const declinedSet = new Set(Array.isArray(declinedProposalKeys) ? declinedProposalKeys : []);
  const perms = permutations3(assignedRoles)
    .map((perm) => evaluateAssignment(sorted, perm, dataset, { isBp: true, triad: matchedTriad, priorGames }))
    .filter((ev) => !ev.hasExclusionViolation && !ev.hasLockConflict)
    .sort((a, b) => b.totalScore - a.totalScore);

  if (perms.length === 0) {
    return {
      status: 'keep_current',
      needsRoleConfirmation: false,
      swapSuggested: false,
      currentAssignment,
      suggestedSwap: null,
      message: '当前实际分路内无更优无冲突方案，按现状推荐',
    };
  }

  const best = perms[0];
  const sameAsCurrent = best.slots.every((sl, i) => sl.role === currentAssignment.slots[i].role);
  if (sameAsCurrent) {
    return {
      status: 'keep_current',
      needsRoleConfirmation: false,
      swapSuggested: false,
      currentAssignment,
      suggestedSwap: null,
      message: '当前分配已是三人内部较优方案',
    };
  }

  const diff = describeSwapDiff(sorted, currentAssignment, best);
  const netGain = round2(best.totalScore - currentAssignment.totalScore);
  const allTargetsProven = diff.swaps.every((sw) => {
    const member = sorted.find((m) => m.accountId === sw.accountId);
    return hasSufficientSwapEvidence(member?.summary, sw.toRole);
  });
  const rescuesProblemSeat = currentAssignment.slots.some(
    (sl) => sl.excluded || (sl.games === 0 && !sl.isPrimary && !sl.locked),
  );

  const shouldSuggest =
    allTargetsProven && (rescuesProblemSeat ? netGain >= 4.0 : netGain >= 8.0);

  if (!shouldSuggest) {
    return {
      status: 'keep_current',
      needsRoleConfirmation: false,
      swapSuggested: false,
      currentAssignment,
      suggestedSwap: null,
      message: '换位优势不明显或目标位置样本不足，按当前实际分路推荐',
    };
  }

  const proposalKey = buildProposalKey('bp', currentAssignment, best);
  if (declinedSet.has(proposalKey)) {
    return {
      status: 'declined',
      needsRoleConfirmation: false,
      swapSuggested: false,
      declinedProposalKey: proposalKey,
      currentAssignment,
      suggestedSwap: null,
      message: '已暂不换位，按当前实际分路推荐',
    };
  }

  return {
    status: 'swap_suggested',
    needsRoleConfirmation: false,
    swapSuggested: true,
    currentAssignment,
    suggestedSwap: {
      proposalKey,
      targetAssignment: best,
      pairs: buildHumanPairs(diff.swaps),
      swaps: diff.swaps,
      netGain,
      benefits: diff.benefits,
      costs: diff.costs,
    },
    message: `建议内部换位：${buildHumanPairs(diff.swaps).join('；')}`,
  };
}
