const ROLE_NAMES = ['上单', '打野', '中单', '下路', '辅助'];
const PREFS_KEY = 'rift-draft-prefs-v1';
const LEGACY_PREFS_KEY = 'akari-draft-prefs-v1';
const UPDATE_DISMISS_KEY = 'rift-draft-dismissed-update-v1';

const appState = {
  mode: 'live', // 'live' | 'sim'
  patchVersion: null,
  champions: [],
  champByKey: new Map(),
  liveStatus: null,
  liveChampSelect: null,
  teammatesByCellId: {},
  roleProfile: null,
  roleProfileError: null,
  roleProfileSaving: false,
  squad: null,
  squadFormLoaded: false,
  squadSaving: false,
  trial: null,
  trialForm: { trialId: null, early10m: 'unknown', overperform: 'unknown', notAdoptedReason: '', issues: [] },
  trialSaving: false,
  banScope: 'lane', // 'lane' | 'global'
  buildSource: 'qq101', // 'qq101' (auto domestic first) | 'opgg'
  dataSource: 'hybrid', // 'hybrid' | 'global'
  cnTier: '26', // '26'|'27'|'28'|'88'|'25'|'255'
  buildCache: new Map(), // `${champKey}-${role}-${source}-${tier}` -> { loading, data, error, runeIdx }
  buildAborts: new Map(), // `${champKey}-${role}` -> AbortController
  expandedKeys: new Set(), // `${champKey}-${role}`
  lastRecommendations: [],
  stageView: 'draft', // 'lobby' | 'draft' | 'build'
  autoStage: true,
  autoPopup: true,
  stageManuallyOverridden: false,
  lastPhaseKey: '',
  initialAppVersion: null,
  upgradingFromVersion: null,
  upgradeReloadScheduled: false,
  dismissedUpdateVersion: '',
  matchBuild: {
    key: '',
    champKey: null,
    lastRole: null,
    lastSource: null,
    lastDataSource: null,
    lastTier: null,
    collapsedForChamp: null,
    loading: false,
    data: null,
    error: null,
    runeIdx: null,
    abort: null,
  },
  myRole: 0,
  lastDetectedRole: null,
  roleManuallyPicked: false,
  inspectRole: null,
  sim: {
    myTeam: [0, 1, 2, 3, 4].map((r) => ({ role: r, championId: 0, locked: true })),
    theirTeam: [0, 1, 2, 3, 4].map((i) => ({ role: null, championId: 0, locked: true, slotIdx: i })),
    bans: [],
  },
  predictedEnemyRoles: {},
  enemyRoleProbabilities: {},
  pickerTarget: null, // { type: 'ally'|'enemy'|'ban', index?: number }
  pollTimer: null,
  pollInFlight: false,
  recommendAbort: null,
  banPanelOpen: null, // null 表示跟随阶段自动展开
  lastBanPhase: false,
  sheetOpener: null,
};

function updateSliderLabels() {
  el('personalWeightVal').textContent = `${el('personalWeightRng').value}%`;
  const cap = Number(el('personalCapRng').value);
  const pct = ((1 / (1 + Math.pow(10, -cap / 400)) - 0.5) * 100).toFixed(1);
  el('personalCapVal').textContent = `±${cap} 分 (±${pct}%)`;
}

function renderBanScopeTabs() {
  for (const b of document.querySelectorAll('#banScopeTabs .scope-btn')) {
    b.classList.toggle('active', b.dataset.scope === appState.banScope);
    b.ariaPressed = String(b.dataset.scope === appState.banScope);
  }
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY) || localStorage.getItem(LEGACY_PREFS_KEY);
    if (!raw) return;
    const p = JSON.parse(raw);
    if (typeof p.onlyMyPool === 'boolean') el('onlyMyPoolChk').checked = p.onlyMyPool;
    el('includeNicheChk').checked = p.includeNiche === true;
    if (p.minPoolGames !== undefined) el('minPoolGamesSel').value = String(p.minPoolGames);
    if (typeof p.includeHovered === 'boolean') el('includeHoveredChk').checked = p.includeHovered;
    if (typeof p.enablePartySynergy === 'boolean' && el('partySynergyChk')) {
      el('partySynergyChk').checked = p.enablePartySynergy;
    }
    if (typeof p.autoAcceptEnabled === 'boolean' && el('autoAcceptChk')) {
      el('autoAcceptChk').checked = p.autoAcceptEnabled;
    }
    if (p.autoAcceptMaxDelaySec !== undefined && el('autoAcceptDelaySel')) {
      const allowed = ['0', '1', '2', '3'];
      const v = String(p.autoAcceptMaxDelaySec);
      el('autoAcceptDelaySel').value = allowed.includes(v) ? v : '2';
    }
    if (typeof p.autoStage === 'boolean' && el('autoStageChk')) {
      appState.autoStage = p.autoStage;
      el('autoStageChk').checked = p.autoStage;
    }
    if (typeof p.autoPopup === 'boolean' && el('autoPopupChk')) {
      appState.autoPopup = p.autoPopup;
      el('autoPopupChk').checked = p.autoPopup;
    }
    if (typeof p.personalWeight === 'number' && Number.isFinite(p.personalWeight)) {
      el('personalWeightRng').value = String(Math.max(0, Math.min(150, p.personalWeight)));
    }
    if (typeof p.personalCapRating === 'number' && Number.isFinite(p.personalCapRating)) {
      const migratedCap = !p.prefsVersion && p.personalCapRating === 30 ? 18 : p.personalCapRating;
      el('personalCapRng').value = String(Math.max(10, Math.min(45, migratedCap)));
    }
    if (p.riskLevel === 'low' || p.riskLevel === 'medium' || p.riskLevel === 'high') {
      el('riskLevelSel').value = p.riskLevel;
    }
    if (p.banScope === 'lane' || p.banScope === 'global') {
      appState.banScope = p.banScope;
    }
    if (p.buildSource === 'qq101' || p.buildSource === 'opgg') {
      appState.buildSource = p.buildSource;
    }
    if (p.dataSource === 'hybrid' || p.dataSource === 'global') {
      appState.dataSource = p.dataSource;
    }
    const allowedTiers = ['26', '27', '28', '88', '25', '255'];
    if (p.cnTier !== undefined && allowedTiers.includes(String(p.cnTier))) {
      appState.cnTier = String(p.cnTier);
    }
    if (el('dataSourceSel')) el('dataSourceSel').value = appState.dataSource;
    if (el('cnTierSel')) {
      el('cnTierSel').value = appState.cnTier;
      el('cnTierSel').disabled = appState.dataSource !== 'hybrid';
    }
  } catch {
    // ignore corrupted localStorage
  }
  updateSliderLabels();
  renderBanScopeTabs();
  try {
    appState.dismissedUpdateVersion = sessionStorage.getItem(UPDATE_DISMISS_KEY) || '';
  } catch {
    // ignore storage errors
  }
}

function savePrefs() {
  try {
    const prefs = {
      prefsVersion: 2,
      onlyMyPool: el('onlyMyPoolChk').checked,
      includeNiche: el('includeNicheChk').checked,
      minPoolGames: Number(el('minPoolGamesSel').value),
      includeHovered: el('includeHoveredChk').checked,
      enablePartySynergy: el('partySynergyChk') ? el('partySynergyChk').checked : true,
      autoAcceptEnabled: el('autoAcceptChk') ? el('autoAcceptChk').checked : false,
      autoAcceptMaxDelaySec: el('autoAcceptDelaySel') ? Number(el('autoAcceptDelaySel').value) : 2,
      autoStage: appState.autoStage,
      autoPopup: appState.autoPopup,
      personalWeight: Number(el('personalWeightRng').value),
      personalCapRating: Number(el('personalCapRng').value),
      riskLevel: el('riskLevelSel').value,
      banScope: appState.banScope,
      buildSource: appState.buildSource,
      dataSource: appState.dataSource,
      cnTier: appState.cnTier,
    };
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

function schedulePoll(delayMs) {
  if (appState.pollTimer) {
    clearTimeout(appState.pollTimer);
    appState.pollTimer = null;
  }
  appState.pollTimer = setTimeout(pollState, delayMs);
}

const el = (id) => document.getElementById(id);

function ddragonIconUrl(champId) {
  const ver = appState.patchVersion || '16.24.1';
  return `https://ddragon.leagueoflegends.com/cdn/${ver}/img/champion/${champId}.png`;
}

function gtimgChampIconUrl(champId) {
  return `https://game.gtimg.cn/images/lol/act/img/champion/${champId}.png`;
}

function createAvatar(champ, large = false, lazy = false) {
  const cls = `avatar${large ? ' lg' : ''}`;
  const fallbackText = (champ?.zhName || champ?.name || '?').slice(0, 1);
  const makeFallback = () => {
    const fb = document.createElement('span');
    fb.className = `${cls} fallback`;
    fb.textContent = fallbackText;
    return fb;
  };
  if (!champ?.id) return makeFallback();
  const img = document.createElement('img');
  img.className = cls;
  // 优先走腾讯 gtimg 国内 CDN（免代理秒开），失败再回退 DDragon，再失败显示首字
  if (lazy) img.loading = 'lazy';
  img.src = gtimgChampIconUrl(champ.id);
  img.alt = '';
  let triedDdragon = false;
  img.onerror = () => {
    if (!triedDdragon) {
      triedDdragon = true;
      img.src = ddragonIconUrl(champ.id);
      return;
    }
    img.replaceWith(makeFallback());
  };
  return img;
}

function fmtSigned(num, digits = 1, suffix = '') {
  const text = Number(num || 0).toFixed(digits);
  if (Number(text) === 0) return `${(0).toFixed(digits)}${suffix}`;
  return `${Number(text) > 0 ? '+' : ''}${text}${suffix}`;
}

function fmtMastery(points) {
  if (!points) return '0';
  if (points >= 10000) return `${(points / 10000).toFixed(1)}万`;
  return String(points);
}

function tagClass(tag) {
  if (tag === '绝活') return 'tag-ace';
  if (tag === '熟练' || tag === '队友常用') return 'tag-good';
  if (tag === '很久没玩') return 'tag-rusty';
  if (tag === '练英雄') return 'tag-practice';
  if (tag === '熟练度未知') return 'tag-new';
  return 'tag-new';
}

function getRolePoolSig(teammates) {
  return JSON.stringify(Object.values(teammates || {}).map((t) => t?.rolePool || null));
}

function getEffectiveBoard() {
  if (appState.mode === 'sim') {
    return {
      myTeam: appState.sim.myTeam.map((s) => ({
        role: s.role,
        championId: s.championId,
        pickIntent: 0,
        locked: true,
        isSelf: s.role === appState.myRole,
      })),
      theirTeam: appState.sim.theirTeam.map((s) => ({
        role: s.role,
        championId: s.championId,
        locked: true,
      })),
      bans: appState.sim.bans,
    };
  }

  const cs = appState.liveChampSelect;
  if (!cs?.inChampSelect) {
    return {
      myTeam: [0, 1, 2, 3, 4].map((r) => ({ role: r, championId: 0, pickIntent: 0, locked: false, isSelf: r === appState.myRole })),
      theirTeam: [0, 1, 2, 3, 4].map(() => ({ role: null, championId: 0, locked: false })),
      bans: [],
    };
  }
  return cs;
}

async function syncAutoAcceptPrefs() {
  if (!el('autoAcceptChk') || !el('autoAcceptDelaySel')) return;
  try {
    await fetch('/api/settings/auto-accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: el('autoAcceptChk').checked,
        maxDelaySec: Number(el('autoAcceptDelaySel').value),
      }),
    });
  } catch {
    // ignore transient sync error
  }
}

async function syncUiPrefs() {
  try {
    await fetch('/api/settings/ui', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoPopupOnChampSelect: appState.autoPopup }),
    });
  } catch {
    // ignore transient sync error
  }
}

function getCnStatsSig(status) {
  const ds = status?.dataSource;
  if (!ds) return '';
  const cn = ds.cnStats;
  return [
    ds.mode || '',
    ds.cnTier || '',
    cn?.ready ? '1' : '0',
    cn?.savedAt || '',
    typeof cn?.validLaneCount === 'number' ? String(cn.validLaneCount) : '',
  ].join('|');
}

async function syncDataSourcePrefs({ triggerRefresh = false } = {}) {
  try {
    const prevSig = getCnStatsSig(appState.liveStatus);
    const res = await fetch('/api/settings/data-source', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: appState.dataSource,
        cnTier: appState.cnTier,
      }),
    });
    const data = await res.json();
    if (data?.dataSource && appState.liveStatus) {
      appState.liveStatus.dataSource = data.dataSource;
      renderStatus(appState.liveStatus);
      const nextSig = getCnStatsSig(appState.liveStatus);
      if (triggerRefresh && appState.liveStatus?.dataset?.ready && prevSig !== nextSig) {
        void fetchRecommendations();
        void syncMatchBuildPanel(true);
      }
    }
  } catch {
    // ignore transient sync error
  }
}

function setStageView(stage, manual = false) {
  if (stage !== 'lobby' && stage !== 'draft' && stage !== 'build') return;
  appState.stageView = stage;
  if (manual) appState.stageManuallyOverridden = true;
  renderStageLayout();
  if (manual && stage === 'draft') void fetchRecommendations();
}

function getFlexRoleEntries(champKey, probSource = appState.enemyRoleProbabilities) {
  const probMap = probSource?.[String(champKey)];
  if (!probMap || typeof probMap !== 'object') {
    return { allEntries: [], visibleEntries: [], isFlex: false };
  }
  const allEntries = Object.entries(probMap)
    .map(([r, prob]) => ({ r: Number(r), prob: Number(prob || 0) }))
    .filter((e) => e.prob >= 0.01)
    .sort((a, b) => b.prob - a.prob);
  const visibleEntries = allEntries.filter((e) => e.prob >= 0.05).slice(0, 3);
  const isFlex = visibleEntries.length >= 2 && visibleEntries[0].prob < 0.92;
  return { allEntries, visibleEntries, isFlex };
}

function renderStageLayout() {
  const view = appState.stageView;
  const lockedCtx = resolveLockedSelfContext();
  const container = document.querySelector('.container');
  const cs = appState.liveChampSelect;
  const isBanPhase = Boolean(
    view === 'draft' &&
      appState.mode === 'live' &&
      cs?.inChampSelect &&
      (cs.phase === 'PLANNING' ||
        (Array.isArray(cs.actionGroups) &&
          cs.actionGroups.some(
            (group) =>
              Array.isArray(group) &&
              group.some((act) => act && act.type === 'ban' && !act.completed && act.isInProgress),
          ))),
  );
  if (container) {
    container.dataset.stage = view;
    container.dataset.banPhase = isBanPhase ? '1' : '0';
  }
  for (const btn of document.querySelectorAll('#stageBar .stage-btn')) {
    const active = btn.dataset.stage === view;
    btn.classList.toggle('active', active);
    btn.ariaSelected = String(active);
  }
  const dot = el('buildReadyDot');
  if (dot) dot.classList.toggle('hidden', !lockedCtx);

  // 禁用阶段自动展开禁用建议，其余时间收起；手动展开或收起只在当前阶段内有效
  if (appState.lastBanPhase !== isBanPhase) {
    appState.lastBanPhase = isBanPhase;
    appState.banPanelOpen = null;
  }
  const banOpen = appState.banPanelOpen ?? isBanPhase;
  const banToggle = el('banToggleBtn');
  if (banToggle) {
    banToggle.textContent = banOpen ? '收起禁用建议' : '禁用建议';
    banToggle.ariaExpanded = String(banOpen);
    banToggle.classList.toggle('hidden', view !== 'draft');
  }

  const lobbyPanel = el('lobbyPanel');
  const draftPanel = document.querySelector('.draft-panel');
  const banPanel = document.querySelector('.ban-panel');
  const recPanel = document.querySelector('.rec-panel');
  const mbPanel = el('matchBuildPanel');
  const buildEmpty = el('buildEmptyPanel');

  if (lobbyPanel) lobbyPanel.classList.toggle('hidden', view !== 'lobby');
  if (draftPanel) draftPanel.classList.toggle('hidden', view !== 'draft' && view !== 'build');
  if (banPanel) banPanel.classList.toggle('hidden', view !== 'draft' || !banOpen);
  if (recPanel) recPanel.classList.toggle('hidden', view !== 'draft');
  if (mbPanel) mbPanel.classList.toggle('hidden', view !== 'build' || !lockedCtx);
  if (buildEmpty) buildEmpty.classList.toggle('hidden', view !== 'build' || Boolean(lockedCtx));
}

function makeEl(tag, cls = '', text = '') {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}

function makeChampAvatar(championId, zhName = '', large = false) {
  const champ = appState.champByKey.get(String(championId));
  return createAvatar(champ || { zhName }, large);
}

function openSheet(groupId) {
  appState.sheetOpener = document.activeElement;
  el('settingsSheet').classList.remove('hidden');
  const body = document.querySelector('.sheet-body');
  body.scrollTop = groupId ? el(groupId).offsetTop - body.offsetTop : 0;
  el('settingsCloseBtn').focus({ preventScroll: true });
}

function closeSheet() {
  el('settingsSheet').classList.add('hidden');
  appState.sheetOpener?.focus?.();
}

/** 顶栏状态按钮：只给结论，明细在侧栏内 */
function renderStatusSummary(status) {
  const syncing = status.sgp?.syncing || status.dataset?.syncing || status.dataSource?.cnStats?.syncing;
  let tone = 'ok';
  let text = '已连接';
  if (!status.dataset?.ready && !status.dataset?.syncing) {
    tone = 'bad';
    text = status.dataset?.lastError ? '数据失败' : '准备数据';
  } else if (syncing) {
    tone = 'busy';
    text = '同步中';
  } else if (!status.lcu?.connected) {
    tone = 'warn';
    text = status.lcu?.elevatedHint ? '权限受限' : '未连接';
  }
  const btn = el('statusBtn');
  btn.className = `status-btn ${tone}`;
  btn.title = ['lcuPill', 'partyPill', 'sgpPill', 'dsPill'].map((id) => el(id).textContent).filter(Boolean).join('\n');
  el('statusText').textContent = text;
  el('partyPill').parentElement.classList.toggle('hidden', el('partyPill').classList.contains('hidden'));

  const updater = status.updater;
  const hasUpdate = Boolean(updater?.hasUpdate || updater?.installing);
  el('settingsBtn').classList.toggle('has-dot', hasUpdate);
  el('settingsBtn').title = hasUpdate ? '有可用更新' : '状态与设置';
}

function renderLobbyPanel(status) {
  const box = el('lobbyPartySummary');
  if (!box) return;
  const title = el('lobbyTitle');
  const sub = el('lobbyStageSub');
  const list = el('lobbyChecklist');
  const connected = Boolean(status?.lcu?.connected);
  renderRoleProfile(appState.roleProfile);
  renderSquadSection(appState.squad);
  renderTrialSection(appState.trial);
  const p = status?.party;
  const accept = status?.autoAccept;

  if (!connected) {
    title.textContent = status?.lcu?.elevatedHint ? '需要管理员权限' : '等待国服客户端';
    sub.textContent = status?.lcu?.elevatedHint
      ? '检测到 LOL 客户端正在运行，但无法读取启动参数。请以管理员身份重启本工具。'
      : '启动国服客户端后会自动同步状态与战绩。现在也可以先用离线模拟试摆阵容。';
  } else {
    title.textContent = p?.premadeCount > 0 ? `${p.partySize} 人开黑` : '单人排队';
    sub.textContent = '进入选人界面后会自动切换到推荐视图。';
  }
  // 未连接时离线模拟是主要操作，已连接时查看推荐是主要操作
  el('lobbyGoSimBtn').classList.toggle('primary', !connected);
  el('lobbyGoDraftBtn').classList.toggle('primary', connected);

  box.replaceChildren();
  if (connected && p?.premadeCount > 0) {
    const h = p.history;
    if (h?.games > 0) {
      const record = makeEl('div', 'party-record');
      record.append(
        makeEl('strong', 'party-wr', `${h.winrate.toFixed(0)}%`),
        makeEl('span', '', `同排胜率 · ${h.games} 局 ${h.wins} 胜`),
      );
      box.appendChild(record);
      if (h.topPairings?.length > 0) {
        box.appendChild(makeEl('h3', '', '拿手组合'));
        for (const tp of h.topPairings.slice(0, 3)) {
          const row = makeEl('div', 'pairing-row');
          row.append(
            makeChampAvatar(tp.selfChampId, tp.selfZhName),
            makeChampAvatar(tp.allyChampId, tp.allyZhName),
            makeEl('span', 'pairing-names', `${tp.selfZhName} + ${tp.allyZhName}`),
            makeEl('span', 'pairing-record', `${tp.games} 局 ${tp.wins} 胜`),
            makeEl('strong', 'pairing-wr', `${tp.winrate.toFixed(0)}%`),
          );
          box.appendChild(row);
        }
      }
    } else {
      box.appendChild(makeEl('p', 'panel-sub', '近期排位暂无同排记录，进入选人后仍会计算开黑协同。'));
    }
  }

  const toneOf = (id) => (el(id).className.includes('ok') ? 'ok' : el(id).className.includes('warn') ? 'warn' : '');
  const acceptText = accept?.enabled
    ? accept.maxDelaySec === 0
      ? '已开启，立即接受'
      : `已开启，${accept.maxDelaySec} 秒内随机延迟`
    : '已关闭';
  const rows = [
    ['客户端', el('lcuPill').textContent, toneOf('lcuPill'), 'statusGroup'],
    ['个人战绩', el('sgpPill').textContent, toneOf('sgpPill'), 'statusGroup'],
    ['阵容数据', el('dsPill').textContent, toneOf('dsPill'), 'statusGroup'],
    ['自动接受对局', acceptText, accept?.enabled ? 'ok' : '', 'automationGroup'],
  ];
  // 仅在内容变化时重建，避免轮询打断键盘焦点
  const sig = JSON.stringify(rows);
  if (list.dataset.sig === sig) return;
  list.dataset.sig = sig;
  list.replaceChildren(
    ...rows.map(([name, value, tone, group]) => {
      const row = makeEl('div', `check-row ${tone}`);
      const dd = makeEl('dd');
      const btn = makeEl('button', 'link-btn', group === 'automationGroup' ? '修改' : '管理');
      btn.type = 'button';
      btn.ariaLabel = `${btn.textContent}${name}`;
      btn.onclick = () => openSheet(group);
      dd.append(makeEl('span', '', value), btn);
      row.append(makeEl('dt', '', name), dd);
      return row;
    }),
  );
}

const RP_SOURCE_LABELS = { manual: '手动', locked: '锁定', auto: '自动', none: '未定' };

async function updateRolePreference(payload) {
  if (appState.roleProfileSaving) return;
  appState.roleProfileSaving = true;
  appState.roleProfileError = null;
  renderRoleProfile(appState.roleProfile, { force: true });
  try {
    const res = await fetch('/api/role-profile/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data?.ok) {
      appState.roleProfileError = data?.error || `保存失败 (HTTP ${res.status})`;
      return;
    }
    appState.roleProfile = data.profile;
    appState.roleProfileError = null;
  } catch (err) {
    appState.roleProfileError = err?.message || '保存失败，请重试';
  } finally {
    appState.roleProfileSaving = false;
    renderRoleProfile(appState.roleProfile, { force: true });
  }
}

function renderRoleProfile(profile, { force = false } = {}) {
  const sec = el('lobbyRoleProfile');
  const summaryEl = el('roleProfileSummary');
  const basisEl = el('roleProfileBasis');
  const listEl = el('roleProfileList');
  const resetBtn = el('resetRoleProfileBtn');
  if (!sec || !listEl) return;

  if (!profile || !Array.isArray(profile.roles)) {
    summaryEl.textContent = '正在分析各分路战绩与熟练度...';
    basisEl.replaceChildren();
    listEl.replaceChildren();
    listEl.dataset.sig = '';
    resetBtn.classList.add('hidden');
    return;
  }

  const eff = profile.effective || {};
  const inf = profile.inferred || {};
  const hasManual = Boolean(eff.hasManualOverrides);
  const pText = eff.primaryRole !== null && eff.primaryRole !== undefined
    ? `${ROLE_NAMES[eff.primaryRole]}（${RP_SOURCE_LABELS[eff.primarySource] || '自动'}）`
    : '待确认';
  const sText = eff.secondaryRole !== null && eff.secondaryRole !== undefined
    ? `${ROLE_NAMES[eff.secondaryRole]}（${RP_SOURCE_LABELS[eff.secondarySource] || '自动'}）`
    : '无';
  const metaParts = [
    `主位 ${pText}`,
    `副位 ${sText}`,
    inf.patternLabel || '',
    profile.totalRankedGames > 0 ? `共 ${profile.totalRankedGames} 局排位` : '暂无排位记录',
  ].filter(Boolean);
  summaryEl.textContent = metaParts.join(' · ');
  resetBtn.classList.toggle('hidden', !hasManual);
  resetBtn.disabled = appState.roleProfileSaving;

  const sig = JSON.stringify({
    eff,
    inf,
    roles: profile.roles,
    totalRankedGames: profile.totalRankedGames,
    recentWindowLabel: profile.recentWindowLabel,
    saving: appState.roleProfileSaving,
    error: appState.roleProfileError,
  });
  if (!force && listEl.dataset.sig === sig) return;
  listEl.dataset.sig = sig;

  basisEl.replaceChildren();
  for (const reason of inf.reasons || []) {
    basisEl.appendChild(makeEl('p', 'rp-basis-line', reason));
  }
  if (appState.roleProfileError) {
    basisEl.appendChild(makeEl('p', 'rp-error', appState.roleProfileError));
  }

  const lockedSet = new Set(eff.lockedRoles || []);
  const excludedSet = new Set(eff.excludedRoles || []);
  const prefs = profile.preferences || {};

  listEl.replaceChildren(
    ...profile.roles.map((r) => {
      const isPrimary = eff.primaryRole === r.role;
      const isSecondary = eff.secondaryRole === r.role;
      const isLocked = lockedSet.has(r.role);
      const isExcluded = excludedSet.has(r.role);
      const rowCls = `rp-row${isPrimary ? ' is-primary' : ''}${isExcluded ? ' is-excluded' : ''}`;
      const row = makeEl('div', rowCls);

      const roleCol = makeEl('div', 'rp-role-col');
      roleCol.appendChild(makeEl('span', 'rp-role-name', r.roleLabel));
      const badges = makeEl('div', 'rp-badges');
      if (isPrimary) badges.appendChild(makeEl('span', 'rp-badge primary', '主位'));
      if (isSecondary) badges.appendChild(makeEl('span', 'rp-badge secondary', '副位'));
      if (isLocked) badges.appendChild(makeEl('span', 'rp-badge locked', '锁定'));
      if (isExcluded) badges.appendChild(makeEl('span', 'rp-badge excluded', '排除'));
      if (!isExcluded && r.competency?.sampleInsufficient && r.longTerm.games > 0) {
        badges.appendChild(makeEl('span', 'rp-badge warn', '样本少'));
      }
      if (badges.childNodes.length > 0) roleCol.appendChild(badges);

      const mainCol = makeEl('div', 'rp-main-col');
      const metrics = makeEl('div', 'rp-metrics');
      const strCls = r.strength.tier === 'strong' ? 'strong' : r.strength.tier === 'weak' ? 'weak' : '';
      const strText = r.strength.score !== null ? `${r.strength.label} ${r.strength.score}` : r.strength.label;
      const strEl = makeEl('span', `rp-metric ${strCls}`, '实力 ');
      strEl.appendChild(makeEl('strong', '', strText));

      const confCls = r.confidence.level === 'low' ? 'warn' : '';
      const confEl = makeEl('span', `rp-metric ${confCls}`, '可信度 ');
      confEl.appendChild(makeEl('strong', '', `${r.confidence.label} ${r.confidence.score}%`));
      confEl.title = r.confidence.note || '';

      metrics.append(strEl, confEl);
      if (r.recent.games > 0 || r.longTerm.games > 0) {
        metrics.appendChild(makeEl('span', 'rp-metric', r.recent.formLabel || ''));
      }
      mainCol.appendChild(metrics);

      const ltText = r.longTerm.games > 0
        ? `长期 ${r.longTerm.winrate?.toFixed(0)}%（${r.longTerm.games}局）`
        : '长期 无排位记录';
      const rcText = r.recent.games > 0
        ? `${profile.recentWindowLabel} ${r.recent.winrate?.toFixed(0)}%（${r.recent.games}局）`
        : `${profile.recentWindowLabel} 未出战`;
      mainCol.appendChild(makeEl('div', 'rp-sub', `${ltText} · ${rcText}`));

      if (r.topChampions?.length > 0) {
        const champs = makeEl('div', 'rp-champs');
        for (const c of r.topChampions.slice(0, 3)) {
          const item = makeEl('span', 'rp-champ');
          item.append(
            makeChampAvatar(c.championId, c.zhName),
            makeEl('span', '', `${c.zhName} ${c.games}局 ${c.winrate?.toFixed(0)}%`),
          );
          champs.appendChild(item);
        }
        mainCol.appendChild(champs);
      } else if (r.masteryReserves?.length > 0) {
        const champs = makeEl('div', 'rp-champs');
        champs.appendChild(makeEl('span', 'rp-sub', '熟练度参考：'));
        for (const c of r.masteryReserves.slice(0, 3)) {
          const item = makeEl('span', 'rp-champ mastery');
          item.append(
            makeChampAvatar(c.championId, c.zhName),
            makeEl('span', '', `${c.zhName} ${fmtMastery(c.masteryPoints)}`),
          );
          champs.appendChild(item);
        }
        mainCol.appendChild(champs);
      }

      const actions = makeEl('div', 'rp-actions');
      const mkAct = (label, activeCls, isActive, ariaLabel, payload) => {
        const b = makeEl('button', `rp-act${isActive ? ` ${activeCls}` : ''}`, label);
        b.type = 'button';
        b.ariaPressed = String(isActive);
        b.ariaLabel = ariaLabel;
        b.disabled = appState.roleProfileSaving;
        b.onclick = () => void updateRolePreference(payload);
        return b;
      };
      actions.append(
        mkAct('主位', 'active-primary', prefs.primaryRole === r.role, `设${r.roleLabel}为主位置`, { action: 'setPrimary', role: r.role }),
        mkAct('副位', 'active-secondary', prefs.secondaryRole === r.role, `设${r.roleLabel}为副位置`, { action: 'setSecondary', role: r.role }),
        mkAct('锁定', 'active-lock', isLocked, `${isLocked ? '取消锁定' : '锁定'}${r.roleLabel}`, { action: 'toggleLock', role: r.role }),
        mkAct('排除', 'active-exclude', isExcluded, `${isExcluded ? '取消排除' : '排除'}${r.roleLabel}`, { action: 'toggleExclude', role: r.role }),
      );

      row.append(roleCol, mainCol, actions);
      return row;
    }),
  );
}

function renderSquadSection(squad) {
  const summaryEl = el('squadSummaryText');
  const noticeEl = el('squadTrustNotice');
  const peersEl = el('squadPeersList');
  const planEl = el('squadLobbyPlanBox');
  const cfgHintEl = el('squadConfigHint');
  const swapEl = el('bpSwapBanner');
  const trioEl = el('trioDraftPanel');
  if (!summaryEl || !peersEl || !planEl) return;

  if (!squad) {
    summaryEl.textContent = '未开启同步（仅本机独立计算）';
    noticeEl.classList.add('hidden');
    peersEl.replaceChildren();
    planEl.classList.add('hidden');
    if (swapEl) swapEl.classList.add('hidden');
    if (trioEl) trioEl.classList.add('hidden');
    return;
  }

  const cfg = squad.config || {};
  if (!appState.squadFormLoaded) {
    appState.squadFormLoaded = true;
    if (el('squadEnabledChk')) el('squadEnabledChk').checked = Boolean(cfg.enabled);
    if (el('squadRelayUrlInput')) el('squadRelayUrlInput').value = cfg.relayUrl || '';
    if (el('squadLabelInput')) el('squadLabelInput').value = cfg.displayLabel || '';
  }

  if (cfgHintEl) {
    cfgHintEl.textContent = !cfg.enabled
      ? '同步已关闭'
      : !cfg.relayUrl
        ? '请先填写中继地址'
        : squad.connection?.connected
          ? '已连接中继'
          : squad.connection?.error
            ? `连接异常：${squad.connection.error}`
            : '等待进入房间或连接中...';
  }

  const tg = squad.trustGraph || {};
  if (!cfg.enabled) {
    summaryEl.textContent = '未开启同步（仅本机独立计算）';
  } else if (!cfg.relayUrl) {
    summaryEl.textContent = '已开启同步，请在联机设置中填写盲中继地址';
  } else if (!squad.room?.hasRoom) {
    summaryEl.textContent = '等待进入开黑房间后自动发现队友';
  } else if (squad.unifiedTeamPlanEnabled) {
    summaryEl.textContent = `三人已全员互信 · 统一方案 v${squad.teamPlan?.planVersion ?? 1}`;
  } else {
    summaryEl.textContent = `同房中继${squad.connection?.connected ? '已连接' : '连接中'} · 已互信 ${squad.self?.trustedCount ?? 0} 位`;
  }

  // 提醒未互信组合、版本不兼容或旧方案失效
  const notices = [];
  if (squad.incompatiblePeers?.length > 0) {
    notices.push(`检测到不兼容协议版本（v${squad.incompatiblePeers[0].protocolVersion}），已忽略且不影响本地选人`);
  }
  if (squad.teamPlan?.stale) {
    notices.push(`旧团队方案已失效（${squad.teamPlan.invalidatedReason || '状态变化'}），恢复后自动重新核对`);
  } else if (cfg.enabled && tg.missingTrustPairs?.length > 0) {
    const names = tg.missingTrustPairs.map((m) => m.label).join('、');
    notices.push(`尚未完成全员互信（待确认：${names}），当前各自保留个人推荐`);
  }
  if (notices.length > 0) {
    noticeEl.textContent = notices.join(' · ');
    noticeEl.className = `squad-notice${squad.teamPlan?.stale ? ' stale' : ''}`;
  } else {
    noticeEl.classList.add('hidden');
  }

  // 成员列表与配对操作（仅变化时重建）
  const peerSig = JSON.stringify({ peers: squad.peers, saving: appState.squadSaving });
  if (peersEl.dataset.sig !== peerSig) {
    peersEl.dataset.sig = peerSig;
    const statusMap = {
      discovered: '待核对配对码',
      trusted: '已互信',
      rejected: '已拒绝',
      mismatch: '身份变更已停传',
      wrong_room: '不在本机房间',
    };
    peersEl.replaceChildren(
      ...(squad.peers || []).map((p) => {
        const row = makeEl('div', 'squad-peer-row');
        const meta = makeEl('div', 'squad-peer-meta');
        const title = makeEl('div', 'squad-peer-title', `${p.displayLabel}`);
        title.appendChild(makeEl('span', `rp-badge${p.status === 'trusted' ? ' primary' : p.status === 'mismatch' || p.status === 'wrong_room' ? ' excluded' : ''}`, statusMap[p.status] || p.status));
        if (p.pairingCode) title.appendChild(makeEl('span', 'squad-code', p.pairingCode));
        meta.appendChild(title);
        const subText = p.reason
          ? p.status === 'mismatch' && p.pairingCode
            ? `${p.reason} · 请先与对方核对新配对码 ${p.pairingCode}`
            : p.reason
          : p.status === 'trusted'
            ? p.hasSummary
              ? `已同步摘要 · ${p.summaryGames ?? 0} 局排位${p.primaryRole != null ? ` · 主${ROLE_NAMES[p.primaryRole]}` : ''}`
              : '已互信，等待对方分析摘要'
            : p.localConfirmed
              ? '你已确认，等待对方核对配对码'
              : p.remoteConfirmed
                ? '对方已确认，请核对后点击确认配对'
                : `设备 ${p.deviceIdShort}`;
        meta.appendChild(makeEl('div', 'panel-sub', subText));

        const actions = makeEl('div', 'squad-peer-actions');
        const mkBtn = (text, cls, fn, disabled = false) => {
          const b = makeEl('button', `btn small ${cls}`, text);
          b.type = 'button';
          b.disabled = appState.squadSaving || disabled;
          b.onclick = fn;
          return b;
        };
        if (p.status === 'discovered') {
          actions.append(
            mkBtn('确认配对', 'primary', () => void squadPairAction('confirm', p.accountId, p.pairingCode || ''), !p.pairingCode),
            mkBtn('拒绝', '', () => void squadPairAction('reject', p.accountId)),
          );
        } else if (p.status === 'trusted') {
          actions.append(mkBtn('解除信任', 'danger', () => void squadPairAction('revoke', p.accountId)));
        } else if (p.status === 'rejected' || p.status === 'mismatch') {
          actions.append(
            mkBtn(
              p.status === 'mismatch' ? '核对新码并确认' : '重新确认',
              '',
              () => void squadPairAction('confirm', p.accountId, p.pairingCode || ''),
              !p.pairingCode,
            ),
          );
        }
        row.append(meta, actions);
        return row;
      }),
    );
  }

  // 大厅统一团队方案
  const lobbyPlan = squad.teamPlan?.lobbyPlan;
  if (lobbyPlan?.assignment) {
    planEl.classList.remove('hidden');
    planEl.classList.toggle('stale', Boolean(squad.teamPlan?.stale));
    const planSig = JSON.stringify({ planVersion: squad.teamPlan.planVersion, stale: squad.teamPlan.stale, lobbyPlan });
    if (planEl.dataset.sig !== planSig) {
      planEl.dataset.sig = planSig;
      const head = makeEl('div', 'squad-plan-head');
      head.append(
        makeEl('span', '', `团队分路方案（${lobbyPlan.assignment.triadLabel}）`),
        makeEl('span', '', `v${squad.teamPlan.planVersion}${squad.teamPlan.stale ? ' · 已失效' : ''}`),
      );
      const slots = makeEl('div', 'squad-plan-slots');
      for (const sl of lobbyPlan.assignment.slots || []) {
        slots.appendChild(makeEl('span', '', `${sl.roleLabel}：${sl.label}${sl.sampleNote ? ` (${sl.sampleNote})` : ''}`));
      }
      planEl.replaceChildren(head, slots, makeEl('p', 'squad-plan-note', lobbyPlan.message || ''));
      if (lobbyPlan.swapSuggested && lobbyPlan.alternativeSwap) {
        const alt = lobbyPlan.alternativeSwap;
        planEl.appendChild(
          makeEl(
            'p',
            'squad-plan-note',
            `可选换位：${alt.pairs.join('；')} · 收益：${alt.benefits.join('、') || '综合提升'}${alt.costs.length ? ` · 代价：${alt.costs.join('、')}` : ''}`,
          ),
        );
      }
    }
  } else {
    planEl.classList.add('hidden');
    planEl.dataset.sig = '';
  }

  // 选人界面 BP 换位提示
  if (swapEl) {
    const bpSwap = squad.teamPlan?.bpSwap;
    const showSwap =
      appState.mode === 'live' &&
      appState.liveChampSelect?.inChampSelect &&
      !appState.liveChampSelect?.benchEnabled &&
      squad.unifiedTeamPlanEnabled &&
      bpSwap &&
      (bpSwap.needsRoleConfirmation || bpSwap.swapSuggested);
    if (!showSwap) {
      swapEl.classList.add('hidden');
      swapEl.dataset.sig = '';
    } else {
      swapEl.classList.remove('hidden');
      swapEl.classList.toggle('warn', Boolean(bpSwap.needsRoleConfirmation));
      const swapSig = JSON.stringify(bpSwap);
      if (swapEl.dataset.sig !== swapSig) {
        swapEl.dataset.sig = swapSig;
        if (bpSwap.needsRoleConfirmation) {
          swapEl.replaceChildren(
            makeEl('div', 'bp-swap-head', '实际分路待确认'),
            makeEl('p', 'bp-swap-detail', bpSwap.message),
          );
        } else if (bpSwap.suggestedSwap) {
          const s = bpSwap.suggestedSwap;
          const head = makeEl('div', 'bp-swap-head');
          const btn = makeEl('button', 'btn small', '暂不换位');
          btn.type = 'button';
          btn.onclick = () => void declineBpSwapAction(s.proposalKey);
          head.append(makeEl('strong', '', `建议内部换位（+${s.netGain}）`), btn);
          const detail = [
            s.pairs.join('；'),
            s.benefits.length ? `收益：${s.benefits.join('、')}` : '',
            s.costs.length ? `代价：${s.costs.join('、')}` : '',
          ]
            .filter(Boolean)
            .join(' · ');
          swapEl.replaceChildren(head, makeEl('p', 'bp-swap-detail', detail));
        }
      }
    }
  }

  // 选人界面三人协同英雄推荐与有限跨层卡片（v0.18.0）
  if (trioEl) {
    renderTrioDraftPanel(trioEl, squad);
  }
}

function renderTrioDraftPanel(trioEl, squad) {
  const td = squad?.teamPlan?.trioDraft;
  const showTrio =
    appState.mode === 'live' &&
    appState.liveChampSelect?.inChampSelect &&
    !appState.liveChampSelect?.benchEnabled &&
    squad?.unifiedTeamPlanEnabled &&
    td &&
    (td.status === 'ready' || td.status === 'complete' || td.status === 'waiting_roles');
  if (!showTrio) {
    trioEl.classList.add('hidden');
    trioEl.dataset.sig = '';
    return;
  }
  trioEl.classList.remove('hidden');
  const sig = JSON.stringify({ planVersion: squad.teamPlan.planVersion, td });
  if (trioEl.dataset.sig === sig) return;
  trioEl.dataset.sig = sig;

  if (td.status === 'waiting_roles') {
    const head = makeEl('div', 'trio-head');
    head.append(makeEl('span', 'trio-title', '三人协同推荐'), makeEl('span', 'trio-meta', `v${squad.teamPlan.planVersion}`));
    trioEl.replaceChildren(head, makeEl('p', 'trio-alts', td.message || '等待确认三人实际分路'));
    return;
  }

  const head = makeEl('div', 'trio-head');
  const modeText = td.turnMode === 'simultaneous_pair'
    ? '双人同轮'
    : td.turnMode === 'complete'
      ? '已全锁'
      : '单人出手';
  head.append(
    makeEl('span', 'trio-title', `三人协同 · ${td.triad?.label || '联动'} · ${modeText}`),
    makeEl('span', 'trio-meta', `v${squad.teamPlan.planVersion}`),
  );
  const children = [head];

  if (td.executionPlan?.oneLiner) {
    children.push(makeEl('div', 'trio-exec-line', td.executionPlan.oneLiner));
  }

  const makePickCard = (roleLabel, memberLabel, pick) => {
    const card = makeEl('div', 'trio-pick-card');
    const top = makeEl('div', 'trio-pick-top');
    const info = makeEl('div', 'trio-pick-info');
    info.appendChild(makeEl('div', 'trio-pick-label', `${roleLabel} · ${memberLabel}`));
    const nameRow = makeEl('div', 'trio-pick-name', pick.zhName);
    nameRow.appendChild(makeEl('span', `trio-tier-tag ${pick.tier === 1 ? 't1' : pick.tier === 2 ? 't2' : ''}`, pick.tierLabel || `T${pick.tier}`));
    if (pick.damageFillTag) nameRow.appendChild(makeEl('span', 'trio-tier-tag', pick.damageFillTag));
    info.appendChild(nameRow);
    top.append(makeChampAvatar(pick.championKey, pick.zhName, true), info);
    card.appendChild(top);
    const subParts = [`纯阵容 ${pick.draftOnlyWinrate.toFixed(1)}%`];
    if (pick.personalSummary && pick.personalSummary !== '熟练度未知') subParts.push(`个人 ${pick.personalSummary}`);
    card.appendChild(makeEl('div', 'trio-pick-sub', subParts.join(' · ')));
    if (pick.trioSummary) card.appendChild(makeEl('div', 'trio-pick-sub', pick.trioSummary));
    return card;
  };

  if (td.turnMode === 'solo' && td.primary) {
    const seat = td.activeSeats?.[0];
    const grid = makeEl('div', 'trio-pick-grid');
    grid.appendChild(makePickCard(seat?.roleLabel || '当前位', seat?.label || '', td.primary));
    children.push(grid);
    if (td.crossTierPromotion?.promoted) {
      const cp = td.crossTierPromotion;
      children.push(
        makeEl(
          'div',
          'trio-cross-badge',
          `有限跨层 ${cp.originalTierLabel} → #1（挑战 ${cp.challengedT1ZhName}）· ${cp.reason}`,
        ),
      );
    }
    if (td.alternatives?.length > 0) {
      const altText = td.alternatives
        .map((a) => `${a.tierLabel} ${a.zhName}(${a.draftOnlyWinrate.toFixed(1)}%)`)
        .join(' / ');
      children.push(makeEl('div', 'trio-alts', `备选：${altText}`));
    }
  } else if (td.turnMode === 'simultaneous_pair' && td.simultaneousPair?.sides?.length === 2) {
    const grid = makeEl('div', 'trio-pick-grid');
    for (const side of td.simultaneousPair.sides) {
      if (side.pick) grid.appendChild(makePickCard(side.roleLabel, side.label, side.pick));
    }
    children.push(grid);
    if (td.crossTierPromotion?.promoted) {
      const cp = td.crossTierPromotion;
      children.push(
        makeEl(
          'div',
          'trio-cross-badge',
          `双人有限跨层 ${cp.originalTierLabel} → #1 · ${cp.reason}`,
        ),
      );
    } else if (td.simultaneousPair.combinations?.length > 0) {
      const topCombo = td.simultaneousPair.combinations[0];
      children.push(
        makeEl(
          'div',
          'trio-alts',
          `推荐联动：${topCombo.tierLabel} ${topCombo.left.zhName} + ${topCombo.right.zhName}（协同 ${fmtSigned(topCombo.synergy, 1)} Elo · ${topCombo.games}局）`,
        ),
      );
    }
  } else if (td.turnMode === 'complete' && td.lockedPicks?.length > 0) {
    const lockedLine = td.lockedPicks.map((p) => `${p.roleLabel}${p.championZhName}`).join(' · ');
    children.push(makeEl('div', 'trio-alts', `三人已锁：${lockedLine}`));
  }

  trioEl.replaceChildren(...children);
}

async function squadPairAction(action, peerAccountId, pairingCode = '') {
  if (appState.squadSaving) return;
  appState.squadSaving = true;
  renderSquadSection(appState.squad);
  try {
    const res = await fetch('/api/squad/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, peerAccountId, pairingCode }),
    });
    const data = await res.json();
    if (data?.squad) appState.squad = data.squad;
  } finally {
    appState.squadSaving = false;
    renderSquadSection(appState.squad);
  }
}

async function declineBpSwapAction(proposalKey) {
  const res = await fetch('/api/squad/bp-swap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'decline', proposalKey }),
  });
  const data = await res.json();
  if (data?.squad) {
    appState.squad = data.squad;
    renderSquadSection(appState.squad);
  }
}

async function saveSquadSettings() {
  const enabled = Boolean(el('squadEnabledChk')?.checked);
  const relayUrl = String(el('squadRelayUrlInput')?.value || '').trim();
  const displayLabel = String(el('squadLabelInput')?.value || '').trim();
  const res = await fetch('/api/squad/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled, relayUrl, displayLabel }),
  });
  const data = await res.json();
  if (data?.squad) {
    appState.squad = data.squad;
    renderSquadSection(appState.squad);
  }
}

function renderTrialSection(trial) {
  const sumEl = el('trialSummaryText');
  const pendingEl = el('trialPendingBox');
  const gridEl = el('trialTriadGrid');
  const recentEl = el('trialRecentList');
  if (!sumEl || !pendingEl || !gridEl || !recentEl) return;

  const rep = trial?.report;
  const ov = rep?.overall;
  if (!ov || ov.totalTrials === 0) {
    sumEl.textContent = '尚无三排试用记录（进入三排选人后自动对比新旧榜）';
    pendingEl.classList.add('hidden');
    gridEl.replaceChildren();
    recentEl.replaceChildren();
    return;
  }

  const hintText = rep.parameterHints?.[0] ? ` · ${rep.parameterHints[0]}` : '';
  sumEl.textContent = `已记录 ${ov.totalTrials} 局 · 已复核 ${ov.reviewedTrials} 局${hintText}`;

  // 本局待复核快标表单
  const pending = trial?.pendingTrial;
  if (pending) {
    if (appState.trialForm.trialId !== pending.trialId) {
      appState.trialForm = {
        trialId: pending.trialId,
        early10m: 'unknown',
        overperform: 'unknown',
        notAdoptedReason: pending.lockCheck?.autoNotAdoptedReason || '',
        issues: [...(pending.autoIssues || [])],
      };
    }
    pendingEl.classList.remove('hidden');
    const formSig = JSON.stringify({ pending, form: appState.trialForm, saving: appState.trialSaving });
    if (pendingEl.dataset.sig !== formSig) {
      pendingEl.dataset.sig = formSig;
      const head = makeEl('div', 'trial-pending-head');
      const oldTxt = pending.legacyTop1 ? `旧榜 ${pending.legacyTop1.zhName}` : '旧榜 --';
      const newTxt = pending.trioPrimary ? `新榜 ${pending.trioPrimary.tierLabel || ''} ${pending.trioPrimary.zhName}` : '新榜 双人/全锁';
      head.append(
        makeEl('strong', '', `赛后快标 · ${pending.triadLabel || '三人局'}（${oldTxt} vs ${newTxt}）`),
        makeEl('span', 'panel-sub', '缺少时间线数据时请按体感标记前10分钟'),
      );

      const mkChipRow = (label, options, selectedVal, isMulti, cls, onPick) => {
        const row = makeEl('div', 'trial-form-row');
        row.appendChild(makeEl('span', 'trial-form-label', label));
        const grp = makeEl('div', 'trial-chip-group');
        for (const [val, text] of options) {
          const active = isMulti ? selectedVal.includes(val) : selectedVal === val;
          const btn = makeEl('button', `trial-chip${cls ? ` ${cls}` : ''}${active ? ' active' : ''}`, text);
          btn.type = 'button';
          btn.onclick = () => onPick(val);
          grp.appendChild(btn);
        }
        row.appendChild(grp);
        return row;
      };

      const rows = [
        head,
        mkChipRow(
          '前10分联动',
          [['yes', '有可执行机会'], ['partial', '部分出现'], ['no', '没有'], ['unknown', '不确定']],
          appState.trialForm.early10m,
          false,
          '',
          (v) => { appState.trialForm.early10m = v; renderTrialSection(appState.trial); },
        ),
        mkChipRow(
          '需超常发挥',
          [['no_normal', '正常发挥即可'], ['somewhat', '略需发力'], ['yes_hard_carry', '必须超常'], ['unknown', '不确定']],
          appState.trialForm.overperform,
          false,
          '',
          (v) => { appState.trialForm.overperform = v; renderTrialSection(appState.trial); },
        ),
        mkChipRow(
          '未采纳原因',
          [
            ['', '无/已采纳'],
            ['banned_or_stolen', '被禁/被抢'],
            ['not_confident', '不敢选'],
            ['countered_by_enemy', '怕被克制'],
            ['teammate_plan_changed', '队友临时换'],
            ['swap_rejected', '不想换位'],
            ['too_late_to_react', '来不及反应'],
          ],
          appState.trialForm.notAdoptedReason,
          false,
          '',
          (v) => { appState.trialForm.notAdoptedReason = v; renderTrialSection(appState.trial); },
        ),
        mkChipRow(
          '反例标记',
          [
            ['sync_mismatch', '同步不一致'],
            ['invalid_swap', '无效换位'],
            ['bad_cross_tier', '跨层误判'],
            ['too_late_to_execute', '来不及执行'],
          ],
          appState.trialForm.issues,
          true,
          'issue',
          (v) => {
            const arr = appState.trialForm.issues;
            const i = arr.indexOf(v);
            if (i >= 0) arr.splice(i, 1);
            else arr.push(v);
            renderTrialSection(appState.trial);
          },
        ),
      ];
      const submitRow = makeEl('div', 'trial-form-row');
      const submitBtn = makeEl('button', 'btn small primary', appState.trialSaving ? '提交中...' : '提交本局复核');
      submitBtn.type = 'button';
      submitBtn.disabled = appState.trialSaving;
      submitBtn.onclick = () => void submitTrialFeedback(pending);
      submitRow.appendChild(submitBtn);
      rows.push(submitRow);
      pendingEl.replaceChildren(...rows);
    }
  } else {
    pendingEl.classList.add('hidden');
    pendingEl.dataset.sig = '';
  }

  // 三套核心组合校准卡片
  const gridSig = JSON.stringify(rep.byTriad);
  if (gridEl.dataset.sig !== gridSig) {
    gridEl.dataset.sig = gridSig;
    const triadIds = ['top_jg_mid', 'jg_bot_sup', 'mid_bot_sup'];
    gridEl.replaceChildren(
      ...triadIds.map((id) => {
        const g = rep.byTriad?.[id];
        if (!g) return makeEl('div', 'trial-triad-card');
        const card = makeEl('div', 'trial-triad-card');
        const h = makeEl('div', 'trial-triad-head');
        h.append(makeEl('span', '', g.label), makeEl('span', `trial-verdict ${g.verdict}`, g.verdictLabel));
        const adoptTxt = g.adoptionRate !== null ? `${Math.round(g.adoptionRate * 100)}%` : '--';
        const earlyTxt = g.early10mActionableRate !== null ? `${Math.round(g.early10mActionableRate * 100)}%` : '待标记';
        const ce = g.counterexamples;
        const issueSum = ce.sync_mismatch.count + ce.invalid_swap.count + ce.bad_cross_tier.count + ce.too_late_to_execute.count;
        const wrTxt = g.auxiliaryWinrate?.winratePct !== null
          ? `${g.auxiliaryWinrate.winratePct}%（${g.auxiliaryWinrate.wins}/${g.auxiliaryWinrate.games}，辅助）`
          : '暂无';
        card.append(
          h,
          makeEl('div', 'trial-stat-line', `样本 ${g.totalTrials} 局 · 已复核 ${g.reviewedTrials} 局`),
          makeEl('div', 'trial-stat-line', `采纳率 ${adoptTxt} · 前10分联动 ${earlyTxt}`),
          makeEl('div', 'trial-stat-line', `反例 ${issueSum}（同步${ce.sync_mismatch.count}/换位${ce.invalid_swap.count}/跨层${ce.bad_cross_tier.count}/太晚${ce.too_late_to_execute.count}）`),
          makeEl('div', 'trial-stat-line', `胜率观察：${wrTxt}`),
        );
        return card;
      }),
    );
  }

  // 近期试用与反例记录
  const recent = trial?.recentTrials || [];
  const recSig = JSON.stringify(recent);
  if (recentEl.dataset.sig !== recSig) {
    recentEl.dataset.sig = recSig;
    recentEl.replaceChildren(
      ...recent.slice(0, 6).map((t) => {
        const row = makeEl('div', 'trial-case-row');
        const oldName = t.legacyTop1?.zhName || '--';
        const newName = t.trioPrimary?.zhName || '双人/全锁';
        const adoptMap = { primary: '采纳首选', alternative: '采纳备选', not_adopted: '未采纳' };
        const adoptLabel = adoptMap[t.lockCheck?.adopted] || '待锁定';
        const left = makeEl('span', '');
        left.append(makeEl('strong', '', `${t.triadLabel || '三人'} `), document.createTextNode(`${oldName} → ${newName} · ${adoptLabel}${t.crossTierPromoted ? ' · 跨层' : ''}`));
        const right = makeEl('span', t.autoIssues?.length > 0 ? 'trial-case-warn' : '', t.autoIssues?.length > 0 ? `反例:${t.autoIssues.join(',')}` : `${t.feedbackCount || 0}人已标`);
        row.append(left, right);
        return row;
      }),
    );
  }
}

async function submitTrialFeedback(pending) {
  if (appState.trialSaving || !pending?.trialId) return;
  appState.trialSaving = true;
  renderTrialSection(appState.trial);
  try {
    const res = await fetch('/api/trial/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trialId: pending.trialId,
        early10mOpportunity: appState.trialForm.early10m,
        neededOverperform: appState.trialForm.overperform,
        notAdoptedReason: appState.trialForm.notAdoptedReason || null,
        issueTags: appState.trialForm.issues,
        observedPlanVersion: pending.planVersion ?? null,
        observedPlanDigest: pending.inputsDigest ?? null,
      }),
    });
    const data = await res.json();
    if (data?.ok) {
      appState.trial = { pendingTrial: data.pendingTrial, recentTrials: data.recentTrials, report: data.report };
    }
  } finally {
    appState.trialSaving = false;
    renderTrialSection(appState.trial);
  }
}

function buildRunePagePayload(rune, champName, roleLabel) {
  if (!rune || !rune.primaryPage?.id || !rune.secondaryPage?.id) return null;
  const ids = [
    ...(rune.primaryRunes || []).slice(0, 4).map((r) => Number(r.id)),
    ...(rune.secondaryRunes || []).slice(0, 2).map((r) => Number(r.id)),
    ...(rune.statMods || []).slice(0, 3).map((r) => Number(r.id)),
  ];
  if (ids.length !== 9 || ids.some((id) => !Number.isInteger(id) || id <= 0)) return null;
  const label = [champName, roleLabel].filter(Boolean).join(' ');
  return {
    name: label || '推荐符文',
    primaryStyleId: Number(rune.primaryPage.id),
    subStyleId: Number(rune.secondaryPage.id),
    selectedPerkIds: ids,
  };
}

function createApplyRuneButton(rune, champName, roleLabel) {
  const btn = document.createElement('button');
  btn.className = 'btn small primary apply-rune';
  btn.textContent = '一键配符文';
  btn.title = '写入客户端 RiftDraft 专用符文页并设为当前页（不破坏官方预设页）';
  btn.onclick = async () => {
    const payload = buildRunePagePayload(rune, champName, roleLabel);
    if (!payload) {
      btn.className = 'btn small primary apply-rune err';
      btn.textContent = '符文数据不全';
      return;
    }
    btn.disabled = true;
    btn.className = 'btn small primary apply-rune';
    btn.textContent = '写入中...';
    try {
      const res = await fetch('/api/apply-runes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        btn.className = 'btn small primary apply-rune ok';
        btn.textContent = '已应用 ✓';
        btn.title = `已写入并切换至「${data.pageName}」`;
      } else {
        btn.className = 'btn small primary apply-rune err';
        btn.textContent = '应用失败';
        btn.title = data?.error || `HTTP ${res.status}`;
      }
    } catch (err) {
      btn.className = 'btn small primary apply-rune err';
      btn.textContent = '请求失败';
      btn.title = err?.message || '网络错误';
    } finally {
      btn.disabled = false;
      setTimeout(() => {
        if (btn.isConnected && btn.textContent !== '写入中...') {
          btn.className = 'btn small primary apply-rune';
          btn.textContent = '一键配符文';
        }
      }, 2800);
    }
  };
  return btn;
}

function renderUpdateNotice(updater, upgradedToNewVer = false) {
  const notice = el('updateNotice');
  if (!notice) return;
  const modal = el('updateModal');
  const modalOpen = Boolean(modal && !modal.classList.contains('hidden'));
  const titleEl = el('updNoticeTitle');
  const bodyEl = el('updNoticeBody');
  const dismissBtn = el('updNoticeDismissBtn');
  const detailBtn = el('updNoticeDetailBtn');
  const installBtn = el('updNoticeInstallBtn');

  if (upgradedToNewVer) {
    notice.classList.toggle('hidden', false);
    notice.classList.toggle('info', true);
    if (titleEl) titleEl.textContent = `已自动更新至 v${updater.currentVersion}`;
    if (bodyEl) bodyEl.textContent = '更新完成，正在刷新界面...';
    if (dismissBtn) dismissBtn.classList.toggle('hidden', true);
    if (detailBtn) detailBtn.classList.toggle('hidden', true);
    if (installBtn) installBtn.classList.toggle('hidden', true);
    return;
  }

  if (updater?.installing && updater?.autoInstalling && !modalOpen) {
    notice.classList.toggle('hidden', false);
    notice.classList.toggle('info', true);
    if (titleEl) titleEl.textContent = `正在自动更新 v${updater.latestVersion || ''}`.trim();
    if (bodyEl) bodyEl.textContent = updater.progress || '后台下载与校验中，完成后将自动重启...';
    if (dismissBtn) dismissBtn.classList.toggle('hidden', true);
    if (detailBtn) detailBtn.classList.toggle('hidden', false);
    if (installBtn) installBtn.classList.toggle('hidden', true);
    return;
  }

  const shouldShow = Boolean(
    updater &&
      updater.hasUpdate &&
      updater.latestVersion &&
      !updater.installing &&
      !updater.deferredForChampSelect &&
      !modalOpen &&
      appState.dismissedUpdateVersion !== updater.latestVersion,
  );
  notice.classList.toggle('info', false);
  notice.classList.toggle('hidden', !shouldShow);
  if (!shouldShow) return;

  if (dismissBtn) dismissBtn.classList.toggle('hidden', false);
  if (detailBtn) detailBtn.classList.toggle('hidden', false);
  if (installBtn) installBtn.classList.toggle('hidden', false);
  if (titleEl) titleEl.textContent = `发现新版本 v${updater.latestVersion}`;
  if (bodyEl) {
    const verLine = `当前 v${updater.currentVersion || '--'} → 最新 v${updater.latestVersion}`;
    const firstNoteLine = String(updater.notes || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    const noteLine = firstNoteLine
      ? firstNoteLine.length > 80
        ? `${firstNoteLine.slice(0, 80)}...`
        : firstNoteLine
      : updater.autoUpdate && updater.canAutoUpdate !== false
        ? '点击「下载并更新」可立即开始校验并覆盖重启。'
        : '下载与安装需手动确认，不会自动下载。';
    bodyEl.textContent = `${verLine}\n${noteLine}`;
  }
}

function renderUpdaterStatus(updater) {
  if (!updater) return;
  if (!appState.initialAppVersion && updater.currentVersion) {
    appState.initialAppVersion = updater.currentVersion;
  }
  if (updater.installing) {
    appState.upgradingFromVersion =
      appState.upgradingFromVersion || updater.currentVersion || appState.initialAppVersion;
  } else if (updater.lastError) {
    appState.upgradingFromVersion = null;
  }
  const upgradedToNewVer = Boolean(
    appState.initialAppVersion &&
      updater.currentVersion &&
      updater.currentVersion !== appState.initialAppVersion,
  );
  const autoChk = el('autoUpdateChk');
  if (autoChk) {
    autoChk.checked = updater.autoUpdate !== false;
    autoChk.disabled = updater.canAutoUpdate === false;
    autoChk.title =
      updater.canAutoUpdate === false
        ? '当前为开发/便携模式，需手动点击更新'
        : '开启后发现新版本将在大厅/空闲时自动校验并热重启更新；选人中自动延后';
  }
  const topBtn = el('checkUpdateBtn');
  if (topBtn) {
    if (!upgradedToNewVer && updater.installing) {
      topBtn.className = 'btn small has-update';
      topBtn.textContent = '更新中...';
    } else if (!upgradedToNewVer && updater.deferredForChampSelect && updater.hasUpdate && updater.latestVersion) {
      topBtn.className = 'btn small has-update';
      topBtn.textContent = `待更新 v${updater.latestVersion}`;
    } else if (!upgradedToNewVer && updater.hasUpdate && updater.latestVersion) {
      topBtn.className = 'btn small has-update';
      topBtn.textContent = `发现 v${updater.latestVersion}`;
    } else {
      topBtn.className = 'btn small';
      topBtn.textContent = '检查更新';
    }
  }
  const curEl = el('updCurrentVer');
  const latEl = el('updLatestVer');
  const box = el('updStatusBox');
  const instBtn = el('updInstallBtn');
  if (curEl) curEl.textContent = updater.currentVersion ? `v${updater.currentVersion}` : '--';
  if (latEl) {
    latEl.textContent = upgradedToNewVer
      ? `v${updater.latestVersion || updater.currentVersion}`
      : updater.latestVersion
        ? `v${updater.latestVersion}`
        : '--';
  }
  if (instBtn) {
    instBtn.classList.toggle('hidden', upgradedToNewVer || !updater.hasUpdate || updater.installing);
  }
  if (box) {
    if (upgradedToNewVer) {
      box.textContent = `已完成更新并重启至 v${updater.currentVersion}，正在刷新界面...`;
      if (!appState.upgradeReloadScheduled) {
        appState.upgradeReloadScheduled = true;
        setTimeout(() => {
          window.location.reload();
        }, 1200);
      }
    } else if (updater.installing) {
      box.textContent = updater.progress || '正在下载并安装新版本...';
    } else if (updater.checking) {
      box.textContent = '正在通过内置加速通道检查新版本...';
    } else if (updater.deferredForChampSelect && updater.hasUpdate && updater.latestVersion) {
      box.textContent = `发现新版本 v${updater.latestVersion}，当前正在选人/匹配中，结束后将自动静默更新（也可立即手动更新）。`;
    } else if (updater.lastError) {
      box.textContent = `检查/安装出错：${updater.lastError}`;
    } else if (updater.hasUpdate && updater.latestVersion) {
      box.textContent = `发现新版本 v${updater.latestVersion}${updater.fileName ? ` (${updater.fileName})` : ''}\n${updater.notes || '点击「立即更新」即可自动下载、校验并覆盖重启。'}`;
    } else if (updater.latestVersion) {
      box.textContent = `当前已是最新版本 (v${updater.currentVersion})。`;
    } else {
      box.textContent = '点击「重新检查」获取最新版本信息。';
    }
  }
  renderUpdateNotice(updater, upgradedToNewVer);
}

function renderStatus(status) {
  appState.liveStatus = status;
  if (!status) return;

  const lcuPill = el('lcuPill');
  if (status.lcu?.connected) {
    lcuPill.className = 'pill ok';
    const srv = status.lcu.sgpServerId ? status.lcu.sgpServerId.replace('TENCENT_', '') : 'LCU';
    lcuPill.textContent = `已连接 (${srv})`;
  } else {
    lcuPill.className = 'pill warn';
    lcuPill.textContent = status.lcu?.elevatedHint ? '权限受限' : '未连接';
  }

  const partyPill = el('partyPill');
  const party = status.party;
  const hasParty = Boolean(status.lcu?.connected && party?.premadeCount > 0);
  if (partyPill) {
    if (hasParty) {
      const h = party.history;
      partyPill.className = 'pill party';
      partyPill.textContent =
        h && h.games > 0
          ? `开黑 ${party.partySize}人 · 同排 ${h.games}局 ${h.winrate.toFixed(0)}%`
          : `开黑 ${party.partySize}人`;
      if (h?.topPairings?.length > 0) {
        partyPill.title = h.topPairings
          .map((tp) => `${tp.selfZhName} + ${tp.allyZhName} · ${tp.games}局${tp.wins}胜 (${tp.winrate.toFixed(0)}%)`)
          .join('\n');
      } else {
        partyPill.title = '已识别同一房间开黑队友，进选人界面自动开启开黑协同加权';
      }
    } else {
      partyPill.className = 'pill party hidden';
      partyPill.textContent = '';
      partyPill.title = '';
    }
  }

  const sgpPill = el('sgpPill');
  if (status.sgp?.syncing) {
    sgpPill.className = 'pill warn';
    sgpPill.textContent = status.sgp.progress || '同步战绩中...';
  } else if (status.sgp?.totalMatches > 0) {
    sgpPill.className = 'pill ok';
    const srcMap = { sgp: 'SGP', cache: '缓存', lcu: 'LCU' };
    sgpPill.textContent = `战绩 ${status.sgp.totalMatches} 局 (${srcMap[status.sgp.source] || ''})`;
  } else {
    sgpPill.className = 'pill';
    sgpPill.textContent = '战绩 0 局';
  }

  const dsPill = el('dsPill');
  const dsCfg = status.dataSource;
  const cnInfo = dsCfg?.cnStats;
  if (status.dataset?.syncing) {
    dsPill.className = 'pill warn';
    dsPill.textContent = status.dataset.progress || '下载阵容数据中...';
  } else if (dsCfg?.mode === 'hybrid' && cnInfo?.syncing) {
    dsPill.className = 'pill warn';
    dsPill.textContent = `同步${dsCfg.cnTierShortLabel || '国服'}数据中...`;
  } else if (status.dataset?.ready) {
    if (dsCfg?.mode === 'hybrid' && cnInfo?.ready) {
      const cnVer = cnInfo.patchVersion || status.dataset.patchVersion || '';
      const validLanes = typeof cnInfo.validLaneCount === 'number' ? cnInfo.validLaneCount : 5;
      const carried = Array.isArray(cnInfo.carriedOverLanes) ? cnInfo.carriedOverLanes.length : 0;
      const missing = Array.isArray(cnInfo.missingLanes) ? cnInfo.missingLanes : [];
      const statDateNote = cnInfo.statDate ? ` · 日期 ${cnInfo.statDate}` : '';
      const errNote = cnInfo.lastError ? ` · 刷新失败已沿用缓存: ${cnInfo.lastError}` : '';
      if (validLanes < 5) {
        const missingNames = missing.map((r) => ROLE_NAMES[r] || String(r)).join('、');
        dsPill.className = 'pill warn';
        dsPill.textContent = `${dsCfg.cnTierShortLabel || '国服'} · ${validLanes}/5 路`;
        dsPill.title = `国服数据部分分路缺失（缺 ${missingNames || `${5 - validLanes} 路`}），缺失分路暂回退外服 DraftGap，将于 10 分钟内自动补刷${statDateNote}${errNote}`;
      } else {
        dsPill.className = 'pill ok';
        dsPill.textContent = `${dsCfg.cnTierShortLabel || '国服'} ${cnVer} + DG`;
        const carryNote =
          carried > 0 ? ` · ${carried} 路沿用旧缓存，将在 10 分钟内自动补刷` : '';
        dsPill.title = `混合模式：腾讯 101 ${dsCfg.cnTierShortLabel || '国服'}校准基础强度与摇摆分布 + DraftGap ${status.dataset.patchVersion || ''} 完整 5v5 交互矩阵${statDateNote}${carryNote}${errNote}`;
      }
    } else if (dsCfg?.mode === 'hybrid' && !cnInfo?.ready) {
      dsPill.className = 'pill ok';
      dsPill.textContent = `DraftGap ${status.dataset.patchVersion || ''} (国服回退)`;
      dsPill.title = cnInfo?.lastError
        ? `国服 101 数据暂不可用，已回退外服 DraftGap：${cnInfo.lastError}`
        : '国服 101 数据准备中，暂用外服 DraftGap';
    } else if (status.dataset.lastError) {
      dsPill.className = 'pill ok';
      dsPill.textContent = `DraftGap ${status.dataset.patchVersion || ''} (本地缓存 · 未联网更新)`;
      dsPill.title = `后台更新失败，当前继续使用本地缓存：${status.dataset.lastError}`;
    } else if (status.dataset.notice) {
      dsPill.className = 'pill ok';
      dsPill.textContent = `DraftGap ${status.dataset.patchVersion || ''} · ${status.dataset.notice}`;
      dsPill.title = '已检查远端版本与日期';
    } else {
      dsPill.className = 'pill ok';
      dsPill.textContent = `DraftGap ${status.dataset.patchVersion || ''} (${status.dataset.championCount} 英雄)`;
      dsPill.title = '';
    }
    if (status.dataset.patchVersion) {
      el('patchBadge').textContent = status.appVersion
        ? `v${status.appVersion} · ${status.dataset.patchVersion}`
        : status.dataset.patchVersion;
      if (appState.patchVersion !== status.dataset.patchVersion) {
        appState.patchVersion = status.dataset.patchVersion;
        void loadChampions();
      }
    } else if (status.appVersion) {
      el('patchBadge').textContent = `v${status.appVersion}`;
    }
  } else {
    dsPill.className = 'pill warn';
    dsPill.textContent = status.dataset?.lastError ? '阵容数据失败' : '阵容数据准备中';
  }

  const banner = el('banner');
  if (!status.dataset?.ready && status.dataset?.lastError) {
    banner.className = 'banner warn';
    banner.textContent = `阵容数据更新失败：${status.dataset.lastError}`;
  } else if (
    appState.mode === 'live' &&
    appState.liveChampSelect?.inChampSelect &&
    appState.liveChampSelect.benchEnabled
  ) {
    banner.className = 'banner warn';
    banner.textContent = '当前为大乱斗 / 非峡谷 BP 模式，推荐模型仅针对召唤师峡谷排位/征召。';
  } else if (appState.mode === 'live' && status.lcu?.connected && !appState.liveChampSelect?.inChampSelect) {
    if (status.autoAccept?.pending && typeof status.autoAccept.scheduledDelayMs === 'number') {
      banner.className = 'banner warn';
      banner.textContent = `匹配成功！将在 ${(status.autoAccept.scheduledDelayMs / 1000).toFixed(2)} 秒后自动接受对局（手动点击拒绝将自动取消）。`;
    } else if (hasParty) {
      const h = party.history;
      banner.className = 'banner party';
      banner.textContent = '';

      const head = document.createElement('div');
      head.className = 'banner-party-head';
      head.textContent =
        h && h.games > 0
          ? `已识别房间开黑（${party.partySize}人）· 历史同排 ${h.games} 局 ${h.wins} 胜（胜率 ${h.winrate.toFixed(0)}%）· 进选人界面自动开启开黑协同加权`
          : `已识别房间开黑（${party.partySize}人）· 近期排位暂无同排记录 · 进选人界面自动开启语音英雄协同加权`;
      banner.appendChild(head);

      if (h?.topPairings?.length > 0) {
        const combosRow = document.createElement('div');
        combosRow.className = 'banner-party-combos';
        const label = document.createElement('span');
        label.textContent = '拿手组合：';
        combosRow.appendChild(label);
        h.topPairings.slice(0, 3).forEach((tp) => {
          const chip = document.createElement('span');
          chip.className = 'banner-combo-chip';
          chip.textContent = `${tp.selfZhName} + ${tp.allyZhName} · ${tp.games}局${tp.wins}胜 (${tp.winrate.toFixed(0)}%)`;
          combosRow.appendChild(chip);
        });
        banner.appendChild(combosRow);
      }
    } else {
      banner.className = 'banner';
      banner.textContent = '当前在客户端大厅。进入选人界面会自动同步；也可以点右上角「模拟」，先用你的真实战绩试摆阵容。';
    }
  } else if (appState.mode === 'live' && !status.lcu?.connected) {
    banner.className = 'banner';
    banner.textContent = status.lcu?.elevatedHint
      ? '检测到 LOL 客户端正在运行，但无法读取启动参数（可能为管理员启动）。可重启本工具为管理员，或先切到「模拟」。'
      : '尚未检测到 LOL 客户端。你可以打开国服客户端，或先切到「模拟」试摆阵容。';
  } else {
    banner.className = 'banner hidden';
    banner.textContent = '';
  }
  renderStatusSummary(status);
  renderLobbyPanel(status);
  renderUpdaterStatus(status.updater);
}

function renderRoleTabs() {
  for (const btn of document.querySelectorAll('#roleTabs .role-btn')) {
    const active = Number(btn.dataset.role) === (appState.inspectRole ?? appState.myRole);
    btn.classList.toggle('active', active);
    btn.ariaPressed = String(active);
    btn.title = active ? '当前推荐位置' : `查看${ROLE_NAMES[btn.dataset.role]}推荐`;
  }
  el('followTurnBtn').classList.toggle('hidden', appState.inspectRole == null);
}

/** 按分路排成 5 行：分路已知者归位，未知或冲突者依次补入空行 */
function arrangeByLane(entries, getRole) {
  const lanes = [null, null, null, null, null];
  const rest = [];
  entries.forEach((p, idx) => {
    const role = getRole(p);
    if (Number.isInteger(role) && role >= 0 && role <= 4 && !lanes[role]) lanes[role] = { p, idx, placed: true };
    else rest.push({ p, idx, placed: false });
  });
  for (const item of rest) {
    const free = lanes.indexOf(null);
    if (free >= 0) lanes[free] = item;
  }
  return lanes;
}

function createFlexProbs(entries) {
  return entries.map((e, i) => {
    const pct = Math.round(e.prob * 100);
    const pill = makeEl('span', `flex-prob-pill${i === 0 ? ' primary' : ''}`, `${ROLE_NAMES[e.r]} ${pct}%`);
    pill.style.setProperty('--p', `${Math.max(4, Math.min(100, pct))}%`);
    return pill;
  });
}

/** 队友战绩行；同时把大腿 / 风险信号写入 highlights 供局势汇总 */
function createTeammateInfo(tm, roleLabel, highlights) {
  const wrap = makeEl('span', 'slot-teammate');
  const add = (text, cls = '', title = '') => {
    const node = makeEl('span', cls, text);
    if (title) node.title = title;
    wrap.appendChild(node);
  };
  const loaded = tm.status === 'loaded' && tm.games > 0;

  if (loaded) {
    if (tm.tier === 'carry' || tm.isCurrentChampOtp) {
      const reason = tm.tier === 'carry' && tm.isCurrentChampOtp ? '大腿·绝活' : tm.tier === 'carry' ? '大腿' : '绝活';
      highlights.carry.push(`${roleLabel}(${reason})`);
    }
    const risks = [];
    if (tm.isAutofill) risks.push('补位');
    if (tm.isTilted) risks.push('连败上头');
    if (tm.isPracticing) risks.push('练英雄');
    if (tm.tier === 'risk') risks.push('低迷');
    if (risks.length > 0) highlights.risk.push(`${roleLabel}(${risks.slice(0, 2).join('·')})`);
    highlights.loaded += 1;
  }

  const ph = tm.partyHistory;
  if (ph?.games > 0) {
    add(
      `同排 ${ph.games}局 ${ph.winrate.toFixed(0)}%`,
      'tm-party',
      (ph.topPairings || [])
        .map((tp) => `${tp.selfZhName}+${tp.allyZhName} ${tp.games}局${tp.wins}胜 (${tp.winrate.toFixed(0)}%)`)
        .join('\n'),
    );
  }

  const pool = tm.rolePool;
  const hasPool = pool?.champions.length > 0;
  if (hasPool) {
    const poolEl = makeEl('span', 'tm-pool');
    poolEl.title = [
      `${pool.roleLabel}英雄池${pool.reliable ? '' : '（样本少）'}：共同对局 ${pool.sharedGames} 局 + 近期单独对局 ${pool.recentGames} 局（近期权重更高，重复对局只计一次）`,
      ...pool.champions.map((c) => `${c.zhName} ${c.games}局${c.wins}胜`),
    ].join('\n');
    poolEl.ariaLabel = `${pool.roleLabel}英雄池：${pool.champions.slice(0, 3).map((c) => `${c.zhName} ${c.games} 局`).join('，')}`;
    for (const c of pool.champions.slice(0, 3)) {
      const item = makeEl('span', 'pool-item');
      item.append(makeChampAvatar(c.championId, c.zhName), String(c.games));
      poolEl.appendChild(item);
    }
    if (!pool.reliable) poolEl.appendChild(makeEl('span', '', '样本少'));
    wrap.appendChild(poolEl);
  }

  if (tm.status === 'anonymous') add('匿名（隐藏 ID）', 'tm-anon');
  else if (tm.status === 'loading') add('查询战绩中...');
  else if (tm.status === 'unavailable') add('战绩不可用', 'tm-anon');
  else if (tm.status === 'loaded' && tm.games === 0) add('近期无有效对局', 'tm-anon');
  if (!loaded) return wrap;

  const tips = [];
  if (typeof tm.qualityScore === 'number') tips.push(`数据评分 ${tm.qualityScore}/100`);
  if (typeof tm.avgDeaths === 'number') tips.push(`场均死亡 ${tm.avgDeaths.toFixed(1)}`);
  if (typeof tm.avgKp === 'number') tips.push(`参团 ${tm.avgKp.toFixed(0)}%`);
  if (typeof tm.avgDmgPct === 'number') tips.push(`伤害占比 ${tm.avgDmgPct.toFixed(0)}%`);
  add(
    `近${tm.games}场 ${tm.winrate.toFixed(0)}% · KDA ${tm.kda.toFixed(1)}`,
    tm.tier === 'carry' ? 'tm-good' : tm.tier === 'risk' ? 'tm-bad' : '',
    tips.join(' · '),
  );
  if (tm.streak >= 2) add(`${tm.streak}连胜`, 'tm-good');
  else if (tm.streak <= -2) add(`${Math.abs(tm.streak)}连败`, 'tm-bad');
  if (tm.currentChampStats) add(`该英雄${tm.currentChampStats.games}场${tm.currentChampStats.wins}胜`, 'tm-warn');
  if (tm.topChampions?.length && !hasPool) add(tm.topChampions.map((c) => `${c.zhName}(${c.games})`).join(' '));
  return wrap;
}

function createSlot({ champ, tags = [], details = null, state = '', slotKey, onPick, pickLabel }) {
  const slot = makeEl(onPick ? 'button' : 'div', `slot${champ ? '' : ' empty'}${state ? ` ${state}` : ''}`);
  if (onPick) {
    slot.type = 'button';
    slot.dataset.slot = slotKey;
    slot.ariaLabel = `${pickLabel}：${champ ? `${champ.zhName}，点击更换` : '点击选择英雄'}`;
    slot.onclick = onPick;
  }
  slot.appendChild(champ ? createAvatar(champ) : makeEl('span', 'avatar placeholder'));
  const body = makeEl('span', 'slot-body');
  const top = makeEl('span', 'slot-top');
  top.appendChild(makeEl('span', 'slot-name', champ ? champ.zhName : onPick ? '选择英雄' : '未选择'));
  for (const [text, cls, title] of tags) {
    const tag = makeEl('span', `slot-tag ${cls || ''}`, text);
    if (title) tag.title = title;
    top.appendChild(tag);
  }
  body.appendChild(top);
  if (details?.childNodes.length) body.appendChild(details);
  slot.appendChild(body);
  return slot;
}

function renderBoard() {
  const board = getEffectiveBoard();
  const isSim = appState.mode === 'sim';
  el('simRow').classList.toggle('hidden', !isSim);
  const partner = el('partnerRole');
  for (const opt of partner.options) opt.disabled = opt.value === String(appState.myRole);
  if (partner.value === String(appState.myRole)) partner.value = '';
  el('addBanBtn').classList.toggle('hidden', !isSim);

  const inLiveSelect = !isSim && Boolean(appState.liveChampSelect?.inChampSelect);
  const highlights = { carry: [], risk: [], loaded: 0 };
  const allies = arrangeByLane(board.myTeam, (p) => p.role ?? (p.isSelf ? appState.myRole : null));
  const hasSelf = board.myTeam.some((p) => p.isSelf);
  const enemies = arrangeByLane(board.theirTeam, (p) =>
    p.role ?? (p.championId ? appState.predictedEnemyRoles[String(p.championId)] : null),
  );
  // 重建格子后把键盘焦点还给原来的位置
  const focusSlot = document.activeElement?.dataset?.slot;
  const unplacedTag = ['分路未定', '', '暂时无法判断分路，仅为占位显示'];

  document.querySelectorAll('#roleTabs .lane').forEach((lane, laneIdx) => {
    const ally = allies[laneIdx];
    const allyHost = lane.querySelector('.lane-ally');
    allyHost.replaceChildren();
    if (ally) {
      const { p, idx, placed } = ally;
      const isSelf = hasSelf ? Boolean(p.isSelf) : p.role !== null && p.role === appState.myRole;
      const champId = p.championId || p.pickIntent || 0;
      const hovered = !p.locked && champId > 0 && !isSim;
      const roleLabel = p.role !== null && p.role !== undefined ? ROLE_NAMES[p.role] : `#${idx + 1}`;
      const tags = [];
      if (isSelf) tags.push(['我', 'self']);
      else if (p.isPartyMember) tags.push(['开黑', 'party', '同一房间组队开黑队友']);
      if (hovered) tags.push(['预选', '']);
      if (!placed) tags.push(unplacedTag);
      const tm = inLiveSelect && !isSelf && p.cellId !== undefined ? appState.teammatesByCellId?.[p.cellId] : null;
      if (tm?.status === 'loaded' && tm.games > 0) {
        for (const tg of (tm.tags || []).slice(0, 2)) tags.push([tg.label, `tm-badge-${tg.tone || 'info'}`, tg.tip]);
      }
      allyHost.appendChild(
        createSlot({
          champ: champId ? appState.champByKey.get(String(champId)) : null,
          tags,
          details: tm ? createTeammateInfo(tm, roleLabel, highlights) : null,
          state: `${isSelf ? 'self' : ''}${hovered ? ' hovered' : ''}`.trim(),
          slotKey: `ally-${idx}`,
          pickLabel: `我方${roleLabel}`,
          onPick: isSim ? () => openPicker({ type: 'ally', index: idx }, `我方 · ${roleLabel}`) : null,
        }),
      );
    }

    const enemy = enemies[laneIdx];
    const enemyHost = lane.querySelector('.lane-enemy');
    enemyHost.replaceChildren();
    if (enemy) {
      const { p, idx, placed } = enemy;
      const champ = p.championId ? appState.champByKey.get(String(p.championId)) : null;
      const tags = [];
      let details = null;
      if (champ && (p.role === null || p.role === undefined)) {
        const { allEntries, visibleEntries, isFlex } = getFlexRoleEntries(champ.key);
        if (isFlex) {
          const tip = `分路概率加权：${allEntries.map((e) => `${ROLE_NAMES[e.r]} ${Math.round(e.prob * 100)}%`).join(' / ')}`;
          tags.push(['摇摆', 'flex', tip]);
          details = makeEl('span', 'slot-flex-probs');
          details.title = tip;
          details.append(...createFlexProbs(visibleEntries));
        }
      }
      if (champ && !placed) tags.push(unplacedTag);
      enemyHost.appendChild(
        createSlot({
          champ,
          tags,
          details,
          slotKey: `enemy-${idx}`,
          pickLabel: `敌方第 ${idx + 1} 位`,
          onPick: isSim ? () => openPicker({ type: 'enemy', index: idx }, `敌方 · 第 ${idx + 1} 位`) : null,
        }),
      );
    }
  });

  if (focusSlot) document.querySelector(`[data-slot="${focusSlot}"]`)?.focus({ preventScroll: true });

  // 汇总我方可见队友局势（纯辅助决策，不污染预测胜率）
  const outlookEl = el('teamOutlook');
  const { carry, risk, loaded } = highlights;
  if (inLiveSelect && loaded > 0 && (carry.length > 0 || risk.length > 0)) {
    const [tone, advice] =
      risk.length === 0
        ? ['good', '可偏功能或保核配合']
        : carry.length === 0
          ? ['warn', '建议选能独立带节奏或兜底的英雄']
          : ['neutral', '建议围绕大腿打，防风险路崩盘'];
    outlookEl.className = `team-outlook ${tone}`;
    outlookEl.replaceChildren(
      makeEl('strong', '', advice),
      makeEl('span', '', [carry.join(' · '), risk.join(' · ')].filter(Boolean).join(' | ')),
    );
  } else {
    outlookEl.className = 'team-outlook hidden';
    outlookEl.textContent = '';
  }

  // Bans
  const bansWrap = el('bansList');
  bansWrap.replaceChildren();
  if (!board.bans?.length) {
    bansWrap.appendChild(makeEl('span', 'panel-sub', '暂无'));
    return;
  }
  board.bans.forEach((bid, idx) => {
    const zhName = appState.champByKey.get(String(bid))?.zhName || String(bid);
    const chip = makeEl(isSim ? 'button' : 'span', 'ban-chip');
    chip.title = isSim ? `移除禁用：${zhName}` : zhName;
    if (isSim) {
      chip.type = 'button';
      chip.ariaLabel = chip.title;
      chip.onclick = () => {
        appState.sim.bans.splice(idx, 1);
        renderBoard();
        void fetchRecommendations();
      };
    } else {
      chip.role = 'img';
      chip.ariaLabel = zhName;
    }
    chip.appendChild(makeChampAvatar(bid, zhName));
    bansWrap.appendChild(chip);
  });
}

function renderDamageBar(teamDamage) {
  const adBar = el('dmgAdBar');
  const apBar = el('dmgApBar');
  const trueBar = el('dmgTrueBar');
  const textEl = el('damageText');
  const warnEl = el('damageWarn');

  if (!teamDamage || teamDamage.total <= 0) {
    adBar.style.width = '0%';
    apBar.style.width = '0%';
    trueBar.style.width = '0%';
    textEl.textContent = '尚无已选英雄';
    warnEl.classList.add('hidden');
    warnEl.textContent = '';
    return;
  }

  adBar.style.width = `${teamDamage.physicalPct}%`;
  apBar.style.width = `${teamDamage.magicPct}%`;
  trueBar.style.width = `${teamDamage.truePct}%`;
  textEl.textContent = `物理 ${teamDamage.physicalPct.toFixed(0)}% · 魔法 ${teamDamage.magicPct.toFixed(0)}% · 真伤 ${teamDamage.truePct.toFixed(0)}%`;

  if (teamDamage.imbalance === 'need_ap') {
    warnEl.classList.remove('hidden');
    warnEl.textContent = '偏菜刀队 · 建议补 AP';
  } else if (teamDamage.imbalance === 'need_ad') {
    warnEl.classList.remove('hidden');
    warnEl.textContent = '偏全 AP · 建议补 AD';
  } else {
    warnEl.classList.add('hidden');
    warnEl.textContent = '';
  }
}

function toneClass(elo) {
  return elo > 0.5 ? 'pos' : elo < -0.5 ? 'neg' : '';
}

function renderBanSuggestions(banSuggestions, banContext) {
  const wrap = el('banRecList');
  const hover = banContext?.hoveredSelf;
  const hoverText = hover ? `已针对预选「${hover.zhName}」加权 · ` : '';
  el('banSub').textContent =
    !banContext || banContext.scope === 'lane'
      ? `${hoverText}${hover ? '结合英雄池与苦主' : '结合版本克制、你的英雄池与历史苦主'}`
      : banContext.teammatePoolsUsed > 0
        ? `${hoverText || '全图威胁 · '}结合 ${banContext.teammatePoolsUsed} 名队友常用池`
        : `${hoverText}${hover ? '全图威胁' : '全图版本与阵容威胁，可见队友时会结合其常用英雄'}`;
  const isSim = appState.mode === 'sim';
  if (!Array.isArray(banSuggestions) || banSuggestions.length === 0) {
    wrap.replaceChildren(makeEl('div', 'empty-state small', '暂无禁用建议'));
    return;
  }
  wrap.replaceChildren(
    ...banSuggestions.map((b) => {
      const card = makeEl(isSim ? 'button' : 'div', 'ban-rec-card');
      if (isSim) {
        card.type = 'button';
        card.title = '点击加入模拟禁用列表';
        card.onclick = () => {
          const cid = Number(b.championKey);
          if (!appState.sim.bans.includes(cid)) {
            appState.sim.bans.push(cid);
            renderBoard();
            void fetchRecommendations();
          }
        };
      }
      const body = makeEl('span', 'ban-rec-body');
      const title = makeEl('span', 'ban-rec-title');
      title.append(makeEl('strong', '', b.zhName), makeEl('span', 'ban-rec-role', b.roleLabel));
      const reasons = makeEl('span', 'ban-rec-reasons', (b.reasons || []).slice(0, 2).join(' · '));
      reasons.title = (b.reasons || []).join(' · ');
      body.append(title, reasons);
      card.append(createAvatar({ id: b.championId, zhName: b.zhName }), body);
      return card;
    }),
  );
}

function makeImg(src, cls, alt) {
  const img = document.createElement('img');
  img.className = cls;
  img.src = src;
  img.alt = alt || '';
  img.title = alt || '';
  img.loading = 'lazy';
  img.onerror = () => {
    const fb = makeEl('span', `${cls} icon-fallback`, (alt || '?').slice(0, 1));
    fb.title = alt || '';
    img.replaceWith(fb);
  };
  return img;
}

function getEffectiveBuildTier(source = appState.buildSource) {
  if (source === 'opgg') return 'opgg';
  return appState.dataSource === 'hybrid' ? appState.cnTier : '255';
}

function getBuildCacheKey(rec, source = appState.buildSource, tier = getEffectiveBuildTier(source)) {
  return `${rec.championKey}-${rec.role}-${source}-${tier}`;
}

function abortAllPendingBuilds() {
  for (const ctrl of appState.buildAborts.values()) {
    try {
      ctrl.abort();
    } catch {
      // ignore abort error
    }
  }
  appState.buildAborts.clear();
  for (const [k, v] of appState.buildCache.entries()) {
    if (v?.loading) {
      appState.buildCache.delete(k);
    }
  }
}

function createRuneRow(rune) {
  const row = makeEl('div', 'rune-row');
  const addGroup = (page, runes, iconCls) => {
    const group = makeEl('div', 'rune-group');
    if (page?.icon) group.appendChild(makeImg(page.icon, 'rune-icon page', page.name));
    (runes || []).forEach((rn, i) => group.appendChild(makeImg(rn.icon, `rune-icon${iconCls(i)}`, rn.name)));
    if (group.childNodes.length) row.appendChild(group);
  };
  addGroup(rune.primaryPage, rune.primaryRunes, (i) => (i === 0 ? ' keystone' : ''));
  addGroup(rune.secondaryPage, rune.secondaryRunes, () => '');
  addGroup(null, rune.statMods, () => ' mod');
  return row;
}

function describeRune(rune) {
  const pages = [rune.primaryPage?.name, rune.secondaryPage?.name].filter(Boolean).join(' + ');
  return [rune.primaryRunes?.[0]?.name, pages].filter(Boolean).join(' · ');
}

function createSpellSkillRow(build, spellLimit) {
  const row = makeEl('div', 'spell-skill-row');
  if (build.summonerSpells?.length) {
    const group = makeEl('div', 'inline-group');
    group.appendChild(makeEl('span', 'build-item-label', '双招'));
    build.summonerSpells.slice(0, spellLimit).forEach((set) => {
      const combo = makeEl('div', 'build-combo');
      (set.spells || []).forEach((sp) => combo.appendChild(makeImg(sp.icon, 'item-icon sm', sp.name)));
      combo.appendChild(makeEl('span', 'build-stat', `${set.winratePct.toFixed(0)}%`));
      group.appendChild(combo);
    });
    row.appendChild(group);
  }
  if (build.skillMastery?.length) {
    const sk = build.skillMastery[0];
    const group = makeEl('div', 'inline-group');
    group.append(
      makeEl('span', 'build-item-label', '加点'),
      makeEl('span', 'skill-max', `主${(sk.maxOrder || []).join(' > ')}`),
    );
    (sk.levelOrder || []).slice(0, 6).forEach((code, idx) => {
      const badge = makeEl('span', `skill-badge skill-${code}`, code);
      badge.title = `${idx + 1} 级`;
      group.appendChild(badge);
    });
    row.appendChild(group);
  }
  return row;
}

function createSourceTabs(options) {
  const tabs = makeEl('div', 'segmented');
  tabs.role = 'group';
  tabs.ariaLabel = '出装数据源';
  for (const [id, label] of options) {
    const btn = makeEl('button', `rune-tab${appState.buildSource === id ? ' active' : ''}`, label);
    btn.type = 'button';
    btn.ariaPressed = String(appState.buildSource === id);
    btn.onclick = () => setBuildSource(id);
    tabs.appendChild(btn);
  }
  return tabs;
}

function createRuneTabs(runes, activeIdx, labelOf, onSelect) {
  const tabs = makeEl('div', 'rune-tabs');
  runes.slice(0, 3).forEach((r, idx) => {
    const btn = makeEl('button', `rune-tab${idx === activeIdx ? ' active' : ''}`, labelOf(r, idx));
    btn.type = 'button';
    btn.ariaPressed = String(idx === activeIdx);
    btn.onclick = () => onSelect(idx);
    tabs.appendChild(btn);
  });
  return tabs;
}

function renderBuildDrawer(drawer, baseKey, rec) {
  drawer.replaceChildren();
  const source = appState.buildSource;
  const cacheKey = getBuildCacheKey(rec, source);
  const entry = appState.buildCache.get(cacheKey);

  const srcBar = makeEl('div', 'build-sec-head');
  srcBar.append(
    makeEl('h4', '', '出装与符文'),
    createSourceTabs([
      ['qq101', '国服 101'],
      ['opgg', 'OP.GG'],
    ]),
  );
  drawer.appendChild(srcBar);

  if (!entry || entry.loading) {
    drawer.appendChild(
      makeEl('div', 'build-loading', source === 'qq101' ? '正在从腾讯 101 加载出装与符文...' : '正在从 OP.GG 加载出装与符文...'),
    );
    return;
  }
  if (entry.error || !entry.data?.ok || !entry.data?.build) {
    const div = makeEl('div', 'build-error');
    const retryBtn = makeEl('button', 'btn small', '重试');
    retryBtn.type = 'button';
    retryBtn.onclick = () => {
      appState.buildCache.delete(cacheKey);
      void ensureBuildLoaded(rec);
    };
    div.append(makeEl('span', '', `加载失败：${entry.error || entry.data?.error || '暂无数据'}`), retryBtn);
    drawer.appendChild(div);
    return;
  }

  const build = entry.data.build;
  const activeRuneIdx = Math.min(entry.runeIdx || 0, Math.max(0, (build.runes?.length || 1) - 1));

  // 1. 符文区块
  if (build.runes?.length > 0) {
    const rune = build.runes[activeRuneIdx];
    const sec = makeEl('div', 'build-section');
    const head = makeEl('div', 'build-sec-head');
    head.append(
      createRuneTabs(
        build.runes,
        activeRuneIdx,
        (r, idx) => `方案${idx + 1} · ${r.winratePct.toFixed(1)}% (${r.pickRatePct.toFixed(0)}%)`,
        (idx) => {
          entry.runeIdx = idx;
          renderBuildDrawer(drawer, cacheKey, rec);
        },
      ),
      createApplyRuneButton(rune, rec.zhName, rec.roleLabel),
    );
    sec.append(head, makeEl('div', 'rune-name', describeRune(rune)), createRuneRow(rune));
    drawer.appendChild(sec);
  }

  // 2. 召唤师技能 & 技能加点
  if (build.summonerSpells?.length || build.skillMastery?.length) drawer.appendChild(createSpellSkillRow(build, 2));

  // 3. 出装路线
  const itemRows = makeEl('div', 'build-item-rows');
  const appendItemComboRow = (label, list) => {
    if (!list || list.length === 0) return;
    const line = makeEl('div', 'build-item-line');
    line.appendChild(makeEl('span', 'build-item-label', label));
    list.forEach((comboData) => {
      const combo = makeEl('div', 'build-combo');
      (comboData.items || []).forEach((it) => combo.appendChild(makeImg(it.icon, 'item-icon', it.name)));
      combo.appendChild(makeEl('span', 'build-stat', `${comboData.winratePct.toFixed(0)}% (${comboData.pickRatePct.toFixed(0)}%)`));
      line.appendChild(combo);
    });
    itemRows.appendChild(line);
  };
  appendItemComboRow('出门', (build.starterItems || []).slice(0, 2));
  appendItemComboRow('鞋子', (build.boots || []).slice(0, 3));
  appendItemComboRow('核心', (build.coreItems || []).slice(0, 2));
  if (build.lastItems?.length) {
    const line = makeEl('div', 'build-item-line');
    line.appendChild(makeEl('span', 'build-item-label', '备选'));
    build.lastItems.slice(0, 5).forEach((it) => {
      line.appendChild(makeImg(it.icon, 'item-icon', `${it.name} · 胜率 ${it.winratePct.toFixed(1)}%`));
    });
    itemRows.appendChild(line);
  }
  if (itemRows.children.length > 0) drawer.appendChild(itemRows);

  const srcName = entry.data.sourceLabel || (entry.data.source === 'opgg' ? 'OP.GG 翡翠+' : '腾讯 101 国服');
  const fbNote = entry.data.fallbackFrom ? '（已自动回退）' : '';
  drawer.appendChild(
    makeEl('div', 'build-meta-note', `数据来源：${srcName}${fbNote}${entry.data.cached ? ' · 已缓存' : ''} · 数字为胜率（登场率）`),
  );
}

async function ensureBuildLoaded(rec) {
  const baseKey = `${rec.championKey}-${rec.role}`;
  const source = appState.buildSource;
  const tier = getEffectiveBuildTier(source);
  const cacheKey = getBuildCacheKey(rec, source, tier);
  const updateLiveDrawer = () => {
    const liveDrawer = document.querySelector(`.rec-build-drawer[data-build-key="${baseKey}"]`);
    if (liveDrawer) {
      renderBuildDrawer(liveDrawer, baseKey, rec);
    }
  };

  const existing = appState.buildCache.get(cacheKey);
  if (existing && (existing.loading || existing.data?.ok)) {
    updateLiveDrawer();
    return;
  }

  const prevCtrl = appState.buildAborts.get(baseKey);
  if (prevCtrl) {
    try {
      prevCtrl.abort();
    } catch {
      // ignore abort error
    }
  }
  const ctrl = new AbortController();
  appState.buildAborts.set(baseKey, ctrl);

  appState.buildCache.set(cacheKey, { loading: true, data: null, error: null, runeIdx: 0 });
  updateLiveDrawer();

  const apiSource = source === 'qq101' ? 'auto' : 'opgg';
  const itierParam = source === 'qq101' ? `&itier=${encodeURIComponent(tier)}` : '';
  try {
    const res = await fetch(
      `/api/build?championId=${encodeURIComponent(rec.championKey)}&role=${rec.role}&source=${apiSource}${itierParam}`,
      { signal: ctrl.signal },
    );
    const data = await res.json();
    if (ctrl.signal.aborted || appState.buildAborts.get(baseKey) !== ctrl) return;
    appState.buildCache.set(cacheKey, { loading: false, data, error: data.ok ? null : data.error, runeIdx: 0 });
  } catch (err) {
    if (err?.name === 'AbortError' || ctrl.signal.aborted) {
      if (appState.buildCache.get(cacheKey)?.loading) {
        appState.buildCache.delete(cacheKey);
      }
      return;
    }
    if (appState.buildAborts.get(baseKey) !== ctrl) return;
    appState.buildCache.set(cacheKey, { loading: false, data: null, error: err.message, runeIdx: 0 });
  } finally {
    if (appState.buildAborts.get(baseKey) === ctrl) {
      appState.buildAborts.delete(baseKey);
    }
  }
  updateLiveDrawer();
}

function renderDraftTurn(data) {
  const panel = el('turnPanel');
  const badge = el('recTurn');
  panel.replaceChildren();
  badge.textContent = '';
  badge.classList.add('hidden');
  const turn = data?.turn;
  const names = { active: '当前选人', preview: '选人预览', simulation: '模拟选人', manual: '手动查看' };
  const waiting = turn?.phase === 'complete' || turn?.phase === 'unknown';
  const pair = turn?.pair;
  panel.classList.toggle('hidden', waiting || !pair);
  if (!turn || waiting) return;
  // 单人轮次只需在推荐标题旁标注，不再单独占一块面板
  badge.textContent = `${names[turn.phase]} · ${turn.teammate ? '队友' : '本人'}`;
  badge.classList.remove('hidden');
  if (!pair) return;
  if (pair.mode === 'unavailable') {
    panel.appendChild(makeEl('div', 'turn-note', '没有可用的双人组合，可调整英雄池或分路筛选。'));
    return;
  }
  const joint = pair.mode === 'joint';
  const head = makeEl('div', 'turn-head');
  const delta = makeEl('div', 'turn-delta', `阵容 ${fmtSigned(pair.draftGain, 2)} · 协同 ${fmtSigned(pair.synergyGain, 2)} Elo`);
  delta.title = '候选组合与各自首选相比的阵容分差、双人协同分差。两项都超过 8 Elo 才优先展示组合。';
  head.append(makeEl('div', 'turn-title', joint ? '同轮选人 · 优先组合' : '同轮选人 · 各自首选'), delta);
  const grid = makeEl('div', 'turn-grid');
  for (const side of pair.sides) {
    const hero = makeEl('div', 'turn-hero');
    const info = makeEl('div', 'turn-info');
    info.append(
      makeEl('div', 'turn-label', `${side.label} · ${side === pair.sides[0] && !turn.teammate ? '本人' : '队友'}`),
      makeEl('div', 'turn-name', side.pick.zhName),
    );
    if (side.alternatives.length) info.appendChild(makeEl('div', 'turn-note', `备选 ${side.alternatives.map((c) => c.zhName).join(' / ')}`));
    hero.append(makeChampAvatar(side.pick.championKey, side.pick.zhName, true), info);
    grid.appendChild(hero);
  }
  panel.append(head, grid);
  if (pair.mode === 'hint') {
    const best = pair.combinations[0];
    panel.appendChild(
      makeEl('div', 'turn-note', `可搭配 ${best.left.zhName} + ${best.right.zhName} · 协同 ${fmtSigned(best.synergy, 1)} Elo · ${Math.round(best.games)} 局`),
    );
  }
  if (joint) {
    pair.combinations.forEach((combo, i) => {
      const row = makeEl('div', 'turn-combo');
      row.append(
        makeEl('span', '', `${i ? `备选 ${i}` : '首选'} · T${combo.tier} ${combo.left.zhName} + ${combo.right.zhName}`),
        makeEl('span', 'turn-note', `协同 ${fmtSigned(combo.synergy, 1)} Elo · ${Math.round(combo.games)} 局`),
      );
      panel.appendChild(row);
    });
  }
}

/** 推荐理由文字：personal 始终显示，notes 在首选层直接显示，其余层展开后显示 */
function buildRecNotes(rec, forTeammate) {
  const p = rec.personal;
  let personal = '';
  let personalTitle = '';
  if (!forTeammate) {
    const parts = [];
    if (p.rawGames > 0) {
      parts.push(`${p.rawGames}局 ${p.winrate?.toFixed(0)}%`);
      if (rec.role === 4 && p.avgVisionAdv !== null) parts.push(`视野差 ${fmtSigned(p.avgVisionAdv, 2)}`);
      else if (p.avgGoldDiffPerMin !== null) parts.push(`对位 ${fmtSigned(p.avgGoldDiffPerMin, 0, ' 金/分')}`);
      if (p.avgCsDiffPerMin !== null && rec.role !== 4) parts.push(fmtSigned(p.avgCsDiffPerMin, 1, ' 刀/分'));
    } else {
      parts.push(rec.personal.masteryPoints > 0 ? '近期无排位记录' : '近期无排位记录 · 熟练度未知');
    }
    if (p.masteryPoints > 0) parts.push(`熟练度 ${fmtMastery(p.masteryPoints)}`);
    if (p.daysSinceLastPlay !== null && p.daysSinceLastPlay > 30) parts.push(`${p.daysSinceLastPlay}天未玩`);
    if (p.rawGames > 0 && p.archetypeLabel) {
      parts.push(p.archetypeLabel);
      const covVal = typeof p.perfCoverage === 'number' ? p.perfCoverage : p.perfConfidence;
      if (typeof covVal === 'number') personalTitle = `职责口径：${p.archetypeLabel} · 指标覆盖度 ${Math.round(covVal * 100)}%`;
    }
    personal = parts.join(' · ');
  } else if (rec.teammateFamiliarity) {
    const tf = rec.teammateFamiliarity;
    personal = tf.games > 0
      ? `队友 ${tf.games}局 ${tf.wins}胜 · 样本 ${tf.sampleGames} 局`
      : `样本 ${tf.sampleGames} 局，未见此英雄`;
  }

  const notes = [];
  if (rec.reasons?.length > 0) {
    notes.push({
      text: rec.reasons
        .slice(0, 3)
        .map((r) => `${r.type === 'matchup' ? '打' : '配'}${r.zhName} ${fmtSigned(r.wrDelta, 1, '%')}`)
        .join('　'),
    });
  }
  if (rec.partyReasons?.length > 0) notes.push({ text: `开黑配合：${rec.partyReasons.join(' · ')}`, tone: 'party' });
  const pairings = (rec.futurePairing || []).filter((f) => f.best?.rating > 0);
  if (pairings.length > 0) {
    notes.push({
      tone: 'party',
      title: '按尚未选人的开黑成员英雄池估计，数字为双人协同 Elo。仅影响同层排序，不计入胜率。',
      text: `后续搭配：${pairings
        .slice(0, 2)
        .map((f) => {
          const names = [f.best, f.second].filter((o) => o?.rating > 0).map((o) => `${o.zhName} ${fmtSigned(o.rating, 1)}`).join(' / ');
          return `${f.isSelf ? '本人' : '队友'}${f.roleLabel} ${names}`;
        })
        .join(' · ')}`,
    });
  }
  if (p.personalMatchupHint) {
    const h = p.personalMatchupHint;
    const gd = h.avgGoldDiffPerMin !== null ? `，平均 ${fmtSigned(h.avgGoldDiffPerMin, 0, ' 金/分')}` : '';
    notes.push({ text: `历史对位：打${h.opponentZhName} ${h.games}局 ${h.wins}胜${gd}`, tone: 'warn' });
  }
  return { personal, personalTitle, notes };
}

function getMetaTitle(rec) {
  const elo = `${fmtSigned(rec.metaRating, 1)} Elo`;
  if (rec.metaSource !== 'cn_hybrid' || !rec.cnMeta) return `DraftGap 全球翡翠+ · ${elo}`;
  const banPart = rec.cnMeta.banRatePct > 0 ? ` · Ban ${rec.cnMeta.banRatePct.toFixed(1)}%` : '';
  const tierPart = rec.cnMeta.tierTag ? ` ${rec.cnMeta.tierTag}` : '';
  return `国服校准${tierPart}（胜率 ${rec.cnMeta.winRatePct.toFixed(1)}% · 登场 ${rec.cnMeta.appearRatePct.toFixed(1)}%${banPart}）· ${elo}`;
}

/** 展开区：阵容分（决定分层）与层内辅助（只影响同层排序）分开列出，避免混为一谈 */
function createRecDetail(rec, forTeammate, notes, notesShown) {
  const detail = makeEl('div', 'rec-detail');
  const addList = (parent, title, hint, rows, total) => {
    const sec = makeEl('div', 'factor-list');
    const h = makeEl('h4', '', title);
    h.appendChild(makeEl('small', '', hint));
    sec.appendChild(h);
    for (const [label, elo, extra, tip] of [...rows, total]) {
      const row = makeEl('div', `factor-row${total[0] === label ? ' total' : ''}`);
      row.append(
        makeEl('span', '', label),
        makeEl('span', 'factor-extra', extra || ''),
        makeEl('span', `factor-elo ${toneClass(elo)}`, fmtSigned(elo, 1)),
      );
      if (tip) row.title = tip;
      sec.appendChild(row);
    }
    parent.appendChild(sec);
  };
  const factors = makeEl('div', 'factor-grid');
  addList(
    factors,
    '阵容分',
    '决定分层 · Elo',
    [
      ['版本强度', rec.metaRating, fmtSigned(rec.metaWrDelta, 1, '%'), getMetaTitle(rec)],
      ['队友协同', rec.duoRating, fmtSigned(rec.duoWrDelta, 1, '%')],
      ['对位克制', rec.matchupRating, fmtSigned(rec.matchupWrDelta, 1, '%')],
    ],
    ['纯阵容', rec.draftDeltaRating, `${rec.draftOnlyWinrate.toFixed(1)}%`],
  );
  const ab = rec.auxiliaryBreakdown;
  if (ab) {
    const risk = rec.blindRisk;
    const personalExtra = forTeammate
      ? ''
      : `熟练 ${fmtSigned(rec.proficiencyWrDelta, 1)} 表现 ${fmtSigned(rec.performanceWrDelta, 1)} 胜率 ${fmtSigned(rec.personalWrDelta, 1)}`;
    addList(
      factors,
      '层内辅助',
      '只影响同层排序 · Elo',
      [
        [forTeammate ? '队友熟练' : '个人', ab.personal, personalExtra, forTeammate ? '' : '熟练度、表现、个人胜率各自折合的胜率百分点'],
        ['伤害平衡', ab.damageBalance, Math.abs(rec.damageBalanceRating || 0) >= 0.5 ? fmtSigned(rec.damageBalanceWrDelta, 1, '%') : ''],
        ['开黑配合', ab.party, Math.abs(rec.partyRating || 0) >= 0.5 ? fmtSigned(rec.partyWrDelta, 1, '%') : ''],
        ['盲选风险', ab.blindRisk || 0, risk?.known ? `对手未定 ${Math.round(risk.openProbability * 100)}%` : ''],
        ['后续搭配', ab.future || 0],
      ],
      ['合计', rec.auxiliaryRating || 0, `层内分 ${fmtSigned(rec.intraTierScore, 1)}`, '合计限幅 ±12 Elo'],
    );
  }
  detail.appendChild(factors);
  const lines = notesShown ? [] : [...notes];
  if (rec.blindRisk?.known && rec.blindRisk.threats.length > 0) {
    lines.push({
      tone: 'warn',
      text: `盲选要防：${rec.blindRisk.threats.map((t) => `${t.zhName} ${fmtSigned(t.rating, 1)}（登场 ${t.sharePct.toFixed(1)}%）`).join('　')}`,
    });
  }
  for (const n of lines) detail.appendChild(makeNote(n));
  return detail;
}

function makeNote({ text, tone, title }) {
  const note = makeEl('span', `rec-note ${tone || ''}`, text);
  if (title) note.title = title;
  return note;
}

function createRecTags(rec, personal) {
  const tags = [];
  const add = (text, cls = '', title = '') => {
    const tag = makeEl('span', `tag ${cls}`, text);
    if (title) tag.title = title;
    tags.push(tag);
  };
  const displayTag = rec.personal?.displayTag || rec.personal?.tag || '熟练度未知';
  // 「熟练度未知」已写在战绩行，不再重复占用标签
  if (!personal.includes(displayTag)) add(displayTag, tagClass(displayTag));
  if (rec.damageFillTag) add(rec.damageFillTag, 'tag-fill', '可补足我方伤害类型');
  else if (rec.damageType && rec.damageType !== '未知') add(rec.damageType, '', '主要伤害类型');
  if (rec.lowPick) {
    add(
      rec.niche ? '冷门分路' : '低登场',
      'tag-rusty',
      `整路选取占比低于 1%，克制与配合净加分需达到 3 Elo 才能竞争 T1。本局合计 ${fmtSigned(rec.duoRating + rec.matchupRating, 1)} Elo。`,
    );
  }
  const risk = rec.blindRisk;
  if (risk?.known && risk.level !== 'medium') {
    add(
      risk.level === 'high' ? '盲选风险高' : '盲选安全',
      risk.level === 'high' ? 'tag-risk' : 'tag-safe',
      [
        `对手未定时的预计对位损失 ${risk.expectedLoss.toFixed(1)} Elo · 对位未定概率 ${Math.round(risk.openProbability * 100)}%`,
        ...risk.threats.map((t) => `怕 ${t.zhName}：${fmtSigned(t.rating, 1)} Elo（本路约 ${t.sharePct.toFixed(1)}%）`),
        '仅影响同层排序，不计入胜率',
      ].join('\n'),
    );
  }
  return tags;
}

function createRecRow(rec, rank, forTeammate) {
  const cacheKey = `${rec.championKey}-${rec.role}`;
  const tierNum = Number(rec.tier || 1);
  const { personal, personalTitle, notes } = buildRecNotes(rec, forTeammate);
  const notesShown = tierNum === 1;

  const card = makeEl('article', `rec-card${rank === 1 ? ' top-pick' : ''}`);
  const head = makeEl('button', 'rec-row');
  head.type = 'button';
  head.dataset.recKey = cacheKey;

  const main = makeEl('span', 'rec-main');
  const title = makeEl('span', 'rec-title');
  title.append(makeEl('strong', 'rec-name', rec.zhName), ...createRecTags(rec, personal));
  main.appendChild(title);
  if (personal) {
    const line = makeEl('span', 'rec-personal', personal);
    line.title = [personal, personalTitle].filter(Boolean).join('\n');
    main.appendChild(line);
  }

  const metrics = makeEl('span', 'rec-metrics');
  for (const [label, elo, wr, tip] of [
    ['版本', rec.metaRating, rec.metaWrDelta, getMetaTitle(rec)],
    ['协同', rec.duoRating, rec.duoWrDelta],
    ['克制', rec.matchupRating, rec.matchupWrDelta],
  ]) {
    const cell = makeEl('span', `metric ${toneClass(elo)}`, fmtSigned(wr, 1));
    cell.dataset.label = label;
    cell.title = tip || `${label} ${fmtSigned(elo, 1)} Elo（${fmtSigned(wr, 1, '%')}）`;
    metrics.appendChild(cell);
  }

  const score = makeEl('span', 'rec-score');
  const wr = makeEl('span', `rec-wr ${rec.draftOnlyWinrate >= 50.2 ? 'pos' : rec.draftOnlyWinrate <= 49.8 ? 'neg' : ''}`, `${rec.draftOnlyWinrate.toFixed(1)}%`);
  wr.title = '纯阵容预测胜率（含摇摆位概率加权，不受个人分污染）';
  const aux = makeEl('span', 'rec-aux', `层内 ${fmtSigned(rec.auxiliaryRating || 0, 1)}`);
  aux.title = '层内辅助分（Elo）：个人、伤害平衡、开黑、盲选与后续搭配，只影响同层排序。展开可看明细';
  score.append(wr, aux);

  head.append(
    makeEl('span', 'rec-rank', String(rank)),
    createAvatar({ id: rec.championId, zhName: rec.zhName }, true, rank > 12),
    main,
    metrics,
    score,
    makeEl('span', 'rec-caret'),
  );
  if (notesShown && notes.length > 0) {
    const wrap = makeEl('span', 'rec-notes');
    wrap.append(...notes.map(makeNote));
    head.appendChild(wrap);
  }
  card.appendChild(head);

  const drawer = makeEl('div', 'rec-drawer');
  card.appendChild(drawer);
  const sync = (open) => {
    head.ariaExpanded = String(open);
    head.title = open ? '收起详情' : '展开评分明细、出装与符文';
    drawer.classList.toggle('hidden', !open);
    if (!open || drawer.childNodes.length) return;
    const buildBox = makeEl('div', 'rec-build-drawer');
    buildBox.dataset.buildKey = cacheKey;
    drawer.append(createRecDetail(rec, forTeammate, notes, notesShown), buildBox);
    renderBuildDrawer(buildBox, cacheKey, rec);
  };
  sync(appState.expandedKeys.has(cacheKey));
  head.onclick = () => {
    const open = !appState.expandedKeys.has(cacheKey);
    if (open) appState.expandedKeys.add(cacheKey);
    else appState.expandedKeys.delete(cacheKey);
    sync(open);
    if (open) void ensureBuildLoaded(rec);
  };
  return card;
}

function createTierHeader(rec, tierNum, info) {
  const header = makeEl('div', `tier-header tier-t${Math.min(tierNum, 4)}`);
  const title = makeEl('h3', '', rec.tierLabel || `T${tierNum}`);
  title.appendChild(makeEl('span', '', tierNum === 1 ? '阵容首选' : tierNum === 2 ? '次优' : '备选'));
  const cols = makeEl('span', 'rec-metrics');
  cols.ariaHidden = 'true';
  cols.append(...['版本', '协同', '克制'].map((t) => makeEl('span', 'metric', t)));
  const meta = makeEl('span', 'tier-meta', info ? `${info.count} 位 · 最高 ${info.topDraftWinrate.toFixed(1)}%` : '');
  meta.title = '本层候选数量与最高纯阵容胜率。不同层之间不会互相越位。';
  header.append(title, meta, cols, makeEl('span', 'rec-score', '阵容胜率'));
  return header;
}

function renderRecommendations(data) {
  renderDraftTurn(data);
  appState.lastRecommendations = [];
  const list = el('recList');
  const setTeamWr = (wr) => {
    el('teamWrLabel').textContent = wr === null ? '--' : `${wr.toFixed(1)}%`;
    el('wrBarFill').style.width = `${wr === null ? 50 : Math.max(0, Math.min(100, wr))}%`;
  };
  if (!data?.ok) {
    el('recTitle').textContent = '推荐英雄';
    el('recSub').textContent = '';
    setTeamWr(null);
    renderDamageBar(null);
    renderBanSuggestions([], null);
    list.replaceChildren(makeEl('div', 'empty-state', data?.error || '暂无推荐'));
    return;
  }

  renderDamageBar(data.teamDamage);
  setTeamWr(data.currentDraftWinrate);
  const waiting = ['complete', 'unknown'].includes(data.turn?.phase);
  el('recFilters').classList.toggle('hidden', waiting);
  if (waiting) {
    const done = data.turn.phase === 'complete';
    el('recTitle').textContent = '选人进度';
    el('recSub').textContent = '';
    const box = makeEl('div', 'empty-state', done ? '我方已全部锁定。' : '正在等待确认剩余队友的分路，确认后自动更新推荐。');
    if (done && resolveLockedSelfContext()) {
      const go = makeEl('button', 'btn primary', '查看本局备战');
      go.type = 'button';
      go.onclick = () => setStageView('build', true);
      box.appendChild(go);
    }
    list.replaceChildren(box);
    renderBanSuggestions([], null);
    return;
  }
  renderBanSuggestions(data.banSuggestions, data.banContext);

  const forTeammate = Boolean(data.turn?.teammate);
  el('recTitle').textContent = `${forTeammate ? '队友 · ' : ''}${data.myRoleLabel}推荐`;
  const poolNote =
    typeof data.totalEligibleCandidates === 'number' && data.totalEligibleCandidates !== data.totalCandidates
      ? ` / 全服合格 ${data.totalEligibleCandidates} 个`
      : '';
  const dsUsed = data.dataSourceUsed;
  const partialNote =
    dsUsed?.mode === 'hybrid' && typeof dsUsed.validLaneCount === 'number' && dsUsed.validLaneCount < 5
      ? `（${dsUsed.validLaneCount}/5 路）`
      : '';
  const dsLabel =
    dsUsed?.mode === 'hybrid'
      ? `${dsUsed.cnTierShortLabel || '国服'}${partialNote} 与 DraftGap`
      : dsUsed?.fallbackToGlobal
        ? '外服 DraftGap（国服回退）'
        : '外服 DraftGap 翡翠+';
  const boardLabel = data.candidateFilter?.includeNiche ? '含冷门' : '常规榜';
  const history = forTeammate
    ? '按队友英雄池，不套用本人战绩'
    : `本人${data.myRoleLabel} ${data.roleTotalRawGames} 局 ${data.roleBaseWinrate.toFixed(1)}%`;
  el('recSub').textContent = `${dsLabel} · ${history} · ${boardLabel} ${data.totalCandidates} 个${poolNote}`;

  if (data.recommendations.length === 0) {
    list.replaceChildren(makeEl('div', 'empty-state', '没有符合条件的英雄。可以勾选「包含冷门」，或取消「只看英雄池」。'));
    return;
  }

  // 整表一次性替换，并保留键盘焦点所在的英雄
  const focusKey = list.contains(document.activeElement) ? document.activeElement.dataset.recKey : null;
  appState.lastRecommendations = data.recommendations;
  const tierInfo = new Map((data.tierSummary || []).map((t) => [t.tier, t]));
  const nodes = [];
  let lastTier = null;
  data.recommendations.forEach((rec, idx) => {
    const tierNum = Number(rec.tier || 1);
    if (tierNum !== lastTier) {
      lastTier = tierNum;
      nodes.push(createTierHeader(rec, tierNum, tierInfo.get(tierNum)));
    }
    nodes.push(createRecRow(rec, idx + 1, forTeammate));
  });
  list.replaceChildren(...nodes);
  if (focusKey) list.querySelector(`[data-rec-key="${focusKey}"]`)?.focus({ preventScroll: true });
}

async function fetchRecommendations() {
  if (!appState.liveStatus?.dataset?.ready) return;
  if (appState.recommendAbort) {
    appState.recommendAbort.abort();
  }
  const ctrl = new AbortController();
  appState.recommendAbort = ctrl;
  el('recList').ariaBusy = 'true';

  const board = getEffectiveBoard();
  const payload = {
    mode: appState.mode,
    partnerRole: appState.mode === 'sim' && el('partnerRole').value !== '' ? Number(el('partnerRole').value) : null,
    myRole: appState.inspectRole ?? appState.myRole,
    roleManuallyPicked: appState.inspectRole != null,
    myTeam: board.myTeam,
    theirTeam: board.theirTeam,
    bans: board.bans,
    onlyMyPool: el('onlyMyPoolChk').checked,
    includeNiche: el('includeNicheChk').checked,
    minPoolGames: Number(el('minPoolGamesSel').value),
    includeHovered: el('includeHoveredChk').checked,
    enablePartySynergy: el('partySynergyChk') ? el('partySynergyChk').checked : true,
    personalWeight: Number(el('personalWeightRng').value) / 100,
    personalCapRating: Number(el('personalCapRng').value),
    riskLevel: el('riskLevelSel').value,
    dataSource: appState.dataSource,
    cnTier: appState.cnTier,
    banScope: appState.banScope,
    limit: 40,
  };

  try {
    const res = await fetch('/api/recommend', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const data = await res.json();
    if (ctrl.signal.aborted) return;
    if (data.predictedEnemyRoles) {
      appState.predictedEnemyRoles = data.predictedEnemyRoles;
    }
    appState.enemyRoleProbabilities = data.enemyRoleProbabilities || {};
    renderBoard();
    renderRecommendations(data);
    if (resolveLockedSelfContext()) {
      renderMatchBuildPanel();
    }
  } catch (err) {
    if (err.name !== 'AbortError') {
      console.error(err);
      // 已有结果时保留旧列表，避免一次网络抖动清空推荐
      if (appState.lastRecommendations.length === 0) {
        const box = makeEl('div', 'empty-state', '推荐加载失败。');
        const retry = makeEl('button', 'btn', '重新加载');
        retry.type = 'button';
        retry.onclick = () => void fetchRecommendations();
        box.appendChild(retry);
        el('recList').replaceChildren(box);
      }
    }
  } finally {
    if (appState.recommendAbort === ctrl) el('recList').ariaBusy = 'false';
  }
}

async function loadChampions() {
  const res = await fetch('/api/champions');
  const data = await res.json();
  appState.champions = data.champions || [];
  appState.patchVersion = data.patchVersion || appState.patchVersion;
  appState.champByKey = new Map(appState.champions.map((c) => [String(c.key), c]));
  renderBoard();
}

async function pollState() {
  if (appState.pollInFlight) return;
  if (appState.pollTimer) {
    clearTimeout(appState.pollTimer);
    appState.pollTimer = null;
  }
  appState.pollInFlight = true;
  try {
    const res = await fetch('/api/state');
    const data = await res.json();
    const prevReady = appState.liveStatus?.dataset?.ready;
    const prevMatches = appState.liveStatus?.sgp?.totalMatches;
    const prevSyncedAt = appState.liveStatus?.sgp?.syncedAt;
    const prevCnSig = getCnStatsSig(appState.liveStatus);
    const prevInCs = Boolean(appState.liveChampSelect?.inChampSelect);
    const prevCsJson = JSON.stringify(appState.liveChampSelect);
    const prevTmJson = JSON.stringify(appState.teammatesByCellId);
    const prevPoolSig = getRolePoolSig(appState.teammatesByCellId);

    appState.liveChampSelect = data.champSelect;
    appState.teammatesByCellId = data.teammatesByCellId || {};
    appState.roleProfile = data.roleProfile || null;
    appState.squad = data.squad || null;
    appState.trial = data.trial || null;
    renderStatus(data.status);

    const enteredCs = !prevInCs && Boolean(data.champSelect?.inChampSelect);
    const leftCs = prevInCs && !data.champSelect?.inChampSelect;
    // 进入或离开选人界面均重置手动位置标记与折叠状态，确保下一局自动识别分配位置
    if (enteredCs || leftCs) {
      appState.inspectRole = null;
      renderRoleTabs();
      appState.roleManuallyPicked = false;
      appState.lastDetectedRole = null;
      appState.expandedKeys.clear();
      appState.matchBuild.collapsedForChamp = null;
    }

    if (appState.inspectRole != null && !resolveLockedSelfContext()) {
      appState.inspectRole = null;
      renderRoleTabs();
    }
    let roleAutoChanged = false;
    if (
      appState.mode === 'live' &&
      data.champSelect?.inChampSelect &&
      typeof data.champSelect.localRole === 'number'
    ) {
      const serverRole = data.champSelect.localRole;
      if (!appState.roleManuallyPicked || serverRole !== appState.lastDetectedRole) {
        appState.lastDetectedRole = serverRole;
        appState.roleManuallyPicked = false;
        if (appState.myRole !== serverRole) {
          appState.myRole = serverRole;
          roleAutoChanged = true;
          renderRoleTabs();
        }
      }
    }

    const csChanged = JSON.stringify(data.champSelect) !== prevCsJson;
    const tmChanged = JSON.stringify(appState.teammatesByCellId) !== prevTmJson;
    // 队友战绩异步返回后英雄池会变化，需要重算后续搭配
    const poolChanged = getRolePoolSig(appState.teammatesByCellId) !== prevPoolSig;
    const becameReady = !prevReady && data.status?.dataset?.ready;
    const cnStatsChanged = Boolean(prevCnSig) && prevCnSig !== getCnStatsSig(data.status);
    const matchesChanged =
      prevMatches !== data.status?.sgp?.totalMatches ||
      prevSyncedAt !== data.status?.sgp?.syncedAt;

    if (becameReady) {
      await loadChampions();
    }
    if (becameReady || cnStatsChanged || matchesChanged || roleAutoChanged || (appState.mode === 'live' && (csChanged || tmChanged))) {
      renderBoard();
      if (becameReady || cnStatsChanged || matchesChanged || roleAutoChanged || (appState.mode === 'live' && (csChanged || poolChanged || (tmChanged && appState.banScope === 'global')))) {
        await fetchRecommendations();
      }
      void syncMatchBuildPanel(cnStatsChanged);
    }

    // 阶段自动跳转（真实阶段变化时恢复自动跟随；手动点击页签只在当前阶段内生效）
    if (appState.mode === 'live' && appState.autoStage) {
      const lockedSelf = Boolean(resolveLockedSelfContext());
      const phaseKey = data.champSelect?.inChampSelect
        ? lockedSelf
          ? 'cs_locked'
          : 'cs_open'
        : 'lobby';
      if (phaseKey !== appState.lastPhaseKey) {
        appState.lastPhaseKey = phaseKey;
        appState.stageManuallyOverridden = false;
        const nextStage = phaseKey === 'cs_locked' ? 'build' : phaseKey === 'cs_open' ? 'draft' : 'lobby';
        setStageView(nextStage, false);
      }
    }
    renderStageLayout();
  } catch {
    // 升级重启期间的短暂断连属于正常现象，给出明确提示
    if (appState.upgradingFromVersion) {
      const box = el('updStatusBox');
      if (box) box.textContent = '正在静默覆盖安装并重启后台服务，请稍候...';
    }
  } finally {
    appState.pollInFlight = false;
    const inCs = Boolean(appState.liveChampSelect?.inChampSelect);
    const isUpdating = Boolean(appState.liveStatus?.updater?.installing || appState.upgradingFromVersion);
    const delay = isUpdating ? 400 : inCs ? 1200 : document.hidden ? 6000 : 2500;
    schedulePoll(delay);
  }
}

function openPicker(target, title) {
  appState.pickerTarget = target;
  el('pickerTitle').textContent = title;
  el('pickerClearSlotBtn').classList.toggle('hidden', target.type === 'ban');
  el('pickerSearch').value = '';
  el('pickerModal').classList.remove('hidden');
  renderPickerGrid('');
  setTimeout(() => el('pickerSearch').focus(), 20);
}

function closePicker() {
  const target = appState.pickerTarget;
  el('pickerModal').classList.add('hidden');
  appState.pickerTarget = null;
  // 阵容板随后会重建，等渲染完成再把焦点还给原来的格子
  if (target) {
    setTimeout(() => {
      const opener = target.type === 'ban' ? el('addBanBtn') : document.querySelector(`[data-slot="${target.type}-${target.index}"]`);
      opener?.focus({ preventScroll: true });
    }, 0);
  }
}

function renderPickerGrid(query) {
  const q = query.trim().toLowerCase();
  const grid = el('pickerGrid');
  const filtered = appState.champions.filter((c) => {
    if (!q) return true;
    return (
      c.zhName.toLowerCase().includes(q) ||
      c.name.toLowerCase().includes(q) ||
      c.id.toLowerCase().includes(q)
    );
  });
  if (filtered.length === 0) {
    grid.replaceChildren(makeEl('div', 'empty-state small', '没有找到该英雄，换个中文名或英文名试试。'));
    return;
  }

  grid.replaceChildren();
  filtered.forEach((champ) => {
    const btn = makeEl('button', 'picker-item');
    btn.type = 'button';
    btn.title = champ.name;
    btn.append(createAvatar(champ, false, true), makeEl('span', '', champ.zhName));
    btn.onclick = () => {
      const target = appState.pickerTarget;
      if (!target) return;
      const cid = Number(champ.key);
      if (target.type === 'ally') {
        appState.sim.myTeam[target.index].championId = cid;
      } else if (target.type === 'enemy') {
        appState.sim.theirTeam[target.index].championId = cid;
      } else if (target.type === 'ban') {
        if (!appState.sim.bans.includes(cid)) {
          appState.sim.bans.push(cid);
        }
      }
      closePicker();
      renderBoard();
      void fetchRecommendations();
      void syncMatchBuildPanel();
    };
    grid.appendChild(btn);
  });
}

function bindEvents() {
  for (const btn of document.querySelectorAll('.mode-btn')) {
    btn.onclick = () => {
      appState.mode = btn.dataset.mode;
      appState.inspectRole = null;
      renderRoleTabs();
      appState.roleManuallyPicked = false;
      for (const b of document.querySelectorAll('.mode-btn')) {
        b.classList.toggle('active', b === btn);
        b.ariaPressed = String(b === btn);
      }
      if (
        appState.mode === 'live' &&
        appState.liveChampSelect?.inChampSelect &&
        typeof appState.liveChampSelect.localRole === 'number'
      ) {
        appState.myRole = appState.liveChampSelect.localRole;
        appState.lastDetectedRole = appState.liveChampSelect.localRole;
        renderRoleTabs();
      }
      if (appState.mode === 'sim') {
        setStageView('draft', false);
      } else {
        appState.lastPhaseKey = '';
        setStageView(appState.liveChampSelect?.inChampSelect ? 'draft' : 'lobby', false);
      }
      renderStatus(appState.liveStatus);
      renderBoard();
      void fetchRecommendations();
      void syncMatchBuildPanel();
    };
  }

  for (const btn of document.querySelectorAll('#banScopeTabs .scope-btn')) {
    btn.onclick = () => {
      appState.banScope = btn.dataset.scope;
      renderBanScopeTabs();
      savePrefs();
      void fetchRecommendations();
    };
  }

  el('followTurnBtn').onclick = () => {
    appState.inspectRole = null;
    renderRoleTabs();
    void fetchRecommendations();
  };
  el('resetRoleProfileBtn').onclick = () => {
    void updateRolePreference({ action: 'reset' });
  };
  el('squadOpenSettingsBtn').onclick = () => openSheet('squadGroup');
  el('squadSaveBtn').onclick = () => void saveSquadSettings();
  for (const btn of document.querySelectorAll('#roleTabs .role-btn')) {
    btn.onclick = () => {
      if (appState.mode === 'live' && resolveLockedSelfContext()) {
        appState.inspectRole = Number(btn.dataset.role);
        appState.expandedKeys.clear();
        renderRoleTabs();
        void fetchRecommendations();
        return;
      }
      appState.myRole = Number(btn.dataset.role);
      // 仅在实机选人中点击位置才锁定为手动覆盖（大厅浏览不影响下一局自动识别）
      if (appState.mode === 'live' && appState.liveChampSelect?.inChampSelect) {
        appState.roleManuallyPicked = true;
      }
      appState.expandedKeys.clear();
      renderRoleTabs();
      renderBoard();
      void fetchRecommendations();
      void syncMatchBuildPanel();
    };
  }

  el('partnerRole').onchange = () => void fetchRecommendations();
  el('clearSimBtn').onclick = () => {
    el('partnerRole').value = '';
    appState.sim.myTeam.forEach((s) => (s.championId = 0));
    appState.sim.theirTeam.forEach((s) => (s.championId = 0));
    appState.sim.bans = [];
    appState.predictedEnemyRoles = {};
    appState.enemyRoleProbabilities = {};
    renderBoard();
    void fetchRecommendations();
    void syncMatchBuildPanel();
  };

  el('banToggleBtn').onclick = () => {
    appState.banPanelOpen = !(appState.banPanelOpen ?? appState.lastBanPhase);
    renderStageLayout();
  };
  el('statusBtn').onclick = () => openSheet('statusGroup');
  el('settingsBtn').onclick = () => openSheet('recommendGroup');
  el('settingsCloseBtn').onclick = closeSheet;
  el('settingsSheet').onclick = (e) => {
    if (e.target === el('settingsSheet')) closeSheet();
  };
  el('addBanBtn').onclick = () => openPicker({ type: 'ban' }, '添加禁用英雄 (Ban)');
  el('pickerCloseBtn').onclick = closePicker;
  el('pickerModal').onclick = (e) => {
    if (e.target === el('pickerModal')) closePicker();
  };
  el('pickerSearch').oninput = (e) => renderPickerGrid(e.target.value);
  el('pickerSearch').onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) el('pickerGrid').querySelector('.picker-item')?.click();
  };
  el('pickerClearSlotBtn').onclick = () => {
    const target = appState.pickerTarget;
    if (!target) return;
    if (target.type === 'ally') appState.sim.myTeam[target.index].championId = 0;
    if (target.type === 'enemy') appState.sim.theirTeam[target.index].championId = 0;
    closePicker();
    renderBoard();
    void fetchRecommendations();
    void syncMatchBuildPanel();
  };

  const onPrefChange = () => {
    savePrefs();
    void fetchRecommendations();
  };
  el('onlyMyPoolChk').onchange = onPrefChange;
  el('includeNicheChk').onchange = onPrefChange;
  el('minPoolGamesSel').onchange = onPrefChange;
  el('includeHoveredChk').onchange = onPrefChange;
  if (el('partySynergyChk')) el('partySynergyChk').onchange = onPrefChange;
  const onAutoAcceptChange = () => {
    savePrefs();
    void syncAutoAcceptPrefs();
  };
  if (el('autoAcceptChk')) el('autoAcceptChk').onchange = onAutoAcceptChange;
  if (el('autoAcceptDelaySel')) el('autoAcceptDelaySel').onchange = onAutoAcceptChange;

  for (const btn of document.querySelectorAll('#stageBar .stage-btn')) {
    btn.onclick = () => setStageView(btn.dataset.stage, true);
  }
  if (el('autoStageChk')) {
    el('autoStageChk').onchange = () => {
      appState.autoStage = el('autoStageChk').checked;
      savePrefs();
    };
  }
  if (el('autoPopupChk')) {
    el('autoPopupChk').onchange = () => {
      appState.autoPopup = el('autoPopupChk').checked;
      savePrefs();
      void syncUiPrefs();
    };
  }
  if (el('lobbyGoDraftBtn')) {
    el('lobbyGoDraftBtn').onclick = () => setStageView('draft', true);
  }
  if (el('lobbyGoSimBtn')) {
    el('lobbyGoSimBtn').onclick = () => {
      el('modeSimBtn')?.click();
      setStageView('draft', true);
    };
  }

  // 零配置软件更新弹窗（打开时自动触发一次检查）
  const runUpdateCheckNow = async () => {
    const box = el('updStatusBox');
    if (box) box.textContent = '正在通过内置加速通道检查新版本...';
    try {
      const res = await fetch('/api/update/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (data?.updater) renderUpdaterStatus(data.updater);
    } catch (err) {
      if (box) box.textContent = `检查失败：${err?.message || '网络异常'}`;
    }
  };
  const startUpdateInstall = async () => {
    const box = el('updStatusBox');
    if (box) box.textContent = '正在启动下载与校验...';
    try {
      const res = await fetch('/api/update/install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (data?.updater) renderUpdaterStatus(data.updater);
      if (res.ok) {
        appState.upgradingFromVersion =
          appState.liveStatus?.updater?.currentVersion || appState.initialAppVersion || 'upgrading';
        schedulePoll(300);
      }
    } catch (err) {
      if (box) box.textContent = `启动安装失败：${err?.message || '网络异常'}`;
    }
  };
  const openUpdateModal = () => {
    el('updateModal')?.classList.remove('hidden');
    el('updateCloseBtn')?.focus();
    el('updateNotice')?.classList.add('hidden');
    const u = appState.liveStatus?.updater;
    if (u) renderUpdaterStatus(u);
    if (!u?.checking && !u?.installing && !u?.hasUpdate) {
      void runUpdateCheckNow();
    }
  };
  const closeUpdateModal = () => {
    el('updateModal')?.classList.add('hidden');
    (el('settingsSheet').classList.contains('hidden') ? el('settingsBtn') : el('checkUpdateBtn')).focus();
  };
  if (el('checkUpdateBtn')) el('checkUpdateBtn').onclick = openUpdateModal;
  if (el('updateCloseBtn')) el('updateCloseBtn').onclick = closeUpdateModal;
  if (el('updateModal')) {
    el('updateModal').onclick = (e) => {
      if (e.target === el('updateModal')) closeUpdateModal();
    };
  }
  if (el('updCheckNowBtn')) el('updCheckNowBtn').onclick = runUpdateCheckNow;
  if (el('autoUpdateChk')) {
    el('autoUpdateChk').onchange = async () => {
      try {
        const res = await fetch('/api/settings/update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ autoUpdate: el('autoUpdateChk').checked }),
        });
        const data = await res.json();
        if (data?.updater) renderUpdaterStatus(data.updater);
      } catch (err) {
        const box = el('updStatusBox');
        if (box) box.textContent = `保存自动更新设置失败：${err?.message || '网络异常'}`;
      }
    };
  }
  if (el('updInstallBtn')) {
    el('updInstallBtn').onclick = startUpdateInstall;
  }
  if (el('updNoticeDismissBtn')) {
    el('updNoticeDismissBtn').onclick = () => {
      const ver = appState.liveStatus?.updater?.latestVersion || '';
      appState.dismissedUpdateVersion = ver;
      try {
        sessionStorage.setItem(UPDATE_DISMISS_KEY, ver);
      } catch {
        // ignore storage errors
      }
      el('updateNotice')?.classList.add('hidden');
    };
  }
  if (el('updNoticeDetailBtn')) {
    el('updNoticeDetailBtn').onclick = openUpdateModal;
  }
  if (el('updNoticeInstallBtn')) {
    el('updNoticeInstallBtn').onclick = () => {
      openUpdateModal();
      void startUpdateInstall();
    };
  }
  el('riskLevelSel').onchange = onPrefChange;

  const onDataSourceChange = async () => {
    if (el('dataSourceSel')) appState.dataSource = el('dataSourceSel').value;
    if (el('cnTierSel')) {
      appState.cnTier = el('cnTierSel').value;
      el('cnTierSel').disabled = appState.dataSource !== 'hybrid';
    }
    savePrefs();
    abortAllPendingBuilds();
    appState.buildCache.clear();
    appState.matchBuild.data = null;
    appState.matchBuild.error = null;
    appState.matchBuild.runeIdx = null;
    await syncDataSourcePrefs();
    await fetchRecommendations();
    void syncMatchBuildPanel(true);
    for (const rec of appState.lastRecommendations || []) {
      const baseKey = `${rec.championKey}-${rec.role}`;
      if (appState.expandedKeys.has(baseKey)) {
        void ensureBuildLoaded(rec);
      }
    }
  };
  if (el('dataSourceSel')) el('dataSourceSel').onchange = onDataSourceChange;
  if (el('cnTierSel')) el('cnTierSel').onchange = onDataSourceChange;

  el('personalWeightRng').oninput = updateSliderLabels;
  el('personalWeightRng').onchange = onPrefChange;

  el('personalCapRng').oninput = updateSliderLabels;
  el('personalCapRng').onchange = onPrefChange;

  el('syncMatchesBtn').onclick = async () => {
    await fetch('/api/sync/matches', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ full: false }),
    });
    schedulePoll(300);
  };

  el('syncDatasetBtn').onclick = async (e) => {
    const force = Boolean(e?.shiftKey);
    await fetch('/api/sync/dataset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force }),
    });
    schedulePoll(300);
  };

  const exportTrialBtn = el('exportTrialBtn');
  if (exportTrialBtn) {
    exportTrialBtn.onclick = async () => {
      try {
        const res = await fetch('/api/trial/export');
        const data = await res.json();
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'rift-draft-trio-trial-report.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      } catch (err) {
        console.error('导出校准报告失败:', err);
      }
    };
  }

  const diagBtn = el('exportDiagBtn');
  if (diagBtn) {
    diagBtn.onclick = async () => {
      try {
        const res = await fetch('/api/diagnostics');
        const data = await res.json();
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'rift-draft-diagnostics.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      } catch (err) {
        console.error('导出诊断失败:', err);
      }
    };
  }

  document.addEventListener('keydown', (e) => {
    const dialog = ['updateModal', 'pickerModal', 'settingsSheet'].map(el).find((d) => !d.classList.contains('hidden'));
    if (!dialog) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (dialog.id === 'updateModal') closeUpdateModal();
      else if (dialog.id === 'pickerModal') closePicker();
      else closeSheet();
    } else if (e.key === 'Tab') {
      // 焦点留在弹层内循环
      const items = [...dialog.querySelectorAll('button, input, select')].filter((n) => !n.disabled && n.offsetParent);
      const edge = e.shiftKey ? items[0] : items.at(-1);
      if (document.activeElement === edge || !dialog.contains(document.activeElement)) {
        e.preventDefault();
        (e.shiftKey ? items.at(-1) : items[0])?.focus();
      }
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      schedulePoll(200);
    }
  });
}

function reportClientError(message, source = '', line = null, col = null, stack = '') {
  try {
    void fetch('/api/client-error', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: String(message || 'Unknown error').slice(0, 500),
        source: String(source || '').slice(0, 200),
        line,
        col,
        stack: String(stack || '').slice(0, 600),
      }),
    });
  } catch {
    // ignore error reporting failure
  }
}

window.addEventListener('error', (event) => {
  reportClientError(event.message, event.filename, event.lineno, event.colno, event.error?.stack || '');
});
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason;
  reportClientError(
    reason instanceof Error ? reason.message : String(reason),
    'unhandledrejection',
    null,
    null,
    reason instanceof Error ? reason.stack || '' : '',
  );
});

function setBuildSource(nextSource) {
  if (nextSource !== 'qq101' && nextSource !== 'opgg') return;
  if (appState.buildSource === nextSource) return;
  appState.buildSource = nextSource;
  savePrefs();

  // 清空当前置顶备战卡片旧数据源数据，避免切换失败时误显示旧源内容
  appState.matchBuild.data = null;
  appState.matchBuild.error = null;
  appState.matchBuild.runeIdx = null;
  void syncMatchBuildPanel(true);

  // 同步刷新下方所有已展开的候选英雄出装抽屉
  for (const rec of appState.lastRecommendations || []) {
    const baseKey = `${rec.championKey}-${rec.role}`;
    if (appState.expandedKeys.has(baseKey)) {
      void ensureBuildLoaded(rec);
    }
  }
}

function resolveLockedSelfContext() {
  if (appState.mode === 'live') {
    const cs = appState.liveChampSelect;
    if (!cs?.inChampSelect) return null;
    const self = (cs.myTeam || []).find((p) => p && p.isSelf);
    if (!self || !self.locked || !self.championId || self.championId <= 0) return null;
    const role = appState.roleManuallyPicked
      ? appState.myRole
      : typeof self.role === 'number' && self.role >= 0 && self.role <= 4
        ? self.role
        : appState.myRole;
    const enemyPicks = (cs.theirTeam || [])
      .filter((p) => p && p.championId > 0)
      .map((p) => ({
        championKey: String(p.championId),
        role: typeof p.role === 'number' && p.role >= 0 && p.role <= 4 ? p.role : null,
      }));
    return { championId: Number(self.championId), role, enemyPicks };
  }

  const slot = appState.sim.myTeam[appState.myRole];
  if (!slot || !slot.championId || slot.championId <= 0) return null;
  const enemyPicks = (appState.sim.theirTeam || [])
    .filter((p) => p && p.championId > 0)
    .map((p) => ({ championKey: String(p.championId), role: null }));
  return { championId: Number(slot.championId), role: appState.myRole, enemyPicks };
}

function renderMatchBuildPanel() {
  const panel = el('matchBuildPanel');
  if (!panel) return;
  const ctx = resolveLockedSelfContext();
  if (!ctx) {
    panel.classList.add('hidden');
    return;
  }
  panel.classList.toggle('hidden', appState.stageView !== 'build');
  panel.replaceChildren();

  const mb = appState.matchBuild;
  const champMeta = appState.champByKey.get(String(ctx.championId));
  const champName = champMeta?.zhName || mb.data?.zhName || String(ctx.championId);
  const champImgId = champMeta?.id || mb.data?.championNameId || '';
  const roleName = ROLE_NAMES[ctx.role] || '';
  const isCollapsed = mb.collapsedForChamp === String(ctx.championId);
  const source = appState.buildSource;
  const opponent = mb.data?.opponent;

  // 头部
  const head = makeEl('div', 'mb-head');
  const titleText = makeEl('div', 'mb-title-text');
  let subText = '随敌方阵容动态更新';
  if (mb.data?.matchupApplied && opponent) subText = `已启用 OP.GG 对位数据（对 ${opponent.zhName}）`;
  else if (mb.data?.matchupFallback && opponent) subText = `对 ${opponent.zhName} 的样本偏少，已改用常规数据并按敌方阵容重排`;
  else if (opponent) subText = `对位 ${opponent.zhName} · 随敌方阵容动态更新`;
  titleText.append(makeEl('h2', '', `${champName} · ${roleName}`), makeEl('p', 'panel-sub', subText));
  const collapseBtn = makeEl('button', 'btn small', isCollapsed ? '展开' : '收起');
  collapseBtn.type = 'button';
  collapseBtn.ariaExpanded = String(!isCollapsed);
  collapseBtn.onclick = () => {
    mb.collapsedForChamp = isCollapsed ? null : String(ctx.championId);
    renderMatchBuildPanel();
  };
  const actions = makeEl('div', 'mb-actions');
  actions.append(
    createSourceTabs([
      ['qq101', '国服 101'],
      ['opgg', 'OP.GG 对位'],
    ]),
    collapseBtn,
  );
  head.append(createAvatar({ id: champImgId, zhName: champName }, true), titleText, actions);
  panel.appendChild(head);

  // 敌方画像标签条
  const badges = mb.data?.enemyProfile?.badges || [];
  if (badges.length > 0) {
    const badgeRow = makeEl('div', 'mb-badges');
    badgeRow.append(...badges.map((b) => makeEl('span', `mb-badge mb-badge-${b.tone || 'neutral'}`, b.text)));
    panel.appendChild(badgeRow);
  }

  // 敌方摇摆位分路概率（备战视图顶部无需滚动即可直接查看）
  const flexProbSource = mb.data?.enemyRoleProbabilities || appState.enemyRoleProbabilities;
  const flexStrip = makeEl('div', 'mb-flex-strip');
  for (const ep of ctx.enemyPicks || []) {
    if (ep.role !== null && ep.role !== undefined) continue;
    const { allEntries, visibleEntries, isFlex } = getFlexRoleEntries(ep.championKey, flexProbSource);
    if (!isFlex) continue;
    const item = makeEl('div', 'mb-flex-item');
    item.title = `分路概率加权：${allEntries.map((e) => `${ROLE_NAMES[e.r]} ${Math.round(e.prob * 100)}%`).join(' / ')}`;
    item.append(
      makeEl('span', 'mb-flex-champ', appState.champByKey.get(String(ep.championKey))?.zhName || String(ep.championKey)),
      ...createFlexProbs(visibleEntries),
    );
    flexStrip.appendChild(item);
  }
  if (flexStrip.childNodes.length > 0) {
    flexStrip.prepend(makeEl('span', 'mb-flex-label', '敌方摇摆位'));
    panel.appendChild(flexStrip);
  }

  if (isCollapsed) return;
  const body = makeEl('div', 'mb-body');
  panel.appendChild(body);

  if (mb.loading) {
    body.appendChild(
      makeEl('div', 'build-loading', source === 'opgg' ? '正在获取 OP.GG 对位符文与出装...' : '正在根据敌方阵容计算本局备战方案...'),
    );
  }
  if (mb.error) {
    const errDiv = makeEl('div', 'build-error');
    const retry = makeEl('button', 'btn small', '重试');
    retry.type = 'button';
    retry.onclick = () => {
      void syncMatchBuildPanel(true);
    };
    errDiv.append(makeEl('span', '', `加载失败：${mb.error}`), retry);
    if (source === 'opgg') {
      const fbBtn = makeEl('button', 'btn small', '切回国服 101');
      fbBtn.type = 'button';
      fbBtn.onclick = () => setBuildSource('qq101');
      errDiv.appendChild(fbBtn);
    }
    body.appendChild(errDiv);
  }
  if (!mb.data?.build) return;

  const data = mb.data;
  const build = data.build;
  const recRuneIdx = Number(data.recommendedRuneIdx || 0);
  const activeRuneIdx = Math.min(
    typeof mb.runeIdx === 'number' ? mb.runeIdx : recRuneIdx,
    Math.max(0, (build.runes?.length || 1) - 1),
  );
  const addSection = (title) => {
    const sec = makeEl('section', 'build-section');
    sec.appendChild(makeEl('h3', '', title));
    body.appendChild(sec);
    return sec;
  };

  // 1. 符文
  if (build.runes?.length > 0) {
    const rune = build.runes[activeRuneIdx];
    const sec = addSection('符文');
    const rHead = makeEl('div', 'build-sec-head');
    rHead.append(
      createRuneTabs(
        build.runes,
        activeRuneIdx,
        (r, idx) => `${idx === recRuneIdx ? '推荐' : `方案${idx + 1}`} · ${r.winratePct.toFixed(1)}%`,
        (idx) => {
          mb.runeIdx = idx;
          renderMatchBuildPanel();
        },
      ),
      createApplyRuneButton(rune, champName, roleName),
    );
    sec.append(rHead, makeEl('div', 'rune-name', describeRune(rune)), createRuneRow(rune));
    const tips = [...(data.runeReasons || []), ...(data.shardTips || [])].filter(Boolean);
    if (tips.length > 0) sec.appendChild(makeEl('p', 'mb-tip', tips.join(' · ')));
  }

  // 2. 召唤师技能与加点
  if (build.summonerSpells?.length || build.skillMastery?.length) {
    const sec = addSection('技能');
    sec.appendChild(createSpellSkillRow(build, 1));
    const spTips = [data.spellTip, data.starterTip].filter(Boolean);
    if (spTips.length > 0) sec.appendChild(makeEl('p', 'mb-tip', spTips.join(' · ')));
  }

  // 3. 出装路线
  const itemRows = makeEl('div', 'build-item-rows');
  const appendRow = (label, list, highlightIdx = -1, extraTip = '') => {
    if (!list || list.length === 0) return;
    const line = makeEl('div', 'build-item-line');
    line.appendChild(makeEl('span', 'build-item-label', label));
    list.forEach((entry, idx) => {
      const combo = makeEl('div', `build-combo${idx === highlightIdx ? ' recommended' : ''}`);
      if (idx === highlightIdx) combo.title = '本局推荐';
      (entry.items || []).forEach((it) => combo.appendChild(makeImg(it.icon, 'item-icon', it.name)));
      combo.appendChild(makeEl('span', 'build-stat', `${entry.winratePct.toFixed(1)}%`));
      line.appendChild(combo);
    });
    itemRows.appendChild(line);
    if (extraTip) itemRows.appendChild(makeEl('p', 'mb-tip indent', extraTip));
  };
  appendRow('出门', (build.starterItems || []).slice(0, 2));
  appendRow('鞋子', (build.boots || []).slice(0, 3), Number(data.recommendedBootIdx || 0), [data.bootReason, data.bootSwapTip].filter(Boolean).join(' · '));
  appendRow('核心', (build.coreItems || []).slice(0, 2));
  if (itemRows.childNodes.length > 0) addSection('出装').appendChild(itemRows);

  // 4. 本局针对备选大件
  if (data.situationalItems?.length > 0) {
    const grid = makeEl('div', 'mb-sit-grid');
    data.situationalItems.forEach((it) => {
      const card = makeEl('div', 'mb-sit-item');
      const text = makeEl('div', 'mb-sit-text');
      const name = makeEl('div', 'mb-sit-name', it.name);
      name.appendChild(makeEl('span', 'mb-sit-tag', it.reasonTag));
      text.append(name, makeEl('div', 'panel-sub', it.reasonText));
      card.append(makeImg(it.icon, 'item-icon', it.name), text);
      grid.appendChild(card);
    });
    addSection('针对敌方的备选大件').appendChild(grid);
  }
}

async function syncMatchBuildPanel(force = false) {
  const mb = appState.matchBuild;
  const ctx = resolveLockedSelfContext();
  if (!ctx) {
    if (mb.abort) {
      mb.abort.abort();
      mb.abort = null;
    }
    mb.key = '';
    mb.champKey = null;
    mb.lastRole = null;
    mb.lastSource = null;
    mb.lastDataSource = null;
    mb.lastTier = null;
    mb.data = null;
    mb.error = null;
    mb.loading = false;
    mb.runeIdx = null;
    renderMatchBuildPanel();
    return;
  }

  const champStr = String(ctx.championId);
  const reqSource = appState.buildSource === 'opgg' ? 'opgg' : 'qq101';
  const reqDs = appState.dataSource;
  const reqTier = getEffectiveBuildTier(reqSource);
  if (
    mb.champKey !== champStr ||
    mb.lastRole !== ctx.role ||
    mb.lastSource !== reqSource ||
    mb.lastDataSource !== reqDs ||
    mb.lastTier !== reqTier
  ) {
    if (mb.champKey !== champStr) {
      mb.collapsedForChamp = null;
    }
    mb.champKey = champStr;
    mb.lastRole = ctx.role;
    mb.lastSource = reqSource;
    mb.lastDataSource = reqDs;
    mb.lastTier = reqTier;
    mb.data = null;
    mb.runeIdx = null;
  }

  const enemyKeyPart = ctx.enemyPicks
    .map((p) => `${p.championKey}:${p.role ?? -1}`)
    .sort()
    .join(',');
  const reqKey = `${champStr}-${ctx.role}-${reqSource}-${reqDs}-${reqTier}-${enemyKeyPart}`;

  if (!force && mb.key === reqKey && (mb.data || mb.loading)) {
    renderMatchBuildPanel();
    return;
  }

  if (mb.abort) {
    mb.abort.abort();
  }
  const controller = new AbortController();
  mb.abort = controller;
  mb.key = reqKey;
  mb.loading = true;
  mb.error = null;
  renderMatchBuildPanel();

  try {
    const res = await fetch('/api/match-build', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        championId: ctx.championId,
        role: ctx.role,
        source: reqSource,
        dataSource: appState.dataSource,
        cnTier: appState.cnTier,
        enemyPicks: ctx.enemyPicks,
      }),
      signal: controller.signal,
    });
    const data = await res.json();
    if (controller.signal.aborted) return;
    if (!res.ok || !data?.ok) {
      mb.error = data?.error || `HTTP ${res.status}`;
      mb.loading = false;
      renderMatchBuildPanel();
      return;
    }
    mb.data = data;
    if (data.predictedEnemyRoles) {
      appState.predictedEnemyRoles = data.predictedEnemyRoles;
    }
    if (data.enemyRoleProbabilities) {
      appState.enemyRoleProbabilities = data.enemyRoleProbabilities;
    }
    mb.runeIdx = typeof data.recommendedRuneIdx === 'number' ? data.recommendedRuneIdx : 0;
    mb.error = null;
    mb.loading = false;
    renderBoard();
    renderMatchBuildPanel();
  } catch (err) {
    if (err?.name === 'AbortError') return;
    mb.error = err?.message || '网络异常';
    mb.loading = false;
    renderMatchBuildPanel();
  } finally {
    if (mb.abort === controller) {
      mb.abort = null;
    }
  }
}

async function init() {
  let presence = new EventSource('/api/panel-presence');
  window.addEventListener('pagehide', () => presence.close());
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) presence = new EventSource('/api/panel-presence');
  });
  loadPrefs();
  bindEvents();
  void syncAutoAcceptPrefs();
  void syncUiPrefs();
  void syncDataSourcePrefs({ triggerRefresh: true });
  renderRoleTabs();
  renderBoard();
  renderStageLayout();
  await loadChampions();
  await pollState();
  await fetchRecommendations();
  void syncMatchBuildPanel();
}

void init();
