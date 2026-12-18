/**
 * 应用编排层 —— 所有 chrome API 的调用都收敛在这里。
 *
 * 依赖注入（createApp(chrome)）是刻意的：service-worker.js 只负责把 chrome 传进来，
 * 于是这份真实代码可以被 Node 直接载入、喂假 chrome 做回归测试，
 * 不需要把逻辑抄一份到测试里。
 *
 * 产品上是四件事，共用同一个底座（"这个域在浏览器里到底留下了什么"）：
 *
 *   容器 —— 一个可命名的工作容器。
 *           自定义容器 = 当前窗口里的标签页（可选独立普通窗口），用 DNR 虚拟
 *           cookie jar + 页面存储命名空间与其他容器隔离；关闭窗口或关掉该域
 *           最后一个标签页时只清它自己的虚拟数据与历史。
 *           默认容器 = 普通窗口里的标签组，共享 Chrome 默认 cookie store，
 *           按「自动清理」开关结算。
 *           两者都**不使用** Chrome 无痕窗口，也不是 Chrome profile 级隔离。
 *   快照 —— 某个域的全部 cookie + 每个 origin 的 localStorage / sessionStorage。
 *   切号 —— 快照之间切换：存回旧号 → 抹掉 → 灌回新号。
 *   清理 —— 默认容器里关掉该域最后一个标签页就结算；自定义容器按自己的标签页
 *           结算，不碰真实 cookie / 站点数据。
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
   * 新标签页开在当前标签页右边（"临近 Tab"）。
   * 关掉时 Chrome 的默认行为是追加到标签栏最末尾 —— 中间可能隔着别的容器的
   * 好几个标签页，回头找它得横跨半条标签栏。
   */
  nearTab: false,
  /**
   * 界面主题：auto | light | dark。
   *
   * 存在设置里（而不是只认 prefers-color-scheme）是因为用户会想"我在系统深色下
   * 也把扩展保持亮色"。真正的落地在 `src/shared/theme.js`：每个页面在 <head> 里
   * 先按 localStorage 的镜像上一遍，避免闪一下白。
   */
  theme: 'auto',
  /**
   * 切走容器时，把**出口和当前生效出口不一样**的容器的标签页断网。
   *
   * 为什么需要：Chrome 的代理设置全局一份。切到容器 2 之后，容器 1 的后台标签页
   * 只要发起新连接（视频切片、轮询、API 调用），就会从容器 2 的出口出去 ——
   * 两个本该分开的账号共用一个 IP。已经建立的连接切不走，但空闲连接会被回收，
   * 所以"下一个请求"一定会串。
   *
   * 判定看的是**出口是否相同**，不是"配没配代理"：
   * - 两个容器共用同一条代理时，切来切去并不会串，断它们纯属打扰；
   * - 反过来"活动容器配了代理、后台容器直连"照样会串（直连容器的请求会从代理出去），
   *   但那一档的代价是默认容器也跟着断网，所以单独放在 freezeInactive 里让用户选。
   */
  proxyFreeze: true,
  /**
   * 连**没配代理**的不活动容器也一起冻结（`proxyFreeze` 的下沉一档）。
   *
   * 默认关：一开就等于"只要在代理容器里，默认容器就上不了网"，打扰面太大。
   * 打开后语义变成"不活动容器一律断网"，适合"默认容器也不许沾代理出口"的场景。
   */
  freezeInactive: false,
  /**
   * 导入时撞上「同域名 + 同账号名」的快照，怎么处理。
   *
   * `''` = 每次都问；`'skip'` / `'overwrite'` = 用户勾过「不再提示」，
   * 以后直接照办。设置页里有一个「恢复询问」把它清回 '' —— 一个永远不再问的
   * 覆盖开关，用户想改回来时必须有入口，否则他只能重装扩展。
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
   * 自动生成的名字（快照 1 / 容器 1 / 容器0）跟**扩展自己的界面语言**走，
   * 不再跟浏览器 UI 语言 —— 用户把界面切成日语，新快照就该叫「スナップショット 1」。
   *
   * 传函数而不是字符串：界面语言随时能改，而建容器 / 存快照是随时会发生的事。
   * 后台还没读到存储时（唤醒后的头几十毫秒）退回浏览器语言，至少语种不会错。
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
   * PRO 授权。**不缓存**它是不是 PRO：`isPro()` 每次读一次 storage.local
   * （一条小记录），而"降级后界面还亮着 PRO"是这类产品最贵的一类 bug。
   * 调用点也只有"新增容器 / 存快照 / 存代理 / 打开 PRO 功能"这几处，不是热路径。
   */
  const license = createLicense({ chrome, store });
  /**
   * 功能使用统计（GA4 测量协议）。
   *
   * 挂在这里而不是各页面：所有功能都收敛到下面的 handleMessage 路由，
   * 一个钩子就覆盖 popup / 侧边栏 / 设置页 / 右键菜单四个入口。
   *
   * `[analytics]` 没配时它是空操作（enabled = false），一个请求都不发 ——
   * 所以测试与开发构建不会往 Google 打东西。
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
   * windowId -> 上一个活动标签页 id。
   *
   * Cmd+T 按下的一瞬间，新标签页就已经抢到焦点了 —— 等 `onCreated` 里再去问
   * "刚才在看哪个标签页"，答案已经是新标签页自己。所以只能一边 `onActivated`
   * 一边记着。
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
   * 把一个域登记进 `domains` 索引 —— 只登记，不建策略。
   *
   * 设置页的快照列表是**按这份索引遍历**的（见 allProfiles），所以导入进来的
   * 快照如果不登记，数据在库里、界面上一条都看不见，用户只会以为导入失败。
   * 不顺手建策略是刻意的：策略意味着"这个域归扩展管、关标签页就清"，而导入
   * 只是把号放进库，用户还没说要在哪个域上开启托管。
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
   * 停用某域的托管：只删策略与 origin 记录，**保留** domains 索引。
   * 索引保留是为了快照还能被列出/导出 —— 否则快照会变成孤儿数据。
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
   * PRO 功能闸门。
   *
   * 界面会先拦一道（点了弹升级引导，而不是先发消息再报错），但**后台必须也拦** ——
   * 界面上的"不可用"如果只是画上去的，那它就不是限制，只是一个提示。
   *
   * 错误带 `code: 'PRO'`：界面据此决定"弹升级引导"还是"当普通错误 toast"。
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
   * 还能不能新建容器。
   *
   * 只拦**新增**，从不删存量：降级（退款 / 到期）之后用户已经有的 5 个容器
   * 必须原样留着 —— 那是他的数据，不是欠费抵押品。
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
   * 记一次"啊哈时刻"，够条件就把提示点亮。
   *
   * 什么算啊哈：**存下第 2 条快照**（有号可切了）或**切了 3 次号**（真的用上了）。
   * 第一次存快照不算 —— 那时候用户还不知道这东西值不值，问了只会换来一个差评。
   *
   * 只在后台记数，界面只读一个 `due` 布尔值：把"该不该弹"的判断放在一处，
   * popup 和侧边栏才不会各弹一次。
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
   * 打包一份**完整**的用户数据。
   *
   * 装进去的是：设置、默认策略、容器、代理库、站点策略、全部快照（含 cookie 与页面存储）。
   * **不装**：授权码（席位按设备算，跟着备份走等于把一把码铺到所有机器上）、
   * 窗口 / 标签组（那是"这台浏览器上一次的样子"）、session 存储里的任何东西
   * （虚拟 jar、收据、待恢复载荷 —— 浏览器一关就该失效）。
   *
   * 快照库锁着时直接拒绝：解不出载荷，导出来的会是一份"看起来成功、其实空的"备份。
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
   * 把一份备份并回库里。
   *
   * 四件事是刻意的：
   *   1. **只并、不清**：同 id 的容器 / 代理跳过。快照按 `conflict` 处理同名
   *      （见 writeSnapshots）—— 默认仍然是"一律追加"，只有调用方明确要求
   *      覆盖 / 跳过时才动已有的那一条。恢复不是"格式化"，用户手里可能已经
   *      又攒了几条新的。
   *   2. **窗口与标签组一律清零**：那是上一台机器的窗口 id，在这台机器上指向别的东西。
   *   3. **不受免费档限额约束**：限额拦的是"手工新增"，而备份恢复是把用户自己的
   *      数据还给他。挡住的话，降级用户连备份都恢复不了。
   *   4. **判重在写之前**：调用方要先用 `plan` 拿到同名清单，问过用户再进来写。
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
     * 容器 id → 名字：老备份里的 id 可能已经不存在（换了台机器 / 删过容器），
     * 那时按名字认领。两条都认不出才落到默认容器 —— 总比变成孤儿快照好。
     *
     * 解析器在 merge **之后**建：新并进来的容器这时已经在库里了。
     */
    const ownerOf = await ownerResolver();
    const written = await writeSnapshots(data.snapshots, { ownerOf, mode: conflict });

    /*
     * 回给界面的必须是**数字**，不是 merge 的原始返回值：
     * `sessions.merge` 回一个数、`proxy.merge` 回 {added, updated}，
     * 直接塞进 toast 的 {p} 会渲染成 "[object Object]"。
     * 代理按"这条备份里的代理都进库了"算总数（新增 + 更新）。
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
   * 导出一个账号（一条快照）。
   *
   * 文件格式**就是**备份信封：同一个 format / fp / 同一道口令下限，只是里面
   * 只装一条快照。这样两个入口天然互通 —— 单条文件能被「导入数据」吃下，
   * 整份备份也能被「导入快照」吃下，不需要第二套格式和第二套口令规则。
   *
   * 口令仍然必填：文件里装的是这个号的完整登录态，导出一个**明文**文件等于
   * 把 cookie 摊在下载目录里。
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
   * 把备份里的 owner 认到本机的容器上。
   *
   * 顺序：id → 名字 → 兜底。老备份里的 id 可能已经不存在（换了台机器 / 删过
   * 容器），那时按名字认领；两条都认不出才落到兜底容器。
   *
   * `extraSessions` 是**这份文件自己带的**容器。判重发生在 merge 之前，
   * 不把它们算进来，文件里新容器名下的快照会一律被当成"兜底容器的"，
   * 于是同名判定在两个错的地方各比一次。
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
   * 这批快照里，哪些和库里已有的「同域名 + 同账号名」撞了。
   *
   * 只在**同一个容器**里比：两个容器各有一个「工作号」是两回事。
   * 判据就是用户能看见的那两个字段（站点 + 账号名），不掺 id / 时间戳 ——
   * 掺了的话"同一个号又导了一次"永远不叫重名，用户每次都会多出一条。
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
   * 把一批快照写进库。`mode` 决定同名时怎么办：
   *
   *   append    —— 不看名字，一律新增（老行为，只有"不判重"的调用方才用）
   *   skip      —— 同名保留库里那条，跳过文件里的
   *   overwrite —— 同名用文件里的载荷替换，**id 不变**
   *
   * 覆盖必须走 `vault.update`：换 id 会把容器的 active / lastProfile 指针打断，
   * 界面上就变成"刚导进来的号显示成没在用"。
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
   * 读一份备份文件（解密 + 形状检查），失败一律翻成人话再抛。
   *
   * 导出、导入、单条导入三处共用：`BackupError` 的 message 就是 code
   * （`passShort` / `foreign`），不翻的话 toast 上会原样出现这些标识符。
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
   * 把 BackupError 的 code 翻成人话，**导出和导入共用这一张表**。
   *
   * `BackupError` 的 message 就是 code 本身（`'passShort'`），因为它住在
   * `shared/backup.js`，那里没有 `t()` —— 界面语言只有后台知道。所以翻译
   * 必须发生在**抛给页面之前**：漏翻一处，toast 上就会原样出现 `passShort`
   * 这种英文标识符（中文界面里尤其扎眼，用户不知道那是什么）。
   *
   * 以前只翻了导入那一半：导入时口令太短是"至少 8 位。"，导出时同一件事
   * 却是 `passShort`。同一个 code 两副面孔，就是因为这段逻辑被抄了两遍。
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
   * 自定义容器能力。
   *
   * 这里不检测 `chrome.extension.isAllowedIncognitoAccess`，也不创建无痕窗口：
   * 自定义容器用普通窗口里的标签页 + DNR 虚拟环境承载。普通窗口一定可以创建，
   * 所以能力固定为 true；独立窗口本身创建失败时 createSession 会退回默认容器。
   */
  async function isolatedAllowed() {
    return true;
  }

  /**
   * 默认容器使用的真实 cookie store。
   *
   * 自定义容器的 cookie 走 isolation.js 的虚拟 jar，不读这个 store；这里保留
   * 默认 store（"0"）是给默认容器以及部分共享作用域计算用的。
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
   * 窗口关闭时页面已经没了，MAIN-world shim 没法当场执行。
   * 这里记下 origin + 旧 prefix，等下次该 origin 加载时由 shim 清掉。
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
   * 这个容器的出口代理（null = 直连 / 不接管）。
   *
   * 指针指向的条目被删掉时按"直连"处理，**并顺手把指针清掉** ——
   * 否则界面上会一直挂着一个已经不存在的代理名，用户点了也没有任何反应。
   * 这和快照指针的规矩一致：写之前先验，验不过就当"没有"。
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
      // 'fixed' = 一个出口，'pac' = 一段脚本。界面靠它决定那一行怎么写，
      // 别拿 scheme 空不空去猜 —— PAC 条目的 scheme 本来就是空的。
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
    // 先问一次 Chrome"现在谁在管代理"：service worker 醒来时内存里是空的，
    // 拿旧缓存回话会把"被别的扩展接管"说成"生效中"。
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
        // 设置页的「编辑」要把这条原样填回表单：地址 / 端口 / 用户名 / 绕过名单
        // 都得给。少一个，点编辑就等于把那个字段清空 —— 用户以为在改名，
        // 保存时要么报"地址不能为空"，要么悄悄把认证洗掉。
        // 密码仍然不给（hasPassword 够了），留空表示不改。
        host: p.host,
        port: p.port,
        username: p.username,
        bypass: p.bypass,
        // PAC 条目回填表单要用：脚本地址给出去，脚本**内容**不给（可能上百 KB），
        // 只给字节数让界面说清"已保存的本地脚本 · 12 KB"，留空 = 不换脚本。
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
   * 换出口是**全局一次性**的动作（Chrome 只有一份代理设置），同一时刻只能有一个在跑。
   *
   * 切容器时会有两条路径同时进来：`activateSession` 的 `.then` 和 `onActivated`
   * 那条 `enqueue`。它们各自都要读一遍"现在谁该断"，而 `lastFreezeSig` /
   * `freezeOverride` 是同一份内存记账 —— 交错跑会让 A 刚设好的并集被 B 清掉，
   * 最后写进 Chrome 的既不是并集也不是收敛值。串起来跑，代价是几十毫秒的排队。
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
   * 换出口 + 重算冻结。这两件事必须一起做，而且**顺序有讲究**：
   *
   * 1. 先按"旧的 ∪ 新的"断网（fail-closed）：离开的容器立刻不能上网，
   *    进来的容器也还断着；
   * 2. 再换出口：这一刻没有任何容器能发新请求，换出口不会串；
   * 3. 最后收敛到"新的"：进来的容器放开。
   *
   * 反过来（先换出口）会留一个窗口：出口已经是 B、断网规则还没生效，
   * 离开的容器在这几十毫秒里发出的请求就从 B 出去了 —— 正是要防的串。
   * 先断的代价是进来的容器要多等一次 DNR 写；宁可让它失败一次，也不要串。
   */
  async function applyExitForSessionInner(session) {
    // 这里**显式**把 session 传下去，不去问"谁是活动标签页"：
    // 切容器常常是切窗口，`lastFocusedWindow` 要晚一拍才跟上，
    // 问回来的可能还是上一个容器 —— 那就会把"离开的那一边"算成"正在用的那一边"。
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
   * 活动标签页跟随 —— 这是"每个容器一个代理"在本项目的落地方式。
   *
   * chrome.proxy 是**整个 profile 一份**设置，PAC 也拿不到 tabId，
   * 所以没有"每个标签页一份代理"的原生能力。这里的规则只有一条：
   * **谁是活动标签页，就用它所属容器的出口**。切标签页 / 切容器 / 新开页 /
   * 窗口焦点变化都会重算一次；同一条代理重复写会被 agent 跳过，不会打断连接。
   *
   * 代价写在 README 里：后台标签页发出的请求走的是当前活动页的出口。
   */
  async function syncProxyForActiveTab(windowId = 0) {
    if (!proxy.supported()) return null;
    const session = await activeSessionForWindow(windowId);
    return applyExitForSession(session);
  }

  /**
   * 容器的出口标识：没配代理就是直连（`''`）。
   *
   * 比的是**代理条目的 id**，不是 `host:port`：两条指向同一地址的条目会被当成
   * 不同出口，多断一次网 —— 宁可多断，也不要在"看着像同一条"上赌。
   */
  function exitKeyOf(session) {
    return (session && session.proxyId) || '';
  }

  /**
   * 这些标签页此刻应该断网：**出口和当前生效出口不一样**的容器的标签页。
   *
   * `activeSession` 是"这次换出口换成了谁"。不传才去问 Chrome ——
   * 换出口的当下必须显式传：`lastFocusedWindow` 要晚一拍才跟上，问回来的可能
   * 还是上一个容器，于是"该断的"和"不该断的"正好算反。
   *
   * 为什么不是"所有后台标签页"：出口相同的容器切来切去并不会串（两个容器共用
   * 同一条代理是很常见的配置），断它们纯属打扰。
   * 为什么不是"所有配了代理的容器"：那只堵住了一个方向。"活动容器配了代理、
   * 后台容器直连"时，后台的请求会从代理出去 —— 同样是串，只是方向相反。
   * 这一档代价大（默认容器也跟着断网），由 `freezeInactive` 决定要不要打开。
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

    // 一次读好、所有标签页共用：这段正好夹在"换出口"和"断网生效"中间，
    // 每个标签页各读一次 storage 会把串出口的窗口拉长一个量级。
    const pre = { list: await sessions.list(), map: await readTabMap() };

    const out = [];
    for (const tab of all) {
      const tabId = Number(tab && tab.id);
      if (!Number.isFinite(tabId) || tabId <= 0) continue;
      const session = resolveSessionForTab(tab, pre);
      if (!session) continue;
      const exit = exitKeyOf(session);
      // 出口一样就不必打扰。当前活动容器自己一定命中这一条（它的出口就是
      // activeExit），所以不需要再单独判一次"别断自己" —— 那种双保险迟早
      // 会有一条先失效，留下"看起来有两道、其实只有一道"的假象。
      if (exit === activeExit) continue;
      // 没配代理的容器：默认不断（会波及默认容器），"全冻结"档才断
      if (!exit && settings.freezeInactive !== true) continue;
      out.push({ tabId, sessionId: session.id, name: session.name || '' });
    }
    return out;
  }

  /**
   * 过渡态临时断网集合（换出口时的"旧 ∪ 新"）。
   *
   * `isolation.buildRules()` 只认这个回调，所以过渡态只能从这里透进去；
   * 收敛时必须还原成 `null`，否则"按当前活动容器算"就永远失效了。
   */
  let freezeOverride = null;
  /**
   * 这次同步"认为谁是活动容器"（`undefined` = 去问 Chrome）。
   *
   * 和 `freezeOverride` 配套：换出口的那两次同步都必须按**目标容器**算，
   * 不能各问一次 Chrome —— 两次问到的可能不是同一个容器。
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
   * 此刻 Chrome 里**真的**断着谁。
   *
   * service worker 被回收后内存里没有这份记账，而规则还留在 Chrome 里。
   * 换出口前要拿它补上"旧集合"，否则重启后第一次切换会把还断着的那批
   * 提前放开 —— 那一下就是串。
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
   * 冻结集合变了才重建 DNR 规则。
   *
   * `null` 这个初值是有意的：service worker 重启后内存里什么都没有，而 Chrome 里的
   * 规则还在。如果拿 '' 当"已知为空"，重启后第一次同步就会以为"没有要冻结的"、
   * 跳过重建，于是旧的断网规则留在那儿 —— 容器切回来了还在断网。
   *
   * `keepPrevious` 是给"换出口"用的：把**旧的集合并进来**再写一次。换出口那一瞬间
   * 进来的容器还没资格上网、离开的容器已经不能再上网，两边都得断着 —— 这是
   * fail-closed 的过渡态（见 applyExitForSession）。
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
   * 在 MAIN world 里清掉某容器命名空间下的页面存储。
   * 必须自包含；storage shim 暴露 window.__crisploginCleanup(entries)，
   * 内部用原生 Storage / IDB，避免被页面自己的 Proxy 再包一层。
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
   * 同步身份标记：`__crisplogin__<token>[;ua=<ua>]`，token 可以为空。
   *
   * token 只有自定义容器有（默认容器用真实 cookie store，不需要隔离），
   * 但 UA 是**容器级**的，默认容器同样要让页面 JS 看到假身份。
   * 两样都没有时返回空串 —— 调用方据此保持 URL / window.name 干净。
   */
  function syncMarker(session) {
    const token = isIsolated(session) ? isolation.sessionToken(session) : '';
    const ua = uaStringFor(session && session.ua);
    if (!token && !ua) return '';
    return `__crisplogin__${token}${ua ? `;ua=${encodeURIComponent(ua)}` : ''}`;
  }

  /**
   * 去掉地址里的同步标记（`#__crisplogin__…`）。
   *
   * 那个 fragment 是扩展自己贴上去的、页面 shim 读到就 replaceState 抹掉，
   * 但它会**留在标签页的 url 上**（我们读到的就是那一刻的地址）。
   * 存快照时把它原样存进 startUrl，之后"这个容器有哪些站点"的列表里就会
   * 冒出一串 token；更要紧的是它属于某个容器的某一次身份，被搬到别处就是错的。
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
   * 首次导航的同步身份标记。
   *
   * window.name 是最理想的载体，但 Chrome 不一定允许 scripting.executeScript
   * 注入 about:blank；因此首次导航把标记放在 URL fragment 里，MAIN-world
   * shim 在 document_start 同步读到，随后 replaceState 去掉标记并把标记
   * 写回原生 window.name，供后续导航继续使用。
   *
   * 标记里除了 token 还带 UA：`<head>` 里 `if (/iPhone/.test(navigator.userAgent))`
   * 这种同步判断等不了异步消息，假身份必须在页面脚本之前就位。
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
   * DNR 规则只需要 tabId + 自定义容器 id，不需要完整的 tab 对象。
   *
   * 归属判定必须和扩展自己用的是**同一套**（`resolveSessionForTab`），
   * 不能只看 tab 记录表：Chrome 回收再重开一个标签页会换 tabId，
   * 记录表里那一行就成了孤儿。只看表的话，这个标签页会当场"不属于任何自定义容器"，
   * cookie 注入规则跟着消失 —— 页面重新加载时带着真实 jar 出去，
   * 用户看到的就是"过一阵子回来，登录态掉了"，而且真实 jar 里的号还会串进去。
   *
   * `resolveSessionForTab` 还会看窗口、打开者、标签组，正好接住这种情况。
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
   * UA 覆盖要作用的标签页：`[{ tabId, ua, hints }]`。
   *
   * 和 listTempTabs 分开：UA 是**容器级**设置，默认容器也吃它；
   * 而自定义容器的虚拟 cookie jar 只对 isolated 容器有意义。混在一个列表里，
   * 迟早有人给默认容器的标签页塞一条 remove cookie 的规则。
   *
   * `hints` 是同一套身份的 Client Hints（`sec-ch-ua*`）。必须跟着 UA 一起下发：
   * 只改 user-agent 不改 sec-ch-ua，服务器一眼就看出两句话不是同一个人说的。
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
   * 标签页属于哪个容器：tab 记录 → 打开者 → 自定义容器窗口 → 标签组 → 默认容器。
   *
   * `pre` 是**已经读好**的 `{ list, map }`：冻结判定要给每个标签页算一次归属，
   * 不复用的话 N 个标签页就是 2N 次 storage 读 —— 而这一步正好卡在"换出口"和
   * "断网生效"中间，读得越久，串出口的窗口越大。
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

    // 自定义容器的窗口是独占的，窗口归属优先于 opener：
    // 否则从普通窗口链过去的新标签页会被 opener 拉回默认容器。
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
   * 这个容器在该域上正在用哪条快照。
   *
   * 只读容器自己的记录。以前默认容器还会回落到 policy.activeProfile ——
   * 那是"域级、大家共用"的指针，正是这一版要拆掉的东西：快照从属于容器，
   * 指针也必须按容器记，否则 A 容器切了号，B 容器的界面会跟着变。
   */
  async function activeSnapshotId(session, domain) {
    return sessions.activeFor(session, domain);
  }

  /**
   * 「这条快照的登录态此刻真的灌在这个容器里」的收据。
   *
   * 指针（`sessions.active`）只是**意图**：它落盘，浏览器重启后还在。
   * 登录态本体却在自定义容器的虚拟 jar 里（`chrome.storage.session`），
   * 浏览器一关就没了。两者分开存，就会出现"界面说使用中、页面是登出"。
   * 收据和 jar 同生共死（都在 session storage），所以它能回答那个问题：
   * **这一次浏览器里，指针指向的那份东西到底灌进去过没有。**
   *
   * 默认容器也记 —— 它的登录态在真实 store 里不会丢，收据恒等，不会触发重灌。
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
    // 写指针的同时记收据：调用这条路的都是"登录态与这条快照一致"的时刻
    // （刚灌完一条、或刚把眼前这个状态存成一条）。
    await markApplied(session, domain, id);
    // 「自动快照」记的是"这个容器最近一次真正启用的是哪一条"。
    // 按容器记，不按域记：别的容器的快照与它无关，也不能被它接走。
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
   * 「这个容器在这个域上**能写的**当前快照」。
   *
   * active 指针会过期：快照被删了，或者升级前的自定义容器指向一条"大家共用"、
   * 后来被迁移归到默认容器名下的快照。直接拿它去 update，vault 会以
   * 「这条快照不属于当前容器」拒掉 —— 可用户只是在保存自己的登录态，
   * 却看到一句像是越权的报错。
   *
   * 所以写之前先确认"存在且属于自己"；不满足就当成没有，并顺手把陈旧指针
   * 清掉（留着只会让下一次操作再撞一遍同样的错）。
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
   * 用户手动登出 / 换号 / 手动清除之后，在**本次容器的生命周期内**不再自动加载快照。
   *
   * 不这么做的话，登出会清掉 active，而「自动快照」的条件恰好是"还没用快照"，
   * 于是下一次页面加载立刻又把刚登出的号灌回来 —— 用户看到的就是"登出无效"。
   *
   * 只对这三种"用户主动"的抹除生效；关标签页、恢复快照、启动清理这些自动路径
   * 不算（那里恰恰需要自动接回上次的号）。禁令在用户自己点了一条快照
   * （setActiveSnapshot）时解除。
   */
  async function markManualLogout(session, domain, reason) {
    if (!session) return;
    if (reason !== 'logout' && reason !== 'switch' && reason !== 'manual') return;
    await sessions.setNoAutoLoad(session.id, domain, true);
  }

  /* ------------------------------------------------------------ 核心：抹除 */

  /**
   * 抹除某域的一切本地痕迹。
   *
   * 顺序很关键：
   *   冻结标签页 → 清 cookie → 清站点数据 → (可选)清缓存 → 清历史 → 回填标签页
   * 先冻结是为了让页面 JS 停下来，否则清完立刻被心跳写回去。
   *
   * sessionId 为空时作用于所有标签页；指定容器时只冻结/恢复该容器的标签页。
   * 默认容器清真实 cookie store + browsingData；自定义容器只清自己的虚拟 jar
   * 和命名空间存储，绝不碰真实 jar。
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

    // 自定义容器走虚拟隔离层：不碰真实 cookie / 真实站点数据，
    // 否则会把同一域上的默认容器一起清掉。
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
      // 只有标签页/窗口已经关掉时才需要待办。恢复快照、手动 wipe 还会把
      // 同一个标签页导航回来，这时记录待办会在下次加载时误删刚写回的数据。
      if (recordPending) await addPendingStorageCleanup(session, tabOrigins);
      const frozen = keepTabs ? [] : await tabs.freeze(openTabs);
      await isolation.clearDomain(session, domain);

      const doCache = purgeCache || pol.purgeCache;
      if (doCache) await webdata.clearCache();
      const historyDeleted = purgeHistory ? await history.purge(domain) : 0;

      if (trackPolicy || storedPolicy) {
        await setPolicy(domain, {
          lastWipeAt: Date.now(),
          // intentional 是域级的"有意保留"标记，只由主容器结算；
          // 自定义容器抹除自己的痕迹时不该顺手改它。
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

    // 2. cookie：先数一遍（清完就数不到了）
    //    指定容器时只统计默认 store；不指定时保持旧行为，遍历全部 store。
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
   * 读当前登录态。
   * 优先读活着的标签页；标签页已经关了（关标签页自动保存）就用最近一次读到的缓存。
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
   * 保存快照。
   *
   * 快照记在**当前容器**名下（owner）。同名冲突、编号都只看这个容器自己的列表 ——
   * 别的容器有几条、叫什么，与这里无关。
   *
   * @param {string} profileId 传了就原地刷新该快照（切号前存回旧号走这条路），否则新建一条
   */
  async function snapshotDomain(domain, label, opts = {}) {
    const { profileId = '', allowCache = false, sessionId = '', forceNew = false } = opts;
    const session = sessionId ? await sessions.get(sessionId) : await defaultSession();
    const owner = session ? session.id : '';
    // 存快照意味着"这个域我要用这个扩展管"，顺带把策略建起来：
    // 否则关标签页时没有策略可依，存的号会因为"未托管"而被留在浏览器里。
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
      // 覆盖更新也是一次"使用"。归属不对时 vault 会抛错 —— 别人的快照写不进去，
      // 也不会"顺手新建一条"，那等于把一次越权写变成了悄悄多出来的快照。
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
     * 免费档：每个容器最多 3 条快照。
     *
     * 拦在**新建**这一步，不拦覆盖更新 —— 覆盖更新是"同一个号又登了一次"，
     * 因为库里已经有 3 条就不让人保存最新状态，等于把用户锁在一个旧快照上。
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
     * 切号次数是评价提示的另一半判据（见 noteAha）：存下第 2 条说明"有号可切"，
     * 真的切了 3 次才说明"这东西我用上了"。
     *
     * 只在这里记 —— 自动接上快照（maybeAutoSwitch / maybeAutoRestore）不算：
     * 那是页面自己发生的，用户没做任何动作，拿它当"用上了"会把提示提前。
     */
    const rv = await readReview();
    await noteAha({ switches: (Number(rv.switches) || 0) + 1 }).catch(() => {});
    return { snapshot: snap, report };
  }

  /**
   * 登出快照：把当前登录态存回快照（可选），然后清空这个容器里的痕迹。
   * 快照本身保留 —— "登出"不等于"删除记录"。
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
   * 把一份登录态（cookie + 页面存储）灌进某个容器，并把标签页落到它上面。
   *
   * 「切到某条快照」和「带入 + 带状态」共用这一段：存 → 抹 → 灌 → 绑载荷 → 开页。
   * 两条路只差 payload 从哪来（vault 里的一条 / 另一个容器此刻的样子），
   * 顺序一步都不能省（自定义容器还得先清命名空间存储），所以只写一份。
   *
   * `url` 是「带入」用的：灌完之后还要把这一页开出来。
   */
  async function applyPayloadToSession(session, domain, payload, opts = {}) {
    const { url = '', anchor = null } = opts;
    const origins = payload.origins || {};
    await ensurePolicy(domain);

    const allOpenTabs = await tabs.listFor(domain);
    const map = await readTabMap();
    const openTabs = allOpenTabs.filter((t) => tabMatchesSession(t, map[t.id], session));
    const tabOrigins = openTabs.map((t) => originOf(t.url || '')).filter(Boolean);
    // 如果再恢复同一个自定义容器，旧窗口留下的 pending cleanup 不能把刚灌回的
    // 命名空间存储又删掉。
    await dropPendingStorageCleanup(session, [...tabOrigins, ...Object.keys(origins)]);
    // 冻结会把 URL 变成 about:blank，之后就无法在页面里清命名空间存储了，
    // 所以自定义容器要在冻结前先把页面侧数据清掉。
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
      // 没有可复用的标签页：先开空白页、挂好载荷，再导航，避免 content script 抢跑
      // （这里也是"新建标签页"，同样受「临近 Tab」管：拿不到发起标签页就退回活动标签页）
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
     * 「带入」：容器里本来就有这个域的标签页时，上面走的是"就地重开"，
     * 一个标签页都不会新开 —— 但用户点的是"把这一页带进来"，
     * 所以这里再补一页，并给它挂上同一份载荷（localStorage 要跟着这一页回填）。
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
   * 把某个容器在这个域上的登录态换成一条快照。
   *
   * 归属在 vault 里校验：不属于这个容器就直接抛错，没有"借来用一下"的路径。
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
   * 把一个域在某个容器里的**当前状态**搬到另一个容器（界面上的「带入 → 带状态」）。
   *
   * 和快照的区别：不落盘、不属于任何容器，搬的就是此刻的 cookie + 页面存储。
   * 所以它不碰 vault（口令锁着也能用），目标容器也不会因此"使用中"某条快照 ——
   * 搬过来的这份状态本来就不对应任何一条。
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
   * 快照列表：**只列当前容器自己的**。
   *
   * 没有容器上下文就返回空数组，而不是"全部快照" —— 面板上的每一行都会直接
   * 变成可点的切换 / 删除入口，默认值给宽了，迟早有人把别人的快照画到自己名下。
   * 需要看全量的地方（设置页）走 allProfiles。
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
   * 这个容器名下的「账号网址」清单 —— 卡片上「站点」那个入口读的就是它。
   *
   * 一条 = 一个站 + 这个容器在它上面存过的一个号。同一个站存了两个号就出两行：
   * 两行的网址一样，差别是点下去之后灌哪条快照，所以行里必须带着快照 id。
   *
   * 只列**自己的**快照（owner 过滤）：别的容器的号在这台机器上确实存在，
   * 但那是别人的登录态，不该出现在这个容器的菜单里 —— 点下去 vault 也会拒。
   *
   * 网址优先用快照里记的 startUrl（"上次是从这一页存的"），没有就退回站点根。
   * 老快照没有 startUrl 字段，所以这条回落必须留着。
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
   * 在某个容器里打开一个站的某一页；如果这个站此前选过快照，先把快照灌进去。
   *
   * 三种情况分开处理，因为代价完全不同：
   *   1. 指定了快照、而且它**还没真的灌进来**（收据对不上）→ 走 restoreDomain，
   *      它会抹掉容器里这个站的现状、灌快照、再把这一页开出来；
   *   2. 指定了快照、而且已经在生效 → 什么都不用做，直接开页；
   *   3. 没有快照（或快照已被删）→ 直接开页，容器里是什么样就是什么样。
   *
   * 不这么分的话，每次点一下菜单都要抹一遍登录态再灌回来 —— 那是"切号"的代价，
   * 而用户只是想"打开这一页"。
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
      // 指针可能只是"上次用过"（关页后 active 被清了）：既然这一页要开出来，
      // 就顺手把它认回来，否则界面会说"没在用"而页面明明是这个号。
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
   * 全量快照（设置页用）：跨容器、跨域。
   *
   * 每条都带上所属容器名 —— 快照从属于容器之后，"同一个域下两条快照"很常见，
   * 不标归属的话设置页里两行长得一模一样，删谁都说不清。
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
          // 容器色名：设置页那颗 6px 的归属圆点按它上色（"这个号归哪个容器"）。
          // 只给色名不给色值 —— 色名 → 色值的表在 shared/colors.js 里，前后端同一份。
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
     * 复制快照也是**新增**一条，免费档的额度照样要过。
     *
     * 少了这一道，3 条的上限就是纸糊的：点两下「复制」就变成 5 条。
     * 而"复制"和"保存"在用户眼里是同一件事的两个入口，一个限一个不限，
     * 比两个都限更让人想不通。
     */
    await assertCanAddSnapshot(domain, { id: sessionId || NORMAL_SESSION_ID });
    const list = await vault.list(domain, { owner: sessionId });
    // 不在这里判"存不存在"：归属不对时 vault.clone 会给出更准确的错，
    // 而不是一句含糊的"快照不存在"。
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
       * 代理库 + 生效状态。
       *
       * 放在 STATUS 里而不是单独一次请求：popup 打开一次只该有一次往返，
       * 而且"这个容器的出口"和"当前站点"是同一屏上的信息。
       */
      proxies: await proxyPayload(),
      /**
       * 授权 + 评价提示。
       *
       * 放进 STATUS 而不是让界面再问一次：popup 打开一次只该有一次往返，
       * 而"我是不是 PRO"决定了同一屏上五个控件的行为（见 popup.js 的 gated()）。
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

    // 先开 about:blank，把 DNR 规则装好，再导航到真正的地址。
    // 否则第一次请求可能在规则装好之前就带着真实 jar 的 cookie 出去了。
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
   * 「临近 Tab」的插入点：`{ windowId, index }`，否则 null。
   *
   * 语义跟容器无关：**扩展开出来的每个新标签页都插在当前标签页右边**，
   * 不跳到标签栏末尾。锚点优先用发起操作的那个标签页（popup / 侧边栏都是从它
   * 打开的），拿不到就退回窗口里的活动标签页 —— 从右键菜单、快捷键发起的操作
   * 没有 tabId，但"当前标签页"是确定的。
   * 关掉这个开关就返回 null，交给 Chrome 追加到末尾。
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
   * 浏览器自己开的标签页也要贴着当前标签页 —— 这是「临近 Tab」的另一半。
   *
   * 扩展**拦不到** Cmd+T：那是 Chrome UI 的快捷键，没有任何 API 能在标签页
   * 生出来之前插手（`tabs.create` 那条路只在我们主动开页时才有）。
   * 唯一能做的是"生出来之后立刻挪"：`onCreated` 里算好位置，`tabs.move` 过去。
   * 代价是那一瞬间看得见"先在末尾冒出来、再跳过来"。
   *
   * 只接管两类，好跟"启动时恢复标签页"区分开（恢复的页 URL 是真实网页、
   * 也没有 opener，被下面这两条挡在外面，不会在启动时把标签栏重排一遍）：
   *   - 有 `openerTabId` 的：⌘/Ctrl 点链接、target=_blank、window.open
   *   - 新标签页（Cmd+T 开出来的 chrome://newtab）
   *
   * 不动的情况：钉住的、已经在标签组里的、锚点没了、本来就在目标位置。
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
    // 标签栏上没有"缝"：插到某个组的第一格就等于加入那个组。锚点自己是散页时，
    // 与其让新页莫名其妙进别人的组，不如不搬（留在末尾，用户自己拖）。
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

      // 关键：自定义容器先开 about:blank，把 tab 归属和 DNR 规则装好，再导航。
      // 直接在 tabs.create 里带目标 URL 会让第一次请求抢在规则前面。
      // 独立窗口里的位置由 Chrome 决定，只有"在当前窗口开标签页"才谈得上临近。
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
      // 默认容器没有 token，但配了 UA 的话同样要挂同步标记 ——
      // 页面里 `<head>` 的同步判断等不了异步消息。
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
     * 「自定义容器用新窗口」是 PRO 功能，但**降级时不能报错**：
     * 开关还亮着、人已经回到免费档，这时建容器应该照常在当前窗口开，
     * 而不是弹一句"这是 PRO 功能"把人挡在门外 —— 那等于降级之后连建容器都不能用了。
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
        // 默认：自定义容器在当前窗口开标签页，不创建新窗口。
        // 多个初始地址时依次右移一格，否则它们会以倒序叠在同一个位置上。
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
      // 切容器 = 换出口。放在这里而不是 activateSessionInner 的每个分支里：
      // 它有三条返回路径（已打开 / 自定义容器新开 / 默认容器开空白页），
      // 漏一条就会出现"切过去了但代理还是上一个容器的"。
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
      // 窗口里可能有扩展重启后还没落 tabmap 的页面；顺手补登记，
      // 保证 DNR 继续按这个自定义容器注入。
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

    // 默认容器开空白页。「临近 Tab」在这里同样要生效 —— 否则从容器列表点进来
    // 开的标签页会跑到标签栏末尾，跨过中间那一堆自定义容器的标签页。
    const near = await nearTabAnchor(tabId);
    await openInSession(session, 'about:blank', { active: true, near });
    return session;
  }

  /**
   * 把一个容器名下的快照整份复制到另一个容器名下 —— 复制容器时用。
   *
   * 一条失败不能拖垮整次复制：快照库设了口令又没解锁时，加密的那些读不出来，
   * 但容器本身照样要建出来。所以要如实回报几条没复制成功，别让人以为都搬过去了。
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
          // 名字原样带过去：副本里看到的就是同一份名单。
          // `clone` 默认会加「副本」后缀，那是"同一个容器里多存一条"用的，
          // 跨容器复制加上去反而让两边对不上号。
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
   * 复制容器：开一个配置相同、**快照也一起带过去**的新容器。
   *
   * 快照从属于容器（vault 的 owner 是容器 id），所以复制时是把每一条**重新存**
   * 一份到新容器名下（vault.clone），不是共享同一条 —— 删掉其中一个容器时，
   * removeByOwner 只清它自己那份，另一个容器里的登录态不会被连坐。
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
        // 颜色**不跟着源容器走**：副本和原件长得一模一样的话，两个容器在徽标
        // 和标签组上就再也分不开了 —— 而复制容器本来就是为了并排区分两个身份。
        // `create()` 已经按「用得最少」挑好了，这里别覆盖它。
        // 复制容器 = 复制它的"身份"，UA 也要一起带过去，否则副本一打开就露馅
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
   * 改容器颜色：徽标 / 标签组 / 卡片圆点同时跟着变。
   *
   * 三处都从 `session.color` 推出来，所以这里只要落盘 + 把**已经开着**的标签组
   * 重刷一遍。标签组是按窗口记的，一个容器在几个窗口里就有几个组，
   * 少刷一个，那个窗口里的组就还是旧颜色。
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
      // 主动删容器时标签页还在，先把命名空间存储清掉；关窗事件发生时
      // 页面已经没了，只能靠下次访问时的 pending cleanup 兜底。
      await clearIsolatedTabStorage(await tabsForSession(session), session);
      try {
        await chrome.windows.remove(windowId);
      } catch {
        /* 窗口可能已经关了 */
      }
      // 不能只等 windows.onRemoved：事件是异步排队的，如果本函数先删掉容器，
      // 清理逻辑就找不到它了。这里主动结算一次，事件稍后再跑会自然 no-op。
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

    // 快照从属于容器：容器没了，它名下的快照没有任何入口能再看到，
    // 留着只是占空间，还会让"这个域有几条快照"越算越多。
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
   * 自动分组只服务自定义容器。
   *
   * 默认容器共享真实 cookie store，标签组对它只是个视觉上的圈选，没有任何
   * 隔离意义；而且默认容器永远是同一个，把它整窗标签都圈进一个组只会碍事。
   * 所以界面上默认容器的两个偏好开关是禁用的，这里也必须一致 ——
   * 否则用户把开关关掉/开着都"看起来没区别"，界面在骗人。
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
   * 关掉「自动标签分组」：把已经归组的自定义容器标签页拆出来，并清掉组记录。
   *
   * 只拆"属于这个容器、并且还在这个组里"的标签页 —— 用户自己拖进组的
   * 别动，那不是这个开关管的事。组被拆空后 Chrome 会自己把组消掉。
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
   * 容器变了就要重算 DNR 规则：
   *   - 自定义容器：cookie 规则跟着"哪些 tab 属于它"走；
   *   - 设了 UA 的容器（含默认容器）：UA 规则也是按 tabId 下的。
   * 默认容器平时不需要重算，所以不能无条件调 —— 每次导航都重建几百条规则很贵。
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
      // about:blank / chrome:// 之类：没有归属了，但"这个标签页碰过哪些托管域"必须留着。
      // 抹除时标签页会被冻到 about:blank，客户端登录最后也会落在本机回调页 ——
      // 一看到非网页地址就删条目，等于给自己开后门。
      if (prev || isIsolated(session)) {
        // 页面自己 window.open 出来的临时标签页，onCreated 时 URL 还是 about:blank。
        // 先落一条只有 windowId / sessionId 的记录，DNR 才能在下一次请求前
        // 把这个 tab 的 Cookie 头接管住（存储 shim 仍可能晚一步，见 README）。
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
      // 只对"已托管"的域记录 origin（那是落盘的，会一直留着）；
      // 域名本身只进 session，浏览器关掉就没了，所以照记不误 ——
      // 否则"先打开站点、后保存账号"这种最常见的顺序，关页时就找不到该清谁。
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
   * 缓存页面里的 localStorage。
   *
   * 为什么需要：登出 / 关窗结算时标签页可能已经冻到 about:blank 或者没了，
   * executeScript 无从下手，只能靠"它还活着的时候读到的那一份"。
   * 缓存键带上 cookie store，未来接入真正隔离的 store 时也不会互相覆盖。
   *
   * 默认容器只在**这个域已经有快照**时缓存：没有快照就没有任何东西会去读它，
   * 白跑一次注入脚本。自定义容器一律缓存 —— 它的标签页随时可能被冻掉。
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
   * 打开某域时自动切到设置页里配的那条快照（policy.autoSwitch / autoProfile）。
   *
   * 只在"当前快照不是它"时才灌一次。灌完 activeSnapshot 就是它了，
   * 之后正常翻页不会反复冻结标签页重新登录；手动登出会清掉 active，
   * 下次再打开才又会自动切过去。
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

    // 「自动切到 X」是域级设置，但快照只属于一个容器：不是本容器的就跳过。
    // 区分两种情况 —— 目标还在别人手里（跳过就好），和快照真没了（关掉设置，
    // 否则每次打开这个域都空转一次）。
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
   * 页面加载完成时该做什么：先把"说了在用、其实没灌"的补上，再考虑「自动快照」。
   *
   * 只对**自定义容器**生效：默认容器是浏览器的主容器，登录态该由用户自己掌控，
   * 不该因为"上次用过"就被自动换掉（换号会抹掉它当前的登录态）。
   *
   * 指针按容器记（sessions.lastProfile）。以前它是域级的 lastProfile，
   * 谁最后用就指向谁的快照 —— 快照从属于容器之后，那等于把别人的登录态
   * 接到这个容器里来。
   *
   * 两条路的区别只在于"凭什么灌"：
   *   ① **补齐**（reconcile）：指针说在用某条，但这次浏览器里从没灌进去过
   *      （收据对不上）→ 照指针再灌一遍。这条不看策略开关：指针是用户自己
   *      选过的，界面既然写着「使用中」，就得让它真的成立。
   *   ② **自动快照**：指针是空的，但「上次用过」还在 → 按开关决定接不接。
   *
   * 顺序不能反：① 处理的是"已经选好了"的情况，② 处理的是"还没选"的情况。
   * 反过来的话，② 的 `!currentId` 判据会在指针非空时直接把 ① 挡在门外 ——
   * 那正是"界面显示使用中、页面却是登出状态"这个 bug 的成因。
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
   * 补齐：指针说这个容器正在用某条快照，但这份登录态其实不在容器里。
   *
   * 什么时候会这样：
   *   - 浏览器重启 —— 指针落盘还在，虚拟 jar 和收据都在 session storage，一起没了；
   *   - 标签页被 Chrome 回收（Memory Saver）后重开，容器归属没跟上，
   *     页面用真实 jar 加载了一次（登录态看起来就是"掉了"）；
   *   - 从上一版升上来 —— 老版本只写指针，没有收据。
   *
   * 三种情况的共同点是"指针还在、东西没了"，而修法只有一条：照指针再灌一遍。
   * 用户自己也是这么救回来的（新建一条再切回旧的），只是不该让人手动做。
   *
   * 灌之前要确认这条快照还在、还属于这个容器；不满足就把指针清掉 ——
   * 让界面回到诚实的"没有使用中"，而不是一直挂着一个不存在的号。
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
      // 口令锁着 / 页面正在跳转：这次没补上，下次加载再试。
      // 指针不动 —— 用户选的东西还在，只是暂时灌不进去。
      console.warn('[crisplogin] reconcile snapshot failed', e);
    }
  }

  /**
   * 8 秒防抖：restore 会冻结并重载页面，重载又会走到这里。
   * 没有这道闸，一次失败的重灌就能把标签页卡在"加载 → 重载"的循环里。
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
   * 全浏览器里还有多少个该域标签页。
   * 同时看 session 记录和真实打开的标签页：前者覆盖被冻到 about:blank 的页面，
   * 后者覆盖"扩展安装前就已经开着"的页面。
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

    // 一个标签页可能先后经过好几个域。最典型的是本地客户端登录：
    // 从 accounts.google.com 登录 → 授权码跳回 127.0.0.1:8085 → 关掉这个标签页。
    // 只按"最后停在哪个地址"判断，Google 的登录态就会被留在浏览器里。
    // 默认容器里没设策略的域直接跳过；自定义容器则按"关掉即清"处理。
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

      // 自定义容器的数据在虚拟 jar / 命名空间里，和其他容器不共享，
      // 所以不需要先等"全浏览器没有该域标签页"；只要本容器在这个域上没有
      // 剩余标签页，就可以清掉它自己的那一份。
      const remainingAnywhere = temporary ? 0 : await countAnywhere(domain, map);

      // 默认容器：还有别的窗口/容器开着同一个域，不能动共享的 cookie 和站点数据。
      if (remainingAnywhere > 0) continue;

      // 自定义容器不依赖 autoWipe：关闭即清是它的定义。
      const shouldWipe = temporary || (pol && shouldWipeOnClose(pol, 0));
      if (!shouldWipe) {
        // 不清 cookie / 站点数据，但「访问时不留历史」这个承诺还得兑现。
        // `handleVisit` 现在只在"没有标签页开着这个地址"时才删，而这里正是那个
        // 时刻（该域在这个容器上已经没有标签页了），所以补上这一步，
        // 免得用户只勾了「访问时不留历史」而没勾「自动清理」时历史反而留下来了。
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
   * 自定义容器已经结束的域：清历史、必要时清共享数据。
   * map 是删除完已关闭标签页之后的快照，用来判断"同一个容器还有没有别的窗口"。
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
   * 这个地址此刻是不是还开在某个标签页里（含正在加载的 pendingUrl）。
   *
   * 查不到时返回 true —— 宁可少删一条历史，也不要动页面的前进/后退栈。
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
     * ⚠ 这个地址还开在标签页里时**不能删**。
     *
     * `chrome.history.deleteUrl` 删的不只是历史库那一条：它会把同一个 URL 的
     * 会话历史条目（前进/后退栈）一起摘掉。页面自己发起的 `history.back()` /
     * `go(-1)` 就会跳格 —— GSC 提交站点地图后那个 HTML 对话框，它压进一条同 URL
     * 的 modal 条目、关闭时 `go(-1)` 撤掉它；前一条被我们删了，于是一次 `go(-1)`
     * 直接退到控制台首页，GSC 再补一枪就退到了历史根（新标签页）。
     *
     * 所以：开着就先留着，等这个容器在该域上的标签页全关掉之后，
     * `wipeDomain(purgeHistory)` 再统一清 —— 那时候没有任何页面的前进/后退栈
     * 还依赖它，删了也不会改变任何网页的行为。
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
       * 徽标底色 = 容器的颜色，和标签组是同一个色值。
       *
       * 这是"切了容器看不出来"的另一半：文字改成"首字 + 编号"之后，
       * `Container 0` 和 `Container 1` 仍然只差最后那一位数字，
       * 颜色才是那个不用读就认得出来的信号。
       *
       * 没有容器上下文（about:blank、chrome:// 之类）时退回中性灰 ——
       * 别沿用上一个容器的颜色，那会让人以为这一页也在那个容器里。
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
      // 副标题只说明"这一条用不用虚拟 jar"。默认那条写「默认」而不是「普通」：
      // 「普通」读起来像"普通/高级"的档次差别，而它真正的身份是"没有单独隔离、
      // 就是浏览器本来那个" —— 也就是默认。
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
   * 从右键菜单打开**浏览器自己的侧边栏** —— **必须同步调**。
   *
   * `chrome.sidePanel.open()` 只认用户手势，而手势令牌不能跨 `await`。
   * 以前这一句是写在 `handleMenuClick()` 里的，而那个函数由 `enqueue()` 的
   * Promise 链驱动（链路前面还读了 storage）—— 轮到它时手势已经作废，
   * Chrome 直接拒绝，`catch` 里只留一句 console.warn。界面上表现就是
   * 「CrispLogin：容器侧边栏」点了没反应，连报错都看不到。
   *
   * 现在在 onClicked 监听器里第一句就调，并且：
   *
   *   - **先按 tabId 开**。右键点的就是那一页，语义上比"猜窗口"精确；
   *     `info.windowId` 在个别版本 / 上下文里可能是空的，而 `open({})` 拿不到
   *     任何目标，必然被拒 —— 那才是"点了却开出一个标签页"的真正来源。
   *   - **两次尝试在同一拍里一起发**。手势令牌只在这一拍有效：等第一次被拒
   *     （promise 落到 catch 时已经过了好几个微任务）再试第二次，第二次注定
   *     也是"没有手势"，于是永远掉进"开一个标签页"那一档 —— 用户看到的
   *     就是一页而不是侧边栏。两次调用本身幂等（同一个窗口里打开同一个面板），
   *     都成功也只是重复"打开"一次。
   *   - 两个参数都失败才退回"开一个标签页"，并且**把原因带过去**（`?why=`），
   *     由那个页面自己说清楚"为什么你看到的是一页而不是侧边栏"。
   *     静默降级等于让下一次同样的报障再发生一遍。
   *
   * 返回值只挂 then/catch，不 await：`await` 会让手势在真正调用时已经过期。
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
   * 兜底：把侧边栏页面当普通页面开出来。
   *
   * `why` 会带进地址栏，那个页面读到之后会当场解释一句 —— 用户至少知道
   * "这不是我点错了"，也顺手把原因告诉了报障的人。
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
   * 老数据迁移：快照从"容器之间共用"改成"从属于一个容器"。
   *
   * 四件事，都只在启动时做一次：
   *   1. 没有 owner 的快照归给默认容器 —— 老版本没有归属信息，而这些快照
   *      多半就是在默认容器里建的。不迁移的话它们会永远列不出来。
   *   2. 策略里的 activeProfile / lastProfile（域级指针）搬进默认容器的
   *      active / lastProfile。字段本身已经从策略白名单里删掉，写回一次就没了。
   *   3. 老版本的锁数据整块删掉 —— 概念取消了，留着只会被后来的代码误读。
   *   4. 各容器里指向"别人的快照"的指针清掉 —— 那些指针是共享时代的产物，
   *      归属确定之后就不成立了（详见下面那段注释）。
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
        // 直接写规范化后的结果，不走 setPolicy：那条路会先读缓存，
        // 而缓存里可能还是迁移前读到的旧对象（onInstalled 时缓存是热的），
        // 照着它写回等于把刚搬走的字段又写回来、还丢掉新值。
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

    // 4. 老版本的自定义容器把"当时共用的那条快照"记在自己的 active 里。快照现在
    //    有了归属（多半归到了默认容器），这些指针就变成了"指向别人的快照" ——
    //    留着的话，用户在自定义容器里点「保存快照」会撞上「这条快照不属于当前容器」。
    //    判据只有一条：还在、且真的属于这个容器，才算数；否则清掉，让这个容器
    //    从"没有快照"开始 —— 它自己的登录态还在虚拟 jar 里，重存一次就好。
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
    // **第一件事**：把界面语言读进来。
    // 后面 `sessions.ensure()` 会给默认容器起名（容器0 / Container 0）、
    // `rebuildMenus()` 要画右键菜单 —— 都按界面语言取词。放晚了，
    // 用户会看到"界面是日语，默认容器却叫 Container 0"。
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
    // service worker 重启后 Chrome 里的代理设置可能还是上一个容器的：
    // 按当前活动标签页对齐一次，别让"浏览器一重启出口就漂了"。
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
    // 语言没读到就抛错的话，用户看到的是英文（词典第 0 段）—— 不致命但会串语种。
    // 幂等且只读一次存储，之后的切换靠 storage.onChanged 跟着走。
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
        // 普通标签页也要领一次待办：之前关掉的自定义容器可能在这个 origin
        // 留下命名空间存储，页面已经没了，只能等下一次加载时清。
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
       * 容器的颜色（`blue` / `red` / …，取值见 `shared/colors.js`）。
       *
       * 颜色不是一个装饰字段：徽标底色和标签组颜色都从它推出来，
       * 所以换色要立刻把两处都刷掉，否则界面上会出现"卡片变绿了、徽标还是蓝的"。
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
       * 容器的浏览器 UA（下拉框选的预设 id，'' = 不修改）。
       *
       * 三处一起改，缺一处就自相矛盾：请求头 `user-agent` 和 Client Hints
       * （`sec-ch-ua*`）走 DNR；页面里的 `navigator.*` 走 MAIN-world 的
       * ua-shim。三处的值都从同一个预设推出来（`shared/ua.js`），
       * 所以不会出现"头里说 Windows、JS 里说 macOS"。
       * 改完立刻重算规则，但已经加载的页面不会变 —— 要刷新才完全生效。
       */
      case 'SET_SESSION_UA': {
        // PRO：改 UA 是"伪造这台浏览器长什么样"，属于付费能力。
        // 只拦**改**，不拦**用** —— 降级之后把已经在跑的假 UA 撤掉，等于
        // 在用户不知情的时候换了他的指纹，比继续用更危险（可能直接掉登录 / 触发风控）。
        //
        // 判据是「新值是不是一个真预设」，不是「这条消息存不存在 ua 字段」：
        // 下拉框的「不修改」发的是空串，那是一次**撤销**，降级用户必须还能点。
        // 写成无条件 requirePro() 的话，他会卡在一个自己关不掉的状态里。
        const ua = normalizeUaId(msg.ua);
        if (ua) await requirePro();
        const session = await sessionFromMessage(msg, sender);
        if (!session) throw new Error(t('err.noSession'));
        const updated = await sessions.update(session.id, { ua });
        await isolation.scheduleRules();
        return sessionView(updated || session, { currentId: session.id });
      }

      /**
       * 把当前页在另一个容器里打开（界面上的「带入」）。
       *
       * `carryState` 是「带状态」那一档：把**当前容器**在这个域上的登录态（cookie +
       * 页面存储）搬进目标容器，再把这一页开出来。搬的是此刻的状态，不是某条快照 ——
       * 所以源容器可以一条快照都没有，目标容器也不会因此"使用中"哪一条。
       */
      case 'OPEN_IN_SESSION': {
        const session = (await sessions.get(msg.id)) || (await defaultSession());
        const near = await nearTabAnchor(msg.tabId);
        const url = msg.url || '';
        const active = msg.active !== false;

        if (msg.carryState) {
          // PRO：「带上当前状态」是跨容器搬登录态，付费能力。
          // 菜单里照常展示（用户得先看见才知道有这回事），点了才拦。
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
       * 这个容器名下的「账号网址」清单（卡片上「站点」那个入口）。
       *
       * 单列一次请求而不是塞进 STATUS：STATUS 是按"当前这个站"算的，
       * 而这个列表要跨所有站点，只有真的点开菜单时才需要。
       */
      case 'SESSION_SITES': {
        const session = (await sessions.get(msg.id)) || (await defaultSession());
        if (!session) throw new Error(t('err.noSession'));
        return { session: sessionView(session, { currentId: session.id }), sites: await sitesForSession(session) };
      }

      /**
       * 在容器里打开某个站的某一页，必要时先把此前选过的快照灌进去。
       *
       * 和 `OPEN_IN_SESSION`（带入）的分工：那个搬的是**当前页**的状态，
       * 这个搬的是**这个容器自己**存过的快照 —— 一个跨容器，一个不跨。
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
       * 代理库 + 此刻真正生效的那一条。
       *
       * `state.appliedProxyId` 是"已经写进 Chrome 的"，和"这个容器配了哪条"是两件事：
       * 多个容器配了不同代理时，只有活动标签页那条是真的。界面必须按前者标「生效中」。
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
       * 一次存一批（从 Clash 配置里勾了好几个节点）。
       *
       * 为什么不让界面循环发 `SAVE_PROXY`：每条都会走一次 `proxyPayload()`
       * （重新问 Chrome 谁在管代理、重新算每个容器用着哪条），导入 10 个节点就是
       * 10 次全量刷新。这里存完统一回一次，顺便把"哪几条没成"如实报回去 ——
       * 部分失败比全失败更难发现，不报的话用户以为都进来了。
       */
      case 'SAVE_PROXIES': {
        const list = Array.isArray(msg.proxies) ? msg.proxies : [];
        if (!list.length) throw new Error(t('err.noProxies'));
        const failed = [];
        let saved = 0;
        for (const item of list) {
          try {
            /*
             * 免费档只让存 1 条：**存到上限为止**，剩下的记进 failed。
             * 整批拒掉更省事，但用户看到的是"导入 Clash 配置，一条都没进来" ——
             * 而他明明有资格留 1 条。失败原因写进 failed，界面本来就会把
             * 第一条原因念出来。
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
       * 给容器换出口。
       *
       * 改完立刻按活动标签页重算：如果改的就是当前这个容器，代理当场生效；
       * 改的是别的容器，key 不变、apply 走 unchanged 分支，什么都不会发生。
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
         * 两个 PRO 开关：**打开**要 PRO，**关掉**永远允许。
         *
         * 只拦"打开"是刻意的 —— 降级用户必须还能把自己身上亮着的开关关掉，
         * 否则他就被锁在一个自己关不掉的状态里（塔防那次就是这么被报的）。
         */
        if (patch.nearTab === true || patch.tempNewWindow === true) await requirePro();
        const before = await getSettings();
        const next = await setSettings(patch);
        // 分组开关是"立即生效"的：关掉就当场拆组，打开就把自定义容器的标签页重新归组。
        // 只在真的变化时做 —— 改「自定义容器用新窗口」不该顺带重排一次标签组。
        if (next.autoGroup !== before.autoGroup) {
          if (next.autoGroup) await applyGroupingAll();
          else await ungroupAll();
        }
        // 关掉「离开容器时断网」要当场把规则撤掉，否则用户以为松开了、其实还在断。
        // 下沉那一档开关同理：打开就要立刻多断一批，关掉就要立刻放开。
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
         * 「自动快照」只对自定义容器生效（默认容器是主容器，登录态不该被自动换掉）。
         * 所以默认容器里连打开都不允许 —— 界面上的开关是禁用的，这里再拦一道，
         * 否则"不可用"只是画上去的。关掉永远允许：那是安全方向。
         */
        if (patch.autoSnapshot === true) {
          const session = await sessionFromMessage(msg, sender);
          if (!isIsolated(session)) throw new Error(t('err.autoSnapIsolatedOnly'));
        }
        return setPolicy(domain, patch);
      }

      /**
       * 「锁住」已经取消：快照从属于容器，别的容器根本看不到它，
       * 也就不需要一个"这条归我"的显式声明来挡住别人。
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
       * 加密备份。
       *
       * 加密放在**后台**做，不放设置页：一份完整备份里有几百条 cookie，
       * 在页面里加密意味着把全部明文先过一遍 DOM 所在的进程；而 SW 本来就已经
       * 拿着这些数据（它天天在灌快照）。页面只负责"给个口令、存个文件"。
       *
       * 口令不落盘、不进日志、不回显 —— 传进来用完就没了。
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
       * 整份备份的导入，分两步。
       *
       * `plan: true` 只解密 + 判重，**一个字都不写**：用户还没决定"覆盖还是跳过"
       * 的时候，库里一条都不该被改。整份备份里可能有几十条同名快照，逐条问是
       * 不现实的，所以界面拿这份清单问一次，再把决定带回来。
       *
       * `conflict` 三档：`skip` / `overwrite` / 缺省（= 老行为，一律追加）。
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
       * 导出单个账号（一条快照）。
       *
       * 口令必填 —— 文件里是这个号的完整登录态。格式与整份备份相同，
       * 所以导出的文件既能被「导入快照」吃下，也能被「导入数据」吃下。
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
       * 导入快照文件（一个账号一条，也吃整份备份）。
       *
       * 同样分两步：`plan` 只判重；`apply` 才写。
       * `sessionId` 是"在哪颗胶囊上右键"的那个容器 —— 文件里的容器在本机
       * 认不出来时落到它上面，比无声无息塞进默认容器更接近用户的本意。
       */
      case 'SNAPSHOT_IMPORT': {
        const { data } = await readBackupFile(msg.file, msg.password);
        if (!data.snapshots.length) {
          // 和 readBackupFile 抛的是同一件事，code 也得一样：界面靠它区分
          // "不是本扩展的文件"和"口令错"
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
         * 带 `section` 时直接落到设置页的某一栏（`#license`）。
         *
         * 为什么不靠 `openOptionsPage()`：它不接受 hash，打开后停在页首 ——
         * 而用户是从「这是 PRO 功能。」点过来的，他要的就是授权那一栏。
         * 这里用 tabs.create 打开带 hash 的地址，设置页自己在 main() 里
         * 读 location.hash 滚过去。
         *
         * 白名单式的清洗（只留小写字母和连字符）不是安全考虑，是防止
         * 消息里塞进来一个 `#../../` 之类的值把 URL 拼坏。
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
     * 授权：排一次心跳 + 「到期才补一次」回源。
     *
     * 放在 start() 而不是 bootstrap() 里，是因为 SW 每次被唤醒都会执行 start() ——
     * 而 bootstrap 只该在装好 / 重启时做重活。回源本身有节流（见 license.js），
     * 所以这里每次唤醒都调是安全的。
     */
    license.start();
    /* 一次 SW 生命周期一条 app_start —— 它顺便回答了「装了的人到底还在用吗」。
       没配统计时是空操作，所以放在这里不用加条件。 */
    analytics.trackStart();
    // service worker 每次被唤醒都是"新的一辈子"：先把每个窗口的活动标签页问一遍，
    // 否则醒来后第一次 Cmd+T 会找不到锚点。
    enqueue(() => seedActiveTabs());

    // 换了界面语言，右键菜单的标题要跟着换 —— 否则设置里切成日语，
    // 右键还是英文，看起来像"只翻译了一半"。菜单是 Chrome 那边存着的静态结构，
    // 只能整批删掉重建。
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
        // 标签页没了，冻结集合就变了。不重算的话，Chrome 会把这条 tabId 的
        // 断网规则留着 —— 这个 id 以后被别的标签页复用，就莫名其妙上不了网。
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
        // 侧边栏这一项必须在监听器里当场调：手势令牌不能跨 await，
        // 进了 enqueue 的 Promise 链就再也打不开了（详见 openSidePanelFromGesture）。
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
     * 认证代理：`fixed_servers` 里没有凭据字段，`Proxy-Authorization` 也不归 DNR
     * 的 modifyHeaders 管 —— 唯一的入口是这里，在代理挑战时把账号密码交出去。
     *
     * 只处理 `details.isProxy` 的挑战。页面自己的 401 顺手接过去，会把网站的
     * 登录框变成"什么都不弹、请求直接失败"，这是最难查的一类 bug。
     * 凭据不落日志、不进快照，只在这一次回调里过一遍。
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
      /* 统计埋点放在这一层，不在 handleMessage 里面：
         它是"所有入口的唯一收口"，而 handleMessage 有一堆提前 return 的
         分支（PRO 拒绝、域名不合法…），埋在里面必然漏掉失败的那一半。
         而"被 PRO 拦下"恰恰是转化漏斗里最该看见的那一步。 */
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
           * code 只有几个约定值：VAULT_LOCKED / PRO / LICENSE / foreign / version / pass / passShort。
           * 界面靠它决定「弹升级引导」还是「当普通错误 toast」。
           *
           * 以前这里只放行 VAULT_LOCKED 一个，别的 code 全被丢掉 —— 漏转发的表现是：
           * 点了 PRO 功能，弹出来的是一句普通报错，用户根本不知道要升级。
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
