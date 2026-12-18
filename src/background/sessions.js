/**
 * 容器库（Session Store）。
 *
 * 这里的「容器」不是 Chrome profile（扩展创建不了 profile），而是用户可命名的
 * 工作容器：
 *   - isolated：自定义容器。默认在当前窗口开标签页，也可以选用一个独立的
 *               普通窗口；使用 DNR 虚拟 cookie jar + 页面存储命名空间，
 *               与其他容器分开。关闭它所在的窗口或关掉该域最后一个标签页时
 *               只清理它自己的虚拟数据与历史，不碰真实 cookie / 站点数据。
 *               它不是 Chrome profile，也不使用无痕窗口。
 *   - normal  ：普通窗口里的逻辑容器，用 Chrome 标签组把它的标签页圈起来，
 *               共享 Chrome 默认 cookie store，是否清理由「自动清理」开关决定。
 *
 * 自定义容器的新窗口创建失败时，createSession 会退回 normal，保证功能不中断。
 */
import { KEYS } from './store.js';
import {
  defaultContainerName,
  isAutoNormalName,
  normalContainerName,
} from './naming.js';
import { groupColor, isGroupColor, nextColor } from '../shared/colors.js';
import { normalizeUaId } from '../shared/ua.js';
import { t } from '../shared/i18n.js';

export const NORMAL_SESSION_ID = 'normal';

function uid() {
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * 页面 shim 的隔离 token 不能直接等于容器 id：容器 id 可能出现在 UI/日志里，
 * 而 URL fragment 里的 token 会被页面看到。随机 token 让普通页即使伪造
 * `#__crisplogin__...` 也无法命中真实自定义容器。
 */
function isolationToken() {
  try {
    return crypto.randomUUID().replace(/-/g, '');
  } catch {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  }
}

function normalizeGroups(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [win, groupId] of Object.entries(input)) {
    const w = Number(win);
    const g = Number(groupId);
    if (Number.isFinite(w) && w > 0 && Number.isFinite(g) && g >= 0) out[String(w)] = g;
  }
  return out;
}

/**
 * 快照指针：domain -> snapshotId。
 *
 * 两个指针说的不是一件事，别合并：
 *   - active     ：**现在**这个容器在该域上用着哪条快照（登出/抹除就清掉）
 *   - lastProfile：**上次**用过的哪条（登出后仍留着，供「自动快照」接回来）
 * 快照从属于容器，所以两个指针都按容器记 —— 域级字段记的是"大家共用哪条"，
 * 那正是这版要去掉的共享逻辑。
 */
function normalizePointers(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [domain, id] of Object.entries(input)) {
    if (typeof id === 'string' && id) out[domain] = id;
  }
  return out;
}

/** 布尔标记表：domain -> true。用在「这个域上别再自动加载」这类一次性意愿上。 */
function normalizeFlags(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [domain, on] of Object.entries(input)) {
    if (on === true) out[domain] = true;
  }
  return out;
}

export function normalizeSession(raw = {}) {
  const mode = raw.mode === 'isolated' ? 'isolated' : 'normal';
  return {
    id: String(raw.id || uid()),
    name: String(raw.name || '').slice(0, 40) || t('name.container'),
    mode,
    default: !!raw.default,
    windowId: Number(raw.windowId) > 0 ? Number(raw.windowId) : 0,
    groups: normalizeGroups(raw.groups),
    active: normalizePointers(raw.active),
    lastProfile: normalizePointers(raw.lastProfile),
    noAutoLoad: normalizeFlags(raw.noAutoLoad),
    color: raw.color || groupColor(raw.id || ''),
    startUrls: Array.isArray(raw.startUrls) ? raw.startUrls.filter((u) => /^https?:/i.test(u)).slice(0, 20) : [],
    copiedFrom: raw.copiedFrom || '',
    isolationToken: String(raw.isolationToken || '').replace(/[^a-z0-9]/gi, ''),
    /**
     * UA 预设 id（'' = 不修改）。存在**容器**上而不是快照上：
     * 它描述的是"这个容器的浏览器长什么样"，切号（换快照）不该顺手把它换掉。
     */
    ua: normalizeUaId(raw.ua),
    /**
     * 代理库里的条目 id（'' = 直连 / 不接管）。
     *
     * 代理和 UA 一样是**容器级**设置，但理由不同：UA 说的是"这台浏览器长什么样"，
     * 代理说的是"这个容器从哪儿出去"。两者都不该跟着快照走 —— 切号换的是登录态，
     * 不是出口。
     */
    proxyId: String(raw.proxyId || '').slice(0, 40),
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Number(raw.createdAt) || Date.now(),
  };
}

export function createSessions(chrome, store, { locale = 'zh-CN' } = {}) {
  /**
   * `locale` 可以是一段语言代码，也可以是一个函数。
   *
   * 后台传的是函数：界面语言随时能改（`currentLang()`），而默认名字应该跟着
   * **那一刻**的语言走 —— 启动时是英文、用户切到日语之后再建容器，
   * 新容器不该还叫「Container 2」。
   */
  const lang = () => (typeof locale === 'function' ? locale() : locale);
  let cache = null;

  async function read() {
    if (cache) return cache;
    const stored = await store.get(KEYS.sessions, null);
    cache = Array.isArray(stored) ? stored.map(normalizeSession) : [];
    return cache;
  }

  async function write(list) {
    cache = list.map(normalizeSession);
    await store.set(KEYS.sessions, cache);
    return cache;
  }

  function makeDefault() {
    const now = Date.now();
    return normalizeSession({
      id: NORMAL_SESSION_ID,
      name: normalContainerName(lang()),
      mode: 'normal',
      default: true,
      color: 'green',
      createdAt: now,
      updatedAt: now,
    });
  }

  /** 保证默认容器永远存在。resetWindows 用于浏览器重启后修正掉旧窗口 id。 */
  async function ensure({ resetWindows = false } = {}) {
    const list = await read();
    let changed = false;

    if (!list.some((s) => s.id === NORMAL_SESSION_ID)) {
      list.unshift(makeDefault());
      changed = true;
    }

    /*
     * 默认容器的名字是**自动生成**的，所以它跟界面语言走：
     * 老版本叫「普通会话」/「会话0」，现在是「容器0」；换了语言（设置里能换）
     * 就是 Container 0 / コンテナ0。只认这些自动生成过的值 ——
     * 用户自己起过名字的不动（isAutoNormalName 的边界）。
     *
     * `normal.name !== want` 这一层不能省：`ensure()` 每次读会话都会跑，
     * 命中但不比对就会把 changed 一直置真，等于每读一次就写一次盘。
     */
    const normal = list.find((s) => s.id === NORMAL_SESSION_ID);
    if (normal && isAutoNormalName(normal.name)) {
      const want = normalContainerName(lang());
      if (normal.name !== want) {
        normal.name = want;
        changed = true;
      }
    }

    // 老版本没有随机 token；补上并落盘，否则 Service Worker 重启后
    // 命名空间会漂移，页面存储找不到。
    for (const s of list) {
      if (s.mode === 'isolated' && !s.isolationToken) {
        s.isolationToken = isolationToken();
        changed = true;
      }
    }

    if (resetWindows) {
      for (const s of list) {
        if (s.windowId) {
          s.windowId = 0;
          changed = true;
        }
        if (Object.keys(s.groups).length) {
          s.groups = {};
          changed = true;
        }
      }
    }

    // 自定义容器只允许一个窗口；两个记录指向同一个窗口时只保留第一个
    const seenWindows = new Set();
    for (const s of list) {
      if (s.mode === 'isolated' && s.windowId) {
        if (seenWindows.has(s.windowId)) {
          s.windowId = 0;
          changed = true;
        } else {
          seenWindows.add(s.windowId);
        }
      }
    }

    if (changed) await write(list);
    return list;
  }

  async function list() {
    return (await ensure()).slice();
  }

  async function get(id) {
    const list = await ensure();
    return list.find((s) => s.id === id) || null;
  }

  async function getDefault() {
    const list = await ensure();
    return list.find((s) => s.id === NORMAL_SESSION_ID) || list[0] || null;
  }

  async function create({ mode = 'normal', name = '', startUrls = [], windowId = 0, copiedFrom = '' } = {}) {
    const list = await ensure();
    const now = Date.now();
    const session = normalizeSession({
      id: uid(),
      name: name || defaultContainerName(list.map((s) => s.name), lang()),
      mode,
      windowId,
      startUrls,
      copiedFrom,
      isolationToken: mode === 'isolated' ? isolationToken() : '',
      // 挑一个"当前用得最少"的颜色，而不是按 id 哈希：撞色的代价是
      // 两个容器在徽标和标签组上长得一模一样，而颜色正是用来区分它们的。
      color: nextColor(list.map((s) => s.color)),
      createdAt: now,
      updatedAt: now,
    });
    list.push(session);
    await write(list);
    return session;
  }

  async function update(id, patch = {}) {
    const list = await ensure();
    const s = list.find((x) => x.id === id);
    if (!s) return null;

    if (patch.name !== undefined) {
      const name = String(patch.name || '').trim().slice(0, 40);
      if (!name) throw new Error(t('err.nameEmpty'));
      s.name = name;
    }
    if (patch.windowId !== undefined) s.windowId = Number(patch.windowId) > 0 ? Number(patch.windowId) : 0;
    if (patch.startUrls !== undefined) {
      s.startUrls = Array.isArray(patch.startUrls)
        ? patch.startUrls.filter((u) => /^https?:/i.test(u)).slice(0, 20)
        : [];
    }
    /*
     * 颜色只收 Chrome 认识的那 8 个名字。
     *
     * 不收的话，界面传上来一个别的值会一路存进库里，然后在
     * `chrome.tabGroups.update` 那里抛错 —— 表现是"改了色，标签组没变"，
     * 而错误发生在另一处、另一个时机，很难联想到是这里放进去的。
     * 传空值 = 不改（和密码框同一条规矩：空表示沿用）。
     */
    if (patch.color !== undefined && patch.color !== '') {
      if (!isGroupColor(patch.color)) throw new Error(t('err.badColor'));
      s.color = String(patch.color);
    }
    if (patch.ua !== undefined) s.ua = normalizeUaId(patch.ua);
    // 归属校验在 app.js：那边能查代理库还在不在，这里只管存指针。
    if (patch.proxyId !== undefined) s.proxyId = String(patch.proxyId || '').slice(0, 40);
    if (patch.groups !== undefined) s.groups = normalizeGroups(patch.groups);
    s.updatedAt = Date.now();
    await write(list);
    return s;
  }

  /**
   * 批量并入容器记录 —— 只给「加密备份恢复」用。
   *
   * 三条规矩：
   *   · **同 id 的跳过**：备份里那一条可能是这台机器上同一个容器的旧样子，
   *     覆盖它等于把用户此刻的标签页归属、颜色、出口全冲掉；
   *   · **窗口 / 标签组一律清零**：那是上一台浏览器里的窗口 id，在这里指向别的东西
   *     （或者根本不存在），留着只会让"已打开"显示成假的；
   *   · **默认容器不并**：它永远存在，且由本机 `ensure()` 负责起名。
   */
  async function merge(rows) {
    const list = await ensure();
    const have = new Set(list.map((s) => s.id));
    let added = 0;
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = String((row && row.id) || '');
      if (!id || id === NORMAL_SESSION_ID || have.has(id)) continue;
      list.push(
        normalizeSession({
          ...row,
          id,
          default: false,
          windowId: 0,
          groups: {},
          // 随机 token 跟着记录走：页面存储命名空间是按它算的，
          // 换了 token 等于把那个容器里的 localStorage 全弄丢。
          isolationToken: row.isolationToken || (row.mode === 'isolated' ? isolationToken() : ''),
        })
      );
      have.add(id);
      added++;
    }
    if (added) await write(list);
    return added;
  }

  async function remove(id) {
    const list = await ensure();
    const s = list.find((x) => x.id === id);
    if (!s) return { removed: false, session: null };
    if (s.id === NORMAL_SESSION_ID || s.default) throw new Error(t('sess.cantDelete'));
    await write(list.filter((x) => x.id !== id));
    return { removed: true, session: s };
  }

  async function setWindow(id, windowId) {
    return update(id, { windowId });
  }

  async function closeWindow(id) {
    return update(id, { windowId: 0, groups: {} });
  }

  async function setGroup(id, windowId, groupId) {
    const list = await ensure();
    const s = list.find((x) => x.id === id);
    if (!s) return;
    const w = String(Number(windowId));
    if (groupId === undefined || groupId === null || Number(groupId) < 0) delete s.groups[w];
    else s.groups[w] = Number(groupId);
    s.updatedAt = Date.now();
    await write(list);
  }

  function groupFor(session, windowId) {
    const g = session && session.groups ? session.groups[String(Number(windowId))] : undefined;
    return Number.isFinite(g) ? g : -1;
  }

  function allGroups(session) {
    return Object.values((session && session.groups) || {})
      .map(Number)
      .filter((n) => Number.isFinite(n) && n >= 0);
  }

  async function setActive(sessionId, domain, snapshotId) {
    const list = await ensure();
    const s = list.find((x) => x.id === sessionId);
    if (!s) return;
    if (snapshotId) s.active[domain] = snapshotId;
    else delete s.active[domain];
    s.updatedAt = Date.now();
    await write(list);
  }

  function activeFor(session, domain) {
    return (session && session.active && session.active[domain]) || '';
  }

  /** 「上次用过的快照」：登出后仍保留，供自动快照接回来。 */
  async function setLastProfile(sessionId, domain, snapshotId) {
    const list = await ensure();
    const s = list.find((x) => x.id === sessionId);
    if (!s) return;
    if (snapshotId) s.lastProfile[domain] = snapshotId;
    else delete s.lastProfile[domain];
    s.updatedAt = Date.now();
    await write(list);
  }

  function lastProfileFor(session, domain) {
    return (session && session.lastProfile && session.lastProfile[domain]) || '';
  }

  /**
   * 「这个容器在这个域上别再自动加载快照」。
   *
   * 用户手动登出（或换号、手动清除）之后，本次容器生命周期内不该再被
   * 自动快照 / 自动切号把登录态灌回来 —— 那是跟用户对着干。等他哪天自己
   * 点了一条快照（setActiveSnapshot），这条禁令自动解除。
   *
   * 记在容器记录上而不是内存里：MV3 的 Service Worker 随时会被回收，
   * 放内存等于"过一会儿又自动登录了"。
   */
  async function setNoAutoLoad(sessionId, domain, on) {
    const list = await ensure();
    const s = list.find((x) => x.id === sessionId);
    if (!s) return;
    if (on) s.noAutoLoad[domain] = true;
    else delete s.noAutoLoad[domain];
    s.updatedAt = Date.now();
    await write(list);
  }

  function noAutoLoadFor(session, domain) {
    return !!(session && session.noAutoLoad && session.noAutoLoad[domain]);
  }

  async function clearActiveEverywhere(domain, snapshotId = '') {
    const list = await ensure();
    let changed = false;
    for (const s of list) {
      if (!s.active[domain]) continue;
      if (snapshotId && s.active[domain] !== snapshotId) continue;
      delete s.active[domain];
      changed = true;
    }
    if (changed) await write(list);
  }

  /**
   * 清掉"不算数"的指针。
   *
   * `keep(session, domain, id)` 说这条指针还有没有效 —— 由调用方判断（例如
   * "这条快照还在、而且属于这个容器"）。返回清掉的条数。
   *
   * 用在升级迁移上：老版本的自定义容器把当时"共享的快照"记进了自己的 active，
   * 快照归到某个容器名下之后，这些指针就指向了别人的快照。
   */
  async function prunePointers(keep) {
    const list = await ensure();
    let removed = 0;
    for (const s of list) {
      for (const [domain, id] of Object.entries(s.active)) {
        if (await keep(s, domain, id)) continue;
        delete s.active[domain];
        removed++;
      }
      for (const [domain, id] of Object.entries(s.lastProfile)) {
        if (await keep(s, domain, id)) continue;
        delete s.lastProfile[domain];
        removed++;
      }
    }
    if (removed) await write(list);
    return removed;
  }

  /** 快照被删掉时，所有容器里指向它的"上次用过"都要一起清掉。 */
  async function clearLastProfileEverywhere(domain, snapshotId = '') {
    const list = await ensure();
    let changed = false;
    for (const s of list) {
      if (!s.lastProfile[domain]) continue;
      if (snapshotId && s.lastProfile[domain] !== snapshotId) continue;
      delete s.lastProfile[domain];
      changed = true;
    }
    if (changed) await write(list);
  }

  return {
    ensure,
    list,
    get,
    getDefault,
    create,
    update,
    merge,
    remove,
    setWindow,
    closeWindow,
    setGroup,
    groupFor,
    allGroups,
    setActive,
    activeFor,
    setLastProfile,
    lastProfileFor,
    setNoAutoLoad,
    noAutoLoadFor,
    clearActiveEverywhere,
    clearLastProfileEverywhere,
    prunePointers,
  };
}
