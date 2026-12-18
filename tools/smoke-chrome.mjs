#!/usr/bin/env node
/**
 * 真机冒烟测试：在真实 Chrome 里加载扩展，验证
 *   1. manifest 能被解析、service worker 能注册并执行
 *   2. popup / options / 侧边栏 页面能打开、能渲染、且没有未捕获异常
 *   3. 后台能响应 PING（消息通道通）
 *   4. 端到端场景 A–I：关页清理 / 显式抹除 / 快照恢复 / 本机回调 / 自定义容器隔离
 *      / 容器级代理 / 冻结的边界 / 页面 JS 里的 UA / PAC 出口
 *
 * 为什么不用 --load-extension？
 *   Chrome 137+ 的品牌版本已经移除了这个开关（会被静默忽略）。
 *   现在唯一可靠的方式是 CDP 的 Extensions.loadUnpacked，
 *   它需要 --enable-unsafe-extension-debugging。
 *
 * 用法：node tools/smoke-chrome.mjs
 * 退出码 0 = 全部通过。
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9400 + Math.floor(Math.random() * 200);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function ok(name) {
  console.log(`  ✓ ${name}`);
}
function bad(name, detail) {
  console.error(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`);
  failures++;
}

/** 极简 CDP 客户端 */
class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = (e) => reject(new Error('ws error'));
    });
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    };
    return this;
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 8000);
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

async function http(pathname, init) {
  const res = await fetch(`http://127.0.0.1:${PORT}${pathname}`, init);
  return res.json();
}

async function main() {
  const profile = mkdtempSync(path.join(tmpdir(), 'dc-smoke-'));
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--enable-unsafe-extension-debugging',
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${PORT}`,
      'data:text/html,<title>keepalive</title>',
    ],
    { stdio: 'ignore' }
  );

  const cleanup = () => {
    try {
      chrome.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  };

  // 等调试端口起来
  let version = null;
  for (let i = 0; i < 40; i++) {
    try {
      version = await http('/json/version');
      if (version && version.webSocketDebuggerUrl) break;
    } catch {
      /* not ready */
    }
    await sleep(250);
  }
  if (!version) {
    console.error('Chrome 没能启动（调试端口不可达）');
    cleanup();
    process.exit(1);
  }

  console.log(`Chrome ${version.Browser}\n`);

  const browser = await new CDP(version.webSocketDebuggerUrl).connect();

  // 1. 加载扩展
  let extId = null;
  try {
    const r = await browser.send('Extensions.loadUnpacked', { path: ROOT });
    extId = r.id;
    ok(`扩展加载成功（id=${extId}）`);
  } catch (e) {
    bad('扩展加载失败', e.message);
    browser.close();
    cleanup();
    process.exit(1);
  }

  // 2. service worker 必须注册成功
  await sleep(1200);
  const targets = await http('/json/list');
  const sw = targets.find((t) => t.type === 'service_worker' && t.url.includes(extId));
  if (!sw) {
    bad('service worker 没有注册', 'manifest 或模块导入可能有问题');
  } else {
    ok('service worker 已注册');

    const swCdp = await new CDP(sw.webSocketDebuggerUrl).connect();
    await swCdp.send('Runtime.enable');
    try {
      const res = await swCdp.send('Runtime.evaluate', {
        expression: 'chrome.runtime.getManifest().name',
        returnByValue: true,
      });
      if (res.result && String(res.result.value).includes('CrispLogin')) {
        ok('service worker 可执行（能读到 manifest）');
      } else {
        bad('service worker 执行异常', JSON.stringify(res));
      }
    } catch (e) {
      bad('service worker 求值失败', e.message);
    }

    const errors = swCdp.events.filter((e) => e.method === 'Runtime.exceptionThrown');
    if (errors.length) {
      bad('service worker 有未捕获异常', JSON.stringify(errors[0].params).slice(0, 400));
    } else {
      ok('service worker 无未捕获异常');
    }
    swCdp.close();
  }

  // 3. popup / options / side panel 能打开且无异常
  for (const page of [
    'src/popup/popup.html',
    'src/options/options.html',
    'src/sidepanel/sidepanel.html',
  ]) {
    const url = `chrome-extension://${extId}/${page}`;
    let target;
    try {
      target = await http(`/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
    } catch (e) {
      bad(`${page} 打不开`, e.message);
      continue;
    }

    await sleep(700);
    const cdp = await new CDP(target.webSocketDebuggerUrl).connect();
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await sleep(900);

    const exceptions = cdp.events.filter((e) => e.method === 'Runtime.exceptionThrown');
    const logErrors = cdp.events.filter(
      (e) => e.method === 'Log.entryAdded' && e.params.entry.level === 'error'
    );

    try {
      const res = await cdp.send('Runtime.evaluate', {
        expression: 'document.querySelectorAll("body *").length',
        returnByValue: true,
      });
      const n = res.result && res.result.value;
      if (n > 5) ok(`${page} 渲染出 ${n} 个节点`);
      else bad(`${page} 几乎是空白`, `节点数 ${n}`);
    } catch (e) {
      bad(`${page} 求值失败`, e.message);
    }

    if (exceptions.length) {
      const d = exceptions[0].params.exceptionDetails;
      bad(`${page} 有未捕获异常`, (d.exception && d.exception.description) || d.text);
    } else {
      ok(`${page} 无未捕获异常`);
    }
    if (logErrors.length) {
      bad(`${page} 控制台有 error`, logErrors[0].params.entry.text);
    }
    cdp.close();
  }

  // 4. 真机端到端：种 cookie + localStorage，调 WIPE，验证真的清干净了
  await e2e(browser, extId);

  browser.close();
  cleanup();

  console.log('');
  if (failures) {
    console.error(`真机冒烟失败：${failures} 项`);
    process.exit(1);
  }
  console.log('真机冒烟通过');
}

/**
 * 端到端验证的是"文档说的行为在真机上是否成立"：
 * browsingData 按 origins 清 cookie 到底清不清得掉、storage 会不会一起走、
 * 关标签页能不能真的触发后台清理。这些是假 chrome 环境测不出来的。
 */
async function e2e(browser, extId) {
  console.log('\n[端到端] 真实站点上的抹除与自动清理');

  /** 场景 H 用：服务器在 /ua 上收到的 user-agent 头 */
  let uaHeaderSeen = '';

  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/seed') {
      // 种 cookie，再让页面自己写 localStorage，然后跳到干净页，
      // 这样"重新打开"时不会再次种痕迹（否则测的是自己写回去的假象）
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': 'dc_test=1; Path=/; Max-Age=3600',
      });
      res.end(
        '<!doctype html><title>dc-test</title><body>seed<script>' +
          'localStorage.setItem("dc_ls","1");sessionStorage.setItem("dc_ss","1");' +
          'location.replace("/");</script></body>'
      );
      return;
    }
    if (u.pathname === '/isolated') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': [
          'dc_temp=1; Path=/; HttpOnly; SameSite=Lax',
          'dc_js_srv=1; Path=/; SameSite=Lax',
        ],
      });
      res.end(
        '<!doctype html><title>dc-isolated</title><body>isolated<script>' +
          'document.cookie="dc_js=1; Path=/";' +
          'if(window.cookieStore){cookieStore.set({name:"dc_cs",value:"1",path:"/"});}' +
          'localStorage.setItem("dc_temp_ls","1");' +
          'sessionStorage.setItem("dc_temp_ss","1");' +
          '</script></body>'
      );
      return;
    }
    if (u.pathname === '/ua') {
      // 记下服务器看到的 UA，和页面自己报的比对 —— 两句话必须是同一个人说的
      uaHeaderSeen = String(req.headers['user-agent'] || '');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end('<!doctype html><title>dc-ua</title><body>ua</body>');
      return;
    }
    if (u.pathname === '/echo') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ cookie: req.headers.cookie || '' }));
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<!doctype html><title>dc-test</title><body>plain</body>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const seedUrl = `http://127.0.0.1:${port}/seed`;

  // 后台页面：用来调 chrome.* API
  const extPage = await http(
    `/json/new?${encodeURIComponent(`chrome-extension://${extId}/src/options/options.html`)}`,
    { method: 'PUT' }
  );
  await sleep(700);
  const extCdp = await new CDP(extPage.webSocketDebuggerUrl).connect();
  await extCdp.send('Runtime.enable');

  const extEval = async (expression) => {
    const r = await extCdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    return r.result && r.result.value;
  };

  const cookieCount = () =>
    extEval(`chrome.cookies.getAll({domain:'127.0.0.1'}).then(c=>c.length)`);

  // 先把策略立起来，这样标签页一打开就会被记录
  await extEval(
    `chrome.runtime.sendMessage({type:'SET_POLICY',domain:'127.0.0.1',patch:{autoWipe:true,wipeHistory:true}})`
  );

  /* ---- 场景 A：关闭标签页 → 自动清除 ---- */
  const tabA = await http(`/json/new?${encodeURIComponent(seedUrl)}`, { method: 'PUT' });
  await sleep(1600);
  if ((await cookieCount()) > 0) ok('场景 A：标签页已种下 cookie');
  else bad('场景 A：cookie 没种上，前提不成立');

  await browser.send('Target.closeTarget', { targetId: tabA.id });
  await sleep(1800);

  const afterClose = await cookieCount();
  if (afterClose === 0) ok('场景 A：关掉最后一个标签页后，后台自动清干净了');
  else bad('场景 A：关标签页没有触发清理', `还剩 ${afterClose} 个 cookie`);

  /* ---- 场景 B：显式抹除 ---- */
  const tabB = await http(`/json/new?${encodeURIComponent(seedUrl)}`, { method: 'PUT' });
  await sleep(1600);

  const pageCdp = await new CDP(tabB.webSocketDebuggerUrl).connect();
  await pageCdp.send('Runtime.enable');
  const read = async (expr) => {
    const r = await pageCdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
    return r.result && r.result.value;
  };

  const cookieBefore = await read('document.cookie');
  const lsBefore = await read('localStorage.length');
  if (String(cookieBefore).includes('dc_test=1') && lsBefore === 1) {
    ok(`场景 B：站点已种下痕迹（cookie=${cookieBefore}, localStorage=${lsBefore}）`);
  } else {
    bad('场景 B：站点痕迹没种上', `cookie=${cookieBefore} ls=${lsBefore}`);
  }

  let report = null;
  try {
    report = await extEval(`chrome.runtime.sendMessage({type:'WIPE', domain:'127.0.0.1'})`);
  } catch (e) {
    bad('调用 WIPE 失败', e.message);
  }

  if (report && report.ok) {
    ok(`场景 B：WIPE 返回，清掉 ${report.data.cookies} 个 cookie、${report.data.storageOrigins} 个站点源`);
  } else {
    bad('场景 B：WIPE 没有正常返回', JSON.stringify(report).slice(0, 300));
  }

  await sleep(1500);

  const cookieAfter = await read('document.cookie');
  const lsAfter = await read('localStorage.length');
  const ssAfter = await read('sessionStorage.length');

  if (!String(cookieAfter).includes('dc_test=1')) ok('场景 B：cookie 已清掉');
  else bad('场景 B：cookie 还在', cookieAfter);

  if (lsAfter === 0) ok('场景 B：localStorage 已清掉');
  else bad('场景 B：localStorage 还在', `length=${lsAfter}`);

  if (ssAfter === 0) ok('场景 B：sessionStorage 已清掉');
  else bad('场景 B：sessionStorage 还在', `length=${ssAfter}`);

  /* ---- 场景 C：快照 → 抹除 → 恢复（会真的跑 content/restore.js） ---- */
  const tabC = await http(`/json/new?${encodeURIComponent(seedUrl)}`, { method: 'PUT' });
  await sleep(1600);

  const cdpC = await new CDP(tabC.webSocketDebuggerUrl).connect();
  await cdpC.send('Runtime.enable');
  const readC = async (expr) => {
    for (let i = 0; i < 12; i++) {
      try {
        const r = await cdpC.send('Runtime.evaluate', { expression: expr, returnByValue: true });
        if (r.result && r.result.value !== undefined) return r.result.value;
      } catch {
        /* 正在导航，重试 */
      }
      await sleep(250);
    }
    return undefined;
  };

  const seeded = await readC('localStorage.getItem("dc_ls")');
  if (seeded === '1') ok('场景 C：新标签页已种下 localStorage');
  else bad('场景 C：没种上', `dc_ls=${seeded}`);

  const snap = await extEval(
    `chrome.runtime.sendMessage({type:'SNAPSHOT', domain:'127.0.0.1', label:'e2e'})`
  );
  if (snap && snap.ok) ok(`场景 C：快照已保存（${snap.data.size} 字节）`);
  else bad('场景 C：快照失败', JSON.stringify(snap).slice(0, 300));

  await extEval(`chrome.runtime.sendMessage({type:'WIPE', domain:'127.0.0.1'})`);
  await sleep(1400);
  const wiped = await readC('localStorage.getItem("dc_ls")');
  if (wiped === null) ok('场景 C：抹除后 localStorage 已空');
  else bad('场景 C：抹除后仍有残留', `dc_ls=${wiped}`);

  if (snap && snap.ok) {
    const rest = await extEval(
      `chrome.runtime.sendMessage({type:'RESTORE', domain:'127.0.0.1', id:'${snap.data.id}'})`
    );
    if (rest && rest.ok) ok(`场景 C：恢复返回，灌回 ${rest.data.cookies} 个 cookie`);
    else bad('场景 C：恢复失败', JSON.stringify(rest).slice(0, 300));

    await sleep(2600);

    const cookieRestored = await readC('document.cookie');
    const lsRestored = await readC('localStorage.getItem("dc_ls")');

    if (String(cookieRestored).includes('dc_test=1')) ok('场景 C：cookie 已恢复');
    else bad('场景 C：cookie 没恢复', String(cookieRestored));

    if (lsRestored === '1') ok('场景 C：localStorage 已由 content script 回填');
    else bad('场景 C：localStorage 没回填', `dc_ls=${lsRestored}`);
  }

  /* ---- 场景 D：客户端登录的形状 —— 授权后跳到本机，关标签页仍要清提供方 ---- */
  // 先把前面几个还开着同一域的标签页关掉：按规则，还有别的标签页开着就不清。
  for (const t of [tabB, tabC]) {
    try {
      await browser.send('Target.closeTarget', { targetId: t.id });
    } catch {
      /* 可能已经被关掉了 */
    }
  }
  await sleep(2000);
  pageCdp.close();
  cdpC.close();

  // 用 127.0.0.1 和 localhost 模拟"提供方 → 本机回调"：在 Chrome 眼里这是两个 cookie 域。
  const tabD = await http(`/json/new?${encodeURIComponent(seedUrl)}`, { method: 'PUT' });
  await sleep(1600);
  const beforeD = await extEval(`chrome.cookies.getAll({domain:'127.0.0.1'}).then(c=>c.length)`);
  if (beforeD > 0) ok('场景 D：提供方域已种下 cookie');
  else bad('场景 D：cookie 没种上，前提不成立');

  // 这一步之后，标签页的地址已经不再属于提供方
  const cdpD = await new CDP(tabD.webSocketDebuggerUrl).connect();
  await cdpD.send('Page.enable');
  await cdpD.send('Page.navigate', { url: `http://localhost:${port}/callback` });
  await sleep(1800);

  const movedD = await extEval(
    `chrome.tabs.query({}).then(ts => (ts.find(t => (t.url||'').includes('localhost:')) || {}).url || '')`
  );
  if (String(movedD).includes('localhost')) ok('场景 D：标签页已跳到本机回调地址');
  else bad('场景 D：没有跳过去', String(movedD));

  await browser.send('Target.closeTarget', { targetId: tabD.id });
  await sleep(2000);

  const afterD = await extEval(`chrome.cookies.getAll({domain:'127.0.0.1'}).then(c=>c.length)`);
  if (afterD === 0) ok('场景 D：关掉这个标签页，提供方的登录态也被清掉了');
  else bad('场景 D：只按最后停留的地址清，提供方漏掉了', `还剩 ${afterD} 个 cookie`);

  cdpD.close();

  /* ---- 场景 E：DNR 虚拟隔离 —— 自定义容器不碰普通 jar，document.cookie / localStorage 也分家 ---- */
  const origin = `http://127.0.0.1:${port}`;
  // 从干净状态开始，只留一个默认容器的真实 cookie 作为对照。
  await extEval(
    `chrome.browsingData.remove({origins:['${origin}']},{cookies:true,localStorage:true,indexedDB:true,cacheStorage:true})`
  );
  await sleep(700);
  await extEval(`chrome.cookies.set({url:'${origin}/',name:'dc_normal',value:'normal',path:'/'})`);
  await sleep(300);

  const created = await extEval(
    `chrome.runtime.sendMessage({type:'CREATE_SESSION',mode:'isolated',url:'${origin}/isolated'})`
  );
  if (!created || !created.ok || !created.data || !created.data.id) {
    bad('场景 E：自定义容器创建失败', JSON.stringify(created).slice(0, 300));
  } else {
    const tempId = created.data.id;
    let tempTarget = null;
    for (let i = 0; i < 20; i++) {
      const list = await http('/json/list');
      tempTarget = list.find((t) => (t.url || '').includes('/isolated'));
      if (tempTarget) break;
      await sleep(250);
    }
    if (!tempTarget) {
      bad('场景 E：找不到自定义容器标签页');
    } else {
      const tempCdp = await new CDP(tempTarget.webSocketDebuggerUrl).connect();
      await tempCdp.send('Runtime.enable');
      const readTemp = async (expr) => {
        const r = await tempCdp.send('Runtime.evaluate', {
          expression: expr,
          awaitPromise: true,
          returnByValue: true,
        });
        return r.result && r.result.value;
      };
      const readTempRetry = async (expr) => {
        for (let i = 0; i < 16; i++) {
          try {
            const v = await readTemp(expr);
            if (v !== undefined) return v;
          } catch {
            /* 正在导航 */
          }
          await sleep(250);
        }
        return undefined;
      };
      await sleep(2200);

      const jsCookie = String(await readTemp('document.cookie'));
      const lsValue = await readTemp('localStorage.getItem("dc_temp_ls")');
      const visibleKeys = await readTemp('Object.keys(localStorage)');
      const echoCookie = String(
        await readTemp('fetch("/echo").then(r=>r.json()).then(x=>x.cookie)')
      );

      if (lsValue === '1' && Array.isArray(visibleKeys) && visibleKeys.includes('dc_temp_ls')) {
        ok('场景 E：自定义容器的 localStorage 对页面可见');
      } else {
        bad('场景 E：localStorage shim 没生效', JSON.stringify({ lsValue, visibleKeys }));
      }
      if (Array.isArray(visibleKeys) && visibleKeys.some((k) => k.startsWith('__crisplogin_'))) {
        bad('场景 E：内部命名空间键暴露给了页面', JSON.stringify(visibleKeys));
      } else {
        ok('场景 E：页面看不到内部命名空间键');
      }

      if (
        jsCookie.includes('dc_js=1') &&
        jsCookie.includes('dc_js_srv=1') &&
        jsCookie.includes('dc_cs=1') &&
        !jsCookie.includes('dc_temp=1')
      ) {
        ok('场景 E：document.cookie 只暴露非 HttpOnly 的虚拟 cookie');
      } else {
        bad('场景 E：document.cookie shim 不对', jsCookie);
      }
      if (!jsCookie.includes('dc_normal=normal')) ok('场景 E：默认容器 cookie 没有泄漏到临时页面');
      else bad('场景 E：临时页面读到了默认容器 cookie', jsCookie);

      const hasTemp = echoCookie.includes('dc_temp=1');
      const hasJsSrv = echoCookie.includes('dc_js_srv=1');
      const hasJs = echoCookie.includes('dc_js=1');
      const hasCs = echoCookie.includes('dc_cs=1');
      const leaksNormal = echoCookie.includes('dc_normal=normal');
      if (hasTemp && hasJsSrv && hasJs && hasCs && !leaksNormal) {
        ok('场景 E：网络请求带的是虚拟 jar，没带普通 jar');
      } else {
        bad('场景 E：DNR Cookie 头注入不对', echoCookie);
      }

      const realNames = await extEval(
        `chrome.cookies.getAll({domain:'127.0.0.1'}).then(cs=>cs.map(c=>c.name).sort())`
      );
      if (JSON.stringify(realNames) === JSON.stringify(['dc_normal'])) {
        ok('场景 E：真实 cookie jar 只有默认容器的 dc_normal');
      } else {
        bad('场景 E：真实 jar 被自定义容器污染', JSON.stringify(realNames));
      }

      const jars = await extEval(`chrome.storage.session.get('jars').then(r=>r.jars||{})`);
      const jar = (jars && jars[tempId]) || [];
      const jarNames = jar.map((c) => c.name).sort();
      if (
        jarNames.includes('dc_temp') &&
        jarNames.includes('dc_js') &&
        jarNames.includes('dc_js_srv') &&
        jarNames.includes('dc_cs')
      ) {
        ok(`场景 E：虚拟 jar 收到 ${jarNames.join(', ')}`);
      } else {
        bad('场景 E：虚拟 jar 没收全 Set-Cookie / document.cookie', JSON.stringify(jarNames));
      }

      const rules = await extEval(`chrome.declarativeNetRequest.getSessionRules()`);
      const hasRemoveSetCookie = (rules || []).some((r) =>
        (r.action.responseHeaders || []).some(
          (h) => h.header === 'set-cookie' && h.operation === 'remove'
        )
      );
      if (hasRemoveSetCookie) ok('场景 E：DNR 正在移除响应 Set-Cookie');
      else bad('场景 E：DNR 没有移除 Set-Cookie 规则');

      const hiddenName = await readTemp('window.name');
      if (String(hiddenName) === '') ok('场景 E：window.name 没把内部 token 暴露给页面');
      else bad('场景 E：window.name 泄漏了内部 token', String(hiddenName));

      // 刷新 / 同标签页导航：没有 URL fragment 了，必须靠原生 window.name 续上容器。
      await tempCdp.send('Page.enable');
      await tempCdp.send('Page.reload', { ignoreCache: true });
      await sleep(1700);
      const afterReload = String(await readTemp('localStorage.getItem("dc_temp_ls")'));
      const afterReloadCookie = String(await readTemp('document.cookie'));
      if (afterReload === '1' && afterReloadCookie.includes('dc_js=1')) {
        ok('场景 E：刷新后 storage shim 仍然生效');
      } else {
        bad('场景 E：刷新后 shim 丢了', JSON.stringify({ afterReload, afterReloadCookie }));
      }

      await tempCdp.send('Page.navigate', { url: `${origin}/check` });
      await sleep(1500);
      const afterNav = String(await readTempRetry('localStorage.getItem("dc_temp_ls")'));
      if (afterNav === '1') ok('场景 E：同标签页导航后命名空间存储还在');
      else bad('场景 E：导航后命名空间存储丢了', afterNav);

      // 自定义容器自己的快照 / 抹除 / 恢复也要跑通 MAIN-world shim。
      const snapTemp = await extEval(
        `chrome.runtime.sendMessage({type:'SNAPSHOT',domain:'127.0.0.1',label:'iso-e2e',sessionId:'${tempId}'})`
      );
      if (snapTemp && snapTemp.ok) ok('场景 E：自定义容器快照已保存');
      else bad('场景 E：自定义容器快照失败', JSON.stringify(snapTemp).slice(0, 300));

      const wipeTemp = await extEval(
        `chrome.runtime.sendMessage({type:'WIPE',domain:'127.0.0.1',sessionId:'${tempId}'})`
      );
      await sleep(1800);
      const clearedLs = await readTempRetry('localStorage.getItem("dc_temp_ls")');
      if (wipeTemp && wipeTemp.ok && clearedLs === null) {
        ok('场景 E：自定义容器 wipe 清掉了命名空间 localStorage');
      } else {
        bad('场景 E：自定义容器 wipe 不干净', JSON.stringify({ wipeTemp, clearedLs }).slice(0, 400));
      }

      if (snapTemp && snapTemp.ok) {
        const restoreTemp = await extEval(
          `chrome.runtime.sendMessage({type:'RESTORE',domain:'127.0.0.1',id:'${snapTemp.data.id}',sessionId:'${tempId}'})`
        );
        await sleep(3400);
        const restoredLs = await readTempRetry('localStorage.getItem("dc_temp_ls")');
        const restoredCookie = String(await readTempRetry('document.cookie'));
        const restoredEcho = String(
          await readTempRetry('fetch("/echo").then(r=>r.json()).then(x=>x.cookie)')
        );
        if (restoreTemp && restoreTemp.ok && restoredLs === '1') {
          ok('场景 E：恢复快照把命名空间 localStorage 灌回去了');
        } else {
          bad('场景 E：恢复快照后 localStorage 没回来', JSON.stringify({ restoreTemp, restoredLs }).slice(0, 400));
        }
        if (restoredCookie.includes('dc_js=1') && restoredEcho.includes('dc_temp=1')) {
          ok('场景 E：恢复后 document.cookie 与网络 Cookie 头都回来了');
        } else {
          bad('场景 E：恢复后 cookie 没回来', JSON.stringify({ restoredCookie, restoredEcho }));
        }
      }

      // 普通页面：内部命名空间必须不可见（localStorage / IndexedDB / Cache / storage 事件）。
      const normalTarget = await http(`/json/new?${encodeURIComponent(origin + '/check')}`, {
        method: 'PUT',
      });
      await sleep(1400);
      const normalCdp = await new CDP(normalTarget.webSocketDebuggerUrl).connect();
      await normalCdp.send('Runtime.enable');
      const readNormal = async (expression) => {
        const r = await normalCdp.send('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        });
        return r.result && r.result.value;
      };

      await readNormal(
        `localStorage.setItem('dc_normal_ls','n'); window.__dcEvents=[]; addEventListener('storage', e=>__dcEvents.push({key:e.key,newValue:e.newValue})); 'ok'`
      );
      await readTemp(
        `window.__dcEvents=[]; addEventListener('storage', e=>__dcEvents.push({key:e.key,newValue:e.newValue})); localStorage.setItem('dc_event','1'); 'ok'`
      );
      await sleep(700);
      const normalEvents = await readNormal(`window.__dcEvents`);
      if (Array.isArray(normalEvents) && normalEvents.length === 0) {
        ok('场景 E：普通页面收不到临时命名空间的 storage 事件');
      } else {
        bad('场景 E：storage 事件把临时数据泄漏给普通页面', JSON.stringify(normalEvents));
      }

      await readNormal(`localStorage.setItem('dc_normal_event','1'); 'ok'`);
      await sleep(700);
      const tempEvents = await readTemp(`window.__dcEvents`);
      if (Array.isArray(tempEvents) && tempEvents.length === 0) {
        ok('场景 E：临时页面收不到默认容器的 storage 事件');
      } else {
        bad('场景 E：临时页面收到了默认容器的 storage 事件', JSON.stringify(tempEvents));
      }

      const normalLs = await readNormal(
        `({ keys: Object.keys(localStorage), length: localStorage.length, temp: localStorage.getItem('dc_temp_ls') })`
      );
      if (
        normalLs &&
        Array.isArray(normalLs.keys) &&
        !normalLs.keys.some((k) => k.startsWith('__crisplogin_')) &&
        normalLs.temp === null
      ) {
        ok('场景 E：普通页面读不到自定义容器的 localStorage');
      } else {
        bad('场景 E：普通页面能读到临时命名空间', JSON.stringify(normalLs));
      }

      const tempStores = await readTemp(
        `(async()=>{await new Promise((res,rej)=>{const r=indexedDB.open('dc_idb',1);r.onupgradeneeded=()=>r.result.createObjectStore('s');r.onsuccess=()=>{r.result.close();res()};r.onerror=()=>rej(r.error)});await caches.open('dc_cache');return {dbs:(await indexedDB.databases()).map(d=>d.name).sort(),caches:(await caches.keys()).sort()};})()`
      );
      if (
        tempStores &&
        tempStores.dbs.includes('dc_idb') &&
        tempStores.caches.includes('dc_cache')
      ) {
        ok('场景 E：临时页面看到自己的 IndexedDB / Cache 名字');
      } else {
        bad('场景 E：临时页面的 IndexedDB / Cache 命名不对', JSON.stringify(tempStores));
      }

      const normalStores = await readNormal(
        `(async()=>{await new Promise((res,rej)=>{const r=indexedDB.open('dc_normal_idb',1);r.onsuccess=()=>{r.result.close();res()};r.onerror=()=>rej(r.error)});await caches.open('dc_normal_cache');return {dbs:(await indexedDB.databases()).map(d=>d.name).sort(),caches:(await caches.keys()).sort()};})()`
      );
      if (
        normalStores &&
        normalStores.dbs.includes('dc_normal_idb') &&
        !normalStores.dbs.includes('dc_idb') &&
        normalStores.caches.includes('dc_normal_cache') &&
        !normalStores.caches.includes('dc_cache')
      ) {
        ok('场景 E：普通页面看不到自定义容器的 IndexedDB / Cache');
      } else {
        bad('场景 E：普通页面能看到临时 IndexedDB / Cache', JSON.stringify(normalStores));
      }

      // iframe 也要装 shim：普通页面的 iframe 不能枚举临时命名空间；临时页面的
      // iframe 应该进入同一个容器命名空间。
      await readNormal(
        `(async()=>{const f=document.createElement('iframe');f.src='/check';document.body.appendChild(f);await new Promise(r=>f.onload=r);window.__dcFrame=f;return 'ok'})()`
      );
      await sleep(1200);
      const normalFrame = await readNormal(
        `(()=>{try{const ls=window.__dcFrame.contentWindow.localStorage;return {keys:Object.keys(ls).filter(k=>k.startsWith('__crisplogin_')),temp:ls.getItem('dc_temp_ls')};}catch(e){return {error:String(e)};}})()`
      );
      if (normalFrame && !normalFrame.error && Array.isArray(normalFrame.keys) && normalFrame.keys.length === 0 && normalFrame.temp === null) {
        ok('场景 E：普通页面的 iframe 也看不到临时命名空间');
      } else {
        bad('场景 E：普通页面的 iframe 泄漏了临时数据', JSON.stringify(normalFrame));
      }

      await readTemp(
        `(async()=>{const f=document.createElement('iframe');f.src='/check';document.body.appendChild(f);await new Promise(r=>f.onload=r);window.__dcFrame=f;return 'ok'})()`
      );
      await sleep(1600);
      const tempFrame = await readTemp(
        `(()=>{try{const ls=window.__dcFrame.contentWindow.localStorage;return {keys:Object.keys(ls).filter(k=>k.startsWith('__crisplogin_')),temp:ls.getItem('dc_temp_ls')};}catch(e){return {error:String(e)};}})()`
      );
      if (tempFrame && !tempFrame.error && Array.isArray(tempFrame.keys) && tempFrame.keys.length === 0 && tempFrame.temp === '1') {
        ok('场景 E：临时页面的 iframe 进入同一个容器命名空间');
      } else {
        bad('场景 E：临时页面的 iframe 没进入命名空间', JSON.stringify(tempFrame));
      }

      // 关掉临时标签页：虚拟 jar 清空，普通 cookie 不动。
      try {
        await browser.send('Target.closeTarget', { targetId: tempTarget.id });
      } catch {
        /* ignore */
      }
      await sleep(2200);

      const afterNames = await extEval(
        `chrome.cookies.getAll({domain:'127.0.0.1'}).then(cs=>cs.map(c=>c.name).sort())`
      );
      if (JSON.stringify(afterNames) === JSON.stringify(['dc_normal'])) {
        ok('场景 E：关掉临时标签页后普通 cookie 仍在');
      } else {
        bad('场景 E：关临时标签页误伤了普通 cookie', JSON.stringify(afterNames));
      }
      const jarsAfter = await extEval(`chrome.storage.session.get('jars').then(r=>r.jars||{})`);
      if (!jarsAfter[tempId] || jarsAfter[tempId].length === 0) ok('场景 E：虚拟 jar 已清空');
      else bad('场景 E：虚拟 jar 还有残留', JSON.stringify(jarsAfter[tempId]));

      // 普通标签页下次访问该 origin 时，应把自定义容器遗留的命名空间存储清掉。
      const checkTab = await http(`/json/new?${encodeURIComponent(origin + '/check')}`, {
        method: 'PUT',
      });
      await sleep(1400);
      const checkCdp = await new CDP(checkTab.webSocketDebuggerUrl).connect();
      await checkCdp.send('Runtime.enable');
      const cleanupState = await checkCdp.send('Runtime.evaluate', {
        expression:
          `(async()=>({keys:Object.keys(localStorage).filter(k=>k.startsWith('__crisplogin_')),dbs:(await indexedDB.databases()).map(d=>d.name).filter(n=>n.startsWith('__crisplogin_')),caches:(await caches.keys()).filter(n=>n.startsWith('__crisplogin_'))}))()`,
        awaitPromise: true,
        returnByValue: true,
      });
      const state = (cleanupState.result && cleanupState.result.value) || {};
      const leaked = [...(state.keys || []), ...(state.dbs || []), ...(state.caches || [])];
      if (leaked.length === 0) ok('场景 E：下次访问时 pending cleanup 清掉了命名空间存储 / IDB / Cache');
      else bad('场景 E：命名空间存储仍留在磁盘上', JSON.stringify(leaked));
      checkCdp.close();

      tempCdp.close();
    }
  }

  /* ---- 场景 F：容器级出口代理 ---- */
  /*
   * 这一条是假环境证明不了的：`chrome.proxy.settings` 到底认不认我们这份
   * fixed_servers、`levelOfControl` 会不会变成 controlled_by_this_extension、
   * 切到别的容器时能不能撤干净。
   *
   * 代理指向一个必然连不通的端口：这里验的是"配置有没有真的写进 Chrome"，
   * 不是"代理能不能用" —— 后者取决于用户自己的服务器，不该进冒烟测试。
   */
  console.log('\n[端到端] 容器级出口代理');
  try {
    const saved = await extEval(
      `chrome.runtime.sendMessage({type:'SAVE_PROXY',proxy:{name:'smoke',scheme:'socks5',host:'127.0.0.1',port:9}})`
    );
    const proxyId = saved && saved.data && saved.data.proxy && saved.data.proxy.id;
    if (proxyId) ok('场景 F：代理条目已保存');
    else bad('场景 F：代理条目没存上', JSON.stringify(saved).slice(0, 300));

    const created = await extEval(
      `chrome.runtime.sendMessage({type:'CREATE_SESSION',mode:'isolated',url:'http://127.0.0.1:${port}/plain'})`
    );
    const sessionId = created && created.data && created.data.id;
    if (sessionId) ok('场景 F：自定义容器已创建（它的标签页此刻是活动页）');
    else bad('场景 F：自定义容器没建出来', JSON.stringify(created).slice(0, 300));

    await extEval(
      `chrome.runtime.sendMessage({type:'SET_SESSION_PROXY',sessionId:${JSON.stringify(sessionId)},proxyId:${JSON.stringify(proxyId)}})`
    );
    await sleep(900);

    const readProxy = `chrome.proxy.settings.get({}).then(s=>({level:s.levelOfControl,mode:s.value&&s.value.mode,host:s.value&&s.value.rules&&s.value.rules.singleProxy&&s.value.rules.singleProxy.host,port:s.value&&s.value.rules&&s.value.rules.singleProxy&&s.value.rules.singleProxy.port}))`;
    const applied = await extEval(readProxy);
    if (applied && applied.mode === 'fixed_servers' && applied.host === '127.0.0.1' && applied.port === 9) {
      ok(`场景 F：Chrome 里真的换成了这个容器的出口（${applied.host}:${applied.port}）`);
    } else {
      bad('场景 F：代理没有写进 Chrome', JSON.stringify(applied));
    }
    if (applied && applied.level === 'controlled_by_this_extension') {
      ok('场景 F：代理设置由本扩展掌控（levelOfControl 如实回报）');
    } else {
      bad('场景 F：代理设置被别的扩展 / 系统策略占着', JSON.stringify(applied));
    }

    // 切到一个默认容器的标签页：出口应该撤掉，回到系统设置
    const extTabId = await extEval(
      `chrome.tabs.query({}).then(ts=>{const t=ts.find(x=>String(x.url||'').includes('options.html'));return t?t.id:0})`
    );
    await extEval(`chrome.tabs.update(${extTabId},{active:true})`);
    await sleep(1200);

    const reverted = await extEval(readProxy);
    if (reverted && reverted.mode === 'system') ok('场景 F：切到默认容器后，代理被撤掉（回到不接管）');
    else bad('场景 F：切容器后代理没撤掉', JSON.stringify(reverted));

    // 收尾：删掉容器与代理条目，别把状态留给后面的检查
    await extEval(`chrome.runtime.sendMessage({type:'DELETE_SESSION',id:${JSON.stringify(sessionId)}})`);
    await extEval(`chrome.runtime.sendMessage({type:'DELETE_PROXY',id:${JSON.stringify(proxyId)}})`);
    await sleep(600);
  } catch (e) {
    bad('场景 F：异常', e.message);
  }

  /* ---- 场景 G：冻结 —— 断的是"出口不一样"的那一边 ---- */
  /*
   * 假环境能证明"算得对"，证明不了"规则真的落进 Chrome、tabIds 是真实标签页"。
   * 这里只看两件事：block 规则的 tabIds 跟着活动容器换边，以及"全冻结"档能不能
   * 扩到直连容器。至于请求真的会失败，Round O 的探针已经量过了。
   */
  console.log('\n[端到端] 换出口时的冻结');
  try {
    const saved = await extEval(
      `chrome.runtime.sendMessage({type:'SAVE_PROXY',proxy:{name:'smoke-freeze',scheme:'socks5',host:'127.0.0.1',port:9}})`
    );
    const proxyId = saved && saved.data && saved.data.proxy && saved.data.proxy.id;

    const created = await extEval(
      `chrome.runtime.sendMessage({type:'CREATE_SESSION',mode:'isolated',url:'http://127.0.0.1:${port}/plain'})`
    );
    const sessionId = created && created.data && created.data.id;

    const tempTabId = await extEval(
      `chrome.tabs.query({}).then(ts=>{const t=ts.find(x=>String(x.url||'').includes('/plain'));return t?t.id:0})`
    );
    const extTabId = await extEval(
      `chrome.tabs.query({}).then(ts=>{const t=ts.find(x=>String(x.url||'').includes('options.html'));return t?t.id:0})`
    );

    await extEval(
      `chrome.runtime.sendMessage({type:'SET_SESSION_PROXY',sessionId:${JSON.stringify(sessionId)},proxyId:${JSON.stringify(proxyId)}})`
    );
    await sleep(1000);

    const readBlocked = `chrome.declarativeNetRequest.getSessionRules().then(rs=>rs.filter(r=>r.action&&r.action.type==='block').flatMap(r=>(r.condition&&r.condition.tabIds)||[]))`;

    let blocked = (await extEval(readBlocked)) || [];
    if (!blocked.includes(tempTabId)) ok('场景 G：自定义容器正在用这个出口，不断它自己');
    else bad('场景 G：把自己断网了', JSON.stringify(blocked));

    // 切到默认容器：断的应该是刚离开的那个自定义容器
    await extEval(`chrome.runtime.sendMessage({type:'ACTIVATE_SESSION',id:'normal'})`);
    await sleep(1400);
    blocked = (await extEval(readBlocked)) || [];
    if (blocked.includes(tempTabId) && !blocked.includes(extTabId)) {
      ok('场景 G：切走后断的是离开的那一边（真实 tabId 落进了规则）');
    } else {
      bad('场景 G：冻结对象没跟着活动容器换边', JSON.stringify({ blocked, tempTabId, extTabId }));
    }

    // 切回自定义容器，打开"全冻结"档：直连的默认容器也该断
    await extEval(`chrome.runtime.sendMessage({type:'ACTIVATE_SESSION',id:${JSON.stringify(sessionId)}})`);
    await sleep(1400);
    await extEval(`chrome.runtime.sendMessage({type:'SET_SETTINGS',patch:{freezeInactive:true}})`);
    await sleep(800);
    blocked = (await extEval(readBlocked)) || [];
    if (blocked.includes(extTabId)) {
      ok('场景 G：全冻结档下，直连的默认容器也被断（否则它的请求会从代理出去）');
    } else {
      bad('场景 G：全冻结档没生效', JSON.stringify({ blocked, extTabId }));
    }

    await extEval(`chrome.runtime.sendMessage({type:'SET_SETTINGS',patch:{freezeInactive:false}})`);
    await sleep(800);
    blocked = (await extEval(readBlocked)) || [];
    if (!blocked.includes(extTabId)) ok('场景 G：关掉全冻结档，默认容器当场放开');
    else bad('场景 G：关掉后还在断', JSON.stringify(blocked));

    await extEval(`chrome.runtime.sendMessage({type:'DELETE_SESSION',id:${JSON.stringify(sessionId)}})`);
    await extEval(`chrome.runtime.sendMessage({type:'DELETE_PROXY',id:${JSON.stringify(proxyId)}})`);
    await sleep(600);
  } catch (e) {
    bad('场景 G：异常', e.message);
  }

  /* ---- 场景 H：页面 JS 里的 UA ---- */
  /*
   * 只改请求头是不够的：站点按 UA 分流时，`<head>` 里读的是 `navigator.userAgent`。
   * 这里同时验三件事 —— 页面自己报的 UA 是假的、服务器收到的 user-agent 头和它
   * **是同一串**、地址栏里那个同步标记已经被抹掉。
   */
  console.log('\n[端到端] 页面 JS 里的 UA');
  try {
    const created = await extEval(
      `chrome.runtime.sendMessage({type:'CREATE_SESSION',mode:'isolated',url:'${origin}/plain'})`
    );
    const sessionId = created && created.data && created.data.id;
    if (!sessionId) throw new Error('自定义容器创建失败');

    await extEval(
      `chrome.runtime.sendMessage({type:'SET_SESSION_UA',ua:'iphone',sessionId:${JSON.stringify(sessionId)}})`
    );
    await sleep(900);

    uaHeaderSeen = '';
    await extEval(
      `chrome.runtime.sendMessage({type:'OPEN_IN_SESSION',id:${JSON.stringify(sessionId)},url:'${origin}/ua?probe=1'})`
    );
    await sleep(2000);

    let probe = null;
    for (let i = 0; i < 20; i++) {
      const list = await http('/json/list');
      probe = list.find((t) => (t.url || '').includes('probe=1'));
      if (probe) break;
      await sleep(250);
    }
    if (!probe) {
      bad('场景 H：没找到探针标签页');
    } else {
      const cdp = await new CDP(probe.webSocketDebuggerUrl).connect();
      await cdp.send('Runtime.enable');
      const read = async (expr) => {
        const r = await cdp.send('Runtime.evaluate', {
          expression: expr,
          awaitPromise: true,
          returnByValue: true,
        });
        return r.result && r.result.value;
      };

      const pageUa = String((await read('navigator.userAgent')) || '');
      const dataType = String(await read('typeof navigator.userAgentData'));
      const hash = String((await read('location.hash')) || '');

      if (/iPhone; CPU iPhone OS/.test(pageUa)) {
        ok('场景 H：页面里的 navigator.userAgent 换成了 iPhone');
      } else {
        bad('场景 H：页面里还是真实 UA', pageUa);
      }

      if (pageUa && pageUa === uaHeaderSeen) ok('场景 H：请求头和页面 JS 说的是同一个人');
      else bad('场景 H：头和 JS 不一致', JSON.stringify({ pageUa, uaHeaderSeen }).slice(0, 400));

      if (dataType === 'undefined') ok('场景 H：Safari 身份下 userAgentData 已隐藏');
      else bad('场景 H：userAgentData 还在', dataType);

      if (!hash.includes('__crisplogin__')) ok('场景 H：地址里的同步标记已经抹掉');
      else bad('场景 H：标记留在地址栏里', hash);

      cdp.close();
    }

    await extEval(`chrome.runtime.sendMessage({type:'DELETE_SESSION',id:${JSON.stringify(sessionId)}})`);
    await sleep(600);
  } catch (e) {
    bad('场景 H：异常', e.message);
  }

  /* ---- 场景 I：PAC 出口 ---- */
  /*
   * 单测里的 `chrome.proxy` 是假的：形状写错了它照收。真 Chrome 会回
   * "Invalid value"，而 PAC 写坏了它连错都不报 —— 直接静默回落成直连。
   * 所以这一条只能在真机上验：Chrome 收下了 `pac_script`，读回来也是它。
   */
  console.log('\n[端到端] PAC 出口');
  try {
    const created = await extEval(
      `chrome.runtime.sendMessage({type:'CREATE_SESSION',mode:'isolated',url:'${origin}/plain'})`
    );
    const sessionId = created && created.data && created.data.id;
    if (!sessionId) throw new Error('自定义容器创建失败');

    const pac = 'function FindProxyForURL(url, host) { return "DIRECT"; }';
    const saved = await extEval(
      `chrome.runtime.sendMessage({type:'SAVE_PROXY',proxy:{kind:'pac',pacMode:'local',name:'冒烟 PAC',pacData:${JSON.stringify(pac)}}})`
    );
    const proxyId = saved && saved.data && saved.data.proxy && saved.data.proxy.id;
    if (!proxyId) throw new Error('PAC 条目没存进去');

    await extEval(
      `chrome.runtime.sendMessage({type:'SET_SESSION_PROXY',sessionId:${JSON.stringify(sessionId)},proxyId:${JSON.stringify(proxyId)}})`
    );
    await sleep(900);

    const got = await extEval(`chrome.proxy.settings.get({incognito:false})`);
    const value = (got && got.value) || {};
    if (value.mode === 'pac_script') ok('场景 I：Chrome 里是 pac_script');
    else bad('场景 I：Chrome 里的模式不对', JSON.stringify(value).slice(0, 300));

    if (value.pacScript && String(value.pacScript.data || '').includes('FindProxyForURL')) {
      ok('场景 I：脚本内容原样进了 Chrome');
    } else {
      bad('场景 I：脚本没进 Chrome', JSON.stringify(value.pacScript || null).slice(0, 300));
    }

    const state = await extEval(`chrome.runtime.sendMessage({type:'PROXIES'})`);
    const st = (state && state.data && state.data.state) || {};
    if (st.levelOfControl === 'controlled_by_this_extension') ok('场景 I：代理设置由本扩展接管');
    else bad('场景 I：levelOfControl 不对', JSON.stringify(st).slice(0, 300));

    await extEval(`chrome.runtime.sendMessage({type:'DELETE_SESSION',id:${JSON.stringify(sessionId)}})`);
    await extEval(`chrome.runtime.sendMessage({type:'DELETE_PROXY',id:${JSON.stringify(proxyId)}})`);
    await sleep(600);

    const cleared = await extEval(`chrome.proxy.settings.get({incognito:false})`);
    const mode = (cleared && cleared.value && cleared.value.mode) || '';
    if (mode !== 'pac_script') ok('场景 I：删掉之后 PAC 从 Chrome 里撤掉了');
    else bad('场景 I：删了代理，PAC 还留在 Chrome 里', mode);
  } catch (e) {
    bad('场景 I：异常', e.message);
  }

  extCdp.close();
  server.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
