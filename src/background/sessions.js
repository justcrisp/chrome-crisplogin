/**
 * Container store.
 *
 * "Container" here does not mean a Chrome profile (extensions cannot create
 * profiles). It means a work container the user can name:
 *   - isolated: a custom container. It opens tabs in the current window by default,
 *               or in its own normal window if chosen. It uses a DNR virtual cookie
 *               jar plus a page-storage namespace and is separate from other
 *               containers. Closing its window or the last tab for the domain
 *               clears only its own virtual data and history, never real cookies
 *               or site data. It is not a Chrome profile and does not use an
 *               incognito window.
 *   - normal:   a logical container in a normal window. A Chrome tab group marks its
 *               tabs, and it shares Chrome's default cookie store. Whether it is
 *               cleaned up depends on the "auto clean" toggle.
 *
 * If creating the new window for a custom container fails, createSession falls back
 * to normal so the feature keeps working.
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
 * The isolation token for the page shim must not equal the container id: a
 * container id can appear in the UI or logs, while the token in the URL
 * fragment is visible to the page. A random token means a normal page that
 * forges `#__crisplogin__...` cannot hit a real custom container.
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
 * Snapshot pointers: domain -> snapshotId.
 *
 * The two pointers mean different things and must not be merged:
 *   - active      : the snapshot this container uses on the domain right now
 *                   (cleared on sign out or wipe)
 *   - lastProfile : the snapshot used last (kept after sign out, so auto
 *                   snapshot can pick it up again)
 * Snapshots belong to containers, so both pointers are stored per container.
 * A domain-level field would mean "shared by everyone", which is the sharing
 * logic this version removes.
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
     * UA preset id ('' = no change). Stored on the container, not on the
     * snapshot: it describes what the browser of this container looks like,
     * and switching accounts (snapshots) must not change it.
     */
    ua: normalizeUaId(raw.ua),
    /**
     * Entry id in the proxy library ('' = direct, not controlled).
     *
     * Like UA, the proxy is a container-level setting, for a different
     * reason: UA says what this browser looks like, the proxy says where this
     * container goes out from. Neither should follow a snapshot. Switching
     * accounts changes the login state, not the egress.
     */
    proxyId: String(raw.proxyId || '').slice(0, 40),
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Number(raw.createdAt) || Date.now(),
  };
}

export function createSessions(chrome, store, { locale = 'zh-CN' } = {}) {
  /**
   * `locale` may be a language code or a function.
   *
   * The background passes a function: the UI language can change at any time
   * (currentLang()), and default names should follow the language at that
   * moment. If the app starts in English and the user switches to Japanese
   * before creating a container, the new container should not still be
   * called "Container 2".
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
     * The default container name is generated, so it follows the UI language:
     * older versions used other names, now it is "容器0" in Chinese and
     * Container 0 / コンテナ0 elsewhere. Only names that were auto-generated
     * are touched; a name the user chose stays (the boundary of
     * isAutoNormalName).
     *
     * The `normal.name !== want` check cannot be dropped: ensure() runs on
     * every session read, and without the comparison changed would stay true
     * and every read would write to storage.
     */
    const normal = list.find((s) => s.id === NORMAL_SESSION_ID);
    if (normal && isAutoNormalName(normal.name)) {
      const want = normalContainerName(lang());
      if (normal.name !== want) {
        normal.name = want;
        changed = true;
      }
    }

    // Older versions have no random token. Add one and persist it, otherwise
    // the namespace drifts after a service worker restart and page storage
    // cannot be found.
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
      // Pick the least used color instead of hashing the id: a collision
      // makes two containers look identical in the badge and the tab group,
      // and color is what tells them apart.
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
     * Only accept the 8 color names Chrome knows.
     *
     * Otherwise another value from the UI is stored and later throws in
     * `chrome.tabGroups.update`, showing up as "the color changed but the tab
     * group did not". The error happens elsewhere and later, so it is hard to
     * trace back here. An empty value means no change, same rule as the
     * password field.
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
   * Merge container records in bulk. Used only by encrypted backup restore.
   *
   * Three rules:
   *   - Skip an id that already exists: the backup copy may be an older
   *     state of a container on this machine, and overwriting it would drop
   *     the current tab ownership, color and egress;
   *   - Clear window and tab group ids: they belong to a window on another
   *     browser and point at something else here (or nothing), which would
   *     make "open" show as true when it is not;
   *   - Never merge the default container: it always exists and is named by
   *     ensure() on this machine.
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
          // The random token travels with the record: the page storage
          // namespace is derived from it, and changing it loses all
          // localStorage of that container.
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
   * "Stop auto-loading a snapshot for this container on this domain."
   *
   * After the user signs out (or switches account, or clears manually), auto
   * snapshot and auto switch must not write the session back during this
   * container lifetime. That would work against the user. As soon as the user
   * picks a snapshot again (setActiveSnapshot), the ban is lifted.
   *
   * Stored on the container record, not in memory: the MV3 service worker is
   * reclaimed at any time, and in-memory state would mean "logged in again a
   * moment later".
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
   * Remove pointers that no longer count.
   *
   * `keep(session, domain, id)` tells whether a pointer is still valid; the
   * caller decides (for example "the snapshot exists and belongs to this
   * container"). Returns the number of removed pointers.
   *
   * Used by the upgrade migration: custom containers in older versions
   * recorded a "shared snapshot" in their active field. Once snapshots belong
   * to a container, those pointers refer to another container's snapshot.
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
