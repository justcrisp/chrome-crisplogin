/**
 * Proxy entries (shared by popup / side panel / options page / background).
 *
 * Only **pure functions** live here: parsing, normalising and converting to the
 * config shape chrome.proxy expects. The actual `chrome.proxy` calls are in
 * `src/background/proxy.js`.
 *
 * Facts that must be stated clearly, with UI copy and the README following the same
 * wording:
 *
 * 1. Chrome's proxy setting is **one per profile**, and PAC gets no tabId. There is
 *    no native "one proxy per tab". So proxies attach to **containers**, and which
 *    one is active depends on the active tab (see syncProxyForActiveTab in app.js).
 * 2. Credentials do not go into the proxy config: `fixed_servers` has no credential
 *    field, and authentication goes through `webRequest.onAuthRequired`. Changing a
 *    password therefore does not require rewriting the proxy settings (proxyKey
 *    contains no credentials).
 * 3. Chrome does not support SOCKS4 / SOCKS5 credentials; if entered, they are not
 *    used in the handshake. Only http / https proxy authentication is answered.
 * 4. A proxy can be **a fixed egress** (host:port) or **a PAC script**
 *    (`mode: 'pac_script'`). A PAC script either gives Chrome a URL to fetch or is
 *    embedded as text (`pacScript.data`); local files use the latter. In PAC mode
 *    `bypassList` has no effect: the script decides routing.
 */

import { t } from './i18n.js';

export const PROXY_SCHEMES = [
  { id: 'http', label: 'HTTP', auth: true },
  { id: 'https', label: 'HTTPS', auth: true },
  { id: 'socks4', label: 'SOCKS4', auth: false },
  { id: 'socks5', label: 'SOCKS5', auth: false },
];

/**
 * 一条代理的两种形态（`kind`）：
 *
 *   - `fixed` —— 手填 / 粘贴的一个出口（host:port）；
 *   - `pac`   —— 一段决定"谁走代理、走哪条"的脚本。
 *
 * 两者在 `chrome.proxy` 里是完全不同的 `mode`，所以从存储到配置都得分开走。
 * 「从 Clash 配置导入」**不是第三种形态**：它只是导入来源，读出来的节点仍然
 * 落成 `fixed` 条目（见 `src/shared/clash.js`）。
 */

/**
 * 本地 PAC 脚本的大小上限。
 *
 * 常规 PAC 只有几 KB，几百 KB 那种基本是把整个域名表塞进去了 ——
 * 再大就不该存进 `chrome.storage.local`（写入要序列化，读一次就要反序列化一次，
 * 而且它会跟着代理库整体读写）。超了直接报错，别悄悄截断：截断的脚本语法还是对的，
 * 只是少了几条规则，那种"看着在跑、其实少了半边"最难查。
 */
export const PAC_DATA_MAX = 256 * 1024;


const SCHEME_IDS = new Set(PROXY_SCHEMES.map((s) => s.id));
const BY_ID = new Map(PROXY_SCHEMES.map((s) => [s.id, s]));

/**
 * 默认绕过名单。
 *
 * `<local>` 是 Chrome 的内置记号（所有"看起来是本机"的主机名）。这条默认值
 * 不是随手写的：这个扩展的第二个场景就是本地客户端登录 —— 提供方最后 302 到
 * `http://127.0.0.1:8085/?code=...`，那个回调**不该**被塞进代理里绕一圈，
 * 否则 `gcloud` / `gh` 会拿到一个来自代理的连接，甚至直接超时。
 */
export const DEFAULT_BYPASS = ['<local>'];

export function schemeLabel(id) {
  const hit = BY_ID.get(String(id || ''));
  return hit ? hit.label : 'HTTP';
}

export function schemeSupportsAuth(id) {
  const hit = BY_ID.get(String(id || ''));
  return !!(hit && hit.auth);
}

/** 未知 / 空 → http（Chrome 的默认协议）。 */
export function normalizeProxyScheme(value) {
  const key = String(value || '').trim().toLowerCase();
  return SCHEME_IDS.has(key) ? key : 'http';
}

/** 绕过名单：接受数组或逗号/换行分隔的字符串，去掉空项和重复项。 */
export function normalizeBypass(value) {
  const raw = Array.isArray(value) ? value : String(value || '').split(/[\n,]/);
  const out = [];
  for (const item of raw) {
    const s = String(item || '').trim();
    if (!s || out.includes(s)) continue;
    out.push(s);
  }
  return out;
}

function cleanHost(value) {
  let host = String(value || '').trim().toLowerCase();
  if (!host) return '';
  // 粘进来的常常是整条链接：把协议、路径、凭据都剥掉，只留主机
  host = host.replace(/^[a-z0-9]+:\/\//, '');
  const at = host.lastIndexOf('@');
  if (at >= 0) host = host.slice(at + 1);
  host = host.split('/')[0].split('?')[0].split('#')[0];
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (!host || /[\s@/\\]/.test(host)) return '';
  return host;
}

function newProxyId() {
  try {
    return `p-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  } catch {
    return `p-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  }
}

/**
 * PAC 链接：只认 http / https。
 *
 * `file://` 和 `data:` 都不行 —— 前者扩展拿不到，后者 Chrome 在 `pacScript.url`
 * 里不认（脚本内容走 `pacScript.data`，那是另一条路）。写错了 Chrome 不会报错，
 * 它会**静默回落到直连**，所以必须在保存这一步就拦住。
 */
function cleanPacUrl(value) {
  const text = String(value || '').trim();
  if (!text) throw new Error(t('err.pacUrlEmpty'));
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(t('err.pacUrlInvalid'));
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(t('err.pacUrlScheme'));
  }
  return url.href;
}

/**
 * 这段文本像不像一份 PAC。
 *
 * 唯一的硬要求是它定义了 `FindProxyForURL` —— 没有这个函数的脚本，Chrome
 * **不会报错**，它会当作"找不到路由"静默回落成直连。用户看到的是"代理设好了、
 * 但 IP 没变"，最难查的那一类。所以保存前、取回后都先照一下这一条。
 */
export function looksLikePac(text) {
  return /FindProxyForURL/.test(String(text || ''));
}

/**
 * 本地脚本的内容指纹（FNV-1a）。
 *
 * 改一行脚本就得重写一次 `chrome.proxy`，但 `pacData` 可能上百 KB，
 * 拿它整串拼进指纹里每次比较都要重算一遍。这里只要"变没变"，不要"哪儿变了"。
 */
function pacHash(text) {
  let h = 0x811c9dc5;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

/**
 * 规范化一条代理。地址 / 端口不合法时**抛错** —— 这条路径只服务"用户正在输入"
 * 的场合（设置页保存、后台 SAVE_PROXY），把错误抛给调用方去提示。
 * 读盘数据走 `readProxy()`，它不抛。
 *
 * `kind === 'pac'` 时校验的是另一组字段：必须有 `pacMode`（`url` / `local`），
 * 并且对应来源要填上。两种形态共用同一个 id 空间，容器的 `proxyId` 不关心它是哪种。
 */
export function normalizeProxy(raw = {}, opts = {}) {
  const kind = raw.kind === 'pac' ? 'pac' : 'fixed';
  const name = String(raw.name || '').trim().slice(0, 40);
  const id = String(raw.id || opts.id || '').replace(/[^a-z0-9-]/gi, '') || newProxyId();
  const createdAt = Number(raw.createdAt) || Date.now();
  const updatedAt = Number(raw.updatedAt) || createdAt;

  if (kind === 'pac') {
    const pacMode = raw.pacMode === 'local' ? 'local' : 'url';
    if (pacMode === 'local') {
      const data = String(raw.pacData || '');
      if (!data.trim()) throw new Error(t('err.pacFileEmpty'));
      if (data.length > PAC_DATA_MAX) {
        throw new Error(t('err.pacTooBig', { kb: Math.round(PAC_DATA_MAX / 1024) }));
      }
      if (!looksLikePac(data)) {
        throw new Error(t('err.pacNoFn'));
      }
      return {
        id, kind, name, pacMode,
        pacUrl: '',
        pacData: data,
        // 两种形态的字段都占着位置，读的地方就不用到处判断有没有这个键
        scheme: '', host: '', port: 0, username: '', password: '', bypass: [],
        createdAt, updatedAt,
      };
    }
    return {
      id, kind, name, pacMode,
      pacUrl: cleanPacUrl(raw.pacUrl),
      pacData: '',
      scheme: '', host: '', port: 0, username: '', password: '', bypass: [],
      createdAt, updatedAt,
    };
  }

  const host = cleanHost(raw.host);
  if (!host) throw new Error(t('err.proxyHostEmpty'));

  const port = Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(t('err.proxyPortRange'));
  }

  const scheme = normalizeProxyScheme(raw.scheme);
  const username = String(raw.username || '').trim().slice(0, 120);
  const password = String(raw.password || '').slice(0, 200);
  const bypass = normalizeBypass(raw.bypass);

  return {
    id,
    kind: 'fixed',
    name,
    scheme,
    host,
    port,
    username,
    password,
    bypass: bypass.length ? bypass : DEFAULT_BYPASS.slice(),
    pacMode: '',
    pacUrl: '',
    pacData: '',
    createdAt,
    updatedAt,
  };
}

/** 读盘用：坏数据当作"没有这条"，不让一条脏记录把整个列表拖挂。 */
export function readProxy(raw) {
  try {
    return normalizeProxy(raw, { id: raw && raw.id });
  } catch {
    return null;
  }
}

/** `127.0.0.1:1080`；IPv6 加回方括号，否则这个地址没法读也没法粘回去。 */
export function proxyAddress(proxy) {
  if (!proxy) return '';
  if (proxy.kind === 'pac') {
    if (proxy.pacMode === 'local') return t('proxy.pacLocal');
    try {
      return `PAC · ${new URL(proxy.pacUrl).host}`;
    } catch {
      return 'PAC';
    }
  }
  if (!proxy.host) return '';
  const host = proxy.host.includes(':') ? `[${proxy.host}]` : proxy.host;
  return `${host}:${proxy.port}`;
}

/** 列表 / 下拉框里显示的名字：没起名就用协议 + 地址。 */
export function proxyLabel(proxy) {
  if (!proxy) return '';
  if (proxy.name) return proxy.name;
  return proxy.kind === 'pac' ? proxyAddress(proxy) : `${schemeLabel(proxy.scheme)} ${proxyAddress(proxy)}`;
}

/** 完整链接（凭据打码），用在设置页的列表行和 title 里。 */
export function proxyUrlText(proxy) {
  if (!proxy) return '';
  if (proxy.kind === 'pac') return proxyAddress(proxy);
  const cred = proxy.username ? `${proxy.username}:••••@` : '';
  return `${proxy.scheme}://${cred}${proxyAddress(proxy)}`;
}

/**
 * 写进 Chrome 的那部分内容的指纹。
 *
 * 故意**不含凭据**：`fixed_servers` 里没有账号密码字段，认证靠 onAuthRequired，
 * 所以只改密码时不需要重写代理设置（重写会打断正在走的连接）。
 *
 * PAC 反过来：脚本内容就是配置本身，改一个字都得重写 —— 本地脚本只取哈希，
 * 免得每次比较都拿上百 KB 的字符串去拼。
 */
export function proxyKey(proxy) {
  if (!proxy) return '';
  if (proxy.kind === 'pac') {
    return proxy.pacMode === 'local'
      ? `pac|local|${pacHash(proxy.pacData)}`
      : `pac|url|${proxy.pacUrl}`;
  }
  return ['fixed', proxy.scheme, proxy.host, proxy.port, normalizeBypass(proxy.bypass).join(';')].join('|');
}

/** chrome.proxy 的 `value`。 */
export function proxyConfigFor(proxy) {
  const p = normalizeProxy(proxy);
  // PAC 不是 fixed_servers 的一个字段，而是另一种 `mode`。写错形状 Chrome 会
  // 直接回一句 "Invalid value"，agent 把这句话记成"没设上"，界面看着像保存失败 ——
  // 所以这里必须分叉，不能"顺手塞进 rules 里"。
  //
  // 链接模式让 Chrome 自己取脚本（每次评估前它会按需刷新），本地模式把文本塞进去：
  // `pacScript.url` 只认 http / https，`file://` 扩展根本给不了。
  if (p.kind === 'pac') {
    return {
      mode: 'pac_script',
      pacScript: p.pacMode === 'local' ? { data: p.pacData } : { url: p.pacUrl },
    };
  }
  return {
    mode: 'fixed_servers',
    rules: {
      singleProxy: { scheme: p.scheme, host: p.host, port: p.port },
      bypassList: normalizeBypass(p.bypass),
    },
  };
}

/**
 * 解析粘进来的代理链接。
 *
 * 支持：`socks5://user:pass@host:1080`、`http://host:8080`、`host:1080`、
 * `user:pass@host:1080`、`[::1]:1080`。解析不出来返回 null，由界面提示，
 * 不猜一个"大概对"的值。
 */
export function parseProxyText(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  let rest = raw;
  let scheme = '';
  const m = rest.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (m) {
    scheme = normalizeProxyScheme(m[1]);
    rest = rest.slice(m[0].length);
  }

  rest = rest.split('/')[0].split('?')[0].split('#')[0];

  let username = '';
  let password = '';
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    const cred = rest.slice(0, at);
    rest = rest.slice(at + 1);
    const c = cred.indexOf(':');
    if (c >= 0) {
      username = cred.slice(0, c);
      password = cred.slice(c + 1);
    } else {
      username = cred;
    }
  }

  const colon = rest.lastIndexOf(':');
  if (colon <= 0) return null;
  const host = cleanHost(rest.slice(0, colon));
  const port = Number(rest.slice(colon + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;

  return { scheme: scheme || 'http', host, port, username, password };
}
