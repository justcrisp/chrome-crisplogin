#!/usr/bin/env node
/**
 * 本地代理实验室：一次起 HTTP / HTTPS / SOCKS4 / SOCKS5 四种出口，用来测扩展的
 * 「容器级出口代理」。
 *
 * 为什么要自己写：这四种在 Chrome 眼里差别很大，现成的工具很少一次给全 ——
 *
 *  - **HTTP**：最常见。CONNECT 隧道 + 明文绝对 URI 两种请求都要能接。
 *  - **HTTPS**：注意，它不是"代理 HTTPS 流量"（那是 CONNECT 干的事），而是
 *    **Chrome 与代理之间先握手 TLS**。所以这里必须是一个 TLS 监听器，
 *    而且证书得被系统信任，否则 Chrome 直接连不上。
 *  - **SOCKS4**：只有 IP，没有域名（socks4a 才有），没有认证字段。
 *  - **SOCKS5**：有域名、有认证协商 —— 但 **Chrome 不会应答 SOCKS 的用户名密码**，
 *    所以加 --auth 起 SOCKS5，正好能看到"填了密码也没用"这件事。
 *
 * 用法：
 *   node tools/local-proxies.mjs                  # 四协议，都不要认证
 *   node tools/local-proxies.mjs --auth u:p       # HTTP/HTTPS 要 407，SOCKS5 要认证
 *
 * 端口：HTTP 18080 / HTTPS 18443 / SOCKS4 11040 / SOCKS5 11080（只监听 127.0.0.1）
 * 可覆盖：`--http 18081` 等；`--no-https --no-socks4` 之类可以只起需要的。
 * 测「切容器换出口」时起两个 HTTP 实例（A 18080 / B 18081），日志才分得清是谁在接。
 *
 * 每个连接都会打印一行：协议 + 目标。**这行日志就是"Chrome 到底走没走这条出口"的
 * 唯一证据** —— 比看页面上的 IP 更直接。
 */
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CERT_DIR = path.join(ROOT, '.certs');
const KEY_FILE = path.join(CERT_DIR, 'proxy-key.pem');
const CRT_FILE = path.join(CERT_DIR, 'proxy-cert.pem');
const CA_KEY_FILE = path.join(CERT_DIR, 'ca-key.pem');
const CA_CRT_FILE = path.join(CERT_DIR, 'ca-cert.pem');

const PORTS = {
  http: argNum('--http', 18080),
  https: argNum('--https', 18443),
  socks4: argNum('--socks4', 11040),
  socks5: argNum('--socks5', 11080),
};
const SKIP = new Set(
  ['http', 'https', 'socks4', 'socks5'].filter((k) => process.argv.includes(`--no-${k}`))
);

function argNum(name, def) {
  const i = process.argv.indexOf(name);
  if (i < 0) return def;
  const v = Number(process.argv[i + 1]);
  return Number.isInteger(v) && v > 0 && v < 65536 ? v : def;
}

const auth = (() => {
  const i = process.argv.indexOf('--auth');
  const raw = i >= 0 ? String(process.argv[i + 1] || '') : '';
  const c = raw.indexOf(':');
  return c > 0 ? { user: raw.slice(0, c), pass: raw.slice(c + 1) } : null;
})();

const hits = { http: 0, https: 0, socks4: 0, socks5: 0 };

/**
 * `--resolve stream.test=127.0.0.1`：把域名指到本机。
 *
 * 为什么需要：扩展的默认绕过名单是 `<local>`，本机地址（127.0.0.1）**不会**走代理。
 * 想用真实域名测（这样请求才真的进代理），又不想改 /etc/hosts，就在这里做映射。
 */
const RESOLVE = new Map();
for (let i = 0; i < process.argv.length; i++) {
  if (process.argv[i] !== '--resolve') continue;
  const [h, ip] = String(process.argv[i + 1] || '').split('=');
  if (h && ip) RESOLVE.set(h.toLowerCase(), ip);
}
const resolveHost = (h) => RESOLVE.get(String(h || '').toLowerCase()) || h;

function log(tag, msg) {
  const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  console.log(`${t}  [${tag.padEnd(6)}] ${msg}`);
}

function pipe(a, b) {
  a.pipe(b);
  b.pipe(a);
  a.on('error', () => b.destroy());
  b.on('error', () => a.destroy());
}

/* -------------------------------------------------------------- HTTP(S) 代理 */

function splitHostPort(target) {
  const i = target.lastIndexOf(':');
  return [target.slice(0, i).replace(/^\[|\]$/g, ''), target.slice(i + 1)];
}

/**
 * 同一个处理函数服务两种监听器：明文（HTTP）和 TLS（HTTPS）。
 * 差别只在 socket 怎么来，协议本身一模一样。
 */
function httpProxyHandler(kind) {
  return (socket) => {
    let buf = Buffer.alloc(0);

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) {
        if (buf.length > 128 * 1024) socket.destroy();
        return;
      }
      socket.off('data', onData);

      const head = buf.subarray(0, end).toString('latin1');
      const rest = buf.subarray(end + 4);
      const [first, ...lines] = head.split('\r\n');
      const m = first.match(/^([A-Z]+)\s+(\S+)\s+HTTP\/1\.[01]$/);
      if (!m) {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      const [, method, target] = m;
      const headers = lines
        .map((l) => {
          const i = l.indexOf(':');
          return [l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim()];
        })
        .filter(([k]) => k);
      const get = (n) => (headers.find(([k]) => k === n) || [])[1] || '';

      if (auth) {
        const want = `Basic ${Buffer.from(`${auth.user}:${auth.pass}`).toString('base64')}`;
        if (get('proxy-authorization') !== want) {
          hits[kind]++;
          log(kind, `${method} ${target} → 407 要求认证`);
          socket.end(
            'HTTP/1.1 407 Proxy Authentication Required\r\n' +
              'Proxy-Authenticate: Basic realm="local-proxy"\r\n' +
              'Content-Length: 0\r\n\r\n'
          );
          return;
        }
      }

      // CONNECT：之后整条连接就是裸 TCP，协议由两端自己谈
      if (method === 'CONNECT') {
        const [host, port] = splitHostPort(target);
        const up = net.connect(Number(port), resolveHost(host), () => {
          hits[kind]++;
          log(kind, `CONNECT ${target} → 隧道已建立`);
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (rest.length) up.write(rest);
          pipe(socket, up);
        });
        up.on('error', () => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
        return;
      }

      // 明文请求：代理收到的是绝对 URI，转发给源站时要改回路径
      let u;
      try {
        u = new URL(target);
      } catch {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      const up = net.connect(Number(u.port || 80), resolveHost(u.hostname), () => {
        hits[kind]++;
        log(kind, `${method} ${target}`);
        const keep = headers.filter(
          ([k]) => k !== 'proxy-authorization' && k !== 'proxy-connection'
        );
        up.write(
          [
            `${method} ${u.pathname}${u.search} HTTP/1.1`,
            ...keep.map(([k, v]) => `${k}: ${v}`),
            '',
            '',
          ].join('\r\n')
        );
        if (rest.length) up.write(rest);
        pipe(socket, up);
      });
      up.on('error', () => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    };

    socket.on('data', onData);
    socket.on('error', () => {});
  };
}

/* ------------------------------------------------------------------ SOCKS4 */

function socks4Handler(socket) {
  let buf = Buffer.alloc(0);

  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (buf.length < 9) return;
    if (buf[0] !== 4) {
      socket.destroy();
      return;
    }
    const cmd = buf[1];
    const port = buf.readUInt16BE(2);
    const ip = [...buf.subarray(4, 8)].join('.');
    const userEnd = buf.indexOf(0, 8);
    if (userEnd < 0) return; // USERID 还没收全
    const userid = buf.subarray(8, userEnd).toString();
    // SOCKS4a：IP 位是 0.0.0.x 占位，真正的域名跟在 USERID 后面。
    // Chrome 的 socks4 是**本地解析**（不会发域名），这条只是给 curl socks4a 用。
    let host = ip;
    if (ip.startsWith('0.0.0.') && ip !== '0.0.0.0') {
      const hostEnd = buf.indexOf(0, userEnd + 1);
      if (hostEnd < 0) return;
      host = buf.subarray(userEnd + 1, hostEnd).toString();
    }
    socket.off('data', onData);

    if (cmd !== 1) {
      socket.end(Buffer.from([0, 0x5b, 0, 0, 0, 0, 0, 0])); // 不支持的命令
      return;
    }
    const up = net.connect(port, resolveHost(host), () => {
      hits.socks4++;
      log('socks4', `CONNECT ${host}:${port}${userid ? ` (userid=${userid})` : ''}`);
      socket.write(Buffer.from([0, 0x5a, 0, 0, 0, 0, 0, 0]));
      pipe(socket, up);
    });
    up.on('error', () => socket.end(Buffer.from([0, 0x5b, 0, 0, 0, 0, 0, 0])));
  };

  socket.on('data', onData);
  socket.on('error', () => {});
}

/* ------------------------------------------------------------------ SOCKS5 */

function socks5Handler(socket) {
  let stage = 'greet';
  let buf = Buffer.alloc(0);
  const deny = (code) => socket.end(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]));

  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);

    if (stage === 'greet') {
      if (buf.length < 2 || buf.length < 2 + buf[1]) return;
      const methods = [...buf.subarray(2, 2 + buf[1])];
      buf = buf.subarray(2 + buf[1]);
      // 有 --auth 时**只接受**用户名密码（0x02）。Chrome 不会答这一步，
      // 于是能直接看到"SOCKS 的密码在 Chrome 里根本用不上"。
      const want = auth ? 2 : 0;
      if (!methods.includes(want)) {
        socket.end(Buffer.from([5, 0xff]));
        return;
      }
      socket.write(Buffer.from([5, want]));
      stage = auth ? 'auth' : 'req';
      if (buf.length) onData(Buffer.alloc(0));
      return;
    }

    if (stage === 'auth') {
      if (buf.length < 2) return;
      if (buf[0] !== 1) {
        socket.end(Buffer.from([1, 1]));
        return;
      }
      const ulen = buf[1];
      if (buf.length < 3 + ulen) return;
      const plen = buf[2 + ulen];
      if (buf.length < 3 + ulen + plen) return;
      const user = buf.subarray(2, 2 + ulen).toString();
      const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString();
      buf = buf.subarray(3 + ulen + plen);
      const ok = user === auth.user && pass === auth.pass;
      socket.write(Buffer.from([1, ok ? 0 : 1]));
      if (!ok) {
        socket.end();
        return;
      }
      stage = 'req';
      if (buf.length) onData(Buffer.alloc(0));
      return;
    }

    // req：VER CMD RSV ATYP DST.ADDR DST.PORT
    if (buf.length < 4) return;
    const cmd = buf[1];
    const atyp = buf[3];
    let host = '';
    let off = 4;
    if (atyp === 1) {
      if (buf.length < 8) return;
      host = [...buf.subarray(4, 8)].join('.');
      off = 8;
    } else if (atyp === 3) {
      if (buf.length < 5) return;
      const len = buf[4];
      if (buf.length < 7 + len) return;
      host = buf.subarray(5, 5 + len).toString();
      off = 5 + len;
    } else if (atyp === 4) {
      if (buf.length < 20) return;
      const parts = [];
      for (let i = 0; i < 16; i += 2) parts.push(buf.readUInt16BE(4 + i).toString(16));
      host = parts.join(':');
      off = 20;
    } else {
      deny(8); // 地址类型不支持
      return;
    }
    const port = buf.readUInt16BE(off);
    if (cmd !== 1) {
      deny(7); // 只做 CONNECT
      return;
    }
    socket.off('data', onData);

    const up = net.connect(port, resolveHost(host), () => {
      hits.socks5++;
      log('socks5', `CONNECT ${host}:${port}`);
      socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
      pipe(socket, up);
    });
    up.on('error', () => deny(5)); // 连接被拒
  };

  socket.on('data', onData);
  socket.on('error', () => {});
}

/* --------------------------------------------------------------- 证书（HTTPS） */

/**
 * HTTPS 代理要先跟 Chrome 握手 TLS，所以得有张证书 —— 而且 Chrome 是按**验证网站证书
 * 的标准**验它的：链要能追到受信任的根，SAN 要包含你连的地址。
 *
 * 只给一张自签证书是行不通的：把它直接当叶子用，等于每次都要求用户"信任这张临时证书"，
 * 过期或重生成就再来一遍，浏览器还会报 `ERR_PROXY_CERTIFICATE_INVALID`。
 * 所以这里造一对：**一个长期 CA（信任一次）+ 一张由它签的叶子**。
 */
function ensureCert() {
  if (fs.existsSync(KEY_FILE) && fs.existsSync(CRT_FILE) && fs.existsSync(CA_CRT_FILE)) return true;
  try {
    fs.mkdirSync(CERT_DIR, { recursive: true });
    const run = (args) => execFileSync('openssl', args, { stdio: 'ignore' });

    // 1) CA：basicConstraints 必须是 critical 的 CA:TRUE，否则 macOS 不接受它当根
    run([
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '365',
      '-keyout', CA_KEY_FILE,
      '-out', CA_CRT_FILE,
      '-subj', '/CN=CrispLogin Local Proxy CA',
      '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    ]);

    // 2) 叶子：SAN 写 IP:127.0.0.1（Chrome 连的就是这个地址），EKU 限定 serverAuth
    const csr = path.join(CERT_DIR, 'proxy.csr');
    run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', KEY_FILE, '-out', csr, '-subj', '/CN=127.0.0.1']);

    const ext = path.join(CERT_DIR, 'leaf.ext');
    fs.writeFileSync(
      ext,
      [
        'basicConstraints=critical,CA:FALSE',
        'keyUsage=critical,digitalSignature,keyEncipherment',
        'extendedKeyUsage=serverAuth',
        'subjectAltName=IP:127.0.0.1,DNS:localhost',
        '',
      ].join('\n')
    );
    run([
      'x509', '-req', '-in', csr,
      '-CA', CA_CRT_FILE, '-CAkey', CA_KEY_FILE, '-CAcreateserial',
      '-out', CRT_FILE, '-days', '365', '-extfile', ext,
    ]);

    for (const f of [csr, ext, path.join(CERT_DIR, 'ca-cert.srl')]) {
      try { fs.unlinkSync(f); } catch { /* 清不掉也不影响 */ }
    }
    return true;
  } catch (e) {
    console.error('生成证书失败（openssl 不可用？）：', e.message);
    return false;
  }
}

/* ------------------------------------------------------------------ 启动 */

const servers = [];

function listen(server, port, label) {
  server.listen(port, '127.0.0.1', () => log('listen', `${label} → 127.0.0.1:${port}`));
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.error(`端口 ${port} 已被占用（${label}）`);
    else console.error(`${label} 启动失败：`, e.message);
  });
  servers.push(server);
}

if (!SKIP.has('http')) listen(net.createServer(httpProxyHandler('http')), PORTS.http, 'HTTP 代理');
if (!SKIP.has('socks4')) listen(net.createServer(socks4Handler), PORTS.socks4, 'SOCKS4');
if (!SKIP.has('socks5')) listen(net.createServer(socks5Handler), PORTS.socks5, 'SOCKS5');

const certOk = !SKIP.has('https') && ensureCert();
if (certOk) {
  listen(
    tls.createServer(
      { key: fs.readFileSync(KEY_FILE), cert: fs.readFileSync(CRT_FILE) },
      httpProxyHandler('https')
    ),
    PORTS.https,
    'HTTPS 代理（TLS 监听）'
  );
}

console.log('');
console.log(`认证：${auth ? `需要 ${auth.user}:${'*'.repeat(auth.pass.length)}` : '无（都不校验）'}`);
if (certOk) {
  console.log('');
  console.log('HTTPS 代理：Chrome 会按"验证网站证书"的标准验代理证书，不信任就是');
  console.log('  ERR_PROXY_CERTIFICATE_INVALID。信任一次这张 CA 就行（只需一次）：');
  console.log('');
  console.log('  sudo security add-trusted-cert -d -r trustRoot \\');
  console.log(`       -k /Library/Keychains/System.keychain ${CA_CRT_FILE}`);
  console.log('');
  console.log('  然后**完全退出 Chrome（Cmd+Q）再打开** —— 证书校验结果是会缓存的，');
  console.log('  只关窗口不算退出，不改观。');
  console.log('');
  console.log('  确认有没有进钥匙串：');
  console.log('  security find-certificate -c "CrispLogin Local Proxy CA" \\');
  console.log('       /Library/Keychains/System.keychain');
  console.log('');
  console.log('  不想动系统信任（或者只是临时看一眼）：用一次性 profile 关掉证书校验，');
  console.log('  open -na "Google Chrome" --args \\');
  console.log('       --user-data-dir=/tmp/chrome-proxy-test --ignore-certificate-errors');
  console.log('  注意这条会连网站证书一起放过，别在日常 profile 里用。');
  console.log('');
  console.log('  如果只是想验证"切容器有没有换出口"，HTTP 或 SOCKS5 就够，不必碰证书。');
}
console.log('');
console.log('验证（另开一个终端）：');
console.log(`  curl -x http://127.0.0.1:${PORTS.http}    -sS -o /dev/null -w '%{http_code}\\n' https://example.com`);
console.log(`  curl -x https://127.0.0.1:${PORTS.https}  -sS -o /dev/null -w '%{http_code}\\n' https://example.com \\`);
console.log(`       --proxy-cacert ${CA_CRT_FILE}`);
console.log(`  curl -x socks4a://127.0.0.1:${PORTS.socks4} -sS -o /dev/null -w '%{http_code}\\n' http://example.com`);
console.log(`  curl -x socks5h://127.0.0.1:${PORTS.socks5} -sS -o /dev/null -w '%{http_code}\\n' https://example.com`);
console.log('');
console.log('按 Ctrl+C 结束；结束时打印每种协议各被用了多少次。');

process.on('SIGINT', () => {
  console.log('');
  console.log(`统计：HTTP ${hits.http} / HTTPS ${hits.https} / SOCKS4 ${hits.socks4} / SOCKS5 ${hits.socks5}`);
  for (const s of servers) s.close();
  process.exit(0);
});
