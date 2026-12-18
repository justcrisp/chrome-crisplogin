/**
 * Proxy library plus the chrome.proxy plumbing.
 *
 * Division of labour:
 *   - `src/shared/proxy.js` is pure functions (parse, normalise, convert settings)
 *     and can be unit tested;
 *   - this file owns reading and writing the proxy library in chrome.storage.local,
 *     writing settings into Chrome, and handing over credentials on a proxy
 *     challenge.
 *
 * Why proxies attach to containers rather than tabs: Chrome has one proxy setting
 * per profile, and PAC scripts get no tabId either. So "one egress per container"
 * can only work by using the active tab's container's proxy (the call site is in
 * app.js). This file only writes or removes one entry.
 */
import { KEYS } from './store.js';
import {
  normalizeProxy,
  proxyConfigFor,
  proxyKey,
  readProxy,
  schemeLabel,
  proxyAddress,
} from '../shared/proxy.js';
import { t } from '../shared/i18n.js';

const SCOPE = 'regular';

export function createProxyAgent({ chrome, store }) {
  let cache = null;
  /** 已经写进 Chrome 的那份配置的指纹（'' = 已撤掉 / 没接管）。 */
  let appliedKey = '';
  /** 已经生效的是哪一条（界面据此标「生效中」）。 */
  let appliedProxyId = '';
  /** `controlled_by_this_extension` / `controlled_by_other_extensions` / … */
  let levelOfControl = '';
  let lastError = '';
  /** 记账是否已从 session storage 取回（MV3 里 service worker 随时会被回收）。 */
  let restored = null;

  /**
   * Read back from session storage what was last written.
   *
   * Why it must be persisted: `chrome.proxy.settings.set` interrupts open
   * connections, so `apply()` skips writes when the fingerprint has not
   * changed. But the MV3 service worker is reclaimed after tens of seconds
   * and in-memory state is lost. After waking up the fingerprint is empty,
   * the first sync writes the same config again, connections of the active
   * tab are reset for no reason, and the "active" label in the UI is wrong
   * for a while.
   *
   * Stored in session storage, not local: Chrome clears its proxy settings on
   * browser restart, so the record should expire together with them.
   */
  function restore() {
    if (!restored) {
      restored = (async () => {
        try {
          const saved = await store.sessionGet(KEYS.proxyApplied, null);
          if (saved && typeof saved === 'object') {
            appliedKey = String(saved.key || '');
            appliedProxyId = String(saved.id || '');
          }
        } catch {
          /* 老版本没有 session 存储：当作没记过，最多多写一次 */
        }
      })();
    }
    return restored;
  }

  function remember() {
    try {
      const p = store.sessionSet(KEYS.proxyApplied, { key: appliedKey, id: appliedProxyId });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {
      /* 写不进去只是多写一次配置，不影响功能 */
    }
  }

  async function read() {
    if (cache) return cache;
    const stored = await store.get(KEYS.proxies, null);
    const list = Array.isArray(stored) ? stored : [];
    cache = list.map((row) => readProxy(row)).filter(Boolean);
    return cache;
  }

  async function write(list) {
    cache = list;
    await store.set(KEYS.proxies, cache);
    return cache;
  }

  async function list() {
    return (await read()).map((p) => ({ ...p }));
  }

  async function get(id) {
    const key = String(id || '');
    if (!key) return null;
    return (await read()).find((p) => p.id === key) || null;
  }

  /** 名字留空时用「协议 地址」兜底，否则列表里是一排空白行。 */
  function fallbackName(p) {
    return `${schemeLabel(p.scheme)} ${proxyAddress(p)}`;
  }

  async function save(input = {}) {
    const list = await read();
    const id = String(input.id || '');
    const idx = id ? list.findIndex((p) => p.id === id) : -1;
    const base = idx >= 0 ? list[idx] : {};
    const patch = { ...base, ...input, id: id || undefined };

    // Passwords are never sent to the UI (the field in settings is always
    // empty), so an empty value can only mean "do not change". To remove
    // authentication entirely, clear the username too: without a username
    // there is no authentication, and only then may the password become empty.
    if (idx >= 0 && base.password && !String(input.password ?? '').trim()) {
      if (String(patch.username ?? '').trim()) patch.password = base.password;
    }

    // Same for a local PAC script text: it can be hundreds of KB and is not
    // sent to the UI with the entry, so the field is empty while editing.
    // Empty means no change; to replace the script, pick a new file.
    // Without this, renaming an entry would wipe its script and saving would
    // fail with "choose a file for the local PAC".
    const nextKind = input.kind === 'pac' ? 'pac' : 'fixed';
    if (idx >= 0 && base.kind === 'pac' && base.pacMode === 'local' && nextKind === 'pac') {
      const mode = input.pacMode === 'local' ? 'local' : 'url';
      if (mode === 'local' && !String(input.pacData ?? '').trim()) patch.pacData = base.pacData;
    }

    const next = normalizeProxy(patch);
    next.name = String(input.name !== undefined ? input.name : base.name || '')
      .trim()
      .slice(0, 40);
    if (!next.name) next.name = fallbackName(next);
    next.createdAt = base.createdAt || Date.now();
    next.updatedAt = Date.now();

    const out = idx >= 0 ? list.map((p) => (p.id === next.id ? next : p)) : [...list, next];
    await write(out);

    // The entry in use was edited, so write it again now, otherwise the edit
    // has no effect. When only the password changes proxyKey stays the same,
    // apply() takes the unchanged branch and open connections are not cut.
    if (appliedProxyId && appliedProxyId === next.id) await apply(next);
    return next;
  }

  /**
   * Merge proxy entries in bulk. Used only by encrypted backup restore.
   *
   * Unlike containers, an entry with the same id is replaced completely: a
   * proxy is configuration, not state, and the copy in the backup is the one
   * the user wants back (port, credentials, PAC script). Bad entries are
   * skipped instead of failing the whole backup: one broken PAC should not
   * cost the other 20 entries.
   */
  async function merge(rows) {
    const list = await read();
    const byId = new Map(list.map((p) => [p.id, p]));
    let added = 0;
    let updated = 0;
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = String((row && row.id) || '');
      if (!id) continue;
      let next = null;
      try {
        next = normalizeProxy({ ...row, id });
      } catch {
        continue;
      }
      if (byId.has(id)) {
        list[list.findIndex((p) => p.id === id)] = next;
        updated++;
      } else {
        list.push(next);
        byId.set(id, next);
        added++;
      }
    }
    if (added || updated) await write(list);
    return { added, updated };
  }

  async function remove(id) {
    const key = String(id || '');
    const list = await read();
    const hit = list.find((p) => p.id === key);
    if (!hit) return false;
    await write(list.filter((p) => p.id !== key));
    // Clear only "which entry is active" and leave appliedKey alone: Chrome
    // still holds the config and does not know the entry was deleted. If
    // appliedKey were cleared too, a later apply(null) would be skipped as
    // "key unchanged" and Chrome would keep a config pointing at a deleted
    // proxy. The user thinks they are direct, but requests still use that
    // egress.
    if (appliedProxyId === key) {
      appliedProxyId = '';
      remember();
    }
    return true;
  }

  function supported() {
    return !!(chrome.proxy && chrome.proxy.settings && chrome.proxy.settings.set);
  }

  async function readControl() {
    if (!supported() || !chrome.proxy.settings.get) return '';
    try {
      const res = await chrome.proxy.settings.get({ incognito: false });
      return String((res && res.levelOfControl) || '');
    } catch {
      return '';
    }
  }

  function state() {
    return { supported: supported(), appliedKey, appliedProxyId, levelOfControl, error: lastError };
  }

  /**
   * Ask Chrome again who controls the proxy right now.
   *
   * `levelOfControl` changes outside the extension (a system proxy, another
   * proxy extension, enterprise policy), and a service worker wakes up with
   * empty memory. The UI has to report who took over, so a possibly stale
   * cache cannot stand in for the current state.
   */
  async function refresh() {
    await restore();
    levelOfControl = await readControl();
    return state();
  }

  /**
   * Write one proxy to Chrome; `null` removes it and returns to "not
   * controlled". Writing the same entry again is skipped: tabs.onActivated
   * and onUpdated call this often, and calling settings.set every time would
   * interrupt open connections.
   */
  async function apply(proxy) {
    if (!supported()) {
      return { ok: false, error: t('err.noProxySupport'), ...state() };
    }
    // 先把上次的记账取回来，否则 service worker 每次醒来都会重写一遍同一份配置
    await restore();
    const key = proxy ? proxyKey(proxy) : '';
    if (key === appliedKey) return { ok: true, unchanged: true, ...state() };

    try {
      if (proxy) {
        await chrome.proxy.settings.set({ value: proxyConfigFor(proxy), scope: SCOPE });
      } else {
        await chrome.proxy.settings.clear({ scope: SCOPE });
      }
      appliedKey = key;
      appliedProxyId = proxy ? proxy.id : '';
      lastError = '';
      remember();
    } catch (e) {
      lastError = (e && e.message) || String(e);
      console.warn('[crisplogin] proxy set failed', lastError);
    }
    levelOfControl = await readControl();
    return { ok: !lastError, ...(lastError ? { error: lastError } : {}), ...state() };
  }

  /**
   * Credentials for a proxy authentication challenge.
   *
   * Returned only when host:port matches an entry in the proxy library. A
   * page's own 401 is not handled here (see the details.isProxy check in
   * app.js). Credentials are never logged and never stored in snapshots.
   */
  async function credentialsFor(host, port) {
    const h = String(host || '')
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '');
    if (!h) return null;
    const p = Number(port);
    const list = await read();
    const hit = list.find(
      (x) => x.host === h && (!Number.isFinite(p) || x.port === p) && x.username
    );
    if (!hit) return null;
    return { username: hit.username, password: hit.password || '' };
  }

  return {
    supported,
    state,
    refresh,
    list,
    get,
    save,
    merge,
    remove,
    apply,
    credentialsFor,
  };
}
