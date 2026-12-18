import { hostOf, registrableDomain } from '../background/policy.js';
import { initials } from '../background/identity.js';
import { send, fmtTime, fmtSize, withBusy } from '../shared/rpc.js';
import { createToast } from '../shared/toast.js';
import { filterList, pageOf, pageForIndex } from '../shared/pager.js';
import { createPushView } from '../shared/view.js';
import { actionButton, iconBusy } from '../shared/icons.js';
import { sessionCard as buildSessionCard, copyResultText } from '../shared/session-card.js';
import { chooseBringMode } from '../shared/bring.js';
import { chooseSiteAndOpen, siteOpenedMessage } from '../shared/sites.js';
import { isMenuOpen } from '../shared/menu.js';
import { UA_PRESETS, uaLabel } from '../shared/ua.js';
import { applyI18n, bootI18n, onLangChange, t, tCount } from '../shared/i18n.js';
import { colorHex } from '../shared/colors.js';
import { applyPlan } from '../shared/plan.js';
import { watchBarLift } from '../shared/scroll-shadow.js';

const $ = (id) => document.getElementById(id);

let domain = '';
let tabId = 0;
let windowId = 0;
let tabUrl = '';
let status = null;
let sessionData = null;
let settings = null;
let sessions = [];
let current = null;

const SESSION_PAGE_SIZE = 6;
const SNAPSHOT_PAGE_SIZE = 6;
let sessionQuery = '';
let sessionPage = 1;
let snapshotQuery = '';
let snapshotPage = 1;
/** 上一次看到的"当前容器 / 使用中快照"，用来判断该不该自动翻页。 */
let lastSessionId = '';
let lastActiveId = '';
/** 快照管理视图的推进转场控制器，在 bind() 里创建 */
let snapshotView = null;

let refreshTimer = null;
let refreshing = false;
let refreshQueued = false;
let editorResolve = null;

/* ------------------------------------------------------------------ 工具 */

const toast = createToast($('toast'));

/**
 * 出错时统一走这里：PRO 功能的拒绝要**带一个动作**（「我去激活」）。
 * 和 popup 是同一套 —— 两个界面说同一句话、给同一个出口。
 */
function toastError(e) {
  if (e && e.code === 'PRO') {
    proToast();
    return;
  }
  toast((e && e.message) || String(e), true);
}

const busy = (btn, text, fn) => withBusy(btn, text, fn, toastError);

/* ------------------------------------------------------------------ 授权 */

/**
 * 当前是不是 PRO（只做界面这一道，真正的闸门在后台的 requirePro）。
 *
 * 和 popup 是同一套：点了先告诉他为什么不行，而不是发出去再报错 ——
 * 后者会先闪一下忙碌态，看起来像成功了。
 */
let isPro = false;

function proToast() {
  toast(t('err.proOnly'), true, {
    label: t('pro.goto'),
    run: () => send({ type: 'OPEN_OPTIONS', section: 'license' }),
  });
}

function proGate() {
  if (isPro) return true;
  proToast();
  return false;
}


function relTime(ts) {
  if (!ts) return '';
  const d = Date.now() - ts;
  if (d < 60_000) return t('time.justNow');
  if (d < 3600_000) return t('time.minutesAgo', { n: Math.floor(d / 60_000) });
  if (d < 86400_000) return t('time.hoursAgo', { n: Math.floor(d / 3600_000) });
  return fmtTime(ts);
}

function context() {
  return { sessionId: current ? current.id : '', tabId };
}

function h(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

/** 空态：一个"空位以待"的淡图标 + 一句说明（和 popup 同一套观感）。 */
function emptyState(text) {
  const box = h('div', 'empty');
  box.innerHTML =
    '<svg width="26" height="26" viewBox="0 0 26 26" fill="none" stroke="currentColor" ' +
    'stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="3.2" y="5.2" width="19.6" height="15.6" rx="3.4" stroke-dasharray="3 3"/>' +
    '<path d="M13 10.4v5.2M10.4 13h5.2"/></svg>';
  box.appendChild(h('span', '', text));
  return box;
}

/** 两步确认，避免侧边栏里误删容器/快照。 */

function renderPager(prefix, info) {
  const pager = $(`${prefix}-pager`);
  pager.classList.toggle('hidden', info.pages <= 1);
  $(`${prefix}-page`).textContent = info.pages ? `${info.page} / ${info.pages}` : '';
  $(`${prefix}-prev`).disabled = info.page <= 1;
  $(`${prefix}-next`).disabled = info.page >= info.pages;
}

/* ------------------------------------------------------------------ 渲染 */

function render() {
  sessions = (status && status.sessions) || (sessionData && sessionData.sessions) || [];
  current = (status && status.session) || (sessionData && sessionData.current) || null;

  const caps =
    (status && status.capabilities) || (sessionData && sessionData.capabilities) || null;
  renderCapability(caps);
  paintRail(current);
  renderSessionChip();
  renderSessions();
  renderSite();
  renderSettings();
}

/**
 * 左边缘那条签名色带 = 当前容器的颜色（见 shared/ui.css 的 .shell-rail）。
 *
 * 认不出容器时**移除**变量而不是设成空串：`var(--rail, 兜底)` 只在变量
 * 不存在时才用兜底，设成空串会算成无效值，色带直接变透明。
 */
function paintRail(session) {
  const rail = session && session.color ? colorHex(session.color) : '';
  if (rail) document.documentElement.style.setProperty('--rail', rail);
  else document.documentElement.style.removeProperty('--rail');
}

function renderCapability(caps) {
  const ok = !caps || caps.isolated !== false;
  const notice = $('capability');
  notice.classList.toggle('hidden', ok);
  if (!ok) {
    notice.textContent = t('sess.windowFailed');
  }
}

/**
 * 右上角那个标签说的是"当前这个容器是什么"，不是"扩展支持什么"。
 * 之前读的是 capabilities.isolated，切到默认容器后仍然显示「自定义容器」，对不上。
 */
function renderSessionChip() {
  const chip = $('session-chip');
  const isolated = !!(current && current.mode === 'isolated');
  chip.textContent = isolated ? t('sess.new') : t('sess.modeDefault');
  // 默认容器不是"警告"，用中性色；只有自定义容器值得上强调色
  chip.className = isolated ? 'chip chip-on' : 'chip';
  chip.title = isolated ? t('sess.chipIsolatedTitle') : t('sess.chipDefaultTitle');
  /*
   * 那颗小圆点画成**当前容器的颜色**：它是标题栏里唯一一个"和扩展徽标同色"的东西，
   * 用户瞥一眼图标再看一眼侧边栏，能确认自己还在同一个容器里。
   * 文字已经写着「自定义容器 / 默认容器」了，圆点不必再重复这个信息。
   */
  if (current) chip.style.setProperty('--chip-dot', colorHex(current.color));
  else chip.style.removeProperty('--chip-dot');
}

function sessionMeta(s) {
  // 副标题里写「默认容器」而不是「容器」：它和自定义容器的差别是"用真实 cookie"，
  // 不是"高级/普通"的档次差别 —— 标题行已经叫「容器0」，这里只是说清它是哪一种
  const bits = [s.mode === 'isolated' ? t('sess.new') : t('sess.modeDefault')];
  if (s.mode === 'isolated') {
    if (s.windowId) bits.push(t('sess.windowOwn'));
    else if (s.open) bits.push(t('sess.windowCurrent'));
    else bits.push(t('sess.windowClosed'));
  }
  if (s.tabCount) bits.push(tCount('sess.tabCount', s.tabCount));
  // 出口写进元信息：容器之间最要紧的差别之一
  if (s.proxy) bits.push(s.proxy.address);
  return bits.join(' · ');
}

function renderSessions() {
  const box = $('session-list');
  const filtered = filterList(sessions, sessionQuery, (s) =>
    [
      s.name,
      s.mode === 'isolated' ? t('sess.new') : t('sess.modeDefault'),
      s.default ? t('sess.badgeDefault') : '',
      s.id === (current && current.id) ? t('sess.badgeCurrent') : '',
    ].join(' ')
  );

  // 当前容器换了（或第一次渲染）：翻到它所在的那一页，别让"当前"躲在第二页
  const currentId = current ? current.id : '';
  if (currentId && currentId !== lastSessionId) {
    lastSessionId = currentId;
    sessionPage = pageForIndex(
      filtered.findIndex((s) => s.id === currentId),
      SESSION_PAGE_SIZE
    );
  }

  const page = pageOf(filtered, sessionPage, SESSION_PAGE_SIZE);
  sessionPage = page.page;

  box.innerHTML = '';
  $('session-count').textContent =
    filtered.length === sessions.length
      ? t('common.count', { n: sessions.length })
      : `${filtered.length}/${sessions.length}`;

  if (!sessions.length) {
    box.appendChild(emptyState(t('sess.empty')));
    renderPager('session', page);
    return;
  }

  if (!filtered.length) {
    box.appendChild(h('div', 'empty', t('sess.emptyFiltered')));
    renderPager('session', page);
    return;
  }

  for (const s of page.items) box.appendChild(sessionCard(s));
  renderPager('session', page);
}

/**
 * 一张容器卡片 —— 布局和「⋮」溢出都交给 shared/session-card.js。
 *
 * 这里只提供"点下去做什么"：侧边栏的改名走浮层编辑器，其它动作和 popup 同源。
 */
function sessionCard(s) {
  return buildSessionCard(s, {
    currentId: current ? current.id : '',
    domain,
    tabUrl,
    on: {
      activate: (hit) => activateSession(s, hit),
      rename: () => renameSession(s),
      copy: (btn) => copySession(s, btn),
      remove: (btn) => deleteSession(s, btn),
      bring: (btn, anchor) => openCurrentInSession(s, btn, anchor),
      sites: (anchor) => openSitesForSession(s, anchor),
      setColor: (color) => setSessionColor(s, color),
    },
  });
}

/** 「站点」：列出这个容器里存过的站，点一个就在它里面开出来。 */
async function openSitesForSession(session, anchor) {
  // 「选择快照站点」整项是 PRO：下面那一层就是站点列表，拦在开列表之前
  if (!proGate()) return;
  try {
    const r = await chooseSiteAndOpen(anchor, session);
    if (!r) return;
    toast(siteOpenedMessage(session, r));
    await refresh();
  } catch (e) {
    toastError(e);
  }
}

function renderSite() {
  const hasSite = !!domain && !!status;
  $('current-domain').textContent = domain || '';
  $('snapshot-domain').textContent = domain || t('site.noPage');
  const trigger = $('domain-trigger');
  /* 没有域名时整颗按钮收起来，不留一个只有「—」的灰胶囊：
     占位符不是信息，它只会让人以为这里坏了。 */
  trigger.hidden = !domain;
  trigger.disabled = !domain;
  trigger.title = domain ? t('snap.openFor', { domain }) : t('site.notWebPage');

  $('site-body').classList.toggle('hidden', !hasSite);
  $('site-empty').classList.toggle('hidden', hasSite);

  if (!hasSite) return;

  renderAccount();
  renderProfiles();
}

/**
 * 快照头像的颜色 = 它所属**容器**的颜色（理由见 ui.css 的 .ava）。
 * 认不出容器时清掉变量，让 CSS 退回中性灰 —— 不猜一个颜色出来。
 */
function paintAva(node, ownerId) {
  const owner = (sessions || []).find((s) => s.id === ownerId);
  const hex = owner && owner.color ? colorHex(owner.color) : '';
  if (hex) node.style.setProperty('--ava', hex);
  else node.style.removeProperty('--ava');
}

function renderAccount() {
  const active = status.activeProfile;
  const ava = $('acct-ava');

  if (active) {
    const name = active.display;
    ava.textContent = initials(name);
    paintAva(ava, active.owner);
    ava.classList.remove('idle');
    $('acct-name').textContent = name;
    const email =
      active.identity && active.identity.email && active.identity.email !== name
        ? ` · ${active.identity.email}`
        : '';
    $('acct-sub').textContent = t('snap.activeMeta', {
      rel: relTime(active.updatedAt || active.createdAt),
      email,
    });
    $('capture').textContent = t('snap.update');
    // 有"使用中"的快照时，主按钮只更新那一条；再存一条新的走旁边那个按钮
    $('capture-new').classList.remove('hidden');
  } else {
    ava.textContent = '?';
    ava.classList.add('idle');
    ava.style.removeProperty('--ava');
    $('acct-name').textContent = t('site.noAccount');
    $('acct-sub').textContent = status.counts.cookies
      ? t('site.hasCookiesNoSnap')
      : t('site.loginHint');
    $('capture').textContent = t('snap.save');
    $('capture-new').classList.add('hidden');
  }

  $('logout').disabled = false;
  $('logout').title = t('site.logoutHint');
}

function renderProfiles() {
  const box = $('profiles');
  const all = status.profiles || [];
  const list = filterList(all, snapshotQuery, (p) =>
    [p.display, p.label, p.identity && p.identity.email].filter(Boolean).join(' ')
  );

  // "使用中"的快照可能排在第 2 页：不翻过去，用户会以为它丢了。
  // 只在它变了（含第一次渲染 / 重新打开视图）时翻，之后尊重用户自己翻的页。
  const activeIdx = list.findIndex((p) => p.active);
  const activeId = activeIdx >= 0 ? list[activeIdx].id : '';
  if (activeId && activeId !== lastActiveId) {
    lastActiveId = activeId;
    snapshotPage = pageForIndex(activeIdx, SNAPSHOT_PAGE_SIZE);
  }

  const page = pageOf(list, snapshotPage, SNAPSHOT_PAGE_SIZE);
  snapshotPage = page.page;

  box.innerHTML = '';
  $('profiles-n').textContent =
    list.length === all.length
      ? all.length
        ? t('common.count', { n: all.length })
        : ''
      : `${list.length}/${all.length}`;

  if (!all.length) {
    box.appendChild(emptyState(t('snap.empty')));
    renderPager('profiles', page);
    return;
  }

  if (!list.length) {
    box.appendChild(h('div', 'empty', t('snap.emptyFiltered')));
    renderPager('profiles', page);
    return;
  }

  for (const p of page.items) {
    const row = h('div', `prof${p.active ? ' active' : ''}`);

    const ava = h('div', 'ava', initials(p.display));
    paintAva(ava, p.owner);
    // 「使用中」贴在标题后面：图标底下 7px 的小字在视网膜屏上等于看不见
    const avaWrap = h('div', 'ava-wrap');
    avaWrap.append(ava);

    const main = h('div', 'prof-main');

    // 标题就是切换入口；列表里只有本容器自己的快照
    const canSwitch = !p.active;
    const name = document.createElement(canSwitch ? 'button' : 'div');
    name.className = `prof-name${canSwitch ? ' prof-hit' : ''}`;
    name.textContent = p.display;
    if (p.active) {
      name.title = p.label;
    } else {
      name.type = 'button';
      name.title = t('snap.switchTo', { name: p.display });
      name.addEventListener('click', () => switchSnapshot(p, name));
    }

    // 体积只放进 title：行内空间留给邮箱和时间
    const bits = [relTime(p.updatedAt || p.createdAt)];
    if (p.identity && p.identity.email && p.identity.email !== p.display) {
      bits.unshift(p.identity.email);
    }
    if (p.encrypted) bits.push(t('snap.encrypted'));
    if (p.autoTarget) bits.push(t('snap.autoTarget'));
    const meta = h('div', 'prof-meta', bits.filter(Boolean).join(' · '));
    meta.title = `${meta.textContent} · ${fmtSize(p.size)}`;

    const head = h('div', 'prof-head');
    head.append(name);
    if (p.active) head.append(h('span', 'tag tag-on', t('snap.active')));
    main.append(head, meta);

    const actions = h('div', 'prof-actions');
    // 从左到右：改名 / 复制 / 删除
    // 文字换图标，名称和说明放进悬浮提示。
    actions.append(
      actionButton({
        icon: 'rename',
        label: t('snap.rename'),
        hint: t('snap.renameHint'),
        onClick: () => renameSnapshot(p),
      }),
      actionButton({
        icon: 'copy',
        label: t('snap.copy'),
        hint: t('snap.copyHint'),
        onClick: (e) => copySnapshot(p, e.currentTarget),
      }),
      actionButton({
        icon: 'trash',
        label: t('common.delete'),
        hint: t('snap.deleteHint'),
        danger: true,
        armed: true,
        onClick: (e) => deleteSnapshot(p, e.currentTarget),
      })
    );
    row.append(avaWrap, main, actions);
    box.appendChild(row);
  }

  renderPager('profiles', page);
}

function renderSettings() {
  const pol = status && status.policy;
  const temporary = !!(current && current.mode === 'isolated');

  // 授权状态跟着 STATUS / SESSIONS 一起下来，不单独发一次 LICENSE_STATE
  const lic = (status && status.license) || (sessionData && sessionData.license) || null;
  isPro = !!(lic && lic.plan === 'pro');
  // logo 角标（FREE / PRO）和功能名后面那把锁，都跟着这一个状态走
  applyPlan(isPro);
  // 未托管 = 关标签页什么都不会清，所以开关是"关"；打开它会真的建一条策略。
  $('t-auto').checked = temporary ? true : !!(pol && pol.autoWipe);
  $('t-auto').disabled = !domain || temporary;
  $('t-auto').title = temporary ? t('policy.autoHintTemp') : t('policy.autoHintOn');
  $('t-auto-sub').textContent = temporary ? t('policy.autoSubTemp') : t('policy.autoSub');

  // 「自动快照」只对自定义容器生效：默认容器里禁用，理由写在副标题上。
  // 后台 SET_POLICY 也拦着，界面上的"不可用"才是真的。
  // 接的是**这个容器**上次用过的快照，指针来自 status.lastProfile。
  const lastId = (status && status.lastProfile) || '';
  const profiles = (status && status.profiles) || [];
  const hasLast = !!lastId && profiles.some((p) => p.id === lastId);
  $('t-snapshot').checked = !!(pol && pol.autoSnapshot);
  $('t-snapshot').disabled = !domain || !temporary;
  $('t-snapshot').title = !temporary
    ? t('sess.onlyIsolated')
    : hasLast
      ? t('policy.snapHintOn')
      : t('policy.snapHintOff');
  $('t-snapshot-sub').textContent = !temporary
    ? t('sess.onlyIsolated')
    : !profiles.length
      ? t('policy.snapEmpty')
      : hasLast
        ? t('policy.snapHintOn')
        : t('policy.snapNone');

  // 「偏好」只对自定义容器有意义：默认容器没有"自定义容器窗口"这回事，
  // 标签分组也只圈自定义容器的标签页。默认容器下禁用，别让它们看起来能点。
  $('t-group').checked = !!(settings && settings.autoGroup);
  $('t-temp-window').checked = !!(settings && settings.tempNewWindow);
  $('t-near').checked = !!(settings && settings.nearTab);

  // UA 是**容器**级设置：切号（换快照）不该把"这台浏览器长什么样"也换掉
  $('ua-select').value = (current && current.ua) || '';
  $('ua-select').disabled = !current;
  renderProxy();
  $('t-group').disabled = !temporary;
  $('t-temp-window').disabled = !temporary;
  $('t-group').title = temporary ? '' : t('sess.onlyIsolated');
  $('t-temp-window').title = temporary ? '' : t('sess.onlyIsolated');
  $('t-group-sub').textContent = temporary ? t('pref.groupSub') : t('sess.onlyIsolated');
  $('t-temp-window-sub').textContent = temporary ? t('pref.windowSub') : t('sess.onlyIsolated');
}

/**
 * 出口代理那一行。三种状态必须分开说：没配 / 配了但此刻不生效 / 生效中，
 * 以及"被别的扩展抢走"—— Chrome 只有一份代理设置，含糊其辞等于骗人。
 */
function renderProxy() {
  const sel = $('proxy-select');
  const payload =
    (status && status.proxies) || (sessionData && sessionData.proxies) || null;
  const list = (payload && payload.list) || [];
  const state = (payload && payload.state) || null;
  const currentId = (current && current.proxyId) || '';

  sel.innerHTML = '';
  sel.appendChild(new Option(t('pref.proxyDirectOption'), ''));
  for (const p of list) sel.appendChild(new Option(p.label || p.name, p.id));
  sel.value = currentId;
  sel.disabled = !current || !!(state && state.supported === false);

  const sub = $('proxy-sub');
  if (!current) {
    sub.textContent = '—';
    return;
  }
  if (state && state.supported === false) {
    sub.textContent = t('pref.proxyUnsupported');
    return;
  }

  const entry = list.find((p) => p.id === currentId) || null;
  if (!entry) {
    sub.textContent = list.length ? t('pref.proxyDirect') : t('pref.proxyNone');
    return;
  }

  const bits = [entry.address];
  if (entry.auth) bits.push(t('pref.proxyAuth'));
  bits.push(state && state.appliedProxyId === entry.id ? t('opt.proxyActive') : t('pref.proxyPending'));
  if (state && state.levelOfControl === 'controlled_by_other_extensions') {
    bits.push(t('pref.proxyTaken'));
  }
  const freeze = payload && payload.freeze;
  if (freeze && freeze.on === false) bits.push(t('pref.freezeOff'));
  else if (freeze && freeze.tabs) bits.push(t('pref.freezePaused', { n: freeze.tabs }));
  sub.textContent = bits.join(' · ');
}

function snapshotViewOpen() {
  return !!(snapshotView && snapshotView.isOpen());
}

function openSnapshotView() {
  if (!domain) {
    toast(t('site.noSnapshotNoPage'), true);
    return;
  }
  snapshotView?.open();
}

function closeSnapshotView() {
  snapshotView?.close();
}

function toggleSnapshotView() {
  if (snapshotViewOpen()) closeSnapshotView();
  else openSnapshotView();
}

/* ------------------------------------------------------------------ 刷新 */

async function activeTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) return tab;
  } catch {
    /* 侧边栏刚打开时可能还没有 currentWindow */
  }
  try {
    const win = await chrome.windows.getCurrent();
    const [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
    return tab || null;
  } catch {
    return null;
  }
}

async function refresh() {
  if (refreshing) {
    refreshQueued = true;
    return;
  }
  refreshing = true;

  try {
    const tab = await activeTab();
    tabId = (tab && tab.id) || 0;
    windowId = (tab && tab.windowId) || 0;
    tabUrl = (tab && tab.url) || '';

    const host = hostOf(tabUrl);
    const nextDomain = host ? registrableDomain(host) : '';
    if (nextDomain !== domain) {
      snapshotQuery = '';
      snapshotPage = 1;
      lastActiveId = '';
      $('profiles-filter').value = '';
      closeSnapshotView();
    }
    domain = nextDomain;

    const [data, nextSettings] = await Promise.all([
      domain
        ? send({ type: 'STATUS', domain, tabId, windowId })
        : send({ type: 'SESSIONS', tabId, windowId }),
      send({ type: 'GET_SETTINGS' }).catch(() => null),
    ]);

    if (domain) {
      status = data;
      sessionData = null;
    } else {
      status = null;
      sessionData = data;
    }
    if (nextSettings) settings = nextSettings;
    else if (data && data.settings) settings = data.settings;

    render();
  } catch (e) {
    toastError(e);
  } finally {
    refreshing = false;
    if (refreshQueued) {
      refreshQueued = false;
      refresh();
    }
  }
}

function scheduleRefresh(delay = 160) {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => refresh(), delay);
}

/* ------------------------------------------------------------------ 编辑器 */

function openEditor(title, value = '', placeholder = '') {
  return new Promise((resolve) => {
    editorResolve = resolve;
    $('editor-title').textContent = title;
    const input = $('editor-input');
    input.value = value;
    input.placeholder = placeholder;
    $('editor').classList.remove('hidden');
    setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  });
}

function closeEditor(value) {
  $('editor').classList.add('hidden');
  $('editor-input').value = '';
  const resolve = editorResolve;
  editorResolve = null;
  if (resolve) resolve(value);
}

/* ------------------------------------------------------------------ 容器动作 */

async function createSession(btn, mode) {
  await busy(btn, t('common.creating'), async () => {
    const url = /^https?:/i.test(tabUrl) ? tabUrl : '';
    // tabId 是「临近 Tab」的锚点：新标签页插在当前这一页右边
    const r = await send({ type: 'CREATE_SESSION', mode, url, ...context() });
    if (r.fallback) {
      toast(t('toast.sessionCreatedDefault', { name: r.name }));
    } else {
      toast(t('toast.sessionCreated', { name: r.name }));
    }
    await refresh();
  });
}

async function activateSession(session, hit) {
  // 标题整行是点击区，不能把 textContent 换成"…"，否则卡片会被清空
  if (hit) {
    hit.disabled = true;
    hit.classList.add('is-busy');
  }
  try {
    await send({ type: 'ACTIVATE_SESSION', id: session.id, ...context() });
    toast(t('toast.sessionSwitched', { name: session.name }));
    await refresh();
  } catch (e) {
    toastError(e);
  } finally {
    if (hit) {
      hit.disabled = false;
      hit.classList.remove('is-busy');
    }
  }
}

/**
 * 「带入」：先问一句怎么带（仅打开 / 带状态 / 取消），再动手。
 * 「带状态」搬的是当前容器此刻的 cookie + 本地存储，不是某条快照。
 */
async function openCurrentInSession(session, btn, anchor) {
  // from 是"从哪儿搬状态"，也就是此刻这个页面所在的容器 —— 菜单要把它写进文案里
  // anchor 是菜单要贴着的那个节点：从「⋮」进来时 btn 是影子按钮（脱离文档，
  // 量不出位置），所以定位一律用 anchor；忙碌态仍然打在 btn 上。
  const plan = await chooseBringMode({ anchor: anchor || btn, session, from: current });
  if (!plan) return;
  // 菜单照常展开（「带上当前状态」要让用户看见），选了它才拦；
  // 「仅打开网址」是免费的，不能因为另一项要钱就把整层藏掉
  if (plan.carryState && !proGate()) return;

  await iconBusy(
    btn,
    async () => {
      // tabId 让「临近 Tab」知道该贴着谁开；sessionId 是"从哪个容器搬状态"
      await send({
        type: 'OPEN_IN_SESSION',
        id: session.id,
        url: tabUrl,
        carryState: plan.carryState || undefined,
        ...context(),
      });
      toast(plan.message);
      await refresh();
    },
    (e) => toastError(e)
  );
}

async function renameSession(session) {
  const name = await openEditor(t('sess.renameTitle'), session.name, t('sess.renamePlaceholder'));
  if (!name) return;
  try {
    await send({ type: 'RENAME_SESSION', id: session.id, name });
    toast(t('toast.renamedTo', { name }));
    await refresh();
  } catch (e) {
    toastError(e);
  }
}

/** 改颜色：一个动作、三个出口（徽标 / 标签组 / 卡片圆点），全在后台一处改。 */
async function setSessionColor(session, color) {
  try {
    await send({ type: 'SET_SESSION_COLOR', id: session.id, color });
    await refresh();
  } catch (e) {
    toastError(e);
  }
}

async function copySession(session, btn) {
  await busy(btn, t('common.copying'), async () => {
    const r = await send({ type: 'COPY_SESSION', id: session.id, ...context() });
    toast(copyResultText(r));
    await refresh();
  });
}

async function deleteSession(session, btn) {
  await busy(btn, t('common.deleting'), async () => {
    const r = await send({ type: 'DELETE_SESSION', id: session.id });
    toast(
      r && r.snapshots
        ? t('toast.sessionDeleted', { name: session.name, n: r.snapshots })
        : t('toast.sessionDeletedSimple', { name: session.name })
    );
    await refresh();
  });
}

/* ------------------------------------------------------------------ 快照动作 */

async function capture() {
  if (status && status.activeProfile) {
    await busy($('capture'), t('common.saving'), async () => {
      const r = await send({ type: 'CAPTURE', domain, ...context() });
      toast(t('toast.snapshotUpdated', { name: r.label }));
      await refresh();
    });
    return;
  }

  const label = await openEditor(t('snap.save'), '', t('snap.namePlaceholder'));
  if (label === null) return;
  await busy($('capture'), t('common.saving'), async () => {
    const r = await send({ type: 'CAPTURE', domain, label: label || undefined, ...context() });
    toast(t('toast.snapshotSaved', { name: r.label }));
    await refresh();
  });
}

/**
 * 另存一条新快照：正在用的那条原样留着。
 * 以前只有"保存/更新"一个入口，想存第二条只能先登出 —— 那是两件不同的事。
 */
async function captureNew() {
  const label = await openEditor(t('snap.saveAsNew'), '', t('snap.namePlaceholder'));
  if (label === null) return;
  await busy($('capture-new'), t('common.saving'), async () => {
    const r = await send({
      type: 'CREATE_SNAPSHOT',
      domain,
      label: label || undefined,
      ...context(),
    });
    toast(t('toast.snapshotCreated', { name: r.label }));
    await refresh();
  });
}

async function switchSnapshot(profile, hit) {
  // 点击区是标题行，不能像按钮那样改写 textContent，否则标题就没了
  if (hit) {
    hit.disabled = true;
    hit.classList.add('is-busy');
  }
  try {
    const r = await send({ type: 'RESTORE', domain, id: profile.id, ...context() });
    toast(
      t('toast.snapshotSwitched', {
        name: profile.display,
        cookies: r.cookies,
        origins: r.origins,
      })
    );
    await refresh();
  } catch (e) {
    toastError(e);
  } finally {
    if (hit) {
      hit.disabled = false;
      hit.classList.remove('is-busy');
    }
  }
}

async function renameSnapshot(profile) {
  const label = await openEditor(t('snap.renameTitle'), profile.label, t('snap.renamePlaceholder'));
  if (!label) return;
  try {
    await send({ type: 'RENAME_SNAPSHOT', domain, id: profile.id, label, ...context() });
    toast(t('toast.renamed'));
    await refresh();
  } catch (e) {
    toastError(e);
  }
}

async function copySnapshot(profile, btn) {
  await iconBusy(
    btn,
    async () => {
      const r = await send({ type: 'COPY_SNAPSHOT', domain, id: profile.id, ...context() });
      toast(t('toast.snapshotCopied', { name: r.label }));
      await refresh();
    },
    (e) => toastError(e)
  );
}

async function deleteSnapshot(profile, btn) {
  await iconBusy(
    btn,
    async () => {
      await send({ type: 'DELETE_SNAPSHOT', domain, id: profile.id, ...context() });
      toast(t('toast.snapshotDeleted', { name: profile.display }));
      await refresh();
    },
    (e) => toastError(e)
  );
}

/**
 * 登出不是一步到位的：点「登出」先就地展开两个选项 ——
 * 「直接登出」只清痕迹（快照原样留着），「保存并登出」先把这个号存回快照再清。
 * 用展开而不是确认弹窗：两个选项说的是不同的事，不是"确定/取消"。
 *
 * ⚠ 「点别处收起」的判定放在**捕获阶段**（见 bind 里的 clickInAcct）：
 *   展开时按钮的 textContent 会被改写，冒泡阶段再去 `contains(e.target)`
 *   可能面对一个已经脱离文档的节点 —— 那一下就会被当成"点了外面"，
 *   表现为 popup 里那个「要点两下」的 bug。
 */
let logoutOpen = false;
/** 本次点击是不是落在账号卡里 —— 捕获阶段记，冒泡阶段用（那时 DOM 可能已经变了） */
let clickInAcct = false;

function setLogoutOpen(open) {
  logoutOpen = open;
  $('logout-more').classList.toggle('is-open', open);
  const btn = $('logout');
  btn.textContent = open ? t('common.cancel') : t('site.logout');
  btn.classList.toggle('is-open', open);
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function toggleLogout() {
  setLogoutOpen(!logoutOpen);
}

async function doLogout(btn, capture) {
  await busy(btn, capture ? t('common.savingShort') : t('common.loggingOut'), async () => {
    // 还没有快照时，「保存并登出」要先把当前登录态存成一条
    if (capture && status && !status.activeProfile) {
      await send({ type: 'CAPTURE', domain, ...context() });
    }
    await send({ type: 'LOGOUT', domain, capture, ...context() });
    setLogoutOpen(false);
    toast(capture ? t('toast.loggedOutSaved') : t('toast.loggedOut'));
    await refresh();
  });
}

/* ------------------------------------------------------------------ 绑定 */

/**
 * UA 预设下拉框的选项。
 *
 * 单独成函数是因为语言一换这两条文案就变了（「不修改」「微信内置浏览器」），
 * 而选项是在 bind() 里一次性建好的 —— 不重铺的话切完语言下拉框里还留着上一门语言。
 */
function fillUaOptions() {
  const sel = $('ua-select');
  const keep = sel.value;
  sel.textContent = '';
  for (const preset of UA_PRESETS) {
    const opt = document.createElement('option');
    opt.value = preset.id;
    opt.textContent = uaLabel(preset, t);
    sel.appendChild(opt);
  }
  sel.value = keep;
}

function bind() {
  $('new-isolated').addEventListener('click', (e) => createSession(e.currentTarget, 'isolated'));

  snapshotView = createPushView({
    view: $('snapshot-view'),
    shell: document.querySelector('.push-shell'),
    veil: $('snapshot-veil'),
    trigger: $('domain-trigger'),
    // 每次打开都重新定位到"使用中"的快照那一页：它可能在第 2 页
    onOpen: () => {
      lastActiveId = '';
      if (status) renderProfiles();
    },
  });

  $('domain-trigger').addEventListener('click', toggleSnapshotView);
  $('snapshot-back').addEventListener('click', closeSnapshotView);
  $('session-filter').addEventListener('input', (e) => {
    sessionQuery = e.target.value;
    sessionPage = 1;
    renderSessions();
  });
  $('session-prev').addEventListener('click', () => {
    sessionPage = Math.max(1, sessionPage - 1);
    renderSessions();
  });
  $('session-next').addEventListener('click', () => {
    sessionPage += 1;
    renderSessions();
  });
  $('profiles-filter').addEventListener('input', (e) => {
    snapshotQuery = e.target.value;
    snapshotPage = 1;
    if (status) renderProfiles();
  });
  $('profiles-prev').addEventListener('click', () => {
    snapshotPage = Math.max(1, snapshotPage - 1);
    if (status) renderProfiles();
  });
  $('profiles-next').addEventListener('click', () => {
    snapshotPage += 1;
    if (status) renderProfiles();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    // 菜单开着时 Esc 只关菜单（menu.js 自己处理，并且已经截断传播）。
    // 兜底：万一那一层没拦住，也不该把背后的视图一起关掉。
    if (isMenuOpen()) return;
    // 编辑器是压在视图上面的模态，Esc 先关它，别顺手把下面的视图也关了
    if (!$('editor').classList.contains('hidden')) return;
    if (logoutOpen) {
      setLogoutOpen(false);
      return;
    }
    if (snapshotViewOpen()) closeSnapshotView();
  });
  document.addEventListener(
    'click',
    (e) => {
      const t = e.target;
      clickInAcct = !!(t && t.closest && t.closest('#acct'));
    },
    true
  );
  document.addEventListener('click', () => {
    if (logoutOpen && !clickInAcct) setLogoutOpen(false);
  });

  $('capture').addEventListener('click', capture);
  $('capture-new').addEventListener('click', captureNew);
  $('logout').addEventListener('click', toggleLogout);
  $('logout-direct').addEventListener('click', (e) => doLogout(e.currentTarget, false));
  $('logout-save').addEventListener('click', (e) => doLogout(e.currentTarget, true));

  $('t-auto').addEventListener('change', async (e) => {
    const value = e.target.checked;
    try {
      // 自动清理 = 关页清数据 + 访问时删历史 + 启动时清崩溃残留，保持一个开关。
      await send({
        type: 'SET_POLICY',
        domain,
        patch: { autoWipe: value, wipeHistory: value, wipeOnStartup: value },
      });
      await refresh();
    } catch (err) {
      e.target.checked = !value;
      toastError(err);
    }
  });

  /**
   * 「自动快照」：打开该域时自动用上次容器用过的快照。
   * 这里只记开关；真正的恢复在页面加载完成时由后台做，不会当场刷新页面。
   */
  $('t-snapshot').addEventListener('change', async (e) => {
    const value = e.target.checked;
    try {
      const patch = { autoSnapshot: value };
      // 还没托管过的域：只打开「自动快照」不该顺手把「自动清理」也打开
      if (value && !(status && status.policy)) {
        Object.assign(patch, { autoWipe: false, wipeHistory: false, wipeOnStartup: false });
      }
      await send({ type: 'SET_POLICY', domain, patch, ...context() });
      toast(value ? t('policy.snapToastOn') : t('policy.snapToastOff'));
      await refresh();
    } catch (err) {
      e.target.checked = !value;
      toastError(err);
    }
  });

  $('t-group').addEventListener('change', async (e) => {
    const value = e.target.checked;
    try {
      settings = await send({ type: 'SET_SETTINGS', patch: { autoGroup: value } });
      toast(value ? t('opt.toastGroupOn') : t('opt.toastGroupOff'));
      await refresh();
    } catch (err) {
      e.target.checked = !value;
      toastError(err);
    }
  });

  $('t-temp-window').addEventListener('change', async (e) => {
    const value = e.target.checked;
    // 只拦"打开"：降级用户必须还能把自己身上亮着的 PRO 开关关掉
    if (value && !proGate()) {
      e.target.checked = false;
      return;
    }
    try {
      settings = await send({ type: 'SET_SETTINGS', patch: { tempNewWindow: value } });
      toast(value ? t('opt.toastWindowOn') : t('opt.toastWindowOff'));
      await refresh();
    } catch (err) {
      e.target.checked = !value;
      toastError(err);
    }
  });

  // 「临近 Tab」：只决定新标签页插在哪，不改任何归属关系
  $('t-near').addEventListener('change', async (e) => {
    const value = e.target.checked;
    if (value && !proGate()) {
      e.target.checked = false;
      return;
    }
    try {
      settings = await send({ type: 'SET_SETTINGS', patch: { nearTab: value } });
      toast(value ? t('toast.nearOn') : t('toast.nearOff'));
      await refresh();
    } catch (err) {
      e.target.checked = !value;
      toastError(err);
    }
  });

  // 浏览器 UA：预设下拉框（存预设 id，后台换算成请求头里的 UA 串）
  fillUaOptions();
  $('ua-select').addEventListener('change', async (e) => {
    const value = e.target.value;
    // 选回「不修改」是关掉，不拦
    if (value && !proGate()) {
      e.target.value = '';
      return;
    }
    try {
      await send({ type: 'SET_SESSION_UA', ua: value, ...context() });
      toast(value ? t('toast.uaOn') : t('toast.uaOff'));
      await refresh();
    } catch (err) {
      toastError(err);
      await refresh();
    }
  });

  // 出口代理：容器级，改完由后台按活动标签页重算
  $('proxy-select').addEventListener('change', async (e) => {
    const value = e.target.value;
    try {
      await send({ type: 'SET_SESSION_PROXY', proxyId: value, ...context() });
      toast(value ? t('toast.proxyOn') : t('toast.proxyOff'));
      await refresh();
    } catch (err) {
      toastError(err);
      await refresh();
    }
  });
  $('proxy-manage').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('src/options/options.html#proxy') });
  });

  $('open-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('open-options-top').addEventListener('click', () => chrome.runtime.openOptionsPage());

  $('editor-cancel').addEventListener('click', () => closeEditor(null));
  $('editor-ok').addEventListener('click', () => closeEditor($('editor-input').value.trim()));
  $('editor-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') closeEditor($('editor-input').value.trim());
    if (e.key === 'Escape') closeEditor(null);
  });
  $('editor').addEventListener('click', (e) => {
    if (e.target === $('editor')) closeEditor(null);
  });
}

/* ------------------------------------------------------------------ 启动 */

function listen() {
  if (chrome.tabs && chrome.tabs.onActivated) {
    chrome.tabs.onActivated.addListener(() => scheduleRefresh());
  }
  if (chrome.tabs && chrome.tabs.onUpdated) {
    chrome.tabs.onUpdated.addListener((id, info) => {
      if (!info || info.url || info.status === 'complete') scheduleRefresh();
    });
  }
  if (chrome.windows && chrome.windows.onFocusChanged) {
    chrome.windows.onFocusChanged.addListener(() => scheduleRefresh());
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) scheduleRefresh(60);
  });
  // 侧边栏会长期开着，定时补一次，避免标签页/窗口事件漏掉时界面停住。
  setInterval(() => {
    if (!document.hidden) refresh();
  }, 12_000);
}

/**
 * 兜底页面：从 `?why=` 解释"为什么你看到的是一页，而不是 Chrome 的侧边栏"。
 *
 * 后台调 `chrome.sidePanel.open()` 被拒时，会把这个页面当普通标签页开出来，
 * 并把拒绝原因带在地址上。不解释的话，用户只会看到"点了右键菜单，结果多了一页"
 * —— 既不知道自己没点错，也没法把原因告诉别人。留 12 秒，比普通提示久一点。
 */
function explainFallback() {
  let why = '';
  try {
    why = new URLSearchParams(location.search).get('why') || '';
  } catch {
    why = '';
  }
  if (!why) return;
  toast(t('toast.sidePanelFallback', { why }), true, 12_000);
}

async function main() {
  /* 先铺语言再渲染：标签里不留原文，applyI18n 之前那些节点是空的 */
  await bootI18n();
  /* 吸顶标题栏的投影只在滚动之后出现（见 ui.css 的 `.sp-hd.is-lifted`） */
  watchBarLift(document.querySelector('.sp-hd'));
  onLangChange(() => {
    applyI18n(document);
    /* 登出按钮的文案是**状态**（「登出」/「取消」），applyI18n 会按 key 写回「登出」
       —— 展开着的时候要按当前状态重新盖一次 */
    if (logoutOpen) setLogoutOpen(true);
    /* 语言变了要重画：动态文案（时间、计数、容器副标题）都是渲染时取的词 */
    fillUaOptions();
    refresh();
  });

  explainFallback();
  bind();
  listen();
  await refresh();
}

main();
