/**
 * 三个页面的真机截图（亮色 + 暗色）。
 *
 *   node tools/shots.mjs [输出目录]
 *
 * 为什么需要：这三张页面是纯 DOM + CSS，假环境（mock-chrome）只能证明"逻辑对"，
 * 证明不了"长得对"。改完样式用这个脚本出图，逐张看对齐和层级，比盲改快得多。
 *
 * 两个为了截图才做的妥协：
 *   - popup 在真机上是 action popup，currentWindow 拿到的是网页所在窗口；
 *     这里开成普通标签页，只能把那次查询指到种子页上，否则永远显示"当前页不是网页"。
 *   - 数据是种出来的（代理 / 三个自定义容器 / 一条快照），否则看到的全是空态。
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { copyFileSync, cpSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { localeFiles } from './locales.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9500 + Math.floor(Math.random() * 200);
const ARGS = process.argv.slice(2);
/** 额外把三张图同步到 client/chrome/docs/ —— 官网 gen-assets.py 拿它们合成 hero.webp。 */
const DOCS = ARGS.includes('--docs');
const OUT = ARGS.find((a) => !a.startsWith('--')) || path.join(tmpdir(), 'crisplogin-shots');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      this.ws.onopen = res;
      this.ws.onerror = () => rej(new Error('ws error'));
    });
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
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
          reject(new Error('timeout ' + method));
        }
      }, 10000);
    });
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

const json = async (p, init) => (await fetch(`http://127.0.0.1:${PORT}${p}`, init)).json();

const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><title>Console</title><body style="font:14px system-ui;padding:40px">
  <h1>Acme Console</h1><p>${req.url}</p></body>`);
});

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const SRV = server.address().port;
  mkdirSync(OUT, { recursive: true });

  const profile = mkdtempSync(path.join(tmpdir(), 'dc-shot-'));

  /* manifest.json 里现在有 default_locale，于是 Chrome 要求**必须**存在
     _locales/ 子树，否则直接拒绝加载（"Default locale was specified, but
     _locales subtree is missing"）。而 _locales 是构建产物（tools/locales.mjs
     生成、pack 才写进 dist/），src/ 里本来就没有。
     所以这里先摊一份临时扩展：拷 manifest + src + assets，再把 _locales 生成进去。
     不要改成「往 src/ 里写 _locales」—— 那是把产物塞进源码树，
     git 会一直挂着未跟踪文件，且和「_locales 不入库」的约定打架。 */
  const EXT = mkdtempSync(path.join(tmpdir(), 'dc-ext-'));
  cpSync(path.join(ROOT, 'manifest.json'), path.join(EXT, 'manifest.json'));
  /* `lib` 也得带上：`src/shared/license.js` 会 `import '../../lib/online-license.js'`，
     少了它，页面脚本在 import 阶段就 404 —— 表现是整页没有文案（i18n 没跑）、
     SW 也起不来（后面按 service_worker 找目标时直接 undefined），而且不报错。 */
  for (const dir of ['src', 'assets', 'lib']) {
    cpSync(path.join(ROOT, dir), path.join(EXT, dir), { recursive: true });
  }
  for (const { rel, text } of await localeFiles(EXT)) {
    const abs = path.join(EXT, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }

  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      /**
       * 界面语言固定成英文 —— 这条比下面那次 `storage.sync` 更靠前。
       *
       * 扩展在 **bootstrap 时**就要给默认容器起名（`sessions.ensure()`），
       * 那时候还没有人写过 `language`，只能靠 `detectLang()` 去问
       * `chrome.i18n.getUILanguage()` —— 也就是浏览器界面语言。
       * 不指定 `--lang`，它就跟着开发机走（中文机器上得到「容器0」）；
       * 而容器名是**落盘**的，之后再改界面语言也不会变。
       * 结果就是：页面文案全英文，标题栏里孤零零一句「容器0」。
       */
      '--lang=en-US',
      '--no-first-run',
      '--no-default-browser-check',
      '--enable-unsafe-extension-debugging',
      '--force-color-profile=srgb',
      '--hide-scrollbars',
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${PORT}`,
      'data:text/html,<title>keepalive</title>',
    ],
    { stdio: 'ignore' }
  );
  const cleanup = () => {
    try { chrome.kill('SIGKILL'); } catch {}
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
    try { rmSync(EXT, { recursive: true, force: true }); } catch {}
    server.close();
  };

  let version = null;
  for (let i = 0; i < 60; i++) {
    try {
      version = await json('/json/version');
      if (version?.webSocketDebuggerUrl) break;
    } catch {}
    await sleep(250);
  }
  if (!version) throw new Error('chrome 没起来');

  const browser = await new CDP(version.webSocketDebuggerUrl).connect();
  const { id: extId } = await browser.send('Extensions.loadUnpacked', { path: EXT });
  await sleep(1500);

  const targets = await json('/json/list');
  const sw = targets.find((t) => t.type === 'service_worker' && t.url.includes(extId));
  const swCdp = await new CDP(sw.webSocketDebuggerUrl).connect();
  await swCdp.send('Runtime.enable');

  // 驱动页：service worker 里 sendMessage 没有接收方，必须从扩展页面发
  const drv = await json(
    `/json/new?${encodeURIComponent(`chrome-extension://${extId}/src/options/options.html`)}`,
    { method: 'PUT' }
  );
  await sleep(800);
  const drvCdp = await new CDP(drv.webSocketDebuggerUrl).connect();
  await drvCdp.send('Runtime.enable');
  /**
   * 界面语言固定成英文。
   *
   * 截图会进官网（hero.webp），跟着开发机语言走的话，中文机器上出的图
   * 和英文页面配在一起就是"半张中文半张英文"。这里在种数据之前写一次
   * storage.sync —— 扩展的 i18n 就是从这里读的，写完再开的页面全是英文。
   */
  await drvCdp
    .send('Runtime.evaluate', {
      expression: `(async()=>{ await chrome.storage.sync.set({language:'en'}); return 1; })()`,
      awaitPromise: true,
      returnByValue: true,
    })
    .then((r) => {
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300));
    });

  const extEval = async (expr) => {
    const r = await drvCdp.send('Runtime.evaluate', {
      expression: `(async()=>{${expr}})()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300));
    return r.result?.value;
  };

  // 打开一个"真实站点"窗口
  const winA = await extEval(
    `return await chrome.windows.create({url:'http://127.0.0.1:${SRV}/inbox', focused:true})`
  );

  // 种子数据：代理 + 容器
  await extEval(`
    const save = (p) => chrome.runtime.sendMessage({type:'SAVE_PROXY', proxy:p});
    await save({name:'Tokyo · JP-01', scheme:'socks5', host:'127.0.0.1', port:1080});
    await save({name:'Office egress', scheme:'http', host:'10.0.0.2', port:3128, username:'ops'});
    return 1;
  `);
  await extEval(`
    const mk = (url, mode) => chrome.runtime.sendMessage({type:'CREATE_SESSION', mode, url});
    await mk('http://127.0.0.1:${SRV}/inbox', 'isolated');
    await mk('http://127.0.0.1:${SRV}/billing', 'isolated');
    await mk('http://127.0.0.1:${SRV}/admin', 'isolated');
    return 1;
  `);
  await sleep(1200);

  const shot = async (url, w, h, file, prep, init) => {
    const t = await json(`/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
    await sleep(600);
    const cdp = await new CDP(t.webSocketDebuggerUrl).connect();
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: w, height: h, deviceScaleFactor: 2, mobile: false,
    });
    if (init) {
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: init });
      await cdp.send('Page.reload', { ignoreCache: true });
      await sleep(1400);
    }
    await sleep(600);
    if (prep) {
      await cdp.send('Runtime.evaluate', { expression: prep, awaitPromise: true });
      await sleep(500);
    }
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path.join(OUT, file), Buffer.from(data, 'base64'));
    cdp.close();
    try { await json(`/json/close/${t.id}`); } catch {}
    return file;
  };

  // popup 在真机上是 action popup，`currentWindow` 拿到的是网页所在窗口；
  // 这里开成普通标签页，只能把那次查询指到种子页上，否则永远显示"当前页不是网页"
  const popupInit = `
    (() => {
      const q = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = (opt, cb) => {
        if (opt && opt.active && opt.currentWindow) {
          return q({}).then((ts) => {
            const hit = ts.find((t) => String(t.url || '').includes('/inbox'));
            return hit ? [hit] : q(opt, cb);
          });
        }
        return q(opt, cb);
      };
    })();
  `;

  // 先出"还没有快照"的空态，再种一条快照 —— 空态只在种之前存在
  const made = [];
  made.push(await shot(`chrome-extension://${extId}/src/popup/popup.html`, 386, 600, 'popup-empty.png', '', popupInit));
  made.push(
    await shot(`chrome-extension://${extId}/src/popup/popup.html`, 386, 600, 'popup-empty-dark.png',
      `document.documentElement.setAttribute('data-theme','dark')`, popupInit)
  );

  const cap = await extEval(`
    try {
      const tabs = await chrome.tabs.query({});
      const hit = tabs.find(t => String(t.url||'').includes('/inbox'));
      const r = await chrome.runtime.sendMessage({type:'CAPTURE', domain:'127.0.0.1', label:'Work account', tabId: hit ? hit.id : 0});
      return r && r.ok ? 'captured' : JSON.stringify(r).slice(0,160);
    } catch (e) { return 'err:' + e.message; }
  `);
  console.log('capture:', cap);

  // 「带入」的菜单：三项（仅打开网址 / 带上当前状态 / 取消）。
  // 浮层是 position:fixed 的，只能靠真的点开才截得到。
  /**
   * 展开第 index 张卡片的「⋮」。
   *
   * 默认取 index=1：第 0 张是**当前**容器，它没有「打开当前页」（带不进自己），
   * 菜单里只有「选择记住的站点」一项。
   */
  const morePrep = ({ index = 1, dark = false } = {}) => `
    (async () => {
      ${dark ? "document.documentElement.setAttribute('data-theme','dark');" : ''}
      document.getElementById('session-trigger').click();
      await new Promise((r) => setTimeout(r, 700));
      const more = [...document.querySelectorAll('.sess-card .more-btn')][${index}];
      if (more) more.click();
      await new Promise((r) => setTimeout(r, 300));
    })()
  `;

  /**
   * 「带入」那一层：在「⋮」已经展开的基础上再点「打开当前页」。
   *
   * 这条路径本身也是一次真机验证 —— 第二层菜单必须贴着那颗「⋮」弹出来，
   * 而不是跑到视口左上角。
   */
  const bringPrep = ({ index = 1, dark = false } = {}) => `
    (async () => {
      ${dark ? "document.documentElement.setAttribute('data-theme','dark');" : ''}
      document.getElementById('session-trigger').click();
      await new Promise((r) => setTimeout(r, 700));
      const more = [...document.querySelectorAll('.sess-card .more-btn')][${index}];
      if (!more) return;
      more.click();
      await new Promise((r) => setTimeout(r, 250));
      const item = [...document.querySelectorAll('.menu .menu-item')]
        .find((b) => (b.textContent || '').includes('Open current page'));
      if (item) item.click();
      await new Promise((r) => setTimeout(r, 350));
    })()
  `;

  /**
   * 调色板那一层：在「⋮」里点「改颜色」。
   *
   * 这一层全是色块，而色块的对齐和边界（黄 / 橙在白底菜单上几乎看不见边）
   * 只能看真机 —— 假 DOM 里 `style.background` 是对的，看起来什么样它不知道。
   */
  const colorPrep = ({ index = 1, dark = false } = {}) => `
    (async () => {
      ${dark ? "document.documentElement.setAttribute('data-theme','dark');" : ''}
      document.getElementById('session-trigger').click();
      await new Promise((r) => setTimeout(r, 700));
      const more = [...document.querySelectorAll('.sess-card .more-btn')][${index}];
      if (!more) return;
      more.click();
      await new Promise((r) => setTimeout(r, 250));
      const item = [...document.querySelectorAll('.menu .menu-item')]
        .find((b) => (b.textContent || '').includes('Change color'));
      if (item) item.click();
      await new Promise((r) => setTimeout(r, 350));
    })()
  `;

  const pages = [
    ['popup-site', `chrome-extension://${extId}/src/popup/popup.html`, 386, 600, '', popupInit],
    ['popup-site-dark', `chrome-extension://${extId}/src/popup/popup.html`, 386, 600,
      `document.documentElement.setAttribute('data-theme','dark')`, popupInit],
    ['popup-session', `chrome-extension://${extId}/src/popup/popup.html`, 386, 600,
      `document.getElementById('session-trigger').click()`, popupInit],
    ['popup-session-dark', `chrome-extension://${extId}/src/popup/popup.html`, 386, 600,
      `document.documentElement.setAttribute('data-theme','dark');document.getElementById('session-trigger').click()`, popupInit],
    ['popup-bring', `chrome-extension://${extId}/src/popup/popup.html`, 386, 600,
      bringPrep(), popupInit],
    ['popup-bring-dark', `chrome-extension://${extId}/src/popup/popup.html`, 386, 600,
      bringPrep({ dark: true }), popupInit],
    // 「⋮」那一层：图标列对不对齐、名字会不会被撑开，只能看真机
    ['popup-more', `chrome-extension://${extId}/src/popup/popup.html`, 386, 600,
      morePrep(), popupInit],
    ['popup-more-dark', `chrome-extension://${extId}/src/popup/popup.html`, 386, 600,
      morePrep({ dark: true }), popupInit],
    // 调色板：8 个色块 + 色名，浅色块在白底上有没有边界，只能看真机
    ['popup-color', `chrome-extension://${extId}/src/popup/popup.html`, 386, 600,
      colorPrep(), popupInit],
    ['popup-color-dark', `chrome-extension://${extId}/src/popup/popup.html`, 386, 600,
      colorPrep({ dark: true }), popupInit],
    /* 锚点落点由 options.css 的 `scroll-margin-top` 让开吸顶导航 ——
       以前这里手工 `scrollBy(0,-70)` 补，补出来的位置和用户真点一下差 20 多像素，
       正好把"标题有没有被导航盖住"这个唯一的毛病糊掉了。 */
    ['options', `chrome-extension://${extId}/src/options/options.html`, 900, 1100],
    /* 宽屏下的设置页：760px 的白纸放在 1440 的画布上，"桌"到底看不看得出来
       只有这个宽度能判断（900px 时两侧只剩 70px，几乎贴着边）。 */
    ['options-wide', `chrome-extension://${extId}/src/options/options.html`, 1440, 980],
    /* 滚下去之后的吸顶导航：投影是 `.nav.is-lifted` 挂上去的，
       不滚就永远拍不到 —— 而"滚了有没有影"正是这条规则的全部意义。 */
    ['options-scrolled', `chrome-extension://${extId}/src/options/options.html`, 900, 700,
      `(async () => {
        window.scrollTo(0, 420);
        await new Promise((r) => setTimeout(r, 400));
      })()`],
    ['options-proxy', `chrome-extension://${extId}/src/options/options.html`, 900, 1100,
      `document.getElementById('proxy').scrollIntoView()`],
    /* 折叠说明展开的样子：折角箭头、行距、66ch 的宽度都只有展开才看得见。
       两个 details 一起展开 —— 它们一个在表单里、一个在开关下面。 */
    ['options-proxy-open', `chrome-extension://${extId}/src/options/options.html`, 900, 1400,
      `(async () => {
        document.getElementById('proxy').scrollIntoView();
        await new Promise((r) => setTimeout(r, 300));
        document.querySelectorAll('#proxy details.disc').forEach((d) => { d.open = true; });
      })()`],
    ['options-tail', `chrome-extension://${extId}/src/options/options.html`, 900, 1100,
      `document.getElementById('sites').scrollIntoView()`],
    ['options-limits', `chrome-extension://${extId}/src/options/options.html`, 900, 1100,
      `document.getElementById('limits').scrollIntoView()`],
    /* 页脚：三个出口 + 「版本 · 全部在本机处理」那行。
       源码里的地址是**空占位串**，footerLinks() 会把三条全过滤掉 —— 直接拍只会得到
       "没有那一行"，看不出间距和折行对不对。所以这里手工塞三条假链接，
       只验排版（真值注入后的样子由 test/links.test.mjs 与打包产物各自守着）。 */
    ['options-footer', `chrome-extension://${extId}/src/options/options.html`, 900, 380,
      `(async () => {
        const nav = document.getElementById('ft-links');
        nav.classList.remove('hidden');
        nav.innerHTML = '<a href="#">Website</a><a href="#">Feedback</a><a href="#">Privacy</a>';
        document.querySelector('.page-ft').scrollIntoView({ block: 'end' });
      })()`],
    ['options-dark', `chrome-extension://${extId}/src/options/options.html`, 900, 1100,
      `document.documentElement.setAttribute('data-theme','dark')`],
    /* 侧边栏在真机上依附于某个网页所在的窗口，开成普通标签页之后
       `currentWindow` 的 active tab 就是它自己（不是网页）—— 于是永远拍成
       "当前页不是网页"的空态，域名行和快照分区全被隐藏。
       和 popup 一样把那次查询指到种子页上，才看得到真实布局。 */
    ['sidepanel', `chrome-extension://${extId}/src/sidepanel/sidepanel.html`, 400, 760, '', popupInit],
    ['sidepanel-dark', `chrome-extension://${extId}/src/sidepanel/sidepanel.html`, 400, 760,
      `document.documentElement.setAttribute('data-theme','dark')`, popupInit],
    // 快照管理（从右侧推入的那一层）：域名行的 › 就是这个入口
    ['sidepanel-snap', `chrome-extension://${extId}/src/sidepanel/sidepanel.html`, 400, 760,
      `(async () => {
        await new Promise((r) => setTimeout(r, 500));
        document.getElementById('domain-trigger').click();
        await new Promise((r) => setTimeout(r, 600));
      })()`, popupInit],
    // 侧边栏里的菜单：遮罩压暗 + 尾巴指向「⋮」—— 两个页面同一套组件，得各看一眼
    ['sidepanel-more', `chrome-extension://${extId}/src/sidepanel/sidepanel.html`, 400, 760,
      `(async () => {
        await new Promise((r) => setTimeout(r, 700));
        const more = [...document.querySelectorAll('.sess-card .more-btn')][1];
        if (more) more.click();
        await new Promise((r) => setTimeout(r, 320));
      })()`, popupInit],
  ];

  for (const [name, url, w, h, prep, init] of pages) {
    made.push(await shot(url, w, h, `${name}.png`, prep, init));
  }

  /**
   * `--docs`：把三张图同步到 `docs/`，那是官网 `scripts/gen-assets.py` 的输入。
   *
   * 以前这三张是手工截了再改名的，于是"官网首屏里的界面"和"扩展现在长什么样"
   * 各走各的 —— 改了 UI 没人想起来重截。这张映射表现在写在这里：
   *   shot-popup.png   ← popup-site.png（站点视图，已有一条快照）
   *   shot-bring.png   ← popup-bring.png（容器列表 + 带入菜单展开）
   *   shot-options.png ← options.png（设置页顶部）
   * 尺寸是 2 倍图（386×600 / 900×1100 的 DPR=2），gen-assets 再缩。
   */
  if (DOCS) {
    const map = [
      ['popup-site.png', 'shot-popup.png'],
      ['popup-bring.png', 'shot-bring.png'],
      ['options.png', 'shot-options.png'],
    ];
    for (const [from, to] of map) {
      copyFileSync(path.join(OUT, from), path.join(ROOT, 'docs', to));
    }
    console.log(`已同步 ${map.length} 张到 docs/（官网 gen-assets.py 的输入）`);
  }

  console.log(made.join('\n'));
  swCdp.close();
  browser.close();
  cleanup();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
