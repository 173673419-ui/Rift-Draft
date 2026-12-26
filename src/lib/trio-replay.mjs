/**
 * v0.18.0 三人英雄推荐与有限跨层回放基准
 * - 独立于原纯阵容回放基准（不修改原基准口径）
 * - 覆盖上中野 / 下野辅 / 中下辅三套组合、锁人重算、禁选变化、双人同轮与 5 类跨层拦截场景
 * - 严格验证 T3+、样本不足、分差超限、冷门保护及原始评级不被篡改
 */

import {
  DEFAULT_CANDIDATE_FILTER,
  DEFAULT_TIER_CONFIG,
  ROLE_LABELS,
  computeDuoPair,
  evaluateCandidateForRole,
  getLaneTotals,
  isEligibleRoleCandidate,
  predictTeamRoles,
  rankCandidatesWithTiers,
} from './draft-engine.mjs';
import {
  DEFAULT_TRIO_DRAFT_CONFIG,
  computeTrioDraftPlan,
} from './trio-draft.mjs';

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100 + 0;
}

function makeSummary({ primaryRole, roleTopChamps = {}, roleGames = {}, confidence = 85 }) {
  return {
    schemaVersion: 1,
    updatedAt: '2026-12-26T00:00:00Z',
    totalRankedGames: 120,
    totalRecentGames: 25,
    recentWindowLabel: '近30天',
    effective: {
      primaryRole,
      secondaryRole: null,
      primarySource: 'auto',
      secondarySource: 'none',
      lockedRoles: [],
      excludedRoles: [],
    },
    inferred: {
      primaryRole,
      secondaryRole: null,
      confidence: 'high',
      pattern: 'clear_main',
      patternLabel: '主位明确',
    },
    roles: [0, 1, 2, 3, 4].map((role) => {
      const top = Array.isArray(roleTopChamps[role]) ? roleTopChamps[role] : [];
      const games = roleGames[role] ?? (role === primaryRole ? 40 : 12);
      return {
        role,
        roleLabel: ROLE_LABELS[role],
        longTerm: { games, effGames: games * 0.85, winrate: 56, shrunkWinrate: 55, perfIndex: 0.3 },
        recent: { games: Math.min(10, games), winrate: 58, streak: 1, form: 'steady', formLabel: '状态平稳' },
        strength: { score: 58, tier: 'solid', label: '稳定' },
        confidence: { score: confidence, level: confidence >= 70 ? 'high' : confidence >= 40 ? 'medium' : 'low', label: '可信度高' },
        willingness: 'auto',
        competency: { status: 'ready', label: '可稳打', sampleInsufficient: false },
        topChampions: top,
      };
    }),
    topPartyCombos: [],
  };
}

function comfortEntry(dataset, championId, { games = 22, effGames = 18, winrate = 62, personalRating = 9.0, daysSinceLastPlay = 4, tag = '绝活' } = {}) {
  const k = String(championId);
  return {
    championId: Number(championId),
    zhName: dataset?.champions?.[k]?.zhName || k,
    games,
    effGames,
    wins: Math.round((games * winrate) / 100),
    winrate,
    tag,
    recentGames: Math.min(5, games),
    daysSinceLastPlay,
    personalRating,
  };
}

function findRealTierSample(dataset, role, partnerRole, partnerId, theirTeam = [], bans = [], cnStats = null) {
  const laneTotals = getLaneTotals(dataset, role, cnStats);
  const bansSet = new Set(bans.map(String));
  const allyMap = partnerId > 0 ? new Map([[partnerRole, String(partnerId)]]) : new Map();
  const enemyPred = predictTeamRoles(
    dataset,
    theirTeam.map((p) => ({ championKey: String(p.championId), role: p.role })),
    { cnStats },
  );

  const raw = [];
  for (const champ of Object.values(dataset.champions || {})) {
    const k = String(champ.key);
    if (bansSet.has(k) || k === String(partnerId || '')) continue;
    const sc = isEligibleRoleCandidate(champ, role, {
      minRoleGames: DEFAULT_CANDIDATE_FILTER.minRoleGames,
      minRoleShare: DEFAULT_CANDIDATE_FILTER.minRoleShare,
      minLanePickShare: DEFAULT_CANDIDATE_FILTER.minLanePickShare,
      laneTotals,
      cnStats,
      includeNiche: false,
    });
    if (!sc.eligible) continue;
    const ev = evaluateCandidateForRole(dataset, {
      myRole: role,
      allyMapWithoutSelf: allyMap,
      enemyMap: enemyPred.bestComp,
      enemyWeightedComps: enemyPred.weightedComps,
      candidateKey: k,
      config: { riskLevel: 'medium', cnStats },
    });
    const syn = partnerId > 0 ? computeDuoPair(dataset, role, k, partnerRole, String(partnerId), 1000) : { rating: 0, games: 0 };
    raw.push({
      championKey: k,
      zhName: champ.zhName || k,
      lanePickShare: sc.lanePickShare,
      niche: sc.niche,
      matchupRating: ev.matchupRating,
      duoRating: ev.duoRating,
      draftDeltaRating: ev.draftDeltaRating,
      fullGames30d: ev.fullGames30d,
      synRating: syn.rating,
      synGames: syn.games,
    });
  }

  const ranked = rankCandidatesWithTiers(raw, {
    tierGapElo: DEFAULT_TIER_CONFIG.tierGapElo,
    auxCapElo: DEFAULT_TIER_CONFIG.auxCapElo,
  });

  const t1 = ranked.find((x) => x.tier === 1 && x.topTierEligible);
  const t1BestDraft = t1 ? Math.max(...ranked.filter((x) => x.tier === 1 && x.topTierEligible).map((x) => x.draftDeltaRating)) : 0;
  const pickT2 = (filterFn) =>
    ranked.find(
      (x) =>
        x.tier === 2 &&
        x.topTierEligible &&
        !x.niche &&
        x.lanePickShare >= DEFAULT_TIER_CONFIG.lowPickShare &&
        filterFn(x, t1BestDraft - x.draftDeltaRating),
    );

  const t2CloseSyn = pickT2((x, gap) => gap >= 10 && gap <= 14.5 && x.synGames >= 150 && x.synRating >= 2.0)
    || pickT2((x, gap) => gap <= 16 && x.synGames >= 150 && x.synRating >= 1.0)
    || pickT2((x, gap) => gap <= 18);
  const t2MidGap = pickT2((x, gap) => gap > 12.5 && gap <= 16.5 && x.synGames >= 150 && x.synRating >= 1.5);
  const t2TooFar = pickT2((_x, gap) => gap > 20) || ranked.find((x) => x.tier === 2 && t1BestDraft - x.draftDeltaRating > 18);
  const t2LowPick = ranked.find(
    (x) => x.tier === 2 && (!x.topTierEligible || x.lanePickShare < DEFAULT_TIER_CONFIG.lowPickShare),
  );
  const t3Cand = ranked.find((x) => x.tier >= 3 && x.lanePickShare >= DEFAULT_TIER_CONFIG.lowPickShare) || ranked.find((x) => x.tier >= 3);

  return { t1, t2CloseSyn, t2MidGap, t2TooFar, t2LowPick, t3Cand, ranked };
}

function makeBoard({ queueId = 420, trioSeats, theirTeam = [], bans = [], actionGroups = [] }) {
  const myTeam = trioSeats.map((s, idx) => ({
    cellId: idx,
    role: s.role,
    championId: s.championId || 0,
    pickIntent: 0,
    locked: Boolean(s.locked && s.championId > 0),
    isTrioMember: true,
    memberHash: s.memberHash,
  }));
  return { queueId, benchEnabled: false, phase: 'PLANNING', myTeam, theirTeam, bans, actionGroups };
}

function firstValidId(dataset, role, candidates) {
  for (const id of candidates) {
    if (dataset?.champions?.[String(id)]?.full?.[role]?.[1] >= 1000) return Number(id);
  }
  const fallback = Object.values(dataset?.champions || {}).find((c) => c?.full?.[role]?.[1] >= 1000);
  return fallback ? Number(fallback.key) : candidates[0];
}

/**
 * 构建 12+ 个覆盖三套组合、锁人重算、禁选变化、双人同轮与跨层拦截的真实数据集场景
 */
export function buildDefaultTrioReplayScenarios(dataset, { cnStats = null } = {}) {
  if (!dataset?.champions) return [];

  const topId = firstValidId(dataset, 0, [54, 122, 516, 266]);
  const jgId = firstValidId(dataset, 1, [64, 59, 120, 254]);
  const midId = firstValidId(dataset, 2, [103, 61, 112, 3]);
  const botId = firstValidId(dataset, 3, [222, 145, 202, 498]);
  const supId = firstValidId(dataset, 4, [111, 89, 412, 902]);

  const enemyMid = firstValidId(dataset, 2, [157, 238, 103]);
  const enemySup = firstValidId(dataset, 4, [89, 111, 412]);
  const enemyTop = firstValidId(dataset, 0, [122, 266, 54]);

  const sMid = findRealTierSample(dataset, 2, 1, jgId, [{ role: 2, championId: enemyMid, locked: true }], [], cnStats);
  const sJg = findRealTierSample(dataset, 1, 2, midId, [{ role: 0, championId: enemyTop, locked: true }], [], cnStats);
  const sSup = findRealTierSample(dataset, 4, 3, botId, [{ role: 4, championId: enemySup, locked: true }], [], cnStats);

  // 搜索中下辅真实强联动 T2 挑战案例（如 沙漠玫瑰 + 深海泰坦）
  const enemyBot = firstValidId(dataset, 3, [202, 145, 222]);
  const sBotNaut = findRealTierSample(dataset, 3, 4, supId, [{ role: 3, championId: enemyBot, locked: true }], [], cnStats);
  const promoBotId = dataset?.champions?.['360']?.full?.[3]?.[1] >= 1000
    ? 360
    : (sBotNaut.t2CloseSyn?.championKey ? Number(sBotNaut.t2CloseSyn.championKey) : botId);

  // 为低登场冷门保护专门搜索真正 lanePickShare < 1% 或 topTierEligible === false 的英雄
  const lowPickSearchTotals = getLaneTotals(dataset, 2, cnStats);
  const realLowPickMid = Object.values(dataset.champions || {}).find((c) => {
    const sc = isEligibleRoleCandidate(c, 2, {
      minRoleGames: DEFAULT_CANDIDATE_FILTER.minRoleGames,
      minRoleShare: DEFAULT_CANDIDATE_FILTER.minRoleShare,
      minLanePickShare: DEFAULT_CANDIDATE_FILTER.minLanePickShare,
      laneTotals: lowPickSearchTotals,
      cnStats,
      includeNiche: true,
    });
    return sc.eligible && (sc.niche || sc.lanePickShare < DEFAULT_TIER_CONFIG.lowPickShare);
  });

  const mkMembers = (roles, poolByIdx) =>
    roles.map((r, i) => ({
      accountId: `acc-${i}`,
      memberHash: `hash-${i}`,
      label: ['甲', '乙', '丙'][i],
      summary: makeSummary({ primaryRole: r, roleTopChamps: poolByIdx[i] || {} }),
    }));

  const promoMidId = sMid.t2CloseSyn?.championKey ? Number(sMid.t2CloseSyn.championKey) : midId;
  const promoMidGapId = sMid.t2MidGap?.championKey ? Number(sMid.t2MidGap.championKey) : promoMidId;
  const tooFarMidId = sMid.t2TooFar?.championKey ? Number(sMid.t2TooFar.championKey) : promoMidId;
  const lowPickMidId = sMid.t2LowPick?.championKey
    ? Number(sMid.t2LowPick.championKey)
    : realLowPickMid
      ? Number(realLowPickMid.key)
      : promoMidId;
  const t3MidId = sMid.t3Cand?.championKey ? Number(sMid.t3Cand.championKey) : promoMidId;

  const t1MidBan = sMid.t1?.championKey ? [Number(sMid.t1.championKey)] : [];

  return [
    {
      name: 'top-jg-mid-open',
      expect: '上中野首轮推荐（中野先动+上路接应）',
      members: mkMembers([0, 1, 2], [
        { 0: [comfortEntry(dataset, topId)] },
        { 1: [comfortEntry(dataset, jgId)] },
        { 2: [comfortEntry(dataset, midId)] },
      ]),
      board: makeBoard({
        trioSeats: [
          { role: 0, memberHash: 'hash-0' },
          { role: 1, memberHash: 'hash-1' },
          { role: 2, memberHash: 'hash-2' },
        ],
        theirTeam: [{ role: 2, championId: enemyMid, locked: true }],
        actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 1 }]],
      }),
    },
    {
      name: 'top-jg-mid-t2-challenge',
      expect: '上中野 T2 绝活+强联动挑战 T1',
      members: mkMembers([0, 1, 2], [
        { 0: [comfortEntry(dataset, topId)] },
        { 1: [comfortEntry(dataset, jgId)] },
        { 2: [comfortEntry(dataset, promoMidId, { games: 35, effGames: 28, winrate: 66, personalRating: 11.5 })] },
      ]),
      board: makeBoard({
        trioSeats: [
          { role: 0, memberHash: 'hash-0' },
          { role: 1, memberHash: 'hash-1', championId: jgId, locked: true },
          { role: 2, memberHash: 'hash-2' },
        ],
        theirTeam: [{ role: 2, championId: enemyMid, locked: true }],
        actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]],
      }),
    },
    {
      name: 'top-jg-mid-gap-sweep',
      expect: '上中野中等分差 T2（用于分差上限校准）',
      members: mkMembers([0, 1, 2], [
        { 0: [comfortEntry(dataset, topId)] },
        { 1: [comfortEntry(dataset, jgId)] },
        { 2: [comfortEntry(dataset, promoMidGapId, { games: 35, effGames: 28, winrate: 66, personalRating: 11.5 })] },
      ]),
      board: makeBoard({
        trioSeats: [
          { role: 0, memberHash: 'hash-0' },
          { role: 1, memberHash: 'hash-1', championId: jgId, locked: true },
          { role: 2, memberHash: 'hash-2' },
        ],
        theirTeam: [{ role: 2, championId: enemyMid, locked: true }],
        actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]],
      }),
    },
    {
      name: 'top-jg-mid-ban-shift',
      expect: '禁用原 T1 首选后重算',
      members: mkMembers([0, 1, 2], [
        { 0: [comfortEntry(dataset, topId)] },
        { 1: [comfortEntry(dataset, jgId)] },
        { 2: [comfortEntry(dataset, promoMidId, { games: 28, effGames: 22, winrate: 64, personalRating: 10.5 })] },
      ]),
      board: makeBoard({
        trioSeats: [
          { role: 0, memberHash: 'hash-0' },
          { role: 1, memberHash: 'hash-1', championId: jgId, locked: true },
          { role: 2, memberHash: 'hash-2' },
        ],
        theirTeam: [{ role: 2, championId: enemyMid, locked: true }],
        bans: t1MidBan,
        actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]],
      }),
    },
    {
      name: 'guard-low-personal-sample',
      expect: '护栏：个人样本不足不得跨层',
      members: mkMembers([0, 1, 2], [
        { 0: [comfortEntry(dataset, topId)] },
        { 1: [comfortEntry(dataset, jgId)] },
        { 2: [comfortEntry(dataset, promoMidId, { games: 3, effGames: 2.5, winrate: 100, personalRating: 10.0, tag: '玩过' })] },
      ]),
      board: makeBoard({
        trioSeats: [
          { role: 0, memberHash: 'hash-0' },
          { role: 1, memberHash: 'hash-1', championId: jgId, locked: true },
          { role: 2, memberHash: 'hash-2' },
        ],
        theirTeam: [{ role: 2, championId: enemyMid, locked: true }],
        actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]],
      }),
    },
    {
      name: 'guard-stale-personal',
      expect: '护栏：超过 90 天未玩不得跨层',
      members: mkMembers([0, 1, 2], [
        { 0: [comfortEntry(dataset, topId)] },
        { 1: [comfortEntry(dataset, jgId)] },
        { 2: [comfortEntry(dataset, promoMidId, { games: 30, effGames: 20, winrate: 65, personalRating: 10.0, daysSinceLastPlay: 140 })] },
      ]),
      board: makeBoard({
        trioSeats: [
          { role: 0, memberHash: 'hash-0' },
          { role: 1, memberHash: 'hash-1', championId: jgId, locked: true },
          { role: 2, memberHash: 'hash-2' },
        ],
        theirTeam: [{ role: 2, championId: enemyMid, locked: true }],
        actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]],
      }),
    },
    {
      name: 'guard-excess-gap',
      expect: '护栏：分差过大不得跨层',
      members: mkMembers([0, 1, 2], [
        { 0: [comfortEntry(dataset, topId)] },
        { 1: [comfortEntry(dataset, jgId)] },
        { 2: [comfortEntry(dataset, tooFarMidId, { games: 40, effGames: 32, winrate: 68, personalRating: 12.0 })] },
      ]),
      board: makeBoard({
        trioSeats: [
          { role: 0, memberHash: 'hash-0' },
          { role: 1, memberHash: 'hash-1', championId: jgId, locked: true },
          { role: 2, memberHash: 'hash-2' },
        ],
        theirTeam: [{ role: 2, championId: enemyMid, locked: true }],
        actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]],
      }),
    },
    {
      name: 'guard-low-pick-niche',
      expect: '护栏：低登场/冷门英雄保护不得跨层',
      members: mkMembers([0, 1, 2], [
        { 0: [comfortEntry(dataset, topId)] },
        { 1: [comfortEntry(dataset, jgId)] },
        { 2: [comfortEntry(dataset, lowPickMidId, { games: 40, effGames: 32, winrate: 70, personalRating: 12.0 })] },
      ]),
      board: makeBoard({
        trioSeats: [
          { role: 0, memberHash: 'hash-0' },
          { role: 1, memberHash: 'hash-1', championId: jgId, locked: true },
          { role: 2, memberHash: 'hash-2' },
        ],
        theirTeam: [{ role: 2, championId: enemyMid, locked: true }],
        actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]],
      }),
    },
    {
      name: 'guard-t3-blocked',
      expect: '护栏：T3 及以下永远不得越至首位',
      members: mkMembers([0, 1, 2], [
        { 0: [comfortEntry(dataset, topId)] },
        { 1: [comfortEntry(dataset, jgId)] },
        { 2: [comfortEntry(dataset, t3MidId, { games: 45, effGames: 38, winrate: 72, personalRating: 12.0 })] },
      ]),
      board: makeBoard({
        trioSeats: [
          { role: 0, memberHash: 'hash-0' },
          { role: 1, memberHash: 'hash-1', championId: jgId, locked: true },
          { role: 2, memberHash: 'hash-2' },
        ],
        theirTeam: [{ role: 2, championId: enemyMid, locked: true }],
        actionGroups: [[{ type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 2 }]],
      }),
    },
    {
      name: 'jg-bot-sup-pair-turn',
      expect: '下野辅双人同轮（野辅联动+ADC 安全发育）',
      members: mkMembers([1, 3, 4], [
        { 1: [comfortEntry(dataset, sJg.t2CloseSyn ? Number(sJg.t2CloseSyn.championKey) : jgId, { games: 25, effGames: 20, winrate: 62, personalRating: 9.0 })] },
        { 3: [comfortEntry(dataset, botId)] },
        { 4: [comfortEntry(dataset, supId)] },
      ]),
      board: makeBoard({
        trioSeats: [
          { role: 1, memberHash: 'hash-0' },
          { role: 3, memberHash: 'hash-1', championId: botId, locked: true },
          { role: 4, memberHash: 'hash-2' },
        ],
        theirTeam: [{ role: 4, championId: enemySup, locked: true }],
        actionGroups: [[
          { type: 'pick', actorCellId: 0, isInProgress: true, completed: false, turnIdx: 3 },
          { type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 3 },
        ]],
      }),
    },
    {
      name: 'mid-bot-sup-pair-turn',
      expect: '中下辅双人同轮（中路支援+下路接应）',
      members: mkMembers([2, 3, 4], [
        { 2: [comfortEntry(dataset, midId)] },
        { 3: [comfortEntry(dataset, botId)] },
        { 4: [comfortEntry(dataset, sSup.t2CloseSyn ? Number(sSup.t2CloseSyn.championKey) : supId, { games: 25, effGames: 20, winrate: 62, personalRating: 9.0 })] },
      ]),
      board: makeBoard({
        trioSeats: [
          { role: 2, memberHash: 'hash-0', championId: midId, locked: true },
          { role: 3, memberHash: 'hash-1' },
          { role: 4, memberHash: 'hash-2' },
        ],
        theirTeam: [{ role: 4, championId: enemySup, locked: true }],
        actionGroups: [[
          { type: 'pick', actorCellId: 1, isInProgress: true, completed: false, turnIdx: 4 },
          { type: 'pick', actorCellId: 2, isInProgress: true, completed: false, turnIdx: 4 },
        ]],
      }),
    },
    {
      name: 'mid-bot-sup-t2-challenge',
      expect: '中下辅真实强联动 T2 绝活挑战 T1（分差校准核心场景）',
      members: mkMembers([2, 3, 4], [
        { 2: [comfortEntry(dataset, midId)] },
        { 3: [comfortEntry(dataset, promoBotId, { games: 35, effGames: 28, winrate: 66, personalRating: 11.5 })] },
        { 4: [comfortEntry(dataset, supId)] },
      ]),
      board: makeBoard({
        trioSeats: [
          { role: 2, memberHash: 'hash-0' },
          { role: 3, memberHash: 'hash-1' },
          { role: 4, memberHash: 'hash-2', championId: supId, locked: true },
        ],
        theirTeam: [{ role: 3, championId: enemyBot, locked: true }],
        actionGroups: [[{ type: 'pick', actorCellId: 1, isInProgress: true, completed: false, turnIdx: 2 }]],
      }),
    },
    {
      name: 'top-jg-mid-all-locked',
      expect: '三人全锁输出最终一句话执行方案',
      members: mkMembers([0, 1, 2], [
        { 0: [comfortEntry(dataset, topId)] },
        { 1: [comfortEntry(dataset, jgId)] },
        { 2: [comfortEntry(dataset, midId)] },
      ]),
      board: makeBoard({
        trioSeats: [
          { role: 0, memberHash: 'hash-0', championId: topId, locked: true },
          { role: 1, memberHash: 'hash-1', championId: jgId, locked: true },
          { role: 2, memberHash: 'hash-2', championId: midId, locked: true },
        ],
        theirTeam: [{ role: 2, championId: enemyMid, locked: true }],
      }),
    },
  ];
}

export function runTrioReplayBenchmark({ dataset, cnStats = null, config = {} } = {}) {
  const cfg = { ...DEFAULT_TRIO_DRAFT_CONFIG, ...(config || {}) };
  const scenarios = buildDefaultTrioReplayScenarios(dataset, { cnStats });
  const cases = [];

  let promotedCount = 0;
  let gapSum = 0;
  let gapMax = 0;
  let t3Violations = 0;
  let lowSampleViolations = 0;
  let excessGapViolations = 0;
  let nicheProtectionViolations = 0;
  let tierMutationViolations = 0;

  for (const sc of scenarios) {
    const plan = computeTrioDraftPlan({
      members: sc.members,
      board: sc.board,
      dataset,
      cnStats,
      config: cfg,
    });

    const promo = plan.crossTierPromotion;
    if (promo?.promoted) {
      promotedCount += 1;
      gapSum += promo.draftGapFromT1BestElo;
      gapMax = Math.max(gapMax, promo.draftGapFromT1BestElo);

      if (promo.fromTier !== 2) t3Violations += 1;
      if (promo.draftGapFromT1BestElo > cfg.maxCrossTierGapElo + 1e-9) excessGapViolations += 1;
      if (plan.turnMode === 'solo' && plan.primary) {
        if (plan.primary.tier !== 2 || plan.primary.tierLabel !== 'T2') tierMutationViolations += 1;
        if (!plan.primary.personalReliable || !plan.primary.trioReliable) lowSampleViolations += 1;
        if (plan.primary.niche || plan.primary.lowPick || !plan.primary.topTierEligible) {
          nicheProtectionViolations += 1;
        }
      }
      if (plan.turnMode === 'simultaneous_pair' && plan.simultaneousPair?.sides) {
        for (const s of plan.simultaneousPair.sides) {
          if (s.pick?.tier > 2) t3Violations += 1;
          if (!s.pick?.personalReliable) lowSampleViolations += 1;
          if (s.pick?.niche || s.pick?.lowPick || !s.pick?.topTierEligible) {
            nicheProtectionViolations += 1;
          }
        }
      }
    }

    const firstAuditRejected = (plan.crossTierAudit || []).find((a) => !a.promoted);
    cases.push({
      name: sc.name,
      expect: sc.expect,
      triad: plan.triad?.label || '',
      turnMode: plan.turnMode,
      pureT1Lead: plan.pureT1Leader?.zhName || null,
      trioTop:
        plan.turnMode === 'solo'
          ? plan.primary?.zhName || null
          : plan.turnMode === 'simultaneous_pair'
            ? (plan.simultaneousPair?.sides || []).map((s) => s.pick?.zhName).filter(Boolean).join(' + ')
            : '已全锁',
      originalTier:
        plan.turnMode === 'solo' ? plan.primary?.tierLabel || null : promo?.originalTierLabel || null,
      promoted: Boolean(promo?.promoted),
      draftGapElo: promo?.promoted ? promo.draftGapFromT1BestElo : null,
      reason: promo?.promoted
        ? promo.reason
        : firstAuditRejected
          ? `${firstAuditRejected.zhName}: ${firstAuditRejected.rejectedReason}`
          : '',
      oneLiner: plan.executionPlan?.oneLiner || '',
    });
  }

  return {
    config: { maxCrossTierGapElo: cfg.maxCrossTierGapElo, tierGapElo: cfg.tierGapElo },
    scenarioCount: cases.length,
    promotedCount,
    avgPromotedGapElo: promotedCount > 0 ? round2(gapSum / promotedCount) : 0,
    maxPromotedGapElo: round2(gapMax),
    violations: {
      t3Violations,
      lowSampleViolations,
      excessGapViolations,
      nicheProtectionViolations,
      tierMutationViolations,
      total:
        t3Violations +
        lowSampleViolations +
        excessGapViolations +
        nicheProtectionViolations +
        tierMutationViolations,
    },
    cases,
  };
}

export function sweepTrioCrossTierGap({
  dataset,
  cnStats = null,
  thresholds = [11, 12, 13, 14, 15, 16, 18],
} = {}) {
  return thresholds.map((maxCrossTierGapElo) => {
    const rep = runTrioReplayBenchmark({
      dataset,
      cnStats,
      config: { maxCrossTierGapElo },
    });
    return {
      maxCrossTierGapElo,
      promotedCount: rep.promotedCount,
      scenarioCount: rep.scenarioCount,
      avgPromotedGapElo: rep.avgPromotedGapElo,
      maxPromotedGapElo: rep.maxPromotedGapElo,
      violations: rep.violations.total,
    };
  });
}
