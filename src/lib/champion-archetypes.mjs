/**
 * 英雄分路职责标签与个人表现指标权重表（纯本地静态配置）
 * - 同一分路内按职责（前排坦克/战士/刺客/法师/射手/软辅）差异化评价个人表现
 * - 未知英雄或未来新英雄自动回退至该分路基准权重
 */

export const ARCHETYPE_LABELS = Object.freeze({
  tank: '前排坦克',
  fighter: '战士',
  assassin: '刺客',
  mage: '法师',
  marksman: '射手',
  enchanter: '软辅',
});

export const ALL_PERF_METRIC_KEYS = Object.freeze([
  'goldDiffPerMin',
  'xpDiffPerMin',
  'csDiffPerMin',
  'dpmDiff',
  'visionAdv',
  'teamDamagePct',
  'killParticipation',
  'negDeathsPerMin',
  'laningAdvFlag',
  'damageTakenPerMin',
  'damageMitigatedPerMin',
  'damageTakenPct',
  'ccTimePerMin',
  'allyHealShieldPerMin',
  'turretDamagePerMin',
  'objectiveDamagePerMin',
]);

export const METRIC_STD_FLOOR = Object.freeze({
  goldDiffPerMin: 35,
  xpDiffPerMin: 35,
  csDiffPerMin: 0.8,
  dpmDiff: 120,
  visionAdv: 0.25,
  teamDamagePct: 0.05,
  killParticipation: 0.12,
  negDeathsPerMin: 0.08,
  laningAdvFlag: 0.35,
  damageTakenPerMin: 180,
  damageMitigatedPerMin: 220,
  damageTakenPct: 0.04,
  ccTimePerMin: 0.6,
  allyHealShieldPerMin: 60,
  turretDamagePerMin: 80,
  objectiveDamagePerMin: 140,
});

export const ARCHETYPE_SCOPED_METRICS = new Set([
  'dpmDiff',
  'teamDamagePct',
  'damageTakenPerMin',
  'damageMitigatedPerMin',
  'damageTakenPct',
  'ccTimePerMin',
  'allyHealShieldPerMin',
  'turretDamagePerMin',
  'objectiveDamagePerMin',
]);

// 覆盖 DraftGap 16.24.1 全部 173 名英雄的主职责
const PRIMARY_ARCHETYPES = {
  tank: [
    3, 12, 14, 20, 27, 31, 32, 33, 36, 44, 53, 54, 57, 72, 78, 89, 98, 111, 113,
    154, 201, 223, 412, 497, 516, 526, 897,
  ],
  fighter: [
    2, 5, 6, 19, 23, 24, 39, 41, 48, 58, 59, 62, 64, 75, 77, 80, 82, 83, 86, 92,
    102, 106, 114, 120, 122, 126, 150, 157, 164, 200, 233, 234, 240, 254, 266, 420,
    421, 777, 799, 875, 887, 904,
  ],
  assassin: [
    7, 11, 28, 35, 38, 55, 56, 60, 76, 84, 91, 105, 107, 121, 131, 141, 238, 245,
    246, 517, 555, 950,
  ],
  mage: [
    1, 4, 8, 9, 13, 17, 25, 26, 30, 34, 43, 45, 50, 61, 63, 68, 69, 74, 79,
    85, 90, 99, 101, 103, 112, 115, 127, 134, 136, 142, 143, 147, 161, 163, 268,
    432, 518, 711, 800, 805, 876, 893, 910,
  ],
  marksman: [
    10, 15, 18, 21, 22, 29, 42, 51, 67, 81, 96, 104, 110, 119, 133, 145, 166,
    202, 203, 221, 222, 235, 236, 360, 429, 498, 523, 804, 895, 901,
  ],
  enchanter: [16, 37, 40, 117, 267, 350, 427, 888, 902],
};

const CHAMPION_PRIMARY_ARCHETYPE = new Map();
for (const [archetype, ids] of Object.entries(PRIMARY_ARCHETYPES)) {
  for (const id of ids) {
    CHAMPION_PRIMARY_ARCHETYPE.set(id, archetype);
  }
}

// 特定（英雄, 分路）职责覆盖（例如摇摆位到辅助/打野/上单时）
const ROLE_ARCHETYPE_OVERRIDES = new Map([
  ['43:4', 'enchanter'], // 卡尔玛 辅助
  ['147:4', 'enchanter'], // 萨勒芬妮 辅助
  ['26:4', 'enchanter'], // 基兰 辅助
  ['25:4', 'enchanter'], // 莫甘娜 辅助
  ['432:4', 'enchanter'], // 巴德 辅助
  ['78:4', 'tank'], // 波比 辅助
  ['80:4', 'fighter'], // 潘森 辅助
  ['22:4', 'marksman'], // 艾希 辅助
  ['79:0', 'tank'], // 古拉加斯 上单
  ['79:1', 'tank'], // 古拉加斯 打野
  ['57:0', 'tank'], // 茂凯 上单
  ['57:1', 'tank'], // 茂凯 打野
  ['57:4', 'tank'], // 茂凯 辅助
  ['50:4', 'mage'], // 斯维因 辅助
  ['164:4', 'fighter'], // 卡蜜尔 辅助
  ['126:0', 'fighter'], // 杰斯 上单
  ['10:0', 'marksman'], // 凯尔 上单
  ['131:1', 'assassin'], // 黛安娜 打野
  ['245:1', 'assassin'], // 艾克 打野
]);

// 分路基准权重（未知职责或未识别英雄回退使用，全部权重之和为 1.0）
export const STANDARD_PERF_WEIGHTS = Object.freeze({
  goldDiffPerMin: 0.24,
  xpDiffPerMin: 0.14,
  csDiffPerMin: 0.14,
  dpmDiff: 0.14,
  teamDamagePct: 0.10,
  killParticipation: 0.10,
  negDeathsPerMin: 0.10,
  laningAdvFlag: 0.04,
});

export const JUNGLE_PERF_WEIGHTS = Object.freeze({
  goldDiffPerMin: 0.18,
  xpDiffPerMin: 0.14,
  csDiffPerMin: 0.08,
  dpmDiff: 0.10,
  teamDamagePct: 0.08,
  killParticipation: 0.14,
  negDeathsPerMin: 0.10,
  visionAdv: 0.06,
  objectiveDamagePerMin: 0.12,
});

export const SUPPORT_PERF_WEIGHTS = Object.freeze({
  visionAdv: 0.24,
  killParticipation: 0.22,
  negDeathsPerMin: 0.18,
  goldDiffPerMin: 0.14,
  xpDiffPerMin: 0.10,
  dpmDiff: 0.08,
  laningAdvFlag: 0.04,
});

const LANE_ARCHETYPE_WEIGHTS = Object.freeze({
  tank: Object.freeze({
    damageTakenPerMin: 0.08,
    damageTakenPct: 0.06,
    damageMitigatedPerMin: 0.14,
    ccTimePerMin: 0.12,
    killParticipation: 0.14,
    negDeathsPerMin: 0.14,
    goldDiffPerMin: 0.10,
    xpDiffPerMin: 0.09,
    csDiffPerMin: 0.09,
    laningAdvFlag: 0.04,
  }),
  fighter: Object.freeze({
    goldDiffPerMin: 0.18,
    xpDiffPerMin: 0.12,
    csDiffPerMin: 0.10,
    dpmDiff: 0.12,
    damageTakenPerMin: 0.08,
    damageMitigatedPerMin: 0.08,
    turretDamagePerMin: 0.08,
    killParticipation: 0.10,
    negDeathsPerMin: 0.10,
    laningAdvFlag: 0.04,
  }),
  assassin: Object.freeze({
    goldDiffPerMin: 0.20,
    dpmDiff: 0.18,
    teamDamagePct: 0.12,
    killParticipation: 0.16,
    negDeathsPerMin: 0.14,
    xpDiffPerMin: 0.10,
    csDiffPerMin: 0.06,
    laningAdvFlag: 0.04,
  }),
  mage: Object.freeze({
    dpmDiff: 0.18,
    teamDamagePct: 0.14,
    goldDiffPerMin: 0.16,
    csDiffPerMin: 0.12,
    xpDiffPerMin: 0.10,
    killParticipation: 0.12,
    ccTimePerMin: 0.06,
    negDeathsPerMin: 0.08,
    laningAdvFlag: 0.04,
  }),
  marksman: Object.freeze({
    goldDiffPerMin: 0.20,
    csDiffPerMin: 0.16,
    dpmDiff: 0.16,
    teamDamagePct: 0.14,
    turretDamagePerMin: 0.08,
    negDeathsPerMin: 0.10,
    xpDiffPerMin: 0.06,
    killParticipation: 0.06,
    laningAdvFlag: 0.04,
  }),
  enchanter: Object.freeze({
    allyHealShieldPerMin: 0.20,
    killParticipation: 0.18,
    negDeathsPerMin: 0.16,
    ccTimePerMin: 0.08,
    goldDiffPerMin: 0.12,
    xpDiffPerMin: 0.10,
    csDiffPerMin: 0.08,
    dpmDiff: 0.04,
    laningAdvFlag: 0.04,
  }),
});

const JUNGLE_ARCHETYPE_WEIGHTS = Object.freeze({
  tank: Object.freeze({
    objectiveDamagePerMin: 0.14,
    killParticipation: 0.18,
    damageTakenPerMin: 0.08,
    damageTakenPct: 0.06,
    damageMitigatedPerMin: 0.14,
    ccTimePerMin: 0.12,
    negDeathsPerMin: 0.12,
    goldDiffPerMin: 0.06,
    xpDiffPerMin: 0.05,
    visionAdv: 0.05,
  }),
  enchanter: Object.freeze({
    allyHealShieldPerMin: 0.20,
    objectiveDamagePerMin: 0.12,
    killParticipation: 0.20,
    negDeathsPerMin: 0.16,
    ccTimePerMin: 0.08,
    visionAdv: 0.10,
    goldDiffPerMin: 0.08,
    xpDiffPerMin: 0.06,
  }),
  carry: JUNGLE_PERF_WEIGHTS,
});

const SUPPORT_ARCHETYPE_WEIGHTS = Object.freeze({
  enchanter: Object.freeze({
    allyHealShieldPerMin: 0.24,
    visionAdv: 0.20,
    killParticipation: 0.20,
    negDeathsPerMin: 0.18,
    ccTimePerMin: 0.06,
    goldDiffPerMin: 0.06,
    xpDiffPerMin: 0.06,
  }),
  tank: Object.freeze({
    ccTimePerMin: 0.18,
    damageTakenPerMin: 0.08,
    damageTakenPct: 0.06,
    damageMitigatedPerMin: 0.12,
    visionAdv: 0.18,
    killParticipation: 0.18,
    negDeathsPerMin: 0.10,
    goldDiffPerMin: 0.05,
    xpDiffPerMin: 0.05,
  }),
  damage: Object.freeze({
    visionAdv: 0.18,
    dpmDiff: 0.16,
    teamDamagePct: 0.14,
    killParticipation: 0.16,
    negDeathsPerMin: 0.14,
    goldDiffPerMin: 0.10,
    ccTimePerMin: 0.06,
    xpDiffPerMin: 0.06,
  }),
});

export function resolveChampionArchetype(championId, role) {
  const cid = Number(championId);
  if (!Number.isInteger(cid) || cid <= 0) return null;
  const r = Number.isInteger(role) && role >= 0 && role <= 4 ? role : null;
  const override = r !== null ? ROLE_ARCHETYPE_OVERRIDES.get(`${cid}:${r}`) : null;
  const archetype = override || CHAMPION_PRIMARY_ARCHETYPE.get(cid) || null;
  if (!archetype || !Object.hasOwn(ARCHETYPE_LABELS, archetype)) return null;
  return {
    archetype,
    label: ARCHETYPE_LABELS[archetype],
  };
}

export function getPerformanceProfileGroup(role, archetype = null) {
  if (role === 4) {
    if (archetype === 'enchanter') return 'enchanter';
    if (archetype === 'tank') return 'tank';
    if (archetype === 'mage' || archetype === 'marksman' || archetype === 'assassin' || archetype === 'fighter') {
      return 'damage';
    }
    return 'default';
  }
  if (role === 1) {
    if (archetype === 'tank') return 'tank';
    if (archetype === 'enchanter') return 'enchanter';
    if (archetype && Object.hasOwn(ARCHETYPE_LABELS, archetype)) return 'carry';
    return 'default';
  }
  if (archetype && Object.hasOwn(LANE_ARCHETYPE_WEIGHTS, archetype)) {
    return archetype;
  }
  return 'default';
}

export function getPerformanceWeightProfile(role, archetype = null) {
  if (role === 4) {
    if (archetype === 'enchanter') return SUPPORT_ARCHETYPE_WEIGHTS.enchanter;
    if (archetype === 'tank') return SUPPORT_ARCHETYPE_WEIGHTS.tank;
    if (archetype === 'mage' || archetype === 'marksman' || archetype === 'assassin' || archetype === 'fighter') {
      return SUPPORT_ARCHETYPE_WEIGHTS.damage;
    }
    return SUPPORT_PERF_WEIGHTS;
  }
  if (role === 1) {
    if (archetype === 'tank') return JUNGLE_ARCHETYPE_WEIGHTS.tank;
    if (archetype === 'enchanter') return JUNGLE_ARCHETYPE_WEIGHTS.enchanter;
    return JUNGLE_ARCHETYPE_WEIGHTS.carry;
  }
  if (archetype && Object.hasOwn(LANE_ARCHETYPE_WEIGHTS, archetype)) {
    return LANE_ARCHETYPE_WEIGHTS[archetype];
  }
  return STANDARD_PERF_WEIGHTS;
}
