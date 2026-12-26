import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluateBpTrioSwap, isRoleAssignedQueue, planLobbyTrioRoles } from '../src/lib/trio-roles.mjs';

function makeMember(accountId, label, primaryRole, secondaryRole, roleOverrides = {}, prefs = {}) {
  const roles = [0, 1, 2, 3, 4].map((role) => {
    const ov = roleOverrides[role] || {};
    const games = ov.games ?? (role === primaryRole ? 40 : role === secondaryRole ? 20 : 2);
    const strengthScore = ov.strengthScore ?? (games >= 5 ? 52 : null);
    const confidenceScore = ov.confidenceScore ?? (games >= 20 ? 80 : games >= 8 ? 55 : games > 0 ? 20 : 0);
    return {
      role,
      roleLabel: ['上单', '打野', '中单', '下路', '辅助'][role],
      longTerm: { games, effGames: games * 0.85, winrate: strengthScore ? 52 : null, shrunkWinrate: 51, perfIndex: 0 },
      recent: { games: ov.recentGames ?? (role === primaryRole ? 10 : 1), winrate: 50, streak: ov.streak ?? 0, form: ov.form ?? 'steady', formLabel: ov.form === 'cold' ? '4连败' : '状态平稳' },
      strength: { score: strengthScore, tier: strengthScore === null ? 'unknown' : strengthScore >= 60 ? 'strong' : strengthScore >= 46 ? 'solid' : 'weak', label: strengthScore === null ? '暂无评估' : strengthScore >= 60 ? '较强' : strengthScore >= 46 ? '稳定' : '偏弱' },
      confidence: { score: confidenceScore, level: confidenceScore >= 70 ? 'high' : confidenceScore >= 40 ? 'medium' : 'low', label: '可信' },
      willingness: prefs.excludedRoles?.includes(role) ? 'excluded' : prefs.lockedRoles?.includes(role) ? 'locked' : 'auto',
      competency: { status: games >= 10 ? 'ready' : 'playable', label: games >= 10 ? '可稳打' : '可补位', sampleInsufficient: games < 8 },
      topChampions: ov.topChampions || [],
    };
  });
  return {
    accountId,
    label,
    summary: {
      schemaVersion: 1,
      effective: {
        primaryRole,
        secondaryRole,
        primarySource: prefs.primarySource || 'auto',
        secondarySource: prefs.secondarySource || 'auto',
        lockedRoles: prefs.lockedRoles || [],
        excludedRoles: prefs.excludedRoles || [],
      },
      roles,
    },
  };
}

test('v0.17.0 lobby role planner keeps primaries when balanced and resists cold-streak-only swaps', () => {
  const members = [
    makeMember('acc-1', '甲', 0, 1, { 0: { form: 'cold', streak: -4, strengthScore: 52 } }),
    makeMember('acc-2', '乙', 1, 2, { 1: { strengthScore: 55 } }),
    makeMember('acc-3', '丙', 2, 1, { 2: { strengthScore: 54 } }),
  ];

  const plan = planLobbyTrioRoles({ members });
  assert.equal(plan.status, 'primary_kept');
  assert.equal(plan.swapSuggested, false);
  assert.equal(plan.assignment.triadId, 'top_jg_mid');
  assert.equal(plan.assignment.slots.find((s) => s.accountId === 'acc-1').role, 0);
  assert.equal(plan.assignment.slots.find((s) => s.accountId === 'acc-2').role, 1);
  assert.equal(plan.assignment.slots.find((s) => s.accountId === 'acc-3').role, 2);
});

test('v0.17.0 lobby role planner suggests swap only when target roles are proven and gain is clear', () => {
  // 乙打野偏弱但中单很强；丙中单偏弱但打野很强 -> 互换中野收益显著
  const members = [
    makeMember('acc-1', '甲', 0, 2),
    makeMember('acc-2', '乙', 1, 2, {
      1: { games: 35, strengthScore: 34, confidenceScore: 85 },
      2: { games: 35, strengthScore: 76, confidenceScore: 85 },
    }),
    makeMember('acc-3', '丙', 2, 1, {
      2: { games: 35, strengthScore: 35, confidenceScore: 85 },
      1: { games: 35, strengthScore: 75, confidenceScore: 85 },
    }),
  ];

  const plan = planLobbyTrioRoles({ members });
  assert.equal(plan.status, 'swap_suggested');
  assert.equal(plan.swapSuggested, true);
  assert.ok(plan.alternativeSwap.netGain >= 6);
  assert.ok(plan.alternativeSwap.pairs.some((p) => p.includes('互换')));
  assert.ok(plan.alternativeSwap.benefits.length > 0);
});

test('v0.17.0 lobby planner refuses to proactively swap into insufficient-sample role', () => {
  const members = [
    makeMember('acc-1', '甲', 0, 2),
    makeMember('acc-2', '乙', 1, 2, {
      1: { games: 35, strengthScore: 34, confidenceScore: 85 },
      2: { games: 3, strengthScore: 80, confidenceScore: 25 },
    }),
    makeMember('acc-3', '丙', 2, 1, {
      2: { games: 35, strengthScore: 35, confidenceScore: 85 },
      1: { games: 35, strengthScore: 76, confidenceScore: 85 },
    }),
  ];
  const plan = planLobbyTrioRoles({ members });
  assert.equal(plan.swapSuggested, false);
  assert.equal(plan.status, 'primary_kept');
});

test('v0.17.0 BP swap evaluates strictly within trio seats, handles unknown roles, and respects declined proposals', () => {
  const members = [
    makeMember('acc-1', '甲', 0, 1, {
      0: { games: 40, strengthScore: 70, confidenceScore: 90 },
      1: { games: 35, strengthScore: 35, confidenceScore: 85 },
    }),
    makeMember('acc-2', '乙', 1, 0, {
      1: { games: 40, strengthScore: 72, confidenceScore: 90 },
      0: { games: 35, strengthScore: 34, confidenceScore: 85 },
    }),
    makeMember('acc-3', '丙', 2, 4, { 2: { games: 30, strengthScore: 55, confidenceScore: 80 } }),
  ];

  // 1. 分路缺失时提示确认，不沿用大厅过期方案
  const awaiting = evaluateBpTrioSwap({
    members,
    assignedRolesByAccountId: { 'acc-1': 0, 'acc-2': null, 'acc-3': 2 },
  });
  assert.equal(awaiting.status, 'awaiting_roles');
  assert.equal(awaiting.needsRoleConfirmation, true);
  assert.equal(awaiting.swapSuggested, false);

  // 2. 分路互换（甲拿到打野、乙拿到上单）：建议仅在三人分到的 [0, 1, 2] 内部互换，绝不触碰下路/辅助路人
  const swap = evaluateBpTrioSwap({
    members,
    assignedRolesByAccountId: { 'acc-1': 1, 'acc-2': 0, 'acc-3': 2 },
  });
  assert.equal(swap.status, 'swap_suggested');
  assert.equal(swap.swapSuggested, true);
  for (const sl of swap.suggestedSwap.targetAssignment.slots) {
    assert.ok([0, 1, 2].includes(sl.role), 'Swap must stay strictly within trio assigned seats');
  }
  assert.ok(swap.suggestedSwap.pairs.some((p) => p.includes('互换')));

  // 3. 拒绝后不再重复提示同一方案
  const declined = evaluateBpTrioSwap({
    members,
    assignedRolesByAccountId: { 'acc-1': 1, 'acc-2': 0, 'acc-3': 2 },
    declinedProposalKeys: [swap.suggestedSwap.proposalKey],
  });
  assert.equal(declined.status, 'declined');
  assert.equal(declined.swapSuggested, false);

  // 4. 实际完成换位后重新计算为 keep_current
  const afterSwap = evaluateBpTrioSwap({
    members,
    assignedRolesByAccountId: { 'acc-1': 0, 'acc-2': 1, 'acc-3': 2 },
    declinedProposalKeys: [swap.suggestedSwap.proposalKey],
  });
  assert.equal(afterSwap.status, 'keep_current');
  assert.equal(afterSwap.swapSuggested, false);
});

test('v0.17.0 audit fixes: lobby lock outside triad, custom triad linkage parity, strict evidence, and queue check', () => {
  // 1. A 锁下路 (3)，B、C 均主上单 (0) -> 大厅方案必须严格保留 A 在下路 (3)
  const lockedMembers = [
    makeMember('acc-a', '甲', 3, 4, { 3: { games: 30, strengthScore: 55, confidenceScore: 80 } }, { lockedRoles: [3] }),
    makeMember('acc-b', '乙', 0, 1, { 0: { games: 40, strengthScore: 60, confidenceScore: 85 }, 1: { games: 25, strengthScore: 56, confidenceScore: 75 } }),
    makeMember('acc-c', '丙', 0, 2, { 0: { games: 40, strengthScore: 58, confidenceScore: 85 }, 2: { games: 20, strengthScore: 54, confidenceScore: 70 } }),
  ];
  const lockedPlan = planLobbyTrioRoles({ members: lockedMembers });
  assert.equal(lockedPlan.status, 'resolved_conflict');
  assert.equal(lockedPlan.assignment.slots.find((s) => s.accountId === 'acc-a').role, 3);

  // 2. 自定义非常规组合（上/中/下）：基准方案与候选同为 earlyLinkage=3.5，不再凭空多出 3.5 分换位偏置
  const customMembers = [
    makeMember('acc-1', '甲', 0, 1, { 0: { games: 30, strengthScore: 52, confidenceScore: 80 }, 1: { games: 20, strengthScore: 53, confidenceScore: 70 } }),
    makeMember('acc-2', '乙', 2, 0, { 2: { games: 30, strengthScore: 52, confidenceScore: 80 } }),
    makeMember('acc-3', '丙', 3, 4, { 3: { games: 30, strengthScore: 52, confidenceScore: 80 } }),
  ];
  const customPlan = planLobbyTrioRoles({ members: customMembers });
  assert.equal(customPlan.assignment.linkageBonus, 3.5);
  assert.equal(customPlan.swapSuggested, false);

  // 3. 手动设主位不能给自动推断的 0 局副位充当“证据充足”
  const manualLeakMembers = [
    makeMember('acc-1', '甲', 0, 1, {
      0: { games: 35, strengthScore: 34, confidenceScore: 85 },
      1: { games: 0, strengthScore: null, confidenceScore: 0 },
    }, { primarySource: 'manual', secondarySource: 'auto' }),
    makeMember('acc-2', '乙', 1, 0, {
      1: { games: 35, strengthScore: 35, confidenceScore: 85 },
      0: { games: 35, strengthScore: 75, confidenceScore: 85 },
    }),
    makeMember('acc-3', '丙', 2, 4, { 2: { games: 30, strengthScore: 55, confidenceScore: 80 } }),
  ];
  const manualPlan = planLobbyTrioRoles({ members: manualLeakMembers });
  assert.equal(manualPlan.swapSuggested, false);
  assert.equal(manualPlan.status, 'primary_kept');

  // 4. 非分路模式（大乱斗 / 盲选 / benchEnabled）不启用分路确认
  assert.equal(isRoleAssignedQueue(450, true), false);
  assert.equal(isRoleAssignedQueue(430, false), false);
  assert.equal(isRoleAssignedQueue(420, false), true);
  assert.equal(isRoleAssignedQueue(440, false), true);
  assert.equal(isRoleAssignedQueue(400, false), true);
});
