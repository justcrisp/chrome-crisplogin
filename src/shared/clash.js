/**
 * Clash 配置（YAML）里能拿来当出口的东西。
 *
 * 为什么需要它：Clash / Clash Verge / Mihomo 的订阅是一份 YAML 文件，用户手上
 * 最常见的"代理来源"就是这个，而不是一条 `host:port`。但 Chrome 的 `chrome.proxy`
 * 只会说 HTTP / HTTPS / SOCKS4 / SOCKS5 —— **不会说 Shadowsocks / VMess / Trojan /
 * VLESS / Hysteria**。所以这里只做两件事：
 *
 *   1. 把配置里 **Chrome 真的拨得动** 的入口挑出来：
 *      - `proxies` 里 `type` 为 http / https / socks5 / socks4 的节点；
 *      - `mixed-port` / `port` / `socks-port` 指向的本机端口（Clash 内核在跑时，
 *        这个端口就是它的入口 —— 这是绝大多数人真正想要的那一条）。
 *   2. 其余节点照样列出来，但标成"用不了"并说明原因。悄悄丢掉，用户会以为
 *      文件没读进来；假装能用，则是更糟的谎言：选完、保存、IP 没变。
 *
 * 解析只覆盖 Clash 配置里用到的那一小撮 YAML：顶层标量 + `proxies` 列表
 * （块式 `- name: x` 和行内式 `- {name: x, type: ss}`）。`rules` 有几千行、
 * `proxy-groups` 也常上百行 —— 一进来就整段跳过，否则拿正则扫全文会把
 * 规则里的 `- DOMAIN-SUFFIX,x,PROXY` 当成节点读进来。
 */

import { t } from './i18n.js';

/**
 * 一份 Clash 配置的文本上限。
 *
 * 带完整规则集的配置一两 MB 是常态，4 MB 已经能覆盖；再大基本是"把 GeoIP
 * 整表塞进去了"，读进内存解析只会让设置页卡住几秒，没有实际收益。
 */
export const CLASH_TEXT_MAX = 4 * 1024 * 1024;

/** 一份配置里最多看多少个节点：列表是给人挑的，几百个已经翻不动了。 */
const NODE_LIMIT = 500;

/** Clash 的节点类型 → chrome.proxy 认的 scheme。没列到的就是"Chrome 拨不了"。 */
const SCHEME_OF_TYPE = {
  http: 'http',
  https: 'https',
  socks4: 'socks4',
  socks5: 'socks5',
};

/* ------------------------------------------------------------------ YAML */

/** 去掉行尾注释：`#` 只有落在引号外、且前面是空白时才算注释（`a#b` 是值）。 */
function stripComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

/** 去掉包裹的引号。单引号里的 `''` 是转义的 `'`，双引号里只有 `\"` / `\\`。 */
function unquote(value) {
  const t = String(value || '').trim();
  if (t.length < 2) return t;
  const q = t[0];
  if ((q !== '"' && q !== "'") || !t.endsWith(q)) return t;
  const inner = t.slice(1, -1);
  return q === '"' ? inner.replace(/\\(["\\])/g, '$1') : inner.replace(/''/g, "'");
}

/** 按逗号切开，但不动引号里和 `{}` / `[]` 里的逗号（行内 map / 列表）。 */
function splitTopLevel(text) {
  const out = [];
  let buf = '';
  let quote = '';
  let depth = 0;
  for (const c of text) {
    if (quote) {
      buf += c;
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      buf += c;
      continue;
    }
    if (c === '{' || c === '[') depth++;
    if (c === '}' || c === ']') depth--;
    if (c === ',' && depth === 0) {
      out.push(buf);
      buf = '';
      continue;
    }
    buf += c;
  }
  if (buf.trim()) out.push(buf);
  return out;
}

function addPair(pair, obj) {
  const at = pair.indexOf(':');
  if (at <= 0) return;
  const key = pair.slice(0, at).trim();
  if (!key) return;
  obj[key] = unquote(pair.slice(at + 1));
}

/** `name: HK` 或 `{name: HK, type: ss}` 两种写法都收。 */
function addPairs(text, obj) {
  const t = String(text || '').trim();
  if (!t) return;
  if (t.startsWith('{')) {
    for (const part of splitTopLevel(t.replace(/^\{/, '').replace(/\}\s*$/, ''))) addPair(part, obj);
    return;
  }
  addPair(t, obj);
}

/**
 * 读一个块式列表（`- key: value` 起头，后面跟缩进更深的键值）。
 * 遇到回到顶层的行就停 —— 调用方接着从那里往下读。
 */
function readList(lines, start) {
  const items = [];
  let cur = null;
  let i = start;
  for (; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim()) continue;
    // 顶格 = 下一个顶层键，列表到此结束
    if (!/^\s/.test(raw)) break;
    const line = stripComment(raw).replace(/\s+$/, '');
    const t = line.trim();
    if (!t) continue;
    if (t === '-' || t.startsWith('- ')) {
      if (cur) items.push(cur);
      cur = {};
      const rest = t.slice(1).trim();
      if (rest) addPairs(rest, cur);
      continue;
    }
    if (cur) addPairs(t, cur);
  }
  if (cur) items.push(cur);
  return { items, next: i };
}

/**
 * 解析一份 Clash 配置。
 *
 * 只认 `mixed-port` / `port` / `socks-port` / `proxies`，其余顶层键（`rules`、
 * `proxy-groups`、`proxy-providers`…）整段跳过。返回值里没有"报错"这条路：
 * 读不懂就当没有 —— 由 `clashCandidates()` 决定"什么都没读出来"要不要报给用户。
 */
export function parseClashConfig(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const lines = src.split(/\r?\n/);
  const out = { mixedPort: 0, httpPort: 0, socksPort: 0, proxies: [], truncated: false };

  const takePort = (value) => {
    const n = Number(unquote(value));
    return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const top = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i]);
    if (!top) continue;
    const key = top[1];
    const rest = stripComment(top[2]).trim();

    if (key === 'mixed-port' || key === 'port' || key === 'socks-port') {
      const port = takePort(rest);
      if (key === 'mixed-port') out.mixedPort = port;
      else if (key === 'port') out.httpPort = port;
      else out.socksPort = port;
      continue;
    }

    if (key === 'proxies') {
      // `proxies: []` / `proxies:` 两种空写法都不必进列表
      if (rest.startsWith('[')) {
        const inner = rest.replace(/^\[/, '').replace(/\]\s*$/, '');
        out.proxies = splitTopLevel(inner)
          .map((part) => {
            const obj = {};
            addPairs(part, obj);
            return obj;
          })
          .filter((o) => Object.keys(o).length);
        continue;
      }
      if (rest) continue;
      const { items, next } = readList(lines, i + 1);
      out.proxies = items;
      i = next - 1;
    }
  }

  if (out.proxies.length > NODE_LIMIT) {
    out.proxies = out.proxies.slice(0, NODE_LIMIT);
    out.truncated = true;
  }
  return out;
}

/* -------------------------------------------------------------- 候选出口 */

/**
 * 从解析结果里算出"可以拿去建代理条目"的候选。
 *
 * `usable` 为 false 的条目也要留着：它们是"为什么我的 30 个节点只有 1 个能用"
 * 的答案。`key` 用来去重（同一份配置里重复的 host:port 很常见），也用作
 * 复选框的 value —— 不要拿 name 当 key，节点重名比想象的常见。
 */
export function clashCandidates(parsed) {
  const p = parsed || {};
  const out = [];
  const seen = new Set();

  const push = (c) => {
    const key = c.usable ? `${c.scheme}|${c.host}|${c.port}` : `x${out.length}`;
    if (c.usable && seen.has(key)) return;
    if (c.usable) seen.add(key);
    out.push({ ...c, key });
  };

  // 本机端口排在最前面：Clash 在跑的话，这是唯一一条"一定拨得动"的入口，
  // 而且它同时代表了配置里选中的那个节点（节点在 Clash 内部做分流）。
  if (p.mixedPort) {
    push({
      name: t('clash.mixedName', { port: p.mixedPort }),
      scheme: 'http',
      host: '127.0.0.1',
      port: p.mixedPort,
      username: '',
      password: '',
      note: t('clash.mixedNote'),
      usable: true,
    });
  }
  if (p.httpPort) {
    push({
      name: t('clash.httpName', { port: p.httpPort }),
      scheme: 'http',
      host: '127.0.0.1',
      port: p.httpPort,
      username: '',
      password: '',
      note: t('clash.httpNote'),
      usable: true,
    });
  }
  if (p.socksPort) {
    push({
      name: t('clash.socksName', { port: p.socksPort }),
      scheme: 'socks5',
      host: '127.0.0.1',
      port: p.socksPort,
      username: '',
      password: '',
      note: 'socks-port：SOCKS5',
      usable: true,
    });
  }

  for (const node of p.proxies || []) {
    const type = String(node.type || '').trim().toLowerCase();
    const name = String(node.name || '').trim().slice(0, 40) || type || t('clash.nodeUnnamed');
    const host = String(node.server || '').trim();
    const port = Number(node.port);

    let scheme = SCHEME_OF_TYPE[type] || '';
    // Clash 里 `type: http` + `tls: true` 是 HTTPS 代理，不是明文 HTTP
    if (scheme === 'http' && String(node.tls || '').toLowerCase() === 'true') scheme = 'https';

    if (!scheme) {
      push({
        name,
        scheme: '',
        host,
        port: Number.isInteger(port) ? port : 0,
        username: '',
        password: '',
        note: t('clash.nodeUnsupported', { type: (type || '?').toUpperCase() }),
        usable: false,
      });
      continue;
    }
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      push({
        name,
        scheme: '',
        host,
        port: 0,
        username: '',
        password: '',
        note: t('clash.nodeNoAddr'),
        usable: false,
      });
      continue;
    }

    // SOCKS 的账号密码 Chrome 不支持（握手时不会带），存进去只会让人以为生效了
    const withAuth = scheme === 'http' || scheme === 'https';
    push({
      name,
      scheme,
      host,
      port,
      username: withAuth ? String(node.username || '') : '',
      password: withAuth ? String(node.password || '') : '',
      note: type.toUpperCase(),
      usable: true,
    });
  }

  return out;
}
