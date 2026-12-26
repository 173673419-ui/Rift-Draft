import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ROLE_PROFILE_SCHEMA_VERSION,
  applyRolePreferenceAction,
  buildPersonalRoleProfile,
  buildShareableProfileSummary,
  createDefaultRolePreferences,
  loadRolePreferences,
  saveRolePreferences,
} from '../src/lib/role-profile.mjs';
import { createServer } from '../src/server.mjs';

const DAY_MS = 86400 * 1000;
const NOW_MS = Date.parse('2026-12-26T12:00:00Z');

function makeMatch(id, { role, championId, daysAgo, win, queueId = 420, goldDiff = 20, csDiff = 0.2, dpmDiff = 30, deathsPerMin = 0.14, kp = 0.58, visionAdv = 0.1 } = {}) {
  return {
    gameId: id,
    queueId,
    gameCreation: NOW_MS - daysAgo * DAY_MS,
    gameDuration: 1800,
    gameVersion: '16.24.1',
    remake: false,
    win: Boolean(win),
    role,
    championId,
    kills: win ? 6 : 2,
    deaths: win ? 3 : 6,
    assists: win ? 8 : 4,
    deathsPerMin,
    goldDiffPerMin: goldDiff,
    xpDiffPerMin: goldDiff * 0.8,
    csDiffPerMin: csDiff,
    dpmDiff,
    killParticipation: kp,
    visionAdv,
  };
}

function makeMockDataset() {
  const mk = (key, zhName, fullRoles) => ({
    key: String(key),
    id: zhName,
    name: zhName,
    zhName,
    full: fullRoles,
  });
  return {
    patchVersion: '16.24.1',
    champions: {
      54: mk(54, '墨菲特', { 0: [500, 1000], 4: [100, 200] }),
      64: mk(64, '李青', { 1: [900, 1800] }),
      103: mk(103, '阿狸', { 2: [800, 1600] }),
      122: mk(122, '德莱厄斯', { 0: [900, 1800] }),
      222: mk(222, '金克丝', { 3: [950, 1900] }),
      117: mk(117, '璐璐', { 4: [950, 1900] }),
      238: mk(238, '劫', { 2: [700, 1400], 1: [100, 200] }),
    },
  };
}

test('v0.14.0 veteran jungler switching to mid is detected as role_shift with clear reasons', () => {
  const matches = [
    // 长期 45 局打野（35~150 天前）
    ...Array.from({ length: 45 }, (_, i) =>
      makeMatch(100 + i, { role: 1, championId: 64, daysAgo: 35 + i * 2, win: i % 2 === 0 || i % 5 === 0 }),
    ),
    // 近 30 天 12 局中单（10/12 占比）+ 2 局打野
    ...Array.from({ length: 12 }, (_, i) =>
      makeMatch(200 + i, { role: 2, championId: 103, daysAgo: 1 + i * 2, win: i < 8, goldDiff: 60 }),
    ),
    ...Array.from({ length: 2 }, (_, i) =>
      makeMatch(250 + i, { role: 1, championId: 64, daysAgo: 10 + i * 5, win: i === 0 }),
    ),
  ];

  const profile = buildPersonalRoleProfile({
    matches,
    dataset: makeMockDataset(),
    currentPatch: '16.24.1',
    nowMs: NOW_MS,
  });

  assert.equal(profile.inferred.pattern, 'role_shift');
  assert.equal(profile.inferred.primaryRole, 2);
  assert.equal(profile.inferred.secondaryRole, 1);
  assert.equal(profile.effective.primaryRole, 2);
  assert.equal(profile.recentWindowLabel, '近30天');
  assert.ok(profile.inferred.reasons.some((r) => r.includes('打野') && r.includes('中单')));

  const jg = profile.roles[1];
  const mid = profile.roles[2];
  assert.equal(jg.longTerm.games, 47);
  assert.equal(jg.recent.games, 2);
  assert.equal(mid.longTerm.games, 12);
  assert.equal(mid.recent.games, 12);
  assert.ok(jg.confidence.score > mid.confidence.score);
  assert.equal(mid.topChampions[0].zhName, '阿狸');
});

test('v0.14.0 frequent autofill player is flagged flex_fill with low inference confidence', () => {
  const matches = [];
  const champs = [122, 64, 103, 222, 117];
  let id = 1;
  for (let round = 0; round < 6; round++) {
    for (let r = 0; r < 5; r++) {
      matches.push(
        makeMatch(id++, {
          role: r,
          championId: champs[r],
          daysAgo: 2 + round * 12 + r * 2,
          win: (id + round) % 2 === 0,
        }),
      );
    }
  }

  const profile = buildPersonalRoleProfile({
    matches,
    dataset: makeMockDataset(),
    currentPatch: '16.24.1',
    nowMs: NOW_MS,
  });

  assert.equal(profile.totalRankedGames, 30);
  assert.equal(profile.inferred.pattern, 'flex_fill');
  assert.equal(profile.inferred.confidence, 'low');
  assert.ok(profile.inferred.reasons.some((r) => r.includes('分散') || r.includes('补位')));
});

test('v0.14.0 new accounts and missing history never report low strength', () => {
  const dataset = makeMockDataset();

  // 1. 完全无战绩、无熟练度
  const blank = buildPersonalRoleProfile({ matches: [], masteryMap: new Map(), dataset, nowMs: NOW_MS });
  assert.equal(blank.inferred.pattern, 'new_account');
  assert.equal(blank.inferred.primaryRole, null);
  assert.equal(blank.inferred.confidence, 'low');
  for (const r of blank.roles) {
    assert.equal(r.strength.score, null);
    assert.equal(r.strength.tier, 'unknown');
    assert.equal(r.strength.label, '暂无评估');
    assert.equal(r.confidence.score, 0);
    assert.equal(r.confidence.level, 'none');
  }

  // 2. 无排位战绩，但有英雄熟练度参考
  const masteryMap = new Map([[222, { championPoints: 85000, championLevel: 10 }]]);
  const masteryOnly = buildPersonalRoleProfile({ matches: [], masteryMap, dataset, nowMs: NOW_MS });
  assert.equal(masteryOnly.inferred.pattern, 'new_account');
  assert.equal(masteryOnly.inferred.primaryRole, 3);
  assert.equal(masteryOnly.inferred.confidence, 'low');
  assert.equal(masteryOnly.roles[3].strength.score, null);
  assert.equal(masteryOnly.roles[3].strength.tier, 'unknown');
  assert.equal(masteryOnly.roles[3].masteryReserves[0].zhName, '金克丝');
  assert.ok(masteryOnly.roles[3].confidence.score > 0 && masteryOnly.roles[3].confidence.level === 'low');

  // 3. 仅有 2 局全败的新账号：样本不足，绝不能评为偏弱
  const twoLoss = buildPersonalRoleProfile({
    matches: [
      makeMatch(1, { role: 0, championId: 54, daysAgo: 2, win: false, goldDiff: -90, deathsPerMin: 0.3 }),
      makeMatch(2, { role: 0, championId: 54, daysAgo: 1, win: false, goldDiff: -110, deathsPerMin: 0.32 }),
    ],
    dataset,
    nowMs: NOW_MS,
  });
  assert.equal(twoLoss.inferred.pattern, 'low_sample');
  assert.equal(twoLoss.roles[0].strength.score, null);
  assert.equal(twoLoss.roles[0].strength.tier, 'insufficient');
  assert.equal(twoLoss.roles[0].confidence.level, 'low');
});

test('v0.14.0 separates strength from confidence cleanly', () => {
  // 高样本但长期偏弱的中单（40 局 30% 胜率，对位劣势）
  const matches = Array.from({ length: 40 }, (_, i) =>
    makeMatch(500 + i, {
      role: 2,
      championId: 238,
      daysAgo: 1 + i,
      win: i < 12,
      goldDiff: -65,
      csDiff: -0.9,
      dpmDiff: -120,
      deathsPerMin: 0.25,
      kp: 0.38,
    }),
  );

  const profile = buildPersonalRoleProfile({ matches, dataset: makeMockDataset(), nowMs: NOW_MS });
  const mid = profile.roles[2];
  assert.equal(mid.strength.tier, 'weak');
  assert.ok(mid.strength.score < 46);
  assert.equal(mid.confidence.level, 'high');
  assert.ok(mid.confidence.score >= 70);

  // 未打过的上单：无数据 ≠ 偏弱
  const top = profile.roles[0];
  assert.equal(top.strength.score, null);
  assert.equal(top.strength.tier, 'unknown');
  assert.equal(top.confidence.score, 0);
  assert.equal(top.confidence.level, 'none');
});

test('v0.14.0 preference actions maintain mutual exclusivity and shareable summary omits PII', () => {
  let prefs = createDefaultRolePreferences();
  prefs = applyRolePreferenceAction(prefs, { action: 'setPrimary', role: 2 }).preferences;
  assert.equal(prefs.primaryRole, 2);

  // 将已设主位的 2 改为副位，主位自动清空
  prefs = applyRolePreferenceAction(prefs, { action: 'setSecondary', role: 2 }).preferences;
  assert.equal(prefs.primaryRole, null);
  assert.equal(prefs.secondaryRole, 2);

  // 锁定后排除，锁定自动解除且副位清空
  prefs = applyRolePreferenceAction(prefs, { action: 'toggleLock', role: 2 }).preferences;
  assert.deepEqual(prefs.lockedRoles, [2]);
  prefs = applyRolePreferenceAction(prefs, { action: 'toggleExclude', role: 2 }).preferences;
  assert.deepEqual(prefs.lockedRoles, []);
  assert.deepEqual(prefs.excludedRoles, [2]);
  assert.equal(prefs.secondaryRole, null);

  // 非法分路直接返回失败
  assert.equal(applyRolePreferenceAction(prefs, { action: 'setPrimary', role: 9 }).ok, false);
  assert.equal(applyRolePreferenceAction(prefs, { action: 'unknown', role: 0 }).ok, false);

  // 恢复自动判断
  const reset = applyRolePreferenceAction(prefs, { action: 'reset' }).preferences;
  assert.equal(reset.primaryRole, null);
  assert.equal(reset.secondaryRole, null);
  assert.deepEqual(reset.lockedRoles, []);
  assert.deepEqual(reset.excludedRoles, []);

  // 持久化读写
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-rp-persist-'));
  try {
    saveRolePreferences(tmpDir, 'TENCENT_NJ100:abc123def456', prefs);
    const loaded = loadRolePreferences(tmpDir, 'TENCENT_NJ100:abc123def456');
    assert.deepEqual(loaded.excludedRoles, [2]);
    // 不同账号互不串用
    assert.deepEqual(loadRolePreferences(tmpDir, 'TENCENT_NJ100:other999999').excludedRoles, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 可共享摘要不包含原始对局、puuid 或敏感字段
  const profile = buildPersonalRoleProfile({
    matches: [makeMatch(999, { role: 0, championId: 54, daysAgo: 1, win: true })],
    preferences: prefs,
    dataset: makeMockDataset(),
    nowMs: NOW_MS,
  });
  const summary = buildShareableProfileSummary(profile);
  assert.equal(summary.schemaVersion, ROLE_PROFILE_SCHEMA_VERSION);
  assert.equal('matches' in summary, false);
  assert.equal('puuid' in summary, false);
  assert.equal('gameId' in summary, false);
  assert.equal(summary.roles.length, 5);
  assert.equal(summary.effective.excludedRoles[0], 2);
  const topChamp = summary.roles[0].topChampions[0];
  assert.ok(topChamp);
  assert.ok('effGames' in topChamp && 'wins' in topChamp && 'recentGames' in topChamp);
  assert.ok('daysSinceLastPlay' in topChamp && 'personalRating' in topChamp);
});

test('v0.14.0 server persists role preferences across restart and isolates multi-account profiles', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-v0140-acct-'));
  let activeAccount = 'A';
  const matchA = Array.from({ length: 10 }, (_, i) =>
    makeMatch(1000 + i, { role: 1, championId: 64, daysAgo: 2 + i, win: true }),
  );
  const matchB = Array.from({ length: 10 }, (_, i) =>
    makeMatch(2000 + i, { role: 3, championId: 222, daysAgo: 2 + i, win: i < 5 }),
  );

  const mkServer = () =>
    createServer({
      port: 0,
      cacheDir: tmpDir,
      seedDir: tmpDir,
      autoConnect: false,
      lcuHooks: {
        discoverClient: async () => ({ found: true, method: 'mock', port: 12345, token: 'tok' }),
        getCurrentSummoner: async () => ({
          ok: true,
          puuid: activeAccount === 'A' ? 'puuid-rp-account-a' : 'puuid-rp-account-b',
          summonerLevel: 150,
        }),
        getEntitlementsToken: async () => ({
          ok: true,
          accessToken: 'mock-jwt',
          expMs: Date.now() + 3600_000,
          jwtMeta: {},
        }),
        resolveRegionAndPlatform: async () => ({
          region: 'TENCENT',
          rsoPlatformId: 'NJ100',
          sgpServerId: 'TENCENT_NJ100',
        }),
        getChampionMastery: async () => ({ ok: true, masteryMap: new Map() }),
        getChampSelectSession: async () => ({
          ok: true,
          status: 200,
          session: { inChampSelect: false, myTeam: [], theirTeam: [], bans: [] },
        }),
        getLobbyMembers: async () => ({ ok: true, inLobby: false, memberPuuids: [] }),
        getGameflowPhase: async () => ({ ok: true, phase: 'Lobby' }),
        getSgpBaseUrl: () => 'https://mock-sgp.local',
        syncSgpMatches: async ({ puuid }) => ({
          matches: puuid === 'puuid-rp-account-a' ? matchA : matchB,
          totalCount: 10,
          syncedAt: new Date().toISOString(),
        }),
        getLcuRecentMatches: async () => ({ ok: true, matches: [] }),
      },
    });

  const app1 = mkServer();
  try {
    const { url } = await app1.start();
    await app1.tickOnce();
    await new Promise((r) => setTimeout(r, 30));

    // 账号 A 手动设中单为主位、排除辅助
    const r1 = await fetch(`${url}/api/role-profile/preferences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'setPrimary', role: 2 }),
    });
    assert.equal(r1.status, 200);
    await fetch(`${url}/api/role-profile/preferences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'toggleExclude', role: 4 }),
    });

    const getA = await (await fetch(`${url}/api/role-profile`)).json();
    assert.equal(getA.profile.effective.primaryRole, 2);
    assert.equal(getA.profile.effective.primarySource, 'manual');
    assert.deepEqual(getA.profile.effective.excludedRoles, [4]);

    // /api/state 同步携带 roleProfile
    const stA = await (await fetch(`${url}/api/state`)).json();
    assert.equal(stA.roleProfile.effective.primaryRole, 2);
  } finally {
    await app1.stop();
  }

  // 重启服务并连接账号 B：验证不串号
  activeAccount = 'B';
  const app2 = mkServer();
  try {
    const { url } = await app2.start();
    await app2.tickOnce();
    await new Promise((r) => setTimeout(r, 30));

    const getB = await (await fetch(`${url}/api/role-profile`)).json();
    assert.equal(getB.profile.effective.hasManualOverrides, false);
    assert.equal(getB.profile.effective.primaryRole, 3);
    assert.deepEqual(getB.profile.effective.excludedRoles, []);
  } finally {
    await app2.stop();
  }

  // 再次重启并连回账号 A：验证偏好持久化保留
  activeAccount = 'A';
  const app3 = mkServer();
  try {
    const { url } = await app3.start();
    await app3.tickOnce();
    await new Promise((r) => setTimeout(r, 30));

    const getA2 = await (await fetch(`${url}/api/role-profile`)).json();
    assert.equal(getA2.profile.effective.primaryRole, 2);
    assert.equal(getA2.profile.effective.primarySource, 'manual');
    assert.deepEqual(getA2.profile.effective.excludedRoles, [4]);
  } finally {
    await app3.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
