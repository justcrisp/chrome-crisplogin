/**
 * Clash 配置导入。
 *
 * 这一组守的是两件"看着能用、其实白搭"的事：
 *
 *  1. **只把 Chrome 真的拨得动的入口交出去。** SS / VMess / Trojan 这些协议
 *     `chrome.proxy` 根本不会说 —— 把它们当节点导进来，用户选完、保存、IP 没变，
 *     而界面上一切正常。所以"拨不动"必须是数据层的判断，不是界面上的一句提示。
 *  2. **读的是节点，不是规则。** 一份配置里 `rules` 有几千行，长得和
 *     `- DOMAIN-SUFFIX,google.com,PROXY` 一模一样。拿正则扫全文会读出几十个假节点。
 */
import { test } from 'node:test';
import { t } from '../src/shared/i18n.js';
import assert from 'node:assert/strict';

import { createMockChrome } from './mock-chrome.mjs';
import { createApp } from '../src/background/app.js';
import { clashCandidates, parseClashConfig } from '../src/shared/clash.js';

const PROFILE = `# Clash Verge 导出的配置
mixed-port: 7890
allow-lan: false
mode: rule
log-level: info
proxies:
  - name: "香港 01"
    type: ss
    server: hk1.example.com
    port: 8388
    cipher: aes-256-gcm
    password: "p@ss"
  - name: 公司 SOCKS
    type: socks5
    server: 10.0.0.8
    port: 1080
    username: bob
    password: s3cret
  - {name: 内网 HTTP, type: http, server: 10.0.0.9, port: 3128}
proxy-groups:
  - name: PROXY
    type: select
    proxies:
      - 香港 01
      - 公司 SOCKS
rules:
  - DOMAIN-SUFFIX,google.com,PROXY
  - DOMAIN-KEYWORD,github,PROXY
  - MATCH,DIRECT
`;

/* ------------------------------------------------------------------ 解析 */

test('解析：拿到端口与节点，规则不会混进来', () => {
  const p = parseClashConfig(PROFILE);
  assert.equal(p.mixedPort, 7890);
  assert.equal(p.httpPort, 0);
  assert.equal(p.socksPort, 0);
  assert.equal(p.proxies.length, 3, '只有 proxies 下面那三个是节点');
  assert.deepEqual(
    p.proxies.map((n) => n.name),
    ['香港 01', '公司 SOCKS', '内网 HTTP']
  );
});

test('解析：引号里的 # 是名字的一部分，行尾 # 才是注释', () => {
  const p = parseClashConfig(
    ['port: 8080  # 本机 HTTP', 'socks-port: 1081', 'proxies:', '  - name: "香港 #1"', '    type: http', '    server: a.test', '    port: 80'].join('\n')
  );
  assert.equal(p.httpPort, 8080, '行尾注释要去掉，否则 Number() 拿到 NaN');
  assert.equal(p.socksPort, 1081);
  assert.equal(p.proxies[0].name, '香港 #1');
});

test('解析：空配置不炸，也不假装读到了什么', () => {
  for (const text of ['', 'mode: rule\nrules:\n  - MATCH,DIRECT', 'proxies: []']) {
    const p = parseClashConfig(text);
    assert.deepEqual(clashCandidates(p), [], `不该从「${text}」里读出候选`);
  }
});

/* -------------------------------------------------------------- 候选出口 */

test('候选：本机端口排最前，且是唯一一定能用的那条', () => {
  const rows = clashCandidates(parseClashConfig(PROFILE));
  assert.equal(rows[0].name, t('clash.mixedName', { port: 7890 }));
  assert.equal(rows[0].host, '127.0.0.1');
  assert.equal(rows[0].scheme, 'http');
  assert.equal(rows[0].usable, true);
});

test('候选：SS 节点标成拨不动，SOCKS 节点能用但丢掉账号密码', () => {
  const rows = clashCandidates(parseClashConfig(PROFILE));
  const ss = rows.find((r) => r.name === '香港 01');
  assert.equal(ss.usable, false);
  assert.equal(ss.note, t('clash.nodeUnsupported', { type: 'SS' }));

  const socks = rows.find((r) => r.name === '公司 SOCKS');
  assert.equal(socks.usable, true);
  assert.equal(socks.scheme, 'socks5');
  // Chrome 的 SOCKS 握手不带账号密码：存着只会让人以为它在生效
  assert.equal(socks.username, '');
  assert.equal(socks.password, '');

  const http = rows.find((r) => r.name === '内网 HTTP');
  assert.equal(http.scheme, 'http');
  assert.equal(http.port, 3128);
});

test('候选：http + tls 是 HTTPS 代理；重复的 host:port 只留一条', () => {
  const rows = clashCandidates(
    parseClashConfig(
      [
        'proxies:',
        '  - name: A',
        '    type: http',
        '    tls: true',
        '    server: p.test',
        '    port: 443',
        '  - name: B',
        '    type: https',
        '    server: p.test',
        '    port: 443',
      ].join('\n')
    )
  );
  const usable = rows.filter((r) => r.usable);
  assert.equal(usable.length, 1, '同一个 host:port 不该出现两条');
  assert.equal(usable[0].scheme, 'https');
});

test('候选：缺地址或端口的节点标成拨不动，而不是抛错', () => {
  const rows = clashCandidates(
    parseClashConfig(['proxies:', '  - name: 坏节点', '    type: socks5', '    server: ""', '    port: 0'].join('\n'))
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].usable, false);
  assert.equal(rows[0].note, t('clash.nodeNoAddr'));
});

/* ------------------------------------------------------------ 批量导入 */

test('批量导入：一次存一批，失败的不藏起来', async () => {
  const env = createMockChrome({ language: 'zh-CN' });
  const app = createApp(env.chrome);
  app.start();
  await app.bootstrap();

  const rows = clashCandidates(parseClashConfig(PROFILE)).filter((r) => r.usable);
  assert.equal(rows.length, 3, '本地端口 + SOCKS + 内网 HTTP');

  const r = await app.handleMessage({
    type: 'SAVE_PROXIES',
    proxies: rows.map((c) => ({
      kind: 'fixed',
      name: c.name,
      scheme: c.scheme,
      host: c.host,
      port: c.port,
      username: c.username,
      password: c.password,
    })),
  });
  assert.equal(r.saved, 3);
  assert.deepEqual(r.failed, []);
  assert.equal(r.list.length, 3);
  assert.equal(r.list[0].name, t('clash.mixedName', { port: 7890 }));

  // 坏的那条要如实报出来，而不是"看起来都成功了"
  const bad = await app.handleMessage({
    type: 'SAVE_PROXIES',
    proxies: [{ kind: 'fixed', name: '空的', host: '', port: 0 }],
  });
  assert.equal(bad.saved, 0);
  assert.equal(bad.failed.length, 1);
});
