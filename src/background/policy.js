/**
 * 域名 / 作用域 / 策略 —— 纯函数，不依赖 chrome API，便于单测。
 */

/**
 * 常见的"二级公共后缀"。完整 PSL 有近万条，这里收录中国大陆/港台/日韩/东南亚/
 * 欧美主要国家的双段后缀，以及常见的托管平台后缀（github.io 之类）。
 * 命中后作用域取三段，否则取两段。
 */
const MULTI_PART_SUFFIXES = new Set([
  // 英国
  'ac.uk', 'co.uk', 'gov.uk', 'ltd.uk', 'me.uk', 'net.uk', 'org.uk', 'plc.uk', 'sch.uk',
  // 中国
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn', 'mil.cn', 'ah.cn', 'bj.cn',
  'cq.cn', 'fj.cn', 'gd.cn', 'gs.cn', 'gz.cn', 'ha.cn', 'hb.cn', 'he.cn', 'hi.cn', 'hk.cn',
  'hl.cn', 'hn.cn', 'jl.cn', 'js.cn', 'jx.cn', 'ln.cn', 'mo.cn', 'nm.cn', 'nx.cn', 'qh.cn',
  'sc.cn', 'sd.cn', 'sh.cn', 'sn.cn', 'sx.cn', 'tj.cn', 'tw.cn', 'xj.cn', 'xz.cn', 'yn.cn',
  'zj.cn',
  // 港澳台
  'com.hk', 'edu.hk', 'gov.hk', 'idv.hk', 'net.hk', 'org.hk',
  'com.tw', 'club.tw', 'ebiz.tw', 'edu.tw', 'game.tw', 'gov.tw', 'idv.tw', 'net.tw', 'org.tw',
  'com.mo', 'edu.mo', 'gov.mo', 'net.mo', 'org.mo',
  // 日本 / 韩国
  'ac.jp', 'ad.jp', 'co.jp', 'ed.jp', 'go.jp', 'gr.jp', 'lg.jp', 'ne.jp', 'or.jp',
  'ac.kr', 'co.kr', 'go.kr', 'ne.kr', 'or.kr', 'pe.kr', 're.kr',
  // 东南亚 / 南亚
  'com.sg', 'edu.sg', 'gov.sg', 'net.sg', 'org.sg', 'per.sg',
  'com.my', 'edu.my', 'gov.my', 'idv.my', 'net.my', 'org.my',
  'ac.id', 'co.id', 'go.id', 'mil.id', 'net.id', 'or.id', 'sch.id', 'web.id',
  'com.ph', 'edu.ph', 'gov.ph', 'net.ph', 'org.ph',
  'com.vn', 'edu.vn', 'gov.vn', 'net.vn', 'org.vn',
  'ac.th', 'co.th', 'go.th', 'in.th', 'net.th', 'or.th',
  'com.pk', 'com.bd', 'com.np', 'com.lk',
  // 大洋洲
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'asn.au', 'id.au',
  'co.nz', 'net.nz', 'org.nz', 'govt.nz', 'ac.nz', 'geek.nz', 'school.nz',
  // 美洲
  'com.br', 'net.br', 'org.br', 'gov.br', 'edu.br', 'art.br', 'blog.br',
  'com.mx', 'net.mx', 'org.mx', 'gob.mx', 'edu.mx',
  'com.ar', 'net.ar', 'org.ar', 'gob.ar', 'edu.ar',
  'com.co', 'net.co', 'org.co', 'gov.co', 'edu.co',
  'com.pe', 'com.ve', 'com.ec', 'com.uy', 'com.py', 'com.bo',
  'com.do', 'com.gt', 'com.sv', 'com.hn', 'com.ni', 'com.pa', 'com.cr',
  // 欧洲
  'com.tr', 'net.tr', 'org.tr', 'gov.tr', 'edu.tr', 'av.tr', 'bbs.tr',
  'com.ru', 'net.ru', 'org.ru', 'msk.ru', 'spb.ru',
  'com.ua', 'net.ua', 'org.ua', 'gov.ua', 'edu.ua', 'in.ua',
  'com.pl', 'net.pl', 'org.pl', 'info.pl', 'biz.pl',
  'com.es', 'nom.es', 'org.es', 'gob.es', 'edu.es',
  'com.pt', 'com.gr', 'com.cy', 'com.mt', 'co.at', 'or.at',
  // 中东 / 非洲
  'co.il', 'net.il', 'org.il', 'ac.il', 'gov.il', 'muni.il',
  'com.sa', 'com.ae', 'co.ae', 'net.ae', 'org.ae', 'ac.ae', 'gov.ae',
  'com.eg', 'com.kw', 'com.qa', 'com.om', 'com.bh', 'com.jo', 'com.lb',
  'co.za', 'net.za', 'org.za', 'gov.za', 'ac.za', 'web.za',
  'co.ke', 'co.tz', 'co.ug', 'com.ng', 'com.gh',
  // 托管平台（每个用户站点视为独立站点）
  'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'vercel.app', 'netlify.app',
  'web.app', 'firebaseapp.com', 'appspot.com', 'herokuapp.com', 'blogspot.com',
  'azurewebsites.net', 'glitch.me', 'surge.sh', 'onrender.com', 'fly.dev', 'deno.dev',
]);

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

export function isIpHost(host) {
  return IPV4.test(host) || host.startsWith('[') || host.includes(':');
}

/** 从 URL 取 hostname；非 http(s) 返回 ''。 */
export function hostOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** 从 URL 取 origin（含端口）；非 http(s) 返回 ''。 */
export function originOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.origin;
  } catch {
    return '';
  }
}

export function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/\.$/, '');
}

/**
 * 可注册域（eTLD+1）。用于把 mail.google.com / google.com 归到同一个作用域，
 * 避免"清了子域、漏了父域"。
 */
export function registrableDomain(host) {
  const h = normalizeHost(host);
  if (!h) return '';
  if (isIpHost(h)) return h;
  const parts = h.split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const last2 = parts.slice(-2).join('.');
  if (MULTI_PART_SUFFIXES.has(last2)) return parts.slice(-3).join('.');
  return last2;
}

/** host 是否属于 domain（含自身与任意层级子域）。 */
export function hostMatches(host, domain) {
  const h = normalizeHost(host);
  const d = normalizeHost(domain);
  if (!h || !d) return false;
  if (h === d) return true;
  if (isIpHost(d)) return false;
  return h.endsWith('.' + d);
}

/**
 * 构造 browsingData 需要的 origin 列表。
 *
 * 存储类数据（localStorage / IndexedDB / CacheStorage）是**按完整 origin** 存的，
 * origin 含端口：http://127.0.0.1:3000 与 http://127.0.0.1 是两个不同的存储桶。
 * 所以除了按 host 补默认端口的两种 scheme，还要把真实导航中观察到的
 * 精确 origin（带端口）原样带上，否则非默认端口的站点会漏清。
 */
export function originsFor(domain, hosts = [], exactOrigins = []) {
  const d = normalizeHost(domain);
  if (!d) return [];

  const out = new Set();
  const hostSet = new Set([d]);

  for (const h of hosts) {
    if (hostMatches(h, d)) hostSet.add(normalizeHost(h));
  }

  for (const o of exactOrigins) {
    try {
      const u = new URL(o);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      if (!hostMatches(u.hostname, d)) continue;
      out.add(u.origin);
      hostSet.add(u.hostname.toLowerCase());
    } catch {
      /* 不是合法 URL，忽略 */
    }
  }

  for (const h of hostSet) {
    out.add(`https://${h}`);
    out.add(`http://${h}`);
  }
  return [...out];
}

export const DEFAULT_POLICY = Object.freeze({
  autoWipe: true,        // 关闭标签页时自动清除（需求 3）
  wipeHistory: true,     // 访问时不留历史（需求 3）
  wipeOnStartup: true,   // 浏览器启动时清除崩溃残留
  purgeCache: false,     // 同时清 HTTP 缓存（全浏览器范围，默认关）
  intentional: false,    // 该域当前持有"有意保留"的容器（快照恢复后为 true）

  // ---- 切号相关 ----
  autoSwitch: false,     // 打开该域时自动切到指定快照
  autoProfile: '',       // 自动切换的目标快照 id

  /**
   * 自动快照：在这个域被打开时，自动接上「这个容器上次用过的快照」。
   *
   * 和 autoSwitch / autoProfile 的区别：那两个是用户显式指定"永远切到这一条"，
   * 这里是"接着上次用"—— 指针由每次真正启用快照时自动更新，用户不用挑。
   * 所以它在该容器还没有 active 快照时才生效，不覆盖用户当前的选择。
   *
   * 只对**自定义容器**生效：默认容器是浏览器的主容器，它的登录态应该由用户
   * 自己掌控，不该因为"上次用过"就被自动换掉。
   *
   * 指针（上次用的是哪条）**不在策略里**：快照从属于容器，指针也得按容器记，
   * 存在 sessions 记录的 lastProfile 上。策略里只留"这个域要不要自动接"。
   */
  autoSnapshot: false,

  lastWipeAt: 0,
  createdAt: 0,
  updatedAt: 0,
});

const POLICY_FIELDS = Object.keys(DEFAULT_POLICY);
const POLICY_STRINGS = new Set(['autoProfile']);

/** 白名单化策略对象，丢弃未知字段、修正类型。 */
export function normalizePolicy(input = {}) {
  const out = {};
  for (const k of POLICY_FIELDS) {
    const v = input[k];
    if (POLICY_STRINGS.has(k)) {
      out[k] = typeof v === 'string' ? v.slice(0, 40) : DEFAULT_POLICY[k];
    } else if (typeof DEFAULT_POLICY[k] === 'boolean') {
      out[k] = v === undefined ? DEFAULT_POLICY[k] : !!v;
    } else {
      out[k] = Number.isFinite(v) ? Number(v) : DEFAULT_POLICY[k];
    }
  }
  out.domain = normalizeHost(input.domain);
  return out;
}

export function makePolicy(domain, patch = {}) {
  const now = Date.now();
  return normalizePolicy({ ...DEFAULT_POLICY, domain, createdAt: now, updatedAt: now, ...patch });
}

/**
 * 最后一个该域标签页关闭后是否应触发清理。
 * 单独抽出来是为了能对它做回归测试（这是最容易写反的布尔条件）。
 */
export function shouldWipeOnClose(policy, remainingTabs) {
  if (!policy) return false;
  if (!policy.autoWipe) return false;
  return remainingTabs <= 0;
}

/** 启动时是否应清理残留。intentional 表示"用户明确恢复了容器，别动"。 */
export function shouldWipeOnStartup(policy) {
  if (!policy) return false;
  if (policy.intentional) return false;
  return !!policy.wipeOnStartup;
}

/**
 * 打开页面后是否应自动切号。
 * 当前容器已经用的是目标时不再切 —— 否则 restore 触发的重新加载会无限循环。
 *
 * currentId 必须由调用方按**当前容器**给出：同一个域在不同容器里用的是不同快照，
 * 拿域级字段判断会让另一个容器误以为"已经切好了"。
 */
export function shouldAutoSwitch(policy, currentId = '') {
  if (!policy) return false;
  if (!policy.autoSwitch) return false;
  if (!policy.autoProfile) return false;
  return policy.autoProfile !== currentId;
}

/**
 * 打开页面后是否该自动接上「这个容器上次用过的快照」（自动快照）。
 *
 * currentId 是这个容器当前在该域上用的快照 id（'' = 还没用任何快照）；
 * lastId 是这个容器上次用过的快照 id（按容器记，见 sessions.lastProfile）。
 * 只在"这个容器还没用任何快照"时动手：一旦它已经用了某条（自动接上的，或者
 * 用户自己切过去的），就不再覆盖 —— 切号会抹掉当前登录态并重载页面，
 * 抢用户的选择代价太高。
 */
export function shouldAutoRestore(policy, currentId = '', lastId = '') {
  if (!policy) return false;
  if (!policy.autoSnapshot) return false;
  if (!lastId) return false;
  return !currentId;
}

/**
 * 「指针说使用中，可那份登录态其实不在容器里」—— 需要重新灌一次。
 *
 * 为什么会有这种不一致：快照指针（`sessions.active`）落盘，而登录态本体在
 * 自定义容器的虚拟 jar 里，那份是 `chrome.storage.session`，浏览器一关就没了。
 * 于是重启之后，界面照旧显示「使用中」，页面却是登出状态 —— 用户看到的是
 * "过一段时间回来，号就掉了"，而手动切一下别的快照再切回来又好了。
 *
 * 判据用**收据**而不是"jar 里有没有 cookie"：收据是"指针写下时，登录态确实
 * 灌进去了"这件事的凭证，和 cookie 数量无关。有些站点登录态全在 localStorage，
 * jar 本来就是空的；按 cookie 判断会让它们每次加载都重灌一遍（无限重载）。
 *
 * `appliedId` 与 `currentId` 相等 → 灌过，什么都不做；不等（含空）→ 需要重灌。
 */
export function needsSnapshotReapply({ currentId = '', appliedId = '' } = {}) {
  if (!currentId) return false;
  return currentId !== appliedId;
}
