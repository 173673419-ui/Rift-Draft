/**
 * 锁阵后本局专属符文与出装推荐（纯本地计算，零网络请求）
 * - 基于 DraftGap 精确 AD/AP/真伤占比 + 敌方 6 维特性标签（重物理/重魔法/强控/强回复/多前排/高爆发/对线消耗）
 * - 符文、鞋子仅在真实统计候选池中重排选优，避免跨定位瞎配装
 * - 针对性大件优先复用英雄备选池，再补充同定位标准对策装
 */

import { classifyChampionDamage, computeTeamDamageDistribution } from './draft-engine.mjs';

export const CHAMPION_TRAIT_SETS = {
  // 强回复 / 高吸血核心
  heavyHeal: new Set([
    '266', // 剑魔
    '36', // 蒙多
    '8', // 弗拉基米尔
    '16', // 索拉卡
    '50', // 斯维因
    '233', // 贝蕾亚
    '19', // 沃里克
    '57', // 茂凯
    '154', // 扎克
    '350', // 悠米
    '887', // 格温
    '420', // 俄洛伊
    '77', // 乌迪尔
    '79', // 古拉加斯
    '141', // 凯隐
    '267', // 娜美
    '517', // 塞拉斯
    '12', // 阿利斯塔
    '10', // 凯尔
    '48', // 特朗德尔
    '2', // 奥拉夫
    '72', // 斯卡纳
    '245', // 艾克
    '26', // 基兰
    '31', // 科加斯
  ]),

  // 强硬控 / 多段控制核心
  heavyCc: new Set([
    '111', // 诺提勒斯
    '89', // 蕾欧娜
    '127', // 丽桑卓
    '4', // 卡牌
    '57', // 茂凯
    '113', // 瑟庄妮
    '106', // 沃利贝尔
    '32', // 阿木木
    '3', // 加里奥
    '526', // 芮尔
    '12', // 阿利斯塔
    '22', // 艾希
    '142', // 佐伊
    '24', // 贾克斯
    '711', // 薇古丝
    '154', // 扎克
    '25', // 莫甘娜
    '99', // 拉克丝
    '134', // 辛德拉
    '131', // 黛安娜
    '254', // 蔚
    '33', // 拉莫斯
    '497', // 洛
    '412', // 锤石
    '53', // 机器人
    '516', // 奥恩
    '54', // 墨菲特
    '117', // 璐璐
    '79', // 古拉加斯
    '240', // 克烈
    '421', // 雷克塞
    '143', // 婕拉
  ]),

  // 压制控制（净化无效，需水银饰带/水银弯刀）
  suppression: new Set([
    '90', // 马尔扎哈
    '72', // 斯卡纳
    '19', // 沃里克
  ]),

  // 前排坦克 / 重装战士
  tankFrontline: new Set([
    '516', // 奥恩
    '54', // 墨菲特
    '36', // 蒙多
    '14', // 赛恩
    '897', // 奎桑提
    '57', // 茂凯
    '113', // 瑟庄妮
    '154', // 扎克
    '32', // 阿木木
    '33', // 拉莫斯
    '78', // 波比
    '31', // 科加斯
    '223', // 塔姆
    '98', // 慎
    '111', // 诺提勒斯
    '89', // 蕾欧娜
    '526', // 芮尔
    '201', // 布隆
    '12', // 阿利斯塔
    '44', // 塔里克
    '72', // 斯卡纳
    '3', // 加里奥
    '106', // 沃利贝尔
    '77', // 乌迪尔
    '75', // 内瑟斯
    '86', // 盖伦
    '122', // 诺手
    '82', // 铁男
    '420', // 俄洛伊
    '875', // 瑟提
    '2', // 奥拉夫
    '24', // 贾克斯
    '48', // 巨魔
  ]),

  // 高爆发刺客 / 强切入
  assassinBurst: new Set([
    '238', // 劫
    '91', // 泰隆
    '107', // 雷恩加尔
    '121', // 卡兹克
    '84', // 阿卡丽
    '55', // 卡特琳娜
    '105', // 菲兹
    '7', // 乐芙兰
    '246', // 奇亚娜
    '35', // 萨科
    '28', // 伊芙琳
    '131', // 黛安娜
    '11', // 易
    '141', // 凯隐
    '245', // 艾克
    '555', // 派克
    '56', // 魔腾
    '166', // 阿克尚
    '800', // 梅尔
    '950', // 纳亚菲利
    '888', // 烈娜塔? 不算刺客，保留精准
    '777', // 永恩
    '157', // 亚索
    '38', // 卡萨丁
    '64', // 李青
    '120', // 赫卡里姆
    '92', // 锐雯
    '39', // 刀妹
    '164', // 青钢影
  ]),

  // 对线强消耗 / 长手 Poke
  lanePoke: new Set([
    '126', // 杰斯
    '101', // 泽拉斯
    '110', // 韦鲁斯
    '81', // 伊泽瑞尔
    '63', // 布兰德
    '161', // 维克兹
    '115', // 吉格斯
    '143', // 婕拉
    '134', // 辛德拉
    '61', // 奥莉安娜
    '43', // 卡尔玛
    '99', // 拉克丝
    '17', // 提莫
    '85', // 凯南
    '133', // 奎因
    '142', // 佐伊
    '74', // 黑默丁格
    '51', // 凯特琳
    '21', // 厄运小姐
    '13', // 瑞兹
    '112', // 维克托
    '163', // 岩雀
    '910', // 彗
    '799', // 安蓓萨? 非长手
  ]),
};

// 移除误标项，确保标签集合精准
CHAMPION_TRAIT_SETS.assassinBurst.delete('888');
CHAMPION_TRAIT_SETS.assassinBurst.delete('800');
CHAMPION_TRAIT_SETS.lanePoke.delete('799');

const ITEM_CATALOG = {
  3033: { id: 3033, name: '凡性的提醒' },
  6609: { id: 6609, name: '炼金朋克链锯剑' },
  3165: { id: 3165, name: '莫雷洛秘典' },
  3075: { id: 3075, name: '荆棘之甲' },
  3036: { id: 3036, name: '多米尼克领主的致意' },
  3071: { id: 3071, name: '黑色切割者' },
  3153: { id: 3153, name: '破败王者之刃' },
  3135: { id: 3135, name: '虚空之杖' },
  6653: { id: 6653, name: '兰德里的折磨' },
  3157: { id: 3157, name: '中娅沙漏' },
  6333: { id: 6333, name: '死亡之舞' },
  3053: { id: 3053, name: '斯特拉克的挑战护手' },
  3026: { id: 3026, name: '守护天使' },
  3156: { id: 3156, name: '玛莫提乌斯之噬' },
  3102: { id: 3102, name: '女妖面纱' },
  3143: { id: 3143, name: '兰顿之兆' },
  3110: { id: 3110, name: '冰霜之心' },
  2504: { id: 2504, name: '败魔' },
  4401: { id: 4401, name: '自然之力' },
  3091: { id: 3091, name: '智慧末刃' },
  3111: { id: 3111, name: '水银之靴' },
  3047: { id: 3047, name: '铁板靴' },
  3139: { id: 3139, name: '水银弯刀' },
  6694: { id: 6694, name: '赛瑞尔达的怨恨' },
  3137: { id: 3137, name: '蜕生' },
  3065: { id: 3065, name: '振奋盔甲' },
};

const CRIT_ITEM_IDS = new Set([3031, 3032, 3046, 3085, 3087, 3094, 3097, 3036, 3033, 6672, 6673, 6675, 6676, 3124, 3153, 3508]);
const TANK_ITEM_IDS = new Set([3068, 2502, 2504, 3075, 3083, 3084, 3110, 3143, 4401, 6662, 6664, 6665, 3065, 3190, 3109]);
const SUPPORT_ITEM_IDS = new Set([3190, 3107, 3109, 3222, 6616, 6617, 3504, 3011, 2065, 3179, 4005]);

// LOL 唯一被动互斥装备组（同组不可同时推荐/出装）
const EXCLUSIVE_ITEM_GROUPS = [
  new Set([3033, 3036, 3071, 6694]), // 护甲穿透组
  new Set([3135, 3137]), // 法术穿透组
  new Set([3053, 3156]), // 救主灵刃组
];

function conflictsWithExisting(itemId, existingIds) {
  const numId = Number(itemId);
  for (const group of EXCLUSIVE_ITEM_GROUPS) {
    if (!group.has(numId)) continue;
    for (const ex of existingIds) {
      if (ex !== numId && group.has(ex)) return true;
    }
  }
  return false;
}

const RUNE_CONQUEROR = 8010;
const RUNE_LETHAL_TEMPO = 8008;
const RUNE_FLEET = 8021;
const RUNE_CUT_DOWN = 8017;
const RUNE_COUP = 8014;
const RUNE_GRASP = 8437;
const RUNE_ELECTROCUTE = 8112;
const RUNE_DARK_HARVEST = 8128;
const RUNE_HAIL = 9923;
const RUNE_FIRST_STRIKE = 8369;
const RUNE_PHASE_RUSH = 8230;
const RUNE_RESOLVE_PAGE = 8400;
const RUNE_SECOND_WIND = 8444;
const RUNE_BONE_PLATING = 8473;
const RUNE_UNFLINCHING = 8242;

function gtimgItemIcon(itemId) {
  return `https://game.gtimg.cn/images/lol/act/img/item/${itemId}.png`;
}

function makeItemRef(itemId, poolItemById) {
  const existing = poolItemById.get(Number(itemId));
  if (existing) {
    return {
      id: Number(existing.id),
      name: existing.name || ITEM_CATALOG[itemId]?.name || String(itemId),
      icon: existing.icon || gtimgItemIcon(itemId),
      fromPool: true,
    };
  }
  const cat = ITEM_CATALOG[itemId] || { id: Number(itemId), name: String(itemId) };
  return {
    id: cat.id,
    name: cat.name,
    icon: gtimgItemIcon(cat.id),
    fromPool: false,
  };
}

function collectTraitList(champKey) {
  const key = String(champKey);
  const out = [];
  if (CHAMPION_TRAIT_SETS.heavyHeal.has(key)) out.push('heavyHeal');
  if (CHAMPION_TRAIT_SETS.heavyCc.has(key)) out.push('heavyCc');
  if (CHAMPION_TRAIT_SETS.suppression.has(key)) out.push('suppression');
  if (CHAMPION_TRAIT_SETS.tankFrontline.has(key)) out.push('tankFrontline');
  if (CHAMPION_TRAIT_SETS.assassinBurst.has(key)) out.push('assassinBurst');
  if (CHAMPION_TRAIT_SETS.lanePoke.has(key)) out.push('lanePoke');
  return out;
}

/**
 * 分析敌方阵容的 6 维画像
 */
export function analyzeEnemyComposition(dataset, enemyMap, myRole) {
  const damage = computeTeamDamageDistribution(dataset, enemyMap);
  const heavyHeal = [];
  const heavyCc = [];
  const suppression = [];
  const tankFrontline = [];
  const assassinBurst = [];
  const lanePoke = [];

  if (enemyMap) {
    for (const [role, rawKey] of enemyMap.entries()) {
      const key = String(rawKey);
      const zhName = dataset?.champions?.[key]?.zhName || key;
      const item = { championKey: key, zhName, role };
      if (CHAMPION_TRAIT_SETS.heavyHeal.has(key)) heavyHeal.push(item);
      if (CHAMPION_TRAIT_SETS.heavyCc.has(key)) heavyCc.push(item);
      if (CHAMPION_TRAIT_SETS.suppression.has(key)) suppression.push(item);
      if (CHAMPION_TRAIT_SETS.tankFrontline.has(key)) tankFrontline.push(item);
      if (CHAMPION_TRAIT_SETS.assassinBurst.has(key)) assassinBurst.push(item);
      if (CHAMPION_TRAIT_SETS.lanePoke.has(key)) lanePoke.push(item);
    }
  }

  let laneOpponent = null;
  if (enemyMap && typeof myRole === 'number' && enemyMap.has(myRole)) {
    const oppKey = String(enemyMap.get(myRole));
    laneOpponent = {
      championKey: oppKey,
      zhName: dataset?.champions?.[oppKey]?.zhName || oppKey,
      dmgInfo: classifyChampionDamage(dataset, oppKey, myRole),
      traits: collectTraitList(oppKey),
    };
  }

  const badges = [];
  if (damage.pickedCount >= 2 && damage.physicalPct >= 65) {
    badges.push({ text: `重物理 ${Math.round(damage.physicalPct)}%`, tone: 'ad' });
  } else if (damage.pickedCount >= 2 && damage.magicPct >= 55) {
    badges.push({ text: `重 AP ${Math.round(damage.magicPct)}%`, tone: 'ap' });
  } else if (damage.pickedCount >= 2) {
    badges.push({
      text: `物 ${Math.round(damage.physicalPct)}% / 魔 ${Math.round(damage.magicPct)}%`,
      tone: 'neutral',
    });
  }

  if (heavyCc.length >= 2) {
    badges.push({ text: `强控 ×${heavyCc.length}`, tone: 'cc' });
  }
  if (suppression.length >= 1) {
    const names = suppression.slice(0, 2).map((s) => s.zhName).join('/');
    badges.push({ text: `压制 · ${names}`, tone: 'cc' });
  }
  if (heavyHeal.length >= 1) {
    const names = heavyHeal.slice(0, 2).map((h) => h.zhName).join('/');
    badges.push({ text: `强回复 · ${names}`, tone: 'heal' });
  }
  if (tankFrontline.length >= 2) {
    badges.push({ text: `多前排 ×${tankFrontline.length}`, tone: 'tank' });
  }
  if (assassinBurst.length >= 2) {
    badges.push({ text: `高爆发 ×${assassinBurst.length}`, tone: 'burst' });
  }
  if (laneOpponent?.traits.includes('lanePoke')) {
    badges.push({ text: `对线消耗 · ${laneOpponent.zhName}`, tone: 'poke' });
  }

  if (badges.length === 0) {
    badges.push({ text: damage.pickedCount === 0 ? '敌方暂未选人（显示常规方案）' : '敌方阵容较均衡', tone: 'neutral' });
  }

  return {
    damage,
    laneOpponent,
    heavyHeal,
    heavyCc,
    suppression,
    tankFrontline,
    assassinBurst,
    lanePoke,
    badges,
  };
}

function detectSelfArchetype(dataset, selfChampionKey, myRole, build) {
  const dmg = classifyChampionDamage(dataset, String(selfChampionKey), myRole);
  const allIds = [];
  for (const c of build?.coreItems || []) {
    for (const it of c.items || []) allIds.push(Number(it.id));
  }
  for (const it of build?.lastItems || []) {
    allIds.push(Number(it.id));
  }

  let tankHits = 0;
  let critHits = 0;
  let supHits = 0;
  for (const id of allIds) {
    if (TANK_ITEM_IDS.has(id)) tankHits += 1;
    if (CRIT_ITEM_IDS.has(id)) critHits += 1;
    if (SUPPORT_ITEM_IDS.has(id)) supHits += 1;
  }

  if (myRole === 4 && supHits >= 2) return 'support';
  if (CHAMPION_TRAIT_SETS.tankFrontline.has(String(selfChampionKey)) && tankHits >= 2) return 'tank';
  if (dmg.magicPct >= 55) return 'ap';
  if (critHits >= 2 || myRole === 3) return 'ad_crit';
  if (dmg.physicalPct >= 50) return 'ad_fighter';
  return tankHits >= 2 ? 'tank' : 'ap';
}

function collectRuneIds(runeEntry) {
  const ids = new Set();
  if (!runeEntry) return ids;
  if (runeEntry.primaryPage?.id) ids.add(Number(runeEntry.primaryPage.id));
  if (runeEntry.secondaryPage?.id) ids.add(Number(runeEntry.secondaryPage.id));
  for (const r of runeEntry.primaryRunes || []) if (r?.id) ids.add(Number(r.id));
  for (const r of runeEntry.secondaryRunes || []) if (r?.id) ids.add(Number(r.id));
  return ids;
}

/**
 * 结合本局敌方 6 维画像对基础符文与出装做二次重排与针对提示
 */
export function tailorBuildForMatch({ build, selfChampionKey, myRole, dataset, enemyMap }) {
  const profile = analyzeEnemyComposition(dataset, enemyMap, myRole);
  const runes = Array.isArray(build?.runes) ? build.runes : [];
  const boots = Array.isArray(build?.boots) ? build.boots : [];

  // 1. 符文重排
  let recommendedRuneIdx = 0;
  let bestRuneScore = -Infinity;
  let bestRuneReasons = [];
  const oppTraits = profile.laneOpponent?.traits || [];
  const pickedCount = profile.damage.pickedCount;

  runes.forEach((r, idx) => {
    const ids = collectRuneIds(r);
    let score = (Number(r.winratePct || 50) - 50) * 0.4 + Math.min(Number(r.pickRatePct || 0), 60) * 0.03;
    const reasons = [];

    if (profile.tankFrontline.length >= 2) {
      let bonus = 0;
      if (ids.has(RUNE_CONQUEROR) || ids.has(RUNE_LETHAL_TEMPO) || ids.has(RUNE_GRASP)) bonus += 1.8;
      if (ids.has(RUNE_CUT_DOWN)) bonus += 1.8;
      if (bonus > 0) {
        score += Math.min(3.0, bonus);
        reasons.push(`敌方多前排（×${profile.tankFrontline.length}），偏好持续输出`);
      }
    } else if (profile.tankFrontline.length === 0 && pickedCount >= 3) {
      let bonus = 0;
      if (
        ids.has(RUNE_ELECTROCUTE) ||
        ids.has(RUNE_DARK_HARVEST) ||
        ids.has(RUNE_FIRST_STRIKE) ||
        ids.has(RUNE_HAIL) ||
        ids.has(RUNE_COUP)
      ) {
        bonus += 1.2;
      }
      if (bonus > 0) {
        score += bonus;
        reasons.push('敌方偏脆皮，爆发收割收益高');
      }
    }

    if (oppTraits.includes('lanePoke')) {
      if (ids.has(RUNE_SECOND_WIND) || ids.has(RUNE_FLEET) || ids.has(RUNE_RESOLVE_PAGE)) {
        score += 1.5;
        reasons.push(`对线消耗（${profile.laneOpponent.zhName}），偏向续航`);
      }
    }

    if (oppTraits.includes('assassinBurst')) {
      if (ids.has(RUNE_BONE_PLATING)) {
        score += 1.2;
        reasons.push(`对线爆发（${profile.laneOpponent.zhName}），骸骨镀层防秒`);
      }
    }

    if (profile.heavyCc.length >= 2) {
      if (ids.has(RUNE_PHASE_RUSH) || ids.has(RUNE_UNFLINCHING)) {
        score += 1.0;
        reasons.push(`敌方强控 ×${profile.heavyCc.length}，提升拉扯与抗控`);
      }
    }

    if (score > bestRuneScore) {
      bestRuneScore = score;
      recommendedRuneIdx = idx;
      bestRuneReasons = reasons.slice(0, 2);
    }
  });

  if (bestRuneReasons.length === 0 && runes.length > 0) {
    bestRuneReasons = ['综合胜率与登场率最优'];
  }

  // 小符文碎片微调提示
  const shardTips = [];
  if (profile.heavyCc.length >= 2) {
    shardTips.push('第 3 行建议带「韧性与减速抗性」');
  } else if (oppTraits.includes('assassinBurst')) {
    shardTips.push('对线高爆发，第 3 行可考虑「固定生命值」');
  } else if (oppTraits.includes('lanePoke')) {
    shardTips.push('对线强消耗，第 3 行可选「成长生命值」稳发育');
  }

  // 2. 鞋子重排
  let recommendedBootIdx = 0;
  let bootReason = '';
  let bootSwapTip = null;
  const heavyCcFlag = profile.heavyCc.length >= 2;
  const heavyApFlag = pickedCount >= 2 && profile.damage.magicPct >= 55;
  const heavyAdFlag =
    (pickedCount >= 2 && profile.damage.physicalPct >= 65) ||
    (profile.laneOpponent?.dmgInfo?.physicalPct >= 75 && profile.damage.physicalPct >= 55);

  const bootIds = boots.map((b) => Number(b?.items?.[0]?.id || 0));
  const mercIdx = bootIds.indexOf(3111);
  const steelIdx = bootIds.indexOf(3047);

  if (heavyCcFlag && mercIdx >= 0) {
    recommendedBootIdx = mercIdx;
    bootReason = `敌方强控 ×${profile.heavyCc.length}，优先水银之靴`;
  } else if (heavyApFlag && mercIdx >= 0) {
    recommendedBootIdx = mercIdx;
    bootReason = `敌方 AP ${Math.round(profile.damage.magicPct)}%，优先水银之靴`;
  } else if (heavyAdFlag && steelIdx >= 0) {
    recommendedBootIdx = steelIdx;
    bootReason = `敌方物理 ${Math.round(profile.damage.physicalPct)}%，优先铁板靴`;
  } else if (boots.length > 0) {
    bootReason = '按常规胜率/登场率推荐';
  }

  if (profile.heavyCc.length >= 3 && mercIdx < 0) {
    bootSwapTip = `敌方强控较多（×${profile.heavyCc.length}），可视局势换「水银之靴」`;
  } else if (pickedCount >= 2 && profile.damage.magicPct >= 65 && mercIdx < 0) {
    bootSwapTip = `敌方重 AP（${Math.round(profile.damage.magicPct)}%），可视局势换「水银之靴」`;
  } else if (pickedCount >= 2 && profile.damage.physicalPct >= 75 && steelIdx < 0) {
    bootSwapTip = `敌方菜刀队（物理 ${Math.round(profile.damage.physicalPct)}%），可视局势换「铁板靴」`;
  }

  // 3. 针对性大件（最多 4 件，优先从英雄自身备选池挑，避免与核心装重复及唯一被动互斥）
  const primaryCoreIds = new Set();
  for (const it of build?.coreItems?.[0]?.items || []) {
    if (it?.id) primaryCoreIds.add(Number(it.id));
  }

  const poolItemById = new Map();
  for (const it of build?.lastItems || []) {
    if (it?.id) poolItemById.set(Number(it.id), it);
  }
  for (const c of (build?.coreItems || []).slice(1)) {
    for (const it of c.items || []) {
      if (it?.id && !poolItemById.has(Number(it.id))) poolItemById.set(Number(it.id), it);
    }
  }

  const archetype = detectSelfArchetype(dataset, selfChampionKey, myRole, build);
  const situationalItems = [];
  const seenItemIds = new Set();

  const isEligible = (id) => {
    const numId = Number(id);
    if (seenItemIds.has(numId) || primaryCoreIds.has(numId)) return false;
    if (conflictsWithExisting(numId, seenItemIds) || conflictsWithExisting(numId, primaryCoreIds)) return false;
    return true;
  };

  const pushCounter = (candidateIds, reasonTag, reasonText) => {
    if (situationalItems.length >= 4) return;
    // 优先选择英雄真实备选池里有的装备
    const inPool = candidateIds.find((id) => poolItemById.has(id) && isEligible(id));
    const chosenId = inPool ?? candidateIds.find((id) => isEligible(id));
    if (!chosenId) return;
    seenItemIds.add(Number(chosenId));
    const ref = makeItemRef(chosenId, poolItemById);
    situationalItems.push({ ...ref, reasonTag, reasonText });
  };

  // 压制控制：AD 优先提示水银弯刀
  if (profile.suppression.length >= 1 && (archetype === 'ad_crit' || archetype === 'ad_fighter')) {
    const names = profile.suppression.slice(0, 2).map((x) => x.zhName).join('/');
    pushCounter([3139], '解压制', `克制 ${names} 大招`);
  }

  // 重伤
  if (profile.heavyHeal.length >= 1) {
    const names = profile.heavyHeal.slice(0, 2).map((x) => x.zhName).join('/');
    const gwByArch = {
      ap: [3165],
      ad_crit: [3033],
      ad_fighter: [6609, 3033],
      tank: [3075],
      support: [3165, 3075],
    };
    pushCounter(gwByArch[archetype] || [3033, 3165], '重伤', `克制 ${names} 回复`);
  }

  // 打前排穿透（若已推荐凡性的提醒 3033，直接合并标签避免推荐互斥的多米尼克 3036）
  if (profile.tankFrontline.length >= 2) {
    const existingMortal = situationalItems.find((it) => Number(it.id) === 3033);
    if (existingMortal) {
      existingMortal.reasonTag = '重伤+穿甲';
      existingMortal.reasonText = `${existingMortal.reasonText}、打多前排`;
    } else {
      const antiTankByArch = {
        ap: [3135, 6653, 3137],
        ad_crit: [3036, 3153],
        ad_fighter: [3071, 3153, 6694],
        tank: [6653, 3075],
        support: [3135, 6653],
      };
      pushCounter(
        antiTankByArch[archetype] || [3036, 3135],
        '打肉穿透',
        `敌方多前排（×${profile.tankFrontline.length}）`
      );
    }
  }

  // 防爆发保命
  if (profile.assassinBurst.length >= 2) {
    const survByArch = {
      ap: [3157, 3102],
      ad_crit: [3026, 3156],
      ad_fighter: [6333, 3053, 3026],
      tank: [3143, 3065],
      support: [3157, 3102],
    };
    pushCounter(
      survByArch[archetype] || [3157, 3026],
      '防爆发',
      `敌方高爆发（×${profile.assassinBurst.length}）`
    );
  }

  // 单一伤害抗性
  if (pickedCount >= 2 && profile.damage.physicalPct >= 68) {
    const armorByArch = {
      ap: [3157, 3110],
      ad_crit: [3026, 6333],
      ad_fighter: [6333, 3075, 3143],
      tank: [3143, 3110, 3075],
      support: [3110, 3075],
    };
    pushCounter(
      armorByArch[archetype] || [3143, 3157],
      '护甲',
      `敌方重物理（${Math.round(profile.damage.physicalPct)}%）`
    );
  } else if (pickedCount >= 2 && profile.damage.magicPct >= 58) {
    const mrByArch = {
      ap: [3102, 4401],
      ad_crit: [3156, 3091, 3139],
      ad_fighter: [3156, 4401, 2504],
      tank: [2504, 4401, 3065],
      support: [2504, 4401],
    };
    pushCounter(
      mrByArch[archetype] || [3102, 3156],
      '魔抗',
      `敌方重 AP（${Math.round(profile.damage.magicPct)}%）`
    );
  }

  // 4. 出门装与召唤师技能提示
  let starterTip = null;
  if (oppTraits.includes('lanePoke') && myRole !== 1 && myRole !== 4) {
    starterTip = `对线长手消耗（${profile.laneOpponent.zhName}），出门可考虑「多兰之盾」`;
  }

  const spellTipParts = [];
  if (profile.suppression.length >= 1) {
    const names = profile.suppression.slice(0, 2).map((x) => x.zhName).join('/');
    spellTipParts.push(`敌方含压制（${names}），「净化」无效，建议出「水银饰带」`);
  }
  if (profile.heavyCc.length >= 2 && (myRole === 2 || myRole === 3)) {
    spellTipParts.push(`敌方强控 ×${profile.heavyCc.length}，可考虑携带「净化」`);
  } else if (profile.assassinBurst.length >= 2 && (myRole === 2 || myRole === 3 || myRole === 4)) {
    spellTipParts.push(`敌方突脸爆发高（×${profile.assassinBurst.length}），可考虑「虚弱 / 屏障」`);
  }
  const spellTip = spellTipParts.length > 0 ? spellTipParts.join(' · ') : null;

  return {
    archetype,
    enemyProfile: {
      damage: profile.damage,
      laneOpponent: profile.laneOpponent
        ? {
            championKey: profile.laneOpponent.championKey,
            zhName: profile.laneOpponent.zhName,
            damageType: profile.laneOpponent.dmgInfo.damageType,
            physicalPct: profile.laneOpponent.dmgInfo.physicalPct,
            magicPct: profile.laneOpponent.dmgInfo.magicPct,
          }
        : null,
      counts: {
        heavyHeal: profile.heavyHeal.length,
        heavyCc: profile.heavyCc.length,
        suppression: profile.suppression.length,
        tankFrontline: profile.tankFrontline.length,
        assassinBurst: profile.assassinBurst.length,
        lanePoke: profile.lanePoke.length,
      },
      badges: profile.badges,
    },
    recommendedRuneIdx,
    runeReasons: bestRuneReasons,
    shardTips,
    recommendedBootIdx,
    bootReason,
    bootSwapTip,
    situationalItems,
    starterTip,
    spellTip,
  };
}
