# CrispLogin

[English](README.md) | **简体中文**

> 本文件译自 [README.md](README.md)，内容以英文版为准。完整的中文工程笔记见 [docs/notes-zh.md](docs/notes-zh.md)。

CrispLogin 是一个基于 Manifest V3 的 Chrome 扩展，用来管理浏览器里的登录态。它做三件事：

1. 一个站点多个账号，一键切换。不开无痕窗口，也不用登出再登录。
2. 最后一个标签页关闭时清理这个站点。该域的 cookie、站点存储和历史一起移除。
3. 每个容器有自己的代理，换容器就换出口 IP。

CrispLogin 从不打开 Chrome 无痕窗口。自定义容器默认在当前窗口开标签页，也可以选择独立普通窗口。它用 DNR 虚拟 cookie jar 和带命名空间的页面存储 shim 做隔离，关闭时只清自己的虚拟数据。默认容器是一个 Chrome 标签组，使用真实 cookie store，按「自动清理」设置结算。

关标签页也覆盖本地客户端登录，例如 `gh`、`gcloud`、`aws` 和 VS Code。提供方跳回本机后，关掉那个标签页，登录态就没了，不需要额外的清理步骤。

![弹窗](docs/shot-popup.png)

## 三个场景

### 一个站点几个账号

你有一个 SaaS 后台，工作号是 `alice@company.com`，个人号是 `alice@gmail.com`。

- 用工作号登录，点扩展，点 **保存当前账号**。这个账号变成一条快照。
- 点 **切到新账号**。CrispLogin 把当前登录态存回快照并清掉浏览器 cookie，页面回到登录页。
- 用个人号登录，再点一次 **保存当前账号**。
- 之后点哪条快照就切到哪个号，不用重新输密码。
- 想默认用工作号，在设置里把它设为「打开时自动切到」。

关标签页不会给账号存档。要留住账号，关之前点 **保存当前账号**，或者用 **切到新账号**，它会先存再清。

![设置页](docs/shot-options.png)

### 本地客户端登录

```
你：      gcloud auth login
浏览器：  弹出 Google 登录页，选工作号，点同意
Google：  302 到 http://localhost:8085/?code=4/0A...
gcloud：  拿 code 换令牌，退出
浏览器：  仍然登着工作号
```

关掉那个标签页。自定义容器不需要先把 `accounts.google.com` 加进托管列表，因为关闭容器会清理它碰过的所有域。下一次登录从没有登录态开始，浏览器在两次登录之间不保留身份。

关标签页本身就是信号。这类登录流程一定以关掉标签页结束，这个动作由用户完成，不会误判。CrispLogin 记录的是标签页碰过的所有域，不只看标签页最后停在哪个地址。跳回 `127.0.0.1` 之后关掉的标签页，提供方域名一样会被清掉。

### 同一台机器上的下一个人

对托管站点，最后一个标签页关闭时清掉该域的 cookie、站点存储和历史。下一个人看到的是未登录的站点，地址栏也不会补全你访问过的路径。

## 两种容器

两种容器都跑在普通 Chrome 窗口里。都不是无痕窗口，也都不创建 Chrome profile。区别在数据放在哪、什么时候清。

| | 自定义容器 | 默认容器 |
| --- | --- | --- |
| 运行位置 | 当前窗口里的标签页，或独立普通窗口 | 当前窗口里的 Chrome 标签组 |
| Cookie | 每个容器一个虚拟 jar，由 DNR 按标签页注入 | Chrome 真实的 cookie store |
| 页面存储 | `localStorage`、`sessionStorage`、`IndexedDB`、`CacheStorage` 按容器命名空间隔离；`document.cookie` 和 CookieStore API 走影子 cookie | 真实站点数据 |
| 清理时机 | 关闭时，或该容器在该域的最后一个标签页关闭时 | 该域最后一个标签页关闭且「自动清理」开启时 |
| 历史 | 容器关闭时清理该域历史 | 由「自动清理 / 删除历史」设置决定 |
| 快照 | 创建、更新、复制、切换、删除、登出；存虚拟 cookie 和命名空间存储 | 同样的动作；存真实 cookie 和真实存储 |
| 是否影响其它容器 | 不碰真实 cookie 和站点数据 | 共享 store，只有最后一个关闭时才清 |

## 快照属于创建它的容器

一条快照只属于创建它的容器。数据层在 `vault.list`、`vault.open`、`vault.update`、`vault.remove`、`vault.clone` 里校验归属，别的容器的快照 id 用不了。删除容器会删掉它的快照。关标签页不会创建快照，只有 **保存当前账号** 会。快照可以用口令加密，使用 AES-256-GCM 和 PBKDF2-SHA256 250,000 次迭代，密钥只放内存。

## 每个容器一个出口：代理

cookie 隔离之后，出口 IP 仍然是共享的。CrispLogin 把代理挂在容器上，不挂在标签页上。

- 一个容器的所有标签页共用一个出口。换容器就换出口。
- 代理条目可以复用。它要么是固定服务器，包含协议、主机、端口、可选账号密码和绕过名单，要么是来自 URL 或本地文件的 PAC 脚本。多个容器可以指向同一条。
- 「Clash 配置」页签导入 YAML 订阅，把选中的节点转成固定服务器条目。本机 `mixed-port`、`port`、`socks-port` 排在最前面，也是唯一一定可用的出口。`http`、`https`、`socks5`、`socks4` 类型的节点可用。SS、VMess、Trojan、Hysteria 等其它类型照列，标成不可用并写明原因。
- Chrome 的代理设置整个 profile 只有一份（`chrome.proxy.settings`），所以任何时刻只有活动标签页所属容器的代理生效。后台标签页、定时器和 service worker 的请求走活动标签页的出口。切换不会重载已打开的页面。
- 为了不让下一个请求走新出口，CrispLogin 会用按标签页的 DNR `block` 规则冻结出口与当前不同的其它容器。默认开启，顺序是先断后换。被冻结的页面可能显示网络错误。
- 代理认证对 HTTP 和 HTTPS 代理走 `webRequest.onAuthRequired`。Chrome 不支持 SOCKS 用户名密码。默认绕过名单是 `<local>`，所以本地客户端登录的 localhost 回调不会走代理。
- 代理凭据明文存在本机 `chrome.storage.local`。导出和快照不包含它们，界面上有说明。不能接受的话，改用系统级的本地代理。

## 自定义容器如何隔离数据

MV3 扩展无法创建 Chrome profile 或无痕 store，所以隔离分两层。

1. 网络层：DNR 虚拟 cookie jar。自定义容器的每个标签页映射到它的 session。session rules 移除请求里真实的 `Cookie` 头，去掉响应里的 `Set-Cookie`，再把容器虚拟 jar 里的 cookie 注入 `Cookie` 头。`webRequest.onHeadersReceived` 读取 `Set-Cookie` 并写入 `chrome.storage.session` 里的 jar，浏览器关闭时清空。
2. 页面层：`document_start` 时注入的 MAIN-world 存储 shim。`localStorage` 和 `sessionStorage` 用按容器的前缀代理。`indexedDB` 和 `caches` 加上容器命名空间，页面看到的仍是原来的名字。`document.cookie` 和 CookieStore API 走影子 cookie。`storage` 事件只转发属于页面自己命名空间的部分。默认容器里的页面也枚举不到内部的 `__crisplogin_` 键。

清理自定义容器时不会对真实数据调用 `chrome.cookies` 或 `browsingData`。它清的是虚拟 jar、命名空间存储、历史，以及可选的 HTTP 缓存。

## 切换与关闭

```
存：把当前 cookie 和存储写进快照
抹：冻结标签页，清 cookie，清站点数据，清历史
灌：把目标快照的 cookie 写回，再由 content script 回填 localStorage
```

先冻结标签页，让页面 JS 在清理前停下来，否则心跳会把登录态写回去。某域最后一个标签页关闭时走同一套逻辑。默认容器检查整个浏览器，自定义容器只检查自己在那个域的标签页。

## 能力边界

- **不是 Chrome profile，也不是无痕窗口。** CrispLogin 跑在同一个浏览器进程里，网络栈和指纹都一样。DNR 规则加页面 shim 是扩展能提供的隔离，不是内核级隔离。
- **Worker 不保证隔离。** Service Worker、SharedWorker、Dedicated Worker 的存储，以及 Service Worker 发起的请求，不在按标签页的 DNR 规则覆盖范围内。
- **DNR 的 cookie 处理不是完整 RFC 实现。** `Path`、`SameSite`、CHIPS `Partitioned` 的边界只在页面 API 里近似处理。不要把自定义容器当成对抗恶意页面的安全沙箱。
- **页面可以绕过 shim。** 页面可以直接从原型上取原生 getter，或调用 shim 没覆盖的浏览器接口，读到真实数据。
- **首屏竞态。** 用 `window.open` 打开的标签页和 iframe 可能在第一个文档里读到真实存储，早于异步的 shim 配置到达。刷新一次即可稳定。
- **服务端会话仍然有效。** 清本地 cookie 不等于登出，先到站点里点退出登录。发给本地客户端的令牌在提供方撤销之前一直有效。
- **指纹与 IP。** Canvas、WebGL、字体、时区、分辨率、硬件并发仍然能认出这台机器。代理换的是出口 IP，不是指纹，而且同一时刻只有一条代理生效。SOCKS4 在本机解析 DNS。WebRTC 可能绕过代理。
- **UA 是按容器改的，不隐藏指纹。** DNR 改写请求头，包括 `user-agent` 和 Client Hints。MAIN-world shim 改写 `navigator.*`。Canvas、WebGL、字体、时区没有动。同步 UA 路径只在扩展自己打开的那次导航里有效。
- Chrome 还会保留最近关闭的标签页、下载记录、HSTS、DNS 缓存和 TLS 会话状态。自动填充和已保存密码只能整体清。虚拟 jar 不跨浏览器重启，只有快照能跨。
- **默认容器只清托管站点。** 自定义容器清它碰过的所有域。默认容器的「最后一个标签页」按整个浏览器计算。

## 开发

业务配置不入库。把 `login.config.example.toml` 复制到 `private/login.config.toml` 并填入真实值。`private/` 被外层仓库忽略，是独立仓库。也可以用 `--config=<path>` 或 `CRISP_CONFIG_DIR` 指定。公开构建和 CI 用 `CRISP_PUBLIC=1` 或 `--public` 读取示例配置。

```bash
cp login.config.example.toml private/login.config.toml   # 首次：填入自己的值
npm run check        # 静态检查：先 node --check 每个文件，再查 manifest / html / import / DOM id
npm test             # Node 测试（假 chrome 环境驱动真实的 app.js）
npm run mutate       # 变异检查：把关键修复改坏，测试必须变红
npm run smoke        # 真机 Chrome 端到端（CDP；需要本机装 Chrome）
npm run verify       # 以上全部

# 产物按通道分目录：dist/<master|public>/<chrome|edge>/<env>/，zip 名也带通道
node tools/build.mjs --target=chrome                          # 内部：dist/master/...
CRISP_PUBLIC=1 node tools/build.mjs --public --target=chrome  # 公开示例配置：dist/public/...

# 预览当前分支推到 GitHub 能否通过公开校验（不实际推送）
node tools/prepush-guard.mjs --check --branch=public

node tools/local-proxies.mjs              # 本地 HTTP / HTTPS / SOCKS4 / SOCKS5 出口，测代理用
node tools/local-proxies.mjs --auth u:p   # 同上，要求认证（HTTP/HTTPS 407，SOCKS5 协商）
```

在 Chrome 里加载公开构建：运行 `CRISP_PUBLIC=1 node tools/build.mjs --public --target=chrome`，然后把 `dist/public/chrome/staging` 作为未打包扩展加载。

完整的中文工程笔记覆盖每个设计决策、冒烟场景 A 到 I、界面细节和更新日志规则，见 [docs/notes-zh.md](docs/notes-zh.md)。模块地图和设计决策索引见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 隐私

所有数据只存在本机 `chrome.storage.local` 和 `chrome.storage.session`。扩展不发起与功能无关的网络请求，不做出口 IP 探测。没有远程代码，没有日志上报。外部请求只有两类：激活或刷新授权时请求配置里指定的授权服务；匿名使用统计（GA4）仅在配置启用时发送，只含白名单事件，可在设置里关闭，公开示例配置默认关闭。标签页碰过的域和虚拟 cookie jar 只存在 session 存储里，浏览器关闭即清空。

## 许可

GPL-3.0-only，见 [LICENSE](LICENSE)。你可以使用、修改和分发本扩展。分发修改版时必须以同一许可开源。配套的授权服务端是独立的 Worker，不在本仓库内。

## 免责

CrispLogin 管理你自己浏览器里的登录态。用它绕过他人设置的安全控制或违反服务条款，责任由使用者承担。
