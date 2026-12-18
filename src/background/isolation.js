/**
 * 自定义容器的虚拟隔离层。
 *
 * 目标：自定义容器不再和默认容器共用一个真实 cookie jar。
 * 做法（MV3 下能做到的标准组合）：
 *   1. declarativeNetRequest 按 tabId 注入/移除 Cookie 请求头；
 *   2. declarativeNetRequest 按 tabId 移除 Set-Cookie 响应头，真实 jar 不落自定义容器的 cookie；
 *   3. webRequest.onHeadersReceived 只观察响应头，把 Set-Cookie 收进扩展的虚拟 jar；
 *   4. 内容脚本在 MAIN world 里给 localStorage / sessionStorage / IndexedDB /
 *      document.cookie 做按容器命名空间（见 src/content/storage-shim.js）。
 *
 * 这不是 Chrome 原生 profile 级隔离。DNR 只对网络层生效；DOM 存储必须靠页面里的
 * shim。Service Worker、SharedWorker、部分 CacheStorage 路径仍有边界，README 里写清楚。
 */
import { KEYS } from './store.js';
import { hostMatches, hostOf, originOf } from './policy.js';

const ALL_RESOURCE_TYPES = [
  'main_frame',
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'csp_report',
  'media',
  'websocket',
  'webtransport',
  'webbundle',
  'other',
];

const MAX_RULES = 4900;
const PRIORITY_BASE_REMOVE = 1;
const PRIORITY_DOMAIN = 100;
const PRIORITY_EXACT = 1000;
const PRIORITY_UA = 2000;
// 断网规则要压过一切改头规则：被冻结的标签页连 cookie 都不该再带出去
const PRIORITY_BLOCK = 3000;

function sanitizeToken(id) {
  return String(id || '')
    .replace(/[^a-z0-9]/gi, '')
    .slice(-20);
}

/** 同一容器必须始终得到同一个 token，页面 shim 用它做命名空间。 */
export function sessionToken(sessionOrId) {
  const raw =
    typeof sessionOrId === 'string'
      ? sessionOrId
      : (sessionOrId && (sessionOrId.isolationToken || sessionOrId.id)) || '';
  const clean = sanitizeToken(raw);
  return clean || 'default';
}

export function storagePrefix(sessionOrId) {
  return `__crisplogin_${sessionToken(sessionOrId)}__`;
}

export function shadowKey(sessionOrId) {
  return `__crisplogin_shadow_${sessionToken(sessionOrId)}__`;
}

function cookieDomain(cookie) {
  return String(cookie.domain || '').replace(/^\./, '').toLowerCase();
}

function cookieHostOnly(cookie) {
  return cookie.hostOnly !== false;
}

function cookieExpired(cookie, now = Date.now() / 1000) {
  return Number.isFinite(cookie.expirationDate) && cookie.expirationDate <= now;
}

function normalizeCookie(c) {
  const domain = cookieDomain(c);
  if (!domain || !c.name) return null;
  const out = {
    name: String(c.name),
    value: String(c.value == null ? '' : c.value),
    domain,
    path: String(c.path || '/'),
    secure: !!c.secure,
    httpOnly: !!c.httpOnly,
    hostOnly: !!c.hostOnly,
    sameSite: c.sameSite || 'unspecified',
    session: c.session !== false && !Number.isFinite(c.expirationDate),
    creationTime: Number(c.creationTime) || Date.now() / 1000,
  };
  if (Number.isFinite(c.expirationDate)) out.expirationDate = c.expirationDate;
  return out;
}

function cookieKey(c) {
  return `${cookieDomain(c)}|${c.path || '/'}|${c.name}`;
}

function defaultPath(pathname) {
  const p = String(pathname || '/');
  if (!p.startsWith('/')) return '/';
  if (p === '/') return '/';
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
}

function pathMatches(cookiePath, requestPath) {
  const cp = cookiePath || '/';
  const rp = requestPath || '/';
  if (cp === rp) return true;
  if (!rp.startsWith(cp)) return false;
  return cp.endsWith('/') || rp.charAt(cp.length) === '/';
}

function domainMatchesCookie(cookie, host) {
  const d = cookieDomain(cookie);
  if (!d) return false;
  if (cookieHostOnly(cookie)) return host === d;
  return host === d || host.endsWith('.' + d);
}

function sameSiteValue(v) {
  const s = String(v || '').toLowerCase();
  if (s === 'strict') return 'strict';
  if (s === 'lax') return 'lax';
  if (s === 'none') return 'no_restriction';
  return 'unspecified';
}

/**
 * 解析一条 Set-Cookie。必须能处理 Expires 里的逗号，所以只在第一个分号前拆
 * name=value，后面的属性逐段解析。
 */
export function parseSetCookie(header, requestUrl) {
  const raw = String(header || '').trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(requestUrl);
  } catch {
    return null;
  }
  const host = hostOf(url.href);
  if (!host) return null;

  const first = raw.split(';')[0];
  const eq = first.indexOf('=');
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  if (!name) return null;
  const value = first.slice(eq + 1).trim();

  const now = Date.now() / 1000;
  let domain = host;
  let hostOnly = true;
  let path = defaultPath(url.pathname);
  let secure = false;
  let httpOnly = false;
  let sameSite = 'unspecified';
  let expirationDate = null;
  let maxAge = null;

  for (const part of raw.split(';').slice(1)) {
    const i = part.indexOf('=');
    const key = (i >= 0 ? part.slice(0, i) : part).trim().toLowerCase();
    const val = i >= 0 ? part.slice(i + 1).trim() : '';
    if (!key) continue;
    if (key === 'domain') {
      const d = val.replace(/^\./, '').toLowerCase();
      if (!d) continue;
      if (host === d || host.endsWith('.' + d)) {
        domain = d;
        hostOnly = false;
      } else {
        return null; // 不允许给别的域种 cookie
      }
    } else if (key === 'path') {
      if (val.startsWith('/')) path = val;
    } else if (key === 'secure') {
      secure = true;
    } else if (key === 'httponly') {
      httpOnly = true;
    } else if (key === 'samesite') {
      sameSite = sameSiteValue(val);
    } else if (key === 'max-age') {
      const n = Number(val);
      if (Number.isFinite(n)) maxAge = n;
    } else if (key === 'expires') {
      const t = Date.parse(val);
      if (Number.isFinite(t)) expirationDate = t / 1000;
    }
  }

  if (maxAge !== null) expirationDate = now + maxAge;

  return normalizeCookie({
    name,
    value,
    domain,
    path,
    secure,
    httpOnly,
    hostOnly,
    sameSite,
    expirationDate: expirationDate === null ? undefined : expirationDate,
    session: expirationDate === null,
  });
}

function cookieHeaderFor(cookies) {
  return cookies
    .slice()
    .sort((a, b) => (b.path || '/').length - (a.path || '/').length)
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

function cookieMatchesHost(cookie, host) {
  return domainMatchesCookie(cookie, host);
}

function cookieMatchesUrl(cookie, url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = hostOf(u.href);
  if (!host || !cookieMatchesHost(cookie, host)) return false;
  if (!pathMatches(cookie.path, u.pathname)) return false;
  if (cookie.secure && u.protocol !== 'https:') return false;
  return !cookieExpired(cookie);
}

export function createIsolation({
  chrome,
  store,
  sessions,
  sessionForTabId,
  listTempTabs,
  listUaTabs,
  listBlockedTabs,
  notifyTab,
}) {
  let cache = null;
  let writeChain = Promise.resolve();
  let rulesRunning = null;
  let rulesDirty = false;

  async function readJars() {
    if (cache) return cache;
    const stored = await store.sessionGet(KEYS.jars, {});
    cache = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
    return cache;
  }

  function persist() {
    const snapshot = JSON.parse(JSON.stringify(cache || {}));
    writeChain = writeChain
      .then(() => store.sessionSet(KEYS.jars, snapshot))
      .catch((e) => console.warn('[crisplogin] failed to persist temp cookie jar', e));
    return writeChain;
  }

  async function jar(sessionId) {
    const all = await readJars();
    if (!Array.isArray(all[sessionId])) all[sessionId] = [];
    return all[sessionId];
  }

  function live(list, now = Date.now() / 1000) {
    return (list || []).filter((c) => c && c.name && !cookieExpired(c, now));
  }

  async function list(session, domain) {
    if (!session) return [];
    const all = live(await jar(session.id));
    const d = String(domain || '').toLowerCase();
    if (!d) return all;
    return all.filter((c) => hostMatches(cookieDomain(c), d) || hostMatches(d, cookieDomain(c)));
  }

  async function listForUrl(session, url) {
    if (!session) return [];
    return live(await jar(session.id)).filter((c) => cookieMatchesUrl(c, url));
  }

  async function upsert(session, cookie) {
    if (!session) return null;
    const c = normalizeCookie(cookie);
    if (!c) return null;
    const all = await jar(session.id);
    const key = cookieKey(c);
    const idx = all.findIndex((x) => cookieKey(x) === key);
    if (cookieExpired(c)) {
      if (idx >= 0) all.splice(idx, 1);
    } else if (idx >= 0) {
      all[idx] = { ...all[idx], ...c };
    } else {
      all.push(c);
    }
    await persist();
    await scheduleRules();
    return c;
  }

  async function remove(session, cookie) {
    if (!session) return false;
    const c = normalizeCookie(cookie);
    if (!c) return false;
    const all = await jar(session.id);
    const key = cookieKey(c);
    const idx = all.findIndex((x) => cookieKey(x) === key);
    if (idx < 0) return false;
    all.splice(idx, 1);
    await persist();
    await scheduleRules();
    return true;
  }

  async function clear(session) {
    if (!session) return;
    const all = await readJars();
    delete all[session.id];
    await persist();
    await scheduleRules();
  }

  async function clearDomain(session, domain) {
    if (!session) return;
    const all = await jar(session.id);
    const d = String(domain || '').toLowerCase();
    const kept = all.filter(
      (c) => !(hostMatches(cookieDomain(c), d) || hostMatches(d, cookieDomain(c)))
    );
    const jars = await readJars();
    jars[session.id] = kept;
    await persist();
    await scheduleRules();
  }

  /** 给页面 shim 的非 HttpOnly cookie 影子；HttpOnly 不会出现在 document.cookie 里。 */
  async function shadowForUrl(session, url) {
    const cookies = await listForUrl(session, url);
    return cookies
      .filter((c) => !c.httpOnly)
      .map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        secure: c.secure,
        hostOnly: c.hostOnly,
        sameSite: c.sameSite,
        expirationDate: c.expirationDate,
      }));
  }

  async function shadowForOrigin(session, origin) {
    let host = '';
    try {
      host = hostOf(new URL(origin).href);
    } catch {
      return [];
    }
    if (!host) return [];
    return live(await jar(session.id))
      .filter((c) => !c.httpOnly && cookieMatchesHost(c, host))
      .map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        secure: c.secure,
        hostOnly: c.hostOnly,
        sameSite: c.sameSite,
        expirationDate: c.expirationDate,
      }));
  }

  async function jarForUrl(session, url) {
    return listForUrl(session, url);
  }

  function ruleResources() {
    const types = chrome.declarativeNetRequest && chrome.declarativeNetRequest.ResourceType;
    if (types && typeof types === 'object') {
      const out = Object.values(types).filter((x) => typeof x === 'string');
      if (out.length) return out;
    }
    return ALL_RESOURCE_TYPES;
  }

  function requestHeaderRulesForTab(tabId, tabJar) {
    const rules = [];
    const cookies = live(tabJar);
    const hosts = new Set();
    const domains = new Set();

    for (const c of cookies) {
      if (cookieHostOnly(c)) hosts.add(cookieDomain(c));
      else domains.add(cookieDomain(c));
    }

    // 精确 host：把 host-only cookie 和所有父域 domain cookie 合并成一份。
    for (const host of hosts) {
      const all = cookies.filter((c) => cookieMatchesHost(c, host));
      const secure = cookieHeaderFor(all);
      const insecure = cookieHeaderFor(all.filter((c) => !c.secure));
      const base = {
        tabIds: [tabId],
        resourceTypes: ruleResources(),
      };
      if (secure) {
        rules.push({
          priority: PRIORITY_EXACT + host.split('.').length,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [{ header: 'cookie', operation: 'set', value: secure }],
          },
          condition: { ...base, urlFilter: `|https://${host}^` },
        });
      }
      if (insecure) {
        rules.push({
          priority: PRIORITY_EXACT + host.split('.').length,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [{ header: 'cookie', operation: 'set', value: insecure }],
          },
          condition: { ...base, urlFilter: `|http://${host}^` },
        });
      }
    }

    // domain cookie：只发给该域及子域，并且把父域 domain cookie 一起带上，
    // 用更长的域优先级更高来覆盖父域规则。
    for (const domain of domains) {
      const all = cookies.filter((c) => !cookieHostOnly(c) && cookieMatchesHost(c, domain));
      const secure = cookieHeaderFor(all);
      const insecure = cookieHeaderFor(all.filter((c) => !c.secure));
      const base = {
        tabIds: [tabId],
        requestDomains: [domain],
        resourceTypes: ruleResources(),
      };
      if (secure) {
        rules.push({
          priority: PRIORITY_DOMAIN + domain.split('.').length,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [{ header: 'cookie', operation: 'set', value: secure }],
          },
          condition: { ...base, urlFilter: '|https://' },
        });
      }
      if (insecure) {
        rules.push({
          priority: PRIORITY_DOMAIN + domain.split('.').length,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [{ header: 'cookie', operation: 'set', value: insecure }],
          },
          condition: { ...base, urlFilter: '|http://' },
        });
      }
    }

    return rules;
  }

  async function buildRules() {
    if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.updateSessionRules) {
      return;
    }
    const tabs = (await listTempTabs()) || [];
    const jars = await readJars();
    const rules = [];
    const usedTabs = new Set();

    /*
     * UA 覆盖排在最前面：它只受 MAX_RULES 的截断影响，而 cookie 规则是按
     * 容器里的 cookie 数长出来的，可能几百条。UA 是用户显式设置的，
     * 被挤掉的话界面上选了却"看起来没生效"。
     *
     * 同一个 UA 的标签页合并成一条规则（condition.tabIds 收数组），
     * 不必一个 tab 一条。
     */
    const uaByTab = new Map();
    for (const item of (listUaTabs ? await listUaTabs() : []) || []) {
      const tabId = Number(item && item.tabId);
      const ua = String((item && item.ua) || '');
      if (!Number.isFinite(tabId) || tabId <= 0 || !ua) continue;
      if (!uaByTab.has(ua)) uaByTab.set(ua, { hints: (item && item.hints) || null, tabIds: [] });
      uaByTab.get(ua).tabIds.push(tabId);
    }
    for (const [ua, group] of uaByTab) {
      /*
       * Client Hints 必须跟着 UA 一起改。只改 user-agent 而留着真实的
       * `sec-ch-ua-platform: "macOS"`，服务器拿两个头一比就知道"这句 Windows
       * 是编的"。Safari / 微信身份则要**删掉**这三个头 —— 真 Safari 根本不发。
       */
      const requestHeaders = [{ header: 'user-agent', operation: 'set', value: ua }];
      const hints = group.hints;
      if (hints && hints.set) {
        for (const [header, value] of Object.entries(hints.set)) {
          requestHeaders.push({ header, operation: 'set', value });
        }
      } else if (hints && hints.remove) {
        for (const header of hints.remove) requestHeaders.push({ header, operation: 'remove' });
      }
      rules.push({
        priority: PRIORITY_UA,
        action: { type: 'modifyHeaders', requestHeaders },
        condition: { tabIds: group.tabIds, resourceTypes: ruleResources() },
      });
    }

    /*
     * 冻结：非活动容器的标签页整条断网。
     *
     * 为什么需要：Chrome 的代理设置是全局一份。切到容器 2 之后，容器 1 的后台标签页
     * 只要发起**新连接**（视频切片、轮询、API 调用），就会走容器 2 的出口 ——
     * 两个本该分开的账号共用一个 IP。已经建立的连接切不走（Chrome 不切断正在传的
     * socket），但空闲连接会被回收，所以"下一个请求"一定会串。
     *
     * 阻断比 discard 温和：页面不卸载、状态不丢，只是请求直接失败（ERR_BLOCKED_BY_CLIENT）。
     * 代价是页面会看到网络错误 —— 所以只在容器配了代理时启用（见 app.js 的 listBlockedTabs）。
     */
    const blocked = ((listBlockedTabs ? await listBlockedTabs() : []) || [])
      .map((x) => Number(x))
      .filter((x) => Number.isFinite(x) && x > 0);
    if (blocked.length) {
      rules.push({
        priority: PRIORITY_BLOCK,
        action: { type: 'block' },
        condition: { tabIds: [...new Set(blocked)], resourceTypes: ruleResources() },
      });
    }

    for (const item of tabs) {
      const tabId = Number(item && item.tabId);
      const sessionId = item && item.sessionId;
      if (!Number.isFinite(tabId) || tabId <= 0 || !sessionId || usedTabs.has(tabId)) continue;
      usedTabs.add(tabId);

      // 兜底：当前 tab 的 Cookie 头只能由我们的规则决定，真实 jar 不参与。
      rules.push({
        priority: PRIORITY_BASE_REMOVE,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [{ header: 'cookie', operation: 'remove' }],
        },
        condition: { tabIds: [tabId], resourceTypes: ruleResources() },
      });
      // 真实 jar 不接收自定义容器的 Set-Cookie，避免污染默认容器。
      rules.push({
        priority: PRIORITY_BASE_REMOVE,
        action: {
          type: 'modifyHeaders',
          responseHeaders: [{ header: 'set-cookie', operation: 'remove' }],
        },
        condition: { tabIds: [tabId], resourceTypes: ruleResources() },
      });

      for (const r of requestHeaderRulesForTab(tabId, jars[sessionId] || [])) {
        if (rules.length >= MAX_RULES) break;
        rules.push(r);
      }
      if (rules.length >= MAX_RULES) break;
    }

    let existing = [];
    try {
      existing = await chrome.declarativeNetRequest.getSessionRules();
    } catch {
      existing = [];
    }
    const removeRuleIds = (existing || []).map((r) => r.id).filter((id) => Number.isFinite(id));

    // 规则 id 每次重建，简单且不会和旧规则打架。
    rules.forEach((r, i) => {
      r.id = i + 1;
    });

    try {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules: rules });
    } catch (e) {
      console.warn('[crisplogin] failed to update container DNR rules', e);
    }
  }

  function scheduleRules() {
    rulesDirty = true;
    if (rulesRunning) return rulesRunning;
    rulesRunning = (async () => {
      while (rulesDirty) {
        rulesDirty = false;
        await buildRules();
      }
    })().finally(() => {
      rulesRunning = null;
    });
    return rulesRunning;
  }

  async function syncRules() {
    // 只 await 一次是不够的：如果上一轮刚好跑完 while 判断、正要收尾，
    // 我们这次把 rulesDirty 置起来时它已经不看这个标志了 —— promise 会直接
    // resolve，而我们的变更压根没进规则（表现为"规则还是旧的"）。
    // 所以等到真的不脏为止。
    let guard = 0;
    do {
      await scheduleRules();
    } while (rulesDirty && ++guard < 5);
  }

  async function observeResponse(details) {
    const tabId = details && Number(details.tabId);
    if (!Number.isFinite(tabId) || tabId <= 0) return false;
    const session = sessionForTabId ? await sessionForTabId(tabId) : null;
    if (!session || session.mode !== 'isolated') return false;

    const headers = (details.responseHeaders || []).filter(
      (h) => String(h.name || '').toLowerCase() === 'set-cookie'
    );
    if (!headers.length) return false;

    let changed = false;
    for (const h of headers) {
      const values = String(h.value || '').split('\n');
      for (const value of values) {
        const cookie = parseSetCookie(value, details.url);
        if (!cookie) continue;
        const all = await jar(session.id);
        const key = cookieKey(cookie);
        const idx = all.findIndex((x) => cookieKey(x) === key);
        if (cookieExpired(cookie)) {
          if (idx >= 0) {
            all.splice(idx, 1);
            changed = true;
          }
        } else if (idx >= 0) {
          all[idx] = { ...all[idx], ...cookie };
          changed = true;
        } else {
          all.push(cookie);
          changed = true;
        }
      }
    }

    if (!changed) return false;
    await persist();
    if (notifyTab) {
      try {
        const origin = originOf(details.url);
        const cookies = origin ? await shadowForOrigin(session, origin) : [];
        notifyTab(tabId, { type: 'ISOLATION_SHADOW', origin, cookies });
      } catch {
        /* tab 可能已经关了 */
      }
    }
    await scheduleRules();
    return true;
  }

  /** 页面 document.cookie 写入 → 虚拟 jar。 */
  async function setFromPage(session, url, cookieString) {
    const cookie = parseSetCookie(cookieString, url);
    if (!cookie) return false;
    await upsert(session, cookie);
    return true;
  }

  return {
    sessionToken,
    storagePrefix,
    shadowKey,
    list,
    listForUrl,
    jarForUrl,
    upsert,
    remove,
    clear,
    clearDomain,
    shadowForUrl,
    shadowForOrigin,
    syncRules,
    scheduleRules,
    observeResponse,
    setFromPage,
  };
}
