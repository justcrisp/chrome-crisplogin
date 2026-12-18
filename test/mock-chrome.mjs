/**
 * 假 chrome 环境：把真实的 app.js 载入 Node 驱动。
 *
 * 原则：假 API 要复刻**官方语义**，不是"够用就行"。这里刻意实现了几处真实行为：
 *  - tabs.update 会触发 onUpdated（否则测不到"冻结后重新记录 tab"这条链路）
 *  - browsingData 按 origins 真的删数据（否则测不到"清干净了没有"）
 *  - cookies.getAll 支持 domain 后缀匹配（否则测不到子域覆盖）
 *  - 仍保留 incognito store 的模拟（id "1"），用于兼容旧数据和未来接口；
 *    扩展本身已不再创建无痕窗口
 *  - tabs.group / tabGroups.update 真的维护分组，能验证自动归组
 */

function makeEvent() {
  const listeners = [];
  return {
    addListener(fn) {
      listeners.push(fn);
    },
    removeListener(fn) {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    _emit(...args) {
      for (const fn of [...listeners]) fn(...args);
    },
    _count() {
      return listeners.length;
    },
    _listeners() {
      return [...listeners];
    },
  };
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function domainMatch(cookieDomain, domain) {
  const cd = String(cookieDomain || '').replace(/^\./, '').toLowerCase();
  const d = String(domain || '').toLowerCase();
  return cd === d || cd.endsWith('.' + d) || d.endsWith('.' + cd);
}

function makeStorage(obj) {
  return {
    get length() {
      return Object.keys(obj).length;
    },
    key(i) {
      return Object.keys(obj)[i] ?? null;
    },
    getItem(k) {
      return Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : null;
    },
    setItem(k, v) {
      obj[k] = String(v);
    },
    removeItem(k) {
      delete obj[k];
    },
    clear() {
      for (const k of Object.keys(obj)) delete obj[k];
    },
  };
}

const NORMAL_STORE = '0';
const INCOGNITO_STORE = '1';

/**
 * 授权记录的种子。
 *
 * 为什么默认 PRO：免费档有数量上限（1 个自定义容器 / 每容器 3 条快照 / 1 条代理），
 * 而绝大多数用例测的是**功能本身**，不是额度 —— 让它们默认跑在免费档里，
 * 每建第二个容器就得先想一次"这是不是撞上限制了"，测的东西也就变了味。
 * 要测免费档的用例显式传 `plan: 'free'`，那时才没有这条记录。
 *
 * 形状必须和 `licensePro()` 认的一致：`plan: 'pro'` + 没有到期时间（0 = 永久）。
 * `state` 写 'active' 是让它同时通过 `licenseView()` 的折算，不必等一次回源。
 */
const PRO_SEED = Object.freeze({ plan: 'pro', state: 'active', expiresAt: 0, tier: 'pro' });

export function createMockChrome(seed = {}) {
  const local = new Map(Object.entries(seed.local || {}));
  const session = new Map(Object.entries(seed.session || {}));

  if (seed.plan !== 'free' && !local.has('license')) local.set('license', { ...PRO_SEED });

  const cookies = (seed.cookies || []).map((c) => ({ storeId: NORMAL_STORE, ...c }));
  const history = [...(seed.history || [])];
  const siteStorage = new Map(); // origin -> {localStorage:{}, sessionStorage:{}}
  for (const [origin, data] of Object.entries(seed.siteStorage || {})) {
    siteStorage.set(origin, {
      localStorage: { ...(data.localStorage || {}) },
      sessionStorage: { ...(data.sessionStorage || {}) },
    });
  }

  /* ---------------------------------------------------------------- windows */

  const windows = new Map();
  let nextWindowId = 100;
  let focusedWindowId = 1;

  const tabs = new Map();
  let nextTabId = 1000;
  let nextGroupId = 500;
  const tabWindowName = new Map();
  const groups = new Map(); // groupId -> { id, windowId, title, color, collapsed }

  function windowFor(id) {
    return windows.get(id) || null;
  }

  function ensureWindow(id, incognito = false) {
    if (windows.has(id)) return windows.get(id);
    const win = { id, incognito: !!incognito, focused: id === 1, tabs: [] };
    windows.set(id, win);
    return win;
  }

  const ev = {
    tabUpdated: makeEvent(),
    tabRemoved: makeEvent(),
    tabReplaced: makeEvent(),
    tabCreated: makeEvent(),
    tabActivated: makeEvent(),
    tabAttached: makeEvent(),
    tabDetached: makeEvent(),
    windowCreated: makeEvent(),
    windowRemoved: makeEvent(),
    windowFocusChanged: makeEvent(),
    historyVisited: makeEvent(),
    installed: makeEvent(),
    startup: makeEvent(),
    message: makeEvent(),
    menuClicked: makeEvent(),
    groupUpdated: makeEvent(),
    webRequestHeaders: makeEvent(),
    webRequestAuth: makeEvent(),
    tabMessage: makeEvent(),
  };

  const calls = [];
  const warnings = [];

  function areaGet(map, key) {
    if (key === null || key === undefined) {
      const out = {};
      for (const [k, v] of map) out[k] = v;
      return out;
    }
    if (Array.isArray(key)) {
      const out = {};
      for (const k of key) if (map.has(k)) out[k] = map.get(k);
      return out;
    }
    const out = {};
    if (map.has(key)) out[key] = map.get(key);
    return out;
  }

  function areaSet(map, obj) {
    for (const [k, v] of Object.entries(obj)) map.set(k, v);
  }

  function storageArea(map) {
    return {
      async get(key) {
        return areaGet(map, key);
      },
      async set(obj) {
        areaSet(map, obj);
      },
      async remove(key) {
        for (const k of Array.isArray(key) ? key : [key]) map.delete(k);
      },
      async clear() {
        map.clear();
      },
      async setAccessLevel() {},
    };
  }

  /**
   * 标签页在窗口里的位置（0 基）。
   * 真 Chrome 的 Tab 对象带 index，「临近 Tab」就是靠它决定插在哪儿的 ——
   * 假 API 不还原这一条，那条逻辑就只能靠肉眼在真机上验。
   */
  function tabIndex(t) {
    const win = windowFor(t.windowId);
    return win ? win.tabs.indexOf(t.id) : 0;
  }

  function cloneTab(t) {
    return { ...t, index: tabIndex(t) };
  }

  function emitUpdated(tab) {
    ev.tabUpdated._emit(tab.id, { url: tab.url, status: tab.status }, cloneTab(tab));
  }

  function emitActivated(tab) {
    ev.tabActivated._emit({ tabId: tab.id, windowId: tab.windowId });
  }

  function activeTabInWindow(windowId) {
    for (const t of tabs.values()) {
      if (t.windowId === windowId && t.active) return t;
    }
    return null;
  }

  function setActive(windowId, tabId) {
    for (const t of tabs.values()) {
      if (t.windowId === windowId) t.active = t.id === tabId;
    }
  }

  function storeForWindow(windowId) {
    const win = windowFor(windowId);
    return win && win.incognito ? INCOGNITO_STORE : NORMAL_STORE;
  }

  function createTab(
    url,
    { windowId = 1, active = false, openerTabId, groupId = -1, pinned = false, index } = {}
  ) {
    const win = ensureWindow(windowId);
    const id = nextTabId++;
    const tab = {
      id,
      windowId: win.id,
      url: url || 'about:blank',
      status: 'complete',
      active: !!active,
      groupId,
      pinned: !!pinned,
      openerTabId,
      storeId: win.incognito ? INCOGNITO_STORE : NORMAL_STORE,
    };
    tabs.set(id, tab);
    win.tabs.push(id);
    // 真 Chrome：给了 index 就插在那个位置，没给就追加到末尾
    if (Number.isFinite(index)) {
      win.tabs = win.tabs.filter((x) => x !== id);
      const at = Math.max(0, Math.min(Math.trunc(index), win.tabs.length));
      win.tabs.splice(at, 0, id);
    }
    if (active) setActive(win.id, id);
    ev.tabCreated._emit(cloneTab(tab));
    emitUpdated(tab);
    return tab;
  }

  /* ---------------------------------------------------------------- seed tabs */

  const seedWindows = new Map();
  for (const t of seed.tabs || []) {
    const wid = t.windowId || 1;
    if (!seedWindows.has(wid)) seedWindows.set(wid, { incognito: !!t.incognito });
  }
  if (!seedWindows.size) seedWindows.set(1, { incognito: false });
  for (const [wid, opts] of seedWindows) ensureWindow(wid, opts.incognito);
  for (const t of seed.tabs || []) {
    const wid = t.windowId || 1;
    const win = ensureWindow(wid, !!t.incognito);
    const tab = {
      id: t.id,
      windowId: wid,
      url: t.url || 'about:blank',
      status: t.status || 'complete',
      active: t.active !== undefined ? !!t.active : win.tabs.length === 0,
      groupId: Number.isFinite(t.groupId) ? t.groupId : -1,
      pinned: !!t.pinned,
      openerTabId: t.openerTabId,
      storeId: win.incognito ? INCOGNITO_STORE : NORMAL_STORE,
    };
    tabs.set(tab.id, tab);
    win.tabs.push(tab.id);
  }
  focusedWindowId = 1;

  /* ---------------------------------------------------------------- chrome */

  const dnrRules = new Map();

  /**
   * chrome.proxy 的假实现。
   *
   * 真 Chrome 的语义：整个 profile 只有一份设置，`levelOfControl` 说明"谁说了算"
   * （我们自己设过就是 controlled_by_this_extension，被别的扩展占了就不是）。
   * 这里连这个字段一起还原，否则"被别的扩展接管"那条分支永远测不到。
   */
  let proxyValue = null;
  let proxyLevel = 'controllable_by_this_extension';

  const chrome = {
    storage: {
      local: storageArea(local),
      session: storageArea(session),
    },

    declarativeNetRequest: {
      ResourceType: {
        MAIN_FRAME: 'main_frame',
        SUB_FRAME: 'sub_frame',
        STYLESHEET: 'stylesheet',
        SCRIPT: 'script',
        IMAGE: 'image',
        FONT: 'font',
        OBJECT: 'object',
        XMLHTTPREQUEST: 'xmlhttprequest',
        PING: 'ping',
        CSP_REPORT: 'csp_report',
        MEDIA: 'media',
        WEBSOCKET: 'websocket',
        WEBTRANSPORT: 'webtransport',
        WEBBUNDLE: 'webbundle',
        OTHER: 'other',
      },
      async getSessionRules() {
        return [...dnrRules.values()].map((r) => ({ ...r }));
      },
      async updateSessionRules({ removeRuleIds = [], addRules = [] } = {}) {
        for (const id of removeRuleIds) dnrRules.delete(Number(id));
        for (const rule of addRules) dnrRules.set(Number(rule.id), rule);
        calls.push({ type: 'dnr.updateSessionRules', removeRuleIds, addRules });
      },
    },

    webRequest: {
      onHeadersReceived: ev.webRequestHeaders,
      onAuthRequired: ev.webRequestAuth,
    },

    proxy: {
      settings: {
        async get() {
          return { levelOfControl: proxyLevel, value: proxyValue || { mode: 'system' } };
        },
        async set({ value, scope }) {
          // 别的扩展已经占住了代理设置时，真 Chrome 会抛错 —— 这里也抛
          if (seed.proxyTakenByOther) {
            proxyLevel = 'controlled_by_other_extensions';
            throw new Error('This setting cannot be controlled by this extension');
          }
          proxyValue = value;
          proxyLevel = 'controlled_by_this_extension';
          calls.push({ type: 'proxy.set', value, scope });
        },
        async clear({ scope }) {
          proxyValue = null;
          proxyLevel = 'controllable_by_this_extension';
          calls.push({ type: 'proxy.clear', scope });
        },
      },
    },

    extension: {
      isAllowedIncognitoAccess(cb) {
        const allowed = seed.incognitoAllowed !== false;
        if (typeof cb === 'function') cb(allowed);
        return Promise.resolve(allowed);
      },
    },

    i18n: {
      getUILanguage() {
        return seed.language || 'zh-CN';
      },
    },

    cookies: {
      async getAllCookieStores() {
        const normalTabs = [];
        const incognitoTabs = [];
        for (const t of tabs.values()) {
          if (storeForWindow(t.windowId) === INCOGNITO_STORE) incognitoTabs.push(t.id);
          else normalTabs.push(t.id);
        }
        const out = [{ id: NORMAL_STORE, tabIds: normalTabs }];
        if (incognitoTabs.length) out.push({ id: INCOGNITO_STORE, tabIds: incognitoTabs });
        return out;
      },
      async getAll(details = {}) {
        return cookies.filter((c) => {
          if (details.domain && !domainMatch(c.domain, details.domain)) return false;
          if (details.url && !domainMatch(c.domain, hostOf(details.url))) return false;
          if (details.storeId && String(c.storeId || NORMAL_STORE) !== String(details.storeId)) return false;
          return true;
        });
      },
      async set(details) {
        const domain = details.domain || hostOf(details.url);
        const storeId = details.storeId ? String(details.storeId) : NORMAL_STORE;
        const idx = cookies.findIndex(
          (c) =>
            c.name === details.name &&
            c.domain === domain &&
            c.path === (details.path || '/') &&
            String(c.storeId || NORMAL_STORE) === storeId
        );
        const cookie = {
          name: details.name,
          value: details.value ?? '',
          domain,
          path: details.path || '/',
          secure: !!details.secure,
          httpOnly: !!details.httpOnly,
          hostOnly: !details.domain,
          sameSite: details.sameSite || 'unspecified',
          session: details.expirationDate === undefined,
          expirationDate: details.expirationDate,
          storeId,
        };
        if (idx >= 0) cookies[idx] = cookie;
        else cookies.push(cookie);
        return cookie;
      },
      async remove(details) {
        const host = hostOf(details.url);
        const storeId = details.storeId ? String(details.storeId) : NORMAL_STORE;
        const idx = cookies.findIndex(
          (c) =>
            c.name === details.name &&
            domainMatch(c.domain, host) &&
            String(c.storeId || NORMAL_STORE) === storeId
        );
        if (idx < 0) return null;
        const [removed] = cookies.splice(idx, 1);
        return { name: removed.name, url: details.url };
      },
    },

    browsingData: {
      async remove(options, types) {
        calls.push({ type: 'browsingData', options, types });
        const origins = options && options.origins;
        if (types.cookies) {
          for (let i = cookies.length - 1; i >= 0; i--) {
            const c = cookies[i];
            // browsingData 只作用于普通 profile；无痕 store 由 removeEach 处理
            if (String(c.storeId || NORMAL_STORE) !== NORMAL_STORE) continue;
            const hit = !origins
              ? true
              : origins.some((o) => {
                  const h = hostOf(o);
                  return h && domainMatch(c.domain, h);
                });
            if (hit) cookies.splice(i, 1);
          }
        }
        if (types.localStorage || types.indexedDB || types.cacheStorage || types.serviceWorkers) {
          for (const o of origins || []) {
            const store = siteStorage.get(o);
            if (!store) continue;
            if (types.localStorage) {
              store.localStorage = {};
              store.sessionStorage = {};
            }
          }
        }
      },
    },

    history: {
      async search(query = {}) {
        const text = String(query.text || '').toLowerCase();
        const max = query.maxResults === undefined ? 100 : query.maxResults;
        const hits = history.filter((h) => !text || h.url.toLowerCase().includes(text));
        return max > 0 ? hits.slice(0, max) : hits;
      },
      async deleteUrl({ url }) {
        const i = history.findIndex((h) => h.url === url);
        if (i >= 0) history.splice(i, 1);
      },
      async deleteRange() {
        history.length = 0;
      },
      onVisited: ev.historyVisited,
    },

    tabs: {
      async query(details = {}) {
        let out = [...tabs.values()];
        if (details.windowId !== undefined) out = out.filter((t) => t.windowId === details.windowId);
        if (details.active) out = out.filter((t) => t.active);
        if (details.lastFocusedWindow) {
          out = out.filter((t) => t.windowId === focusedWindowId);
        }
        if (details.currentWindow) {
          out = out.filter((t) => t.windowId === focusedWindowId);
        }
        return out.map(cloneTab);
      },
      async get(id) {
        const t = tabs.get(id);
        if (!t) throw new Error('No tab with id: ' + id);
        return cloneTab(t);
      },
      async update(id, props = {}) {
        const t = tabs.get(id);
        if (!t) throw new Error('No tab with id: ' + id);
        calls.push({ type: 'tab.update', tabId: id, url: props.url, active: props.active });
        if (props.url) {
          t.url = props.url;
          t.status = 'complete';
        }
        if (props.active) {
          setActive(t.windowId, t.id);
          emitActivated(t);
        }
        emitUpdated(t);
        return cloneTab(t);
      },
      async reload() {},
      /**
       * 搬标签页。`index` 是**搬完之后的最终位置**（真 Chrome 也是这个语义：
       * 先摘掉，再插进目标下标）。
       */
      async move(id, props = {}) {
        const t = tabs.get(id);
        if (!t) throw new Error('No tab with id: ' + id);
        const win = windowFor(t.windowId);
        const list = win ? win.tabs : [];
        const from = list.indexOf(id);
        let target = props.index;
        if (!Number.isFinite(target) || target < 0) target = list.length - 1;
        const rest = list.filter((x) => x !== id);
        const at = Math.max(0, Math.min(Math.trunc(target), rest.length));
        rest.splice(at, 0, id);
        if (win) win.tabs = rest;
        calls.push({ type: 'tabs.move', tabId: id, from, index: at });
        return cloneTab(t);
      },
      async create(props = {}) {
        const tab = createTab(props.url || 'about:blank', {
          windowId: props.windowId || 1,
          active: !!props.active,
          openerTabId: props.openerTabId,
          groupId: props.groupId !== undefined ? props.groupId : -1,
          pinned: !!props.pinned,
          index: props.index,
        });
        calls.push({
          type: 'tab.create',
          tabId: tab.id,
          url: tab.url,
          windowId: tab.windowId,
          index: props.index,
        });
        return cloneTab(tab);
      },
      async remove(id) {
        const t = tabs.get(id);
        if (!t) return;
        const win = windowFor(t.windowId);
        tabs.delete(id);
        if (win) win.tabs = win.tabs.filter((x) => x !== id);
        ev.tabRemoved._emit(id, { windowId: t.windowId, isWindowClosing: false });
      },
      async group({ tabIds, groupId, createProperties = {} }) {
        const ids = (Array.isArray(tabIds) ? tabIds : [tabIds]).filter((id) => tabs.has(id));
        if (!ids.length) throw new Error('No tabs to group');
        let target = groupId;
        if (target === undefined || target === null || target < 0) {
          target = nextGroupId++;
          const first = tabs.get(ids[0]);
          groups.set(target, {
            id: target,
            windowId: createProperties.windowId || first.windowId,
            title: '',
            color: 'blue',
            collapsed: false,
          });
        }
        if (!groups.has(target)) throw new Error('No group with id: ' + target);
        for (const id of ids) {
          const t = tabs.get(id);
          if (!t || t.pinned) continue;
          t.groupId = target;
        }
        calls.push({ type: 'tabs.group', tabIds: ids, groupId: target });
        return target;
      },
      async ungroup(tabIds) {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        for (const id of ids) {
          const t = tabs.get(id);
          if (t) t.groupId = -1;
        }
        calls.push({ type: 'tabs.ungroup', tabIds: ids });
      },
      onUpdated: ev.tabUpdated,
      onRemoved: ev.tabRemoved,
      onReplaced: ev.tabReplaced,
      onCreated: ev.tabCreated,
      onActivated: ev.tabActivated,
      onAttached: ev.tabAttached,
      onDetached: ev.tabDetached,
    },

    tabGroups: {
      async get(id) {
        const g = groups.get(id);
        if (!g) throw new Error('No group with id: ' + id);
        return { ...g };
      },
      async query(details = {}) {
        let out = [...groups.values()];
        if (details.windowId !== undefined) out = out.filter((g) => g.windowId === details.windowId);
        return out.map((g) => ({ ...g }));
      },
      async update(id, props = {}) {
        const g = groups.get(id);
        if (!g) throw new Error('No group with id: ' + id);
        Object.assign(g, props);
        calls.push({ type: 'tabGroups.update', groupId: id, ...props });
        ev.groupUpdated._emit({ ...g });
        return { ...g };
      },
      onUpdated: ev.groupUpdated,
    },

    windows: {
      async getAll() {
        return [...windows.values()].map((w) => ({ ...w, tabs: w.tabs.slice() }));
      },
      async get(id) {
        const w = windows.get(id);
        if (!w) throw new Error('No window with id: ' + id);
        return { ...w, tabs: w.tabs.slice() };
      },
      async getCurrent() {
        return this.get(focusedWindowId);
      },
      async getLastFocused() {
        return this.get(focusedWindowId);
      },
      async create(props = {}) {
        if (props.incognito && seed.incognitoAllowed === false) {
          throw new Error('Extension does not have incognito access');
        }
        const id = nextWindowId++;
        const win = { id, incognito: !!props.incognito, focused: props.focused !== false, tabs: [] };
        windows.set(id, win);
        calls.push({ type: 'windows.create', windowId: id, incognito: win.incognito, url: props.url });
        if (win.focused) focusedWindowId = id;
        if (props.url) createTab(props.url, { windowId: id, active: true });
        ev.windowCreated._emit({ ...win, tabs: win.tabs.slice() });
        if (win.focused) ev.windowFocusChanged._emit(id);
        return { ...win, tabs: win.tabs.slice() };
      },
      async update(id, props = {}) {
        const w = windows.get(id);
        if (!w) throw new Error('No window with id: ' + id);
        if (props.focused) {
          for (const other of windows.values()) other.focused = other.id === id;
          focusedWindowId = id;
          ev.windowFocusChanged._emit(id);
        }
        return { ...w, tabs: w.tabs.slice() };
      },
      async remove(id) {
        const w = windows.get(id);
        if (!w) throw new Error('No window with id: ' + id);
        for (const tabId of [...w.tabs]) {
          const t = tabs.get(tabId);
          if (!t) continue;
          tabs.delete(tabId);
          ev.tabRemoved._emit(tabId, { windowId: id, isWindowClosing: true });
        }
        windows.delete(id);
        for (const [gid, g] of groups) if (g.windowId === id) groups.delete(gid);
        calls.push({ type: 'windows.remove', windowId: id });
        ev.windowRemoved._emit(id);
        if (focusedWindowId === id) {
          focusedWindowId = windows.size ? [...windows.keys()][0] : -1;
          ev.windowFocusChanged._emit(focusedWindowId);
        }
      },
      onCreated: ev.windowCreated,
      onRemoved: ev.windowRemoved,
      onFocusChanged: ev.windowFocusChanged,
    },

    scripting: {
      async executeScript({ target, func, args = [] }) {
        const t = tabs.get(target.tabId);
        if (!t) throw new Error('No tab');
        const origin = originOf(t.url);
        const store = siteStorage.get(origin) || { localStorage: {}, sessionStorage: {} };
        siteStorage.set(origin, store);
        const location = { origin, protocol: new URL(t.url).protocol, href: t.url };
        const win = { name: tabWindowName.get(target.tabId) || '' };
        // 真的执行被注入的函数，而不是假装返回一个值
        const runner = new Function(
          'localStorage',
          'sessionStorage',
          'location',
          'window',
          'caches',
          'navigator',
          'indexedDB',
          'args',
          `return (${func.toString()}).apply(null, args);`
        );
        const result = runner(
          makeStorage(store.localStorage),
          makeStorage(store.sessionStorage),
          location,
          win,
          undefined,
          undefined,
          undefined,
          args
        );
        tabWindowName.set(target.tabId, win.name);
        return [{ result }];
      },
    },

    contextMenus: {
      items: new Map(),
      create(props) {
        this.items.set(props.id, { ...props });
        return props.id;
      },
      update(id, props) {
        this.items.set(id, { ...(this.items.get(id) || {}), ...props });
        return id;
      },
      remove(id) {
        this.items.delete(id);
        return Promise.resolve();
      },
      removeAll() {
        this.items.clear();
        return Promise.resolve();
      },
      onClicked: ev.menuClicked,
    },

    action: {
      badgeText: '',
      badgeBackground: '',
      badgeTextColor: '',
      async setBadgeText({ text }) {
        this.badgeText = text || '';
      },
      async setBadgeBackgroundColor({ color }) {
        this.badgeBackground = color || '';
      },
      async setBadgeTextColor({ color }) {
        this.badgeTextColor = color || '';
      },
      onClicked: makeEvent(),
    },

    sidePanel: {
      openedWith: null,
      /** 每次调用按顺序记下来 —— 断言"先试哪个参数"只能靠这个 */
      attempts: [],
      behavior: null,
      /**
       * 让前 N 次 open() 失败，模拟"Chrome 没认这次点击"。
       * 真实环境里这是 `sidePanel.open()` 唯一会失败的常态原因，
       * 而它决定了后台是走 tabId → windowId → 标签页 的哪一档。
       */
      failTimes: 0,
      async open(opts = {}) {
        this.attempts.push({ ...opts });
        if (this.failTimes > 0) {
          this.failTimes--;
          throw new Error('`sidePanel.open()` may only be called in response to a user gesture.');
        }
        this.openedWith = { ...opts };
      },
      async setPanelBehavior(opts) {
        this.behavior = opts;
      },
    },

    runtime: {
      onMessage: ev.message,
      onStartup: ev.startup,
      onInstalled: ev.installed,
      async openOptionsPage() {},
      getURL: (p) => `chrome-extension://test/${p}`,
      async sendMessage(msg) {
        return new Promise((resolve) => {
          let done = false;
          const respond = (r) => {
            if (done) return;
            done = true;
            resolve(r);
          };
          const listeners = ev.message._listeners ? ev.message._listeners() : [];
          for (const l of listeners) l(msg, { id: 'test-extension' }, respond);
          setTimeout(() => respond(undefined), 3000);
        });
      },
    },
  };

  /**
   * 真扩展里 `chrome` 是**全局**，不是构造参数 —— 有些模块只认全局：
   * `shared/i18n.js` 就是这么读界面语言的（`chrome.i18n.getUILanguage()`）。
   * 不挂上去的话，后台在测试里永远按英文取词，而"默认容器叫什么"
   * 这类断言就会和真机行为分叉。
   *
   * 只挂一份：一个测试文件里的语言在首次 `ensureLang()` 时就定下来了，
   * 而现有用例全部 seed 成 zh-CN，所以不存在"后一个 env 想换语言"的情况。
   */
  globalThis.chrome = chrome;

  return {
    chrome,
    // 观测口
    get cookies() {
      return cookies;
    },
    get history() {
      return history;
    },
    get calls() {
      return calls;
    },
    get warnings() {
      return warnings;
    },
    local,
    session,
    siteStorage,
    tabs,
    windows,
    groups,
    tabWindowName,
    ev,
    get menus() {
      return chrome.contextMenus.items;
    },
    get badge() {
      return chrome.action.badgeText;
    },
    get dnrRules() {
      return [...dnrRules.values()];
    },
    /** 此刻 Chrome 里的代理配置（null = 没接管 / 直连） */
    get proxyValue() {
      return proxyValue;
    },
    get proxyLevel() {
      return proxyLevel;
    },
    get proxyCalls() {
      return calls.filter((c) => c.type === 'proxy.set' || c.type === 'proxy.clear');
    },
    /**
     * 模拟"代理设置被别的东西抢走了"：用户装了另一个代理扩展、在系统设置里配了代理，
     * 或者企业策略推下来。我们的记账还停在"我写的"，但 Chrome 已经不归我们管 ——
     * 界面必须如实说，不能接着标「生效中」。
     */
    takeProxyOver() {
      proxyLevel = 'controlled_by_other_extensions';
      proxyValue = null;
    },
    /** 模拟用户关闭标签页 */
    closeTab(id) {
      const t = tabs.get(id);
      if (!t) return null;
      const win = windowFor(t.windowId);
      tabs.delete(id);
      if (win) win.tabs = win.tabs.filter((x) => x !== id);
      ev.tabRemoved._emit(id, { windowId: t.windowId, isWindowClosing: false });
      return t;
    },
    /** 模拟关闭整个窗口 */
    closeWindow(id) {
      return chrome.windows.remove(id);
    },
    /** 模拟导航：地址变了，onUpdated 跟着发一次（和真机一样） */
    navigate(id, url) {
      const t = tabs.get(id);
      if (!t) throw new Error('no tab');
      t.url = url;
      t.status = 'complete';
      emitUpdated(t);
    },
    /**
     * 模拟"用户点了标签栏上的另一个页"。
     *
     * 真 Chrome 在这条路径上**只发 `onActivated`，不发 `onUpdated`** ——
     * 切前台不是"标签页属性变了"。`chrome.tabs.update({active:true})` 那种
     * 两条都发的情况只出现在程序主动改属性时。分开模拟，是因为"切标签页换代理"
     * 这条链路只有 onActivated 一条入口，混在一起测就等于没测。
     */
    activateTab(id) {
      const t = tabs.get(id);
      if (!t) throw new Error('no tab');
      setActive(t.windowId, id);
      emitActivated(t);
      return cloneTab(t);
    },
    addTab(id, url, opts = {}) {
      const wid = opts.windowId || 1;
      const win = ensureWindow(wid, !!opts.incognito);
      const t = {
        id,
        windowId: wid,
        url,
        status: 'complete',
        active: opts.active !== undefined ? !!opts.active : true,
        groupId: Number.isFinite(opts.groupId) ? opts.groupId : -1,
        pinned: !!opts.pinned,
        openerTabId: opts.openerTabId,
        storeId: win.incognito ? INCOGNITO_STORE : NORMAL_STORE,
      };
      tabs.set(id, t);
      win.tabs.push(id);
      if (t.active) setActive(wid, id);
      ev.tabCreated._emit(cloneTab(t));
      // 真 Chrome：新标签页抢到焦点时会跟着发 onActivated（Cmd+T 就是这样）
      if (t.active) emitActivated(t);
      emitUpdated(t);
      return t;
    },
    createTab,
    cookiesFor(domain, storeId) {
      return cookies.filter(
        (c) =>
          domainMatch(c.domain, domain) &&
          (storeId === undefined || String(c.storeId || NORMAL_STORE) === String(storeId))
      );
    },
    clickMenu(id, info = {}) {
      ev.menuClicked._emit({ menuItemId: id, ...info }, { id: 'test-extension' });
    },
    chrome,
  };
}
