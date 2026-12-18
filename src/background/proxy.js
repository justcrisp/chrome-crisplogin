/**
 * 代理库 + `chrome.proxy` 的落地。
 *
 * 分工：
 *   - `src/shared/proxy.js` 是纯函数（解析 / 规范化 / 换算配置），可单测；
 *   - 这里负责读写 `chrome.storage.local` 的代理库、把配置写进 Chrome、
 *     以及在代理挑战时把凭据递出去。
 *
 * 为什么代理挂在**容器**上而不是标签页上：Chrome 的代理设置是整个 profile 一份，
 * PAC 也拿不到 tabId。所以"每个容器一个出口"只能靠"谁是活动标签页就用谁的代理"
 * 来实现（调用点在 app.js）。这里只管"把某一条写进去 / 撤掉"。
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
   * 把上次"写过什么"从 session storage 取回来。
   *
   * 为什么非要落盘：`chrome.proxy.settings.set` 会打断正在走的连接，所以 `apply()`
   * 靠"指纹没变就跳过"来避免反复写。但 MV3 的 service worker 几十秒就被回收，
   * 内存变量跟着没了 —— 醒来后指纹是空的，第一次同步就会对着同一份配置再写一遍，
   * 活动标签页的连接被莫名重置，而且界面上"生效中"也会先错一会儿。
   *
   * 放 session（不是 local）：浏览器重启后 Chrome 自己也会把代理设置清掉，
   * 那份记账跟着失效才是一致的。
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

    // 密码不下发到界面（设置页那个框永远是空的），所以空值只能理解成"不改"。
    // 真要彻底去掉认证，把**用户名**也清空 —— 没有用户名就不存在认证这回事，
    // 这时才允许密码跟着变空。
    if (idx >= 0 && base.password && !String(input.password ?? '').trim()) {
      if (String(patch.username ?? '').trim()) patch.password = base.password;
    }

    // 本地 PAC 的脚本文本同理：可能上百 KB，不随条目下发到界面，所以编辑时
    // 它也是空的。空值 = 不改；要换脚本就重新选一个文件。
    // 少了这一段，改个名字就会把脚本洗掉，保存直接报"本地 PAC 要先选一个文件"。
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

    // 正在生效的那条被改了 → 立刻重写一次，否则"改了等于没改"。
    // 只改密码时 proxyKey 不变，apply 会走 unchanged 分支，不会打断连接。
    if (appliedProxyId && appliedProxyId === next.id) await apply(next);
    return next;
  }

  /**
   * 批量并入代理条目 —— 只给「加密备份恢复」用。
   *
   * 和容器不同，**同 id 的整条覆盖**：代理是"配置"而不是"状态"，
   * 备份里的那一份就是用户想恢复的那一份（端口 / 凭据 / PAC 脚本）。
   * 坏条目跳过而不是让整份备份失败 —— 一条 PAC 写坏了不该赔上其余 20 条。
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
    // 只清"哪一条在生效"，**不动 appliedKey**：Chrome 里的那份配置还在，
    // 它不知道条目被删了。跟着清掉的话，调用方随后 apply(null) 会因为
    // "key 没变"被跳过，结果 Chrome 里留着一条指向已删除代理的配置 ——
    // 用户以为自己在直连，其实所有请求都还在往那个出口走。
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
   * 重新问一次 Chrome"现在是谁在管代理"。
   *
   * `levelOfControl` 会在扩展之外被改掉（用户在系统设置里配了代理、装了别的代理扩展、
   * 企业策略推下来），而 service worker 醒来时内存里是空的。界面要如实说"被谁接管"，
   * 就不能拿一个可能过期的缓存冒充现状。
   */
  async function refresh() {
    await restore();
    levelOfControl = await readControl();
    return state();
  }

  /**
   * 把一条代理写进 Chrome；`null` = 撤掉（回到"不接管"）。
   *
   * 同一条重复写会被跳过：`tabs.onActivated` / `onUpdated` 会把这里当热点调用，
   * 每次都真的 `settings.set` 会打断正在走的连接。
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
   * 代理认证挑战要用的凭据。
   *
   * 只在 `host:port` 命中代理库某一条时给出去 —— 页面自己的 401 不归这里管
   * （见 app.js 里对 `details.isProxy` 的判断）。凭据不落日志、不进快照。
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
