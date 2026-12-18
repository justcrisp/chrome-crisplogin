import { hostOf, registrableDomain } from '../background/policy.js';
import { initials } from '../background/identity.js';
import { colorHex } from '../shared/colors.js';
import { send, fmtTime, fmtSize, withBusy } from '../shared/rpc.js';
import { createToast } from '../shared/toast.js';
import { filterList, pageOf, pageForIndex } from '../shared/pager.js';
import { createPushView } from '../shared/view.js';
import { actionButton, iconBusy } from '../shared/icons.js';
import { sessionCard as buildSessionCard, copyResultText } from '../shared/session-card.js';
import { chooseBringMode } from '../shared/bring.js';
import { chooseSiteAndOpen, siteOpenedMessage } from '../shared/sites.js';
import { isMenuOpen, openMenu } from '../shared/menu.js';
import { storeUrl } from '../shared/review.js';
import { applyPlan } from '../shared/plan.js';
import { watchBarLift } from '../shared/scroll-shadow.js';
import { UA_PRESETS, uaLabel } from '../shared/ua.js';
import { bootI18n, applyI18n, currentLang, onLangChange, t } from '../shared/i18n.js';
import { announcementFor, renderEntry, DIGEST_MAX } from '../shared/changelog.js';
import { changelogUrl } from '../shared/links.js';
import { KEYS } from '../background/store.js';

const $ = (id) => document.getElementById(id);

let domain = '';
let tabId = 0;
let windowId = 0;
let tabUrl = '';
let status = null;
let sessionData = null;
// Chrome 的 popup 最高 600px，超了就只能出滚动条。
// 每页 6 条是产品定的（一屏能扫完常见的"两三个号"而不用翻页）；
// 代价是快照多的时候 popup 自己要滚 —— 所以打开时要把"使用中"的那条
// 自动翻到它所在的页（见 renderProfiles），否则当前快照会落在视口外面。
const PROFILE_PAGE_SIZE = 6;
const SESSION_PAGE_SIZE = 5;
/** Chrome popup 的高度上限（超过它只能内部滚动）。 */
const POPUP_MAX_H = 600;
let profileQuery = '';
let profilePage = 1;
let sessionQuery = '';
let sessionPage = 1;
/** 上一次看到的"使用中快照 / 当前容器"，变了就自动翻到它那一页。 */
let lastSessionId = '';
/** 'capture' | 'rename' | 'session-rename' */
let formMode = null;
let formTarget = '';
/** 容器管理视图的推进转场控制器，在 bind() 里创建 */
let sessionView = null;

/* ------------------------------------------------------------------ 工具 */

const toast = createToast($('toast'));

/**
 * 出错时统一走这里：PRO 功能的拒绝要**带一个动作**。
 *
 * 「这是 PRO 功能。」之后不跟一句"那我去哪儿开"，用户就只能自己去翻设置页
 * （而这个扩展的设置页有九个分组）。带一个「我去激活」直接落到授权那一栏，
 * 是这句话唯一有用的后续。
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
 * 当前是不是 PRO。
 *
 * 只做**界面这一道**：真正的闸门在后台（每个 PRO 消息都过 `requirePro()`）。
 * 这里的意义是"点了先告诉他为什么不行"，而不是"发出去再报错" —— 后者在
 * 网络慢的时候会先闪一下忙碌态，用户以为成功了。
 */
let isPro = false;

/**
 * PRO 功能被点到时统一说一句 —— 带「我去激活」。
 *
 * 后台也会拦（`requirePro()`），但那条错误回到界面时也是这句话，
 * 所以两条路走同一个函数：用户看到的提示不该取决于"是界面先拦还是后台先拦"。
 */
function proToast() {
  toast(t('err.proOnly'), true, {
    label: t('pro.goto'),
    // 直接落到设置页的授权那一栏（#license），而不是让用户自己找
    run: () => send({ type: 'OPEN_OPTIONS', section: 'license' }),
  });
}

/** PRO 功能被点到时统一说一句。返回 false 方便写成 `if (!proGate()) return;` */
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

function currentSession() {
  return (status && status.session) || (sessionData && sessionData.current) || null;
}

function currentSessions() {
  return (status && status.sessions) || (sessionData && sessionData.sessions) || [];
}

function currentSessionId() {
  const s = currentSession();
  return s ? s.id : '';
}

/**
 * 快照头像的颜色 = 它所属**容器**的颜色。
 *
 * 之前是按快照 id 哈希出一个色相，同一屏里六个号六个颜色，谁也不代表什么 ——
 * 颜色只有落在"容器"这个真实维度上才有意义：一眼看出这个号归哪个容器。
 * 认不出容器时返回空串，让 CSS 退回中性灰，不猜。
 */
function paintAva(node, ownerId) {
  const owner = currentSessions().find((s) => s.id === ownerId);
  const hex = owner && owner.color ? colorHex(owner.color) : '';
  if (hex) node.style.setProperty('--ava', hex);
  else node.style.removeProperty('--ava');
}

function context() {
  return { sessionId: currentSessionId(), tabId };
}

/** 两步确认：破坏性操作按钮先变成「确认?」，3 秒内不动就回退。 */

/* ------------------------------------------------------------------ 渲染 */

/**
 * 让 popup 按当前界面的内容撑开。
 *
 * 容器管理是 position:fixed 的浮层，高度永远等于窗口高度 ——
 * 内容比窗口高时只能浮层内部滚动。这里反过来：先量内容要多高，
 * 再把 body 的 min-height 抬上去，Chrome 会跟着把 popup 放大。
 *
 * 两个坑（都会表现成"就差一点点"的滚动条）：
 *  1. 浮层打开时，底下的 shell 还在文档流里。它比浮层内容高一截时，
 *     文档高度取的是 shell 的高度 —— 浮层自己明明放得下，却仍然出滚动条。
 *     所以打开期间给 html 挂 `is-view-open`：shell 改 fixed（见 popup.css），
 *     文档高度只由 min-height 决定，同时把根滚动条彻底关掉。
 *  2. 量高度不能碰布局 —— 见 measureViewHeight。
 */
const VIEW_ANIM_MS = 440;
let fitTimer = null;

/**
 * 浮层"内容有多高"。
 *
 * 以前是把 `.view` 临时改成 `position: static; transform: none`，量 offsetHeight，
 * 量完再还原。数字是对的，代价是**这一瞬间浮层回到了文档流**：文档高度当场变成
 * "整个浮层"的高度，冒出一条竖向滚动条；滚动条吃掉 10px，视口从 386 变成 376，
 * 而 body 和 `.app.is-pushed` 仍按 386 排 —— 横向溢出 10px，Chrome 就把 popup
 * 窗口从 386 撑到 396，下一帧还原时又缩回去。用户看到的是
 * **"toast 一出现，整个界面左右抖一下"**（每次 renderSessions 都会走这里，
 * 所以切开关、翻页、改名字都抖）。
 *
 * 现在只读两个数字：头部高度 + 内容区的 scrollHeight。全程不写任何样式，
 * 布局一次都不重排到"更高的样子"上。内容区比可用高度矮时 scrollHeight
 * 等于它的 clientHeight，加起来正好是窗口高度 —— 和以前量出来的一致。
 */
function measureViewHeight(view) {
  const hd = view.querySelector('.view-hd');
  const body = view.querySelector('.view-body');
  if (!hd || !body) return view.offsetHeight;
  return hd.offsetHeight + body.scrollHeight;
}

function fitPopup() {
  const view = $('session-view');
  if (!view || !view.classList.contains('is-open')) {
    dropFit();
    return;
  }
  clearTimeout(fitTimer);
  document.documentElement.classList.add('is-view-open');
  const h = Math.ceil(measureViewHeight(view));
  document.body.style.minHeight = `${Math.min(POPUP_MAX_H, h)}px`;
}

/** 收起视图后恢复原状：等退场动画播完再缩，否则动画会被截断。 */
function dropFit() {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(() => {
    document.body.style.minHeight = '';
    document.documentElement.classList.remove('is-view-open');
  }, VIEW_ANIM_MS);
}

function render() {
  renderNow();
  fitPopup();
}

function renderNow() {
  const sessions = currentSessions();
  const session = currentSession();
  /* 左边缘那条签名色带 = 当前容器的颜色（见 popup.css 的 .app::before）。
     认不出容器时**移除**变量而不是设成空串：`var(--rail, 兜底)` 只在变量
     不存在时才用兜底，空串会算成无效值，色带直接变透明。 */
  const rail = session && session.color ? colorHex(session.color) : '';
  if (rail) document.documentElement.style.setProperty('--rail', rail);
  else document.documentElement.style.removeProperty('--rail');
  renderSessions(sessions, session ? session.id : '');
  renderSessionHeader(session);

  // 授权状态跟着 STATUS / SESSIONS 一起下来（两个消息都带 license），
  // 不单独发一次 LICENSE_STATE：popup 打开时多一次往返就是多一次闪烁。
  const lic = (status && status.license) || (sessionData && sessionData.license) || null;
  isPro = !!(lic && lic.plan === 'pro');
  // logo 角标（FREE / PRO）和功能名后面那把锁，都跟着这一个状态走
  applyPlan(isPro);

  const caps =
    (status && status.capabilities) || (sessionData && sessionData.capabilities) || null;
  renderCapability(caps);

  // 容器级开关跟"当前页是不是网页"无关：非网页标签页上也能改，所以放在提前返回之前
  const settings = (status && status.settings) || (sessionData && sessionData.settings) || null;
  const temporary = !!(session && session.mode === 'isolated');
  $('t-group').checked = !!(settings && settings.autoGroup);
  $('t-temp-window').checked = !!(settings && settings.tempNewWindow);
  $('t-near').checked = !!(settings && settings.nearTab);

  // UA 是**容器**级设置：切号（换快照）不该顺手把"这台浏览器长什么样"也换掉。
  $('ua-select').value = (session && session.ua) || '';
  $('ua-select').disabled = !session;
  renderProxy(session, (status && status.proxies) || (sessionData && sessionData.proxies) || null);
  // 「偏好」里的两个开关只对自定义容器有意义：默认容器没有"自定义容器窗口"这回事，
  // 标签分组也只圈自定义容器的标签页。默认容器下禁用，别让它们看起来能点。
  $('t-group').disabled = !temporary;
  $('t-temp-window').disabled = !temporary;
  $('t-group').title = temporary ? '' : t('sess.onlyIsolated');
  $('t-temp-window').title = temporary ? '' : t('sess.onlyIsolated');
  $('t-group-sub').textContent = temporary ? t('pref.groupSub') : t('sess.onlyIsolated');
  $('t-temp-window-sub').textContent = temporary ? t('pref.windowSub') : t('sess.onlyIsolated');

  renderReview((status && status.review) || (sessionData && sessionData.review) || null);

  if (!status) {
    $('main').classList.add('hidden');
    $('unsupported').classList.toggle('hidden', !!domain);
    return;
  }

  $('main').classList.remove('hidden');
  $('unsupported').classList.add('hidden');

  const pol = status.policy;
  // 「已托管」不再显示：存一次快照就会建策略，每个容器都会有，恒亮的标签没有信息量。
  // 只有「未托管」值得说 —— 那意味着关掉标签页什么都不会清。
  const chip = $('chip');
  chip.textContent = t('header.unmanaged');
  chip.className = 'chip chip-off';
  chip.classList.toggle('hidden', !!pol);

  renderAccount();
  renderProfiles();

  $('lock').classList.toggle('hidden', !status.vault.locked);

  // 未托管 = 关标签页什么都不会清，所以开关应该是"关"，不能拿默认值冒充"开"。
  // 打开它会真的建一条策略（这才叫"托管"），不是只改个开关。
  $('t-auto').checked = temporary ? true : !!(pol && pol.autoWipe);
  $('t-auto').disabled = temporary;
  $('t-auto').title = temporary
    ? t('policy.autoHintTemp')
    : pol
      ? t('policy.autoHintOn')
      : t('policy.autoHintOff');
  $('t-auto-sub').textContent = temporary ? t('policy.autoSubTemp') : t('policy.autoSub');

  // 「自动快照」只对自定义容器生效：默认容器里这个开关禁用，并把理由写在副标题上。
  // 后台 SET_POLICY 也拦着 —— 界面上的"不可用"必须是真的，不能只是画上去。
  // 接的是**这个容器**上次用过的快照，指针来自 status.lastProfile。
  const lastId = status.lastProfile || '';
  const hasLast = !!lastId && (status.profiles || []).some((p) => p.id === lastId);
  $('t-snapshot').checked = !!(pol && pol.autoSnapshot);
  $('t-snapshot').disabled = !temporary;
  $('t-snapshot').title = !temporary
    ? t('sess.onlyIsolated')
    : hasLast
      ? t('policy.snapHintOn')
      : t('policy.snapHintOff');
  $('t-snapshot-sub').textContent = !temporary
    ? t('sess.onlyIsolated')
    : !status.profiles || !status.profiles.length
      ? t('policy.snapEmpty')
      : hasLast
        ? t('policy.snapHintOn')
        : t('policy.snapNone');
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * 空态：一个"空位以待"的淡图标 + 一句说明。
 *
 * 只给"还没有内容"用；"没匹配到"是查询结果，加个空框反而像出错了。
 */
function emptyState(text) {
  const box = el('div', 'empty');
  box.innerHTML =
    '<svg width="26" height="26" viewBox="0 0 26 26" fill="none" stroke="currentColor" ' +
    'stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="3.2" y="5.2" width="19.6" height="15.6" rx="3.4" stroke-dasharray="3 3"/>' +
    '<path d="M13 10.4v5.2M10.4 13h5.2"/></svg>';
  box.appendChild(el('span', '', text));
  return box;
}

function renderSessions(list, currentId, { jumpToCurrent = false } = {}) {
  const box = $('sessions');
  const filtered = filterList(list, sessionQuery, (s) =>
    [
      s.name,
      s.mode === 'isolated' ? t('sess.new') : t('sess.modeDefault'),
      s.default ? t('sess.badgeDefault') : '',
      s.id === currentId ? t('sess.badgeCurrent') : '',
    ].join(' ')
  );

  // 打开视图、或当前容器变了：翻到当前容器那一页，
  // 否则"当前"可能排在第二页，看不到自己在哪
  if (jumpToCurrent || (currentId && currentId !== lastSessionId)) {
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
    filtered.length === list.length
      ? list.length
        ? t('common.count', { n: list.length })
        : ''
      : `${filtered.length}/${list.length}`;

  if (!list.length) {
    box.appendChild(emptyState(t('sess.empty')));
    renderPager('session', page);
    if (sessionViewOpen()) fitPopup();
    return;
  }

  if (!filtered.length) {
    box.appendChild(el('div', 'empty', t('sess.emptyFiltered')));
    renderPager('session', page);
    if (sessionViewOpen()) fitPopup();
    return;
  }

  for (const s of page.items) box.appendChild(sessionCard(s, currentId));
  renderPager('session', page);
  // 翻页 / 筛选都会改变浮层内容高度；不重量一次就会留出空白或者挤出滚动条
  if (sessionViewOpen()) fitPopup();
}

/**
 * 一张容器卡片 —— 布局和「⋮」溢出都交给 shared/session-card.js。
 *
 * 这里只提供"点下去做什么"：popup 的改名是内嵌表单、复制/删除要配忙碌态、
 * 「带入」要先问一句怎么带。这些和侧边栏不一样，不能合并。
 */
function sessionCard(s, currentId) {
  return buildSessionCard(s, {
    currentId,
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
  // 「选择快照站点」整项是 PRO：它下面那一层就是站点列表本身，
  // 所以拦在开列表之前（菜单项照常显示，见 session-card.js 的 submenu 标记）。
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

function renderSessionHeader(session) {
  $('host-session').textContent = session ? session.name : '—';
  $('host-session').title = session ? session.name : '';
  $('session-trigger').disabled = !session;
  $('session-sub').textContent = session
    ? `${session.name} · ${session.mode === 'isolated' ? t('sess.new') : t('sess.modeDefault')}`
    : '—';
}

function renderCapability(caps) {
  const el = $('capability');
  if (!caps || caps.isolated !== false) {
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  el.textContent = t('sess.windowFailed');
}

/**
 * 出口代理那一行。
 *
 * 三个状态必须分开说，否则用户没法判断自己到底在不在代理后面：
 *   - 没配 → 直连；
 *   - 配了、但此刻不是活动标签页所属的容器 → 「切到本容器时生效」（Chrome 只有一份设置）；
 *   - 配了且正在生效 → 「生效中」；被别的扩展抢走 → 明说「被其它扩展接管」。
 */
function renderProxy(session, payload) {
  const sel = $('proxy-select');
  const list = (payload && payload.list) || [];
  const state = (payload && payload.state) || null;
  const currentId = (session && session.proxyId) || '';

  sel.innerHTML = '';
  sel.appendChild(new Option(t('pref.proxyDirectOption'), ''));
  for (const p of list) sel.appendChild(new Option(p.label || p.name, p.id));
  sel.value = currentId;
  sel.disabled = !session || !!(state && state.supported === false);

  const sub = $('proxy-sub');
  if (!session) {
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
  // 冻结状态值得说一句：不然别的容器的页面在后台报网络错误，没人知道是这里干的
  const freeze = payload && payload.freeze;
  if (freeze && freeze.on === false) bits.push(t('pref.freezeOff'));
  else if (freeze && freeze.tabs) bits.push(t('pref.freezePaused', { n: freeze.tabs }));
  sub.textContent = bits.join(' · ');
}

function renderAccount() {
  const active = status.activeProfile;
  const ava = $('acct-ava');
  // 「⋯」只在有当前账号时出现：没有快照就没有"这一条"可改名 / 复制 / 删除
  $('acct-more').classList.toggle('hidden', !active);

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
    // 有"使用中"的快照时，主按钮只更新那一条；想再存一条新的走这个按钮。
    $('capture-new').classList.remove('hidden');
  } else {
    ava.textContent = '?';
    ava.classList.add('idle');
    ava.style.removeProperty('--ava');
    $('acct-name').textContent = t('site.noAccount');
    $('acct-sub').textContent = status.counts.cookies ? t('site.hasCookiesNoSnap') : t('site.loginHint2');
    $('capture').textContent = t('snap.save');
    // 没有使用中的快照时，主按钮本身就是新建，第二个按钮是多余的
    $('capture-new').classList.add('hidden');
  }
}

function renderProfiles() {
  const box = $('profiles');
  const all = status.profiles || [];
  /*
   * 只列**别的**号：当前账号已经在上面那一区（带着它的「更新 / 登出」），
   * 同一条快照在相隔 80px 的地方再出现一次，是这一屏最刺眼的重复。
   *
   * 一个别的号都没有时整个分区收起来 —— 一个"暂无内容"的空框比空着更吵，
   * 而且当前账号块已经把状态说清楚了。管理当前这条（改名/复制/删除）
   * 走它右上角的「⋯」。
   */
  const others = all.filter((p) => !p.active);

  /* 搜索框只在号够多的时候出现：一条号的列表配一个搜索框是纯噪音。
     收起时顺手把上一次的查询清掉 —— 否则列表会"被一个看不见的过滤条件筛着"。 */
  const needFilter = others.length >= 4;
  $('profiles-filter').classList.toggle('hidden', !needFilter);
  if (!needFilter && profileQuery) {
    profileQuery = '';
    $('profiles-filter').value = '';
  }

  const list = filterList(others, profileQuery, (p) =>
    [p.display, p.label, p.identity && p.identity.email].filter(Boolean).join(' ')
  );

  const page = pageOf(list, profilePage, PROFILE_PAGE_SIZE);
  profilePage = page.page;

  $('snap-sec').classList.toggle('hidden', !others.length);

  box.innerHTML = '';
  $('profiles-n').textContent =
    list.length === others.length
      ? others.length
        ? t('common.count', { n: others.length })
        : ''
      : `${list.length}/${others.length}`;

  if (!others.length) {
    renderPager('profiles', page);
    return;
  }

  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = t('snap.emptyFiltered');
    box.appendChild(empty);
    renderPager('profiles', page);
    return;
  }

  for (const p of page.items) {
    const row = document.createElement('div');
    row.className = `prof${p.active ? ' active' : ''}`;

    const ava = document.createElement('div');
    ava.className = 'ava';
    ava.textContent = initials(p.display);
    paintAva(ava, p.owner);

    // 「使用中」贴在标题后面：它是这条快照的状态，不该跟"改名/复制/删除"挤一排，
    // 也不该缩成图标底下 7px 的小字（那个字号在视网膜屏上等于看不见）
    const avaWrap = document.createElement('div');
    avaWrap.className = 'ava-wrap';
    avaWrap.appendChild(ava);

    const main = document.createElement('div');
    main.className = 'prof-main';

    // 标题就是切换入口（不再是"标题+元信息"整块）。
    // 列表里只有本容器自己的快照，所以不存在"别人锁着不能点"的情况。
    const canSwitch = !p.active;
    const name = document.createElement(canSwitch ? 'button' : 'div');
    name.className = `prof-name${canSwitch ? ' prof-hit' : ''}`;
    name.textContent = p.display;
    if (p.active) {
      name.title = p.label;
    } else {
      name.type = 'button';
      name.title = t('snap.switchTo', { name: p.display });
      name.addEventListener('click', () => switchTo(p, name));
    }

    const meta = document.createElement('div');
    meta.className = 'prof-meta';
    // 体积只放进 title：行内空间留给邮箱和时间，体积基本没人看
    const bits = [relTime(p.updatedAt || p.createdAt)];
    if (p.identity && p.identity.email && p.identity.email !== p.display) {
      bits.unshift(p.identity.email);
    }
    if (p.encrypted) bits.push(t('snap.encrypted'));
    if (p.autoTarget) bits.push(t('snap.autoTarget'));
    meta.textContent = bits.filter(Boolean).join(' · ');
    meta.title = `${meta.textContent} · ${fmtSize(p.size)}`;

    const head = document.createElement('div');
    head.className = 'prof-head';
    head.append(name);
    if (p.active) head.append(el('span', 'tag tag-on', t('snap.active')));

    main.append(head, meta);

    const actions = document.createElement('div');
    actions.className = 'prof-actions';

    // 从左到右：改名 / 复制 / 删除。
    // 名称和说明放进 title（悬浮才出现），点之前就能知道它会做什么。
    actions.append(
      actionButton({
        icon: 'rename',
        label: t('snap.rename'),
        hint: t('snap.renameHint'),
        onClick: () => openForm('rename', p.id, p.label),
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

/**
 * 评价提示。
 *
 * 「该不该弹」由后台一个人算（`review.due`），这里只负责画 —— 判断放在两处，
 * popup 和侧边栏就会各弹一次，或者一个弹一个不弹。
 *
 * 地址没配就**不显示**：还没上架时弹一条"去评价"，点下去只会跳到 404。
 * 那个代价比"这个版本没有评价引导"大得多。
 */
function renderReview(rv) {
  const on = !!(rv && rv.due) && !!storeUrl();
  $('review').classList.toggle('hidden', !on);
}

function renderPager(prefix, info) {
  const pager = $(`${prefix}-pager`);
  pager.classList.toggle('hidden', info.pages <= 1);
  $(`${prefix}-page`).textContent = info.pages ? `${info.page} / ${info.pages}` : '';
  $(`${prefix}-prev`).disabled = info.page <= 1;
  $(`${prefix}-next`).disabled = info.page >= info.pages;
}

function sessionViewOpen() {
  return !!(sessionView && sessionView.isOpen());
}

function openSessionView() {
  sessionView?.open();
}

function closeSessionView() {
  sessionView?.close();
}

function toggleSessionView() {
  if (sessionViewOpen()) closeSessionView();
  else openSessionView();
}

/* ------------------------------------------------------------------ 刷新 */

async function refresh() {
  if (domain) {
    status = await send({ type: 'STATUS', domain, tabId, windowId });
    sessionData = null;
  } else {
    status = null;
    sessionData = await send({ type: 'SESSIONS', tabId, windowId });
  }
  render();
}

/* ------------------------------------------------------------------ 表单 */

function openForm(mode, target = '', value = '') {
  formMode = mode;
  formTarget = target;
  $('label-form').classList.remove('hidden');
  $('label-title').textContent =
    mode === 'rename'
      ? t('snap.renameTitle')
      : mode === 'session-rename'
        ? t('sess.renameTitle')
        : mode === 'create'
          ? t('snap.saveAsNew')
          : t('snap.save');
  const input = $('label-input');
  input.value = value;
  input.placeholder =
    mode === 'rename'
      ? t('snap.renamePlaceholder')
      : mode === 'session-rename'
        ? t('sess.renamePlaceholder')
        : t('snap.namePlaceholder');
  input.focus();
  input.select();
}

function closeForm() {
  formMode = null;
  formTarget = '';
  $('label-form').classList.add('hidden');
  $('label-input').value = '';
}

async function submitForm() {
  const mode = formMode;
  if (!mode) return;
  const value = $('label-input').value.trim();
  const btn = $('label-ok');

  await busy(btn, t('common.working'), async () => {
    if (mode === 'rename') {
      if (!value) throw new Error(t('err.nameEmpty'));
      await send({ type: 'RENAME_SNAPSHOT', domain, id: formTarget, label: value, ...context() });
      toast(t('toast.renamed'));
    } else if (mode === 'session-rename') {
      if (!value) throw new Error(t('err.nameEmpty'));
      await send({ type: 'RENAME_SESSION', id: formTarget, name: value });
      toast(t('toast.renamedTo', { name: value }));
    } else if (mode === 'capture') {
      const r = await send({
        type: 'CAPTURE',
        domain,
        label: value || undefined,
        ...context(),
      });
      toast(t('toast.snapshotSaved', { name: r.label }));
    } else if (mode === 'create') {
      // 新建 ≠ 更新：走 CREATE_SNAPSHOT（后台 forceNew），正在用的那条原样留着
      const r = await send({
        type: 'CREATE_SNAPSHOT',
        domain,
        label: value || undefined,
        ...context(),
      });
      toast(t('toast.snapshotCreated', { name: r.label }));
    }
    closeForm();
    await refresh();
  });
}

/* ------------------------------------------------------------------ 容器动作 */

async function activateSession(session, hit) {
  // 标题整行是点击区，不能像按钮那样把 textContent 换成"…"，否则卡片会被清空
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
 *
 * 「带状态」搬的是**当前容器**在这个域上此刻的 cookie + 本地存储，
 * 不是某条快照 —— 所以不用先在那个容器里存过号，也不会动它的快照指针。
 */
async function openCurrentInSession(session, btn, anchor) {
  // from 是"从哪儿搬状态"，也就是此刻这个页面所在的容器 —— 菜单要把它写进文案里
  // anchor 是菜单要贴着的那个节点：从「⋮」进来时 btn 是影子按钮（脱离文档，
  // 量不出位置），所以定位一律用 anchor；忙碌态仍然打在 btn 上。
  const plan = await chooseBringMode({ anchor: anchor || btn, session, from: currentSession() });
  if (!plan) return;
  // 菜单照常展开（「带上当前状态」那一项要让用户看见有这么个功能），
  // 但选了它才拦：「仅打开网址」是免费的，不能因为另一项要钱就把整层菜单藏掉。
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

async function createSession(btn) {
  await busy(btn, t('common.creating'), async () => {
    const startUrl = /^https?:/i.test(tabUrl)
      ? tabUrl
      : domain
        ? `https://${domain}/`
        : '';
    // 按钮写的是「自定义容器」，就真的按 isolated 建：mode:'auto' 会看
    // settings.sessionMode，用户把它设成 normal 时这里会建出默认容器，跟按钮说的不一样。
    // 建不出来时后台自己退回 normal，toast 会说明。
    // tabId 是「临近 Tab」的锚点：新标签页插在当前这一页右边。
    const r = await send({ type: 'CREATE_SESSION', mode: 'isolated', url: startUrl, ...context() });
    toast(
      r.fallback
        ? t('toast.sessionCreatedDefault', { name: r.name })
        : t('toast.sessionCreated', { name: r.name })
    );
    await refresh();
  });
}

async function renameSession(session) {
  if (!session) return;
  openForm('session-rename', session.id, session.name);
}

/**
 * 改颜色：一个动作、三个出口（徽标 / 标签组 / 卡片圆点），全在后台一处改。
 *
 * 这里**不做忙碌态**：颜色是本地写 + 两次 Chrome 调用，点完立刻就该变；
 * 加个转圈反而让"点了一下"和"生效了"之间多出一段没必要的等待感。
 */
async function setSessionColor(session, color) {
  if (!session) return;
  try {
    await send({ type: 'SET_SESSION_COLOR', id: session.id, color });
    await refresh();
  } catch (e) {
    toastError(e);
  }
}

async function copySession(session, btn) {
  if (!session) return;
  await busy(btn, t('common.copying'), async () => {
    const r = await send({ type: 'COPY_SESSION', id: session.id, ...context() });
    toast(copyResultText(r));
    await refresh();
  });
}

async function deleteSession(session, btn) {
  if (!session || session.default) return;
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
  // 已有当前快照 → 直接刷新，不再问名字
  if (status.activeProfile) {
    await busy($('capture'), t('common.saving'), async () => {
      const r = await send({ type: 'CAPTURE', domain, ...context() });
      toast(t('toast.snapshotUpdated', { name: r.label }));
      await refresh();
    });
    return;
  }
  openForm('capture');
}

/** 另存一条新快照：正在用的那条不动（改名字 → CREATE_SNAPSHOT）。 */
function captureNew() {
  openForm('create');
}

async function switchTo(profile, hit) {
  // 点击区是标题行，不能像按钮那样把 textContent 换成"切换中"，否则标题就没了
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
 * ⚠ 这里出过「要点两下才有反应」的 bug，成因值得记一笔：
 *   按钮里原本套了一个 `<span data-i18n>`，点下去时 `e.target` 是那个 span；
 *   展开时 `textContent = '取消'` 把 span 从文档里摘掉，事件继续冒泡到下面那个
 *   「点别处就收起」的监听器 —— 那时 `#acct.contains(e.target)` 对**已脱离文档**
 *   的节点恒为 false，于是刚展开就被同一次点击收起了。第二次点击的 target 是
 *   按钮本身（文字节点不会成为事件目标），`contains` 才为 true，所以"第二下才灵"。
 *   两条修法都留着：① 文案直接写在按钮上，不再摘子节点；
 *   ② 收起判定改成在**捕获阶段**先记下"这一下点的是不是账号卡"，与后续 DOM 变动无关。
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

/**
 * 当前账号右上角的「⋯」：改名 / 复制 / 删除。
 *
 * 这三件事原来挂在列表里那条「使用中」的行上，而那条行跟上面的账号块
 * 说的是同一个号 —— 同一行内容出现两次。列表现在只列**别的**号，
 * 所以当前这条的管理入口挪到它自己头上。
 */
async function openAcctMenu(btn) {
  const p = status && status.activeProfile;
  if (!p) return;
  const value = await openMenu(btn, {
    title: p.display,
    items: [
      { value: 'rename', label: t('snap.rename'), icon: 'rename' },
      { value: 'copy', label: t('snap.copy'), icon: 'copy' },
      { value: 'delete', label: t('common.delete'), icon: 'trash' },
    ],
  });
  // 忙碌态挂在「⋯」这颗常驻按钮上：菜单项点完就从文档里摘掉了，
  // 拿它当 withBusy 的宿主，转圈动画会画在一个已经不在的节点上。
  if (value === 'rename') {
    openForm('rename', p.id, p.label);
  } else if (value === 'copy') {
    await copySnapshot(p, btn);
  } else if (value === 'delete') {
    /* 删除要再问一句：菜单项点完就消失，没法像列表里那颗图标一样
       "先变成「确认?」再点第二下"。这里用第二层菜单代替，仍然不弹原生
       confirm —— popup 是独立窗口，原生对话框一弹出来它就失焦关掉了。 */
    const sure = await openMenu(btn, {
      title: t('snap.deleteHint'),
      items: [
        { value: '', label: t('common.cancel') },
        { value: 'yes', label: t('common.delete'), icon: 'trash' },
      ],
    });
    if (sure === 'yes') await deleteSnapshot(p, btn);
  }
}

async function doLogout(btn, capture) {
  await busy(btn, capture ? t('common.savingShort') : t('common.loggingOut'), async () => {
    // 还没有快照时，「保存并登出」要先把当前登录态存成一条
    if (capture && !status.activeProfile) {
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
  sessionView = createPushView({
    view: $('session-view'),
    shell: document.querySelector('.push-shell'),
    veil: $('session-veil'),
    trigger: $('session-trigger'),
    // 打开就翻到当前容器那一页 —— 它可能排在第二页，不翻就看不到"当前"在哪
    onOpen: () => {
      renderSessions(currentSessions(), currentSessionId(), { jumpToCurrent: true });
      fitPopup();
    },
    onClose: () => fitPopup(),
  });

  $('session-trigger').addEventListener('click', toggleSessionView);
  $('session-back').addEventListener('click', closeSessionView);
  $('session-filter').addEventListener('input', (e) => {
    sessionQuery = e.target.value;
    sessionPage = 1;
    renderSessions(currentSessions(), currentSessionId());
  });
  $('session-prev').addEventListener('click', () => {
    sessionPage = Math.max(1, sessionPage - 1);
    renderSessions(currentSessions(), currentSessionId());
  });
  $('session-next').addEventListener('click', () => {
    sessionPage += 1;
    renderSessions(currentSessions(), currentSessionId());
  });
  $('profiles-filter').addEventListener('input', (e) => {
    profileQuery = e.target.value;
    profilePage = 1;
    if (status) renderProfiles();
  });
  $('profiles-prev').addEventListener('click', () => {
    profilePage = Math.max(1, profilePage - 1);
    if (status) renderProfiles();
  });
  $('profiles-next').addEventListener('click', () => {
    profilePage += 1;
    if (status) renderProfiles();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    // 菜单开着的时候 Esc 只关菜单那一层（menu.js 自己处理，并且已经截断传播）。
    // 这一句是兜底：万一菜单的监听器被别的代码抢先摘掉，也不该一下退两层。
    if (isMenuOpen()) return;
    if (!$('label-form').classList.contains('hidden')) closeForm();
    else if (logoutOpen) setLogoutOpen(false);
    else if (sessionViewOpen()) closeSessionView();
  });
  /*
   * 「点别处收起」的判定必须在**捕获阶段**取样。
   *
   * 冒泡阶段再问 `contains(e.target)` 已经晚了：展开 / 收起会改写按钮里的文字，
   * 一旦 target 是个被换掉的子节点，它就成了脱离文档的孤儿，`contains()` 恒 false
   * —— 于是"点开"和"点外面"在同一次点击里连着发生（= 点了没反应）。
   */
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
  $('acct-more').addEventListener('click', (e) => openAcctMenu(e.currentTarget));
  $('logout-direct').addEventListener('click', (e) => doLogout(e.currentTarget, false));
  $('logout-save').addEventListener('click', (e) => doLogout(e.currentTarget, true));

  $('label-cancel').addEventListener('click', closeForm);
  $('label-ok').addEventListener('click', submitForm);
  $('label-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitForm();
    if (e.key === 'Escape') closeForm();
  });
  $('label-form').addEventListener('click', (e) => {
    if (e.target === $('label-form')) closeForm();
  });

  /*
   * 评价提示的两个出口。
   *
   * 「去评价」先开页面再记账：开页面是用户此刻要的结果，记账只是"以后别再问"。
   * 反过来的话，一个失败的 chrome.tabs.create 会把提示永久关掉。
   * 「以后再说」是 30 天后再问（后台的 REVIEW_SNOOZE_MS），不是永不再问 ——
   * 用户点它的时候意思是"现在不想"，不是"永远不想"。
   */
  $('review-rate').addEventListener('click', async () => {
    const url = storeUrl();
    if (!url) return;
    chrome.tabs.create({ url });
    $('review').classList.add('hidden');
    try {
      await send({ type: 'REVIEW_RATED' });
    } catch {
      /* 记不上只是下次还会问一次，不值得弹错 */
    }
  });

  $('review-later').addEventListener('click', async () => {
    $('review').classList.add('hidden');
    try {
      await send({ type: 'REVIEW_SNOOZE' });
    } catch {
      /* 同上 */
    }
  });

  $('new-session').addEventListener('click', (e) => createSession(e.currentTarget));

  $('t-auto').addEventListener('change', async (e) => {
    const value = e.target.checked;
    try {
      // 勾上自动清理，就同时清该域历史；关掉时也要关掉"启动时清扫"，
      // 否则界面上明明关了，浏览器重启一次数据还是没了。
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
   * 这里只记开关；真正的恢复发生在页面加载完成时（后台 maybeAutoRestore），
   * 所以打开开关本身不会立刻把当前页面刷新掉。
   */
  $('t-snapshot').addEventListener('change', async (e) => {
    const value = e.target.checked;
    try {
      const patch = { autoSnapshot: value };
      // 还没托管过的域：只打开「自动快照」不该顺手把「自动清理」也打开 ——
      // 两个开关是并列的，界面上显示的是什么就写什么。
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
      await send({ type: 'SET_SETTINGS', patch: { autoGroup: value } });
      toast(value ? t('opt.toastGroupOn') : t('opt.toastGroupOff'));
      await refresh();
    } catch (err) {
      e.target.checked = !value;
      toastError(err);
    }
  });

  $('t-temp-window').addEventListener('change', async (e) => {
    const value = e.target.checked;
    // 只拦"打开"。降级用户必须还能把自己身上亮着的 PRO 开关关掉，
    // 否则他就被锁在一个自己关不掉的状态里（后台那条闸门也是这么写的）。
    if (value && !proGate()) {
      e.target.checked = false;
      return;
    }
    try {
      await send({ type: 'SET_SETTINGS', patch: { tempNewWindow: value } });
      toast(value ? t('opt.toastWindowOn') : t('opt.toastWindowOff'));
      await refresh();
    } catch (err) {
      e.target.checked = !value;
      toastError(err);
    }
  });

  // 「临近 Tab」：只管"新标签页插在哪"，不改变任何归属关系
  $('t-near').addEventListener('change', async (e) => {
    const value = e.target.checked;
    if (value && !proGate()) {
      e.target.checked = false;
      return;
    }
    try {
      await send({ type: 'SET_SETTINGS', patch: { nearTab: value } });
      toast(value ? t('toast.nearOn') : t('toast.nearOff'));
      await refresh();
    } catch (err) {
      e.target.checked = !value;
      toastError(err);
    }
  });

  // 浏览器 UA：预设下拉框（存的是预设 id，后台换算成请求头里的 UA 串）
  fillUaOptions();
  $('ua-select').addEventListener('change', async (e) => {
    const value = e.target.value;
    // 选回「不修改」是关掉，不拦；挑任何一个预设都是 PRO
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

  /*
   * 出口代理：容器级。改完由后台按活动标签页重算 ——
   * 改的就是当前这个容器时立刻生效，改的是别的容器则什么都不发生。
   */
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

  $('lock-btn').addEventListener('click', async () => {
    const pass = $('lock-pass').value;
    if (!pass) return;
    await busy($('lock-btn'), '…', async () => {
      await send({ type: 'VAULT_UNLOCK', passphrase: pass });
      $('lock-pass').value = '';
      toast(t('opt.toastUnlocked'));
      await refresh();
    });
  });
}

/**
 * 打开浏览器自己的侧边栏。
 *
 * `sidePanel.open()` 只认用户手势，而手势只有这一拍有效 —— 所以**先用已知的
 * tabId 直接开**（popup 打开时已经问过"当前是哪一页"），不要为了拿 windowId
 * 先 await 一次：那条路在慢一点的机器上就是"点了没反应"。
 * tabId 过期（用户刚关掉那一页）时才退回按窗口开。
 */
async function openSidePanel() {
  try {
    if (tabId) {
      try {
        await chrome.sidePanel.open({ tabId });
        window.close();
        return;
      } catch {
        /* 那一页已经不在了：退到按窗口开 */
      }
    }
    const win = await chrome.windows.getCurrent();
    await chrome.sidePanel.open({ windowId: win.id });
    window.close();
  } catch (e) {
    toast(t('toast.sidePanelUnavailable'), true);
  }
}

/** 页脚在"当前页不支持"时也要能用，所以单独绑定 */
function bindFooter() {
  $('open-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('open-options-top').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('open-side').addEventListener('click', openSidePanel);
  $('side-top').addEventListener('click', openSidePanel);
  $('limits').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('src/options/options.html#limits') });
  });
}

/* ------------------------------------------------------------------ 更新日志 */

/**
 * 装过旧版、这次换了版本 → 弹一次「新版改了什么」。
 *
 * 判断**全部**交给 `announcementFor()`（shared/changelog.js），这里只管三件事：
 * 读一次「上次看到哪个版本」、第一次装只记账、把弹窗画出来。
 * 为什么不在界面里写 `if (version !== seen)`：那条判断漏掉「这个版本号在
 * 更新日志里没有记录」的情况 —— 结果就是弹一个写着别的版本内容的窗口。
 *
 * 记账用 storage.local 而不是 sync：一台机器上看过了，不该把另一台机器上的
 * 提示一起吞掉（版本是每台机器各自升的）。
 */
function manifestVersion() {
  try {
    return chrome.runtime.getManifest().version || '';
  } catch {
    return '';
  }
}

function markReleaseSeen(version) {
  try {
    chrome.storage.local.set({ [KEYS.changelogSeen]: version });
  } catch {
    /* 存不上就下次再弹一次，不影响当前这一屏 */
  }
}

function showRelease(entry, version) {
  const sheet = $('log-sheet');
  if (!sheet) return;

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    sheet.classList.add('hidden');
    document.removeEventListener('keydown', onKey, true);
    markReleaseSeen(version);
  };
  /* Esc 只关这一层：`preventDefault` 是给浏览器（别退全屏），
     `stopPropagation` 是给菜单/浮层编辑器那些同样听 Esc 的地方。 */
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };

  $('log-sheet-title').textContent = t('changelog.title', { v: version });

  const body = $('log-sheet-body');
  body.textContent = '';
  /* versionHeading: null —— 弹窗标题里已经有版本号了，正文再画一个就是重复。
     分组小标题降到 h3（标题是 h2），层级仍然是一级一级下来的。
     limit: 只画摘要那几条 —— 弹窗讲的是「这一版值不值得升」，不是变更清单。 */
  body.appendChild(renderEntry(document, entry, {
    lang: currentLang(),
    versionHeading: null,
    groupHeading: 'h3',
    limit: DIGEST_MAX,
  }));

  /* 用 onclick 赋值而不是 addEventListener：弹窗可能被打开多次
     （这台机器上装了又降级、或者用户手点了「更新日志」），
     累加监听会让一次点击跑好几遍 close。 */
  $('log-sheet-ok').onclick = close;
  $('log-sheet-close').onclick = close;
  /* 「更新日志」这一颗指向**官网**：完整时间线在那里，扩展里只有这一版。
     地址没配（源码状态 / 还没上线）就整颗隐藏 —— 点开一个空白页比没有更糟。 */
  const more = $('log-sheet-more');
  const url = changelogUrl(currentLang());
  more.classList.toggle('hidden', !url);
  more.onclick = () => {
    close();
    if (url) chrome.tabs.create({ url });
  };
  sheet.onclick = (e) => {
    // 点卡片外面才关；点卡片里面（除了按钮）什么都不做
    if (e.target === sheet) close();
  };

  document.addEventListener('keydown', onKey, true);
  sheet.classList.remove('hidden');
  try {
    $('log-sheet-ok').focus();
  } catch {
    /* 聚焦失败不影响可读性 */
  }
}

async function maybeAnnounceRelease() {
  const version = manifestVersion();
  if (!version) return;

  let seen = '';
  try {
    const res = await chrome.storage.local.get(KEYS.changelogSeen);
    seen = String((res && res[KEYS.changelogSeen]) || '');
  } catch {
    return; // 读不到记录就什么都不做，别猜
  }

  /* 第一次装：只记下版本号，不弹。新用户连旧版长什么样都不知道，
     「新版有什么变化」对他来说是一段没有参照物的说明。 */
  if (!seen) {
    markReleaseSeen(version);
    return;
  }

  const entry = announcementFor(version, seen);
  if (!entry) return;
  showRelease(entry, version);
}

/* ------------------------------------------------------------------ 启动 */

async function main() {
  /* 先铺语言再渲染：标签里**不留原文**（否则就是第二份真源），
     所以 applyI18n 之前这些节点是空的。它必须在任何 render 之前跑完，
     否则第一次 render 会把 key 当成文案画到界面上。 */
  await bootI18n();
  /* 头部投影只在 popup 真的滚动了才出现（见 ui.css 的 `.hd.is-lifted`）。
     大多数账号数下 popup 不滚 —— 那时候它就不该有影，这是对的。 */
  watchBarLift(document.querySelector('.hd'));
  onLangChange(() => {
    applyI18n(document);
    /* 登出按钮的文案是**状态**（「登出」/「取消」），applyI18n 会把它按 key 写回
       「登出」—— 展开着的时候要按当前状态重新盖一次，否则切完语言按钮写着
       「登出」、下面却摊着两个选项。 */
    if (logoutOpen) setLogoutOpen(true);
    /* 语言变了要重画：动态文案（时间、计数、快照名）都是渲染时取的词 */
    fillUaOptions();
    refresh().catch(() => {});
  });

  bindFooter();
  bind();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = (tab && tab.id) || 0;
  windowId = (tab && tab.windowId) || 0;
  tabUrl = (tab && tab.url) || '';

  const host = hostOf((tab && tab.url) || '');
  if (host) {
    domain = registrableDomain(host);
    $('host').textContent = host;
    // 这一行挤不下时域名会省略，完整地址放进 title
    $('host').title = host;
  } else {
    $('host').textContent = '—';
    $('main').classList.add('hidden');
    $('unsupported').classList.remove('hidden');
  }

  try {
    await refresh();
  } catch (e) {
    toastError(e);
  }

  /* 放在 refresh 之后：弹窗要盖在已经画好的界面上，先弹再画会闪一下。
     失败也不能影响 popup 本身 —— 更新日志读不到是小事，打不开才是大事。 */
  maybeAnnounceRelease().catch(() => {});
}

main();
