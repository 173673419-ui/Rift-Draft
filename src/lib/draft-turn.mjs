import {
  DEFAULT_TIER_CONFIG, PRIOR_GAMES_BY_RISK_LEVEL, ROLE_LABELS,
  computeDuoPair, computeTeamDamageDistribution, rankCandidatesWithTiers,
} from './draft-engine.mjs';

const validRole = r => Number.isInteger(r) && r >= 0 && r < 5;
const locked = p => p.locked && p.championId > 0;
const round = n => Math.round(n * 100) / 100 + 0; // Normalize -0 from tiny Elo differences.

// Preserve action group boundaries. Never infer a simultaneous pick from two empty slots.
export function resolveDraftTurn(session, request) {
  if (request.mode === 'sim') {
    const roles = [request.myRole, request.partnerRole];
    if (!roles.every(validRole) || roles[0] === roles[1]) return null;
    const team = (Array.isArray(request.myTeam) ? request.myTeam : []).filter(Boolean)
      .map(p => ({ ...p, isSelf: p.role === request.myRole }));
    const seats = roles.map(role => team.find(p => p.role === role));
    if (!seats.every(Boolean)) return null;
    return { team, seats: seats.filter(p => !locked(p)), phase: 'simulation' };
  }
  if (!session?.inChampSelect) return null;
  const team = session.myTeam || [];
  const self = team.find(p => p.isSelf);
  if (!self) return null;
  if (locked(self) && request.roleManuallyPicked && validRole(request.myRole)) {
    const target = team.find(p => p.role === request.myRole) || { role: request.myRole };
    return { seats: [target], phase: 'manual' };
  }
  const pending = team.filter(p => !locked(p));
  if (!pending.length) return { seats: [], phase: 'complete' };
  const groups = (session.actionGroups || []).map(group => {
    const picks = group.filter(a => a.type === 'pick' && !a.completed && a.actorCellId != null);
    const seats = pending.filter(p => picks.some(a => a.actorCellId === p.cellId));
    return { seats, active: picks.some(a => a.isInProgress), turnIdx: picks[0]?.turnIdx };
  });
  const party = p => p.isSelf || p.isPartyMember;
  const group = groups.find(g => g.active && g.seats.some(party))
    || (locked(self) ? groups.find(g => g.seats.some(party))
      : groups.find(g => g.seats.includes(self) && g.seats.some(p => !p.isSelf && p.isPartyMember && validRole(p.role))));
  if (!group && !locked(self)) return null;
  const fallback = groups.find(g => g.seats.length);
  const seats = group ? group.seats.filter(party) : (fallback?.seats || pending).slice(0, 1);
  seats.sort((a, b) => Number(!!b.isSelf) - Number(!!a.isSelf));
  const targets = seats.filter(p => p.isSelf || validRole(p.role));
  if (!targets.length) return locked(self) ? { seats: [], phase: 'unknown' } : null;
  const current = group || fallback;
  return {
    seats: targets.length === 2 ? targets : targets.slice(0, 1),
    phase: current?.active ? 'active' : 'preview',
    turnIdx: current?.turnIdx,
  };
}

export function displayMode(gain) {
  return gain > 8 ? 'joint' : gain >= 3 ? 'hint' : 'independent';
}

const brief = c => ({ championKey: c.championKey, zhName: c.zhName, tier: c.tier });

// Count a corrected imbalance once. A second physical carry does not undo a
// successful AP correction unless the final composition is still imbalanced.
function pairDamageBonus(dataset, a, b, left, right) {
  const l = left.rawDamageBalanceRating || 0;
  const r = right.rawDamageBalanceRating || 0;
  if (!l && !r) return 0;
  const team = new Map(a.allies);
  team.set(a.role, left.championKey);
  team.set(b.role, right.championKey);
  const after = computeTeamDamageDistribution(dataset, team);
  if (after.imbalance === 'balanced') return Math.max(0, l, r);
  return Math.min(0, l, r);
}

// Both solo lists use the same base board. The only missing draft term is the mutual pair.
export function evaluateTurnPairs(dataset, sides, riskLevel) {
  const [a, b] = sides;
  const prior = PRIOR_GAMES_BY_RISK_LEVEL[riskLevel] ?? PRIOR_GAMES_BY_RISK_LEVEL.medium;
  const pairs = [];
  let baseline;
  const collision = a.list[0]?.championKey === b.list[0]?.championKey;
  const qualifies = (c, synergy) => c.lanePickShare >= DEFAULT_TIER_CONFIG.lowPickShare ||
    c.matchupRating + c.duoRating + synergy >= DEFAULT_TIER_CONFIG.minInteractionElo;
  for (const left of a.list) {
    for (const right of b.list) {
      if (left.championKey === right.championKey) continue;
      const link = computeDuoPair(dataset, a.role, left.championKey, b.role, right.championKey, prior);
      const pair = {
        championKey: left.championKey + '/' + right.championKey,
        left, right, link,
        draftDeltaRating: left.draftDeltaRating + right.draftDeltaRating + link.rating,
        pairEligible: qualifies(left, link.rating) && qualifies(right, link.rating),
        rawPersonalRating: left.rawPersonalRating + right.rawPersonalRating,
        rawDamageBalanceRating: pairDamageBonus(dataset, a, b, left, right),
        rawPartyRating: left.rawPartyRating + right.rawPartyRating,
        rawBlindRiskRating: (left.rawBlindRiskRating || 0) + (right.rawBlindRiskRating || 0),
        rawFutureRating: (left.rawFutureRating || 0) + (right.rawFutureRating || 0),
      };
      // On a shared first pick compare both ways of giving it up, before synergy.
      const soloChoice = collision
        ? (left === a.list[0] && right === b.list[1]) || (left === a.list[1] && right === b.list[0])
        : left === a.list[0] && right === b.list[0];
      if (soloChoice && (!baseline || left.draftDeltaRating + right.draftDeltaRating >
          baseline.left.draftDeltaRating + baseline.right.draftDeltaRating)) baseline = pair;
      pairs.push(pair);
    }
  }
  if (!baseline) return { mode: 'unavailable', combinations: [], sides: [] };
  const ranked = rankCandidatesWithTiers(pairs, a.config);
  const best = ranked[0];
  // Link difference includes escaping negative synergy, but not solo winrate gaps.
  const draftGain = round(best.draftDeltaRating - baseline.draftDeltaRating);
  const synergyGain = round(best.link.rating - baseline.link.rating);
  const gain = Math.max(0, Math.min(draftGain, synergyGain));
  const mode = displayMode(gain);
  const selected = mode === 'joint' ? best : baseline;
  return {
    mode, gain, draftGain, synergyGain, count: pairs.length,
    sides: sides.map(({ role, list }, i) => {
      const pick = i ? selected.right : selected.left;
      return {
        role, label: ROLE_LABELS[role], pick: brief(pick),
        alternatives: list.filter(c => c.championKey !== selected.left.championKey && c.championKey !== selected.right.championKey)
          .slice(0, 2).map(brief),
      };
    }),
    combinations: ranked.slice(0, 3).map(p => ({
      tier: p.tier, left: brief(p.left), right: brief(p.right),
      synergy: round(p.link.rating), games: p.link.games, draftDelta: round(p.draftDeltaRating),
      damageBonus: p.rawDamageBalanceRating,
    })),
  };
}
