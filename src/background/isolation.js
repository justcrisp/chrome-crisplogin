/**
 * Virtual isolation layer for custom containers.
 *
 * Goal: custom containers no longer share one real cookie jar with the default
 * container. The approach is the standard combination available under MV3:
 *   1. declarativeNetRequest injects and removes the Cookie request header per tabId;
 *   2. declarativeNetRequest strips Set-Cookie response headers per tabId so the real
 *      jar never stores cookies from a custom container;
 *   3. webRequest.onHeadersReceived only observes response headers and collects
 *      Set-Cookie into the extension's virtual jar;
 *   4. content scripts, in the MAIN world, namespace localStorage / sessionStorage /
 *      IndexedDB / document.cookie per container (see src/content/storage-shim.js).
 *
 * This is not Chrome's native profile-level isolation. DNR only affects the network
 * layer; DOM storage depends on the in-page shim. Service Workers, SharedWorkers
 * and some CacheStorage paths still have edges; the README spells them out.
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
 * Parse one Set-Cookie header. Expires contains a comma, so split name=value
 * only up to the first semicolon, then parse the attributes one by one.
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

    // A domain cookie is sent to the domain and its subdomains. Include the
    // parent domain cookies too and let the longer domain win, so a specific
    // rule overrides a parent rule.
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
     * UA rules come first: they are only affected by the MAX_RULES cutoff,
     * while cookie rules grow with the number of cookies in a container and
     * can reach several hundred. A UA is set explicitly by the user, and if
     * its rule is pushed out the UI selection looks like it has no effect.
     *
     * Tabs with the same UA share one rule (condition.tabIds takes an array)
     * instead of one rule per tab.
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
       * Client Hints must change with the UA. Changing only user-agent while
       * leaving the real `sec-ch-ua-platform: "macOS"` lets the server compare
       * the two headers and see that the Windows claim is fake. Safari and
       * WeChat profiles must delete all three headers, because real Safari
       * never sends them.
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
     * Freeze: cut network access for tabs of inactive containers.
     *
     * Why this is needed: Chrome keeps one proxy setting for the whole profile.
     * After switching to container 2, background tabs of container 1 open new
     * connections (video segments, polling, API calls) through container 2's
     * egress, so two accounts that should be separate share one IP. Open
     * connections are not moved (Chrome does not cut a socket in flight), but
     * idle connections are reclaimed, so the next request always leaks.
     *
     * Blocking is gentler than discard: the page is not unloaded and state is
     * kept, requests just fail with ERR_BLOCKED_BY_CLIENT. The cost is that
     * pages see network errors, so this is enabled only when containers use
     * proxies (see listBlockedTabs in app.js).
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
    // Awaiting once is not enough: if the previous round had just finished the
    // while check and was about to exit, it will not look at rulesDirty again
    // when we set it, the promise resolves, and our change never reaches the
    // rules (the rules stay stale). So wait until it is really not dirty.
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
