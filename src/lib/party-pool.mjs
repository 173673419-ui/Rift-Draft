/**
 * 开黑成员分路英雄池与后续搭配潜力（v0.12.0）
 * - 纯本地计算、零网络：合并「共同对局」（仅含短哈希）与「近 20 局」内存记录，同一局只计一次
 * - 所有结果只影响同阵容层内的排序，不改变分层与纯阵容胜率
 */

import { ROLE_LABELS, computeDuoPair, winrateToRating } from './draft-engine.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const POOL_HALF_LIFE_DAYS = 90;
/** 可信英雄池最多保留的英雄数 */
export const TRUSTED_POOL_LIMIT = 8;
/** 该分路至少这么多局，才能据此判断队友「没玩过」某英雄 */
export const RELIABLE_POOL_GAMES = 8;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100 + 0;
}

function getMajorPatch(version) {
  const major = String(version || '').trim().split('.')[0];
  return /^\d+$/.test(major) ? major : null;
}

const isRole = (r) => Number.isInteger(r) && r >= 0 && r <= 4;
const isUsable = (g) => isRole(g.role) && g.championId > 0;

/**
 * 同一局判重：优先比较有效 gameId；任一方缺少 gameId 时才退回开局时间。
 * 两局都有有效且不同的 gameId 时，即使开局时间相同也视为不同对局；
 * gameId 与开局时间都缺失的记录无法判断，按独立对局保留。
 */
function createGameDeduper() {
  const ids = new Set();
  const times = new Set();
  const timesWithoutId = new Set();
  return (game) => {
    const id = Number(game.gameId);
    const time = Number(game.gameCreation);
    const hasId = Number.isSafeInteger(id) && id > 0;
    const hasTime = Number.isFinite(time) && time > 0;
    let duplicate = false;
    if (hasId) {
      duplicate = ids.has(id);
      // 先前同一时间的记录缺少 gameId：视为同一局，并由它认领这个 gameId
      if (!duplicate && hasTime) duplicate = timesWithoutId.delete(time);
      ids.add(id);
    } else if (hasTime) {
      duplicate = times.has(time);
      if (!duplicate) timesWithoutId.add(time);
    }
    if (hasTime) times.add(time);
    return duplicate;
  };
}

/**
 * 统计一名成员在指定分路的英雄池。
 * memberHash 为空表示统计本人（直接使用本人英雄与分路）。
 */
export function buildRolePool({
  matches = [],
  memberHash = null,
  recentRecords = [],
  role,
  currentPatch = '',
  nowMs = Date.now(),
}) {
  const empty = { role, sampleGames: 0, sharedGames: 0, recentGames: 0, effGames: 0, champions: [] };
  if (!isRole(role)) return empty;

  const currentMajor = getMajorPatch(currentPatch);
  const byChamp = new Map();
  const isDuplicate = createGameDeduper();
  const pool = { ...empty };

  const add = ({ championId, game }) => {
    const createdMs = Number(game.gameCreation || 0);
    const ageDays = createdMs > 0 ? Math.max(0, (nowMs - createdMs) / DAY_MS) : POOL_HALF_LIFE_DAYS;
    const major = getMajorPatch(game.gameVersion);
    const season = currentMajor && major && currentMajor !== major ? 0.75 : 1;
    const weight = Math.pow(0.5, ageDays / POOL_HALF_LIFE_DAYS) * season;
    const c = byChamp.get(championId) || { championId, games: 0, wins: 0, effGames: 0 };
    c.games += 1;
    if (game.win) c.wins += 1;
    c.effGames += weight;
    byChamp.set(championId, c);
    pool.sampleGames += 1;
    pool.effGames += weight;
  };

  const shared = [];
  for (const m of Array.isArray(matches) ? matches : []) {
    if (!m || m.remake || (m.queueId !== 420 && m.queueId !== 440)) continue;
    const seat = memberHash
      ? (Array.isArray(m.allies) ? m.allies : []).find((a) => a?.h === memberHash)
      : { c: m.championId, r: m.role };
    if (!seat) continue;
    shared.push({ role: seat.r, championId: Number(seat.c), game: m });
  }
  const recent = (Array.isArray(recentRecords) ? recentRecords : [])
    .filter(Boolean)
    .map((r) => ({ role: r.role, championId: Number(r.championId), game: r }))
    .filter(isUsable);

  // 先判重再筛分路：两份记录分路不一致时，以先登记的为准（共同对局优先于近 20 局）。
  // 同一来源内，信息完整的记录优先于缺少分路或英雄的重复记录
  for (const g of [...shared.filter(isUsable), ...shared.filter((x) => !isUsable(x))]) {
    if (isDuplicate(g.game) || !isUsable(g) || g.role !== role) continue;
    add(g);
    pool.sharedGames += 1;
  }
  for (const g of recent) {
    if (isDuplicate(g.game) || g.role !== role) continue;
    add(g);
    pool.recentGames += 1;
  }

  pool.champions = [...byChamp.values()].sort(
    (a, b) => b.effGames - a.effGames || b.games - a.games || a.championId - b.championId,
  );
  return pool;
}

/** 可信英雄池：样本充足时排除只玩过一局的英雄，最多取前 8 位 */
export function getTrustedPool(pool) {
  const champions = Array.isArray(pool?.champions) ? pool.champions : [];
  const minGames = pool?.sampleGames >= 10 ? 2 : 1;
  return champions.filter((c) => c.games >= minGames).slice(0, TRUSTED_POOL_LIMIT);
}

/** 为队友推荐时，用其本人分路英雄池评价熟悉程度（原始分，最终仍受个人项限幅） */
export function scorePoolFamiliarity(pool, championId) {
  if (!pool?.sampleGames) return null;
  const entry = pool.champions.find((c) => c.championId === Number(championId));
  if (!entry) {
    const reliable = pool.sampleGames >= RELIABLE_POOL_GAMES;
    return {
      rating: reliable ? round2((-10 * pool.effGames) / (pool.effGames + 10)) : 0,
      games: 0,
      wins: 0,
      known: reliable,
      tag: reliable ? '队友近期未玩' : '熟练度未知',
    };
  }
  const experience = -3 + 11 * Math.min(1, entry.effGames / 8);
  const shrunkWr = (entry.wins + 10) / (entry.games + 20);
  const form = clamp(winrateToRating(shrunkWr) * 0.12, -3, 3);
  return {
    rating: round2(clamp(experience + form, -10, 10)),
    games: entry.games,
    wins: entry.wins,
    known: true,
    tag: entry.games >= 5 ? '队友常用' : '队友玩过',
  };
}

/**
 * 当前候选与「尚未选人的开黑成员」英雄池的搭配潜力。
 * 同时看最佳与次佳搭档：最佳被禁或被抢后仍有备选的候选更稳。
 */
export function scoreFuturePairing({
  dataset,
  role,
  candidateKey,
  partners = [],
  unavailable = new Set(),
  priorGames = 1000,
}) {
  let total = 0;
  const details = [];
  for (const partner of partners) {
    const trusted = getTrustedPool(partner?.pool);
    if (trusted.length === 0) continue;
    const topEff = trusted[0].effGames || 1;
    const options = [];
    for (const c of trusted) {
      const key = String(c.championId);
      if (key === String(candidateKey) || unavailable.has(key)) continue;
      if (!dataset?.champions?.[key]?.full?.[partner.role]) continue;
      const pair = computeDuoPair(dataset, role, String(candidateKey), partner.role, key, priorGames);
      // 越常用越可能真的选出来；负协同不因生疏而变轻
      const comfort = 0.5 + 0.5 * Math.min(1, c.effGames / topEff);
      options.push({ key, rating: pair.rating, value: pair.rating > 0 ? pair.rating * comfort : pair.rating });
    }
    if (options.length === 0) continue;
    options.sort((a, b) => b.value - a.value);
    const [best, second] = options;
    const raw = second ? best.value * 0.6 + second.value * 0.4 : Math.min(best.value, best.value * 0.6);
    const confidence = partner.pool.effGames / (partner.pool.effGames + 6);
    const rating = raw * confidence;
    total += rating;
    const brief = (o) =>
      o && { championKey: o.key, zhName: dataset.champions[o.key]?.zhName || o.key, rating: round2(o.rating) };
    details.push({
      role: partner.role,
      roleLabel: ROLE_LABELS[partner.role],
      isSelf: Boolean(partner.isSelf),
      sampleGames: partner.pool.sampleGames,
      rating: round2(rating),
      best: brief(best),
      second: brief(second) || null,
    });
  }
  details.sort((a, b) => Math.abs(b.rating) - Math.abs(a.rating));
  return { rating: total, partners: details };
}
