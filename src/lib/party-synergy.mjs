/**
 * 房间开黑队友协同与历史默契分析（支持 2 / 3 / 5 排，排除随机匹配路人）
 * - 纯本地计算，零网络请求，只使用 12 位不可逆短哈希匹配
 * - 按局去重统计多人同排权重，避免 3/5 排重复计数
 */

import { ROLE_LABELS, winrateToRating } from './draft-engine.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const HALF_LIFE_DAYS = 180;

function getMajorPatch(versionStr) {
  if (typeof versionStr !== 'string' || !versionStr) return null;
  const parts = versionStr.split('.');
  return parts.length >= 1 && /^\d+$/.test(parts[0]) ? parts[0] : null;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

/**
 * 构建当前房间开黑队友的历史同排统计上下文
 * partyMembers: Array<{ cellId?: number, role?: number|null, championKey?: string|null, hash: string }>
 */
export function buildPartyContext({
  matches = [],
  partyMembers = [],
  targetRole = 0,
  currentPatch = '',
  nowMs = Date.now(),
}) {
  const validMembers = (Array.isArray(partyMembers) ? partyMembers : []).filter((m) => m && m.hash);
  if (validMembers.length === 0) {
    return {
      hasParty: false,
      premadeCount: 0,
      memberStatsByHash: {},
      comboByChamp: {},
      styleByChamp: {},
      roomBaseWr: 0.5,
      roomTotalGames: 0,
      roomTotalWins: 0,
      roomWinrate: 0,
      roomTopPairings: [],
    };
  }

  const memberByHash = new Map();
  const memberStatsByHash = {};
  const memberPairings = {};
  for (const m of validMembers) {
    if (!memberByHash.has(m.hash)) {
      memberByHash.set(m.hash, m);
      memberStatsByHash[m.hash] = {
        games: 0,
        wins: 0,
        effGames: 0,
        effWins: 0,
        winrate: 0,
        baseWr: 0.5,
        topPairings: [],
      };
      memberPairings[m.hash] = new Map();
    }
  }

  const currentMajor = getMajorPatch(currentPatch);
  let roomTotalGames = 0;
  let roomTotalWins = 0;
  let roomEffGames = 0;
  let roomEffWins = 0;
  const styleByChamp = {};
  const comboByChamp = {};
  const roomPairings = new Map();

  for (const m of matches) {
    if (!m || m.remake) continue;
    if (m.queueId !== 420 && m.queueId !== 440) continue;
    if (!Array.isArray(m.allies) || m.allies.length === 0) continue;

    // 找出本局同时在场的当前房间开黑成员
    const present = [];
    for (const ally of m.allies) {
      if (!ally || !ally.h || !memberByHash.has(ally.h)) continue;
      present.push({ ally, member: memberByHash.get(ally.h) });
    }
    if (present.length === 0) continue;

    const ageDays = Math.max(0, (nowMs - (m.gameCreation || nowMs)) / DAY_MS);
    const timeWeight = Math.pow(0.5, ageDays / HALF_LIFE_DAYS);
    const queueWeight = m.queueId === 420 ? 1.0 : 0.85;
    const matchMajor = getMajorPatch(m.gameVersion);
    const seasonWeight = currentMajor && matchMajor && currentMajor !== matchMajor ? 0.75 : 1.0;
    const decayW = timeWeight * queueWeight * seasonWeight;

    // 1. 单独记录每位开黑队友的累计统计与 Top 组合（用于卡片展示与单组合收缩基线）
    for (const { ally } of present) {
      const ms = memberStatsByHash[ally.h];
      ms.games += 1;
      ms.effGames += decayW;
      if (m.win) {
        ms.wins += 1;
        ms.effWins += decayW;
      }
      if (m.championId > 0 && ally.c > 0) {
        const pKey = `${m.championId}-${ally.c}`;
        const pm = memberPairings[ally.h];
        if (!pm.has(pKey)) {
          pm.set(pKey, { selfChampId: m.championId, allyChampId: ally.c, games: 0, wins: 0 });
        }
        const entry = pm.get(pKey);
        entry.games += 1;
        if (m.win) entry.wins += 1;

        if (!roomPairings.has(pKey)) {
          roomPairings.set(pKey, { selfChampId: m.championId, allyChampId: ally.c, games: 0, wins: 0 });
        }
        const roomEntry = roomPairings.get(pKey);
        roomEntry.games += 1;
        if (m.win) roomEntry.wins += 1;
      }
    }

    // 2. 按局去重的多人开黑权重（避免 3/5 排重复计数同一局）
    const k = present.length;
    const stackMult = k === 1 ? 1.0 : k === 2 ? 1.35 : 1.6;
    const mw = decayW * stackMult;
    roomTotalGames += 1;
    if (m.win) roomTotalWins += 1;
    roomEffGames += mw;
    if (m.win) roomEffWins += mw;

    if (m.role !== targetRole || !m.championId) continue;

    if (!styleByChamp[m.championId]) {
      styleByChamp[m.championId] = {
        rawGames: 0,
        wins: 0,
        effGames: 0,
        effWins: 0,
        multiMemberGames: 0,
      };
    }
    const sc = styleByChamp[m.championId];
    sc.rawGames += 1;
    sc.effGames += mw;
    if (m.win) {
      sc.wins += 1;
      sc.effWins += mw;
    }
    if (k >= 2) sc.multiMemberGames += 1;

    // 3. 精准组合（你选 A + 当前房间开黑队友选了 B）
    for (const { ally, member } of present) {
      const targetAllyCid = Number(member.championKey || 0);
      if (!targetAllyCid || ally.c !== targetAllyCid) continue;
      if (!comboByChamp[m.championId]) comboByChamp[m.championId] = {};
      if (!comboByChamp[m.championId][ally.h]) {
        comboByChamp[m.championId][ally.h] = {
          rawGames: 0,
          wins: 0,
          effGames: 0,
          effWins: 0,
          allyChampId: targetAllyCid,
          allyRole: typeof member.role === 'number' ? member.role : ally.r,
        };
      }
      const cc = comboByChamp[m.championId][ally.h];
      cc.rawGames += 1;
      cc.effGames += decayW;
      if (m.win) {
        cc.wins += 1;
        cc.effWins += decayW;
      }
    }
  }

  for (const h of Object.keys(memberStatsByHash)) {
    const ms = memberStatsByHash[h];
    ms.winrate = ms.games > 0 ? round2((ms.wins / ms.games) * 100) : 0;
    ms.baseWr = (ms.effWins + 5 * 0.5) / (ms.effGames + 5);
    ms.topPairings = Array.from(memberPairings[h].values())
      .sort((a, b) => b.games - a.games || b.wins / b.games - a.wins / a.games)
      .slice(0, 3)
      .map((p) => ({
        ...p,
        winrate: round2((p.wins / p.games) * 100),
      }));
  }

  const roomBaseWr = (roomEffWins + 6 * 0.5) / (roomEffGames + 6);
  const roomWinrate = roomTotalGames > 0 ? round2((roomTotalWins / roomTotalGames) * 100) : 0;
  const roomTopPairings = Array.from(roomPairings.values())
    .sort((a, b) => b.games - a.games || b.wins / b.games - a.wins / a.games)
    .slice(0, 3)
    .map((p) => ({
      ...p,
      winrate: round2((p.wins / p.games) * 100),
    }));

  return {
    hasParty: true,
    premadeCount: memberByHash.size,
    memberStatsByHash,
    comboByChamp,
    styleByChamp,
    roomBaseWr,
    roomTotalGames,
    roomTotalWins,
    roomWinrate,
    roomTopPairings,
  };
}

/**
 * 计算单个候选英雄的开黑加分（语音协同加成 + 历史开黑默契）
 */
export function scoreCandidatePartySynergy(
  partyContext,
  { candidateChampionId, partyVoiceSynergyRating = 0, dataset = null, personalRawGames = 0 },
) {
  if (!partyContext?.hasParty) {
    return { partyRating: 0, voiceRating: 0, historyRating: 0, partyReasons: [] };
  }

  const cid = Number(candidateChampionId);
  const voiceRating = clamp(Number(partyVoiceSynergyRating || 0), 0, 6);
  let comboDelta = 0;
  let styleDelta = 0;
  let maxComboGames = 0;
  const comboItems = [];
  const reasonCandidates = [];

  // 1. 精准组合默契（强先验 + 置信阻尼，单组合封顶 ±4.5 Elo）
  const combos = partyContext.comboByChamp?.[cid];
  if (combos) {
    for (const [hash, cc] of Object.entries(combos)) {
      if (cc.rawGames < 3) continue;
      const baseWr = partyContext.memberStatsByHash?.[hash]?.baseWr ?? 0.5;
      const shrunkWr = (cc.effWins + 20 * baseWr) / (cc.effGames + 20);
      const comboConf = cc.effGames / (cc.effGames + 8);
      const pairDelta = clamp(
        (winrateToRating(shrunkWr) - winrateToRating(baseWr)) * 0.32 * comboConf,
        -4.5,
        4.5,
      );

      const allyName = dataset?.champions?.[String(cc.allyChampId)]?.zhName || String(cc.allyChampId);
      const roleLbl = typeof cc.allyRole === 'number' && cc.allyRole >= 0 && cc.allyRole <= 4 ? ROLE_LABELS[cc.allyRole] : '';
      const reason = `配${roleLbl}${allyName} ${cc.rawGames}局${cc.wins}胜`;
      comboItems.push({ delta: pairDelta, rawGames: cc.rawGames, reason });
      if (cc.rawGames > maxComboGames) maxComboGames = cc.rawGames;
    }
  }

  // 多组组合命中时按分值绝对值稳定降序排序，使用递减权重聚合避免 3/5 排重复计数
  comboItems.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  const comboDecayWeights = [1.0, 0.5, 0.3, 0.2];
  let weightedComboSum = 0;
  comboItems.forEach((item, idx) => {
    const w = comboDecayWeights[Math.min(idx, comboDecayWeights.length - 1)];
    const contrib = item.delta * w;
    weightedComboSum += contrib;
    reasonCandidates.push({ absScore: Math.abs(item.delta), text: item.reason });
  });
  comboDelta = clamp(weightedComboSum, -5.5, 5.5);

  // 2. 房间开黑风格适配（按局去重，叠加与精准组合及个人总排位局数的双重重叠折扣）
  const sc = partyContext.styleByChamp?.[cid];
  if (sc && sc.rawGames >= 5) {
    const baseWr = partyContext.roomBaseWr ?? 0.5;
    const shrunkWr = (sc.effWins + 25 * baseWr) / (sc.effGames + 25);
    const styleConf = sc.effGames / (sc.effGames + 12);
    const rawStyleDelta = clamp(
      (winrateToRating(shrunkWr) - winrateToRating(baseWr)) * 0.28 * styleConf,
      -3.0,
      3.0,
    );
    const comboOverlapDiscount =
      maxComboGames > 0 ? clamp(1 - (maxComboGames / sc.rawGames) * 0.65, 0.35, 1) : 1;
    const personalOverlapDiscount =
      personalRawGames > 0 ? clamp(1 - (sc.rawGames / personalRawGames) * 0.75, 0.25, 1) : 1;
    styleDelta = rawStyleDelta * Math.min(comboOverlapDiscount, personalOverlapDiscount);

    const wrPct = Math.round((sc.wins / sc.rawGames) * 100);
    const prefix = sc.multiMemberGames >= 3 ? '多人开黑' : '开黑同排';
    reasonCandidates.push({
      absScore: Math.abs(styleDelta),
      text: `${prefix} ${sc.rawGames}局${sc.wins}胜 (${wrPct}%)`,
    });
  }

  // 历史开黑总上限 ±6 Elo；开黑总分钳制在 -6 ~ +10 Elo
  const historyRating = clamp(comboDelta + styleDelta, -6, 6);
  const partyRating = round2(clamp(voiceRating + historyRating, -6, 10));
  reasonCandidates.sort((a, b) => b.absScore - a.absScore);

  return {
    partyRating,
    voiceRating: round2(voiceRating),
    historyRating: round2(historyRating),
    partyReasons: reasonCandidates.slice(0, 2).map((r) => r.text),
  };
}
