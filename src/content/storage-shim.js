/**
 * MAIN-world page storage proxy.
 *
 * DNR can only change network headers, not localStorage or IndexedDB. For a custom
 * container to look like another browser, these APIs must be replaced with
 * container-prefixed versions before the page's own JS runs.
 *
 * The container token comes from two places:
 *   1. `__crisplogin__<token>` in window.name (written synchronously when the
 *      extension opens a tab, readable at document_start with no race);
 *   2. the ISOLATED-world session-bridge sending config asynchronously (fallback
 *      for tabs the page opens itself via window.open, which have no token).
 *
 * The same marker also carries the UA: `__crisplogin__<token>[;ua=<ua>]`. A UA only
 * helps if it arrives before document_start (a synchronous check in <head> cannot
 * wait for an async message). This is already the earliest place in the page that
 * can read the URL and window.name, so it parses the marker and hands the UA to
 * ua-shim via `__crisploginApplyUa`. The token may be empty: the default container
 * has no token but still needs a fake UA.
 *
 * Ordinary pages also get a read-only guard: internal `__crisplogin_` keys,
 * databases and caches, and their storage events, are hidden so the default
 * container cannot enumerate a custom container's data directly.
 */
(() => {
  if (window.__crisploginShimInstalled) return;
  window.__crisploginShimInstalled = true;

  const TOKEN_PREFIX = '__crisplogin__';
  const INTERNAL = '__crisplogin_';

  let nativeLS;
  let nativeSS;
  try {
    nativeLS = window.localStorage;
    nativeSS = window.sessionStorage;
  } catch {
    return; // 存储被禁用（沙箱 iframe / 隐私设置）
  }
  if (!nativeLS || !nativeSS) return;

  // 清理脚本必须绕过下面这些 patch，直接看原生列表；否则普通页面会把
  // 内部命名空间藏起来，待办就永远删不掉。
  const nativeIDB = window.indexedDB;
  const nativeIDBDatabases = nativeIDB && IDBFactory.prototype.databases;
  const nativeIDBDelete = nativeIDB && IDBFactory.prototype.deleteDatabase;
  const nativeCaches = window.caches;
  const nativeCacheKeys = nativeCaches && CacheStorage.prototype.keys;
  const nativeCacheDelete = nativeCaches && CacheStorage.prototype.delete;

  const lsGet = Storage.prototype.getItem;
  const lsSet = Storage.prototype.setItem;
  const lsRemove = Storage.prototype.removeItem;
  const lsKey = Storage.prototype.key;
  const lsClear = Storage.prototype.clear;

  const cookieDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
  const nativeCookieGet = cookieDescriptor && cookieDescriptor.get;
  const nativeCookieSet = cookieDescriptor && cookieDescriptor.set;

  let config = null;
  let installed = false;
  let shadow = [];
  let cookieListenerAttached = false;
  let pendingStorage = null;

  function makeConfig(token, shadowKeyValue) {
    const t = String(token || '').replace(/[^a-z0-9]/gi, '');
    if (!t) return null;
    return {
      token: t,
      prefix: `${INTERNAL}${t}__`,
      shadow: shadowKeyValue || `${INTERNAL}shadow_${t}__`,
    };
  }

  function rawGet(storage, key) {
    try {
      return lsGet.call(storage, key);
    } catch {
      return null;
    }
  }

  function rawSet(storage, key, value) {
    try {
      lsSet.call(storage, key, String(value));
    } catch {
      /* 配额满 */
    }
  }

  function rawRemove(storage, key) {
    try {
      lsRemove.call(storage, key);
    } catch {
      /* ignore */
    }
  }

  function rawKeys(storage) {
    const out = [];
    try {
      for (let i = 0; i < storage.length; i++) {
        const k = lsKey.call(storage, i);
        if (k !== null) out.push(k);
      }
    } catch {
      /* ignore */
    }
    return out;
  }

  /* ------------------------------------------------------------- cookies */

  function loadShadow() {
    if (!config) return [];
    try {
      const raw = rawGet(nativeLS, config.shadow);
      const parsed = raw ? JSON.parse(raw) : [];
      shadow = Array.isArray(parsed) ? parsed.filter((c) => c && c.name) : [];
    } catch {
      shadow = [];
    }
    return shadow;
  }

  function saveShadow() {
    if (!config) return;
    try {
      rawSet(nativeLS, config.shadow, JSON.stringify(shadow));
    } catch {
      /* ignore */
    }
  }

  function hostOf(url) {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      return location.hostname.toLowerCase();
    }
  }

  function domainMatch(cookie, host) {
    const d = String(cookie.domain || '').replace(/^\./, '').toLowerCase();
    if (!d) return true;
    if (cookie.hostOnly) return host === d;
    return host === d || host.endsWith('.' + d);
  }

  function pathMatch(cookiePath, path) {
    const cp = cookiePath || '/';
    if (cp === path) return true;
    if (!path.startsWith(cp)) return false;
    return cp.endsWith('/') || path.charAt(cp.length) === '/';
  }

  function isVisible(cookie) {
    if (Number.isFinite(cookie.expirationDate) && cookie.expirationDate <= Date.now() / 1000) {
      return false;
    }
    if (cookie.secure && location.protocol !== 'https:') return false;
    if (!domainMatch(cookie, location.hostname.toLowerCase())) return false;
    return pathMatch(cookie.path, location.pathname || '/');
  }

  function visibleCookies() {
    if (!config) return [];
    return shadow.filter(isVisible);
  }

  function cookieStringValue() {
    return visibleCookies()
      .sort((a, b) => (b.path || '/').length - (a.path || '/').length)
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  }

  function parseCookieString(input) {
    const raw = String(input || '').trim();
    if (!raw) return null;
    const first = raw.split(';')[0];
    const eq = first.indexOf('=');
    if (eq <= 0) return null;
    const name = first.slice(0, eq).trim();
    if (!name) return null;
    const value = first.slice(eq + 1).trim();
    const now = Date.now() / 1000;
    let domain = location.hostname.toLowerCase();
    let hostOnly = true;
    let path = '/';
    const p = location.pathname || '/';
    const idx = p.lastIndexOf('/');
    path = idx <= 0 ? '/' : p.slice(0, idx);
    let secure = false;
    let sameSite = 'unspecified';
    let expires = null;
    let maxAge = null;

    for (const part of raw.split(';').slice(1)) {
      const i = part.indexOf('=');
      const key = (i >= 0 ? part.slice(0, i) : part).trim().toLowerCase();
      const val = i >= 0 ? part.slice(i + 1).trim() : '';
      if (key === 'domain') {
        const d = val.replace(/^\./, '').toLowerCase();
        if (!d) continue;
        const host = location.hostname.toLowerCase();
        if (host === d || host.endsWith('.' + d)) {
          domain = d;
          hostOnly = false;
        } else {
          return null;
        }
      } else if (key === 'path') {
        if (val.startsWith('/')) path = val;
      } else if (key === 'secure') {
        secure = true;
      } else if (key === 'samesite') {
        const s = val.toLowerCase();
        sameSite = s === 'strict' ? 'strict' : s === 'lax' ? 'lax' : s === 'none' ? 'no_restriction' : 'unspecified';
      } else if (key === 'max-age') {
        const n = Number(val);
        if (Number.isFinite(n)) maxAge = n;
      } else if (key === 'expires') {
        const t = Date.parse(val);
        if (Number.isFinite(t)) expires = t / 1000;
      }
    }
    if (maxAge !== null) expires = now + maxAge;
    if (secure && location.protocol !== 'https:') return null;
    return {
      name,
      value,
      domain,
      path,
      secure,
      hostOnly,
      sameSite,
      expirationDate: expires === null ? undefined : expires,
    };
  }

  function upsertShadow(cookie) {
    if (!cookie) return;
    const key = (c) => `${String(c.domain || '').replace(/^\./, '')}|${c.path || '/'}|${c.name}`;
    const k = key(cookie);
    shadow = shadow.filter((c) => key(c) !== k);
    if (!(Number.isFinite(cookie.expirationDate) && cookie.expirationDate <= Date.now() / 1000)) {
      shadow.push(cookie);
    }
    saveShadow();
  }

  function post(type, data) {
    try {
      window.postMessage({ __crisplogin: type, ...data }, '*');
    } catch {
      /* ignore */
    }
  }

  function setDocumentCookie(value) {
    const cookie = parseCookieString(value);
    if (!cookie) return;
    upsertShadow({
      ...cookie,
      httpOnly: false,
    });
    post('cookie-set', { cookieString: String(value), url: location.href });
  }

  function installCookie() {
    if (!config || cookieListenerAttached || !cookieDescriptor) return;
    cookieListenerAttached = true;
    try {
      Object.defineProperty(document, 'cookie', {
        configurable: true,
        enumerable: true,
        get() {
          return cookieStringValue();
        },
        set(value) {
          setDocumentCookie(value);
        },
      });
    } catch {
      /* 极少数页面会冻结 document */
    }
  }

  /* ------------------------------------------------------- CookieStore API */

  function cookieListItem(c) {
    const item = {
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: !!c.secure,
      sameSite: c.sameSite === 'no_restriction' ? 'none' : c.sameSite || 'unspecified',
    };
    if (Number.isFinite(c.expirationDate)) item.expires = c.expirationDate * 1000;
    return item;
  }

  function cookieSetString(input, fallbackName = '', fallbackValue = '') {
    let name = fallbackName;
    let value = fallbackValue;
    let options = {};
    if (input && typeof input === 'object') {
      name = input.name || '';
      value = input.value || '';
      options = input;
    } else {
      name = String(input || '');
      value = String(fallbackValue == null ? '' : fallbackValue);
    }
    if (!name) return '';
    const parts = [`${name}=${value}`];
    if (options.domain) parts.push(`Domain=${options.domain}`);
    if (options.path) parts.push(`Path=${options.path}`);
    if (options.secure) parts.push('Secure');
    if (options.httpOnly) parts.push('HttpOnly');
    if (options.partitioned) parts.push('Partitioned');
    const same = String(options.sameSite || '').toLowerCase();
    if (same === 'strict') parts.push('SameSite=Strict');
    else if (same === 'lax') parts.push('SameSite=Lax');
    else if (same === 'none' || same === 'no_restriction') {
      parts.push('SameSite=None');
      if (!parts.includes('Secure')) parts.push('Secure');
    }
    if (options.expires instanceof Date) {
      parts.push(`Expires=${options.expires.toUTCString()}`);
    } else if (Number.isFinite(options.expires)) {
      parts.push(`Expires=${new Date(Number(options.expires)).toUTCString()}`);
    }
    if (Number.isFinite(options.maxAge)) parts.push(`Max-Age=${Math.trunc(options.maxAge)}`);
    return parts.join('; ');
  }

  function installCookieStore() {
    if (!config || !window.CookieStore || !window.cookieStore) return;
    const proto = CookieStore.prototype;
    if (proto.__crisploginPatched) return;
    proto.__crisploginPatched = true;

    proto.get = function (name) {
      const found = visibleCookies().find((c) => c.name === String(name));
      return Promise.resolve(found ? cookieListItem(found) : null);
    };
    proto.getAll = function (options = {}) {
      const name = options && options.name ? String(options.name) : '';
      const list = visibleCookies()
        .filter((c) => !name || c.name === name)
        .map(cookieListItem);
      return Promise.resolve(list);
    };
    proto.set = function (nameOrOptions, value) {
      const str = cookieSetString(nameOrOptions, nameOrOptions, value);
      if (str) setDocumentCookie(str);
      return Promise.resolve();
    };
    proto.delete = function (nameOrOptions) {
      const name =
        nameOrOptions && typeof nameOrOptions === 'object'
          ? nameOrOptions.name || ''
          : String(nameOrOptions || '');
      if (!name) return Promise.resolve();
      const path =
        nameOrOptions && typeof nameOrOptions === 'object' && nameOrOptions.path
          ? nameOrOptions.path
          : '/';
      setDocumentCookie(`${name}=; Path=${path}; Max-Age=0`);
      return Promise.resolve();
    };
  }

  /* -------------------------------------------------------- localStorage */

  function makeStorageProxy(native, prefixFor) {
    const prefix = () => String(prefixFor() || '');
    const keyFor = (k) => {
      const p = prefix();
      const key = String(k);
      // 普通页面：内部命名空间是保留键，不可读、不可写、不可枚举。
      if (!p && key.startsWith(INTERNAL)) return null;
      return p + key;
    };
    const visibleKeys = () => {
      const p = prefix();
      const all = rawKeys(native);
      return p ? all.filter((k) => k.startsWith(p)) : all.filter((k) => !k.startsWith(INTERNAL));
    };
    const exposeKey = (k) => {
      const p = prefix();
      return p ? k.slice(p.length) : k;
    };
    const methods = {
      getItem(k) {
        const key = keyFor(k);
        if (key === null) return null;
        const v = rawGet(native, key);
        return v === null ? null : v;
      },
      setItem(k, v) {
        const key = keyFor(k);
        if (key !== null) rawSet(native, key, v);
      },
      removeItem(k) {
        const key = keyFor(k);
        if (key !== null) rawRemove(native, key);
      },
      clear() {
        const p = prefix();
        for (const k of rawKeys(native)) {
          if (p ? k.startsWith(p) : !k.startsWith(INTERNAL)) rawRemove(native, k);
        }
      },
      key(i) {
        const keys = visibleKeys();
        const k = keys[Number(i)];
        return k === undefined ? null : exposeKey(k);
      },
      get length() {
        return visibleKeys().length;
      },
    };

    const isMethod = (prop) =>
      typeof prop === 'string' && Object.prototype.hasOwnProperty.call(methods, prop);

    return new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === Symbol.toStringTag) return 'Storage';
          if (prop === 'constructor') return Storage;
          if (isMethod(prop)) {
            if (prop === 'length') return methods.length;
            return methods[prop];
          }
          if (typeof prop === 'symbol') return undefined;
          const key = keyFor(prop);
          if (key === null) return undefined;
          const v = rawGet(native, key);
          return v === null ? undefined : v;
        },
        set(_t, prop, value) {
          if (typeof prop === 'symbol') return false;
          const key = keyFor(prop);
          if (key !== null) rawSet(native, key, value);
          return true;
        },
        has(_t, prop) {
          if (isMethod(prop)) return true;
          const key = keyFor(prop);
          return key !== null && rawGet(native, key) !== null;
        },
        deleteProperty(_t, prop) {
          const key = keyFor(prop);
          if (key !== null) rawRemove(native, key);
          return true;
        },
        ownKeys() {
          return visibleKeys().map(exposeKey);
        },
        getOwnPropertyDescriptor(_t, prop) {
          if (isMethod(prop)) {
            return { configurable: true, enumerable: false, value: methods[prop] };
          }
          const key = keyFor(prop);
          if (key === null) return undefined;
          const v = rawGet(native, key);
          if (v === null) return undefined;
          return { configurable: true, enumerable: true, writable: true, value: v };
        },
        defineProperty(_t, prop, desc) {
          const key = keyFor(prop);
          if (key !== null && 'value' in desc) rawSet(native, key, desc.value);
          return true;
        },
      }
    );
  }

  function installStorage() {
    if (installed) return;
    installed = true;
    const prefixFor = () => (config ? config.prefix : '');
    const lsProxy = makeStorageProxy(nativeLS, prefixFor);
    const ssProxy = makeStorageProxy(nativeSS, prefixFor);
    try {
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        enumerable: true,
        get: () => lsProxy,
      });
      Object.defineProperty(window, 'sessionStorage', {
        configurable: true,
        enumerable: true,
        get: () => ssProxy,
      });
    } catch {
      // 极少数环境不允许重定义 window 属性：退化为方法级 patch。
      try {
        const keyFor = (k) => {
          const p = prefixFor();
          const key = String(k);
          if (!p && key.startsWith(INTERNAL)) return null;
          return p + key;
        };
        Storage.prototype.getItem = function (k) {
          if (this === nativeLS || this === nativeSS) {
            const key = keyFor(k);
            return key === null ? null : rawGet(this, key);
          }
          return lsGet.call(this, k);
        };
        Storage.prototype.setItem = function (k, v) {
          if (this === nativeLS || this === nativeSS) {
            const key = keyFor(k);
            if (key !== null) rawSet(this, key, v);
            return;
          }
          lsSet.call(this, k, v);
        };
        Storage.prototype.removeItem = function (k) {
          if (this === nativeLS || this === nativeSS) {
            const key = keyFor(k);
            if (key !== null) rawRemove(this, key);
            return;
          }
          lsRemove.call(this, k);
        };
        Storage.prototype.clear = function () {
          if (this === nativeLS || this === nativeSS) {
            const p = prefixFor();
            for (const k of rawKeys(this)) {
              if (p ? k.startsWith(p) : !k.startsWith(INTERNAL)) rawRemove(this, k);
            }
            return;
          }
          lsClear.call(this);
        };
        if (Storage.prototype.key) {
          Storage.prototype.key = function (i) {
            if (this === nativeLS || this === nativeSS) {
              const p = prefixFor();
              const keys = rawKeys(this).filter((k) =>
                p ? k.startsWith(p) : !k.startsWith(INTERNAL)
              );
              const k = keys[Number(i)];
              if (k === undefined) return null;
              return p ? k.slice(p.length) : k;
            }
            return lsKey.call(this, i);
          };
        }
      } catch {
        /* ignore */
      }
    }
  }

  /* ----------------------------------------------------------- indexedDB */

  function installIndexedDB() {
    if (!window.indexedDB || !window.IDBFactory) return;
    const proto = IDBFactory.prototype;
    if (proto.__crisploginPatched) return;
    proto.__crisploginPatched = true;
    const open = proto.open;
    const del = proto.deleteDatabase;
    const dbs = proto.databases;

    const guardedName = (name) => {
      const raw = String(name);
      if (!config && raw.startsWith(INTERNAL)) {
        throw new DOMException('That database name belongs to the custom container namespace', 'NotFoundError');
      }
      return config ? config.prefix + raw : raw;
    };

    proto.open = function (name, version) {
      return open.call(this, guardedName(name), version);
    };
    proto.deleteDatabase = function (name) {
      return del.call(this, guardedName(name));
    };
    if (typeof dbs === 'function') {
      proto.databases = function () {
        return dbs.call(this).then((list) => {
          const p = config ? config.prefix : '';
          return (list || [])
            .filter((db) => db && db.name && (p ? db.name.startsWith(p) : !db.name.startsWith(INTERNAL)))
            .map((db) => (p ? { ...db, name: db.name.slice(p.length) } : db));
        });
      };
    }
  }

  function installCaches() {
    if (!window.caches || !window.CacheStorage) return;
    const proto = CacheStorage.prototype;
    if (proto.__crisploginPatched) return;
    proto.__crisploginPatched = true;
    const open = proto.open;
    const del = proto.delete;
    const has = proto.has;
    const keys = proto.keys;

    const guardedName = (name) => {
      const raw = String(name);
      if (!config && raw.startsWith(INTERNAL)) {
        throw new DOMException('That cache name belongs to the custom container namespace', 'NotFoundError');
      }
      return config ? config.prefix + raw : raw;
    };

    proto.open = function (name) {
      return open.call(this, guardedName(name));
    };
    proto.delete = function (name) {
      return del.call(this, guardedName(name));
    };
    proto.has = function (name) {
      return has.call(this, guardedName(name));
    };
    proto.keys = function () {
      return keys.call(this).then((list) => {
        const p = config ? config.prefix : '';
        return (list || [])
          .filter((name) => (p ? name.startsWith(p) : !name.startsWith(INTERNAL)))
          .map((name) => (p ? name.slice(p.length) : name));
      });
    };
  }

  /**
   * 原生 localStorage 的 storage 事件会把内部命名空间键和值原样广播给同源
   * 的其他文档。普通页面不装 shim 时就能从这里读到自定义容器的数据，所以这里
   * 对所有页面都过滤：普通页面看不到内部键；自定义容器只看到自己的命名空间。
   */
  function installStorageEventFilter() {
    if (window.__crisploginStorageEvents) return;
    window.__crisploginStorageEvents = true;
    const origAdd = window.addEventListener;
    const origRemove = window.removeEventListener;
    const wrapped = new WeakMap();

    function clean(event) {
      if (!event) return event;
      const key = event.key;
      if (typeof key !== 'string') {
        // clear() 的事件没有 key。普通页面放行；自定义容器只认自己的命名空间，
        // 无法判断是谁清的，直接丢掉，避免把默认容器的 clear 当自己的。
        return config ? null : event;
      }
      if (!config) return key.startsWith(INTERNAL) ? null : event;
      if (key === config.shadow) return null;
      if (!key.startsWith(config.prefix)) return null;
      try {
        return new StorageEvent('storage', {
          key: key.slice(config.prefix.length),
          oldValue: event.oldValue,
          newValue: event.newValue,
          url: event.url,
          storageArea: window.localStorage,
        });
      } catch {
        return null;
      }
    }

    function wrap(fn) {
      if (typeof fn !== 'function' && !(fn && typeof fn.handleEvent === 'function')) return fn;
      return function (event) {
        const e = clean(event);
        if (e === null) return undefined;
        if (typeof fn === 'function') return fn.call(this, e);
        return fn.handleEvent(e);
      };
    }

    try {
      window.addEventListener = function (type, fn, options) {
        if (String(type).toLowerCase() !== 'storage') {
          return origAdd.call(this, type, fn, options);
        }
        const w = wrap(fn);
        if (typeof fn === 'function') wrapped.set(fn, w);
        return origAdd.call(this, type, w, options);
      };
      window.removeEventListener = function (type, fn, options) {
        if (String(type).toLowerCase() !== 'storage') {
          return origRemove.call(this, type, fn, options);
        }
        const w = (typeof fn === 'function' && wrapped.get(fn)) || fn;
        if (typeof fn === 'function') wrapped.delete(fn);
        return origRemove.call(this, type, w, options);
      };

      let onstorage = null;
      Object.defineProperty(window, 'onstorage', {
        configurable: true,
        enumerable: true,
        get() {
          return onstorage;
        },
        set(fn) {
          if (onstorage) {
            try {
              window.removeEventListener('storage', onstorage);
            } catch {
              /* ignore */
            }
          }
          onstorage = typeof fn === 'function' ? fn : null;
          if (onstorage) window.addEventListener('storage', onstorage);
        },
      });
    } catch {
      /* 极少数页面不允许改写 window 事件接口 */
    }
  }

  function cleanupPrefixes(entries) {
    const ls = nativeLS;
    const ss = nativeSS;
    for (const entry of entries || []) {
      const prefix = entry && entry.prefix;
      const shadow = entry && entry.shadow;
      if (!prefix) continue;
      for (const storage of [ls, ss]) {
        try {
          const keys = rawKeys(storage);
          for (const k of keys) {
            if (k === shadow || k.startsWith(prefix)) rawRemove(storage, k);
          }
        } catch {
          /* ignore */
        }
      }
      try {
        if (nativeIDB && nativeIDBDatabases) {
          nativeIDBDatabases.call(nativeIDB).then((dbs) => {
            for (const db of dbs || []) {
              if (db && db.name && db.name.startsWith(prefix)) {
                try {
                  nativeIDBDelete.call(nativeIDB, db.name);
                } catch {
                  /* ignore */
                }
              }
            }
          }).catch(() => {});
        }
      } catch {
        /* ignore */
      }
      try {
        if (nativeCaches && nativeCacheKeys) {
          nativeCacheKeys.call(nativeCaches).then((names) => {
            for (const name of names || []) {
              if (name && name.startsWith(prefix)) {
                try {
                  nativeCacheDelete.call(nativeCaches, name);
                } catch {
                  /* ignore */
                }
              }
            }
          }).catch(() => {});
        }
      } catch {
        /* ignore */
      }
    }
  }

  function applyStoragePayload(payload) {
    if (!config || !payload) return;
    const write = (native, values) => {
      try {
        const proxy = makeStorageProxy(native, () => config.prefix);
        for (const k of Object.keys(values || {})) proxy.setItem(k, values[k]);
      } catch {
        /* ignore */
      }
    };
    write(nativeLS, payload.localStorage || {});
    write(nativeSS, payload.sessionStorage || {});
  }

  function hideWindowName() {
    try {
      let pageName = '';
      Object.defineProperty(window, 'name', {
        configurable: true,
        get() {
          return pageName;
        },
        set(v) {
          pageName = String(v);
        },
      });
    } catch {
      /* ignore */
    }
  }

  function installAll() {
    if (!config) return;
    loadShadow();
    installCookie();
    installCookieStore();
    installStorage();
    installIndexedDB();
    installCaches();
    if (pendingStorage) {
      applyStoragePayload(pendingStorage);
      pendingStorage = null;
    }
  }

  /* ------------------------------------------------------------- 消息桥 */

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || !data.__crisplogin) return;
    if (data.__crisplogin === 'config') {
      if (!data.active) return;
      const next = makeConfig(data.token || (data.sessionId || '').replace(/[^a-z0-9]/gi, ''), data.shadowKey);
      if (!next) return;
      cleanupPrefixes(data.cleanup);
      try {
        window.name = `${TOKEN_PREFIX}${next.token}`;
      } catch {
        /* ignore */
      }
      config = next;
      installAll();
      hideWindowName();
      if (Array.isArray(data.cookies)) {
        shadow = data.cookies.filter((c) => c && c.name);
        saveShadow();
      }
      return;
    }
    if (data.__crisplogin === 'cleanup' && Array.isArray(data.entries)) {
      cleanupPrefixes(data.entries);
      return;
    }
    if (data.__crisplogin === 'storage' && data.payload) {
      if (!config) pendingStorage = data.payload;
      else applyStoragePayload(data.payload);
      return;
    }
    if (!config) return;
    if (data.__crisplogin === 'shadow') {
      const origin = data.origin ? String(data.origin) : '';
      let same = true;
      try {
        if (origin) same = new URL(origin).origin === location.origin;
      } catch {
        same = false;
      }
      if (same && Array.isArray(data.cookies)) {
        shadow = data.cookies.filter((c) => c && c.name);
        saveShadow();
      }
      return;
    }
  });

  // 只暴露"清理"能力，不暴露原生 Storage 对象：页面即使发现这个函数，
  // 也只能删自己 origin 上的命名空间数据，读不到别的容器的内容。
  try {
    Object.defineProperty(window, '__crisploginCleanup', {
      configurable: false,
      enumerable: false,
      value: (entries) => cleanupPrefixes(entries),
    });
  } catch {
    /* ignore */
  }

  // 普通页面也要装一层：把内部命名空间从 localStorage / IndexedDB / CacheStorage
  // 和 storage 事件里藏起来，否则默认容器能直接枚举到自定义容器的数据。
  installStorage();
  installIndexedDB();
  installCaches();
  installStorageEventFilter();

  // 同步路径：优先读 URL fragment（首次导航一定会带），再读 window.name。
  // 标记体是 `<token>[;ua=<encodeURIComponent(ua)>]`：token 只对自定义容器有，
  // ua 对任何容器都可能有 —— 默认容器也要让页面 JS 看到假 UA。
  function parseMarker(body) {
    const semi = body.indexOf(';');
    const token = semi >= 0 ? body.slice(0, semi) : body;
    let ua = '';
    if (semi >= 0) {
      for (const part of body.slice(semi + 1).split('&')) {
        if (!part.startsWith('ua=')) continue;
        try {
          ua = decodeURIComponent(part.slice(3));
        } catch {
          ua = '';
        }
      }
    }
    return { token, ua };
  }

  function applyUaHint(ua) {
    if (!ua) return;
    // 交接给 ua-shim：谁先跑不确定，所以"留个条 + 直接调用"两条都做。
    try {
      window.__crisploginUaHint = ua;
    } catch {
      /* ignore */
    }
    const fn = window.__crisploginApplyUa;
    if (typeof fn !== 'function') return;
    try {
      fn(ua);
    } catch {
      /* ignore */
    }
  }

  const nativeName = (() => {
    try {
      return String(window.name || '');
    } catch {
      return '';
    }
  })();
  const hashInfo = (() => {
    try {
      const raw = String(location.hash || '').replace(/^#/, '');
      if (!raw.startsWith(TOKEN_PREFIX)) return { token: '', ua: '', rest: '' };
      const body = raw.slice(TOKEN_PREFIX.length);
      const cut = body.indexOf('&');
      const head = cut >= 0 ? body.slice(0, cut) : body;
      return { ...parseMarker(head), rest: cut >= 0 ? body.slice(cut + 1) : '' };
    } catch {
      return { token: '', ua: '', rest: '' };
    }
  })();
  const nameInfo = nativeName.startsWith(TOKEN_PREFIX)
    ? parseMarker(nativeName.slice(TOKEN_PREFIX.length))
    : { token: '', ua: '' };

  const uaHint = hashInfo.ua || nameInfo.ua;
  applyUaHint(uaHint);

  let syncToken = hashInfo.token || nameInfo.token;
  // 随机容器 token 固定 20 位。普通页的 hash 即使撞上前缀，也不该被当成
  // 自定义容器激活；随机 token 本身也让伪造一个"真实容器"不可行。
  if (syncToken && syncToken.length !== 20) syncToken = '';
  if (syncToken) {
    // 把 token 巩固到原生 window.name，后续同标签页导航不再依赖 fragment。
    // UA 提示一起带上，否则点一个链接就把假身份丢了。
    try {
      window.name = `${TOKEN_PREFIX}${syncToken}${uaHint ? `;ua=${encodeURIComponent(uaHint)}` : ''}`;
    } catch {
      /* ignore */
    }
    config = makeConfig(syncToken);
    if (config) installAll();
  }

  // 页面看到/设置的 window.name 不应暴露内部 token。原生 name 保持 token，
  // 这样同标签页下一次导航在 document_start 还能读到。
  if (config) hideWindowName();

  if (hashInfo.token || hashInfo.ua) {
    try {
      const clean = location.pathname + location.search + (hashInfo.rest ? `#${hashInfo.rest}` : '');
      history.replaceState(null, '', clean);
    } catch {
      /* ignore */
    }
  }

  // 通知桥接脚本：MAIN world 已就绪（没有 token 时也发，便于它回填 config）。
  post('shim-ready', {});
})();
