/**
 * Application orchestration layer. Every chrome API call is funnelled through here.
 *
 * Dependency injection (createApp(chrome)) is deliberate: service-worker.js only
 * passes chrome in, so the real code can be loaded directly by Node and fed a fake
 * chrome for regression tests. No logic needs to be copied into the tests.
 *
 * The product is four things sharing one foundation (what a domain actually leaves
 * behind in the browser):
 *
 *   Container. A named work container.
 *              A custom container is the tabs in the current window (optionally in
 *              their own normal window), isolated from other containers with a DNR
 *              virtual cookie jar and a page-storage namespace. Closing the window
 *              or the last tab for that domain clears only its own virtual data and
 *              history.
 *              The default container is a tab group in a normal window. It shares
 *              Chrome's default cookie store and settles according to the
 *              "auto clean" toggle.
 *              Neither uses Chrome incognito windows, and neither is Chrome
 *              profile-level isolation.
 *   Snapshot. All cookies for a domain plus localStorage / sessionStorage for each
 *             origin.
 *   Switch.  Move between snapshots: write the old account back, wipe, load the
 *            new account.
 *   Cleanup. The default container settles when the last tab for the domain closes;
 *            a custom container settles by its own tabs and never touches real
 *            cookies or site data.
 */

import {
  DEFAULT_POLICY,
  hostOf,
  hostMatches,
  makePolicy,
  normalizePolicy,
  originOf,
  originsFor,
  registrableDomain,
  shouldAutoRestore,
  shouldAutoSwitch,
  shouldWipeOnClose,
  shouldWipeOnStartup,
  needsSnapshotReapply,
} from './policy.js';
import { createStore, KEYS } from './store.js';
import { createCookies } from './cookies.js';
import { createWebData } from './webdata.js';
import { createHistory } from './history.js';
import { createTabs } from './tabs.js';
import { createVault, VAULT_LOCKED } from './vault.js';
import { displayName, guessIdentity } from './identity.js';
import { createSessions, NORMAL_SESSION_ID } from './sessions.js';
import { createIsolation, shadowKey, storagePrefix } from './isolation.js';
import { createProxyAgent } from './proxy.js';
import { createLicense } from './license.js';
import { createAnalytics } from '../shared/analytics.js';
import { BackupError, assertBundle, decryptBundle, encryptBundle } from '../shared/backup.js';
import { normalizeUaId, secChHeaders, uaStringFor } from '../shared/ua.js';
import { proxyAddress, proxyLabel } from '../shared/proxy.js';
import { badgeText, defaultSnapshotName } from './naming.js';
import { GROUP_HEX, badgeInk, groupColor } from '../shared/colors.js';
import { currentLang, ensureLang, onLangChange, t } from '../shared/i18n.js';

/** 在页面上下文里执行：把两个 Storage 全量读出来。必须自包含，不能引用外部变量。 */
function collectStorage() {
  const out = { origin: location.origin, localStorage: {}, sessionStorage: {} };
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      out.localStorage[k] = localStorage.getItem(k);
    }
  } catch (e) {
    /* 存储被禁用 / 沙箱化 */
  }
  try {
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      out.sessionStorage[k] = sessionStorage.getItem(k);
    }
  } catch (e) {
    /* 同上 */
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DEFAULT_SETTINGS = Object.freeze({
  /** 勾选后，同一容器的标签页自动收进一个 Chrome 标签组。 */
  autoGroup: false,
  /** auto | isolated | normal：新建容器的默认模式。 */
  sessionMode: 'auto',
  /** 自定义容器是否使用独立窗口；默认在当前窗口打开标签页。 */
  tempNewWindow: false,
  /**
   * Open new tabs to the right of the current tab ("adjacent tabs"). Without
   * this Chrome appends to the end of the tab strip, and the new tab can be
   * several containers away, requiring a search across half the strip.
   */
  nearTab: false,
  /**
   * UI theme: auto | light | dark.
   *
   * Stored in settings rather than following prefers-color-scheme alone,
   * because a user may want to keep the extension light while the OS is dark.
   * The actual application is in `src/shared/theme.js`: every page applies a
   * localStorage mirror in <head> first to avoid a white flash.
   */
  theme: 'auto',
  /**
   * When switching away from a container, cut network access for tabs of
   * containers whose egress differs from the active one.
   *
   * Why: Chrome keeps one proxy setting for the whole profile. After switching
   * to container 2, background tabs of container 1 that open new connections
   * (video segments, polling, API calls) leave through container 2's egress,
   * so two accounts meant to be separate share one IP. Open connections are
   * not moved, but idle connections are reclaimed, so the next request always
   * leaks.
   *
   * The test is whether the egress is the same, not whether a proxy is set:
   * - two containers sharing one proxy never leak when switching, and cutting
   *   them is pure noise;
   * - on the other hand, "active container uses a proxy, background container
   *   is direct" still leaks, because direct requests leave through the proxy.
   *   That case also cuts the default container, so it is a separate opt-in
   *   setting (freezeInactive).
   */
  proxyFreeze: true,
  /**
   * Also freeze inactive containers that have no proxy (the lower tier of
   * `proxyFreeze`).
   *
   * Off by default: turning it on means the default container has no network
   * while a proxied container is active, which is too invasive. When on, the
   * rule becomes "inactive containers have no network at all".
   */
  freezeInactive: false,
  /**
   * How to handle a snapshot with the same domain and account label on import.
   *
   * `''` asks every time; `'skip'` / `'overwrite'` means the user checked "do
   * not ask again". Settings has a "restore prompts" action that clears it
   * back to ''. A permanent overwrite switch needs a way back, otherwise the
   * user has to reinstall the extension.
   */
  importConflict: '',
});

const NORMAL_STORE_ID = '0';

export function createApp(chrome) {
  const store = createStore(chrome);
  const cookies = createCookies(chrome);
  const webdata = createWebData(chrome);
  const history = createHistory(chrome);
  const tabs = createTabs(chrome);
  const vault = createVault(chrome, store);

  /**
   * Generated names (snapshot 1, container 1, container 0) follow the
   * extension's own UI language, not the browser UI language. If the user
   * switches the UI to Japanese, a new snapshot is called スナップショット 1.
   *
   * Passed as a function rather than a string: the UI language can change at
   * any time, and containers and snapshots are created at any time. Before the
   * background has read storage (the first tens of milliseconds after wake),
   * it falls back to the browser language.
   */
  let browserLocale = 'zh-CN';
  try {
    browserLocale =
      (chrome.i18n && chrome.i18n.getUILanguage && chrome.i18n.getUILanguage()) || browserLocale;
  } catch {
    /* 旧环境拿不到 UI 语言 */
  }
  const uiLocale = () => currentLang() || browserLocale;

  const sessions = createSessions(chrome, store, { locale: uiLocale });
  const proxy = createProxyAgent({ chrome, store });
  /**
   * PRO license. The PRO state is not cached: `isPro()` reads storage.local
   * every time (one small record), and showing PRO after a downgrade is one
   * of the most expensive bugs in this kind of product. Call sites are only
   * "add container / save snapshot / save proxy / open a PRO feature", not
   * hot paths.
   */
  const license = createLicense({ chrome, store });
  /**
   * Usage analytics (GA4 Measurement Protocol).
   *
   * Wired here instead of in each page: all features go through the
   * handleMessage router below, so one hook covers popup, side panel, options
   * and the context menu.
   *
   * When `[analytics]` is not configured it is a no-op (enabled = false) and
   * sends nothing, so tests and development builds never call Google.
   */
  const analytics = createAnalytics(chrome, {
    getPlan: async () => ((await license.isPro()) ? 'pro' : 'free'),
  });
  const isolation = createIsolation({
    chrome,
    store,
    sessions,
    sessionForTabId: (tabId) => sessionForTabId(tabId),
    listTempTabs: () => listTempTabs(),
    listUaTabs: () => listUaTabs(),
    listBlockedTabs: () => listBlockedTabs(),
    notifyTab: (tabId, message) => {
      if (!chrome.tabs || !chrome.tabs.sendMessage) return;
      try {
        const p = chrome.tabs.sendMessage(tabId, message);
        if (p && p.catch) p.catch(() => {});
      } catch {
        /* tab 可能已经关了 */
      }
    },
  });

  /** domain -> policy 的内存缓存（写策略时同步更新，避免每次事件读盘） */
  const policyCache = new Map();
  /** 当前自定义容器标签页，用于 webRequest 监听快速过滤，避免每个响应都查 tabmap。 */
  const tempTabIds = new Set();
  /**
   * windowId -> last active tab id.
   *
   * The moment Cmd+T is pressed, the new tab already has focus. By the time
   * `onCreated` asks "which tab was the user looking at", the answer is the
   * new tab itself. So the previous tab has to be recorded on `onActivated`.
   */
  const lastActiveTab = new Map();

  /* ------------------------------------------------------------------ 策略 */

  async function getDefaults() {
    const stored = await store.get(KEYS.defaults, null);
    return normalizePolicy({ ...DEFAULT_POLICY, ...(stored || {}) });
  }

  async function getSettings() {
    const stored = await store.get(KEYS.settings, null);
    return { ...DEFAULT_SETTINGS, ...(stored && typeof stored === 'object' ? stored : {}) };
  }

  async function setSettings(patch = {}) {
    const next = { ...(await getSettings()), ...patch };
    next.autoGroup = !!next.autoGroup;
    next.sessionMode = ['auto', 'isolated', 'normal'].includes(next.sessionMode)
      ? next.sessionMode
      : 'auto';
    next.tempNewWindow = !!next.tempNewWindow;
    next.nearTab = !!next.nearTab;
    // 默认是"开"：只有显式传 false 才算关掉
    next.proxyFreeze = next.proxyFreeze !== false;
    // 默认是"关"：只有显式传 true 才算打开
    next.freezeInactive = next.freezeInactive === true;
    next.theme = ['auto', 'light', 'dark'].includes(next.theme) ? next.theme : 'auto';
    // 只认这两档；别的值（含老版本没有这个字段）一律回到"每次问"
    next.importConflict = ['skip', 'overwrite'].includes(next.importConflict)
      ? next.importConflict
      : '';
    await store.set(KEYS.settings, next);
    return next;
  }

  async function readPolicy(domain) {
    if (policyCache.has(domain)) return policyCache.get(domain);
    const stored = await store.get(KEYS.policy(domain), null);
    const pol = stored ? normalizePolicy(stored) : null;
    policyCache.set(domain, pol);
    return pol;
  }

  async function setPolicy(domain, patch = {}) {
    const cur = (await readPolicy(domain)) || makePolicy(domain);
    const next = normalizePolicy({ ...cur, ...patch, domain, updatedAt: Date.now() });
    await store.set(KEYS.policy(domain), next);
    policyCache.set(domain, next);
    await indexDomain(domain);
    return next;
  }

  /**
   * Register a domain in the `domains` index. Register only, do not create a
   * policy.
   *
   * The snapshot list in settings iterates this index (see allProfiles), so an
   * imported snapshot that is not registered exists in storage but is
   * invisible in the UI, and the user thinks the import failed. Not creating
   * a policy is deliberate: a policy means "this domain is managed and cleared
   * when tabs close", while an import only puts accounts into the store.
   */
  async function indexDomain(domain) {
    const index = new Set((await store.get(KEYS.domains, [])) || []);
    if (index.has(domain)) return;
    index.add(domain);
    await store.set(KEYS.domains, [...index]);
  }

  async function ensurePolicy(domain) {
    const pol = await readPolicy(domain);
    if (pol) return pol;
    return setPolicy(domain, {});
  }

  /**
   * Stop managing a domain: remove the policy and origin records, keep the
   * domains index so snapshots can still be listed and exported. Otherwise
   * they become orphan data.
   */
  async function removePolicy(domain) {
    await store.del(KEYS.policy(domain));
    await store.del(KEYS.origins(domain));
    policyCache.set(domain, null);
  }

  async function listPolicies() {
    const index = (await store.get(KEYS.domains, [])) || [];
    const out = [];
    for (const d of index) {
      const pol = await readPolicy(d);
      const snaps = await vault.list(d);
      // 没有策略但有快照的域也列出来（停用状态），否则快照不可见
      if (!pol && !snaps.length) continue;
      out.push({ domain: d, policy: pol, snapshots: snaps.length, profiles: snaps.length });
    }
    return out.sort((a, b) => a.domain.localeCompare(b.domain));
  }

  /* ------------------------------------------------- 授权 / 限额 / 备份 */

  /**
   * PRO feature gate.
   *
   * The UI blocks first (shows the upgrade prompt instead of sending a message
   * that fails), but the background must block too. A restriction that exists
   * only in the UI is a hint, not a restriction.
   *
   * The error carries `code: 'PRO'` so the UI can show the upgrade prompt
   * instead of a plain error toast.
   */
  async function requirePro() {
    if (await license.isPro()) return;
    const err = new Error(t('err.proOnly'));
    err.code = 'PRO';
    throw err;
  }

  /** 免费档的条数上限（0 = 不限）。 */
  async function limitOf(kind) {
    const lim = await license.limits();
    return Number(lim && lim[kind]) || 0;
  }

  /**
   * Whether a new container may be created.
   *
   * Only new containers are blocked; existing ones are never removed. After a
   * downgrade (refund or expiry), the 5 containers a user already has must
   * stay as they are. They are the user's data, not collateral.
   */
  async function assertCanAddContainer() {
    const max = await limitOf('containers');
    if (!max) return;
    const list = await sessions.list();
    const custom = list.filter((s) => s.id !== NORMAL_SESSION_ID).length;
    if (custom >= max) throw new Error(t('err.freeContainer', { n: max }));
  }

  /** 还能不能在这个容器里再存一条快照（按容器分别算）。 */
  async function assertCanAddSnapshot(domain, session) {
    const max = await limitOf('snapshots');
    if (!max) return;
    const owner = session ? session.id : NORMAL_SESSION_ID;
    const list = await vault.list(domain, { owner });
    if (list.length >= max) throw new Error(t('err.freeSnapshot', { n: max }));
  }

  /** 还能不能再加一条出口代理（整个库一起算）。 */
  async function assertCanAddProxy() {
    const max = await limitOf('proxies');
    if (!max) return;
    const list = await proxy.list();
    if (list.length >= max) throw new Error(t('err.freeProxy', { n: max }));
  }

  /* ---- 评价提示（啊哈时刻） ---- */

  /** 「以后再说」之后多久再问一次。 */
  const REVIEW_SNOOZE_MS = 30 * 24 * 3600 * 1000;

  async function readReview() {
    const st = await store.get(KEYS.review, null);
    return st && typeof st === 'object' ? st : {};
  }

  /**
   * Record an "aha moment" and flag the prompt once the condition is met.
   *
   * What counts: saving a second snapshot (there is something to switch
   * between) or switching 3 times (it is actually in use). The first snapshot
   * does not count, because at that point the user cannot know whether the
   * tool is worth it, and asking then earns a bad review.
   *
   * Counting happens only in the background, and the UI reads one `due`
   * boolean. Keeping the decision in one place prevents the popup and the
   * side panel from each prompting once.
   */
  async function noteAha(patch = {}) {
    const st = await readReview();
    if (st.ratedAt) return st; // 已经评过，永不再问
    Object.assign(st, patch);
    if (!st.due) {
      const snoozed = Number(st.snoozedUntil) || 0;
      if (snoozed > Date.now()) return st;
      if ((Number(st.snapshots) || 0) >= 2 || (Number(st.switches) || 0) >= 3) {
        st.due = true;
        st.dueAt = Date.now();
      }
    }
    await store.set(KEYS.review, st);
    return st;
  }

  async function reviewView() {
    const st = await readReview();
    return { due: !!st.due && !st.ratedAt };
  }

  /* ---- 加密备份 ---- */

  function appVersion() {
    try {
      return String((chrome.runtime.getManifest && chrome.runtime.getManifest().version) || '');
    } catch {
      return '';
    }
  }

  /**
   * Pack a complete copy of user data.
   *
   * Included: settings, default policy, containers, proxy library, site
   * policies, all snapshots (cookies and page storage). Excluded: license
   * codes (seats are per device, and copying them spreads one code to every
   * machine), window and tab group ids (state of the last browser session),
   * and anything in session storage (virtual jars, receipts, pending payloads
   * expire when the browser closes).
   *
   * Refused while the snapshot vault is locked: payloads cannot be decrypted,
   * and the export would look successful but be empty.
   */
  async function backupBundle() {
    const vstate = await vault.state();
    if (vstate.protected && vstate.locked) throw new Error(t('bk.locked'));

    const list = await sessions.list();
    const nameOf = new Map(list.map((s) => [s.id, s.name]));
    const domains = (await store.get(KEYS.domains, [])) || [];
    const snapshots = [];
    for (const d of domains) {
      for (const meta of await vault.list(d)) {
        snapshots.push({
          domain: d,
          // owner 是容器 id：导入时先按 id 找，找不到再按名字找（见 importBundle）
          owner: meta.owner || '',
          ownerName: nameOf.get(meta.owner) || '',
          label: meta.label,
          identity: meta.identity || null,
          createdAt: meta.createdAt,
          updatedAt: meta.updatedAt,
          payload: await vault.open(d, meta.id),
        });
      }
    }

    const policies = [];
    for (const d of domains) {
      const pol = await readPolicy(d);
      if (pol) policies.push({ domain: d, policy: pol });
    }

    const proxies = await proxy.list();
    const settings = await getSettings();
    const defaults = await getDefaults();

    return {
      v: 1,
      app: { name: 'CrispLogin', version: appVersion() },
      exportedAt: Date.now(),
      counts: {
        containers: list.filter((s) => s.id !== NORMAL_SESSION_ID).length,
        snapshots: snapshots.length,
        proxies: proxies.length,
      },
      data: { settings, defaults, sessions: list, proxies, policies, snapshots },
    };
  }

  /**
   * Merge a backup into the store.
   *
   * Four deliberate choices:
   *   1. Merge only, never clear: containers and proxies with the same id are
   *      skipped. Snapshots follow `conflict` for duplicate labels (see
   *      writeSnapshots); the default is still "append all", and existing
   *      entries change only when the caller explicitly asks to overwrite or
   *      skip. Restore is not a format, and the user may have saved new
   *      entries since the backup.
   *   2. Window and tab group ids are cleared: they are window ids from
   *      another machine and point at something else here.
   *   3. Free tier limits do not apply: limits block manual creation, while a
   *      restore gives the user their own data back. Blocking it would leave
   *      downgraded users unable to restore.
   *   4. Duplicate checks happen before writing: the caller first gets the
   *      duplicate list from `plan`, asks the user, then writes.
   */
  async function importBundle(bundle, { conflict = 'append' } = {}) {
    const data = assertBundle(bundle);
    const vstate = await vault.state();
    if (vstate.protected && vstate.locked) throw new Error(t('bk.locked'));

    if (data.settings && Object.keys(data.settings).length) await setSettings(data.settings);
    if (data.defaults && Object.keys(data.defaults).length) {
      await store.set(KEYS.defaults, normalizePolicy({ ...DEFAULT_POLICY, ...data.defaults }));
    }

    const containers = await sessions.merge(data.sessions);
    const mergedProxies = await proxy.merge(data.proxies);

    for (const row of data.policies) {
      await setPolicy(row.domain, row.policy || {});
    }

    /*
     * Container id -> name: an id in an old backup may no longer exist (new
     * machine, deleted container), so fall back to the name. Only when neither
     * matches does it go to the default container, which is better than an
     * orphan snapshot.
     *
     * The resolver is built after the merge, when newly merged containers are
     * already in the store.
     */
    const ownerOf = await ownerResolver();
    const written = await writeSnapshots(data.snapshots, { ownerOf, mode: conflict });

    /*
     * The value returned to the UI must be a number, not the raw merge
     * result: `sessions.merge` returns a number while `proxy.merge` returns
     * {added, updated}, and putting that into a toast placeholder renders as
     * "[object Object]". Proxies count as every proxy in the backup that is
     * now stored (added + updated).
     */
    return {
      containers,
      proxies: (Number(mergedProxies && mergedProxies.added) || 0)
        + (Number(mergedProxies && mergedProxies.updated) || 0),
      snapshots: written.imported + written.overwritten,
      imported: written.imported,
      overwritten: written.overwritten,
      skipped: written.skipped,
      sites: data.policies.length,
    };
  }

  /* ---- 单条快照：导出 / 导入 ---- */

  /**
   * Export one account (one snapshot).
   *
   * The file format is the backup envelope: same format, same fp, same
   * minimum passphrase length, with a single snapshot inside. The two entry
   * points work with each other's files: a single file imports through
   * "Import data", and a full backup imports through "Import snapshot",
   * without a second format or a second passphrase rule.
   *
   * A passphrase is still required: the file holds the complete session of
   * the account, and a plaintext export would leave cookies in the download
   * folder.
   */
  async function exportSnapshot(domain, id, { sessionId = '', password = '' } = {}) {
    const vstate = await vault.state();
    if (vstate.protected && vstate.locked) throw new Error(t('bk.locked'));
    const session = sessionId ? await sessions.get(sessionId) : await defaultSession();
    const owner = session ? session.id : '';
    const meta = (await vault.list(domain, { owner })).find((p) => p.id === id);
    if (!meta) throw new Error(t('err.snapshotMissing'));
    // 归属校验在 vault 里：别的容器的号导不出来，也没有"借来用一下"的路径
    const payload = await vault.open(domain, id, { owner });

    const bundle = {
      v: 1,
      app: { name: 'CrispLogin', version: appVersion() },
      exportedAt: Date.now(),
      counts: { containers: 0, snapshots: 1, proxies: 0 },
      data: {
        settings: {},
        defaults: {},
        sessions: [],
        proxies: [],
        policies: [],
        snapshots: [
          {
            domain,
            owner,
            ownerName: session ? session.name : '',
            label: meta.label,
            identity: meta.identity || null,
            createdAt: meta.createdAt,
            updatedAt: meta.updatedAt,
            payload,
          },
        ],
      },
    };

    try {
      return { file: await encryptBundle(bundle, password), name: meta.label };
    } catch (e) {
      if (e instanceof BackupError) throw backupErrorText(e);
      throw e;
    }
  }

  /**
   * Resolve the owner in a backup to a container on this machine.
   *
   * Order: id, then name, then fallback. An id in an old backup may no longer
   * exist (new machine, deleted container), so fall back to the name. Only
   * when neither matches does it go to the fallback container.
   *
   * `extraSessions` are containers carried by the file itself. Duplicate
   * checks run before the merge, so without them snapshots of new containers
   * in the file would all be treated as the fallback container's, and the
   * same-name check would run in the wrong place.
   */
  async function ownerResolver(extraSessions = [], fallback = NORMAL_SESSION_ID) {
    const list = await sessions.list();
    const byId = new Set(list.map((s) => s.id));
    const byName = new Map(list.map((s) => [s.name, s.id]));
    for (const s of Array.isArray(extraSessions) ? extraSessions : []) {
      const id = String((s && s.id) || '');
      if (!id) continue;
      byId.add(id);
      // 同名容器以**本机已有的**为准：文件里那个 id 在本机不存在时才按名字并过去
      if (s.name && !byName.has(s.name)) byName.set(s.name, id);
    }
    return (row) => {
      if (row.owner && byId.has(row.owner)) return row.owner;
      if (row.ownerName && byName.has(row.ownerName)) return byName.get(row.ownerName);
      return fallback;
    };
  }

  /**
   * Which snapshots in this batch collide with an existing snapshot of the
   * same domain and account label.
   *
   * Compared only within one container: two containers each having a "work"
   * account is not a duplicate. The test uses the two fields the user sees
   * (site and account label), not ids or timestamps. Otherwise importing the
   * same account again would never count as a duplicate and would add an
   * entry every time.
   */
  async function snapshotConflicts(rows, ownerOf) {
    const out = [];
    for (const row of rows) {
      const owner = ownerOf(row);
      const hit = await vault.findByLabel(row.domain, row.label, { owner });
      if (!hit) continue;
      out.push({
        domain: row.domain,
        label: hit.label,
        owner,
        ownerName: row.ownerName || '',
        existing: hit.id,
      });
    }
    return out;
  }

  /**
   * Write a batch of snapshots. `mode` decides what happens on a duplicate
   * label:
   *
   *   append    ignore labels and add all (old behavior, used only when the
   *             caller does not check duplicates)
   *   skip      keep the stored snapshot, skip the one in the file
   *   overwrite replace the payload with the file's, keeping the same id
   *
   * Overwrite must go through `vault.update`: a new id breaks the active and
   * lastProfile pointers, and the UI would show the imported account as not
   * in use.
   */
  async function writeSnapshots(rows, { ownerOf, mode = 'append' } = {}) {
    let imported = 0;
    let overwritten = 0;
    let skipped = 0;
    for (const row of rows) {
      const owner = ownerOf(row);
      const hit = mode === 'append' ? null : await vault.findByLabel(row.domain, row.label, { owner });
      if (hit) {
        if (mode !== 'overwrite') {
          skipped++;
          continue;
        }
        await vault.update(row.domain, hit.id, {
          payload: row.payload,
          identity: row.identity || null,
          owner,
        });
        await indexDomain(row.domain);
        overwritten++;
        continue;
      }
      await vault.save(row.domain, {
        label: row.label,
        payload: row.payload,
        identity: row.identity || null,
        owner,
      });
      await indexDomain(row.domain);
      imported++;
    }
    return { imported, overwritten, skipped };
  }

  /**
   * Read a backup file (decrypt and validate shape). Failures are translated
   * to plain messages before being thrown.
   *
   * Shared by export, import and single-snapshot import. A BackupError
   * message is its code (`passShort` / `foreign`), and without translation
   * those identifiers appear verbatim in the toast.
   */
  async function readBackupFile(file, password) {
    try {
      const bundle = await decryptBundle(file, password);
      return { bundle, data: assertBundle(bundle) };
    } catch (e) {
      if (e instanceof BackupError) throw backupErrorText(e);
      throw e;
    }
  }

  /**
   * Translate BackupError codes to messages. Export and import share this
   * table.
   *
   * The message of a BackupError is the code itself (`'passShort'`), because
   * it lives in `shared/backup.js`, which has no `t()`; only the background
   * knows the UI language. So translation must happen before the error reaches
   * the page. One missed spot and the toast shows `passShort`, which is
   * especially confusing in a Chinese UI.
   *
   * Previously only the import half was translated: a short passphrase on
   * import said "at least 8 characters", while the same condition on export
   * showed `passShort`. One code with two faces, because the logic was copied
   * twice.
   */
  function backupErrorText(e) {
    const map = {
      foreign: t('bk.foreign'),
      version: t('bk.foreign'),
      pass: t('bk.wrongPass'),
      passShort: t('bk.passShort'),
    };
    const err = new Error(map[e.code] || t('bk.wrongPass'));
    err.code = e.code;
    return err;
  }

  /* -------------------------------------------------------------- 作用域 */

  async function knownOrigins(domain) {
    const list = await store.get(KEYS.origins(domain), []);
    return Array.isArray(list) ? list : [];
  }

  /** 记录真实导航中出现的精确 origin（含端口）。只对已托管的域记录。 */
  async function addOrigin(domain, origin) {
    if (!origin) return;
    try {
      const u = new URL(origin);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
      if (!hostMatches(u.hostname, domain)) return;
    } catch {
      return;
    }
    const list = await knownOrigins(domain);
    if (list.includes(origin) || list.length >= 200) return;
    list.push(origin);
    await store.set(KEYS.origins(domain), list);
  }

  /** 该域已知的全部 host：origin 记录 + cookie 的 domain + 当前打开的标签页。 */
  async function hostSet(domain, extraTabs = [], extraOrigins = [], cookieStoreId = '') {
    const set = new Set([domain]);
    const addHost = (h) => {
      if (h && hostMatches(h, domain)) set.add(h);
    };

    for (const o of await knownOrigins(domain)) {
      try {
        addHost(new URL(o).hostname.toLowerCase());
      } catch {
        /* ignore */
      }
    }
    for (const o of extraOrigins) {
      try {
        addHost(new URL(o).hostname.toLowerCase());
      } catch {
        /* ignore */
      }
    }
    try {
      for (const c of await cookies.list(domain, { storeId: cookieStoreId || undefined })) {
        addHost(String(c.domain || '').replace(/^\./, '').toLowerCase());
      }
    } catch {
      /* ignore */
    }
    for (const t of extraTabs) addHost(hostOf(t.url || ''));

    return [...set];
  }

  /** 该域会被清理的全部 origin（含精确端口）。 */
  async function scopeFor(domain, extraTabs = [], extraOrigins = [], cookieStoreId = '') {
    const hosts = await hostSet(domain, extraTabs, extraOrigins, cookieStoreId);
    const exact = [...(await knownOrigins(domain)), ...extraOrigins];
    return { hosts, origins: originsFor(domain, hosts, exact) };
  }

  /* ------------------------------------------------------------- 容器基础 */

  /**
   * Custom container capability.
   *
   * This does not check `chrome.extension.isAllowedIncognitoAccess` and does
   * not create incognito windows: custom containers use tabs in a normal
   * window with a DNR virtual environment. A normal window can always be
   * created, so the capability is always true; if creating a separate window
   * fails, createSession falls back to the default container.
   */
  async function isolatedAllowed() {
    return true;
  }

  /**
   * The real cookie store used by the default container.
   *
   * Custom container cookies live in the virtual jar in isolation.js and do
   * not read this store. The default store ("0") is kept for the default
   * container and some shared scope calculations.
   */
  async function cookieStoreFor(session) {
    return NORMAL_STORE_ID;
  }

  function isIsolated(session) {
    return !!(session && session.mode === 'isolated');
  }

  /** 统一读 cookie：默认容器走真实 store，自定义容器走 DNR 虚拟 jar。 */
  async function sessionCookieList(session, domain) {
    if (isIsolated(session)) return isolation.list(session, domain);
    return cookies.list(domain, { storeId: await cookieStoreFor(session) });
  }

  async function sessionCookiePayload(session, domain) {
    const list = await sessionCookieList(session, domain);
    return isIsolated(session) ? list.map((c) => ({ ...c })) : cookies.serialize(list);
  }

  function storageCacheKey(session) {
    return isIsolated(session) ? `iso:${session.id}` : NORMAL_STORE_ID;
  }

  /**
   * When a window closes the page is already gone, so the MAIN-world shim
   * cannot run on the spot. Record the origin and old prefix here, and the
   * shim clears it the next time that origin loads.
   */
  async function addPendingStorageCleanup(session, origins) {
    if (!isIsolated(session)) return;
    const prefix = storagePrefix(session);
    const shadow = shadowKey(session);
    const pending = (await store.sessionGet(KEYS.storageCleanup, {})) || {};
    let changed = false;
    for (const raw of origins || []) {
      const origin = originOf(raw || '');
      if (!origin) continue;
      const list = Array.isArray(pending[origin]) ? pending[origin] : [];
      if (!list.some((x) => x && x.prefix === prefix)) {
        list.push({ prefix, shadow, sessionId: session.id, ts: Date.now() });
        pending[origin] = list.slice(-8);
        changed = true;
      }
    }
    if (changed) await store.sessionSet(KEYS.storageCleanup, pending);
  }

  async function dropPendingStorageCleanup(session, origins) {
    if (!isIsolated(session)) return;
    const prefix = storagePrefix(session);
    const pending = (await store.sessionGet(KEYS.storageCleanup, {})) || {};
    let changed = false;
    for (const raw of origins || []) {
      const origin = originOf(raw || '');
      if (!origin || !Array.isArray(pending[origin])) continue;
      const next = pending[origin].filter((x) => x && x.prefix !== prefix);
      if (next.length) pending[origin] = next;
      else delete pending[origin];
      changed = true;
    }
    if (changed) await store.sessionSet(KEYS.storageCleanup, pending);
  }

  async function takePendingStorageCleanup(origin) {
    const key = originOf(origin || '');
    if (!key) return [];
    const pending = (await store.sessionGet(KEYS.storageCleanup, {})) || {};
    const list = Array.isArray(pending[key]) ? pending[key] : [];
    if (!list.length) return [];
    delete pending[key];
    await store.sessionSet(KEYS.storageCleanup, pending);
    return list;
  }

  async function applySessionCookies(session, serialized) {
    if (!isIsolated(session)) {
      return cookies.apply(serialized || [], { storeId: await cookieStoreFor(session) });
    }
    let ok = 0;
    let skipped = 0;
    const now = Date.now() / 1000;
    for (const c of serialized || []) {
      if (Number.isFinite(c.expirationDate) && c.expirationDate <= now) {
        skipped++;
        continue;
      }
      const saved = await isolation.upsert(session, c);
      if (saved) ok++;
      else skipped++;
    }
    return { ok, skipped };
  }

  /* --------------------------------------------------------------- 代理 */

  /**
   * The egress proxy of this container (null = direct, not controlled).
   *
   * When the referenced entry was deleted, treat it as direct and clear the
   * pointer. Otherwise the UI keeps showing a proxy name that no longer
   * exists and clicks do nothing. Same rule as snapshot pointers: check
   * before writing, and treat a failed check as absent.
   */
  async function proxyForSession(session) {
    if (!session || !session.proxyId) return null;
    const hit = await proxy.get(session.proxyId);
    if (hit) return hit;
    await sessions.update(session.id, { proxyId: '' });
    session.proxyId = '';
    return null;
  }

  /** 给界面看的代理摘要；凭据不出后台。 */
  function proxySummary(entry) {
    if (!entry) return null;
    return {
      id: entry.id,
      name: entry.name,
      // 'fixed' is one egress, 'pac' is a script. The UI uses it to decide how
      // to render the row; do not guess from an empty scheme, because PAC
      // entries have an empty scheme anyway.
      kind: entry.kind || 'fixed',
      scheme: entry.scheme,
      address: proxyAddress(entry),
      auth: !!entry.username,
      // 有没有密码单独说，密码本身不下发 —— 编辑时留空表示"不改"
      hasPassword: !!entry.password,
    };
  }

  /** 代理库 + 每条被哪些容器用着 + 此刻真正生效的是哪条。 */
  async function proxyPayload() {
    // Ask Chrome again who controls the proxy: a service worker wakes with
    // empty memory, and answering from a stale cache would report "taken over
    // by another extension" as "active".
    const state = await proxy.refresh();
    const settings = await getSettings();
    const entries = await proxy.list();
    const usedBy = new Map();
    for (const s of await sessions.list()) {
      if (!s.proxyId) continue;
      if (!usedBy.has(s.proxyId)) usedBy.set(s.proxyId, []);
      usedBy.get(s.proxyId).push({ id: s.id, name: s.name, mode: s.mode });
    }
    return {
      list: entries.map((p) => ({
        ...proxySummary(p),
        // The edit form in settings needs the entry filled back in: host,
        // port, username and bypass list. Miss one and editing silently
        // clears that field; saving then either fails with "host is required"
        // or drops the authentication. The password is still not sent (a
        // hasPassword flag is enough), and empty means no change.
        host: p.host,
        port: p.port,
        username: p.username,
        bypass: p.bypass,
        // Needed to fill the form for a PAC entry: the script URL is sent,
        // the script content is not (it can be hundreds of KB), only the byte
        // count so the UI can say "saved local script, 12 KB". Empty means no
        // change.
        pacMode: p.pacMode,
        pacUrl: p.pacUrl,
        pacBytes: p.pacData ? p.pacData.length : 0,
        // label 必须从**原始条目**算：摘要里没有 host / port，算出来会是个空地址
        label: proxyLabel(p),
        usedBy: usedBy.get(p.id) || [],
      })),
      state,
      // 「离开容器时断网」的状态：界面据此说清"此刻有几个标签页被暂停"
      freeze: {
        on: settings.proxyFreeze !== false,
        tabs: freezeInfo.tabs,
        sessions: freezeInfo.sessions,
      },
    };
  }

  /** 把某个容器的代理写进 Chrome（Chrome 只有一份设置，所以这是一次全局写）。 */
  async function applyProxyForSession(session) {
    return proxy.apply(await proxyForSession(session));
  }

  /**
   * Changing the egress is a single global action (Chrome has one proxy
   * setting), so only one may run at a time.
   *
   * On a container switch two paths arrive together: the `.then` of
   * `activateSession` and the `enqueue` from `onActivated`. Both read "who
   * should be blocked now", and `lastFreezeSig` / `freezeOverride` are shared
   * memory. Interleaving lets B clear the union A just set, and what lands in
   * Chrome is neither the union nor the settled value. Serializing costs a
   * few tens of milliseconds of queueing.
   */
  let exitChain = Promise.resolve();

  function applyExitForSession(session) {
    const run = exitChain.then(() => applyExitForSessionInner(session));
    exitChain = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  /**
   * Change the egress and recompute the freeze. These must happen together,
   * and the order matters:
   *
   * 1. Block the old union new set first (fail-closed): the container left
   *    cannot use the network, and the container entered is still blocked.
   * 2. Then change the egress: at that moment no container can send a new
   *    request, so nothing leaks through the new egress.
   * 3. Finally settle on the new set: unblock the container entered.
   *
   * The reverse order (change egress first) leaves a window where the egress
   * is already B while the block rules are not in effect, and requests from
   * the container left leave through B, which is the leak being prevented.
   * Blocking first costs the entering container one more DNR write. One failed
   * request is better than a leak.
   */
  async function applyExitForSessionInner(session) {
    // Pass the session explicitly instead of asking for the active tab:
    // switching containers often switches windows, and lastFocusedWindow lags
    // by one tick, so the answer may still be the previous container. That
    // would count the side being left as the side in use.
    await syncNetworkFreeze({ keepPrevious: true, activeSession: session });
    const result = await applyProxyForSession(session);
    await syncNetworkFreeze({ activeSession: session });
    return result;
  }

  async function activeSessionForWindow(windowId = 0) {
    try {
      const query = windowId
        ? { active: true, windowId }
        : { active: true, lastFocusedWindow: true };
      const [tab] = (await chrome.tabs.query(query)) || [];
      return await sessionForTab(tab || null);
    } catch {
      return null;
    }
  }

  /**
   * Active tab following. This is how "one proxy per container" is
   * implemented here.
   *
   * chrome.proxy is one setting for the whole profile, and a PAC script gets
   * no tabId, so there is no native per-tab proxy. The rule is simple: the
   * active tab's container decides the egress. Tab switches, container
   * switches, new tabs and window focus changes recompute it, and writing the
   * same proxy again is skipped, so connections are not interrupted.
   *
   * The cost is documented in the README: requests from background tabs use
   * the active tab's egress.
   */
  async function syncProxyForActiveTab(windowId = 0) {
    if (!proxy.supported()) return null;
    const session = await activeSessionForWindow(windowId);
    return applyExitForSession(session);
  }

  /**
   * The egress id of a container: '' means direct.
   *
   * Compared by proxy entry id, not host:port: two entries pointing at the
   * same address count as different egresses and cause one extra freeze.
   * Better to freeze once more than to bet on two entries being the same.
   */
  function exitKeyOf(session) {
    return (session && session.proxyId) || '';
  }

  /**
   * Tabs that should be blocked now: tabs of containers whose egress differs
   * from the active egress.
   *
   * `activeSession` is the container the egress was just switched to. When
   * omitted, Chrome is asked. During a switch it must be passed explicitly:
   * lastFocusedWindow lags by one tick and may still return the previous
   * container, which computes the blocked and unblocked sets backwards.
   *
   * Why not "all background tabs": containers with the same egress never leak
   * when switching (sharing one proxy is common), and blocking them is pure
   * noise.
   * Why not "all containers with a proxy": that covers one direction only.
   * With "active container proxied, background container direct", background
   * requests leave through the proxy, which is the same leak in the other
   * direction. That case is costly (the default container loses network too)
   * and is controlled by `freezeInactive`.
   */
  async function blockedTabInfo(activeSession = undefined) {
    const settings = await getSettings();
    if (settings.proxyFreeze === false) return [];

    const active = activeSession === undefined ? await activeSessionForWindow(0) : activeSession;
    const activeExit = exitKeyOf(active);

    let all = [];
    try {
      all = (await chrome.tabs.query({})) || [];
    } catch {
      return [];
    }

    // Read once and share across tabs: this code sits between "egress
    // changed" and "block rules active", and one storage read per tab would
    // stretch the leak window by an order of magnitude.
    const pre = { list: await sessions.list(), map: await readTabMap() };

    const out = [];
    for (const tab of all) {
      const tabId = Number(tab && tab.id);
      if (!Number.isFinite(tabId) || tabId <= 0) continue;
      const session = resolveSessionForTab(tab, pre);
      if (!session) continue;
      const exit = exitKeyOf(session);
      // Same egress means no need to interfere. The active container always
      // matches this rule (its egress is activeExit), so there is no separate
      // "do not block yourself" check. Double guards like that tend to lose
      // one side and leave the illusion of two layers.
      if (exit === activeExit) continue;
      // 没配代理的容器：默认不断（会波及默认容器），"全冻结"档才断
      if (!exit && settings.freezeInactive !== true) continue;
      out.push({ tabId, sessionId: session.id, name: session.name || '' });
    }
    return out;
  }

  /**
   * Temporary block set during a transition (the old union new set while
   * changing egress).
   *
   * `isolation.buildRules()` reads only this callback, so the transition can
   * only enter through here. It must be reset to `null` when settled, or
   * "compute from the active container" stops working.
   */
  let freezeOverride = null;
  /**
   * The container this sync treats as active (`undefined` = ask Chrome).
   *
   * Paired with `freezeOverride`: both syncs during an egress change must
   * compute for the target container instead of each asking Chrome, because
   * the two answers may differ.
   */
  let freezeActive = undefined;

  async function listBlockedTabs() {
    if (freezeOverride) return freezeOverride;
    return (await blockedTabInfo(freezeActive)).map((x) => x.tabId);
  }

  /** 上一次写进 DNR 的冻结集合（null = 还没算过）。 */
  let lastFreezeSig = null;
  /** 给界面看的快照：此刻断了几个标签页、涉及哪些容器。 */
  let freezeInfo = { tabs: 0, sessions: [] };

  /** 上一次的冻结集合（tabId 数组）。 */
  function previousFreezeTabs() {
    if (!lastFreezeSig) return [];
    return lastFreezeSig
      .split(',')
      .map((x) => Number(x))
      .filter((x) => Number.isFinite(x) && x > 0);
  }

  /**
   * Who is actually blocked in Chrome right now.
   *
   * After a service worker restart this record is gone from memory while the
   * rules remain in Chrome. The old set must be recovered before changing
   * egress; otherwise the first switch after a restart unblocks the tabs
   * still blocked, and that moment leaks.
   */
  async function blockedTabsFromChrome() {
    try {
      const rules = await chrome.declarativeNetRequest.getSessionRules();
      const out = new Set();
      for (const rule of rules || []) {
        if (!rule || !rule.action || rule.action.type !== 'block') continue;
        for (const id of (rule.condition && rule.condition.tabIds) || []) {
          const n = Number(id);
          if (Number.isFinite(n) && n > 0) out.add(n);
        }
      }
      return [...out];
    } catch {
      return [];
    }
  }

  /**
   * Rebuild DNR rules only when the frozen set changed.
   *
   * The `null` initial value is deliberate: a restarted service worker has
   * empty memory while Chrome still holds the rules. If '' meant "known
   * empty", the first sync after a restart would skip the rebuild, old block
   * rules would stay, and a container switched back would stay offline.
   *
   * `keepPrevious` is for egress changes: merge the old set in and write
   * again. At the moment of the switch the entering container is not allowed
   * online yet and the leaving one is no longer allowed, so both stay
   * blocked. This is the fail-closed transition (see applyExitForSession).
   */
  async function syncNetworkFreeze({ keepPrevious = false, activeSession = undefined } = {}) {
    const target = activeSession === undefined ? await activeSessionForWindow(0) : activeSession;
    let info = [];
    try {
      info = await blockedTabInfo(target);
    } catch {
      return [];
    }
    freezeInfo = {
      tabs: info.length,
      sessions: [...new Set(info.map((x) => x.name).filter(Boolean))],
    };

    let ids = info.map((x) => x.tabId);
    if (keepPrevious) {
      const prev = lastFreezeSig === null ? await blockedTabsFromChrome() : previousFreezeTabs();
      ids = [...new Set([...prev, ...ids])];
    }
    ids.sort((a, b) => a - b);

    const sig = ids.join(',');
    if (lastFreezeSig !== null && sig === lastFreezeSig) return ids;
    lastFreezeSig = sig;

    const outerIds = freezeOverride;
    const outerActive = freezeActive;
    if (keepPrevious) freezeOverride = ids;
    freezeActive = target;
    try {
      await isolation.syncRules();
    } catch (e) {
      console.warn('[crisplogin] failed to update freeze rules', e);
    } finally {
      freezeOverride = outerIds;
      freezeActive = outerActive;
    }
    return ids;
  }

  /**
   * Clear page storage under a container namespace in the MAIN world. Must be
   * self-contained. The storage shim exposes window.__crisploginCleanup(entries)
   * and uses native Storage / IDB internally so page proxies do not wrap it.
   */
  function clearIsolatedPageStorage(prefix, shadow) {
    try {
      if (typeof window.__crisploginCleanup === 'function') {
        window.__crisploginCleanup([{ prefix, shadow }]);
      }
    } catch {
      /* 页面可能已经卸载 */
    }
  }

  /**
   * Sync identity marker: `__crisplogin__<token>[;ua=<ua>]`, token may be
   * empty.
   *
   * Only custom containers have a token (the default container uses the real
   * cookie store and needs no isolation), but UA is a container-level setting,
   * so the default container also needs page JS to see the fake identity. When
   * both are absent the result is an empty string, and the caller keeps the
   * URL and window.name clean.
   */
  function syncMarker(session) {
    const token = isIsolated(session) ? isolation.sessionToken(session) : '';
    const ua = uaStringFor(session && session.ua);
    if (!token && !ua) return '';
    return `__crisplogin__${token}${ua ? `;ua=${encodeURIComponent(ua)}` : ''}`;
  }

  /**
   * Strip the sync marker (`#__crisplogin__…`) from a URL.
   *
   * The fragment is added by the extension and removed by the page shim with
   * replaceState, but it stays on the tab URL we read at that moment. Saved
   * as startUrl in a snapshot, it would show up as a token in the "sites in
   * this container" list. Worse, it belongs to one session of one container,
   * and carrying it elsewhere is wrong.
   */
  function stripSessionFragment(url) {
    const raw = String(url || '');
    if (!raw.includes('__crisplogin__')) return raw;
    try {
      const u = new URL(raw);
      let hash = u.hash ? u.hash.slice(1) : '';
      if (!hash.startsWith('__crisplogin__')) return raw;
      const cut = hash.indexOf('&');
      hash = cut >= 0 ? hash.slice(cut + 1) : '';
      u.hash = hash;
      return u.href;
    } catch {
      return raw;
    }
  }

  /** 在页面里设置 window.name 的容器标记；storage shim 在 document_start 读取它。 */
  function seedWindowToken(marker) {
    try {
      window.name = marker;
    } catch (e) {
      /* ignore */
    }
  }

  async function seedTabToken(tabId, session) {
    if (!tabId || !isIsolated(session)) return;
    const marker = syncMarker(session);
    if (!marker) return;
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: seedWindowToken,
        args: [marker],
        world: 'MAIN',
      });
    } catch {
      /* about:blank / 受限页面；桥接脚本还有一次异步兜底 */
    }
  }

  async function seedFrozenTokens(frozen, session) {
    if (!isIsolated(session)) return;
    for (const f of frozen || []) await seedTabToken(f.tabId, session);
  }

  /**
   * Sync identity marker for the first navigation.
   *
   * window.name is the ideal carrier, but Chrome does not always allow
   * scripting.executeScript into about:blank. So the first navigation carries
   * the marker in the URL fragment, the MAIN-world shim reads it synchronously
   * at document_start, then replaceState removes it and writes it back to the
   * native window.name for later navigations.
   *
   * Besides the token the marker carries the UA: a synchronous check like
   * `if (/iPhone/.test(navigator.userAgent))` in <head> cannot wait for an
   * async message, so the fake identity must be in place before page scripts.
   */
  function withSessionFragment(session, url) {
    if (!/^https?:/i.test(url || '')) return url;
    const marker = syncMarker(session);
    if (!marker) return url;
    try {
      const u = new URL(url);
      let existing = u.hash ? u.hash.slice(1) : '';
      if (existing.startsWith('__crisplogin__')) {
        const cut = existing.indexOf('&');
        existing = cut >= 0 ? existing.slice(cut + 1) : '';
      }
      u.hash = `${marker}${existing ? '&' + existing : ''}`;
      return u.href;
    } catch {
      return url;
    }
  }

  async function clearIsolatedTabStorage(openTabs, session) {
    if (!isIsolated(session)) return;
    const prefix = storagePrefix(session);
    const shadow = shadowKey(session);
    for (const t of openTabs || []) {
      if (!/^https?:/i.test(t.url || '')) continue;
      try {
        await chrome.scripting.executeScript({
          target: { tabId: t.id, allFrames: true },
          func: clearIsolatedPageStorage,
          args: [prefix, shadow],
          world: 'MAIN',
        });
      } catch {
        /* 页面可能正在跳转 */
      }
    }
  }

  async function readTabMap() {
    return (await store.sessionGet(KEYS.tabmap, {})) || {};
  }

  async function writeTabMap(map) {
    await store.sessionSet(KEYS.tabmap, map);
  }

  /**
   * DNR rules need only a tabId and a custom container id, not a full tab
   * object.
   *
   * Ownership must use the same resolution as the extension itself
   * (`resolveSessionForTab`), not just the tab record table. When Chrome
   * discards and reopens a tab the tabId changes and the row becomes an
   * orphan. Reading only the table would make the tab belong to no custom
   * container, the cookie injection rules would vanish, the page would load
   * with the real jar, and the real jar's account would mix in.
   *
   * `resolveSessionForTab` also checks the window, opener and tab group,
   * which covers that case.
   */
  async function listTempTabs() {
    const map = await readTabMap();
    const list = await sessions.list();
    const pre = { list, map };
    const out = [];
    for (const t of await tabs.queryAll()) {
      const session = resolveSessionForTab(t, pre);
      if (session && session.mode === 'isolated') {
        out.push({ tabId: t.id, sessionId: session.id });
      }
    }
    return out;
  }

  /**
   * Tabs the UA override applies to: `[{ tabId, ua, hints }]`.
   *
   * Kept apart from listTempTabs: UA is a container-level setting, so the
   * default container uses it too, while the virtual cookie jar only matters
   * for isolated containers. Mixed into one list, someone would eventually
   * add a cookie removal rule to a default container tab.
   *
   * `hints` are the Client Hints (`sec-ch-ua*`) of the same identity and must
   * be delivered with the UA. Changing only user-agent leaves sec-ch-ua
   * inconsistent, and the server sees two different stories.
   */
  async function listUaTabs() {
    const map = await readTabMap();
    const list = await sessions.list();
    const byId = new Map(list.map((s) => [s.id, s]));
    const out = [];
    for (const t of await tabs.queryAll()) {
      const entry = map[t.id];
      const session = byId.get((entry && entry.sessionId) || NORMAL_SESSION_ID);
      const ua = session ? uaStringFor(session.ua) : '';
      if (ua) out.push({ tabId: t.id, ua, hints: secChHeaders(session.ua) });
    }
    return out;
  }

  /**
   * Which container a tab belongs to: tab record, opener, custom container
   * window, tab group, default container.
   *
   * `pre` is the already read `{ list, map }`: freeze checks compute ownership
   * per tab, and without sharing, N tabs mean 2N storage reads. This step sits
   * between "egress changed" and "block rules active", so slower reads widen
   * the leak window.
   */
  function resolveSessionForTab(tab, pre) {
    const list = pre.list;
    const map = pre.map;
    if (!tab) return list.find((s) => s.id === NORMAL_SESSION_ID) || list[0] || null;

    const entry = map[tab.id];
    if (entry && entry.sessionId) {
      const hit = list.find((s) => s.id === entry.sessionId);
      if (hit) return hit;
    }

    // A custom container window is exclusive, so window ownership wins over
    // the opener. Otherwise a new tab chained from a normal window would be
    // pulled back into the default container by its opener.
    if (tab.windowId) {
      const hit = list.find((s) => s.mode === 'isolated' && s.windowId === tab.windowId);
      if (hit) return hit;
    }

    // 默认容器没有独立窗口，新标签页只能靠"谁打开的"来继承归属。
    if (tab.openerTabId) {
      const opener = map[tab.openerTabId];
      if (opener && opener.sessionId) {
        const hit = list.find((s) => s.id === opener.sessionId);
        if (hit) return hit;
      }
    }
    if (Number.isFinite(tab.groupId) && tab.groupId >= 0) {
      const hit = list.find((s) => sessions.allGroups(s).includes(tab.groupId));
      if (hit) return hit;
    }
    return list.find((s) => s.id === NORMAL_SESSION_ID) || list[0] || null;
  }

  async function sessionForTab(tab) {
    return resolveSessionForTab(tab, { list: await sessions.list(), map: await readTabMap() });
  }

  async function sessionForTabId(tabId) {
    try {
      const tab = await chrome.tabs.get(tabId);
      return await sessionForTab(tab);
    } catch {
      return sessions.getDefault();
    }
  }

  async function defaultSession() {
    return sessions.getDefault();
  }

  async function sessionFromMessage(msg = {}, sender = null) {
    if (msg.sessionId) {
      const s = await sessions.get(msg.sessionId);
      if (s) return s;
    }
    const tabId = msg.tabId || (sender && sender.tab && sender.tab.id);
    if (tabId) return sessionForTabId(tabId);
    return defaultSession();
  }

  function tabMatchesSession(tab, entry, session) {
    if (!session) return true;
    if (!tab) return false;
    if (session.mode === 'isolated') {
      if (entry && entry.sessionId === session.id) return true;
      return !!session.windowId && tab.windowId === session.windowId;
    }
    if (entry && entry.sessionId) return entry.sessionId === session.id;
    // 还没被记录的标签页只归默认容器，不能误入用户自建的默认容器
    return session.id === NORMAL_SESSION_ID;
  }

  async function tabsForSession(session, domain = '') {
    const all = domain ? await tabs.listFor(domain) : await tabs.queryAll();
    const map = await readTabMap();
    return (all || []).filter((t) => tabMatchesSession(t, map[t.id], session));
  }

  async function sessionView(session, { currentId = '', tabMap = null } = {}) {
    const map = tabMap || (await readTabMap());
    let tabCount = 0;
    for (const entry of Object.values(map)) {
      if (entry && entry.sessionId === session.id) tabCount++;
    }
    // 只读，不清陈旧指针：视图不该有副作用（清理在 proxyForSession 里做）。
    const proxyEntry = session.proxyId ? await proxy.get(session.proxyId) : null;
    return {
      id: session.id,
      name: session.name,
      mode: session.mode,
      default: !!session.default,
      windowId: session.windowId,
      open: session.mode === 'isolated' ? !!session.windowId || tabCount > 0 : true,
      badge: badgeText(session.name),
      color: session.color,
      startUrls: session.startUrls,
      tabCount,
      current: session.id === currentId,
      groups: Object.values(session.groups || {}),
      /** UA 预设 id（'' = 不修改），界面上那个下拉框直接读它。 */
      ua: session.ua || '',
      /** 代理：`proxyId` 是绑在容器上的出口，'' = 直连。 */
      proxyId: session.proxyId || '',
      proxy: proxySummary(proxyEntry),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  }

  async function listSessionViews(currentId = '') {
    const list = await sessions.list();
    const map = await readTabMap();
    return Promise.all(list.map((s) => sessionView(s, { currentId, tabMap: map })));
  }

  /**
   * Which snapshot this container uses on the domain.
   *
   * Reads only the container's own record. The default container used to fall
   * back to policy.activeProfile, a domain-level pointer shared by everyone,
   * which is the sharing this version removes. Snapshots belong to containers,
   * and so must pointers; otherwise switching in container A changes the UI
   * of container B.
   */
  async function activeSnapshotId(session, domain) {
    return sessions.activeFor(session, domain);
  }

  /**
   * Receipt for "this snapshot's session is actually applied in this
   * container right now".
   *
   * The pointer (`sessions.active`) is only intent: it is persisted and
   * survives a browser restart. The session itself lives in the virtual jar
   * in `chrome.storage.session` and is gone when the browser closes. Stored
   * separately, they produce "UI says in use, page is signed out". The receipt
   * lives and dies with the jar (both in session storage), so it answers the
   * question: was the thing the pointer refers to applied in this browser
   * session?
   *
   * The default container also records it. Its session is in the real store
   * and never gets lost, so the receipt always matches and no re-apply is
   * triggered.
   */
  function appliedKey(session, domain) {
    return `${session.id}|${domain}`;
  }

  async function markApplied(session, domain, id) {
    if (!session || !domain) return;
    const map = (await store.sessionGet(KEYS.appliedSnapshots, {})) || {};
    const key = appliedKey(session, domain);
    if (id) map[key] = id;
    else delete map[key];
    await store.sessionSet(KEYS.appliedSnapshots, map);
  }

  async function appliedSnapshotId(session, domain) {
    if (!session || !domain) return '';
    const map = (await store.sessionGet(KEYS.appliedSnapshots, {})) || {};
    return map[appliedKey(session, domain)] || '';
  }

  async function setActiveSnapshot(session, domain, id) {
    if (!session) return;
    await sessions.setActive(session.id, domain, id);
    // Write the pointer and the receipt together: every caller of this path
    // is a moment when the session matches the snapshot (just applied one, or
    // just saved the current state as one).
    await markApplied(session, domain, id);
    // "Auto snapshot" records which snapshot this container actually applied
    // last. Per container, not per domain: other containers' snapshots are
    // unrelated and must not be picked up.
    if (id) {
      await sessions.setLastProfile(session.id, domain, id);
      // 用户自己又用上了一条快照 → 之前"登出后别自动加载"的禁令解除。
      await sessions.setNoAutoLoad(session.id, domain, false);
    }
  }

  async function clearActiveSnapshot(session, domain) {
    if (!session) return;
    await sessions.setActive(session.id, domain, '');
    await markApplied(session, domain, '');
  }

  /**
   * "The current snapshot of this container on this domain that may be
   * written."
   *
   * The active pointer can go stale: the snapshot was deleted, or a custom
   * container before the upgrade pointed at a shared snapshot that was later
   * moved to the default container. Calling update with it makes the vault
   * reject with "this snapshot does not belong to the current container",
   * and the user saving their own session sees an error that looks like a
   * permission problem.
   *
   * So check "exists and belongs to this container" before writing. If not,
   * treat it as absent and clear the stale pointer, since keeping it would
   * only cause the same error on the next action.
   */
  async function writableActiveId(session, domain) {
    if (!session) return '';
    const id = await activeSnapshotId(session, domain);
    if (!id) return '';
    const mine = await vault.list(domain, { owner: session.id });
    if (mine.some((p) => p.id === id)) return id;
    await clearActiveSnapshot(session, domain);
    return '';
  }

  /**
   * After the user signs out, switches account or clears manually, do not
   * auto-load snapshots for the rest of this container's lifetime.
   *
   * Without this, signing out clears active, while auto snapshot only checks
   * "no snapshot in use yet", so the next page load writes the account just
   * signed out back in. The user sees sign-out having no effect.
   *
   * This applies only to those three user-initiated actions; closing tabs,
   * restoring snapshots and startup cleanup are automatic paths and do not
   * count (there the last account should be picked up). The ban is lifted
   * when the user picks a snapshot (setActiveSnapshot).
   */
  async function markManualLogout(session, domain, reason) {
    if (!session) return;
    if (reason !== 'logout' && reason !== 'switch' && reason !== 'manual') return;
    await sessions.setNoAutoLoad(session.id, domain, true);
  }

  /* ------------------------------------------------------------ 核心：抹除 */

  /**
   * Wipe all local traces of a domain.
   *
   * Order matters: freeze tabs, clear cookies, clear site data, optionally
   * clear cache, clear history, restore tabs. Freezing first stops page JS,
   * otherwise heartbeats write the session back right after the wipe.
   *
   * With an empty sessionId it applies to all tabs; with a container, only
   * tabs of that container are frozen and restored. The default container
   * clears the real cookie store and browsingData; a custom container clears
   * only its virtual jar and namespaced storage and never touches the real
   * jar.
   */
  async function wipeDomain(domain, opts = {}) {
    const {
      purgeCache = false,
      keepTabs = false,
      purgeHistory = true,
      trackPolicy = true,
      reason = 'manual',
      extraOrigins = [],
      sessionId = '',
      recordPending = false,
    } = opts;
    const started = Date.now();

    const session = sessionId ? await sessions.get(sessionId) : null;

    // Custom containers go through the virtual isolation layer and do not
    // touch real cookies or site data. Otherwise they would clear the default
    // container on the same domain.
    if (isIsolated(session)) {
      const storedPolicy = await readPolicy(domain);
      const pol = storedPolicy || makePolicy(domain);
      const allOpenTabs = await tabs.listFor(domain);
      const map = await readTabMap();
      const openTabs = allOpenTabs.filter((t) => tabMatchesSession(t, map[t.id], session));
      const tabOrigins = [...openTabs.map((t) => originOf(t.url || '')), ...extraOrigins].filter(Boolean);
      const { hosts } = await scopeFor(domain, openTabs, tabOrigins, NORMAL_STORE_ID);

      const before = await isolation.list(session, domain);
      await clearIsolatedTabStorage(openTabs, session);
      // A pending cleanup is needed only when the tab or window is already
      // closed. Restoring a snapshot or a manual wipe navigates the same tab
      // back, and a pending cleanup would then delete the data just written
      // on the next load.
      if (recordPending) await addPendingStorageCleanup(session, tabOrigins);
      const frozen = keepTabs ? [] : await tabs.freeze(openTabs);
      await isolation.clearDomain(session, domain);

      const doCache = purgeCache || pol.purgeCache;
      if (doCache) await webdata.clearCache();
      const historyDeleted = purgeHistory ? await history.purge(domain) : 0;

      if (trackPolicy || storedPolicy) {
        await setPolicy(domain, {
          lastWipeAt: Date.now(),
          // intentional is a domain-level "keep on purpose" flag, settled only
          // by the main container. A custom container wiping its own traces
          // must not change it.
          ...(session && !session.default ? {} : { intentional: false }),
        });
      }
      await clearActiveSnapshot(session, domain);
      await markManualLogout(session, domain, reason);

      if (!keepTabs) {
        await seedFrozenTokens(frozen, session);
        await tabs.reopen(frozen, (u) => withSessionFragment(session, u));
      }

      return {
        domain,
        reason,
        cookies: before.length,
        remaining: 0,
        storageOrigins: hosts.length,
        history: historyDeleted,
        cache: !!doCache,
        tabs: frozen.length,
        session: session.id,
        isolated: true,
        ms: Date.now() - started,
      };
    }

    const storeId = session ? await cookieStoreFor(session) : '';

    const storedPolicy = await readPolicy(domain);
    const pol = storedPolicy || makePolicy(domain);
    const allOpenTabs = await tabs.listFor(domain);
    const map = await readTabMap();
    const openTabs = session
      ? allOpenTabs.filter((t) => tabMatchesSession(t, map[t.id], session))
      : allOpenTabs;
    const tabOrigins = [...openTabs.map((t) => originOf(t.url || '')), ...extraOrigins].filter(Boolean);
    const { hosts, origins } = await scopeFor(domain, openTabs, tabOrigins, storeId);

    // 1. 冻结（先记下要回来的地址）
    const frozen = keepTabs ? [] : await tabs.freeze(openTabs);

    // 2. Cookies: count first, because they cannot be counted after clearing.
    //    With a container, count only the default store; without one, keep
    //    the old behavior and walk all stores.
    const cookieStoreFilter = session ? NORMAL_STORE_ID : undefined;
    const before = await cookies.list(domain, { storeId: cookieStoreFilter });
    await cookies.purgeByOrigin(origins);

    // 3. 兜底：万一还有残留（分区 cookie / 时序），逐个补刀
    let remaining = await cookies.list(domain, { storeId: cookieStoreFilter });
    if (remaining.length) {
      await cookies.removeEach(remaining);
      remaining = await cookies.list(domain, { storeId: cookieStoreFilter });
    }

    // 4. 站点数据（localStorage / IndexedDB / CacheStorage / SW / FS）
    await webdata.clearStorage(origins);

    // 5. HTTP 缓存（全浏览器范围，显式开启才做）
    const doCache = purgeCache || pol.purgeCache;
    if (doCache) await webdata.clearCache();

    // 6. 历史（browsingData 的 origins 不支持 history，只能逐条删）
    const historyDeleted = purgeHistory ? await history.purge(domain) : 0;

    // 7. 标记为"当前不持有任何容器"
    if (trackPolicy || storedPolicy) {
      await setPolicy(domain, {
        lastWipeAt: Date.now(),
        ...(session && !session.default ? {} : { intentional: false }),
      });
    }
    if (session) await clearActiveSnapshot(session, domain);
    else await sessions.clearActiveEverywhere(domain);
    await markManualLogout(session, domain, reason);

    // 8. 回填标签页（此时 cookie 已空，站点会认为你是新访客）
    if (!keepTabs) await tabs.reopen(frozen);

    return {
      domain,
      reason,
      cookies: before.length,
      remaining: remaining.length,
      storageOrigins: hosts.length,
      history: historyDeleted,
      cache: !!doCache,
      tabs: frozen.length,
      session: session ? session.id : '',
      ms: Date.now() - started,
    };
  }

  /* ------------------------------------------------------------ 核心：存档 */

  /**
   * Read the current session. Prefer live tabs; when the tab is already
   * closed (auto save on tab close), use the most recently read cache.
   */
  async function capturePayload(domain, { allowCache = false, sessionId = '' } = {}) {
    const session = sessionId ? await sessions.get(sessionId) : await defaultSession();
    const storeId = session ? await cookieStoreFor(session) : '';
    const cacheKey = session ? storageCacheKey(session) : '';
    const isolated = isIsolated(session);
    const map = await readTabMap();
    const allOpenTabs = await tabs.listFor(domain);
    const openTabs = session
      ? allOpenTabs.filter((t) => tabMatchesSession(t, map[t.id], session))
      : allOpenTabs;
    const origins = {};

    for (const t of openTabs) {
      if (!/^https?:/i.test(t.url || '')) continue;
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId: t.id },
          func: collectStorage,
          ...(isolated ? { world: 'MAIN' } : {}),
        });
        const r = results && results[0] && results[0].result;
        if (r && r.origin) {
          origins[r.origin] = { localStorage: r.localStorage, sessionStorage: r.sessionStorage };
        }
      } catch {
        /* 页面还没加载完 / 被策略阻止，跳过该标签页 */
      }
    }

    if (allowCache) {
      const cache = (await store.sessionGet(KEYS.storageCache, {})) || {};
      for (const [key, data] of Object.entries(cache)) {
        // 缓存键可能是 `storeId|origin`（新）或 `origin`（旧）
        const origin = key.includes('|') ? key.slice(key.indexOf('|') + 1) : key;
        try {
          if (!hostMatches(new URL(origin).hostname, domain)) continue;
        } catch {
          continue;
        }
        const prefix = key.includes('|') ? key.slice(0, key.indexOf('|')) : '';
        if (cacheKey && prefix && prefix !== cacheKey) continue;
        if (!cacheKey && prefix && prefix !== storeId) continue;
        if (!origins[origin] && data && data.localStorage) {
          origins[origin] = {
            localStorage: data.localStorage,
            sessionStorage: data.sessionStorage || {},
          };
        }
      }
    }

    return {
      openTabs,
      origins,
      cookieList: await sessionCookiePayload(session, domain || ''),
    };
  }

  /**
   * Save a snapshot.
   *
   * A snapshot is stored under the current container (owner). Duplicate
   * labels and numbering look only at this container's own list. How many
   * snapshots other containers have and what they are called is unrelated.
   *
   * @param {string} profileId when given, refresh that snapshot in place
   *   (used to save the old account before switching); otherwise create one
   */
  async function snapshotDomain(domain, label, opts = {}) {
    const { profileId = '', allowCache = false, sessionId = '', forceNew = false } = opts;
    const session = sessionId ? await sessions.get(sessionId) : await defaultSession();
    const owner = session ? session.id : '';
    // Saving a snapshot means "I want this extension to manage this domain",
    // so create the policy as well. Without it, closing tabs has no policy to
    // follow and the saved account stays in the browser as unmanaged.
    await ensurePolicy(domain);
    const openTabs = await tabsForSession(session, domain);
    if (!openTabs.length && !allowCache) {
      throw new Error(t('err.needTabForStorage'));
    }

    const { origins, cookieList } = await capturePayload(domain, {
      allowCache,
      sessionId: session ? session.id : '',
    });
    const identity = guessIdentity(origins);
    const hasIdentity = !!(identity.email || identity.name);

    const payload = {
      v: 2,
      domain,
      createdAt: Date.now(),
      sessionMode: session ? session.mode : 'normal',
      // 记"从哪一页存的"，但不带扩展自己的同步标记（见 stripSessionFragment）
      startUrl: stripSessionFragment(openTabs[0] ? openTabs[0].url : `https://${domain}/`),
      cookies: cookieList,
      origins,
    };

    if (profileId && !forceNew) {
      // An overwrite is also a "use". If the owner is wrong the vault throws:
      // another container's snapshot cannot be written, and nothing is
      // created instead, which would turn a forbidden write into a silently
      // added snapshot.
      const updated = await vault.update(domain, profileId, {
        payload,
        identity: hasIdentity ? identity : null,
        // 没给名字（切号前存回旧号）时只刷新内容，别把用户起的名字洗成"未命名"
        label: label || undefined,
        owner,
      });
      if (updated) {
        await setActiveSnapshot(session, domain, profileId);
        return updated;
      }
      // 快照已被删除 → 退化成新建
    }

    /*
     * Free tier: at most 3 snapshots per container.
     *
     * Enforced on creation, not on overwrite. An overwrite means the same
     * account signed in again, and refusing to save the latest state because
     * 3 snapshots exist would lock the user to an old snapshot.
     */
    await assertCanAddSnapshot(domain, session);

    const existing = await vault.list(domain, { owner });
    const finalLabel =
      label || defaultSnapshotName(existing.map((s) => s.label), uiLocale());
    const created = await vault.save(domain, {
      label: finalLabel,
      payload,
      identity: hasIdentity ? identity : null,
      owner,
    });
    await setActiveSnapshot(session, domain, created.id);
    // 第 2 条快照 = "有号可切了"，这就是啊哈时刻（见 noteAha）
    await noteAha({ snapshots: existing.length + 1 }).catch(() => {});
    return created;
  }

  /** 换号 = 先把当前号存回快照，再抹掉（抹完标签页重新加载，落在登录页）。 */
  async function switchAccount(domain, label, { sessionId = '' } = {}) {
    const session = sessionId ? await sessions.get(sessionId) : await defaultSession();
    const active = await writableActiveId(session, domain);
    const snap = await snapshotDomain(domain, label, {
      profileId: active,
      sessionId: session.id,
    });
    const report = await wipeDomain(domain, {
      reason: 'switch',
      sessionId: session.id,
    });
    /*
     * Switch count is the other half of the prompt condition (see noteAha):
     * a second snapshot means there is something to switch between, and 3
     * actual switches mean the tool is in use.
     *
     * Counted only here. Auto resume (maybeAutoSwitch / maybeAutoRestore) does
     * not count: it happens on its own without a user action, and counting it
     * would trigger the prompt early.
     */
    const rv = await readReview();
    await noteAha({ switches: (Number(rv.switches) || 0) + 1 }).catch(() => {});
    return { snapshot: snap, report };
  }

  /**
   * Sign out of a snapshot: optionally save the current session back to the
   * snapshot, then clear the traces in this container. The snapshot itself
   * stays; signing out is not deleting the record.
   */
  async function logoutDomain(domain, { sessionId = '', capture = true } = {}) {
    const session = sessionId ? await sessions.get(sessionId) : await defaultSession();
    const active = await writableActiveId(session, domain);
    let snapshot = null;
    if (capture && active) {
      try {
        snapshot = await snapshotDomain(domain, undefined, {
          profileId: active,
          allowCache: true,
          sessionId: session.id,
        });
      } catch (e) {
        console.warn('[crisplogin] snapshot before logout failed', e);
      }
    }
    const report = await wipeDomain(domain, {
      reason: 'logout',
      sessionId: session.id,
    });
    await clearActiveSnapshot(session, domain);
    return { snapshot, report };
  }

  function uniqueHttpUrls(list) {
    const out = [];
    for (const raw of list || []) {
      const url = String(raw || '');
      if (!/^https?:/i.test(url) || out.includes(url)) continue;
      out.push(url);
    }
    return out.slice(0, 20);
  }

  /* ------------------------------------------------------------ 核心：恢复 */

  async function setPending(origins) {
    const pending = (await store.sessionGet(KEYS.pending, {})) || {};
    for (const [origin, data] of Object.entries(origins || {})) {
      pending[origin] = { ...data, ts: Date.now() };
    }
    await store.sessionSet(KEYS.pending, pending);
  }

  /** 把载荷绑定到具体标签页，避免同一域在多个窗口里抢同一份载荷。 */
  async function setPendingForTabs(tabIds, origins, isolated = false) {
    if (!tabIds || !tabIds.length) return;
    const pending = (await store.sessionGet(KEYS.pending, {})) || {};
    for (const id of tabIds) {
      pending[`tab:${id}`] = { origins: origins || {}, isolated: !!isolated, ts: Date.now() };
    }
    await store.sessionSet(KEYS.pending, pending);
  }

  async function pendingForTab(tabId) {
    if (!tabId) return null;
    const pending = (await store.sessionGet(KEYS.pending, {})) || {};
    const key = `tab:${tabId}`;
    const hit = pending[key];
    if (!hit) return null;
    delete pending[key];
    await store.sessionSet(KEYS.pending, pending);
    return { origins: hit.origins || {}, isolated: !!hit.isolated };
  }

  /**
   * Apply a session (cookies and page storage) to a container and land tabs
   * on it.
   *
   * "Switch to a snapshot" and "bring with state" share this path: save,
   * wipe, apply, bind payload, open page. The two only differ in where the
   * payload comes from (a snapshot in the vault, or the current state of
   * another container). None of the steps can be skipped (a custom container
   * also clears namespaced storage first), so there is one implementation.
   *
   * `url` is for "bring": after applying, that page is opened too.
   */
  async function applyPayloadToSession(session, domain, payload, opts = {}) {
    const { url = '', anchor = null } = opts;
    const origins = payload.origins || {};
    await ensurePolicy(domain);

    const allOpenTabs = await tabs.listFor(domain);
    const map = await readTabMap();
    const openTabs = allOpenTabs.filter((t) => tabMatchesSession(t, map[t.id], session));
    const tabOrigins = openTabs.map((t) => originOf(t.url || '')).filter(Boolean);
    // If the same custom container is restored again, a pending cleanup left
    // by the old window must not delete the namespaced storage just applied.
    await dropPendingStorageCleanup(session, [...tabOrigins, ...Object.keys(origins)]);
    // Freezing changes the URL to about:blank, after which namespaced storage
    // cannot be cleared from the page. So a custom container clears page data
    // before freezing.
    if (isIsolated(session)) await clearIsolatedTabStorage(openTabs, session);
    const frozen = await tabs.freeze(openTabs);

    // 先清干净再灌回去：避免旧容器的残余 cookie 与新快照混在一起
    await wipeDomain(domain, {
      keepTabs: true,
      reason: 'restore',
      purgeHistory: false,
      extraOrigins: tabOrigins,
      sessionId: session.id,
    });

    const applied = await applySessionCookies(session, payload.cookies || []);

    let targetTabIds = frozen.map((f) => f.tabId);

    if (frozen.length) {
      await setPendingForTabs(targetTabIds, origins, isIsolated(session));
      if (!isIsolated(session)) await setPending(origins);
      await seedFrozenTokens(frozen, session);
      await tabs.reopen(frozen, (u) => withSessionFragment(session, u));
    } else {
      // No reusable tab: open a blank page, attach the payload, then navigate,
      // so the content script does not run ahead. This is also a new tab and
      // follows "adjacent tabs": with no source tab it falls back to the
      // active tab.
      const near = anchor || (await nearTabAnchor(0));
      const tab = await openInSession(session, 'about:blank', { active: true, near });
      if (tab) {
        targetTabIds = [tab.id];
        await setPendingForTabs(targetTabIds, origins, isIsolated(session));
        if (!isIsolated(session)) await setPending(origins);
        try {
          // 「带入」指定了这一页就用它，否则退回快照里记的起始地址
          const start = url || payload.startUrl || `https://${domain}/`;
          await chrome.tabs.update(tab.id, { url: withSessionFragment(session, start) });
        } catch {
          /* 标签页可能已被关闭 */
        }
      }
    }

    /**
     * "Bring": when the container already has a tab for this domain, the code
     * above reopens it in place and opens no new tab. But the user clicked
     * "bring this page in", so one more tab is opened here with the same
     * payload, and localStorage is restored into it.
     */
    if (url && frozen.length) {
      const near = anchor || (await nearTabAnchor(0));
      const tab = await openInSession(session, 'about:blank', { active: true, near });
      if (tab) {
        targetTabIds.push(tab.id);
        await setPendingForTabs([tab.id], origins, isIsolated(session));
        try {
          await chrome.tabs.update(tab.id, { url: withSessionFragment(session, url) });
        } catch {
          /* 标签页可能已被关闭 */
        }
      }
    }

    // 打上"有意保留"标记：浏览器启动时不要把它当崩溃残留清掉
    await setPolicy(domain, { intentional: true });

    return {
      domain,
      cookies: applied.ok,
      skipped: applied.skipped,
      origins: Object.keys(origins).length,
      tabs: frozen.length,
      session: session.id,
      // 最后开的那一页：没有标签页可复用、或「带入」额外补的那一页
      tabId: targetTabIds[targetTabIds.length - 1] || 0,
    };
  }

  /**
   * Switch the session of a container on a domain to one snapshot.
   *
   * Ownership is checked in the vault: a snapshot of another container
   * throws, and there is no "borrow it" path.
   */
  async function restoreDomain(domain, id, opts = {}) {
    const { sessionId = '', tabId = '', url = '', anchor = null } = opts;
    const session = sessionId
      ? await sessions.get(sessionId)
      : tabId
        ? await sessionForTabId(tabId)
        : await defaultSession();
    if (!session) throw new Error(t('err.noSession'));

    const payload = await vault.open(domain, id, { owner: session.id });
    const report = await applyPayloadToSession(session, domain, payload, { url, anchor });
    // 灌完才标"使用中"：中途抛错时指针不该动
    await setActiveSnapshot(session, domain, id);
    return report;
  }

  /**
   * Move the current state of a domain in one container to another container
   * ("Bring, with state" in the UI).
   *
   * Difference from a snapshot: nothing is persisted and it belongs to no
   * container. It moves the cookies and page storage as they are right now,
   * so it does not touch the vault (works while locked), and the target
   * container does not show a snapshot as in use, because this state matches
   * no snapshot.
   */
  async function carryState(domain, from, to, opts = {}) {
    if (!from || !to) throw new Error(t('err.noSession'));
    const { url = '', anchor = null } = opts;

    // 先采集再抹：两个默认容器共享同一个真实 store，抹完再采就什么都采不到了
    const { origins, cookieList } = await capturePayload(domain, { sessionId: from.id });
    const payload = {
      v: 2,
      domain,
      createdAt: Date.now(),
      sessionMode: from.mode,
      startUrl: url || `https://${domain}/`,
      cookies: cookieList,
      origins,
    };

    const report = await applyPayloadToSession(to, domain, payload, { url, anchor });
    return { ...report, carriedFrom: from.id };
  }

  /* ------------------------------------------------------------ 快照视图 */

  /**
   * Snapshot list: only this container's own snapshots.
   *
   * Without a container context it returns an empty array rather than all
   * snapshots. Every row in the panel becomes a clickable switch or delete
   * entry, and a loose default would eventually render another container's
   * snapshot as this one's. The settings page uses allProfiles for the full
   * list.
   */
  async function profilesFor(domain, sessionId = '') {
    const session = sessionId ? await sessions.get(sessionId) : await defaultSession();
    if (!session) return [];
    const active = await activeSnapshotId(session, domain);
    const list = await vault.list(domain, { owner: session.id });
    const pol = await readPolicy(domain);

    return list.map((s) => ({
      ...s,
      display: displayName(s),
      active: s.id === active,
      // 设置页里配的域级自动切号目标（打开该域就固定切到这一条）
      autoTarget: !!(pol && pol.autoProfile && pol.autoProfile === s.id),
    }));
  }

  /**
   * The list of account URLs for this container, read by the "Sites" entry on
   * a card.
   *
   * One row is one site and one account this container saved on it. A site
   * with two accounts has two rows: same URL, different snapshot applied on
   * click, so each row carries the snapshot id.
   *
   * Only this container's own snapshots (owner filter). Other containers'
   * accounts do exist on this machine, but that is their session and must
   * not appear in this container's menu. The vault would reject the click
   * anyway.
   *
   * The URL prefers startUrl from the snapshot (the page it was saved from),
   * and falls back to the site root. Old snapshots lack startUrl, so the
   * fallback must stay.
   */
  async function sitesForSession(session) {
    if (!session) return [];
    const index = (await store.get(KEYS.domains, [])) || [];
    const active = session.active || {};
    const out = [];
    for (const domain of index) {
      const mine = await vault.list(domain, { owner: session.id });
      for (const p of mine) {
        out.push({
          domain,
          snapshotId: p.id,
          name: displayName(p),
          // 老快照里可能还带着同步标记，开页前统一摘掉
          url: stripSessionFragment(p.startUrl) || `https://${domain}/`,
          active: active[domain] === p.id,
        });
      }
    }
    // 在用的排前面：点开列表多半是为了回到"上次那个号"
    out.sort((a, b) => Number(b.active) - Number(a.active) || a.domain.localeCompare(b.domain));
    return out;
  }

  /**
   * Open a page of a site in a container, applying the site's snapshot first
   * if one was chosen before.
   *
   * Three cases, with different costs:
   *   1. A snapshot is given and has not been applied yet (receipt does not
   *      match): use restoreDomain, which wipes the current state of the site
   *      in the container, applies the snapshot and opens the page;
   *   2. A snapshot is given and already in effect: open the page;
   *   3. No snapshot (or deleted): open the page as the container is.
   *
   * Otherwise every menu click would wipe the session and apply it again,
   * which is the cost of switching accounts, while the user only wants to
   * open the page.
   */
  async function openSiteInSession(session, { domain, url = '', snapshotId = '', tabId = 0 } = {}) {
    if (!session) throw new Error(t('err.noSession'));
    const d = String(domain || '').trim();
    if (!d) throw new Error(t('err.noSite'));
    const target = /^https?:/i.test(url) ? url : `https://${d}/`;

    const owned = snapshotId
      ? (await vault.list(d, { owner: session.id })).some((p) => p.id === snapshotId)
      : false;

    if (owned) {
      const applied = await appliedSnapshotId(session, d);
      if (applied !== snapshotId) {
        const report = await restoreDomain(d, snapshotId, {
          sessionId: session.id,
          tabId,
          url: target,
        });
        await updateBadge();
        return { ...report, domain: d, appliedSnapshot: snapshotId, url: target };
      }
      // The pointer may only be "used last" (active was cleared when tabs
      // closed). Since this page is being opened, claim it back, or the UI
      // says "not in use" while the page is clearly that account.
      await setActiveSnapshot(session, d, snapshotId);
    }

    const near = await nearTabAnchor(tabId);
    const tab = await openInSession(session, target, { active: true, near });
    await updateBadge();
    return {
      domain: d,
      url: target,
      tabId: tab ? tab.id : 0,
      appliedSnapshot: owned ? snapshotId : '',
    };
  }

  /**
   * All snapshots (for the settings page): across containers and domains.
   *
   * Each row carries the name of its container. Once snapshots belong to
   * containers, two snapshots on one domain are common, and without the
   * owner the two rows look identical and deleting the right one is unclear.
   */
  async function allProfiles() {
    const index = (await store.get(KEYS.domains, [])) || [];
    const all = await sessions.list();
    const byId = new Map(all.map((s) => [s.id, s]));
    const out = [];
    for (const d of index) {
      const entries = await vault.list(d);
      if (!entries.length) continue;
      const pol = await readPolicy(d);
      const profiles = entries.map((e) => {
        const owner = byId.get(e.owner) || null;
        return {
          ...e,
          display: displayName(e),
          ownerName: owner ? owner.name : t('err.unknownOwner'),
          // Container color name: the 6px owner dot in settings uses it.
          // Only the name is sent, not the value; the name to value table is
          // shared/colors.js, one copy for background and pages.
          ownerColor: owner ? owner.color : '',
          ownerMode: owner ? owner.mode : '',
          active: owner ? sessions.activeFor(owner, d) === e.id : false,
        };
      });
      out.push({
        domain: d,
        profiles,
        autoSwitch: !!(pol && pol.autoSwitch),
        autoProfile: pol ? pol.autoProfile : '',
        managed: !!pol,
      });
    }
    return out.sort((a, b) => a.domain.localeCompare(b.domain));
  }

  async function renameProfile(domain, id, label, { sessionId = '' } = {}) {
    const clean = String(label || '').trim().slice(0, 60);
    if (!clean) throw new Error(t('err.nameEmpty'));
    const updated = await vault.update(domain, id, { label: clean, owner: sessionId });
    if (!updated) throw new Error(t('err.snapshotMissing'));
    return updated;
  }

  async function copyProfile(domain, id, { sessionId = '' } = {}) {
    /*
     * Copying a snapshot is also a new snapshot and counts against the free
     * tier limit.
     *
     * Without this, the limit of 3 is meaningless: two clicks on "Copy" make
     * 5. And copy and save are two entries for the same thing in the user's
     * mind; one limited and one not is harder to understand than both limited.
     */
    await assertCanAddSnapshot(domain, { id: sessionId || NORMAL_SESSION_ID });
    const list = await vault.list(domain, { owner: sessionId });
    // Do not check existence here: with a wrong owner vault.clone gives a
    // more accurate error than a vague "snapshot does not exist".
    return vault.clone(domain, id, {
      label: defaultSnapshotName(list.map((x) => x.label), uiLocale()),
      owner: sessionId,
    });
  }

  async function deleteProfile(domain, id, { sessionId = '' } = {}) {
    const removed = await vault.remove(domain, id, { owner: sessionId });
    if (removed) {
      // 指针可能散落在任何容器里（快照只属于一个，但指针是按域记的），一并清掉
      await sessions.clearActiveEverywhere(domain, id);
      await sessions.clearLastProfileEverywhere(domain, id);
      const pol = await readPolicy(domain);
      if (pol && pol.autoProfile === id) {
        await setPolicy(domain, { autoProfile: '', autoSwitch: false });
      }
    }
    return { removed };
  }

  /* ---------------------------------------------------------------- 状态 */

  async function statusFor(domain, opts = {}) {
    const session = opts.sessionId
      ? (await sessions.get(opts.sessionId)) || (await defaultSession())
      : opts.tabId
        ? await sessionForTabId(opts.tabId)
        : await defaultSession();

    const pol = await readPolicy(domain);
    const temporary = isIsolated(session);
    const storeId = session ? await cookieStoreFor(session) : '';
    const cookieList = temporary
      ? await isolation.list(session, domain)
      : await cookies.list(domain, { storeId: NORMAL_STORE_ID });
    const { hosts } = await scopeFor(domain, [], [], storeId);
    const hist = await history.count(domain);
    const profiles = await profilesFor(domain, session ? session.id : '');
    const vaultState = await vault.state();
    const active = profiles.find((p) => p.active) || null;
    const list = await sessions.list();
    const settings = await getSettings();
    const capability = {
      isolated: await isolatedAllowed(),
      sessionMode: settings.sessionMode,
      tempNewWindow: !!settings.tempNewWindow,
    };

    return {
      domain,
      policy: pol,
      counts: {
        cookies: cookieList.length,
        storageOrigins: hosts.length,
        history: hist.count,
        historyCapped: hist.capped,
      },
      profiles,
      activeProfile: active,
      // 这个容器上次在该域用过的快照（「自动快照」接回来的就是它）
      lastProfile: session ? sessions.lastProfileFor(session, domain) : '',
      // 兼容旧字段名
      snapshots: profiles,
      vault: vaultState,
      session: session ? await sessionView(session, { currentId: session.id }) : null,
      sessions: await Promise.all(
        list.map((s) => sessionView(s, { currentId: session ? session.id : '' }))
      ),
      capabilities: capability,
      settings,
      /**
       * Proxy library and active state.
       *
       * Included in STATUS rather than a separate request: the popup should
       * make one round trip when opened, and "this container's egress" and
       * "current site" are on the same screen.
       */
      proxies: await proxyPayload(),
      /**
       * License and review prompt.
       *
       * Included in STATUS rather than asked separately: the popup should make
       * one round trip when opened, and "am I PRO" decides the behavior of
       * five controls on the same screen (see gated() in popup.js).
       */
      license: await license.state(),
      review: await reviewView(),
      // 关掉这个标签页之后会发生什么 —— 直接给结论，别让人自己去推策略字段。
      onClose:
        pol || temporary
          ? {
              // 自定义容器关闭即清，不看 autoWipe；默认容器遵守自动清理开关。
              wipe: temporary || shouldWipeOnClose(pol, 0),
              isolatedAuto: temporary,
              history: temporary || !!(pol && pol.wipeHistory),
            }
          : null,
    };
  }

  async function overview() {
    const index = (await store.get(KEYS.domains, [])) || [];

    let domains = 0;
    let profiles = 0;
    let autoWipe = 0;
    let wipeHistory = 0;
    for (const d of index) {
      const pol = await readPolicy(d);
      const list = await vault.list(d);
      if (pol) {
        domains++;
        if (pol.autoWipe) autoWipe++;
        if (pol.wipeHistory) wipeHistory++;
      }
      profiles += list.length;
    }
    const list = await sessions.list();

    return {
      domains,
      profiles,
      autoWipe,
      wipeHistory,
      sessions: list.length,
      isolatedSessions: list.filter((s) => s.mode === 'isolated').length,
      isolatedAvailable: await isolatedAllowed(),
      vault: await vault.state(),
      // 设置页顶部的统计要显示"容器 2 / 1"这种超限提示，所以档位也一并给出去
      license: await license.state(),
    };
  }

  /* ------------------------------------------------------------ 容器操作 */

  /** 自定义容器已经拥有的独立窗口；窗口不在了就顺手清掉旧记录。 */
  async function existingSessionWindow(session) {
    if (!session || session.mode !== 'isolated' || !session.windowId) return null;
    try {
      return await chrome.windows.get(session.windowId);
    } catch {
      await sessions.closeWindow(session.id);
      session.windowId = 0;
      return null;
    }
  }

  async function ensureSessionWindow(session, { urls = [] } = {}) {
    if (!session || session.mode !== 'isolated') return null;

    const existing = await existingSessionWindow(session);
    if (existing) return existing;

    // Open about:blank first, install the DNR rules, then navigate to the
    // real address. Otherwise the first request may leave with the real
    // jar's cookies before the rules are in place.
    const win = await chrome.windows.create({ url: 'about:blank', focused: true });
    await sessions.setWindow(session.id, win.id);
    session.windowId = win.id;

    try {
      for (const t of await tabs.listWindow(win.id)) await assignTabToSession(t, session);
    } catch {
      /* ignore */
    }
    await isolation.syncRules();
    await maybeGroupSession(session);
    return win;
  }

  async function assignTabToSession(tab, session) {
    if (!tab || !session) return;
    const map = await readTabMap();
    const prev = map[tab.id] || {};
    const url = tab.url || prev.url || '';
    const origins = Array.isArray(prev.origins) ? prev.origins.slice() : [];
    const origin = originOf(url);
    if (origin && !origins.includes(origin)) {
      origins.push(origin);
      if (origins.length > 12) origins.shift();
    }
    map[tab.id] = {
      ...prev,
      host: hostOf(url),
      url,
      origins,
      sessionId: session.id,
      windowId: tab.windowId || prev.windowId || 0,
      groupId: Number.isFinite(tab.groupId) ? tab.groupId : prev.groupId,
    };
    if (session.mode === 'isolated') tempTabIds.add(tab.id);
    else tempTabIds.delete(tab.id);
    await writeTabMap(map);
    // 自定义容器要重算 cookie 规则；设了 UA 的容器（含默认容器）要重算 UA 规则。
    await rulesForSession(session);
    await maybeGroupTab(tab.id, tab);
  }

  /**
   * Insert position for "adjacent tabs": `{ windowId, index }` or null.
   *
   * Not tied to containers: every new tab opened by the extension goes to
   * the right of the current tab instead of the end of the strip. The anchor
   * is the tab that started the action (popup and side panel open from it),
   * falling back to the active tab in the window. Actions from the context
   * menu or a shortcut have no tabId, but the active tab is still known.
   * When the setting is off, return null and Chrome appends to the end.
   */
  async function nearTabAnchor(tabId) {
    const settings = await getSettings();
    if (!settings.nearTab) return null;
    const anchor = await anchorTab(tabId);
    if (!anchor) return null;
    return { windowId: anchor.windowId, index: anchor.index + 1 };
  }

  async function anchorTab(tabId) {
    if (tabId) {
      try {
        const tab = await chrome.tabs.get(Number(tabId));
        if (tab && Number.isFinite(tab.index) && tab.windowId) return tab;
      } catch {
        /* 标签页可能已经关了，退回活动标签页 */
      }
    }
    try {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (active && Number.isFinite(active.index) && active.windowId) return active;
    } catch {
      /* ignore */
    }
    return null;
  }

  /** 记下每个窗口当前的活动标签页（Cmd+T 的锚点只能这么拿到）。 */
  async function rememberActiveTab(windowId, tabId) {
    if (windowId == null || tabId == null) return;
    lastActiveTab.set(windowId, tabId);
  }

  /** service worker 可能刚被唤醒：先问一遍每个窗口的活动标签页当起点。 */
  async function seedActiveTabs() {
    try {
      const list = (await chrome.tabs.query({ active: true })) || [];
      for (const t of list) {
        if (t && t.windowId != null && t.id != null) lastActiveTab.set(t.windowId, t.id);
      }
    } catch {
      /* ignore */
    }
  }

  /**
   * Tabs opened by the browser itself also go next to the current tab. This
   * is the other half of "adjacent tabs".
   *
   * The extension cannot intercept Cmd+T: it is a Chrome UI shortcut and no
   * API runs before the tab is created (`tabs.create` only covers tabs we
   * open ourselves). The only option is to move the tab right after it
   * appears: compute the position in `onCreated` and call `tabs.move`. The
   * cost is a visible jump from the end of the strip to its place.
   *
   * Only two kinds are handled, to stay apart from "restore tabs on startup"
   * (restored tabs have real URLs and no opener, so both rules skip them and
   * the strip is not rearranged on every launch):
   *   - tabs with an `openerTabId`: Cmd/Ctrl click, target=_blank, window.open
   *   - new tab pages (chrome://newtab from Cmd+T)
   *
   * Left alone: pinned tabs, tabs already in a group, a missing anchor, and
   * tabs already at the target position.
   */
  async function repositionNewTab(tab) {
    if (!tab || !Number.isFinite(tab.index) || tab.windowId == null) return;
    const settings = await getSettings();
    if (!settings.nearTab) return;
    if (tab.pinned) return;
    if (Number.isFinite(tab.groupId) && tab.groupId !== -1) return;

    const isNewTabPage =
      /^chrome:\/\/newtab/i.test(tab.url || '') || /^chrome:\/\/newtab/i.test(tab.pendingUrl || '');
    if (!tab.openerTabId && !isNewTabPage) return;

    // 点链接开出来的页，锚点是"你点的那一页"；Cmd+T 没有 opener，用记下来的活动页。
    const anchorId = tab.openerTabId || lastActiveTab.get(tab.windowId) || 0;
    if (!anchorId || anchorId === tab.id) return;

    let anchor = null;
    try {
      anchor = await chrome.tabs.get(anchorId);
    } catch {
      return; // 锚点已经关了
    }
    if (!anchor || anchor.id === tab.id || anchor.windowId !== tab.windowId) return;
    // 锚点在标签组里时不掺和：Chrome 会把新页塞进同一个组，硬挪会把组拆开
    if (Number.isFinite(anchor.groupId) && anchor.groupId !== -1) return;

    let target = anchor.index + 1;
    const all = (await tabs.listWindow(tab.windowId)) || [];
    if (anchor.pinned) {
      // 锚点钉在最左边时，"它右边"其实是钉住区的尾巴 —— 别把普通页插进钉住区
      const pinned = all.filter((t) => t.pinned).length;
      target = Math.max(target, pinned);
    }
    // The tab strip has no gap: inserting at the first slot of a group means
    // joining that group. When the anchor is a loose tab, leaving the new tab
    // at the end is better than dropping it into someone else's group.
    const neighbour = all.find((t) => t.id !== tab.id && t.index === target);
    if (neighbour && Number.isFinite(neighbour.groupId) && neighbour.groupId !== -1) return;
    if (target === tab.index) return;

    try {
      await chrome.tabs.move(tab.id, { index: target });
    } catch {
      /* 标签页可能已经关了 */
    }
  }

  async function openInSession(session, url, { active = true, deferUrl = false, near = null } = {}) {
    if (!session) throw new Error(t('err.noSession'));
    const target = url || 'about:blank';
    const isolated = session.mode === 'isolated';

    let tab = null;
    if (isolated) {
      const settings = await getSettings();
      const win =
        (await existingSessionWindow(session)) ||
        (settings.tempNewWindow ? await ensureSessionWindow(session) : null);

      // Key point: a custom container opens about:blank first, installs tab
      // ownership and DNR rules, then navigates. Passing the target URL to
      // tabs.create directly lets the first request run ahead of the rules.
      // Chrome decides the position in a separate window; adjacency applies
      // only to tabs opened in the current window.
      tab = await tabs.openUrl('about:blank', {
        windowId: win ? win.id : near ? near.windowId : undefined,
        active,
        index: win ? undefined : near ? near.index : undefined,
      });
      if (win && active && chrome.windows && chrome.windows.update) {
        try {
          await chrome.windows.update(win.id, { focused: true });
        } catch {
          /* ignore */
        }
      }
    } else {
      // The default container has no token, but with a UA set it still needs
      // the sync marker: synchronous checks in <head> cannot wait for async
      // messages.
      tab = await tabs.openUrl(deferUrl ? 'about:blank' : withSessionFragment(session, target), {
        active,
        windowId: near ? near.windowId : undefined,
        index: near ? near.index : undefined,
      });
    }

    if (!tab) return null;
    await assignTabToSession(tab, session);

    if (isolated) {
      await seedTabToken(tab.id, session);
      await isolation.syncRules();
      if (!deferUrl && target && target !== 'about:blank') {
        try {
          await chrome.tabs.update(tab.id, { url: withSessionFragment(session, target) });
        } catch {
          /* 标签页可能已关闭 */
        }
      }
    }
    // 新开的页抢到焦点 → 它就是活动标签页，出口要跟着换
    if (active) await applyExitForSession(session);
    return tab;
  }

  async function createSession(opts = {}) {
    const { mode = 'auto', name = '', url = '', urls = [], focus = true, tabId = 0 } = opts;
    // 免费档：除默认容器外只允许 1 个。只拦新增，存量不动（见 assertCanAddContainer）
    await assertCanAddContainer();
    const settings = await getSettings();
    /*
     * "Custom container in a new window" is a PRO feature, but a downgrade
     * must not fail here. The switch is still on while the account is back on
     * free, and creating a container should still open it in the current
     * window rather than block with "this is a PRO feature". Otherwise a
     * downgraded user cannot even create a container.
     */
    const useNewWindow = !!settings.tempNewWindow && (await license.isPro());
    // 「临近 Tab」：锚点是发起创建时所在的那个标签页（msg.tabId）。
    const near = await nearTabAnchor(tabId);
    const wanted =
      mode === 'isolated' ||
      (mode !== 'normal' && settings.sessionMode !== 'normal');
    const initialUrls = (urls.length ? urls : url ? [url] : []).filter((u) =>
      /^https?:|^about:blank$/i.test(u)
    );

    let session = null;
    let fallback = false;

    if (wanted) {
      session = await sessions.create({
        mode: 'isolated',
        name,
        startUrls: initialUrls,
      });

      if (useNewWindow) {
        let createdWindowId = 0;
        try {
          const win = await ensureSessionWindow(session);
          createdWindowId = win.id;
          const winTabs = await tabs.listWindow(win.id);
          const first = winTabs[0];
          if (first) {
            // 窗口里的首个标签页已经在 about:blank，规则已装好，再导航。
            await seedTabToken(first.id, session);
            if (initialUrls[0]) {
              await isolation.syncRules();
              await chrome.tabs.update(first.id, {
                url: withSessionFragment(session, initialUrls[0]),
              });
            }
          }
          for (const u of initialUrls.slice(1)) {
            await openInSession(session, u, { active: false });
          }
          try {
            await maybeGroupSession(session);
          } catch (e) {
            console.warn('[crisplogin] auto tab grouping failed', e);
          }
        } catch (e) {
          // 新窗口创建失败 → 退回默认容器，接下来仍能正常工作。
          if (createdWindowId) {
            try {
              await chrome.windows.remove(createdWindowId);
            } catch {
              /* 窗口可能已经关了 */
            }
          }
          if (createdWindowId) {
            try {
              await handleWindowRemoved(createdWindowId);
            } catch {
              /* ignore */
            }
          }
          await isolation.clear(session);
          await sessions.remove(session.id);
          fallback = true;
          session = null;
          if (mode === 'isolated') console.warn('[crisplogin] window creation failed, falling back to the default container', e);
        }
      } else {
        // Default: a custom container opens tabs in the current window and
        // creates no new window. With several start URLs, shift one slot to
        // the right each time, otherwise they stack in reverse order.
        let i = 0;
        for (const u of initialUrls) {
          await openInSession(session, u, {
            active: focus,
            near: near ? { ...near, index: near.index + i } : null,
          });
          i++;
        }
        try {
          await maybeGroupSession(session);
        } catch (e) {
          console.warn('[crisplogin] auto tab grouping failed', e);
        }
      }
    }

    if (!session) {
      session = await sessions.create({
        mode: 'normal',
        name,
        startUrls: initialUrls,
      });
      if (initialUrls.length) {
        let i = 0;
        for (const u of initialUrls) {
          const tab = await tabs.openUrl(u, {
            active: focus,
            windowId: near ? near.windowId : undefined,
            index: near ? near.index + i : undefined,
          });
          if (tab) await assignTabToSession(tab, session);
          i++;
        }
      }
      fallback = fallback || wanted;
    }

    if (focus) await applyExitForSession(session);
    await rebuildMenus();
    await updateBadge();
    return { ...(await sessionView(session)), fallback };
  }

  async function sessionUrls(session) {
    const open = await tabsForSession(session);
    const urls = open
      .map((t) => t.url)
      .filter((u) => /^https?:/i.test(u || ''));
    return urls.length ? urls : session.startUrls.slice();
  }

  async function focusTab(tab) {
    if (!tab) return;
    try {
      await chrome.tabs.update(tab.id, { active: true });
      if (tab.windowId && chrome.windows && chrome.windows.update) {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
    } catch {
      /* 标签页/窗口可能刚被关掉 */
    }
  }

  /** 独立临时窗口刚创建时会有一个 about:blank；恢复时优先复用它。 */
  async function blankTabsForWindow(windowId) {
    if (!windowId) return [];
    return (await tabs.listWindow(windowId)).filter(
      (t) => !t.url || String(t.url).startsWith('about:blank')
    );
  }

  async function openTemporaryStart(session, url, near = null) {
    const settings = await getSettings();
    const target = url || 'about:blank';

    if (!settings.tempNewWindow) {
      return openInSession(session, target, { active: true, near });
    }

    const win = (await existingSessionWindow(session)) || (await ensureSessionWindow(session));
    const blank = (await blankTabsForWindow(win && win.id))[0];
    if (blank) {
      await assignTabToSession(blank, session);
      if (target !== 'about:blank') {
        try {
          await chrome.tabs.update(blank.id, {
            url: withSessionFragment(session, target),
            active: true,
          });
        } catch {
          return openInSession(session, target, { active: true, near });
        }
      }
      await focusTab(blank);
      return blank;
    }
    return openInSession(session, target, { active: true, near });
  }

  const sessionActivations = new Map();

  function activateSession(session, tabId = 0) {
    if (!session) return Promise.reject(new Error(t('err.noSession')));
    const running = sessionActivations.get(session.id);
    if (running) return running;

    const task = activateSessionInner(session, tabId)
      // Switching containers changes the egress. Done here rather than in
      // each branch of activateSessionInner: it has three return paths
      // (already open, new custom container, default container blank page),
      // and missing one leaves the previous container's proxy in effect.
      .then(async (result) => {
        await applyExitForSession(session);
        return result;
      })
      .finally(() => {
        sessionActivations.delete(session.id);
      });
    sessionActivations.set(session.id, task);
    return task;
  }

  async function activateSessionInner(session, tabId = 0) {
    // 先找它已经打开的标签页：自定义容器默认没有独立窗口，不能一来就新建窗口。
    const map = await readTabMap();
    const allTabs = await tabs.queryAll();
    const assigned = [];
    const seen = new Set();
    const inSessionWindow =
      session.mode === 'isolated' && session.windowId
        ? allTabs.filter((t) => t.windowId === session.windowId)
        : [];
    for (const t of allTabs) {
      const e = map[t.id];
      if (
        (e && e.sessionId === session.id) ||
        (session.mode === 'isolated' && !!session.windowId && t.windowId === session.windowId)
      ) {
        assigned.push(t);
        seen.add(t.id);
      }
    }
    for (const t of inSessionWindow) {
      if (!seen.has(t.id)) assigned.push(t);
    }

    if (assigned.length) {
      // The window may contain pages that have no tabmap entry after an
      // extension restart. Register them here so DNR keeps injecting for this
      // custom container.
      for (const t of assigned) {
        const entry = map[t.id];
        if (!entry || entry.sessionId !== session.id) await assignTabToSession(t, session);
      }
      await focusTab(assigned[0]);
      return session;
    }

    if (session.mode === 'isolated') {
      const starts = uniqueHttpUrls(session.startUrls);
      const near = await nearTabAnchor(tabId);
      await openTemporaryStart(session, starts[0] || 'about:blank', near);
      for (const url of starts.slice(1)) await openInSession(session, url, { active: false, near });
      return session;
    }

    // The default container opens a blank page. "Adjacent tabs" applies here
    // too. Otherwise a tab opened from the container list lands at the end of
    // the strip, past the custom container tabs in between.
    const near = await nearTabAnchor(tabId);
    await openInSession(session, 'about:blank', { active: true, near });
    return session;
  }

  /**
   * Copy all snapshots of one container to another container. Used when
   * copying a container.
   *
   * One failure must not fail the whole copy: when the vault has a passphrase
   * and is locked, encrypted snapshots cannot be read, but the container
   * itself must still be created. Report how many were not copied instead of
   * letting the user think everything moved.
   */
  async function copySnapshotsFor(fromOwner, toOwner) {
    if (!fromOwner || !toOwner || fromOwner === toOwner) {
      return { copied: 0, failed: 0, locked: false };
    }
    const index = (await store.get(KEYS.domains, [])) || [];
    let copied = 0;
    let failed = 0;
    let locked = false;
    for (const domain of index) {
      let mine = [];
      try {
        mine = await vault.list(domain, { owner: fromOwner });
      } catch {
        continue;
      }
      for (const snap of mine) {
        try {
          // Keep the name as is: the copy shows the same list of names.
          // `clone` adds a "copy" suffix by default, which is for "one more
          // snapshot in the same container" and would make the two containers
          // not match across the copy.
          await vault.clone(domain, snap.id, {
            owner: fromOwner,
            to: toOwner,
            label: snap.label,
          });
          copied += 1;
        } catch (e) {
          if (e && e.message === VAULT_LOCKED) locked = true;
          failed += 1;
        }
      }
    }
    return { copied, failed, locked };
  }

  /**
   * Copy a container: open a new container with the same settings and with
   * its snapshots carried over.
   *
   * Snapshots belong to containers (the vault owner is a container id), so
   * copying stores each one again under the new container (vault.clone)
   * instead of sharing it. Deleting one container then removes only its own
   * snapshots through removeByOwner, and the other container keeps its
   * sessions.
   */
  async function copySession(id, tabId = 0) {
    const src = await sessions.get(id);
    if (!src) throw new Error(t('err.noSession'));
    const urls = await sessionUrls(src);
    const result = await createSession({
      mode: src.mode,
      url: urls[0] || '',
      urls,
      focus: true,
      // 副本也贴着当前标签页开（同样受「临近 Tab」控制）
      tabId,
    });
    const created = await sessions.get(result.id);
    if (created) {
      await sessions.update(created.id, {
        copiedFrom: src.id,
        startUrls: urls,
        // The color does not follow the source container: an identical copy
        // would be indistinguishable in badge and tab group, and copying a
        // container is meant to keep two identities apart side by side.
        // `create()` already picked the least used color; do not override it.
        // Copying a container copies its identity, so the UA goes along too,
        // otherwise the copy reveals itself as soon as it opens.
        ua: src.ua,
      });
      const snaps = await copySnapshotsFor(src.id, created.id);
      result.snapshots = snaps.copied;
      result.snapshotsFailed = snaps.failed;
      result.snapshotsLocked = snaps.locked;
      await maybeGroupSession((await sessions.get(created.id)) || created);
    }
    return result;
  }

  async function renameSession(id, name) {
    const updated = await sessions.update(id, { name });
    if (!updated) throw new Error(t('err.noSession'));
    for (const groupId of sessions.allGroups(updated)) {
      try {
        if (chrome.tabGroups && chrome.tabGroups.update) {
          await chrome.tabGroups.update(groupId, { title: updated.name });
        }
      } catch {
        /* 组可能已经不存在 */
      }
    }
    await rebuildMenus();
    await updateBadge();
    return sessionView(updated);
  }

  /**
   * Change a container color: badge, tab group and card dot all follow.
   *
   * All three derive from `session.color`, so this only persists the value
   * and refreshes tab groups that are already open. Tab groups are per
   * window, and a container has one group per window; missing one leaves the
   * old color in that window.
   */
  async function setSessionColor(id, color) {
    const updated = await sessions.update(id, { color });
    if (!updated) throw new Error(t('err.noSession'));
    for (const groupId of sessions.allGroups(updated)) {
      try {
        if (chrome.tabGroups && chrome.tabGroups.update) {
          await chrome.tabGroups.update(groupId, { color: updated.color });
        }
      } catch {
        /* 组可能已经不存在 */
      }
    }
    await updateBadge();
    return sessionView(updated);
  }

  async function deleteSession(id) {
    const session = await sessions.get(id);
    if (!session) throw new Error(t('err.noSession'));
    if (session.mode === 'isolated' && session.windowId) {
      const windowId = session.windowId;
      // On an explicit container delete the tabs still exist, so clear the
      // namespaced storage now. When a window closes the page is already
      // gone, and the pending cleanup on the next visit covers it.
      await clearIsolatedTabStorage(await tabsForSession(session), session);
      try {
        await chrome.windows.remove(windowId);
      } catch {
        /* 窗口可能已经关了 */
      }
      // Do not wait only for windows.onRemoved: the event is queued
      // asynchronously, and if this function deletes the container first the
      // cleanup logic cannot find it. Settle here once; the later event
      // becomes a no-op.
      await handleWindowRemoved(windowId);
    }

    // 默认的自定义容器没有独占窗口：关掉它名下的标签页，再结算数据。
    if (session.mode === 'isolated') {
      await closeRemainingTemporaryTabs(session);
    }

    if (session.mode === 'normal') {
      const map = await readTabMap();
      const tabIds = [];
      for (const [tabId, entry] of Object.entries(map)) {
        if (entry && entry.sessionId === session.id) {
          tabIds.push(Number(tabId));
          entry.sessionId = NORMAL_SESSION_ID;
          entry.groupId = -1;
        }
      }
      await writeTabMap(map);
      await tabs.ungroup(tabIds);
      const groupIds = sessions.allGroups(session);
      for (const g of groupIds) {
        try {
          if (chrome.tabGroups && chrome.tabGroups.get) await chrome.tabGroups.get(g);
        } catch {
          /* 已经不存在 */
        }
      }
    }

    // Snapshots belong to containers: once the container is gone they have no
    // entry point left, only take up space, and keep inflating the snapshot
    // count of the domain.
    const index = (await store.get(KEYS.domains, [])) || [];
    const owned = [];
    for (const d of index) {
      for (const p of await vault.list(d, { owner: session.id })) owned.push({ domain: d, id: p.id });
    }
    const snapshots = await vault.removeByOwner(session.id);
    for (const { domain, id } of owned) {
      await sessions.clearActiveEverywhere(domain, id);
      await sessions.clearLastProfileEverywhere(domain, id);
      const pol = await readPolicy(domain);
      if (pol && pol.autoProfile === id) {
        await setPolicy(domain, { autoProfile: '', autoSwitch: false });
      }
    }

    const removed = await sessions.remove(session.id);
    // 容器没了，它那条出口也该跟着失效：活动标签页可能刚刚落到默认容器上。
    await syncProxyForActiveTab();
    await rebuildMenus();
    await updateBadge();
    return { removed: removed.removed, snapshots };
  }

  /* ------------------------------------------------------------ 标签分组 */

  /**
   * Auto grouping serves custom containers only.
   *
   * The default container shares the real cookie store, so a tab group is
   * only a visual marker for it and isolates nothing. And there is only one
   * default container, so grouping all its tabs is just noise. The two
   * preference switches for the default container are disabled in the UI, and
   * this code must match; otherwise toggling them looks like it does nothing.
   */
  function groupingEligible(session) {
    return !!session && session.mode === 'isolated' && session.id !== NORMAL_SESSION_ID;
  }

  async function groupTitle(session) {
    return session.name;
  }

  async function groupOneTab(session, tab) {
    if (!tab || tab.pinned) return -1;
    const winId = tab.windowId;
    const existing = sessions.groupFor(session, winId);
    const groupId = await tabs.groupTab(tab, existing, {
      createWindowId: winId,
      title: await groupTitle(session),
      color: session.color || groupColor(session.id),
    });
    if (groupId >= 0 && groupId !== existing) {
      await sessions.setGroup(session.id, winId, groupId);
    }
    return groupId;
  }

  async function maybeGroupSession(session) {
    const settings = await getSettings();
    if (!settings.autoGroup || !groupingEligible(session)) return;
    const open = await tabsForSession(session);
    for (const tab of open) await groupOneTab(session, tab);
  }

  /** 新标签页出现时调用：自定义容器按窗口归组。 */
  async function maybeGroupTab(tabId, tabArg = null) {
    const settings = await getSettings();
    if (!settings.autoGroup) return;
    let tab = tabArg;
    if (!tab) {
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        return;
      }
    }
    if (!tab || tab.pinned) return;

    const session = await sessionForTab(tab);
    if (!groupingEligible(session)) return;
    if (session.windowId && tab.windowId !== session.windowId) return;
    await groupOneTab(session, tab);
  }

  /** 打开「自动标签分组」时，把已有自定义容器的标签页补进组。 */
  async function applyGroupingAll() {
    const settings = await getSettings();
    if (!settings.autoGroup) return { groups: 0 };
    const list = await sessions.list();
    let groups = 0;
    for (const session of list) {
      if (!groupingEligible(session)) continue;
      const open = await tabsForSession(session);
      for (const tab of open) {
        const g = await groupOneTab(session, tab);
        if (g >= 0) groups++;
      }
    }
    return { groups };
  }

  /**
   * Turn off "auto tab grouping": pull custom container tabs out of their
   * group and clear the group records.
   *
   * Only tabs that belong to this container and are still in this group are
   * moved. Tabs the user dragged in stay; Chrome removes a group when it
   * becomes empty.
   */
  async function ungroupAll() {
    const list = await sessions.list();
    let count = 0;
    for (const session of list) {
      if (!groupingEligible(session)) continue;
      const windows = Object.keys(session.groups || {})
        .map(Number)
        .filter((n) => Number.isFinite(n) && n > 0);
      if (!windows.length) continue;
      const open = await tabsForSession(session);
      for (const windowId of windows) {
        const groupId = sessions.groupFor(session, windowId);
        if (groupId < 0) continue;
        const ids = open
          .filter((t) => t.windowId === windowId && t.groupId === groupId)
          .map((t) => t.id);
        if (ids.length) {
          await tabs.ungroup(ids);
          count += ids.length;
        }
        await sessions.setGroup(session.id, windowId, -1);
      }
    }
    return { ungrouped: count };
  }

  /* ---------------------------------------------------------------- 事件 */

  /**
   * Recompute DNR rules when containers change:
   *   - custom containers: cookie rules follow which tabs belong to them;
   *   - containers with a UA (including the default container): UA rules are
   *     per tabId too.
   * The default container rarely needs a rebuild, so this must not be called
   * unconditionally: rebuilding hundreds of rules on every navigation is
   * expensive.
   */
  async function rulesForSession(session) {
    if (isIsolated(session) || (session && session.ua)) await isolation.scheduleRules();
  }

  async function recordTab(tabId, tab) {
    const map = await readTabMap();
    const url = (tab && tab.url) || '';
    const host = hostOf(url);
    const prev = map[tabId];
    const session = await sessionForTab(tab);
    const sessionId = session ? session.id : NORMAL_SESSION_ID;
    if (isIsolated(session)) tempTabIds.add(tabId);
    else tempTabIds.delete(tabId);

    if (!host) {
      // about:blank and chrome:// pages have no owner, but the domains a tab
      // touched must stay. A wipe freezes tabs to about:blank, and local
      // client logins end on a localhost callback page. Dropping the entry on
      // any non-web URL would open a back door.
      if (prev || isIsolated(session)) {
        // A temporary tab opened by window.open has an about:blank URL at
        // onCreated time. Store a record with windowId and sessionId first so
        // DNR can take over the Cookie header on the next request. The storage
        // shim may still be late; see the README.
        map[tabId] = {
          ...(prev || {}),
          host: '',
          url,
          domains: Array.isArray(prev && prev.domains) ? prev.domains : [],
          origins: Array.isArray(prev && prev.origins) ? prev.origins : [],
          sessionId: (prev && prev.sessionId) || sessionId,
          windowId: (tab && tab.windowId) || (prev && prev.windowId) || 0,
          groupId: tab && Number.isFinite(tab.groupId) ? tab.groupId : (prev && prev.groupId),
        };
        await writeTabMap(map);
        await rulesForSession(session);
      }
      return;
    }

    const domain = registrableDomain(host);
    const domains = Array.isArray(prev && prev.domains) ? prev.domains.slice() : [];
    const origins = Array.isArray(prev && prev.origins) ? prev.origins.slice() : [];
    const origin = originOf(url);
    const isNew = !domains.includes(domain);
    const isNewOrigin = !!origin && !origins.includes(origin);

    if (!isNew && !isNewOrigin && prev && prev.url === url && prev.sessionId === sessionId) return;

    if (isNewOrigin) {
      origins.push(origin);
      if (origins.length > 12) origins.shift();
    }

    if (isNew) {
      domains.push(domain);
      if (domains.length > 8) domains.shift();
      // Record origins only for managed domains (that is persisted and stays).
      // The domain itself goes only to session storage and is gone when the
      // browser closes, so always record it. Otherwise the common order of
      // "open the site first, save the account later" leaves nothing to clear
      // when the tab closes.
      if (await readPolicy(domain)) await addOrigin(domain, originOf(url));
    }

    map[tabId] = {
      host,
      url,
      domains,
      origins,
      sessionId,
      windowId: (tab && tab.windowId) || (prev && prev.windowId) || 0,
      groupId: tab && Number.isFinite(tab.groupId) ? tab.groupId : (prev && prev.groupId),
    };
    await writeTabMap(map);
    await rulesForSession(session);
  }

  /**
   * Cache localStorage from the page.
   *
   * Why: during sign-out or window-close settlement the tab may already be
   * frozen to about:blank or gone, so executeScript has nothing to run on.
   * Only a copy read while the page was alive can be used. The cache key
   * includes the cookie store, so a future truly isolated store will not
   * overwrite another one.
   *
   * The default container caches only when the domain already has a snapshot:
   * without a snapshot nothing reads it, and injecting the script is wasted
   * work. Custom containers always cache, because their tabs can be frozen at
   * any time.
   */
  async function refreshStorageCache(tab) {
    const host = hostOf((tab && tab.url) || '');
    if (!host) return;
    const domain = registrableDomain(host);
    const session = await sessionForTab(tab);
    const isolated = isIsolated(session);

    if (!isolated) {
      const existing = await vault.list(domain, { owner: session ? session.id : '' });
      if (!existing.length) return;
    }

    const cacheKey = session ? storageCacheKey(session) : NORMAL_STORE_ID;

    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: collectStorage,
        ...(isolated ? { world: 'MAIN' } : {}),
      });
      const r = results && results[0] && results[0].result;
      if (!r || !r.origin) return;

      const cache = (await store.sessionGet(KEYS.storageCache, {})) || {};
      const now = Date.now();
      for (const [k, v] of Object.entries(cache)) {
        if (!v || now - (v.ts || 0) > 6 * 3600 * 1000) delete cache[k];
      }
      const value = {
        localStorage: r.localStorage,
        sessionStorage: r.sessionStorage,
        ts: now,
      };
      cache[`${cacheKey}|${r.origin}`] = value;
      // 兼容旧缓存键（以及没有 store 概念的调用）
      if (!isolated) cache[r.origin] = value;
      const keys = Object.keys(cache);
      if (keys.length > 160) {
        keys.sort((a, b) => (cache[a].ts || 0) - (cache[b].ts || 0));
        for (const k of keys.slice(0, keys.length - 160)) delete cache[k];
      }
      await store.sessionSet(KEYS.storageCache, cache);
    } catch {
      /* 页面可能正在跳转 */
    }
  }

  /**
   * When a domain opens, switch to the snapshot configured in settings
   * (policy.autoSwitch / autoProfile).
   *
   * It applies once, only when the current snapshot is not the target. After
   * applying, activeSnapshot is the target, so normal navigation does not
   * repeatedly freeze tabs and sign in again. Manual sign-out clears active,
   * and the next open switches again.
   */
  async function maybeAutoSwitch(tab) {
    const host = hostOf((tab && tab.url) || '');
    if (!host) return;
    const domain = registrableDomain(host);
    const session = await sessionForTab(tab);
    const sessionId = session ? session.id : '';

    const pol = await readPolicy(domain);
    if (!pol) return;
    // 用户手动登出过这个域 → 本次容器内别再自动灌回来
    if (sessions.noAutoLoadFor(session, domain)) return;
    const current = await activeSnapshotId(session, domain);
    if (!shouldAutoSwitch(pol, current)) return;

    // "Auto switch to X" is a domain-level setting, but a snapshot belongs to
    // one container: skip it when it is not this container's. Two cases:
    // the target is still owned by someone else (skip), and the snapshot is
    // really gone (turn the setting off, otherwise every open of this domain
    // does nothing).
    const owned = await vault.list(domain, { owner: sessionId });
    if (!owned.some((s) => s.id === pol.autoProfile)) {
      const all = await vault.list(domain);
      if (!all.some((s) => s.id === pol.autoProfile)) {
        await setPolicy(domain, { autoSwitch: false, autoProfile: '' });
      }
      return;
    }
    const targetId = pol.autoProfile;

    const guard = (await store.sessionGet(KEYS.switchGuard, {})) || {};
    const guardKey = `${sessionId}:${domain}`;
    const now = Date.now();
    if (guard[guardKey] && now - guard[guardKey] < 8000) return;

    guard[guardKey] = now;
    await store.sessionSet(KEYS.switchGuard, guard);
    try {
      await restoreDomain(domain, targetId, { sessionId, tabId: tab.id });
    } catch (e) {
      console.warn('[crisplogin] auto switch failed', e);
    }
  }

  /**
   * What to do when a page finishes loading: first re-apply "says in use but
   * was never applied", then consider "auto snapshot".
   *
   * Only for custom containers: the default container is the browser's main
   * container, and its session should stay under the user's control, not be
   * replaced because it was "used last time" (switching wipes its current
   * session).
   *
   * The pointer is per container (sessions.lastProfile). It used to be a
   * domain-level lastProfile where whoever used it last owned the pointer.
   * Once snapshots belong to containers, that would pull another container's
   * session into this one.
   *
   * The two paths differ only in what justifies applying:
   *   1. Reconcile: the pointer says a snapshot is in use, but it was never
   *      applied in this browser session (receipt does not match), so apply
   *      it again from the pointer. This ignores the policy switch: the
   *      pointer was chosen by the user, and the UI saying "in use" must be
   *      true.
   *   2. Auto snapshot: the pointer is empty but "used last" is known, so
   *      apply it according to the switch.
   *
   * The order cannot be reversed: case 1 handles "already chosen", case 2
   * handles "not chosen yet". Reversed, the `!currentId` check of case 2
   * blocks case 1 when the pointer is set, which is exactly the bug "UI says
   * in use, page is signed out".
   */
  async function maybeAutoRestore(tab) {
    const host = hostOf((tab && tab.url) || '');
    if (!host) return;
    const domain = registrableDomain(host);
    const session = await sessionForTab(tab);
    if (!isIsolated(session)) return;

    // 手动登出后的禁令优先于一切自动加载：登出就是登出，别下一跳又灌回来
    if (sessions.noAutoLoadFor(session, domain)) return;

    const current = await activeSnapshotId(session, domain);
    if (current) {
      await reconcileActiveSnapshot(session, domain, current, tab);
      return;
    }

    const pol = await readPolicy(domain);
    if (!pol) return;
    if (shouldAutoSwitch(pol, current)) return;

    const lastId = sessions.lastProfileFor(session, domain);
    if (!shouldAutoRestore(pol, current, lastId)) return;

    const list = await vault.list(domain, { owner: session.id });
    if (!list.some((s) => s.id === lastId)) {
      // 上次那条已经被删了 → 清掉指针，别每次打开都空转
      await sessions.setLastProfile(session.id, domain, '');
      return;
    }

    if (!(await claimRestoreSlot(`auto-snapshot:${session.id}:${domain}`))) return;

    try {
      await restoreDomain(domain, lastId, { sessionId: session.id, tabId: tab.id });
    } catch (e) {
      console.warn('[crisplogin] auto snapshot failed', e);
    }
  }

  /**
   * Reconcile: the pointer says this container uses a snapshot, but the
   * session is not actually in the container.
   *
   * When this happens:
   *   - browser restart: the pointer persists while the virtual jar and
   *     receipt live in session storage and are gone;
   *   - a tab discarded by Chrome (Memory Saver) and reopened without
   *     ownership, so the page loaded with the real jar and the session
   *     looks gone;
   *   - upgrade from the previous version: the old version wrote only the
   *     pointer, with no receipt.
   *
   * All three share "pointer present, data gone", and there is one fix:
   * apply again from the pointer. Users rescue themselves the same way
   * (create a new snapshot and switch back), but they should not have to.
   *
   * Before applying, confirm the snapshot exists and belongs to this
   * container. Otherwise clear the pointer so the UI returns to "not in use"
   * instead of showing a snapshot that does not exist.
   */
  async function reconcileActiveSnapshot(session, domain, id, tab) {
    if (!needsSnapshotReapply({ currentId: id, appliedId: await appliedSnapshotId(session, domain) })) {
      return;
    }

    const list = await vault.list(domain, { owner: session.id });
    if (!list.some((s) => s.id === id)) {
      // 快照被删了 / 被迁到别人名下：指针作废，界面不该再说"使用中"
      await clearActiveSnapshot(session, domain);
      await sessions.setLastProfile(session.id, domain, '');
      return;
    }

    if (!(await claimRestoreSlot(`reapply:${session.id}:${domain}`))) return;

    try {
      await restoreDomain(domain, id, { sessionId: session.id, tabId: tab && tab.id });
    } catch (e) {
      // Vault locked or page navigating: not applied this time, retry on the
      // next load. The pointer stays: the user's choice still exists, it just
      // cannot be applied right now.
      console.warn('[crisplogin] reconcile snapshot failed', e);
    }
  }

  /**
   * 8 second debounce: restore freezes and reloads the page, and the reload
   * runs this again. Without this gate, one failed re-apply can trap the tab
   * in a load and reload loop.
   */
  async function claimRestoreSlot(key) {
    const guard = (await store.sessionGet(KEYS.switchGuard, {})) || {};
    const now = Date.now();
    if (guard[key] && now - guard[key] < 8000) return false;
    guard[key] = now;
    await store.sessionSet(KEYS.switchGuard, guard);
    return true;
  }

  async function countRemaining(domain, session, map) {
    let n = 0;
    for (const entry of Object.values(map)) {
      if (!entry || !Array.isArray(entry.domains) || !entry.domains.includes(domain)) continue;
      if (session) {
        if (entry.sessionId === session.id) n++;
        else if (session.id === NORMAL_SESSION_ID && !entry.sessionId) n++;
      } else {
        n++;
      }
    }
    return n;
  }

  /**
   * How many tabs for this domain exist in the whole browser. Both the
   * session records and real open tabs are checked: the former covers pages
   * frozen to about:blank, the latter covers pages opened before the
   * extension was installed.
   */
  async function countAnywhere(domain, map) {
    const recorded = await countRemaining(domain, null, map);
    const live = (await tabs.listFor(domain)).length;
    return Math.max(recorded, live);
  }

  async function handleTabRemoved(tabId) {
    tempTabIds.delete(Number(tabId));
    const map = await readTabMap();
    const entry = map[tabId];
    if (!entry) return;
    delete map[tabId];
    await writeTabMap(map);

    const session = entry.sessionId
      ? (await sessions.get(entry.sessionId)) || (await defaultSession())
      : await defaultSession();
    const temporary = !!(session && session.mode === 'isolated');

    // One tab can visit several domains. The typical case is local client
    // login: sign in at accounts.google.com, the code redirects to
    // 127.0.0.1:8085, then the tab is closed. Looking only at the final
    // address would leave the Google session in the browser. Domains without
    // a policy in the default container are skipped; a custom container
    // treats them as clear on close.
    const touched = Array.isArray(entry.domains)
      ? entry.domains
      : entry.domain
        ? [entry.domain]
        : [];

    for (const domain of touched) {
      const pol = await readPolicy(domain);
      if (!pol && !temporary) continue;

      // 同一个自定义容器可能横跨多个窗口；它自己还有标签页时不算结束。
      if (temporary) {
        const remainingInSession = await countRemaining(domain, session, map);
        if (remainingInSession > 0) continue;
      }

      // Custom container data lives in the virtual jar and namespace, not
      // shared with other containers, so there is no need to wait for "no tab
      // of this domain in the whole browser". Once this container has no tabs
      // left on the domain, its own copy can be cleared.
      const remainingAnywhere = temporary ? 0 : await countAnywhere(domain, map);

      // 默认容器：还有别的窗口/容器开着同一个域，不能动共享的 cookie 和站点数据。
      if (remainingAnywhere > 0) continue;

      // 自定义容器不依赖 autoWipe：关闭即清是它的定义。
      const shouldWipe = temporary || (pol && shouldWipeOnClose(pol, 0));
      if (!shouldWipe) {
        // Cookies and site data are not cleared, but the promise of "no
        // history when visiting" must still hold. handleVisit deletes only
        // when no tab has the address open, and this is that moment (the
        // container has no tab of the domain left), so do it here. Otherwise
        // a user who enabled only "no history on visit" and not "auto clean"
        // would keep the history.
        if (pol && pol.wipeHistory) await history.purge(domain);
        continue;
      }

      await wipeDomain(domain, {
        reason: temporary ? 'temporary-tab-close' : 'tab-close',
        sessionId: session ? session.id : '',
        purgeHistory: temporary ? true : !pol || !!pol.wipeHistory,
        trackPolicy: temporary ? !!pol : true,
        extraOrigins: temporary ? entry.origins || [] : [],
        recordPending: temporary,
      });
    }
    if (temporary) {
      const latest = await readTabMap();
      const still = Object.values(latest).some((e) => e && e.sessionId === session.id);
      if (!still) await isolation.clear(session);
      await isolation.syncRules();
    }
    await updateBadge();
  }

  /**
   * Domains a custom container has finished: clear history and, when needed,
   * shared data. map is the snapshot after closed tabs were removed, used to
   * tell whether the same container has another window.
   */
  async function settleTemporaryDomains(session, domains, map, reason, origins = []) {
    for (const domain of domains) {
      const remainingInSession = await countRemaining(domain, session, map);
      if (remainingInSession > 0) continue; // 同一个自定义容器在别的窗口还有这个域

      const pol = await readPolicy(domain);
      // 自定义容器的虚拟数据只属于自己，不存在"共享 store 里还有别的标签页"的问题。
      await wipeDomain(domain, {
        reason,
        keepTabs: true,
        sessionId: session.id,
        purgeHistory: true,
        trackPolicy: !!pol,
        extraOrigins: origins,
        recordPending: true,
      });
    }
  }

  // 关窗事件和「删除容器」都会来结算同一个窗口，必须合成一次。
  const windowCleanups = new Map();

  function handleWindowRemoved(windowId) {
    const running = windowCleanups.get(windowId);
    if (running) return running;

    const task = (async () => {
      const allSessions = await sessions.list();
      const dedicated =
        allSessions.find((s) => s.mode === 'isolated' && s.windowId === windowId) || null;
      const map = await readTabMap();
      const bySession = new Map();

      for (const [tabId, entry] of Object.entries(map)) {
        if (!entry || entry.windowId !== windowId) continue;

        // 独占窗口里的标签页优先归这个自定义容器；默认容器的条目只删记录。
        const owner =
          dedicated || allSessions.find((s) => s.id === entry.sessionId) || null;
        if (owner && owner.mode === 'isolated') {
          let bucket = bySession.get(owner.id);
          if (!bucket) {
            bucket = {
              session: owner,
              domains: new Set(),
              origins: new Set(),
            };
            bySession.set(owner.id, bucket);
          }
          for (const d of entry.domains || []) bucket.domains.add(d);
          for (const o of entry.origins || []) bucket.origins.add(o);
        }
        delete map[tabId];
        tempTabIds.delete(Number(tabId));
      }
      await writeTabMap(map);

      for (const { session, domains, origins } of bySession.values()) {
        await settleTemporaryDomains(
          session,
          domains,
          map,
          'temporary-window-close',
          [...origins]
        );
        const still = Object.values(map).some((e) => e && e.sessionId === session.id);
        if (!still) await isolation.clear(session);
      }
      await isolation.syncRules();

      // 关掉的窗口里不再需要保留容器的窗口/分组状态。
      for (const s of allSessions) {
        if (s.mode !== 'isolated') continue;
        if (s.windowId === windowId) await sessions.closeWindow(s.id);
        else if (sessions.groupFor(s, windowId) >= 0) {
          await sessions.setGroup(s.id, windowId, -1);
        }
      }

      // 窗口没了，活动标签页可能落到了别的容器上 —— 出口要跟着重算。
      await syncProxyForActiveTab();
      await updateBadge();
    })().finally(() => windowCleanups.delete(windowId));

    windowCleanups.set(windowId, task);
    return task;
  }

  /** 删除没有独占窗口的自定义容器：关掉它的标签页，再按关窗逻辑结算。 */
  async function closeRemainingTemporaryTabs(session) {
    await clearIsolatedTabStorage(await tabsForSession(session), session);
    const map = await readTabMap();
    const tabIds = [];
    const domains = new Set();
    const windows = new Set();
    const origins = new Set();

    for (const [tabId, entry] of Object.entries(map)) {
      if (!entry || entry.sessionId !== session.id) continue;
      tabIds.push(Number(tabId));
      tempTabIds.delete(Number(tabId));
      if (entry.windowId) windows.add(entry.windowId);
      for (const d of entry.domains || []) domains.add(d);
      for (const o of entry.origins || []) origins.add(o);
      delete map[tabId];
    }
    if (!tabIds.length) return;

    await writeTabMap(map);
    for (const id of tabIds) await tabs.remove(id);
    await settleTemporaryDomains(session, domains, map, 'temporary-delete', [...origins]);
    await isolation.clear(session);
    await isolation.syncRules();
    for (const windowId of windows) await sessions.setGroup(session.id, windowId, -1);
  }

  async function handleReplaced(addedTabId, removedTabId) {
    if (tempTabIds.has(Number(removedTabId))) {
      tempTabIds.delete(Number(removedTabId));
      tempTabIds.add(Number(addedTabId));
    }
    const map = await readTabMap();
    if (map[removedTabId]) {
      map[addedTabId] = map[removedTabId];
      delete map[removedTabId];
      await writeTabMap(map);
    }
  }

  /**
   * Whether this address is still open in some tab right now (including
   * pendingUrl). Returns true when unknown: better to keep one history entry
   * than to disturb the back and forward stack of a page.
   */
  async function isOpenInAnyTab(url) {
    try {
      const list = await chrome.tabs.query({});
      return (list || []).some((t) => t && (t.url === url || t.pendingUrl === url));
    } catch {
      return true;
    }
  }

  async function handleVisit(item) {
    const host = hostOf((item && item.url) || '');
    if (!host) return;
    const domain = registrableDomain(host);
    const pol = await readPolicy(domain);
    if (!pol || !pol.wipeHistory) return;

    /*
     * Do not delete an address while it is still open in a tab.
     *
     * `chrome.history.deleteUrl` removes not only the history entry: it also
     * drops the session history entry (back and forward stack) for the same
     * URL. Page scripts calling `history.back()` / `go(-1)` then jump the
     * wrong step. The HTML dialog in GSC after submitting a sitemap pushes a
     * same-URL modal entry and closes it with `go(-1)`; with the previous
     * entry deleted, one `go(-1)` lands on the console home page, and one
     * more goes to the start of history (new tab).
     *
     * So keep it while the tab is open, and let `wipeDomain(purgeHistory)`
     * clear it once all tabs of this container on the domain are closed. At
     * that point no page back or forward stack depends on it.
     */
    if (await isOpenInAnyTab(item.url)) return;

    await history.dropUrl(item.url);
  }

  /** 启动时清扫：上次崩溃/强杀留下的 cookie 在这里收尾。 */
  async function startupSweep() {
    const index = (await store.get(KEYS.domains, [])) || [];
    for (const domain of index) {
      const pol = await readPolicy(domain);
      if (!shouldWipeOnStartup(pol)) continue;
      const list = await cookies.list(domain, { storeId: NORMAL_STORE_ID });
      if (!list.length) continue;
      // 启动阶段标签页可能还没就绪，不动它们，只清数据
      await wipeDomain(domain, {
        reason: 'startup',
        keepTabs: true,
        purgeHistory: !!pol.wipeHistory,
      });
    }
  }

  /* ------------------------------------------------------------ 徽标 / 菜单 */

  async function updateBadge() {
    try {
      if (!chrome.action || !chrome.action.setBadgeText) return;
      const active = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      const session = await sessionForTab((active && active[0]) || null);
      await chrome.action.setBadgeText({ text: session ? badgeText(session.name) : '' });
      /*
       * Badge background is the container color, the same value as the tab
       * group.
       *
       * This is the other half of "cannot tell which container is active":
       * after text becomes "first letter + number", Container 0 and Container
       * 1 still differ only in the last digit, and color is the signal you
       * recognize without reading.
       *
       * Without a container context (about:blank, chrome://) fall back to
       * neutral gray. Do not reuse the previous container's color, which
       * would suggest this page is in that container.
       */
      const hex = (session && GROUP_HEX[session.color]) || '#5F6368';
      if (chrome.action.setBadgeBackgroundColor) {
        await chrome.action.setBadgeBackgroundColor({ color: hex });
      }
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({ color: badgeInk(hex) });
      }
    } catch {
      /* 没有窗口 / API 不可用 */
    }
  }

  async function rebuildMenus() {
    if (!chrome.contextMenus || !chrome.contextMenus.create) return;
    try {
      await chrome.contextMenus.removeAll();
    } catch {
      /* ignore */
    }
    const list = await sessions.list();
    const create = (props) => {
      try {
        chrome.contextMenus.create(props);
      } catch {
        /* 重复 id / 菜单上下文限制 */
      }
    };

    create({ id: 'dc:open', title: t('menu.openLink'), contexts: ['link'] });
    create({ id: 'dc:page', title: t('menu.openPage'), contexts: ['page'] });
    for (const s of list) {
      // The subtitle only says whether this entry uses a virtual jar. The
      // default one says "Default" rather than "Normal": "Normal" reads like
      // a tier (normal vs advanced), while its real identity is "not
      // isolated, the browser's own store", which is the default.
      const suffix = s.mode === 'isolated' ? t('menu.modeIsolated') : t('sess.badgeDefault');
      create({
        id: `dc:open:${s.id}`,
        parentId: 'dc:open',
        title: `${s.name} · ${suffix}`,
        contexts: ['link'],
      });
      create({
        id: `dc:page:${s.id}`,
        parentId: 'dc:page',
        title: `${s.name} · ${suffix}`,
        contexts: ['page'],
      });
    }
    create({
      id: 'dc:side',
      title: t('menu.sidePanel'),
      contexts: ['page', 'link', 'action'],
    });
  }

  /**
   * Open Chrome's own side panel from the context menu. This must be called
   * synchronously.
   *
   * `chrome.sidePanel.open()` requires a user gesture, and the gesture token
   * does not survive `await`. This call used to live in `handleMenuClick()`,
   * which runs on the Promise chain of `enqueue()` (after storage reads).
   * By then the gesture is gone, Chrome rejects, and the catch only logs a
   * console.warn. The UI shows the menu item doing nothing, with no error.
   *
   * Now it is the first call in the onClicked listener, and:
   *
   *   - Open by tabId first. The right click is on that page, which is more
   *     precise than guessing a window. `info.windowId` can be empty in some
   *     versions or contexts, and `open({})` has no target and is always
   *     rejected, which is the real source of "clicked and got a tab".
   *   - Fire both attempts in the same tick. The gesture token is valid only
   *     in this tick: waiting for the first rejection (a promise catch takes
   *     several microtasks) leaves the second attempt without a gesture too,
   *     so it always falls into "open a tab". Both calls are idempotent (same
   *     panel in the same window), so both succeeding just opens it once.
   *   - Only when both fail, fall back to opening a tab, and pass the reason
   *     (`?why=`) so that page can explain why the user sees a page instead
   *     of the side panel. Silent fallback makes the same bug report happen
   *     again.
   *
   * The return value only gets then/catch, no await: `await` would let the
   * gesture expire before the call.
   */
  function openSidePanelFromGesture(info, tab) {
    if (!chrome.sidePanel || !chrome.sidePanel.open) {
      openSidePanelPage(t('err.noSidePanel'));
      return;
    }

    const tabId = (tab && tab.id) || (info && info.tab && info.tab.id) || 0;
    const windowId = (info && info.windowId) || (tab && tab.windowId) || 0;

    const attempts = [];
    if (tabId) attempts.push({ tabId });
    if (windowId) attempts.push({ windowId });
    if (!attempts.length) {
      openSidePanelPage(t('err.noWindow'));
      return;
    }

    let waiting = attempts.length;
    let opened = false;
    const settle = (opts, e) => {
      if (e) console.warn('[crisplogin] side panel open failed', opts, e);
      else opened = true;
      waiting -= 1;
      // 还有一次没落定就先等：可能它才是成功的那个
      if (waiting > 0 || opened) return;
      openSidePanelPage(e && e.message);
    };

    for (const opts of attempts) {
      let pending;
      try {
        pending = chrome.sidePanel.open(opts);
      } catch (e) {
        // 老版本可能是同步抛（返回 undefined）
        settle(opts, e);
        continue;
      }
      if (pending && pending.then) {
        pending.then(
          () => settle(opts, null),
          (e) => settle(opts, e)
        );
      } else {
        settle(opts, null);
      }
    }
  }

  /**
   * Fallback: open the side panel page as a normal tab.
   *
   * `why` is passed in the URL and the page explains it on load, so the user
   * knows it is not their mistake and the reporter gets the reason.
   */
  function openSidePanelPage(why) {
    try {
      const base = chrome.runtime.getURL('src/sidepanel/sidepanel.html');
      const url = why ? `${base}?why=${encodeURIComponent(String(why).slice(0, 200))}` : base;
      const pending = chrome.tabs.create({ url });
      if (pending && pending.catch) pending.catch(() => {});
    } catch {
      /* ignore */
    }
  }

  async function handleMenuClick(info) {
    if (!info || !info.menuItemId) return;
    const id = String(info.menuItemId);
    const match = id.match(/^dc:(open|page):(.+)$/);
    if (!match) return;
    const session = (await sessions.get(match[2])) || (await defaultSession());
    const url = info.linkUrl || info.pageUrl || '';
    if (!url) return;
    try {
      // 右键菜单也是"新建标签页"，同样贴着当前标签页开
      const near = await nearTabAnchor(info.tab && info.tab.id);
      await openInSession(session, url, { active: true, near });
    } catch (e) {
      console.warn('[crisplogin] open link in container failed', e);
    }
  }

  /* -------------------------------------------------------------- 启动 */

  /**
   * Data migration: snapshots move from "shared between containers" to
   * "belonging to one container".
   *
   * Four steps, all once at startup:
   *   1. Snapshots without an owner go to the default container. Old versions
   *      had no owner, and these snapshots were mostly created in the default
   *      container. Without migration they would never be listed.
   *   2. activeProfile / lastProfile in the policy (domain-level pointers)
   *      move into the default container's active / lastProfile. The fields
   *      are removed from the policy whitelist, so one write removes them.
   *   3. Old lock data is deleted. The concept is gone, and keeping it would
   *      be misread by later code.
   *   4. Pointers in each container that refer to another container's
   *      snapshot are cleared. Those pointers come from the sharing era and
   *      stop being valid once ownership is defined (see the comment below).
   */
  async function migrateOwnership() {
    try {
      await vault.adoptOrphans(NORMAL_SESSION_ID);
    } catch (e) {
      console.warn('[crisplogin] adopting orphan snapshots failed', e);
    }

    const index = (await store.get(KEYS.domains, [])) || [];
    const normal = await sessions.getDefault();
    for (const d of index) {
      const raw = await store.get(KEYS.policy(d), null);
      if (!raw) continue;
      const legacyActive = typeof raw.activeProfile === 'string' ? raw.activeProfile : '';
      const legacyLast = typeof raw.lastProfile === 'string' ? raw.lastProfile : '';
      if (normal && (legacyActive || legacyLast)) {
        const list = await vault.list(d, { owner: normal.id });
        const has = (id) => !!id && list.some((p) => p.id === id);
        if (has(legacyActive) && !sessions.activeFor(normal, d)) {
          await sessions.setActive(normal.id, d, legacyActive);
        }
        if (has(legacyLast) && !sessions.lastProfileFor(normal, d)) {
          await sessions.setLastProfile(normal.id, d, legacyLast);
        }
      }
      if (raw.activeProfile !== undefined || raw.lastProfile !== undefined) {
        // Write the normalized result directly instead of calling setPolicy:
        // that path reads the cache first, and the cache may still hold the
        // pre-migration object (the cache is warm during onInstalled). Writing
        // from it would restore the fields just moved and lose the new values.
        const next = normalizePolicy({ ...raw, domain: d });
        await store.set(KEYS.policy(d), next);
        policyCache.set(d, next);
      }
    }

    try {
      await store.del(KEYS.legacyLocks);
    } catch {
      /* 没有就是没有 */
    }

    // 4. Custom containers in older versions recorded the then-shared
    //    snapshot in their active field. Now that snapshots have an owner
    //    (mostly the default container), those pointers refer to another
    //    container's snapshot. Kept, saving a snapshot in the custom
    //    container would fail with "this snapshot does not belong to the
    //    current container". The only test is "exists and belongs to this
    //    container"; otherwise clear it so the container starts with no
    //    snapshot. Its session is still in the virtual jar; save it again.
    try {
      const pruned = await sessions.prunePointers(async (s, domain, id) => {
        const mine = await vault.list(domain, { owner: s.id });
        return mine.some((p) => p.id === id);
      });
      if (pruned) console.info(`[crisplogin] pruned ${pruned} stale snapshot pointers`);
    } catch (e) {
      console.warn('[crisplogin] pruning stale pointers failed', e);
    }
  }

  async function bootstrap({ resetSessionWindows = false } = {}) {
    // First: read the UI language. Later `sessions.ensure()` names the default
    // container (容器0 / Container 0) and `rebuildMenus()` builds the context
    // menu, both using UI language strings. If read late, the UI is Japanese
    // while the default container is still called Container 0.
    await ensureLang();
    try {
      await chrome.storage.session.setAccessLevel?.({
        accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS',
      });
    } catch {
      /* 老版本 Chrome 没有这个方法 */
    }
    const defaults = await store.get(KEYS.defaults, null);
    if (!defaults) await store.set(KEYS.defaults, { ...DEFAULT_POLICY });
    const index = await store.get(KEYS.domains, null);
    if (!index) await store.set(KEYS.domains, []);
    const settings = await store.get(KEYS.settings, null);
    if (!settings) await store.set(KEYS.settings, { ...DEFAULT_SETTINGS });

    try {
      await vault.purgeLegacyLive();
    } catch (e) {
      console.warn('[crisplogin] clearing legacy auto state failed', e);
    }

    await sessions.ensure({ resetWindows: resetSessionWindows });
    await migrateOwnership();
    await isolatedAllowed();
    try {
      tempTabIds.clear();
      for (const item of await listTempTabs()) tempTabIds.add(Number(item.tabId));
      await isolation.syncRules();
    } catch {
      /* DNR 不可用（旧 Chrome / 测试环境） */
    }
    // After a service worker restart Chrome may still hold the previous
    // container's proxy. Align it with the active tab so the egress does not
    // drift on every browser restart.
    await syncProxyForActiveTab();
    // 语言在函数开头就读过了（菜单标题要按界面语言画）
    await rebuildMenus();
    await updateBadge();
  }

  /* ------------------------------------------------------------ 消息路由 */

  function requireDomain(msg) {
    const d = registrableDomain(msg.domain || '');
    if (!d) throw new Error(t('err.noDomain'));
    return d;
  }

  async function handleMessage(msg, sender = null) {
    // If reading the language throws, the UI falls back to English (segment 0
    // of the dictionary). Not fatal, but mixed languages. This is idempotent
    // and reads storage once; later changes arrive through storage.onChanged.
    await ensureLang();
    const type = msg && msg.type;
    switch (type) {
      case 'PING':
        return 'PONG';

      case 'CAPABILITIES': {
        const settings = await getSettings();
        return { isolated: await isolatedAllowed(), sessionMode: settings.sessionMode };
      }

      case 'ISOLATION_CONFIG': {
        const tabId = sender && sender.tab && sender.tab.id;
        if (!tabId) return { active: false, ua: '' };
        const session = await sessionForTabId(tabId);
        const url = msg.url || (sender.tab && sender.tab.url) || 'about:blank';
        const origin = originOf(url);
        // Normal tabs also claim pending cleanups: a closed custom container
        // may have left namespaced storage on this origin, and with the page
        // gone it can only be cleared on the next load.
        const cleanup = origin ? await takePendingStorageCleanup(origin) : [];
        // UA 跟隔离无关：默认容器也可能配了假 UA，页面 JS 照样要看到它。
        const ua = uaStringFor(session && session.ua);
        if (!isIsolated(session)) return { active: false, ua, cleanup };
        return {
          active: true,
          ua,
          sessionId: session.id,
          token: isolation.sessionToken(session),
          shadowKey: shadowKey(session),
          origin,
          cookies: origin ? await isolation.shadowForOrigin(session, origin) : [],
          cleanup,
        };
      }

      case 'ISOLATION_COOKIE_SET': {
        const tabId = sender && sender.tab && sender.tab.id;
        const session = tabId ? await sessionForTabId(tabId) : null;
        if (!isIsolated(session)) return { ok: false };
        const ok = await isolation.setFromPage(session, msg.url || '', msg.cookieString || '');
        return { ok };
      }

      case 'STATUS': {
        const tabId = msg.tabId || (sender && sender.tab && sender.tab.id);
        let domain = msg.domain || '';
        if (!domain && tabId) {
          try {
            const tab = await chrome.tabs.get(tabId);
            domain = registrableDomain(hostOf(tab.url || ''));
          } catch {
            /* ignore */
          }
        }
        return statusFor(requireDomain({ domain }), {
          tabId,
          windowId: msg.windowId,
          sessionId: msg.sessionId,
        });
      }

      case 'OVERVIEW':
        return overview();

      case 'PENDING_FOR_TAB': {
        const tabId = (sender && sender.tab && sender.tab.id) || msg.tabId;
        return pendingForTab(tabId);
      }

      /* ---- 容器 ---- */

      case 'SESSIONS': {
        const session = await sessionFromMessage(msg, sender);
        const settings = await getSettings();
        return {
          current: session ? await sessionView(session, { currentId: session.id }) : null,
          sessions: await listSessionViews(session ? session.id : ''),
          settings,
          proxies: await proxyPayload(),
          license: await license.state(),
          review: await reviewView(),
          capabilities: {
            isolated: await isolatedAllowed(),
            sessionMode: settings.sessionMode,
            tempNewWindow: !!settings.tempNewWindow,
          },
        };
      }

      case 'CREATE_SESSION':
        return createSession(msg);

      case 'COPY_SESSION': {
        if (!msg.id) throw new Error(t('err.missingId'));
        return copySession(msg.id, msg.tabId);
      }

      case 'RENAME_SESSION': {
        if (!msg.id) throw new Error(t('err.missingId'));
        return renameSession(msg.id, msg.name);
      }

      /**
       * Container color (`blue` / `red` / …, values in `shared/colors.js`).
       *
       * Color is not decoration: the badge background and the tab group color
       * both derive from it, so a color change must refresh both at once.
       * Otherwise the card turns green while the badge stays blue.
       */
      case 'SET_SESSION_COLOR': {
        if (!msg.id) throw new Error(t('err.missingId'));
        return setSessionColor(msg.id, msg.color);
      }

      case 'DELETE_SESSION': {
        if (!msg.id) throw new Error(t('err.missingId'));
        return deleteSession(msg.id);
      }

      case 'ACTIVATE_SESSION': {
        const session = await sessions.get(msg.id);
        if (!session) throw new Error(t('err.noSession'));
        await activateSession(session, msg.tabId);
        await updateBadge();
        return sessionView(session, { currentId: session.id });
      }

      /**
       * Browser UA of the container (preset id from the dropdown, '' = no
       * change).
       *
       * Three places change together, or they contradict each other: request
       * headers `user-agent` and Client Hints (`sec-ch-ua*`) via DNR, and
       * `navigator.*` in the page via the MAIN-world ua-shim. All three derive
       * from one preset (`shared/ua.js`), so the headers and JS never disagree.
       * Rules are rebuilt immediately, but loaded pages change only on reload.
       */
      case 'SET_SESSION_UA': {
        // PRO: changing UA is "faking what this browser looks like", a paid
        // feature. Only changing is gated, not using: after a downgrade,
        // removing a fake UA already in effect would change the user's
        // fingerprint without consent, which is worse than keeping it (it can
        // log the user out or trigger risk controls).
        //
        // The test is "is the new value a real preset", not "does this message
        // have a ua field": "no change" in the dropdown sends an empty string,
        // which is a revoke and must still work after a downgrade. An
        // unconditional requirePro() would trap the user in a state they
        // cannot leave.
        const ua = normalizeUaId(msg.ua);
        if (ua) await requirePro();
        const session = await sessionFromMessage(msg, sender);
        if (!session) throw new Error(t('err.noSession'));
        const updated = await sessions.update(session.id, { ua });
        await isolation.scheduleRules();
        return sessionView(updated || session, { currentId: session.id });
      }

      /**
       * Open the current page in another container ("Bring" in the UI).
       *
       * `carryState` is "with state": move the session of the current
       * container on this domain (cookies and page storage) into the target
       * container, then open the page. It moves the current state, not a
       * snapshot, so the source container may have no snapshot, and the target
       * container does not show a snapshot as in use.
       */
      case 'OPEN_IN_SESSION': {
        const session = (await sessions.get(msg.id)) || (await defaultSession());
        const near = await nearTabAnchor(msg.tabId);
        const url = msg.url || '';
        const active = msg.active !== false;

        if (msg.carryState) {
          // PRO: "with state" moves a session across containers, a paid
          // feature. It is still shown in the menu so the user knows it
          // exists; the gate applies on click.
          await requirePro();
          const domain = registrableDomain(hostOf(url));
          if (!domain) throw new Error(t('err.notWebPage'));
          // 源容器是发起操作的那一个（界面传 sessionId，兜底按 tabId 反查）
          const from = await sessionFromMessage(msg, sender);
          if (!from) throw new Error(t('err.noCurrentSession'));
          const r = await carryState(domain, from, session, { url, anchor: near });
          await updateBadge();
          return {
            session: sessionView(session, { currentId: session.id }),
            tabId: r.tabId || 0,
            carried: true,
          };
        }

        const tab = await openInSession(session, url, { active, near });
        await updateBadge();
        return { session: sessionView(session, { currentId: session.id }), tabId: tab ? tab.id : 0 };
      }

      /**
       * The list of account URLs for this container ("Sites" on a card).
       *
       * A separate request instead of part of STATUS: STATUS is computed for
       * the current site, while this list spans all sites and is needed only
       * when the menu is opened.
       */
      case 'SESSION_SITES': {
        const session = (await sessions.get(msg.id)) || (await defaultSession());
        if (!session) throw new Error(t('err.noSession'));
        return { session: sessionView(session, { currentId: session.id }), sites: await sitesForSession(session) };
      }

      /**
       * Open a page of a site in a container, applying the previously chosen
       * snapshot first if needed.
       *
       * Difference from `OPEN_IN_SESSION` (bring): that moves the state of
       * the current page, this moves a snapshot saved by this container
       * itself. One crosses containers, the other does not.
       */
      case 'OPEN_SITE_IN_SESSION': {
        // PRO：「选择快照站点」这一层菜单照常展开，真正开的时候才拦。
        await requirePro();
        const session = (await sessions.get(msg.id)) || (await defaultSession());
        if (!session) throw new Error(t('err.noSession'));
        return openSiteInSession(session, {
          domain: msg.domain,
          url: msg.url,
          snapshotId: msg.snapshotId || '',
          tabId: msg.tabId || (sender && sender.tab && sender.tab.id) || 0,
        });
      }

      /* ---- 代理 ---- */

      /**
       * Proxy library and the entry actually in effect right now.
       *
       * `state.appliedProxyId` is what has been written to Chrome, which is
       * different from "which entry this container has". When several
       * containers use different proxies, only the active tab's one is real.
       * The UI marks "active" based on the former.
       */
      case 'PROXIES':
        return proxyPayload();

      case 'SAVE_PROXY': {
        const input = msg.proxy || {};
        // 免费档：代理库最多 1 条。改已有的那一条不算新增。
        if (!input.id || !(await proxy.get(input.id))) await assertCanAddProxy();
        const saved = await proxy.save(input);
        return { proxy: proxySummary(saved), ...(await proxyPayload()) };
      }

      /**
       * Save a batch (several nodes checked in a Clash config).
       *
       * Why not let the UI loop SAVE_PROXY: each call runs `proxyPayload()`
       * (asking Chrome who controls the proxy, recomputing every container's
       * egress), so importing 10 nodes would do 10 full refreshes. Here the
       * payload is returned once after saving, and failed entries are
       * reported. A partial failure is harder to notice than a total one, and
       * without reporting the user thinks everything was imported.
       */
      case 'SAVE_PROXIES': {
        const list = Array.isArray(msg.proxies) ? msg.proxies : [];
        if (!list.length) throw new Error(t('err.noProxies'));
        const failed = [];
        let saved = 0;
        for (const item of list) {
          try {
            /*
             * Free tier allows 1 entry: store up to the limit and record the
             * rest in failed. Rejecting the whole batch is simpler, but the
             * user sees "imported Clash config, nothing came in" while they
             * were entitled to 1 entry. The failure reason goes into failed,
             * and the UI already shows the first reason.
             */
            const id = String((item && item.id) || '');
            if (!id || !(await proxy.get(id))) await assertCanAddProxy();
            await proxy.save(item || {});
            saved++;
          } catch (e) {
            failed.push((e && e.message) || String(e));
          }
        }
        return { saved, failed, ...(await proxyPayload()) };
      }

      case 'DELETE_PROXY': {
        if (!msg.id) throw new Error(t('err.missingId'));
        const id = String(msg.id);
        const wasApplied = proxy.state().appliedProxyId === id;
        // 绑着它的容器一起解绑：代理没了，容器不该留一个指向空处的指针。
        let released = 0;
        for (const s of await sessions.list()) {
          if (s.proxyId !== id) continue;
          await sessions.update(s.id, { proxyId: '' });
          released++;
        }
        await proxy.remove(id);
        // 删的正是生效中的那条 → 立刻按"活动标签页所属容器"重算（通常回落成直连）
        if (wasApplied) await syncProxyForActiveTab();
        return { removed: true, released, ...(await proxyPayload()) };
      }

      /**
       * Change a container's egress.
       *
       * Recompute from the active tab right after: if the container changed
       * is the active one, the proxy takes effect now; if it is another
       * container, the key is unchanged and apply takes the unchanged branch,
       * so nothing happens.
       */
      case 'SET_SESSION_PROXY': {
        const session = await sessionFromMessage(msg, sender);
        if (!session) throw new Error(t('err.noSession'));
        const id = String(msg.proxyId || '');
        if (id && !(await proxy.get(id))) throw new Error(t('err.proxyMissing'));
        const updated = (await sessions.update(session.id, { proxyId: id })) || session;
        await syncProxyForActiveTab();
        return { session: await sessionView(updated, { currentId: session.id }), ...(await proxyPayload()) };
      }

      case 'GET_SETTINGS':
        return getSettings();

      case 'SET_SETTINGS': {
        const patch = msg.patch || {};
        /*
         * Two PRO switches: turning on requires PRO, turning off is always
         * allowed.
         *
         * Gating only "on" is deliberate. A downgraded user must still be
         * able to switch off what is already on, otherwise they are stuck in
         * a state they cannot leave.
         */
        if (patch.nearTab === true || patch.tempNewWindow === true) await requirePro();
        const before = await getSettings();
        const next = await setSettings(patch);
        // The grouping switch takes effect immediately: turning it off ungroups
        // now, turning it on regroups custom container tabs. Only when the
        // value really changed; changing "new window for custom containers"
        // must not reorder tab groups.
        if (next.autoGroup !== before.autoGroup) {
          if (next.autoGroup) await applyGroupingAll();
          else await ungroupAll();
        }
        // Turning off "block network on container switch" must remove the
        // rules now, otherwise the user thinks it is off while blocking
        // continues. Same for the lower tier switch: on blocks more now, off
        // unblocks now.
        if (
          next.proxyFreeze !== before.proxyFreeze ||
          next.freezeInactive !== before.freezeInactive
        ) {
          await syncNetworkFreeze();
        }
        await updateBadge();
        return next;
      }

      /* ---- 快照 / 切号 ---- */

      case 'CAPTURE': {
        // 保存当前账号：已有当前快照就刷新它，否则新建
        const domain = requireDomain(msg);
        await ensurePolicy(domain);
        const session = await sessionFromMessage(msg, sender);
        const active = await writableActiveId(session, domain);
        return snapshotDomain(domain, msg.label, {
          profileId: active,
          sessionId: session ? session.id : '',
        });
      }

      case 'CREATE_SNAPSHOT':
      case 'SNAPSHOT': {
        const domain = requireDomain(msg);
        await ensurePolicy(domain);
        const session = await sessionFromMessage(msg, sender);
        return snapshotDomain(domain, msg.label, {
          sessionId: session ? session.id : '',
          forceNew: true,
        });
      }

      case 'UPDATE_SNAPSHOT': {
        const domain = requireDomain(msg);
        await ensurePolicy(domain);
        const session = await sessionFromMessage(msg, sender);
        const id =
          msg.id ||
          (await writableActiveId(session, domain)) ||
          '';
        if (!id) throw new Error(t('err.noSnapshotToUpdate'));
        return snapshotDomain(domain, msg.label, {
          profileId: id,
          sessionId: session ? session.id : '',
        });
      }

      case 'COPY_SNAPSHOT': {
        const domain = requireDomain(msg);
        if (!msg.id) throw new Error(t('err.missingId'));
        const session = await sessionFromMessage(msg, sender);
        return copyProfile(domain, msg.id, { sessionId: session ? session.id : '' });
      }

      case 'WIPE': {
        const domain = requireDomain(msg);
        await ensurePolicy(domain);
        const session = await sessionFromMessage(msg, sender);
        return wipeDomain(domain, {
          purgeCache: !!msg.purgeCache,
          reason: 'manual',
          sessionId: session ? session.id : '',
        });
      }

      case 'LOGOUT':
      case 'LOGOUT_SNAPSHOT': {
        const domain = requireDomain(msg);
        const session = await sessionFromMessage(msg, sender);
        return logoutDomain(domain, {
          sessionId: session ? session.id : '',
          capture: msg.capture !== false,
        });
      }

      case 'SWITCH': {
        const domain = requireDomain(msg);
        await ensurePolicy(domain);
        const session = await sessionFromMessage(msg, sender);
        return switchAccount(domain, msg.label, { sessionId: session ? session.id : '' });
      }

      case 'RESTORE':
      case 'RESTORE_SNAPSHOT': {
        const domain = requireDomain(msg);
        if (!msg.id) throw new Error(t('err.missingId'));
        const session = await sessionFromMessage(msg, sender);
        return restoreDomain(domain, msg.id, {
          sessionId: session ? session.id : '',
          tabId: msg.tabId || (sender && sender.tab && sender.tab.id),
        });
      }

      case 'DELETE_SNAPSHOT':
      case 'DELETE_PROFILE': {
        const domain = requireDomain(msg);
        const session = await sessionFromMessage(msg, sender);
        return deleteProfile(domain, msg.id, { sessionId: session ? session.id : '' });
      }

      case 'RENAME_SNAPSHOT':
      case 'RENAME_PROFILE': {
        const domain = requireDomain(msg);
        const session = await sessionFromMessage(msg, sender);
        return renameProfile(domain, msg.id, msg.label, {
          sessionId: session ? session.id : '',
        });
      }

      case 'PROFILES': {
        if (msg.domain) {
          const session = await sessionFromMessage(msg, sender);
          return profilesFor(requireDomain(msg), session ? session.id : '');
        }
        return allProfiles();
      }

      case 'SET_POLICY': {
        const domain = requireDomain(msg);
        const patch = msg.patch || {};
        /**
         * "Auto snapshot" applies to custom containers only (the default
         * container is the main container, and its session must not be
         * replaced automatically). So it cannot be turned on for the default
         * container; the switch is disabled in the UI and checked here too,
         * otherwise "not available" is only paint. Turning it off is always
         * allowed, which is the safe direction.
         */
        if (patch.autoSnapshot === true) {
          const session = await sessionFromMessage(msg, sender);
          if (!isIsolated(session)) throw new Error(t('err.autoSnapIsolatedOnly'));
        }
        return setPolicy(domain, patch);
      }

      /**
       * "Lock" is removed: snapshots belong to containers, other containers
       * cannot see them at all, so no explicit "this one is mine" declaration
       * is needed.
       */
      case 'REMOVE_POLICY': {
        const domain = requireDomain(msg);
        await removePolicy(domain);
        return { ok: true };
      }

      case 'LIST_POLICIES':
        return listPolicies();

      case 'GET_DEFAULTS':
        return getDefaults();

      case 'SET_DEFAULTS': {
        const next = normalizePolicy({ ...(await getDefaults()), ...(msg.patch || {}) });
        await store.set(KEYS.defaults, next);
        return next;
      }

      case 'PURGE_ALL': {
        const list = await listPolicies();
        const reports = [];
        for (const item of list) {
          reports.push(await wipeDomain(item.domain, { reason: 'purge-all' }));
        }
        return reports;
      }

      case 'CLEAR_EVERYTHING':
        await webdata.clearEverything();
        return { ok: true };

      case 'CLEAR_FORM_DATA':
        await webdata.clearFormData();
        return { ok: true };

      /* ---- 快照库 ---- */

      case 'VAULT_STATE':
        return vault.state();

      case 'VAULT_ENABLE':
        await vault.enable(String(msg.passphrase || ''));
        return vault.state();

      case 'VAULT_UNLOCK':
        await vault.unlock(String(msg.passphrase || ''));
        return vault.state();

      case 'VAULT_CHANGE':
        await vault.change(String(msg.oldPass || ''), String(msg.newPass || ''));
        return vault.state();

      case 'VAULT_DISABLE':
        await vault.disable(String(msg.passphrase || ''));
        return vault.state();

      /*
       * Encrypted backup.
       *
       * Encryption runs in the background, not in the options page: a full
       * backup has hundreds of cookies, and encrypting in the page would move
       * all plaintext through the DOM process. The service worker already
       * holds this data (it applies snapshots all the time). The page only
       * collects a passphrase and saves a file.
       *
       * The passphrase is not persisted, not logged and not echoed back; it is
       * used and discarded.
       */
      case 'BACKUP_EXPORT': {
        const bundle = await backupBundle();
        try {
          return { file: await encryptBundle(bundle, msg.password), counts: bundle.counts };
        } catch (e) {
          // 口令太短也走同一张表：不然 toast 上写的是 `passShort`
          if (e instanceof BackupError) throw backupErrorText(e);
          throw e;
        }
      }

      /**
       * Import a full backup in two steps.
       *
       * `plan: true` only decrypts and checks duplicates, writing nothing:
       * until the user decides overwrite or skip, nothing in the store should
       * change. A full backup can have dozens of duplicate labels, so asking
       * one by one is not practical; the UI asks once with this list and
       * sends the decision back.
       *
       * `conflict` has three values: `skip` / `overwrite` / default (old
       * behavior, append all).
       */
      case 'BACKUP_IMPORT': {
        const { bundle, data } = await readBackupFile(msg.file, msg.password);
        if (msg.plan) {
          const ownerOf = await ownerResolver(data.sessions);
          return {
            counts: bundle.counts || null,
            conflicts: await snapshotConflicts(data.snapshots, ownerOf),
          };
        }
        const conflict =
          msg.conflict === 'overwrite' ? 'overwrite' : msg.conflict === 'skip' ? 'skip' : 'append';
        const r = await importBundle(bundle, { conflict });
        await rebuildMenus();
        await updateBadge();
        return r;
      }

      /**
       * Export one account (one snapshot).
       *
       * Passphrase required: the file holds the complete session of the
       * account. Same format as a full backup, so the file imports through
       * both "Import snapshot" and "Import data".
       */
      case 'SNAPSHOT_EXPORT': {
        const domain = requireDomain(msg);
        if (!msg.id) throw new Error(t('err.missingId'));
        return exportSnapshot(domain, msg.id, {
          sessionId: msg.sessionId || '',
          password: msg.password,
        });
      }

      /**
       * Import a snapshot file (one account, or a full backup).
       *
       * Also two steps: `plan` only checks duplicates, `apply` writes.
       * `sessionId` is the container whose menu was right-clicked; when the
       * container in the file cannot be resolved here, snapshots land there,
       * which is closer to the user's intent than silently using the default
       * container.
       */
      case 'SNAPSHOT_IMPORT': {
        const { data } = await readBackupFile(msg.file, msg.password);
        if (!data.snapshots.length) {
          // Same error as readBackupFile throws, with the same code: the UI
          // uses it to tell "not a file from this extension" from "wrong
          // passphrase".
          const err = new Error(t('bk.foreign'));
          err.code = 'foreign';
          throw err;
        }
        const ownerOf = await ownerResolver(data.sessions, msg.sessionId || NORMAL_SESSION_ID);
        if (msg.plan) return { conflicts: await snapshotConflicts(data.snapshots, ownerOf) };
        const r = await writeSnapshots(data.snapshots, {
          ownerOf,
          mode: msg.overwrite === true ? 'overwrite' : 'skip',
        });
        await rebuildMenus();
        await updateBadge();
        return r;
      }

      /* ---- 授权 ---- */

      case 'LICENSE_STATE':
        return license.state();

      case 'LICENSE_ACTIVATE': {
        const r = await license.activate(msg.code);
        if (!r.ok) {
          const err = new Error(r.reason || t('lic.errOther'));
          err.code = 'LICENSE';
          throw err;
        }
        return license.state();
      }

      case 'LICENSE_DEACTIVATE':
        await license.deactivate();
        return license.state();

      /* ---- 评价提示 ---- */

      case 'REVIEW_SNOOZE': {
        const st = await readReview();
        st.due = false;
        st.snoozedUntil = Date.now() + REVIEW_SNOOZE_MS;
        await store.set(KEYS.review, st);
        return reviewView();
      }

      case 'REVIEW_RATED': {
        const st = await readReview();
        st.due = false;
        st.ratedAt = Date.now();
        await store.set(KEYS.review, st);
        return reviewView();
      }

      case 'OPEN_OPTIONS': {
        /*
         * With `section`, open the options page at a given section
         * (`#license`).
         *
         * Why not `openOptionsPage()`: it takes no hash and opens at the top,
         * while the user came from "this is a PRO feature" and wants the
         * license section. tabs.create opens the URL with the hash, and the
         * options page reads location.hash in main() and scrolls there.
         *
         * The whitelist cleanup (lowercase letters and hyphens only) is not a
         * security measure; it prevents a value like `#../../` from breaking
         * the URL.
         */
        const section = String(msg.section || '').replace(/[^a-z-]/g, '');
        if (section && chrome.tabs && chrome.tabs.create) {
          await chrome.tabs.create({
            url: `${chrome.runtime.getURL('src/options/options.html')}#${section}`,
          });
          return { ok: true, section };
        }
        await chrome.runtime.openOptionsPage?.();
        return { ok: true, section: '' };
      }

      case 'OPEN_SIDE_PANEL': {
        if (chrome.sidePanel && chrome.sidePanel.open) {
          await chrome.sidePanel.open({ windowId: msg.windowId });
        }
        return { ok: true };
      }

      default:
        throw new Error(t('err.unknownType', { type }));
    }
  }

  let chain = Promise.resolve();
  function enqueue(fn) {
    chain = chain.then(fn).catch((e) => console.warn('[crisplogin]', e));
    return chain;
  }

  function start() {
    bootstrap().catch(() => {});
    /*
     * License: schedule a heartbeat and a refresh only when expired.
     *
     * In start() rather than bootstrap() because start() runs on every
     * service worker wake, while bootstrap() does heavy work only on install
     * or browser start. Refresh is throttled (see license.js), so calling it
     * on every wake is safe.
     */
    license.start();
    /* One app_start per service worker lifetime. It answers "are people who
       installed still using it". It is a no-op when analytics is not
       configured, so no condition is needed here. */
    analytics.trackStart();
    // Every service worker wake is a new life: query the active tab of every
    // window first, otherwise the first Cmd+T after waking has no anchor.
    enqueue(() => seedActiveTabs());

    // When the UI language changes, the context menu titles must follow.
    // Otherwise switching settings to Japanese leaves the menu in English.
    // Menus are static structures stored by Chrome, so they are removed and
    // rebuilt in full.
    onLangChange(() => enqueue(() => rebuildMenus()));
    if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
      try {
        chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
      } catch {
        /* ignore */
      }
    }

    chrome.runtime.onInstalled.addListener(() => {
      enqueue(() => bootstrap({ resetSessionWindows: true }));
    });
    chrome.runtime.onStartup.addListener(() => {
      enqueue(() => bootstrap({ resetSessionWindows: true }));
      enqueue(() => startupSweep());
    });

    chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      if (!changeInfo) return;
      // 只在 url 变化或加载完成时落一次，避免一次导航写四遍
      if (changeInfo.url || changeInfo.status === 'complete') {
        enqueue(() => recordTab(tabId, tab));
      }
      if (changeInfo.status === 'complete') {
        enqueue(() => refreshStorageCache(tab));
        enqueue(() => maybeAutoSwitch(tab));
        enqueue(() => maybeAutoRestore(tab));
        enqueue(() => maybeGroupTab(tabId, tab));
        enqueue(() => syncProxyForActiveTab(tab && tab.windowId));
        enqueue(() => updateBadge());
      }
    });
    chrome.tabs.onCreated.addListener((tab) => {
      if (!tab) return;
      // 先摆位置再登记：`maybeGroupTab` 会按标签组重排，顺序反了位置会被抢走
      enqueue(() => repositionNewTab(tab));
      enqueue(() => recordTab(tab.id, tab));
      enqueue(() => maybeGroupTab(tab.id, tab));
      // 新标签页如果抢到了焦点，出口就该换 —— 否则它第一次请求走的是上一页的代理
      enqueue(() => syncProxyForActiveTab(tab.windowId));
      enqueue(() => updateBadge());
    });
    chrome.tabs.onActivated.addListener((info) => {
      if (info) enqueue(() => rememberActiveTab(info.windowId, info.tabId));
      // 切标签页 = 可能切了容器 → 换出口。这是"每个容器一个代理"的主入口。
      enqueue(() => syncProxyForActiveTab(info && info.windowId));
      enqueue(() => updateBadge());
    });
    chrome.tabs.onRemoved.addListener((tabId, info) => {
      // 锚点没了就清掉，别让下一次 Cmd+T 去贴一个已经关掉的标签页
      if (info && info.windowId != null && lastActiveTab.get(info.windowId) === tabId) {
        lastActiveTab.delete(info.windowId);
      }
      // 关闭整个窗口时由 handleWindowRemoved 统一结算；否则每个 tab 都会算一次。
      if (info && info.isWindowClosing) return;
      enqueue(async () => {
        await handleTabRemoved(tabId);
        // The tab is gone, so the frozen set changed. Without recomputing,
        // Chrome keeps the block rule for this tabId, and when the id is
        // reused by another tab, that tab cannot reach the network.
        await syncNetworkFreeze();
      });
    });
    chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
      enqueue(() => handleReplaced(addedTabId, removedTabId));
    });
    if (chrome.tabs.onAttached) {
      chrome.tabs.onAttached.addListener((tabId) => {
        enqueue(async () => {
          try {
            const tab = await chrome.tabs.get(tabId);
            await recordTab(tabId, tab);
            await maybeGroupTab(tabId, tab);
          } catch {
            /* ignore */
          }
        });
      });
    }

    if (chrome.windows) {
      if (chrome.windows.onRemoved) {
        chrome.windows.onRemoved.addListener((windowId) => {
          enqueue(() => handleWindowRemoved(windowId));
        });
      }
      if (chrome.windows.onFocusChanged) {
        chrome.windows.onFocusChanged.addListener((windowId) => {
          // 换了窗口 = 换了活动标签页 = 可能换了容器 → 换出口
          enqueue(() => syncProxyForActiveTab(windowId > 0 ? windowId : 0));
          enqueue(() => updateBadge());
        });
      }
    }

    chrome.history.onVisited.addListener((item) => {
      enqueue(() => handleVisit(item));
    });

    if (chrome.contextMenus && chrome.contextMenus.onClicked) {
      chrome.contextMenus.onClicked.addListener((info, tab) => {
        // The side panel item must call in the listener: the gesture token
        // does not survive await, and once inside the enqueue promise chain
        // it never opens (see openSidePanelFromGesture).
        if (info && info.menuItemId === 'dc:side') {
          openSidePanelFromGesture(info, tab);
          return;
        }
        enqueue(() => handleMenuClick(info));
      });
    }

    // 只观察，不阻断：DNR 负责移除真实 jar 的 Set-Cookie，这里把原始头收进虚拟 jar。
    if (chrome.webRequest && chrome.webRequest.onHeadersReceived) {
      const listener = (details) => {
        if (!details || !tempTabIds.has(Number(details.tabId))) return;
        enqueue(() => isolation.observeResponse(details));
      };
      try {
        chrome.webRequest.onHeadersReceived.addListener(
          listener,
          { urls: ['<all_urls>'] },
          ['responseHeaders', 'extraHeaders']
        );
      } catch {
        try {
          chrome.webRequest.onHeadersReceived.addListener(
            listener,
            { urls: ['<all_urls>'] },
            ['responseHeaders']
          );
        } catch {
          /* 旧环境不支持观察响应头 */
        }
      }
    }

    /*
     * Proxy authentication: `fixed_servers` has no credentials field, and
     * `Proxy-Authorization` is not handled by DNR modifyHeaders. The only
     * entry is here, handing out credentials on a proxy challenge.
     *
     * Only `details.isProxy` challenges are handled. Answering a page's own
     * 401 would turn site login prompts into "nothing appears, request
     * fails", one of the hardest bugs to trace. Credentials are never logged
     * and never stored in snapshots.
     */
    if (chrome.webRequest && chrome.webRequest.onAuthRequired) {
      const listener = (details, callback) => {
        const done = typeof callback === 'function' ? callback : () => {};
        if (!details || !details.isProxy || !details.challenger) {
          done({});
          return;
        }
        proxy
          .credentialsFor(details.challenger.host, details.challenger.port)
          .then((cred) => done(cred ? { authCredentials: cred } : {}))
          .catch(() => done({}));
      };
      try {
        chrome.webRequest.onAuthRequired.addListener(listener, { urls: ['<all_urls>'] }, [
          'asyncBlocking',
        ]);
      } catch (e) {
        console.warn('[crisplogin] proxy auth unavailable', e);
      }
    }

    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      /* Analytics is recorded at this layer, not inside handleMessage: this
         is the single entry point, while handleMessage has many early return
         branches (PRO rejected, invalid domain, ...) and recording inside
         would miss the failure half. And "blocked by PRO" is exactly the step
         a conversion funnel must see. */
      const action = msg && msg.type;
      handleMessage(msg, sender).then(
        (data) => {
          analytics.trackAction(action, { ok: true });
          sendResponse({ ok: true, data });
        },
        (err) => {
          const message = err && err.message ? err.message : String(err);
          const code = err && err.code ? String(err.code) : '';
          analytics.trackAction(action, { ok: false, code });
          /*
           * code has a few agreed values: VAULT_LOCKED / PRO / LICENSE /
           * foreign / version / pass / passShort. The UI uses it to decide
           * between an upgrade prompt and a plain error toast.
           *
           * Previously only VAULT_LOCKED was forwarded and every other code
           * was dropped, so clicking a PRO feature showed a plain error and
           * the user did not know an upgrade was needed.
           */
          sendResponse({
            ok: false,
            error: message,
            code: code || undefined,
          });
        }
      );
      return true; // 异步响应
    });
  }

  // 导出内部函数供测试直接驱动
  return {
    start,
    handleMessage,
    wipeDomain,
    snapshotDomain,
    switchAccount,
    logoutDomain,
    restoreDomain,
    statusFor,
    overview,
    profilesFor,
    allProfiles,
    sitesForSession,
    openSiteInSession,
    copyProfile,
    renameProfile,
    deleteProfile,
    recordTab,
    refreshStorageCache,
    maybeAutoSwitch,
    maybeAutoRestore,
    handleTabRemoved,
    handleWindowRemoved,
    handleVisit,
    startupSweep,
    bootstrap,
    listPolicies,
    setPolicy,
    readPolicy,
    removePolicy,
    getSettings,
    setSettings,
    isolatedAllowed,
    cookieStoreFor,
    sessionForTab,
    listSessionViews,
    createSession,
    copySession,
    renameSession,
    deleteSession,
    activateSession,
    openInSession,
    ensureSessionWindow,
    applyGroupingAll,
    ungroupAll,
    maybeGroupTab,
    rebuildMenus,
    handleMenuClick,
    updateBadge,
    pendingForTab,
    sessions,
    flush: async () => {
      // 队列会在执行过程中继续追加任务，等它彻底安静下来再返回
      let prev;
      do {
        prev = chain;
        await prev.catch(() => {});
      } while (prev !== chain);
    },
    _sleep: sleep,
  };
}
