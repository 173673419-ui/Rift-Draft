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

function createAvatar(champ, large = false) {
  const wrap = document.createElement('div');
  wrap.className = `avatar${large ? ' lg' : ''}`;
  const fallbackText = (champ?.zhName || champ?.name || '?').slice(0, 1);
  if (!champ?.id) {
    wrap.textContent = fallbackText;
    return wrap;
  }
  const img = document.createElement('img');
  img.className = `avatar${large ? ' lg' : ''}`;
  // 优先走腾讯 gtimg 国内 CDN（免代理秒开），失败再回退 DDragon，再失败显示首字
  img.src = gtimgChampIconUrl(champ.id);
  img.alt = champ.zhName || champ.name;
  img.loading = 'lazy';
  let triedDdragon = false;
  img.onerror = () => {
    if (!triedDdragon) {
      triedDdragon = true;
      img.src = ddragonIconUrl(champ.id);
      return;
    }
    const fb = document.createElement('div');
    fb.className = `avatar${large ? ' lg' : ''}`;
    fb.textContent = fallbackText;
    img.replaceWith(fb);
  };
  return img;
}

function fmtSigned(num, digits = 1, suffix = '') {
  const n = Number(num || 0);
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toFixed(digits)}${suffix}`;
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
    btn.classList.toggle('active', btn.dataset.stage === view);
  }
  const dot = el('buildReadyDot');
  if (dot) dot.classList.toggle('hidden', !lockedCtx);

  const lobbyPanel = el('lobbyPanel');
  const draftPanel = document.querySelector('.draft-panel');
  const controlsPanel = document.querySelector('.controls-panel');
  const banPanel = document.querySelector('.ban-panel');
  const recPanel = document.querySelector('.rec-panel');
  const mbPanel = el('matchBuildPanel');
  const buildEmpty = el('buildEmptyPanel');

  if (lobbyPanel) lobbyPanel.classList.toggle('hidden', view !== 'lobby');
  if (draftPanel) draftPanel.classList.toggle('hidden', view !== 'draft' && view !== 'build');
  if (controlsPanel) controlsPanel.classList.toggle('hidden', view === 'build');
  if (banPanel) banPanel.classList.toggle('hidden', view !== 'draft');
  if (recPanel) recPanel.classList.toggle('hidden', view !== 'draft');

  if (view === 'build') {
    if (mbPanel) mbPanel.classList.toggle('hidden', !lockedCtx);
    if (buildEmpty) buildEmpty.classList.toggle('hidden', Boolean(lockedCtx));
  } else if (view === 'draft') {
    if (mbPanel) mbPanel.classList.add('hidden');
    if (buildEmpty) buildEmpty.classList.add('hidden');
  } else {
    if (mbPanel) mbPanel.classList.add('hidden');
    if (buildEmpty) buildEmpty.classList.add('hidden');
  }
}

function renderLobbyPanel(status) {
  const box = el('lobbyPartySummary');
  const note = el('lobbyAutoAcceptNote');
  if (!box) return;
  box.textContent = '';

  const p = status?.party;
  if (!status?.lcu?.connected) {
    box.textContent = status?.lcu?.elevatedHint
      ? '检测到 LOL 客户端正在运行，但无法读取启动参数（可能需管理员权限重启本工具）。'
      : '尚未检测到 LOL 客户端。启动国服客户端后会自动同步状态与战绩；也可以先点“打开离线模拟试摆”。';
  } else if (p?.premadeCount > 0) {
    const h = p.history;
    const head = document.createElement('div');
    head.textContent =
      h && h.games > 0
        ? `当前房间开黑 ${p.partySize} 人 · 历史同排 ${h.games} 局 ${h.wins} 胜（${h.winrate.toFixed(0)}%）`
        : `当前房间开黑 ${p.partySize} 人 · 近期排位暂无同排记录`;
    box.appendChild(head);
    if (h?.topPairings?.length > 0) {
      const sub = document.createElement('div');
      sub.className = 'rec-sub';
      sub.style.marginTop = '4px';
      sub.textContent = `拿手组合：${h.topPairings
        .slice(0, 3)
        .map((tp) => `${tp.selfZhName}+${tp.allyZhName} ${tp.games}局${tp.wins}胜(${tp.winrate.toFixed(0)}%)`)
        .join(' · ')}`;
      box.appendChild(sub);
    }
  } else {
    box.textContent = '当前在客户端大厅（单排）。匹配进入选人界面后会自动弹出并切换到「BP 选人」视图。';
  }

  if (note) {
    note.textContent = status?.autoAccept?.enabled
      ? `自动接受已开启（${status.autoAccept.maxDelaySec === 0 ? '立即' : `${status.autoAccept.maxDelaySec}秒内拟人随机`}）`
      : '自动接受已关闭（保持纯只读）';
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
  btn.className = 'btn-apply-rune';
  btn.textContent = '一键配符文';
  btn.title = '写入客户端 RiftDraft 专用符文页并设为当前页（不破坏官方预设页）';
  btn.onclick = async () => {
    const payload = buildRunePagePayload(rune, champName, roleLabel);
    if (!payload) {
      btn.className = 'btn-apply-rune err';
      btn.textContent = '符文数据不全';
      return;
    }
    btn.disabled = true;
    btn.className = 'btn-apply-rune';
    btn.textContent = '写入中...';
    try {
      const res = await fetch('/api/apply-runes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        btn.className = 'btn-apply-rune ok';
        btn.textContent = '已应用 ✓';
        btn.title = `已写入并切换至「${data.pageName}」`;
      } else {
        btn.className = 'btn-apply-rune err';
        btn.textContent = '应用失败';
        btn.title = data?.error || `HTTP ${res.status}`;
      }
    } catch (err) {
      btn.className = 'btn-apply-rune err';
      btn.textContent = '请求失败';
      btn.title = err?.message || '网络错误';
    } finally {
      btn.disabled = false;
      setTimeout(() => {
        if (btn.isConnected && btn.textContent !== '写入中...') {
          btn.className = 'btn-apply-rune';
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
      topBtn.className = 'btn-ghost has-update';
      topBtn.textContent = '更新中...';
    } else if (!upgradedToNewVer && updater.deferredForChampSelect && updater.hasUpdate && updater.latestVersion) {
      topBtn.className = 'btn-ghost has-update';
      topBtn.textContent = `待更新 v${updater.latestVersion}`;
    } else if (!upgradedToNewVer && updater.hasUpdate && updater.latestVersion) {
      topBtn.className = 'btn-ghost has-update';
      topBtn.textContent = `发现 v${updater.latestVersion}`;
    } else {
      topBtn.className = 'btn-ghost';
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
    lcuPill.textContent = `LCU 已连接 (${srv})`;
  } else {
    lcuPill.className = 'pill warn';
    lcuPill.textContent = status.lcu?.elevatedHint ? 'LCU 权限受限' : 'LCU 未连接';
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
      banner.textContent = '当前在客户端大厅。进入选人界面会自动同步；也可以点右上角“离线模拟”先用你的真实战绩试摆阵容。';
    }
  } else if (appState.mode === 'live' && !status.lcu?.connected) {
    banner.className = 'banner';
    banner.textContent = status.lcu?.elevatedHint
      ? '检测到 LOL 客户端正在运行，但无法读取启动参数（可能为管理员启动）。可重启本工具为管理员，或先用“离线模拟”。'
      : '尚未检测到 LOL 客户端。你可以打开国服客户端，或先切到“离线模拟”模式测试。';
  } else {
    banner.className = 'banner hidden';
    banner.textContent = '';
  }
  renderLobbyPanel(status);
  renderUpdaterStatus(status.updater);
}

function renderRoleTabs() {
  for (const btn of document.querySelectorAll('#roleTabs .role-btn')) {
    btn.classList.toggle('active', Number(btn.dataset.role) === (appState.inspectRole ?? appState.myRole));
  }
  el('followTurnBtn').classList.toggle('hidden', appState.inspectRole == null);
}

function renderBoard() {
  const board = getEffectiveBoard();
  const isSim = appState.mode === 'sim';
  el('clearSimBtn').classList.toggle('hidden', !isSim);
  const partner = el('partnerRole');
  partner.classList.toggle('hidden', !isSim);
  for (const opt of partner.options) opt.disabled = opt.value === String(appState.myRole);
  if (partner.value === String(appState.myRole)) partner.value = '';
  el('addBanBtn').classList.toggle('hidden', !isSim);

  // Ally slots
  const allyWrap = el('allySlots');
  allyWrap.innerHTML = '';
  const carryHighlights = [];
  const riskHighlights = [];
  let loadedTmCount = 0;
  board.myTeam.forEach((p, idx) => {
    const row = document.createElement('div');
    const isSelf = p.isSelf || (p.role !== null && p.role === appState.myRole);
    const showChampId = p.championId || p.pickIntent || 0;
    const isHoveredOnly = !p.locked && showChampId > 0 && !isSim;
    row.className = `slot${isSelf ? ' self' : ''}${isHoveredOnly ? ' hovered' : ''}${isSim ? ' clickable' : ''}`;

    const topRow = document.createElement('div');
    topRow.className = 'slot-top';

    const roleSpan = document.createElement('span');
    roleSpan.className = 'slot-role';
    roleSpan.textContent = p.role !== null && p.role !== undefined ? ROLE_NAMES[p.role] : `#${idx + 1}`;
    topRow.appendChild(roleSpan);

    const champ = showChampId ? appState.champByKey.get(String(showChampId)) : null;
    if (champ) {
      topRow.appendChild(createAvatar(champ));
    }
    const nameSpan = document.createElement('span');
    nameSpan.className = `slot-name${champ ? '' : ' empty'}`;
    nameSpan.textContent = champ ? champ.zhName : isSim ? '点击选择' : '未选择';
    topRow.appendChild(nameSpan);

    if (isSelf) {
      const t = document.createElement('span');
      t.className = 'slot-tag';
      t.textContent = '我';
      topRow.appendChild(t);
    } else {
      if (p.isPartyMember) {
        const pt = document.createElement('span');
        pt.className = 'slot-tag party';
        pt.textContent = '开黑';
        pt.title = '同一房间组队开黑队友';
        topRow.appendChild(pt);
      }
      if (isHoveredOnly) {
        const t = document.createElement('span');
        t.className = 'slot-tag';
        t.textContent = '预选';
        topRow.appendChild(t);
      }
    }

    row.appendChild(topRow);

    // 实机同步模式下显示队友战绩卡片
    if (!isSim && !isSelf && appState.liveChampSelect?.inChampSelect && p.cellId !== undefined) {
      const tm = appState.teammatesByCellId?.[p.cellId];
      if (tm) {
        const tmRow = document.createElement('div');
        tmRow.className = 'slot-teammate';
        if (tm.partyHistory && tm.partyHistory.games > 0) {
          const ph = tm.partyHistory;
          const phEl = document.createElement('span');
          phEl.className = 'tm-party';
          phEl.textContent = `同排 ${ph.games}局 ${ph.winrate.toFixed(0)}%`;
          if (Array.isArray(ph.topPairings) && ph.topPairings.length > 0) {
            phEl.title = ph.topPairings
              .map((tp) => `${tp.selfZhName}+${tp.allyZhName} ${tp.games}局${tp.wins}胜 (${tp.winrate.toFixed(0)}%)`)
              .join('\n');
          }
          tmRow.appendChild(phEl);
        }
        const rolePool = tm.rolePool;
        if (rolePool && rolePool.champions.length > 0) {
          const poolEl = document.createElement('span');
          poolEl.className = 'tm-pool';
          poolEl.textContent =
            `${rolePool.roleLabel}池 ${rolePool.sampleGames}局${rolePool.reliable ? '' : '（样本少）'}：` +
            rolePool.champions.slice(0, 3).map((c) => `${c.zhName}(${c.games})`).join(' ');
          poolEl.title = [
            `${rolePool.roleLabel}英雄池：共同对局 ${rolePool.sharedGames} 局 + 近期单独对局 ${rolePool.recentGames} 局（近期权重更高，重复对局只计一次）`,
            ...rolePool.champions.map((c) => `${c.zhName} ${c.games}局${c.wins}胜`),
          ].join('\n');
          tmRow.appendChild(poolEl);
        }
        if (tm.status === 'anonymous') {
          const span = document.createElement('span');
          span.className = 'tm-anon';
          span.textContent = '匿名（隐藏 ID）';
          tmRow.appendChild(span);
        } else if (tm.status === 'loading') {
          const span = document.createElement('span');
          span.textContent = '查询战绩中...';
          tmRow.appendChild(span);
        } else if (tm.status === 'unavailable') {
          const span = document.createElement('span');
          span.textContent = '战绩不可用';
          tmRow.appendChild(span);
        } else if (tm.status === 'loaded') {
          if (tm.games === 0) {
            const span = document.createElement('span');
            span.textContent = '近期无有效对局';
            tmRow.appendChild(span);
          } else {
            loadedTmCount += 1;
            const roleLabel = p.role !== null && p.role !== undefined ? ROLE_NAMES[p.role] : `#${idx + 1}`;
            if (Array.isArray(tm.tags) && tm.tags.length > 0) {
              tm.tags.slice(0, 2).forEach((tg) => {
                const badge = document.createElement('span');
                badge.className = `tm-badge tm-badge-${tg.tone || 'info'}`;
                badge.textContent = tg.label;
                if (tg.tip) badge.title = tg.tip;
                tmRow.appendChild(badge);
              });
            }
            if (tm.tier === 'carry' || tm.isCurrentChampOtp) {
              const reason = tm.tier === 'carry' && tm.isCurrentChampOtp ? '大腿·绝活' : tm.tier === 'carry' ? '大腿' : '绝活';
              carryHighlights.push(`${roleLabel}(${reason})`);
            }
            const riskReasons = [];
            if (tm.isAutofill) riskReasons.push('补位');
            if (tm.isTilted) riskReasons.push('连败上头');
            if (tm.isPracticing) riskReasons.push('练英雄');
            if (tm.tier === 'risk') riskReasons.push('低迷');
            if (riskReasons.length > 0) {
              riskHighlights.push(`${roleLabel}(${riskReasons.slice(0, 2).join('·')})`);
            }

            const wrEl = document.createElement('span');
            wrEl.className = tm.tier === 'carry' ? 'tm-good' : tm.tier === 'risk' ? 'tm-bad' : '';
            const deathPart = typeof tm.avgDeaths === 'number' ? ` · 死${tm.avgDeaths.toFixed(1)}` : '';
            wrEl.textContent = `近${tm.games}场 ${tm.winrate.toFixed(0)}% · KDA ${tm.kda.toFixed(1)}${deathPart}`;
            const tipParts = [];
            if (typeof tm.qualityScore === 'number') tipParts.push(`数据评分 ${tm.qualityScore}/100`);
            if (typeof tm.avgKp === 'number') tipParts.push(`参团 ${tm.avgKp.toFixed(0)}%`);
            if (typeof tm.avgDmgPct === 'number') tipParts.push(`伤害占比 ${tm.avgDmgPct.toFixed(0)}%`);
            if (tipParts.length > 0) wrEl.title = tipParts.join(' · ');
            tmRow.appendChild(wrEl);

            if (tm.streak >= 2) {
              const sEl = document.createElement('span');
              sEl.className = 'tm-good';
              sEl.textContent = `${tm.streak}连胜`;
              tmRow.appendChild(sEl);
            } else if (tm.streak <= -2) {
              const sEl = document.createElement('span');
              sEl.className = 'tm-bad';
              sEl.textContent = `${Math.abs(tm.streak)}连败`;
              tmRow.appendChild(sEl);
            }

            if (tm.currentChampStats) {
              const cs = tm.currentChampStats;
              const cEl = document.createElement('span');
              cEl.className = 'tm-warn';
              cEl.textContent = `该英雄${cs.games}场${cs.wins}胜`;
              tmRow.appendChild(cEl);
            }

            if (tm.topChampions?.length && !rolePool?.champions.length) {
              const tops = document.createElement('span');
              tops.textContent = tm.topChampions.map((c) => `${c.zhName}(${c.games})`).join(' ');
              tmRow.appendChild(tops);
            }
          }
        }
        row.appendChild(tmRow);
      }
    }

    if (isSim) {
      row.onclick = () => openPicker({ type: 'ally', index: idx }, `我方 · ${ROLE_NAMES[p.role]}`);
    }
    allyWrap.appendChild(row);
  });

  // 汇总我方可见队友局势（纯辅助决策，不污染预测胜率）
  const outlookEl = el('teamOutlook');
  if (outlookEl) {
    if (!isSim && appState.liveChampSelect?.inChampSelect && loadedTmCount > 0 && (carryHighlights.length > 0 || riskHighlights.length > 0)) {
      const parts = [];
      if (carryHighlights.length > 0) parts.push(carryHighlights.join(' · '));
      if (riskHighlights.length > 0) parts.push(riskHighlights.join(' · '));
      let advice = '';
      if (carryHighlights.length > 0 && riskHighlights.length === 0) {
        advice = ' → 可偏功能/保核配合';
        outlookEl.className = 'team-outlook good';
      } else if (riskHighlights.length > 0 && carryHighlights.length === 0) {
        advice = ' → 建议选能独立带节奏/兜底英雄';
        outlookEl.className = 'team-outlook warn';
      } else {
        advice = ' → 建议围绕大腿打、防风险路崩盘';
        outlookEl.className = 'team-outlook neutral';
      }
      outlookEl.textContent = `队友局势：${parts.join(' | ')}${advice}`;
    } else {
      outlookEl.className = 'team-outlook hidden';
      outlookEl.textContent = '';
    }
  }

  // Enemy slots
  const enemyWrap = el('enemySlots');
  enemyWrap.innerHTML = '';
  board.theirTeam.forEach((p, idx) => {
    const row = document.createElement('div');
    row.className = `slot${isSim ? ' clickable' : ''}`;
    const topRow = document.createElement('div');
    topRow.className = 'slot-top';
    const champ = p.championId ? appState.champByKey.get(String(p.championId)) : null;
    const predRole =
      p.role !== null && p.role !== undefined
        ? p.role
        : champ
          ? appState.predictedEnemyRoles[champ.key]
          : undefined;

    const roleSpan = document.createElement('span');
    roleSpan.className = 'slot-role';
    roleSpan.textContent = predRole !== undefined ? ROLE_NAMES[predRole] : `#${idx + 1}`;
    topRow.appendChild(roleSpan);

    if (champ) {
      topRow.appendChild(createAvatar(champ));
    }
    const nameSpan = document.createElement('span');
    nameSpan.className = `slot-name${champ ? '' : ' empty'}`;
    nameSpan.textContent = champ ? champ.zhName : isSim ? '点击选择' : '未选择';
    topRow.appendChild(nameSpan);

    let flexRow = null;
    if (champ && (p.role === null || p.role === undefined)) {
      const { allEntries, visibleEntries, isFlex } = getFlexRoleEntries(champ.key);
      if (isFlex) {
        roleSpan.classList.add('flex');
        const fullTip = `分路概率加权：${allEntries.map((e) => `${ROLE_NAMES[e.r]} ${Math.round(e.prob * 100)}%`).join(' / ')}`;
        const flexTag = document.createElement('span');
        flexTag.className = 'slot-tag flex';
        flexTag.textContent = '摇摆';
        flexTag.title = fullTip;
        topRow.appendChild(flexTag);

        flexRow = document.createElement('div');
        flexRow.className = 'slot-flex-probs';
        flexRow.title = fullTip;
        visibleEntries.forEach((e, i) => {
          const pct = Math.round(e.prob * 100);
          const pill = document.createElement('span');
          pill.className = `flex-prob-pill${i === 0 ? ' primary' : ''}`;
          const txt = document.createElement('span');
          txt.textContent = `${ROLE_NAMES[e.r]} ${pct}%`;
          const bar = document.createElement('span');
          bar.className = 'flex-prob-bar';
          bar.style.width = `${Math.max(4, Math.min(100, pct))}%`;
          pill.append(txt, bar);
          flexRow.appendChild(pill);
        });
      }
    }

    row.appendChild(topRow);
    if (flexRow) {
      row.appendChild(flexRow);
    }

    if (isSim) {
      row.onclick = () => openPicker({ type: 'enemy', index: idx }, `敌方 #${idx + 1}`);
    }
    enemyWrap.appendChild(row);
  });

  // Bans
  const bansWrap = el('bansList');
  bansWrap.innerHTML = '';
  if (!board.bans || board.bans.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'label';
    empty.textContent = '暂无';
    bansWrap.appendChild(empty);
  } else {
    board.bans.forEach((bid, idx) => {
      const champ = appState.champByKey.get(String(bid));
      const chip = document.createElement('span');
      chip.className = 'ban-chip';
      chip.textContent = champ ? champ.zhName : String(bid);
      if (isSim) {
        const x = document.createElement('button');
        x.textContent = '×';
        x.onclick = () => {
          appState.sim.bans.splice(idx, 1);
          renderBoard();
          void fetchRecommendations();
        };
        chip.appendChild(x);
      }
      bansWrap.appendChild(chip);
    });
  }
}

function makeChip(label, elo, wrDelta) {
  const span = document.createElement('span');
  const cls = elo > 0.5 ? 'pos' : elo < -0.5 ? 'neg' : '';
  span.className = `chip ${cls}`;
  span.textContent = `${label} ${fmtSigned(wrDelta, 1, '%')}`;
  span.title = `${elo > 0 ? '+' : ''}${elo.toFixed(1)} Elo`;
  return span;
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
    textEl.textContent = '暂未选择队友';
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

function renderBanSuggestions(banSuggestions, banContext) {
  const wrap = el('banRecList');
  const sub = el('banSub');
  if (sub) {
    const hover = banContext?.hoveredSelf;
    if (!banContext || banContext.scope === 'lane') {
      sub.textContent = hover
        ? `已针对预选「${hover.zhName}」加权 · 结合英雄池与苦主`
        : '结合版本克制 + 你的英雄池与历史苦主';
    } else if (banContext.teammatePoolsUsed > 0) {
      sub.textContent = hover
        ? `已针对预选「${hover.zhName}」加权 · 结合 ${banContext.teammatePoolsUsed} 名队友常用池`
        : `全图威胁 · 已结合 ${banContext.teammatePoolsUsed} 名队友常用池`;
    } else {
      sub.textContent = hover
        ? `已针对预选「${hover.zhName}」加权 · 全图威胁`
        : '全图版本与阵容威胁（可见队友局将自动结合队友常用池）';
    }
  }
  const isSim = appState.mode === 'sim';
  if (!Array.isArray(banSuggestions) || banSuggestions.length === 0) {
    wrap.innerHTML = '<div class="empty-state small">暂无 Ban 位推荐</div>';
    return;
  }
  wrap.innerHTML = '';
  banSuggestions.forEach((b) => {
    const card = document.createElement('div');
    card.className = `ban-rec-card${isSim ? ' clickable' : ''}`;
    if (isSim) {
      card.title = '点击添加到模拟禁用 (Ban) 列表';
      card.onclick = () => {
        const cid = Number(b.championKey);
        if (!appState.sim.bans.includes(cid)) {
          appState.sim.bans.push(cid);
          renderBoard();
          void fetchRecommendations();
        }
      };
    }

    card.appendChild(createAvatar({ id: b.championId, zhName: b.zhName }));

    const body = document.createElement('div');
    body.className = 'ban-rec-body';

    const title = document.createElement('div');
    title.className = 'ban-rec-title';
    const nameEl = document.createElement('span');
    nameEl.textContent = b.zhName;
    const roleEl = document.createElement('span');
    roleEl.className = 'ban-rec-role';
    roleEl.textContent = b.roleLabel;
    title.append(nameEl, roleEl);
    body.appendChild(title);

    const reasons = document.createElement('div');
    reasons.className = 'ban-rec-reasons';
    reasons.textContent = (b.reasons || []).slice(0, 2).join(' · ');
    reasons.title = (b.reasons || []).join(' · ');
    body.appendChild(reasons);

    card.appendChild(body);
    wrap.appendChild(card);
  });
}

function makeImg(src, cls, alt) {
  const img = document.createElement('img');
  img.className = cls;
  img.src = src;
  img.alt = alt || '';
  img.title = alt || '';
  img.loading = 'lazy';
  img.onerror = () => {
    img.style.visibility = 'hidden';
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

function renderBuildDrawer(drawer, baseKey, rec) {
  drawer.innerHTML = '';
  const source = appState.buildSource;
  const cacheKey = getBuildCacheKey(rec, source);
  const entry = appState.buildCache.get(cacheKey);

  // 顶部数据源切换栏（国服 101 免代理 / OP.GG）
  const srcBar = document.createElement('div');
  srcBar.className = 'build-sec-head';
  const srcLabel = document.createElement('span');
  srcLabel.className = 'build-sec-title';
  srcLabel.textContent = '数据源';
  const srcTabs = document.createElement('div');
  srcTabs.className = 'rune-tabs';
  [
    { id: 'qq101', label: '国服 101 (免代理)' },
    { id: 'opgg', label: 'OP.GG' },
  ].forEach((opt) => {
    const b = document.createElement('button');
    b.className = `rune-tab${source === opt.id ? ' active' : ''}`;
    b.textContent = opt.label;
    b.onclick = () => {
      setBuildSource(opt.id);
    };
    srcTabs.appendChild(b);
  });
  srcBar.append(srcLabel, srcTabs);
  drawer.appendChild(srcBar);

  if (!entry || entry.loading) {
    const div = document.createElement('div');
    div.className = 'build-loading';
    div.textContent =
      source === 'qq101'
        ? '正在从腾讯 101 按需加载出装与符文...'
        : '正在从 OP.GG 按需加载出装与符文...';
    drawer.appendChild(div);
    return;
  }
  if (entry.error || !entry.data?.ok || !entry.data?.build) {
    const div = document.createElement('div');
    div.className = 'build-error';
    const msg = document.createElement('span');
    msg.textContent = `加载失败：${entry.error || entry.data?.error || '暂无数据'} `;
    const retryBtn = document.createElement('button');
    retryBtn.className = 'btn-ghost small';
    retryBtn.textContent = '重试';
    retryBtn.onclick = () => {
      appState.buildCache.delete(cacheKey);
      void ensureBuildLoaded(rec);
    };
    div.append(msg, retryBtn);
    drawer.appendChild(div);
    return;
  }

  const build = entry.data.build;
  const activeRuneIdx = Math.min(entry.runeIdx || 0, Math.max(0, (build.runes?.length || 1) - 1));

  // 1. 符文区块
  if (build.runes && build.runes.length > 0) {
    const sec = document.createElement('div');
    sec.className = 'build-section';

    const head = document.createElement('div');
    head.className = 'build-sec-head';
    const title = document.createElement('span');
    title.className = 'build-sec-title';
    title.textContent = '推荐符文';
    head.appendChild(title);

    const tabs = document.createElement('div');
    tabs.className = 'rune-tabs';
    build.runes.slice(0, 3).forEach((r, idx) => {
      const btn = document.createElement('button');
      btn.className = `rune-tab${idx === activeRuneIdx ? ' active' : ''}`;
      btn.textContent = `方案${idx + 1} · ${r.winratePct.toFixed(1)}% (${r.pickRatePct.toFixed(0)}%)`;
      btn.onclick = () => {
        entry.runeIdx = idx;
        renderBuildDrawer(drawer, cacheKey, rec);
      };
      tabs.appendChild(btn);
    });
    head.append(tabs, createApplyRuneButton(build.runes[activeRuneIdx], rec.zhName, rec.roleLabel));
    sec.appendChild(head);

    const rune = build.runes[activeRuneIdx];
    const row = document.createElement('div');
    row.className = 'rune-row';

    const primaryGroup = document.createElement('div');
    primaryGroup.className = 'rune-group';
    if (rune.primaryPage?.icon) {
      primaryGroup.appendChild(makeImg(rune.primaryPage.icon, 'rune-icon page', rune.primaryPage.name));
    }
    (rune.primaryRunes || []).forEach((rn, i) => {
      primaryGroup.appendChild(
        makeImg(rn.icon, `rune-icon${i === 0 ? ' keystone' : ''}`, rn.name),
      );
    });
    row.appendChild(primaryGroup);

    const secondaryGroup = document.createElement('div');
    secondaryGroup.className = 'rune-group';
    if (rune.secondaryPage?.icon) {
      secondaryGroup.appendChild(makeImg(rune.secondaryPage.icon, 'rune-icon page', rune.secondaryPage.name));
    }
    (rune.secondaryRunes || []).forEach((rn) => {
      secondaryGroup.appendChild(makeImg(rn.icon, 'rune-icon', rn.name));
    });
    row.appendChild(secondaryGroup);

    if (rune.statMods?.length) {
      const modGroup = document.createElement('div');
      modGroup.className = 'rune-group';
      rune.statMods.forEach((m) => {
        modGroup.appendChild(makeImg(m.icon, 'rune-icon mod', m.name));
      });
      row.appendChild(modGroup);
    }

    sec.appendChild(row);
    drawer.appendChild(sec);
  }

  // 2. 召唤师技能 & 技能加点
  if ((build.summonerSpells && build.summonerSpells.length > 0) || (build.skillMastery && build.skillMastery.length > 0)) {
    const sec = document.createElement('div');
    sec.className = 'build-section';
    const row = document.createElement('div');
    row.className = 'spell-skill-row';

    if (build.summonerSpells?.length) {
      const spWrap = document.createElement('div');
      spWrap.className = 'inline-group';
      const lbl = document.createElement('span');
      lbl.className = 'build-sec-title';
      lbl.textContent = '技能';
      spWrap.appendChild(lbl);
      build.summonerSpells.slice(0, 2).forEach((spSet) => {
        const combo = document.createElement('div');
        combo.className = 'build-combo';
        (spSet.spells || []).forEach((sp) => {
          combo.appendChild(makeImg(sp.icon, 'item-icon sm', sp.name));
        });
        const st = document.createElement('span');
        st.className = 'build-stat';
        st.textContent = `${spSet.winratePct.toFixed(0)}%`;
        combo.appendChild(st);
        spWrap.appendChild(combo);
      });
      row.appendChild(spWrap);
    }

    if (build.skillMastery?.length) {
      const sk = build.skillMastery[0];
      const skWrap = document.createElement('div');
      skWrap.className = 'inline-group';
      const lbl = document.createElement('span');
      lbl.className = 'build-sec-title';
      lbl.textContent = '加点';
      skWrap.appendChild(lbl);

      const maxSpan = document.createElement('span');
      maxSpan.className = 'build-stat';
      maxSpan.style.color = '#e2e8f0';
      maxSpan.textContent = `主${(sk.maxOrder || []).join('>')}`;
      skWrap.appendChild(maxSpan);

      (sk.levelOrder || []).slice(0, 6).forEach((code, idx) => {
        const b = document.createElement('span');
        b.className = `skill-badge skill-${code}`;
        b.textContent = code;
        b.title = `${idx + 1} 级`;
        skWrap.appendChild(b);
      });
      row.appendChild(skWrap);
    }

    sec.appendChild(row);
    drawer.appendChild(sec);
  }

  // 3. 出装路线
  const itemRows = document.createElement('div');
  itemRows.className = 'build-item-rows';

  const appendItemComboRow = (label, list) => {
    if (!list || list.length === 0) return;
    const line = document.createElement('div');
    line.className = 'build-item-line';
    const lbl = document.createElement('span');
    lbl.className = 'build-item-label';
    lbl.textContent = label;
    line.appendChild(lbl);
    list.forEach((comboData) => {
      const combo = document.createElement('div');
      combo.className = 'build-combo';
      (comboData.items || []).forEach((it) => {
        combo.appendChild(makeImg(it.icon, 'item-icon', it.name));
      });
      const st = document.createElement('span');
      st.className = 'build-stat';
      st.textContent = `${comboData.winratePct.toFixed(0)}% (${comboData.pickRatePct.toFixed(0)}%)`;
      combo.appendChild(st);
      line.appendChild(combo);
    });
    itemRows.appendChild(line);
  };

  appendItemComboRow('出门', (build.starterItems || []).slice(0, 2));
  appendItemComboRow('鞋子', (build.boots || []).slice(0, 3));
  appendItemComboRow('核心', (build.coreItems || []).slice(0, 2));

  if (build.lastItems?.length) {
    const line = document.createElement('div');
    line.className = 'build-item-line';
    const lbl = document.createElement('span');
    lbl.className = 'build-item-label';
    lbl.textContent = '备选';
    line.appendChild(lbl);
    build.lastItems.slice(0, 5).forEach((it) => {
      const combo = document.createElement('div');
      combo.className = 'build-combo';
      combo.appendChild(makeImg(it.icon, 'item-icon', `${it.name} · 胜率 ${it.winratePct.toFixed(1)}%`));
      line.appendChild(combo);
    });
    itemRows.appendChild(line);
  }

  if (itemRows.children.length > 0) {
    const sec = document.createElement('div');
    sec.className = 'build-section';
    const title = document.createElement('span');
    title.className = 'build-sec-title';
    title.textContent = '推荐出装';
    sec.appendChild(title);
    sec.appendChild(itemRows);
    drawer.appendChild(sec);
  }

  const note = document.createElement('div');
  note.className = 'build-meta-note';
  const srcName = entry.data.sourceLabel || (entry.data.source === 'opgg' ? 'OP.GG 翡翠+' : '腾讯 101 国服');
  const fbNote = entry.data.fallbackFrom ? '（已自动回退）' : '';
  note.textContent = `数据来源：${srcName}${fbNote}${entry.data.cached ? ' · 已缓存' : ''}`;
  drawer.appendChild(note);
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
  panel.replaceChildren();
  const turn = data?.turn;
  panel.classList.toggle('hidden', !turn);
  if (!turn) return;
  const add = (parent, cls, text = '') => {
    const node = document.createElement('div');
    node.className = cls;
    node.textContent = text;
    parent.appendChild(node);
    return node;
  };
  const names = { active: '当前选人', preview: '选人预览', simulation: '模拟选人', manual: '手动查看' };
  if (turn.phase === 'complete' || turn.phase === 'unknown') {
    add(panel, 'turn-title', turn.phase === 'complete' ? '我方已锁定 · 可查看本局备战' : '等待确认剩余队友的分路');
    return;
  }
  const pair = turn.pair;
  const label = names[turn.phase];
  if (!pair || pair.mode === 'unavailable') {
    add(panel, 'turn-title', label + ' · ' + (turn.teammate ? '队友' : '本人') + data.myRoleLabel);
    if (pair) add(panel, 'turn-note', '没有可用的双人组合，可调整英雄池或分路筛选。');
    return;
  }
  const joint = pair.mode === 'joint';
  const head = add(panel, 'turn-head');
  add(head, 'turn-title', label + ' · ' + (joint ? '优先组合' : '各自推荐'));
  const delta = add(head, 'turn-delta', '阵容 ' + fmtSigned(pair.draftGain, 2) + ' · 协同 ' + fmtSigned(pair.synergyGain, 2) + ' Elo');
  delta.title = '候选组合与各自首选相比的阵容分差、双人协同分差。两项都超过 8 Elo 才优先展示组合。';
  const grid = add(panel, 'turn-grid');
  for (const side of pair.sides) {
    const cell = add(grid, 'turn-cell');
    const hero = add(cell, 'turn-hero');
    hero.appendChild(createAvatar(appState.champByKey.get(side.pick.championKey)));
    const info = add(hero, '');
    add(info, 'turn-label', side.label + (side === pair.sides[0] && !turn.teammate ? ' · 本人' : ' · 队友'));
    add(info, 'turn-name', side.pick.zhName);
    if (side.alternatives.length) add(cell, 'turn-note', '备选  ' + side.alternatives.map(c => c.zhName).join(' / '));
  }
  if (pair.mode === 'hint') {
    const best = pair.combinations[0];
    add(panel, 'turn-note', '可搭配  ' + best.left.zhName + ' + ' + best.right.zhName +
      ' · 协同 ' + fmtSigned(best.synergy, 1) + ' Elo · ' + Math.round(best.games) + ' 局');
  }
  if (joint) {
    for (const [i, combo] of pair.combinations.entries()) {
      const row = add(panel, 'turn-combo');
      add(row, '', (i ? '备选 ' + i : '首选') + ' · T' + combo.tier + '  ' + combo.left.zhName + ' + ' + combo.right.zhName);
      add(row, 'turn-note', '协同 ' + fmtSigned(combo.synergy, 1) + ' Elo · ' + Math.round(combo.games) + ' 局');
    }
  }
}

function renderRecommendations(data) {
  renderDraftTurn(data);
  appState.lastRecommendations = [];
  const list = el('recList');
  if (!data?.ok) {
    el('recTitle').textContent = '推荐英雄';
    el('recSub').textContent = '';
    el('teamWrLabel').textContent = '当前阵容胜率 --';
    renderDamageBar(null);
    renderBanSuggestions([], null);
    list.innerHTML = `<div class="empty-state">${data?.error || '暂无推荐'}</div>`;
    return;
  }

  renderDamageBar(data.teamDamage);
  renderBanSuggestions(data.banSuggestions, data.banContext);

  el('teamWrLabel').textContent = `当前阵容胜率 ${data.currentDraftWinrate.toFixed(1)}%`;
  if (['complete', 'unknown'].includes(data.turn?.phase)) {
    el('recTitle').textContent = '选人进度';
    el('recSub').textContent = '';
    list.replaceChildren();
    renderBanSuggestions([], null);
    return;
  }
  const forTeammate = data.turn?.teammate;
  el('recTitle').textContent = `${forTeammate ? '队友 · ' : ''}${data.myRoleLabel}推荐`;
  const poolNote =
    typeof data.totalEligibleCandidates === 'number' && data.totalEligibleCandidates !== data.totalCandidates
      ? ` / 全服合格 ${data.totalEligibleCandidates} 个`
      : '';
  const dsUsed = data.dataSourceUsed;
  const partialNote =
    dsUsed?.mode === 'hybrid' && typeof dsUsed.validLaneCount === 'number' && dsUsed.validLaneCount < 5
      ? ` (${dsUsed.validLaneCount}/5路)`
      : '';
  const dsLabel =
    dsUsed?.mode === 'hybrid'
      ? `${dsUsed.cnTierShortLabel || '国服'}${partialNote} 校准 + DG 交互`
      : dsUsed?.fallbackToGlobal
        ? '外服 DraftGap (国服回退)'
        : '外服 DraftGap 翡翠+';
  const boardLabel = data.candidateFilter?.includeNiche ? '含冷门' : '常规榜';
  const history = forTeammate ? '按队友英雄池，不套用本人战绩' : `位置缓存 ${data.roleTotalRawGames} 局 (${data.roleBaseWinrate.toFixed(1)}%)`;
  el('recSub').textContent = `${dsLabel} · ${history} · ${boardLabel} ${data.totalCandidates} 个${poolNote}`;

  if (data.recommendations.length === 0) {
    list.innerHTML = '<div class="empty-state">没有符合条件的英雄，可勾选“包含冷门”或调整英雄池筛选。</div>';
    return;
  }

  list.innerHTML = '';
  appState.lastRecommendations = Array.isArray(data.recommendations) ? data.recommendations : [];
  const tierSummaryByNum = new Map(
    (Array.isArray(data.tierSummary) ? data.tierSummary : []).map((t) => [t.tier, t]),
  );
  let lastTier = null;
  data.recommendations.forEach((rec, idx) => {
    const tierNum = Number(rec.tier || 1);
    if (tierNum !== lastTier) {
      lastTier = tierNum;
      const tInfo = tierSummaryByNum.get(tierNum);
      const divider = document.createElement('div');
      divider.className = `tier-divider tier-t${Math.min(tierNum, 4)}`;
      const tierTitle = tierNum === 1 ? '阵容首选层' : tierNum === 2 ? '次优层' : '备选层';
      const countText = tInfo ? `${tInfo.count} 位` : '';
      const wrText = tInfo ? `基准纯阵容 ${tInfo.topDraftWinrate.toFixed(1)}%` : '';
      divider.textContent = [
        `${rec.tierLabel || `T${tierNum}`} ${tierTitle}`,
        countText,
        wrText,
      ]
        .filter(Boolean)
        .join(' · ');
      list.appendChild(divider);
    }

    const cacheKey = `${rec.championKey}-${rec.role}`;
    const isExpanded = appState.expandedKeys.has(cacheKey);

    const card = document.createElement('div');
    card.className = 'rec-card';

    const topRow = document.createElement('div');
    topRow.className = 'rec-card-top';

    const rank = document.createElement('div');
    rank.className = 'rec-rank';
    rank.textContent = String(idx + 1);
    topRow.appendChild(rank);

    topRow.appendChild(createAvatar({ id: rec.championId, zhName: rec.zhName }, true));

    const main = document.createElement('div');
    main.className = 'rec-main';

    const titleRow = document.createElement('div');
    titleRow.className = 'rec-title-row';
    const tierBadge = document.createElement('span');
    tierBadge.className = `tier-badge tier-t${Math.min(tierNum, 4)}`;
    tierBadge.textContent = rec.tierLabel || `T${tierNum}`;
    const nameEl = document.createElement('span');
    nameEl.className = 'rec-name';
    nameEl.textContent = rec.zhName;
    const enEl = document.createElement('span');
    enEl.className = 'rec-en';
    enEl.textContent = rec.name;
    const displayTag = rec.personal?.displayTag || rec.personal?.tag || '熟练度未知';
    const tagEl = document.createElement('span');
    tagEl.className = `tag ${tagClass(displayTag)}`;
    tagEl.textContent = displayTag;
    titleRow.append(tierBadge, nameEl, enEl, tagEl);
    if (rec.lowPick) {
      const niche = document.createElement('span');
      niche.className = 'tag tag-rusty';
      niche.textContent = rec.niche ? '冷门分路' : '低登场';
      const interaction = rec.duoRating + rec.matchupRating;
      niche.title = `整路选取占比低于 1%，克制与配合净加分需达到 3 Elo 才能竞争 T1。本局合计 ${fmtSigned(interaction, 1)} Elo。`;
      titleRow.appendChild(niche);
    }

    if (rec.damageType && rec.damageType !== '未知') {
      const dmgTag = document.createElement('span');
      const dCls = rec.damageType === 'AP' ? 'tag-dmg-ap' : rec.damageType === 'AD' ? 'tag-dmg-ad' : 'tag-dmg-mix';
      dmgTag.className = `tag ${dCls}`;
      dmgTag.textContent = rec.damageType;
      titleRow.appendChild(dmgTag);
    }

    if (rec.damageFillTag) {
      const fillTag = document.createElement('span');
      fillTag.className = 'tag tag-fill';
      fillTag.textContent = rec.damageFillTag;
      titleRow.appendChild(fillTag);
    }
    main.appendChild(titleRow);

    const chips = document.createElement('div');
    chips.className = 'chips';
    const metaChip = makeChip('版本', rec.metaRating, rec.metaWrDelta);
    if (rec.metaSource === 'cn_hybrid' && rec.cnMeta) {
      const banPart = rec.cnMeta.banRatePct > 0 ? ` · Ban ${rec.cnMeta.banRatePct.toFixed(1)}%` : '';
      const tierPart = rec.cnMeta.tierTag ? ` ${rec.cnMeta.tierTag}` : '';
      metaChip.title = `国服校准${tierPart}（胜率 ${rec.cnMeta.winRatePct.toFixed(1)}% · 登场 ${rec.cnMeta.appearRatePct.toFixed(1)}%${banPart}）· ${rec.metaRating > 0 ? '+' : ''}${rec.metaRating.toFixed(1)} Elo`;
    } else {
      metaChip.title = `DraftGap 全球翡翠+ · ${rec.metaRating > 0 ? '+' : ''}${rec.metaRating.toFixed(1)} Elo`;
    }
    chips.appendChild(metaChip);
    chips.appendChild(makeChip('协同', rec.duoRating, rec.duoWrDelta));
    chips.appendChild(makeChip('克制', rec.matchupRating, rec.matchupWrDelta));
    if (Math.abs(rec.damageBalanceRating || 0) >= 0.5) {
      chips.appendChild(makeChip('伤害平衡', rec.damageBalanceRating, rec.damageBalanceWrDelta));
    }
    if (Math.abs(rec.partyRating || 0) >= 0.5) {
      chips.appendChild(makeChip('开黑', rec.partyRating, rec.partyWrDelta));
    }
    const risk = rec.blindRisk;
    if (risk?.known && risk.level !== 'medium') {
      const riskChip = document.createElement('span');
      riskChip.className = `chip ${risk.level === 'high' ? 'neg' : 'pos'}`;
      riskChip.textContent = risk.level === 'high' ? '盲选风险高' : '盲选安全';
      riskChip.title = [
        `对手未定时的预计对位损失 ${risk.expectedLoss.toFixed(1)} Elo · 对位未定概率 ${Math.round(risk.openProbability * 100)}%`,
        ...risk.threats.map((t) => `怕 ${t.zhName}：${fmtSigned(t.rating, 1)} Elo（本路约 ${t.sharePct.toFixed(1)}%）`),
        '仅影响同层排序，不计入胜率',
      ].join('\n');
      chips.appendChild(riskChip);
    }
    if (!forTeammate) {
      chips.appendChild(makeChip('熟练', rec.proficiencyRating, rec.proficiencyWrDelta));
      chips.appendChild(makeChip('表现', rec.performanceRating, rec.performanceWrDelta));
      chips.appendChild(makeChip('胜率', rec.winrateRating, rec.personalWrDelta));
    }
    main.appendChild(chips);

    const p = rec.personal;
    const parts = [];
    if (p.rawGames > 0) {
      parts.push(`${rec.roleLabel} ${p.rawGames}局 · 胜率 ${p.winrate?.toFixed(0)}%`);
      if (rec.role === 4 && p.avgVisionAdv !== null) {
        parts.push(`视野差 ${fmtSigned(p.avgVisionAdv, 2)}`);
      } else if (p.avgGoldDiffPerMin !== null) {
        parts.push(`对位 ${fmtSigned(p.avgGoldDiffPerMin, 0, '金/分')}`);
      }
      if (p.avgCsDiffPerMin !== null && rec.role !== 4) {
        parts.push(`${fmtSigned(p.avgCsDiffPerMin, 1, '刀/分')}`);
      }
    } else {
      parts.push(`${rec.roleLabel}近期无排位记录`);
    }
    if (p.masteryPoints > 0) {
      parts.push(`熟练度 ${fmtMastery(p.masteryPoints)}`);
    }
    if (p.daysSinceLastPlay !== null && p.daysSinceLastPlay > 30) {
      parts.push(`${p.daysSinceLastPlay}天未玩`);
    }
    const pLine = document.createElement('div');
    pLine.className = 'rec-personal-line';
    if (p.rawGames > 0 && p.archetypeLabel) {
      parts.push(p.archetypeLabel);
      const covVal = typeof p.perfCoverage === 'number' ? p.perfCoverage : p.perfConfidence;
      if (typeof covVal === 'number') {
        pLine.title = `职责口径：${p.archetypeLabel} · 指标覆盖度 ${Math.round(covVal * 100)}%`;
      }
    }
    pLine.textContent = parts.join(' · ');
    if (!forTeammate) {
      main.appendChild(pLine);
    } else if (rec.teammateFamiliarity) {
      const tf = rec.teammateFamiliarity;
      pLine.textContent = tf.games > 0
        ? `队友${rec.roleLabel} ${tf.games}局 ${tf.wins}胜 · 样本 ${tf.sampleGames} 局`
        : `队友${rec.roleLabel}样本 ${tf.sampleGames} 局，未见此英雄`;
      main.appendChild(pLine);
    }

    if (rec.reasons && rec.reasons.length > 0) {
      const rLine = document.createElement('div');
      rLine.className = 'rec-reasons';
      rLine.textContent = rec.reasons
        .slice(0, 3)
        .map((r) => `${r.type === 'matchup' ? '打' : '配'}${r.zhName} ${fmtSigned(r.wrDelta, 1, '%')}`)
        .join('  |  ');
      main.appendChild(rLine);
    }

    if (rec.partyReasons && rec.partyReasons.length > 0) {
      const partyLine = document.createElement('div');
      partyLine.className = 'rec-party-hint';
      partyLine.textContent = `开黑配合：${rec.partyReasons.join(' · ')}`;
      main.appendChild(partyLine);
    }

    const pairings = (rec.futurePairing || []).filter((f) => f.best?.rating > 0);
    if (pairings.length > 0) {
      const futureLine = document.createElement('div');
      futureLine.className = 'rec-party-hint';
      futureLine.textContent = `后续搭配：${pairings
        .slice(0, 2)
        .map((f) => {
          const names = [f.best, f.second].filter((o) => o?.rating > 0).map((o) => `${o.zhName} ${fmtSigned(o.rating, 1)}`).join(' / ');
          return `${f.isSelf ? '本人' : '队友'}${f.roleLabel} ${names}`;
        })
        .join(' · ')}`;
      futureLine.title = '按尚未选人的开黑成员英雄池估计，数字为双人协同 Elo。仅影响同层排序，不计入胜率。';
      main.appendChild(futureLine);
    }

    if (p.personalMatchupHint) {
      const h = p.personalMatchupHint;
      const hint = document.createElement('div');
      hint.className = 'rec-hint';
      const gd = h.avgGoldDiffPerMin !== null ? `，平均 ${fmtSigned(h.avgGoldDiffPerMin, 0, ' 金/分')}` : '';
      hint.textContent = `历史对位：打${h.opponentZhName} ${h.games}局 ${h.wins}胜${gd}`;
      main.appendChild(hint);
    }

    topRow.appendChild(main);

    const score = document.createElement('div');
    score.className = 'rec-score';
    const wrCls = rec.draftOnlyWinrate >= 50.2 ? 'pos' : rec.draftOnlyWinrate <= 49.8 ? 'neg' : '';
    const ab = rec.auxiliaryBreakdown;
    const auxTip = ab
      ? `个人 ${fmtSigned(ab.personal, 1)} / 伤害平衡 ${fmtSigned(ab.damageBalance, 1)} / 开黑 ${fmtSigned(ab.party, 1)} / 盲选 ${fmtSigned(ab.blindRisk || 0, 1)} / 后续 ${fmtSigned(ab.future || 0, 1)} · 层内分 ${fmtSigned(rec.intraTierScore, 1)}`
      : '';
    score.innerHTML = `<div class="rec-wr ${wrCls}" title="纯阵容预测胜率（含摇摆位概率加权，不受个人分污染）">${rec.draftOnlyWinrate.toFixed(1)}%</div><div class="rec-elo">纯阵容 ${fmtSigned(rec.draftDeltaRating, 1)} Elo</div><div class="rec-elo" title="${auxTip}">层内辅助 ${fmtSigned(rec.auxiliaryRating || 0, 1)} Elo</div>`;

    const drawer = document.createElement('div');
    drawer.className = `rec-build-drawer${isExpanded ? '' : ' hidden'}`;
    drawer.dataset.buildKey = cacheKey;

    const toggleBtn = document.createElement('button');
    toggleBtn.className = 'btn-build-toggle';
    toggleBtn.textContent = isExpanded ? '收起 ▴' : '出装符文 ▾';
    toggleBtn.onclick = () => {
      if (appState.expandedKeys.has(cacheKey)) {
        appState.expandedKeys.delete(cacheKey);
        drawer.classList.add('hidden');
        toggleBtn.textContent = '出装符文 ▾';
      } else {
        appState.expandedKeys.add(cacheKey);
        drawer.classList.remove('hidden');
        toggleBtn.textContent = '收起 ▴';
        void ensureBuildLoaded(rec);
      }
    };
    score.appendChild(toggleBtn);
    topRow.appendChild(score);

    card.appendChild(topRow);
    card.appendChild(drawer);

    if (isExpanded) {
      renderBuildDrawer(drawer, cacheKey, rec);
    }

    list.appendChild(card);
  });
}

async function fetchRecommendations() {
  if (!appState.liveStatus?.dataset?.ready) return;
  if (appState.recommendAbort) {
    appState.recommendAbort.abort();
  }
  const ctrl = new AbortController();
  appState.recommendAbort = ctrl;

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
    }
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
  el('pickerModal').classList.add('hidden');
  appState.pickerTarget = null;
}

function renderPickerGrid(query) {
  const q = query.trim().toLowerCase();
  const grid = el('pickerGrid');
  grid.innerHTML = '';

  const filtered = appState.champions.filter((c) => {
    if (!q) return true;
    return (
      c.zhName.toLowerCase().includes(q) ||
      c.name.toLowerCase().includes(q) ||
      c.id.toLowerCase().includes(q)
    );
  });

  filtered.slice(0, 120).forEach((champ) => {
    const btn = document.createElement('button');
    btn.className = 'picker-item';
    btn.appendChild(createAvatar(champ));
    const span = document.createElement('span');
    span.textContent = champ.zhName;
    btn.appendChild(span);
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

  el('addBanBtn').onclick = () => openPicker({ type: 'ban' }, '添加禁用英雄 (Ban)');
  el('pickerCloseBtn').onclick = closePicker;
  el('pickerModal').onclick = (e) => {
    if (e.target === el('pickerModal')) closePicker();
  };
  el('pickerSearch').oninput = (e) => renderPickerGrid(e.target.value);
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
    el('updateNotice')?.classList.add('hidden');
    const u = appState.liveStatus?.updater;
    if (u) renderUpdaterStatus(u);
    if (!u?.checking && !u?.installing && !u?.hasUpdate) {
      void runUpdateCheckNow();
    }
  };
  const closeUpdateModal = () => el('updateModal')?.classList.add('hidden');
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

  const positionHelpTip = (tipEl) => {
    const rect = tipEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const pad = 12;
    const tipW = Math.min(220, Math.max(80, vw - pad * 2));
    const center = rect.left + rect.width / 2;
    const left = center - tipW / 2;
    const right = center + tipW / 2;
    let shift = 0;
    if (left < pad) shift = pad - left;
    else if (right > vw - pad) shift = vw - pad - right;
    tipEl.style.setProperty('--tip-shift', `${Math.round(shift)}px`);
    tipEl.dataset.tipPos = rect.top < 110 ? 'bottom' : 'top';
  };
  document.addEventListener('mouseover', (e) => {
    const tipEl = e.target?.closest?.('.help-tip');
    if (tipEl) positionHelpTip(tipEl);
  });
  document.addEventListener('focusin', (e) => {
    const tipEl = e.target?.closest?.('.help-tip');
    if (tipEl) positionHelpTip(tipEl);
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
  panel.innerHTML = '';

  const mb = appState.matchBuild;
  const champMeta = appState.champByKey.get(String(ctx.championId));
  const champName = champMeta?.zhName || mb.data?.zhName || String(ctx.championId);
  const champImgId = champMeta?.id || mb.data?.championNameId || '';
  const isCollapsed = mb.collapsedForChamp === String(ctx.championId);
  const source = appState.buildSource;

  // 头部
  const head = document.createElement('div');
  head.className = 'mb-head';

  const titleGroup = document.createElement('div');
  titleGroup.className = 'mb-title-group';
  titleGroup.appendChild(createAvatar({ id: champImgId, zhName: champName }));
  const titleText = document.createElement('div');
  const h2 = document.createElement('h2');
  h2.className = 'mb-title';
  h2.textContent = `本局备战 · ${champName}（${ROLE_NAMES[ctx.role] || ''}）`;
  const sub = document.createElement('div');
  sub.className = 'mb-sub';
  if (mb.data?.matchupApplied && mb.data?.opponent) {
    sub.textContent = `已启用 OP.GG 对位数据（vs ${mb.data.opponent.zhName}）`;
  } else if (mb.data?.matchupFallback && mb.data?.opponent) {
    sub.textContent = `vs ${mb.data.opponent.zhName} 对位样本偏少，已回退常规数据 + 敌方画像重排`;
  } else if (mb.data?.opponent) {
    sub.textContent = `已锁定 · 对位 ${mb.data.opponent.zhName} · 随敌方阵容动态更新`;
  } else {
    sub.textContent = '已锁定 · 随敌方阵容动态更新';
  }
  titleText.append(h2, sub);
  titleGroup.appendChild(titleText);

  const actions = document.createElement('div');
  actions.className = 'mb-actions';
  const srcTabs = document.createElement('div');
  srcTabs.className = 'rune-tabs';
  [
    { id: 'qq101', label: '国服 101' },
    { id: 'opgg', label: 'OP.GG 对位' },
  ].forEach((opt) => {
    const b = document.createElement('button');
    b.className = `rune-tab${source === opt.id ? ' active' : ''}`;
    b.textContent = opt.label;
    b.onclick = () => {
      setBuildSource(opt.id);
    };
    srcTabs.appendChild(b);
  });
  actions.appendChild(srcTabs);

  const collapseBtn = document.createElement('button');
  collapseBtn.className = 'btn-ghost small';
  collapseBtn.textContent = isCollapsed ? '展开 ▾' : '收起 ▴';
  collapseBtn.onclick = () => {
    mb.collapsedForChamp = isCollapsed ? null : String(ctx.championId);
    renderMatchBuildPanel();
  };
  actions.appendChild(collapseBtn);

  head.append(titleGroup, actions);
  panel.appendChild(head);

  // 敌方画像标签条
  const badges = mb.data?.enemyProfile?.badges || [];
  if (badges.length > 0) {
    const badgeRow = document.createElement('div');
    badgeRow.className = 'mb-badges';
    badges.forEach((b) => {
      const span = document.createElement('span');
      span.className = `mb-badge mb-badge-${b.tone || 'neutral'}`;
      span.textContent = b.text;
      badgeRow.appendChild(span);
    });
    panel.appendChild(badgeRow);
  }

  // 敌方摇摆位分路概率条（备战视图顶部无需滚动即可直接查看）
  const flexProbSource = mb.data?.enemyRoleProbabilities || appState.enemyRoleProbabilities;
  const flexItems = [];
  for (const ep of ctx.enemyPicks || []) {
    if (ep.role !== null && ep.role !== undefined) continue;
    const { allEntries, visibleEntries, isFlex } = getFlexRoleEntries(ep.championKey, flexProbSource);
    if (!isFlex) continue;
    const eMeta = appState.champByKey.get(String(ep.championKey));
    flexItems.push({
      zhName: eMeta?.zhName || String(ep.championKey),
      allEntries,
      visibleEntries,
    });
  }
  if (flexItems.length > 0) {
    const flexStrip = document.createElement('div');
    flexStrip.className = 'mb-flex-strip';
    const lbl = document.createElement('span');
    lbl.className = 'mb-flex-label';
    lbl.textContent = '敌方摇摆位';
    flexStrip.appendChild(lbl);
    flexItems.forEach((fi) => {
      const item = document.createElement('div');
      item.className = 'mb-flex-item';
      item.title = `分路概率加权：${fi.allEntries.map((e) => `${ROLE_NAMES[e.r]} ${Math.round(e.prob * 100)}%`).join(' / ')}`;
      const nm = document.createElement('span');
      nm.className = 'mb-flex-champ';
      nm.textContent = fi.zhName;
      item.appendChild(nm);
      fi.visibleEntries.forEach((e, i) => {
        const pct = Math.round(e.prob * 100);
        const pill = document.createElement('span');
        pill.className = `flex-prob-pill${i === 0 ? ' primary' : ''}`;
        const txt = document.createElement('span');
        txt.textContent = `${ROLE_NAMES[e.r]} ${pct}%`;
        const bar = document.createElement('span');
        bar.className = 'flex-prob-bar';
        bar.style.width = `${Math.max(4, Math.min(100, pct))}%`;
        pill.append(txt, bar);
        item.appendChild(pill);
      });
      flexStrip.appendChild(item);
    });
    panel.appendChild(flexStrip);
  }

  if (isCollapsed) return;

  const body = document.createElement('div');
  body.className = 'mb-body';

  if (mb.loading) {
    const loading = document.createElement('div');
    loading.className = 'build-loading';
    loading.textContent = source === 'opgg' ? '正在获取 OP.GG 对位符文与出装...' : '正在根据敌方阵容计算本局备战方案...';
    body.appendChild(loading);
    if (!mb.data) {
      panel.appendChild(body);
      return;
    }
  }

  if (mb.error) {
    const errDiv = document.createElement('div');
    errDiv.className = 'build-error';
    const msg = document.createElement('span');
    msg.textContent = `加载失败：${mb.error} `;
    const retry = document.createElement('button');
    retry.className = 'btn-ghost small';
    retry.textContent = '重试';
    retry.onclick = () => {
      void syncMatchBuildPanel(true);
    };
    errDiv.append(msg, retry);
    if (source === 'opgg') {
      const fbBtn = document.createElement('button');
      fbBtn.className = 'btn-ghost small';
      fbBtn.style.marginLeft = '6px';
      fbBtn.textContent = '切回国服 101';
      fbBtn.onclick = () => setBuildSource('qq101');
      errDiv.appendChild(fbBtn);
    }
    body.appendChild(errDiv);
    if (!mb.data) {
      panel.appendChild(body);
      return;
    }
  }

  if (!mb.data?.build) {
    panel.appendChild(body);
    return;
  }

  const data = mb.data;
  const build = data.build;
  const recRuneIdx = Number(data.recommendedRuneIdx || 0);
  const activeRuneIdx = Math.min(
    typeof mb.runeIdx === 'number' ? mb.runeIdx : recRuneIdx,
    Math.max(0, (build.runes?.length || 1) - 1)
  );

  // 1. 符文区块
  if (build.runes?.length > 0) {
    const sec = document.createElement('div');
    sec.className = 'build-section';
    const rHead = document.createElement('div');
    rHead.className = 'build-sec-head';
    const rTitle = document.createElement('span');
    rTitle.className = 'build-sec-title';
    rTitle.textContent = '本局推荐符文';
    rHead.appendChild(rTitle);

    const tabs = document.createElement('div');
    tabs.className = 'rune-tabs';
    build.runes.slice(0, 3).forEach((r, idx) => {
      const btn = document.createElement('button');
      btn.className = `rune-tab${idx === activeRuneIdx ? ' active' : ''}`;
      const mark = idx === recRuneIdx ? '★ ' : '';
      btn.textContent = `${mark}方案${idx + 1} · ${r.winratePct.toFixed(1)}%`;
      btn.onclick = () => {
        mb.runeIdx = idx;
        renderMatchBuildPanel();
      };
      tabs.appendChild(btn);
    });
    rHead.append(tabs, createApplyRuneButton(build.runes[activeRuneIdx], champName, ROLE_NAMES[ctx.role] || ''));
    sec.appendChild(rHead);

    const rune = build.runes[activeRuneIdx];
    const row = document.createElement('div');
    row.className = 'rune-row';
    const pGroup = document.createElement('div');
    pGroup.className = 'rune-group';
    if (rune.primaryPage?.icon) pGroup.appendChild(makeImg(rune.primaryPage.icon, 'rune-icon page', rune.primaryPage.name));
    (rune.primaryRunes || []).forEach((rn, i) => {
      pGroup.appendChild(makeImg(rn.icon, `rune-icon${i === 0 ? ' keystone' : ''}`, rn.name));
    });
    row.appendChild(pGroup);

    const sGroup = document.createElement('div');
    sGroup.className = 'rune-group';
    if (rune.secondaryPage?.icon) sGroup.appendChild(makeImg(rune.secondaryPage.icon, 'rune-icon page', rune.secondaryPage.name));
    (rune.secondaryRunes || []).forEach((rn) => sGroup.appendChild(makeImg(rn.icon, 'rune-icon', rn.name)));
    row.appendChild(sGroup);

    if (rune.statMods?.length) {
      const mGroup = document.createElement('div');
      mGroup.className = 'rune-group';
      rune.statMods.forEach((m) => mGroup.appendChild(makeImg(m.icon, 'rune-icon mod', m.name)));
      row.appendChild(mGroup);
    }
    sec.appendChild(row);

    const tipParts = [...(data.runeReasons || []), ...(data.shardTips || [])].filter(Boolean);
    if (tipParts.length > 0) {
      const tip = document.createElement('div');
      tip.className = 'mb-tip-row';
      tip.textContent = `符文提示：${tipParts.join(' · ')}`;
      sec.appendChild(tip);
    }
    body.appendChild(sec);
  }

  // 2. 召唤师技能 & 技能加点
  if (build.summonerSpells?.length || build.skillMastery?.length) {
    const sec = document.createElement('div');
    sec.className = 'build-section';
    const row = document.createElement('div');
    row.className = 'spell-skill-row';
    if (build.summonerSpells?.length) {
      const spWrap = document.createElement('div');
      spWrap.className = 'inline-group';
      const lbl = document.createElement('span');
      lbl.className = 'build-sec-title';
      lbl.textContent = '技能';
      spWrap.appendChild(lbl);
      const combo = document.createElement('div');
      combo.className = 'build-combo';
      (build.summonerSpells[0].spells || []).forEach((sp) => combo.appendChild(makeImg(sp.icon, 'item-icon sm', sp.name)));
      const st = document.createElement('span');
      st.className = 'build-stat';
      st.textContent = `${build.summonerSpells[0].winratePct.toFixed(0)}%`;
      combo.appendChild(st);
      spWrap.appendChild(combo);
      row.appendChild(spWrap);
    }
    if (build.skillMastery?.length) {
      const sk = build.skillMastery[0];
      const skWrap = document.createElement('div');
      skWrap.className = 'inline-group';
      const lbl = document.createElement('span');
      lbl.className = 'build-sec-title';
      lbl.textContent = '加点';
      skWrap.appendChild(lbl);
      const maxSpan = document.createElement('span');
      maxSpan.className = 'build-stat';
      maxSpan.style.color = '#e2e8f0';
      maxSpan.textContent = `主${(sk.maxOrder || []).join('>')}`;
      skWrap.appendChild(maxSpan);
      (sk.levelOrder || []).slice(0, 6).forEach((code, idx) => {
        const b = document.createElement('span');
        b.className = `skill-badge skill-${code}`;
        b.textContent = code;
        b.title = `${idx + 1} 级`;
        skWrap.appendChild(b);
      });
      row.appendChild(skWrap);
    }
    sec.appendChild(row);
    const spTips = [data.spellTip, data.starterTip].filter(Boolean);
    if (spTips.length > 0) {
      const tip = document.createElement('div');
      tip.className = 'mb-tip-row';
      tip.textContent = `对局建议：${spTips.join(' · ')}`;
      sec.appendChild(tip);
    }
    body.appendChild(sec);
  }

  // 3. 出装路线
  const itemRows = document.createElement('div');
  itemRows.className = 'build-item-rows';

  const appendRow = (label, list, highlightIdx = -1, extraTip = '') => {
    if (!list || list.length === 0) return;
    const line = document.createElement('div');
    line.className = 'build-item-line';
    const lbl = document.createElement('span');
    lbl.className = 'build-sec-title';
    lbl.textContent = label;
    line.appendChild(lbl);
    const combos = document.createElement('div');
    combos.className = 'build-combos';
    list.forEach((entry, idx) => {
      const combo = document.createElement('div');
      combo.className = `build-combo${idx === highlightIdx ? ' mb-boot-hl' : ''}`;
      (entry.items || []).forEach((it) => combo.appendChild(makeImg(it.icon, 'item-icon', it.name)));
      const st = document.createElement('span');
      st.className = 'build-stat';
      st.textContent = `${entry.winratePct.toFixed(1)}%`;
      combo.appendChild(st);
      combos.appendChild(combo);
    });
    line.appendChild(combos);
    itemRows.appendChild(line);
    if (extraTip) {
      const tip = document.createElement('div');
      tip.className = 'mb-tip-row';
      tip.textContent = extraTip;
      itemRows.appendChild(tip);
    }
  };

  appendRow('出门', (build.starterItems || []).slice(0, 2));
  const bootTip = [data.bootReason, data.bootSwapTip].filter(Boolean).join(' · ');
  appendRow('鞋子', (build.boots || []).slice(0, 3), Number(data.recommendedBootIdx || 0), bootTip ? `鞋子建议：${bootTip}` : '');
  appendRow('核心', (build.coreItems || []).slice(0, 2));
  body.appendChild(itemRows);

  // 4. 本局针对备选大件
  if (data.situationalItems?.length > 0) {
    const sitSec = document.createElement('div');
    sitSec.className = 'build-section';
    const sTitle = document.createElement('div');
    sTitle.className = 'build-sec-title';
    sTitle.style.marginBottom = '4px';
    sTitle.textContent = '针对备选大件（按敌方阵容）';
    sitSec.appendChild(sTitle);

    const grid = document.createElement('div');
    grid.className = 'mb-sit-grid';
    data.situationalItems.forEach((it) => {
      const card = document.createElement('div');
      card.className = 'mb-sit-item';
      card.appendChild(makeImg(it.icon, 'item-icon sm', it.name));
      const tag = document.createElement('span');
      tag.className = 'mb-sit-tag';
      tag.textContent = it.reasonTag;
      const nm = document.createElement('span');
      nm.className = 'mb-sit-name';
      nm.textContent = it.name;
      const rs = document.createElement('span');
      rs.className = 'mb-sit-reason';
      rs.textContent = it.reasonText;
      card.append(tag, nm, rs);
      grid.appendChild(card);
    });
    sitSec.appendChild(grid);
    body.appendChild(sitSec);
  }

  panel.appendChild(body);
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
