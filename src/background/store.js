/**
 * Thin wrapper around chrome.storage.
 *
 * local   : persisted: policy, snapshots, domain index
 * session : memory only (gone when the browser closes): tab→domain map, pending
 *           restore payloads, key cache
 *
 * Keeping transient state in session is deliberate: session is cleared automatically
 * on browser restart, which naturally avoids stale-state bugs such as ghost tab
 * entries.
 */
export function createStore(chrome) {
  const local = chrome.storage.local;
  const session = chrome.storage.session;

  return {
    async get(key, fallback = null) {
      const res = await local.get(key);
      return res[key] === undefined ? fallback : res[key];
    },
    async set(key, value) {
      await local.set({ [key]: value });
    },
    async del(key) {
      await local.remove(key);
    },
    async getAll() {
      return local.get(null);
    },

    async sessionGet(key, fallback = null) {
      const res = await session.get(key);
      return res[key] === undefined ? fallback : res[key];
    },
    async sessionSet(key, value) {
      await session.set({ [key]: value });
    },
    async sessionDel(key) {
      await session.remove(key);
    },
  };
}

export const KEYS = {
  policy: (d) => `policy:${d}`,
  origins: (d) => `origins:${d}`,   // 观察到的精确 origin（含端口）
  vault: (d) => `vault:${d}`,
  domains: 'domains',        // 已隐身域名索引
  defaults: 'defaults',
  settings: 'settings',      // 全局设置（自动标签分组等）
  sessions: 'sessions',      // 命名容器：自定义容器 / 默认容器
  proxies: 'proxies',        // 代理库：容器按 id 引用其中一条（容器级出口）
  vaultMeta: 'vaultMeta',
  // 授权记录（PRO）。放 local 不放 sync：席位是按设备算的，
  // 同步过去等于把一把码铺满用户所有设备，席位就不作数了。
  license: 'license',
  // 「上次为什么被降级」的记忆（revoked / unbound）。跨 SW 实例的唯一事实来源。
  licenseMarker: 'cgLicenseState',
  // 宽限期的截止时间（服务器给的那一次）。本地时钟只用来判断"窗口还在不在"。
  graceUntil: 'cgGraceUntil',
  // 上一次**真的发出** verify 的时间。SW 每次唤醒都会走到排期逻辑，不节流就是刷屏。
  licenseAttempt: 'cgLicenseRefreshAt',
  // 评价提示的状态：见过没有 / 什么时候可以再问 / 已经去评过。
  review: 'review',
  // 「这个设备上已经看过哪个版本的更新说明」。
  // 放 local 不放 sync：一台机器上装完看过了，不该把另一台机器上的提示也吞掉。
  changelogSeen: 'changelogSeen',
  // 老版本「锁住快照」留下的数据。锁已经取消，启动时整块删掉。
  legacyLocks: 'snapshotLocks',
  // session
  tabmap: 'tabmap',             // tabId -> { host, url, domains }：这个标签页碰过哪些托管域
  pending: 'pending',           // origin -> 待灌回的 localStorage
  vaultKey: 'vaultKey',
  storageCache: 'storageCache', // origin -> 最近一次读到的 localStorage（关标签页时用）
  switchGuard: 'switchGuard',   // domain -> 上次自动切号时间，防抖
  jars: 'jars',                 // 自定义容器的虚拟 cookie jar（session storage，浏览器关闭即清）
  // 「这条快照的登录态此刻真的在这个容器里」的收据：`<containerId>|<domain>` -> snapshotId。
  // 放 session 而不是 local，理由和 jars 一样：它记的是**这一次浏览器里**灌过没有。
  // 浏览器一关，jar 和收据一起没 —— 指针（local）却还留着，
  // 于是下次打开就会出现"界面说使用中、页面其实是登出"的假象。
  appliedSnapshots: 'appliedSnapshots',
  // 已经写进 Chrome 的那份代理配置的记账。放 session 而不是内存变量：
  // MV3 的 service worker 几十秒就被回收一次，醒来后如果忘了"我写过什么"，
  // 会对着同一份配置再 set 一遍 —— 那会打断正在走的连接。
  proxyApplied: 'proxyApplied',
  storageCleanup: 'storageCleanup', // 窗口已关、页面存储来不及清时的待办（下次访问该 origin 时由 shim 清）
};
