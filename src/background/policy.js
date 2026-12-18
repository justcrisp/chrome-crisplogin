/**
 * Domains, scopes and policy. Pure functions with no chrome API dependency, so
 * they are easy to unit test.
 */

/**
 * Common multi-part public suffixes. The full PSL has close to ten thousand
 * entries; this list covers two-part suffixes for the major countries and regions
 * of East and Southeast Asia, Europe and the Americas, plus common hosting-platform
 * suffixes (github.io and similar). On a match the scope takes three labels;
 * otherwise two.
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
 * Registrable domain (eTLD+1). Used to group mail.google.com and google.com
 * into one scope, so a child domain is not cleared while the parent stays.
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
 * Build the origin list browsingData needs.
 *
 * Storage data (localStorage, IndexedDB, CacheStorage) is stored per full
 * origin, and an origin includes the port: http://127.0.0.1:3000 and
 * http://127.0.0.1 are different storage buckets. So besides the two schemes
 * with the default port for each host, include the exact origins observed in
 * real navigation (with port). Otherwise sites on non-default ports are
 * missed.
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
   * Auto snapshot: when the domain opens, pick up the snapshot this container
   * used last.
   *
   * Difference from autoSwitch / autoProfile: those are explicit user choices
   * to always switch to one snapshot, while this continues from last time.
   * The pointer is updated whenever a snapshot is actually applied, so the
   * user does not choose. It only takes effect when the container has no
   * active snapshot, and never overrides the current choice.
   *
   * Only for custom containers: the default container is the browser's main
   * container, and its login state should stay under the user's control, not
   * be replaced because it was "used last time".
   *
   * The pointer (which snapshot was used last) is not in the policy: snapshots
   * belong to containers and so does the pointer, stored as lastProfile on the
   * session record. The policy only holds "should this domain auto resume".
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
 * Whether closing the last tab of a domain should trigger cleanup. Extracted
 * as a function so it can have regression tests; this boolean is the easiest
 * one to get backwards.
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
 * Whether opening a page should switch accounts automatically. Do not switch
 * when the container already uses the target; otherwise the reload triggered
 * by restore loops forever.
 *
 * currentId must come from the caller for the current container: the same
 * domain uses different snapshots in different containers, and a domain-level
 * field would make another container think it is already switched.
 */
export function shouldAutoSwitch(policy, currentId = '') {
  if (!policy) return false;
  if (!policy.autoSwitch) return false;
  if (!policy.autoProfile) return false;
  return policy.autoProfile !== currentId;
}

/**
 * Whether opening a page should pick up the snapshot this container used last
 * (auto snapshot).
 *
 * currentId is the snapshot this container uses on the domain ('' = none yet);
 * lastId is the snapshot this container used last (per container, see
 * sessions.lastProfile). It acts only when the container has no snapshot yet:
 * once a snapshot is in use (auto resumed or chosen by the user), it does not
 * override it. Switching wipes the current session and reloads the page, which
 * is too high a price to pay over the user's choice.
 */
export function shouldAutoRestore(policy, currentId = '', lastId = '') {
  if (!policy) return false;
  if (!policy.autoSnapshot) return false;
  if (!lastId) return false;
  return !currentId;
}

/**
 * "The pointer says in use, but the session is not actually in the container"
 * means it must be applied again.
 *
 * Why this mismatch exists: the snapshot pointer (`sessions.active`) is
 * persisted, while the session itself for a custom container lives in the
 * virtual jar in `chrome.storage.session`, which is cleared when the browser
 * closes. After a restart the UI still says "in use" while the page is signed
 * out. The user sees the account gone after a while, and switching to another
 * snapshot and back fixes it.
 *
 * The test uses a receipt, not "does the jar have cookies": a receipt records
 * that the session was actually applied when the pointer was written, and has
 * nothing to do with cookie count. Some sites keep the whole session in
 * localStorage and the jar is empty; testing cookies would re-apply on every
 * load (infinite reload).
 *
 * appliedId equals currentId means it was applied, so do nothing. Otherwise
 * (including empty) it needs to be applied again.
 */
export function needsSnapshotReapply({ currentId = '', appliedId = '' } = {}) {
  if (!currentId) return false;
  return currentId !== appliedId;
}
