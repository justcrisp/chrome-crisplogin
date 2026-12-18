#!/usr/bin/env node
/**
 * 变异自检（negative control）。
 *
 * 测试全绿可能只是"没测到"。这里把关键修复逐个改坏，验证对应测试**必须变红**。
 * 如果改坏了测试还是绿的，说明那条断言在空跑，要回去修测试。
 *
 * 做法：整份源码复制到临时目录再改，绝不污染工作区。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const NODE = process.execPath;

const MUTATIONS = [
  {
    name: '「最后一个标签页才清」的条件写反',
    file: 'src/background/app.js',
    from: `    const recorded = await countRemaining(domain, null, map);
    const live = (await tabs.listFor(domain)).length;
    return Math.max(recorded, live);`,
    to: '    return 0;',
    test: 'test/session.test.mjs',
  },
  {
    name: '共享 cookie store 时误伤其他容器',
    file: 'src/background/app.js',
    from: '      const remainingAnywhere = temporary ? 0 : await countAnywhere(domain, map);',
    to: '      const remainingAnywhere = 0;',
    test: 'test/sessions.test.mjs',
  },
  {
    name: '去掉「先冻结再清 cookie」',
    file: 'src/background/app.js',
    from: '    // 1. 冻结（先记下要回来的地址）\n    const frozen = keepTabs ? [] : await tabs.freeze(openTabs);',
    to: '    // 1. 冻结（先记下要回来的地址）\n    const frozen = [];',
    test: 'test/wipe.test.mjs',
  },
  {
    name: '冻结前不清 sessionStorage / window.name',
    file: 'src/background/tabs.js',
    from: '        await chrome.scripting.executeScript({ target: { tabId: t.id }, func: clearTabState });',
    to: '        void 0;',
    test: 'test/wipe.test.mjs',
  },
  {
    name: '档案不再采集 localStorage',
    file: 'src/background/app.js',
    from: '          origins[r.origin] = { localStorage: r.localStorage, sessionStorage: r.sessionStorage };',
    to: '          origins[r.origin] = { localStorage: {}, sessionStorage: {} };',
    test: 'test/vault.test.mjs',
  },
  {
    name: '历史不再按域清理（改成不清）',
    file: 'src/background/history.js',
    from: '      return h && hostMatches(h, domain);',
    to: '      return false;',
    test: 'test/wipe.test.mjs',
  },
  {
    name: '关窗与删除重复结算（自动存档写两次）',
    file: 'src/background/app.js',
    from: `    const running = windowCleanups.get(windowId);
    if (running) return running;
`,
    to: '    // 没有去重\n',
    test: 'test/sessions.test.mjs',
  },
  {
    name: '恢复后不打 intentional 标记',
    file: 'src/background/app.js',
    from: '    await setPolicy(domain, { intentional: true });',
    to: '    await setPolicy(domain, { intentional: false });',
    test: 'test/sessions.test.mjs',
  },
  {
    name: '档案以明文落盘（绕过加密）',
    file: 'src/background/vault.js',
    from: '      entry.enc = await encryptWithKey(payload, key);',
    to: '      entry.payload = payload;',
    test: 'test/vault.test.mjs',
  },

  /* ---- 标签页归属：关页清理的前提 ---- */
  {
    name: '只记「托管中」的域（先开页面后建档就清不到）',
    file: 'src/background/app.js',
    from: '    if (isNew) {',
    to: '    if (isNew && (await readPolicy(domain))) {',
    test: 'test/accounts.test.mjs',
  },
  {
    name: '关标签页时只看最后停留的地址（客户端登录漏清提供方）',
    file: 'src/background/app.js',
    from: `    const touched = Array.isArray(entry.domains)
      ? entry.domains
      : entry.domain
        ? [entry.domain]
        : [];`,
    to: '    const touched = entry.host ? [registrableDomain(entry.host)] : [];',
    test: 'test/accounts.test.mjs',
  },
  {
    name: '标签页跳到 about:blank 就丢掉归属',
    file: 'src/background/app.js',
    from: `      if (prev || isIsolated(session)) {
        // 页面自己 window.open 出来的临时标签页，onCreated 时 URL 还是 about:blank。
        // 先落一条只有 windowId / sessionId 的记录，DNR 才能在下一次请求前
        // 把这个 tab 的 Cookie 头接管住（存储 shim 仍可能晚一步，见 README）。
        map[tabId] = {
          ...(prev || {}),
          host: '',
          url,
          domains: Array.isArray(prev && prev.domains) ? prev.domains : [],
          origins: Array.isArray(prev && prev.origins) ? prev.origins : [],
          sessionId: (prev && prev.sessionId) || sessionId,
          windowId: (tab && tab.windowId) || (prev && prev.windowId) || 0,
          groupId: tab && Number.isFinite(tab.groupId) ? tab.groupId : (prev && prev.groupId),
        };
        await writeTabMap(map);
        await rulesForSession(session);
      }`,
    to: `      if (prev) {
        delete map[tabId];
        await writeTabMap(map);
      }`,
    test: 'test/accounts.test.mjs',
  },

  /* ---- DNR 虚拟 cookie jar ---- */
  {
    name: 'DNR 不再移除响应 Set-Cookie（真实 jar 被自定义容器污染）',
    file: 'src/background/isolation.js',
    from: "          responseHeaders: [{ header: 'set-cookie', operation: 'remove' }],",
    to: '          responseHeaders: [],',
    test: 'test/sessions.test.mjs',
  },
  {
    name: 'DNR 不再移除真实 Cookie 请求头（自定义容器读到默认容器登录态）',
    file: 'src/background/isolation.js',
    from: "          requestHeaders: [{ header: 'cookie', operation: 'remove' }],",
    to: '          requestHeaders: [],',
    test: 'test/sessions.test.mjs',
  },
  {
    name: 'Set-Cookie 不写进虚拟 jar（自定义容器关掉就丢登录态）',
    file: 'src/background/isolation.js',
    from: `        } else {
          all.push(cookie);
          changed = true;
        }`,
    to: `        } else {
          changed = false;
        }`,
    test: 'test/sessions.test.mjs',
  },
  {
    name: '自定义容器清理由真实 cookie 层执行（误删默认容器）',
    file: 'src/background/app.js',
    from: '    if (isIsolated(session)) {\n      const storedPolicy = await readPolicy(domain);',
    to: '    if (false && isIsolated(session)) {\n      const storedPolicy = await readPolicy(domain);',
    test: 'test/sessions.test.mjs',
  },
  {
    name: '自定义容器 wipe 顺手清掉默认容器的域级标记',
    file: 'src/background/app.js',
    from: "          ...(session && !session.default ? {} : { intentional: false }),",
    to: "          ...(session.default ? {} : { intentional: false }),",
    test: 'test/sessions.test.mjs',
  },

  /* ---- 容器列表与点击 ---- */
  {
    name: '自定义容器已打开时仍然新建标签页（不切换）',
    file: 'src/background/app.js',
    from: '    if (assigned.length) {\n      // 窗口里可能有扩展重启后还没落 tabmap 的页面；顺手补登记，',
    to: '    if (false && assigned.length) {\n      // 窗口里可能有扩展重启后还没落 tabmap 的页面；顺手补登记，',
    test: 'test/sessions.test.mjs',
  },
  {
    name: 'STATUS 返回未解析的容器 Promise（有网址时列表不可点击/删除）',
    file: 'src/background/app.js',
    from: `      sessions: await Promise.all(
        list.map((s) => sessionView(s, { currentId: session ? session.id : '' }))
      ),`,
    to: "      sessions: list.map((s) => sessionView(s, { currentId: session ? session.id : '' })),",
    test: 'test/sessions.test.mjs',
  },

  /* ---- 列表定位 ---- */
  {
    name: '域级自动切号的目标算错（打开站点不切过去）',
    file: 'src/background/app.js',
    from: '    const targetId = pol.autoProfile;',
    to: "    const targetId = '';",
    test: 'test/accounts.test.mjs',
  },
  {
    name: '自动翻页的页号算错（当前快照在第 2 页却停在第 1 页）',
    file: 'src/shared/pager.js',
    from: '  return index < 0 ? 1 : Math.floor(index / size) + 1;',
    to: '  return index < 0 ? 1 : Math.floor(index / size);',
    test: 'test/pager.test.mjs',
  },

  /* ---- 自动快照 ---- */
  {
    name: '启用快照时不记「上次用的是哪一条」（自动快照无从下手）',
    file: 'src/background/app.js',
    from: '      await sessions.setLastProfile(session.id, domain, id);',
    to: '      void 0;',
    test: 'test/autosnapshot.test.mjs',
  },
  {
    name: '自动快照的开关不生效（关着也照灌）',
    file: 'src/background/policy.js',
    from: '  if (!policy.autoSnapshot) return false;',
    to: '  void 0;',
    test: 'test/autosnapshot.test.mjs',
  },
  {
    /**
     * 这条**只**能挂在 policy.test.mjs 上，别改回 autosnapshot。
     *
     * 补齐那条路加进来之后，`maybeAutoRestore()` 遇到"指针非空"就直接走对账、
     * 提前 return 了 —— 也就是说 `shouldAutoRestore()` 在集成路径上永远只收到
     * 空 currentId，`!currentId` 那个守卫在那边**不可达**。
     * 挂在 autosnapshot 上会报"改坏了测试仍然通过"，那不是断言松，是挂错了层。
     *
     * 这个守卫本身仍然要有：它是这个函数写明的契约（"只在还没用快照时动手"），
     * 所以由 policy.test.mjs 直接断言；"别把用户切过去的号抢回来"这件事
     * 由下面那条「指针非空就不再对账」在集成层守。
     */
    name: '本容器已经用了快照也硬灌（把用户切过去的号抢回来）',
    file: 'src/background/policy.js',
    from: '  return !currentId;',
    to: '  return true;',
    test: 'test/policy.test.mjs',
  },

  /* ---- 快照补齐：指针说使用中，登录态却不在容器里 ---- */
  {
    name: '指针非空就不再对账（回到"界面说使用中、页面是登出"的老 bug）',
    file: 'src/background/app.js',
    from: `    const current = await activeSnapshotId(session, domain);
    if (current) {
      await reconcileActiveSnapshot(session, domain, current, tab);
      return;
    }`,
    to: `    const current = await activeSnapshotId(session, domain);
    if (current) {
      return;
    }`,
    test: 'test/autosnapshot.test.mjs',
  },
  {
    name: '收据对不上也不重灌',
    file: 'src/background/policy.js',
    from: '  return currentId !== appliedId;',
    to: '  return false;',
    test: 'test/autosnapshot.test.mjs',
  },
  {
    name: '快照没了还留着指针（界面永远挂着一条不存在的号）',
    file: 'src/background/app.js',
    from: '      await clearActiveSnapshot(session, domain);\n      await sessions.setLastProfile(session.id, domain, \'\');',
    to: '      void 0;\n      await sessions.setLastProfile(session.id, domain, \'\');',
    test: 'test/autosnapshot.test.mjs',
  },
  {
    name: '自定义容器归属只看标签页记录表（回收重开后就不认了）',
    file: 'src/background/app.js',
    from: `      const session = resolveSessionForTab(t, pre);
      if (session && session.mode === 'isolated') {`,
    to: `      const session = resolveSessionForTab(t, pre);
      if (session && session.mode === 'isolated' && map[t.id] && map[t.id].sessionId) {`,
    test: 'test/sessions.test.mjs',
  },

  /* ---- 容器里的站点 ---- */
  {
    name: '站点列表不过滤归属（把别人的号列出来）',
    file: 'src/background/app.js',
    from: '      const mine = await vault.list(domain, { owner: session.id });',
    to: '      const mine = await vault.list(domain);',
    test: 'test/sites.test.mjs',
  },
  {
    name: '点站点时无视快照 id（点哪行都一样）',
    file: 'src/background/app.js',
    from: `    const owned = snapshotId
      ? (await vault.list(d, { owner: session.id })).some((p) => p.id === snapshotId)
      : false;`,
    to: '    const owned = false;',
    test: 'test/sites.test.mjs',
  },
  {
    name: '已经在生效的快照也重灌一遍（每点一次就抹一次登录态）',
    file: 'src/background/app.js',
    from: '      if (applied !== snapshotId) {',
    to: '      if (true) {',
    test: 'test/sites.test.mjs',
  },

  /* ---- 右键菜单 → 浏览器侧边栏 ---- */
  {
    /**
     * 先按 windowId 开。
     *
     * `info.windowId` 在个别上下文里是空的，`open({ windowId: undefined })`
     * 等于没有目标 —— 被拒之后就只能退回"开一个标签页"，用户看到的是
     * 一页而不是侧边栏。tabId 来自"用户点的那一页"，永远有值。
     */
    name: '侧边栏先按 windowId 开（windowId 缺失时退化成开标签页）',
    file: 'src/background/app.js',
    from: '    if (tabId) attempts.push({ tabId });\n    if (windowId) attempts.push({ windowId });',
    to: '    if (windowId) attempts.push({ windowId });\n    if (tabId) attempts.push({ tabId });',
    test: 'test/sidepanel.test.mjs',
  },
  {
    name: '打不开侧边栏时不说原因（用户只看到多了一页）',
    file: 'src/background/app.js',
    from: '      openSidePanelPage(e && e.message);',
    to: '      openSidePanelPage();',
    test: 'test/sidepanel.test.mjs',
  },
  {
    /**
     * 只发第一次尝试，第二次等第一次被拒之后再发。
     *
     * 看起来"更省一次调用"，实际是死路：promise 落到 catch 时手势早就用完了，
     * Chrome 对第二次也回 "may only be called in response to a user gesture"，
     * 于是每次都掉进"开一个标签页"那一档 —— 用户点「容器侧边栏」拿到的是一页。
     */
    name: '侧边栏只试一次（被拒后再试已经没有手势了）',
    file: 'src/background/app.js',
    from: '    for (const opts of attempts) {',
    to: '    for (const opts of attempts.slice(0, 1)) {',
    test: 'test/sidepanel.test.mjs',
  },
  {
    name: '卡片不截断（第 4 个动作也摆出来）',
    file: 'src/shared/session-card.js',
    from: '  return { shown: keys.slice(0, n), overflow: keys.slice(n) };',
    to: '  return { shown: keys.slice(0, 5), overflow: [] };',
    test: 'test/card.test.mjs',
  },
  {
    /**
     * 菜单里的动作拿到「⋮」本身当忙碌态载体。
     *
     * 默认 limit=3 时菜单里只有「带入」（走 `iconBusy`，只加类名），所以这条
     * 在真机上暂时看不出问题 —— 但「复制」「删除」用的是 `withBusy`，
     * 它会把 `textContent` 换成"复制中"再写回空字符串，「⋮」的 <svg> 就没了。
     * 由 card-dom 的 limit=0 那条用例把它按住。
     */
    name: '菜单里的动作拿「⋮」当忙碌态载体（图标被 withBusy 洗掉）',
    file: 'src/shared/session-card.js',
    from: "      target.run(document.createElement('button'), more);",
    to: '      target.run(more, more);',
    test: 'test/card-dom.test.mjs',
  },
  {
    /**
     * 影子按钮被当成了菜单锚点。
     *
     * 它已经脱离文档，`getBoundingClientRect()` 全是 0 —— 「带入」的第二层菜单
     * （仅打开 / 带状态）会弹到视口左上角，而不是贴着用户点的那颗「⋮」。
     * 这类错在单测里看不见（菜单确实弹了），只有量过位置才知道。
     */
    name: '带入的菜单锚点用影子按钮（菜单弹到视口左上角）',
    file: 'src/shared/session-card.js',
    from: "      target.run(document.createElement('button'), more);",
    to: "      target.run(document.createElement('button'), null);",
    test: 'test/card-dom.test.mjs',
  },
  {
    name: '菜单给禁用项也挂监听器（点了还是会执行）',
    file: 'src/shared/menu.js',
    from: '      if (!item.disabled) {',
    to: '      if (true) {',
    test: 'test/card-dom.test.mjs',
  },
  {
    /**
     * 菜单项不画图标。
     *
     * 一行行全是字，扫起来要逐字读；而图标和外面那排按钮同源，形状本身就是
     * "这是哪个动作"的索引。少了它界面不会报错，只是慢了半拍 —— 正是这种
     * "看不出来坏了"的改动需要一条断言守着。
     */
    name: '菜单项不画图标（只能逐字读）',
    file: 'src/shared/menu.js',
    from: '      if (item.icon) {',
    to: '      if (false) {',
    test: 'test/card-dom.test.mjs',
  },
  {
    /**
     * Esc 不截断传播。
     *
     * 菜单关掉的同时，页面自己的 Esc（关快照视图 / 关登录菜单）也跟着跑 ——
     * 用户按一次，界面退两层，而且先关掉的是他根本没在看的那个。
     */
    name: '菜单的 Esc 不截断传播（一下退两层）',
    file: 'src/shared/menu.js',
    from: '        if (e.stopPropagation) e.stopPropagation();',
    to: '        void 0;',
    test: 'test/bring.test.mjs',
  },
  {
    /**
     * 尾巴不定位。
     *
     * 菜单浮在一层压暗的遮罩上，唯一说得清"它是从哪颗按钮长出来的"就是这颗尾巴。
     * 不定位时它躺在视口左上角（fixed 的默认位置），界面照样能用，只是指向全错。
     */
    name: '菜单的尾巴不定位（跑到视口左上角）',
    file: 'src/shared/menu.js',
    from: '  tail.style.left = `${Math.round(left + cx - TAIL / 2)}px`;',
    to: '  void 0;',
    test: 'test/bring.test.mjs',
  },
  {
    name: '菜单翻到上方时尾巴不跟着换边（指着反方向）',
    file: 'src/shared/menu.js',
    from: '  if (below) tail.classList.remove(\'is-down\');\n  else tail.classList.add(\'is-down\');',
    to: "  tail.classList.remove('is-down');",
    test: 'test/bring.test.mjs',
  },

  /* ---- 复制容器 / 快照 ---- */
  {
    /**
     * 复制容器不带快照。
     *
     * 卡片上的提示写着「复制容器，连同它名下的快照」，代码却只复制配置 ——
     * 用户打开副本看到一条快照都没有，只能把每个号重新登一遍。
     */
    name: '复制容器不带快照（副本一打开一条都没有）',
    file: 'src/background/app.js',
    from: '      const snaps = await copySnapshotsFor(src.id, created.id);',
    to: '      const snaps = { copied: 0, failed: 0, locked: false };',
    test: 'test/sessions.test.mjs',
  },
  {
    /**
     * 复制出来的快照还挂在源容器名下。
     *
     * owner 是容器 id，写成 `src.owner || to` 时源永远有 owner，于是副本
     * 挂在老容器下：新容器里一条都看不到，老容器里凭空多出几条同名快照。
     */
    name: '复制出来的快照还挂在源容器名下（新容器里一条都看不到）',
    file: 'src/background/vault.js',
    from: "      owner: to || src.owner || '',",
    to: "      owner: src.owner || to || '',",
    test: 'test/sessions.test.mjs',
  },

  /* ---- 自动标签分组 ---- */
  {
    name: '关掉自动分组时不拆组（开关看着关了，组还在）',
    file: 'src/background/app.js',
    from: '          else await ungroupAll();',
    to: '          else void 0;',
    test: 'test/sessions.test.mjs',
  },
  {
    name: '自动分组又圈上默认容器的标签页',
    file: 'src/background/app.js',
    from: '    return !!session && session.mode === \'isolated\' && session.id !== NORMAL_SESSION_ID;',
    to: '    return !!session && session.id !== NORMAL_SESSION_ID;',
    test: 'test/sessions.test.mjs',
  },

  /* ---- 快照归属（取代了「锁住快照」） ---- */
  {
    name: '列表不按容器过滤（别人的快照也列出来）',
    file: 'src/background/app.js',
    from: '    const list = await vault.list(domain, { owner: session.id });\n    const pol = await readPolicy(domain);',
    to: '    const list = await vault.list(domain);\n    const pol = await readPolicy(domain);',
    test: 'test/ownership.test.mjs',
  },
  {
    name: '恢复快照时不校验归属（能灌走别人的登录态）',
    file: 'src/background/app.js',
    from: '    const payload = await vault.open(domain, id, { owner: session.id });',
    to: '    const payload = await vault.open(domain, id);',
    test: 'test/ownership.test.mjs',
  },
  {
    name: '数据层不校验归属（读改删全都放行）',
    file: 'src/background/vault.js',
    from: "  if (!owner) return;\n  if ((entry.owner || '') !== owner) throw new Error(t('err.snapNotOwned'));",
    to: '  if (!owner) return;',
    test: 'test/ownership.test.mjs',
  },
  {
    name: '删除容器时留下它的快照（再也看不到，白占空间）',
    file: 'src/background/app.js',
    from: '    const snapshots = await vault.removeByOwner(session.id);',
    to: '    const snapshots = 0;',
    test: 'test/ownership.test.mjs',
  },
  {
    name: '老数据不收编（老快照全部隐身）',
    file: 'src/background/app.js',
    from: '      await vault.adoptOrphans(NORMAL_SESSION_ID);',
    to: '      void 0;',
    test: 'test/ownership.test.mjs',
  },
  {
    name: '默认容器也能打开「自动快照」（开关在普通面板里装样子）',
    file: 'src/background/app.js',
    from: "          if (!isIsolated(session)) throw new Error(t('err.autoSnapIsolatedOnly'));",
    to: '          void 0;',
    test: 'test/autosnapshot.test.mjs',
  },
  {
    name: '保存快照前不确认指针归属（陈旧指针直接拿去 update，报「不属于当前容器」）',
    file: 'src/background/app.js',
    from: '    const mine = await vault.list(domain, { owner: session.id });\n    if (mine.some((p) => p.id === id)) return id;',
    to: '    if (id) return id;',
    test: 'test/ownership.test.mjs',
  },
  {
    name: '升级时不清陈旧指针（自定义容器永远存不出自己的快照）',
    file: 'src/background/sessions.js',
    from: '  async function prunePointers(keep) {\n    const list = await ensure();',
    to: '  async function prunePointers(keep) {\n    const list = await ensure();\n    if (list) return 0;',
    test: 'test/ownership.test.mjs',
  },
  {
    name: '手动登出后不留禁令（下一跳又把号灌回来）',
    file: 'src/background/app.js',
    from: "    if (reason !== 'logout' && reason !== 'switch' && reason !== 'manual') return;",
    to: '    return;',
    test: 'test/autosnapshot.test.mjs',
  },
  {
    name: '自动快照无视登出禁令（登出看着像没生效）',
    file: 'src/background/app.js',
    from: '    // 手动登出后的禁令优先于一切自动加载：登出就是登出，别下一跳又灌回来\n    if (sessions.noAutoLoadFor(session, domain)) return;',
    to: '    void 0;',
    test: 'test/autosnapshot.test.mjs',
  },

  /* ---- 界面层：两步确认按钮、临近 Tab、UA 覆盖 ---- */
  {
    name: '待确认态没有可见文案（只剩图标变红，等于"点了没反应"）',
    file: 'src/shared/icons.js',
    from: "    btn.setAttribute('data-armed', t('action.armed', { label }));",
    to: '',
    test: 'test/actions.test.mjs',
  },
  {
    name: '两步确认按钮不把事件传下去（删除快照点了没反应）',
    file: 'src/shared/icons.js',
    from: '      await onClick(event);',
    to: '      await onClick();',
    test: 'test/actions.test.mjs',
  },
  {
    name: '「临近 Tab」不生效（新标签页还是跳到标签栏末尾）',
    file: 'src/background/app.js',
    from: '    return { windowId: anchor.windowId, index: anchor.index + 1 };',
    to: '      return null;',
    test: 'test/actions.test.mjs',
  },
  {
    name: '没有 tabId 时不再退回活动标签页（右键菜单 / 快捷键开的页跑到末尾）',
    file: 'src/background/app.js',
    from: '      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });\n      if (active && Number.isFinite(active.index) && active.windowId) return active;',
    to: '      const [active] = [];\n      if (active && Number.isFinite(active.index) && active.windowId) return active;',
    test: 'test/actions.test.mjs',
  },
  {
    name: '点容器卡片开标签页时丢掉锚点（默认容器里临近 Tab 失效）',
    file: 'src/background/app.js',
    from: `    const near = await nearTabAnchor(tabId);
    await openInSession(session, 'about:blank', { active: true, near });`,
    to: "    await openInSession(session, 'about:blank', { active: true });",
    test: 'test/actions.test.mjs',
  },
  {
    name: '不接管浏览器自己开的标签页（Cmd+T / ⌘ 点链接还是落在末尾）',
    file: 'src/background/app.js',
    from: '      enqueue(() => repositionNewTab(tab));',
    to: '      void tab;',
    test: 'test/actions.test.mjs',
  },
  {
    name: '⌘ 点链接时无视 opener，只认活动标签页（贴着错的页开）',
    file: 'src/background/app.js',
    from: '    const anchorId = tab.openerTabId || lastActiveTab.get(tab.windowId) || 0;',
    to: '    const anchorId = lastActiveTab.get(tab.windowId) || 0;',
    test: 'test/actions.test.mjs',
  },
  {
    name: '什么都接管（启动恢复的标签页也被重排）',
    file: 'src/background/app.js',
    from: "    if (!tab.openerTabId && !isNewTabPage) return;",
    to: '    void isNewTabPage;',
    test: 'test/actions.test.mjs',
  },
  {
    name: '锚点钉住时不避让（新标签页钻进钉住区）',
    file: 'src/background/app.js',
    from: `    if (anchor.pinned) {
      // 锚点钉在最左边时，"它右边"其实是钉住区的尾巴 —— 别把普通页插进钉住区
      const pinned = all.filter((t) => t.pinned).length;
      target = Math.max(target, pinned);
    }`,
    to: '    void anchor;',
    test: 'test/actions.test.mjs',
  },
  {
    name: '目标位置在别人的标签组里也硬搬（顺手把新页塞进别人的组）',
    file: 'src/background/app.js',
    from: '    if (neighbour && Number.isFinite(neighbour.groupId) && neighbour.groupId !== -1) return;',
    to: '    void neighbour;',
    test: 'test/actions.test.mjs',
  },
  {
    name: 'UA 覆盖规则不下发（下拉框选了也不改请求头）',
    file: 'src/background/isolation.js',
    from: `    for (const [ua, group] of uaByTab) {`,
    to: `    for (const [ua, group] of []) {`,
    test: 'test/actions.test.mjs',
  },
  {
    name: 'UA 覆盖撒到所有标签页（默认容器也被改）',
    file: 'src/background/app.js',
    from: '      if (ua) out.push({ tabId: t.id, ua, hints: secChHeaders(session.ua) });',
    to: "      if (ua || true) out.push({ tabId: t.id, ua: ua || uaStringFor('chrome-win'), hints: null });",
    test: 'test/actions.test.mjs',
  },
  {
    // 只改 user-agent 不改 sec-ch-ua：服务器把两个头一比就知道"这句 Windows 是编的"，
    // 比完全不改 UA 更容易被识破。
    name: 'Client Hints 不跟着 UA 改（头和 JS 各说各话）',
    file: 'src/background/isolation.js',
    from: '      if (hints && hints.set) {',
    to: '      if (false && hints && hints.set) {',
    test: 'test/actions.test.mjs',
  },
  {
    // 只给自定义容器挂标记：默认容器配了 UA 也不生效 —— 而默认容器恰恰是
    // 用户最常配 UA 的地方（"这个站只认手机"）。
    name: '同步 UA 标记只给自定义容器（默认容器的页面 JS 还是真实身份）',
    file: 'src/background/app.js',
    from: '    const marker = syncMarker(session);\n    if (!marker) return url;',
    to: "    const marker = isIsolated(session) ? syncMarker(session) : '';\n    if (!marker) return url;",
    test: 'test/actions.test.mjs',
  },
  {
    name: '默认容器来领配置时不给 UA（页面 JS 无从得知假身份）',
    file: 'src/background/app.js',
    from: '        const ua = uaStringFor(session && session.ua);\n        if (!isIsolated(session)) return { active: false, ua, cleanup };',
    to: "        const ua = isIsolated(session) ? uaStringFor(session && session.ua) : '';\n        if (!isIsolated(session)) return { active: false, ua, cleanup };",
    test: 'test/actions.test.mjs',
  },
  {
    // 页面里只改 userAgent、不改 platform / userAgentData：指纹自相矛盾。
    name: 'ua-shim 不覆盖 userAgentData（UA 说 Windows，Client Hints 说 macOS）',
    file: 'src/content/ua-shim.js',
    from: "  override('userAgentData', pick((p) => uaData(p)));",
    to: "  override('userAgentData', () => NATIVE);",
    test: 'test/ua.test.mjs',
  },
  {
    name: 'ua-shim 对 Safari 身份也留着 userAgentData（真 Safari 根本没有这个 API）',
    file: 'src/content/ua-shim.js',
    from: '    if (!p || !p.chromium) return undefined;',
    to: '    if (!p) return undefined;',
    test: 'test/ua.test.mjs',
  },
  {
    // 扩展打开标签页时，UA 走的是 URL 标记这条同步路；断了就只剩异步，
    // `<head>` 里的同步判断已经跑完，假身份等于没用。
    name: 'ua-shim 不读同步提示（首次导航的假身份失效）',
    file: 'src/content/ua-shim.js',
    from: '  if (typeof window.__crisploginUaHint === \'string\' && window.__crisploginUaHint) {',
    to: '  if (false) {',
    test: 'test/ua.test.mjs',
  },
  {
    name: 'ua-shim 不接异步消息（用户自己开的标签页永远是真实 UA）',
    file: 'src/content/ua-shim.js',
    from: "    if (!data || typeof data !== 'object' || data.__crisplogin !== 'ua') return;",
    to: '    if (true) return;',
    test: 'test/ua.test.mjs',
  },
  {
    // 脏主题名不会报错，只会让 `[data-theme="dark"]` 那整段选择器一起落空 ——
    // 页面变成"变量没定义"的半透明状态，比不换主题还难看，而且没人会往主题上想。
    name: '主题不夹脏值（data-theme 变成乱码，整套深色选择器一起失效）',
    file: 'src/background/app.js',
    from: `    next.theme = ['auto', 'light', 'dark'].includes(next.theme) ? next.theme : 'auto';`,
    to: '    void 0;',
    test: 'test/theme.test.mjs',
  },
  {
    name: 'theme.js 不校验 storage 里的主题（脏值盖掉已经画好的颜色）',
    file: 'src/shared/theme.js',
    from: `        var t = res && res.settings && res.settings.theme;
        if (MODES.indexOf(t) < 0) return;
        remember(t);
        paint(t);`,
    to: `        var t = res && res.settings && res.settings.theme;
        remember(t);
        paint(t);`,
    test: 'test/theme.test.mjs',
  },

  /* ---- 容器级代理 ---- */
  {
    name: '切标签页不重算出口（切过去了，请求还从上一个容器的代理出去）',
    file: 'src/background/app.js',
    from: '      enqueue(() => syncProxyForActiveTab(info && info.windowId));',
    to: '      void info;',
    test: 'test/proxy.test.mjs',
  },
  {
    name: '删容器后不重算出口（Chrome 里留着已删容器的代理）',
    file: 'src/background/app.js',
    from: `    const removed = await sessions.remove(session.id);
    // 容器没了，它那条出口也该跟着失效：活动标签页可能刚刚落到默认容器上。
    await syncProxyForActiveTab();`,
    to: `    const removed = await sessions.remove(session.id);`,
    test: 'test/proxy.test.mjs',
  },
  {
    // 删条目时把"Chrome 里是什么"的记账一起清掉，随后的 apply(null) 会被
    // "key 没变"跳过 —— Chrome 里留着一条指向已删代理的配置，用户以为在直连。
    name: '删代理时连 appliedKey 一起清空（配置撤不掉，请求还在走那个出口）',
    file: 'src/background/proxy.js',
    from: `    if (appliedProxyId === key) {
      appliedProxyId = '';
      remember();
    }`,
    to: `    if (appliedProxyId === key) {
      appliedProxyId = '';
      appliedKey = '';
      remember();
    }`,
    test: 'test/proxy.test.mjs',
  },
  {
    // 冻结的三个前提，各来一条：只有"出口不一样、且不是当前容器"才该断。
    // "不是当前容器"没有独立判断 —— 活动容器的出口就是 activeExit，出口比较已经排除了它。
    name: '冻结不看出口是否相同（共用同一条代理的容器也断网）',
    file: 'src/background/app.js',
    from: '      if (exit === activeExit) continue;',
    to: '      if (false) continue;',
    test: 'test/proxy.test.mjs',
  },
  {
    // "别断自己"不单独列：活动容器的出口就是 activeExit，出口比较已经把它排除了。
    // 加一条独立判断只会让两个不变量看起来都在守，实际只有一条在起作用。
    name: '冻结忽略「全冻结」档（没配代理的容器永远不断）',
    file: 'src/background/app.js',
    from: '      if (!exit && settings.freezeInactive !== true) continue;',
    to: '      if (!exit) continue;',
    test: 'test/proxy.test.mjs',
  },
  {
    name: '冻结忽略「全冻结」档（没配代理的容器一律断网）',
    file: 'src/background/app.js',
    from: '      if (!exit && settings.freezeInactive !== true) continue;',
    to: '      if (false) continue;',
    test: 'test/proxy.test.mjs',
  },
  {
    name: '换出口不重算冻结（切过去了，旧容器还在用新出口）',
    file: 'src/background/app.js',
    from: `  async function applyExitForSessionInner(session) {
    // 这里**显式**把 session 传下去，不去问"谁是活动标签页"：
    // 切容器常常是切窗口，\`lastFocusedWindow\` 要晚一拍才跟上，
    // 问回来的可能还是上一个容器 —— 那就会把"离开的那一边"算成"正在用的那一边"。
    await syncNetworkFreeze({ keepPrevious: true, activeSession: session });
    const result = await applyProxyForSession(session);
    await syncNetworkFreeze({ activeSession: session });
    return result;
  }`,
    to: `  async function applyExitForSessionInner(session) {
    return applyProxyForSession(session);
  }`,
    test: 'test/proxy.test.mjs',
  },
  {
    name: '先换出口再断网（换完到规则生效之间留一个串的窗口）',
    file: 'src/background/app.js',
    from: `    await syncNetworkFreeze({ keepPrevious: true, activeSession: session });
    const result = await applyProxyForSession(session);`,
    to: `    const result = await applyProxyForSession(session);
    await syncNetworkFreeze({ keepPrevious: true, activeSession: session });`,
    test: 'test/proxy.test.mjs',
  },
  {
    name: '过渡态不并集（进来的容器被提前放开，从旧出口出去）',
    file: 'src/background/app.js',
    from: '    if (keepPrevious) freezeOverride = ids;',
    to: '    if (false) freezeOverride = ids;',
    test: 'test/proxy.test.mjs',
  },
  {
    name: '换出口不串行（两条路径交错，并集被另一条清掉）',
    file: 'src/background/app.js',
    from: '    const run = exitChain.then(() => applyExitForSessionInner(session));',
    to: '    const run = applyExitForSessionInner(session);',
    test: 'test/proxy.test.mjs',
  },
  {
    name: '关掉「离开时冻结」不撤规则（以为松开了，其实还在断）',
    file: 'src/background/app.js',
    from: `        if (
          next.proxyFreeze !== before.proxyFreeze ||
          next.freezeInactive !== before.freezeInactive
        ) {
          await syncNetworkFreeze();
        }`,
    to: `        if (false) {
          await syncNetworkFreeze();
        }`,
    test: 'test/proxy.test.mjs',
  },
  {
    name: '冻结规则不带 tabIds（变成全浏览器断网）',
    file: 'src/background/isolation.js',
    from: '        condition: { tabIds: [...new Set(blocked)], resourceTypes: ruleResources() },',
    to: '        condition: { resourceTypes: ruleResources() },',
    test: 'test/proxy.test.mjs',
  },
  {
    // 列表里少给地址 / 端口，设置页点「编辑」时那几个框就是空的：
    // 用户以为在改名，保存时不是报错就是把整条改坏。
    name: '代理列表不给 host（点编辑时地址框是空的）',
    file: 'src/background/app.js',
    from: '        host: p.host,\n        port: p.port,',
    to: '        port: p.port,',
    test: 'test/proxy.test.mjs',
  },
  {
    // MV3 的 service worker 几十秒就被回收。不把"写过什么"从 session storage 取回来，
    // 每次醒来第一次同步都会对着同一份配置再 set 一遍 —— 连接被打断，界面还会先说错。
    name: 'service worker 醒来后忘记写过什么（每次唤醒都重写代理，打断连接）',
    file: 'src/background/proxy.js',
    from: `    // 先把上次的记账取回来，否则 service worker 每次醒来都会重写一遍同一份配置
    await restore();
    const key = proxy ? proxyKey(proxy) : '';`,
    to: "    const key = proxy ? proxyKey(proxy) : '';",
    test: 'test/proxy.test.mjs',
  },
  {
    name: '取状态时不重新问 Chrome（被别的扩展抢走了还说「生效中」）',
    file: 'src/background/proxy.js',
    from: `  async function refresh() {
    await restore();
    levelOfControl = await readControl();`,
    to: `  async function refresh() {
    await restore();`,
    test: 'test/proxy.test.mjs',
  },
  {
    // 密码不下发到界面，编辑时那个框永远是空的。把空值当"清空"，用户改个
    // 名字就把认证洗掉了 —— 代理立刻 407，而且界面上什么都看不出来。
    name: '编辑时把空密码当成清空（改个名字就把认证洗掉）',
    file: 'src/background/proxy.js',
    from: "    if (idx >= 0 && base.password && !String(input.password ?? '').trim()) {",
    to: '    if (false) {',
    test: 'test/proxy.test.mjs',
  },
  {
    name: '代理认证不判断 isProxy（把站点自己的 401 也接掉，登录框再也不弹）',
    file: 'src/background/app.js',
    from: '        if (!details || !details.isProxy || !details.challenger) {',
    to: '        if (!details || !details.challenger) {',
    test: 'test/proxy.test.mjs',
  },
  {
    name: '出口代理不看容器（所有容器共用一个出口）',
    file: 'src/background/app.js',
    from: `    const session = await activeSessionForWindow(windowId);
    return applyExitForSession(session);`,
    to: `    void windowId;
    return applyExitForSession(await defaultSession());`,
    test: 'test/proxy.test.mjs',
  },

  {
    // 默认容器从「普通容器」改名成「容器0」，存量库里存的是旧名。
    // 不迁移的话老用户永远看到旧名字，而且新装的用户看到的又是新名字 —— 两种界面对不上。
    name: '默认容器不从旧名迁移（存量库一直显示「普通容器」）',
    file: 'src/background/sessions.js',
    from: '    if (normal && isAutoNormalName(normal.name)) {',
    to: '    if (false) {',
    test: 'test/sessions.test.mjs',
  },
  {
    name: '迁移时连用户改过的名字也一起改（把「我的主号」变成「容器0」）',
    file: 'src/background/sessions.js',
    from: '    if (normal && isAutoNormalName(normal.name)) {',
    to: '    if (normal) {',
    test: 'test/sessions.test.mjs',
  },
  {
    // 换界面语言之后，默认容器名还停在上一门语言里 —— 周围全英文，中间一句「容器0」。
    // 只按**当前**语言认自动名就会这样：库里存的那份是上一门语言写的。
    name: '只认当前语言的默认名（换语言后「容器0」永远不变成 Container 0）',
    file: 'src/background/naming.js',
    from: "const AUTO_NORMAL_NAMES = new Set(tAll('name.containerZero').filter(Boolean));",
    to: "const AUTO_NORMAL_NAMES = new Set([tIn('en', 'name.containerZero')]);",
    test: 'test/sessions.test.mjs',
  },

  /* ---- 「带入」：仅打开 / 带状态 ---- */
  {
    // 「带状态」退化成「仅打开」：页面照样开出来，只是登录态没搬过去 ——
    // 界面上看不出差别，用户会以为"点了带状态，结果还是没登录"。
    name: '「带状态」不搬状态（退化成仅打开）',
    file: 'src/background/app.js',
    from: '        if (msg.carryState) {\n          // PRO：',
    to: '        if (false) {\n          // PRO：',
    test: 'test/bring.test.mjs',
  },
  {
    // 目标容器本来就开着这个域时，applyPayloadToSession 只"就地重开"已有的标签页。
    // 少了这一页，「带入」就变成了"顺手搬个状态"，用户点的那一页根本没打开。
    name: '「带入 + 带状态」不额外开一页（只搬状态）',
    file: 'src/background/app.js',
    from: '    if (url && frozen.length) {',
    to: '    if (false) {',
    test: 'test/bring.test.mjs',
  },
  {
    // 源容器搞反：从目标容器采集，等于把目标自己的（空）状态灌回去，
    // 表现是"点完带状态，号还是没过去"。
    name: '「带状态」从目标容器采集（搬了个空）',
    file: 'src/background/app.js',
    from: '    const { origins, cookieList } = await capturePayload(domain, { sessionId: from.id });',
    to: '    const { origins, cookieList } = await capturePayload(domain, { sessionId: to.id });',
    test: 'test/bring.test.mjs',
  },
  {
    // 假定"一定有当前容器"：页面不在任何容器里时，菜单照样列出「带上 … 状态打开」，
    // 点下去后台抛「找不到当前容器」，用户看到的是一条红 toast —— 而不是菜单里少一项。
    name: '没有当前容器时仍给出「带上…状态」',
    file: 'src/shared/bring.js',
    from: '  const source = from && from.id !== session.id ? from : null;',
    to: '  const source = from || session;',
    test: 'test/bring.test.mjs',
  },

  /* ---- PAC / Clash 导入 ---- */
  {
    // PAC 走 fixed_servers：Chrome 直接回 "Invalid value"，agent 记成"没设上"，
    // 界面上看着像保存失败 —— 而用户真正要的"按脚本分流"一点都没发生。
    name: 'PAC 被写成 fixed_servers（Chrome 报 Invalid value）',
    file: 'src/shared/proxy.js',
    from: `  if (p.kind === 'pac') {
    return {
      mode: 'pac_script',
      pacScript: p.pacMode === 'local' ? { data: p.pacData } : { url: p.pacUrl },
    };
  }
`,
    to: '',
    test: 'test/proxy.test.mjs',
  },
  {
    // 脚本文本不随条目下发，编辑时送的是空串。把它当"清空"处理，改个名字
    // 就会报「本地 PAC 要先选一个 .pac 文件」—— 用户以为改坏了。
    name: '编辑 PAC 时把空脚本当成清空（改个名字就把脚本洗掉）',
    file: 'src/background/proxy.js',
    from: '      if (mode === \'local\' && !String(input.pacData ?? \'\').trim()) patch.pacData = base.pacData;',
    to: '      if (mode === \'url\') patch.pacData = base.pacData;',
    test: 'test/proxy.test.mjs',
  },
  {
    // SS / VMess / Trojan 这类节点 chrome.proxy 根本不会说。当成"能用"导进来，
    // 用户选完、保存、IP 没变，界面上一切正常 —— 最难查的那一类。
    name: 'Clash 把 Chrome 拨不了的协议也当成能用',
    file: 'src/shared/clash.js',
    from: '    if (!scheme) {',
    to: '    if (false) {',
    test: 'test/clash.test.mjs',
  },
  {
    // rules 有几千行，和 `- DOMAIN-SUFFIX,x,PROXY` 长得一模一样。不按缩进收口
    // （一路读到底），就会读出几十个假节点，真正的那几个反而排到最后。
    name: 'Clash 的列表读到 rules 也不停（假节点）',
    file: 'src/shared/clash.js',
    from: '    if (!/^\\s/.test(raw)) break;',
    to: '    if (false) break;',
    test: 'test/clash.test.mjs',
  },

  /*
   * 故意不覆盖：maybeAutoSwitch 里那个 8 秒防抖。
   *
   * 正常情况下挡住重复切号的是 shouldAutoSwitch 对"当前容器用的哪条"的判断，
   * 防抖只在 restoreDomain **抛异常**（口令锁着、档案损坏）时才有区别 ——
   * 那种情况下一次导航里什么都观察不到，写了断言也是空跑。
   * 与其造一个假场景把它"测绿"，不如在这里说清楚它没有断言守着。
   */

  /*
   * 故意不覆盖：换出口时**显式**传目标容器（`syncNetworkFreeze({activeSession})`）。
   *
   * 它防的是"切容器 = 切窗口，`lastFocusedWindow` 晚一拍"：不传的话，
   * 换出口那一刻问回来的可能还是上一个容器，"该断的"和"不该断的"正好算反。
   * 但假环境里窗口焦点是同步切的 —— 而且 `exitChain` 串行之后，第一次同步已经排在
   * 焦点落定之后，把这条改成"去问 Chrome"，proxy.test.mjs 依然全绿（实测过）。
   * 真机上才分得开，所以只能靠场景 G 的冒烟观察，不在这里造一个恒绿的断言。
   */

  /* ---- 徽标文字 / 容器颜色 ---- */
  {
    // 取前 3 个字符时 `Container 0 / 1 / 2` 全是 `CON` —— 切了容器徽标不变，
    // 用户根本不知道自己在哪个容器里。这是这一组里最要命的一条。
    name: '徽标只取首字母（Container 0/1/2 全显示 C）',
    file: 'src/background/naming.js',
    from: "  const digits = m && head ? m[2] : '';",
    to: "  const digits = '';",
    test: 'test/naming.test.mjs',
  },
  {
    name: '徽标按码点截断（emoji / 组合符号被切成半个字）',
    file: 'src/background/naming.js',
    from: '  return graphemes(first + digits)',
    to: '  return Array.from(first + digits)',
    test: 'test/naming.test.mjs',
  },
  {
    // 徽标底色写死：三个容器一个色，颜色这条线索就没了
    name: '徽标底色不跟容器颜色（所有容器同一个色）',
    file: 'src/background/app.js',
    from: "      const hex = (session && GROUP_HEX[session.color]) || '#5F6368';",
    to: "      const hex = '#4f46e5';",
    test: 'test/sessions.test.mjs',
  },
  {
    // 哈希分色：8 个色、4 个容器就过半会撞，撞了就分不出谁是谁
    name: '新容器按 id 哈希分色（撞色）',
    file: 'src/background/sessions.js',
    from: '      color: nextColor(list.map((s) => s.color)),',
    to: '      color: groupColor(uid()),',
    test: 'test/sessions.test.mjs',
  },
  {
    name: '改色不刷已经开着的标签组（卡片变了、组还是旧色）',
    file: 'src/background/app.js',
    from: '    for (const groupId of sessions.allGroups(updated)) {\n      try {\n        if (chrome.tabGroups && chrome.tabGroups.update) {\n          await chrome.tabGroups.update(groupId, { color: updated.color });',
    to: '    for (const groupId of []) {\n      try {\n        if (chrome.tabGroups && chrome.tabGroups.update) {\n          await chrome.tabGroups.update(groupId, { color: updated.color });',
    test: 'test/sessions.test.mjs',
  },
  {
    // 不收口的话，怪色名会一路存进库，然后在 tabGroups.update 那里抛 ——
    // 错误发生在另一处、另一个时机，很难联想到是这里放进去的
    name: '改色不校验色名（怪值存进库，标签组那边才炸）',
    file: 'src/background/sessions.js',
    from: '      if (!isGroupColor(patch.color)) throw new Error(t(\'err.badColor\'));',
    to: '      void 0;',
    test: 'test/sessions.test.mjs',
  },
  {
    name: '卡片圆点不用容器颜色（八种容器一个灰点）',
    file: 'src/shared/session-card.js',
    from: '    dot.style.background = hex;',
    to: "    dot.style.background = '';",
    test: 'test/card-dom.test.mjs',
  },
  {
    name: '菜单开着时不标出"在动哪一行"（卡片不描边）',
    file: 'src/shared/session-card.js',
    from: "      card.classList.add('menu-open');",
    to: '      void 0;',
    test: 'test/card-dom.test.mjs',
  },
  {
    name: '菜单关掉后不摘高亮（卡片永久亮着，像被选中）',
    file: 'src/shared/session-card.js',
    from: "        card.classList.remove('menu-open');",
    to: '        void 0;',
    test: 'test/card-dom.test.mjs',
  },
  {
    name: '「选择快照站点」不标「›」（点下去突然弹第二层）',
    file: 'src/shared/session-card.js',
    from: `      label: t('sess.pickSites'),
      submenu: true,`,
    to: `      label: t('sess.pickSites'),`,
    test: 'test/card-dom.test.mjs',
  },
  {
    name: '免费档快照额度写宽（第 4 条也放行）',
    file: 'src/background/license.js',
    /* 额度已经改成打包期注入，锚点落在**兜底值**上：直接跑源码时占位符不存在，
       走的就是这个 3 —— 测试也是这么跑的，改宽它就该红。 */
    from: '  ? Number(__CG_FREE_MAX_SNAPSHOTS__) : 3;',
    to: '  ? Number(__CG_FREE_MAX_SNAPSHOTS__) : 4;',
    test: 'test/limits.test.mjs',
  },
  {
    name: '容器额度不扣默认容器（免费档能建两个自定义容器）',
    file: 'src/background/app.js',
    from: '    const custom = list.filter((s) => s.id !== NORMAL_SESSION_ID).length;',
    to: '    const custom = 0;',
    test: 'test/limits.test.mjs',
  },
  {
    name: '「清空 UA」也要 PRO（降级用户关不掉自己身上亮着的开关）',
    file: 'src/background/app.js',
    from: '        const ua = normalizeUaId(msg.ua);\n        if (ua) await requirePro();',
    to: '        const ua = normalizeUaId(msg.ua);\n        await requirePro();',
    test: 'test/limits.test.mjs',
  },
  {
    name: '「带上当前状态」不拦 PRO（付费能力白送）',
    file: 'src/background/app.js',
    from: '          await requirePro();\n          const domain = registrableDomain(hostOf(url));',
    to: '          const domain = registrableDomain(hostOf(url));',
    test: 'test/limits.test.mjs',
  },
  {
    name: '备份信封不校验指纹（别的工具做的文件也往下解）',
    file: 'src/shared/backup.js',
    from: '  if (envelope.format !== BACKUP_FORMAT || envelope.fp !== BACKUP_FP) {',
    to: '  if (envelope.format !== BACKUP_FORMAT) {',
    test: 'test/backup.test.mjs',
  },
  {
    name: '派生密钥的盐里不混指纹（照抄代码就能用同一句口令解开）',
    file: 'src/shared/backup.js',
    from: '    { name: \'PBKDF2\', salt: saltedFp(salt), iterations, hash: \'SHA-256\' },',
    to: '    { name: \'PBKDF2\', salt, iterations, hash: \'SHA-256\' },',
    test: 'test/backup.test.mjs',
  },
  {
    name: '备份口令不设下限（一个字符也能锁住全部登录态）',
    file: 'src/shared/backup.js',
    from: "  if (pass.length < BACKUP_MIN_PASS) throw new BackupError('passShort');",
    to: '  void pass;',
    test: 'test/backup.test.mjs',
  },
  {
    name: '导出时口令太短不翻译（中文界面上弹出一句 passShort）',
    file: 'src/background/app.js',
    from: `        try {
          return { file: await encryptBundle(bundle, msg.password), counts: bundle.counts };
        } catch (e) {
          // 口令太短也走同一张表：不然 toast 上写的是 \`passShort\`
          if (e instanceof BackupError) throw backupErrorText(e);
          throw e;
        }`,
    to: '        return { file: await encryptBundle(bundle, msg.password), counts: bundle.counts };',
    test: 'test/backup.test.mjs',
  },
  {
    name: '口令太短的 code 不查词典（表里少一行，界面照抄 passShort）',
    file: 'src/background/app.js',
    from: "      passShort: t('bk.passShort'),",
    to: "      passShort: 'passShort',",
    test: 'test/backup.test.mjs',
  },
  {
    name: '导入结果把 merge 的原始对象回给界面（toast 里出现 [object Object]）',
    file: 'src/background/app.js',
    from: `      proxies: (Number(mergedProxies && mergedProxies.added) || 0)
        + (Number(mergedProxies && mergedProxies.updated) || 0),`,
    to: '      proxies: mergedProxies,',
    test: 'test/backup.test.mjs',
  },
  {
    name: '复制快照不占额度（免费档点两下「复制」就超过 3 条）',
    file: 'src/background/app.js',
    from: '    await assertCanAddSnapshot(domain, { id: sessionId || NORMAL_SESSION_ID });',
    to: '    void sessionId;',
    test: 'test/limits.test.mjs',
  },
  {
    name: '切号不记次数（评价提示永远等不到第 3 次）',
    file: 'src/background/app.js',
    from: `    const rv = await readReview();
    await noteAha({ switches: (Number(rv.switches) || 0) + 1 }).catch(() => {});`,
    to: '    void readReview;',
    test: 'test/review.test.mjs',
  },
  {
    name: '「选择快照站点」不标 PRO（用户点下去才知道要钱）',
    file: 'src/shared/session-card.js',
    from: `      submenu: true,
      // 这一项点进去才要 PRO（列表本身照常显示）
      pro: true,`,
    to: `      submenu: true,`,
    test: 'test/card-dom.test.mjs',
  },
  {
    name: '菜单不画 PRO 角标（item.pro 被忽略）',
    file: 'src/shared/menu.js',
    from: '      if (item.pro) label.appendChild(proTag());',
    to: '      if (false) label.appendChild(proTag());',
    test: 'test/card-dom.test.mjs',
  },
  {
    name: '「我去激活」不认 section（打开设置页停在页首）',
    file: 'src/background/app.js',
    from: "        const section = String(msg.section || '').replace(/[^a-z-]/g, '');",
    to: "        const section = '';",
    test: 'test/limits.test.mjs',
  },
  {
    name: '提示条不画动作按钮（PRO 那句后面没有出口）',
    file: 'src/shared/toast.js',
    from: '    if (action && action.label) {',
    to: '    if (false) {',
    test: 'test/toast.test.mjs',
  },
  {
    name: '提示条的动作按钮累加监听器（第 3 次提示会执行前两次的动作）',
    file: 'src/shared/toast.js',
    from: '      actBtn.onclick = () => {',
    to: '      actBtn.addEventListener = actBtn.addEventListener || (() => {});\n      actBtn.addEventListener(\'click\', () => {',
    test: 'test/toast.test.mjs',
  },
  {
    name: '页脚链接不过滤空地址（画出一个点了没反应的按钮）',
    file: 'src/shared/links.js',
    from: '    if (url) out.push({ id: slot.id, key: slot.key, url });',
    to: '    out.push({ id: slot.id, key: slot.key, url });',
    test: 'test/links.test.mjs',
  },
  {
    name: '页脚链接不校验协议（接受 javascript: 之类的地址）',
    file: 'src/shared/links.js',
    from: '  return USABLE.test(text) ? text : \'\';',
    to: '  return text;',
    test: 'test/links.test.mjs',
  },
  {
    name: '统计不看 enabled 开关（没配也往外发请求）',
    file: 'src/shared/analytics.js',
    from: "  const usable = () => cfg.enabled\n    && !!cfg.id && !!cfg.secret\n    && typeof fetch === 'function';",
    to: "  const usable = () => true;",
    test: 'test/analytics.test.mjs',
  },
  {
    name: '统计不查白名单（界面轮询的读接口被灌进报表）',
    file: 'src/shared/analytics.js',
    from: '    if (!usable() || !TRACKED.has(action)) return;',
    to: '    if (!usable()) return;',
    test: 'test/analytics.test.mjs',
  },
  {
    name: '统计的 client_id 不落盘（每次唤醒都是新用户）',
    file: 'src/shared/analytics.js',
    from: '        await chromeApi.storage.local.set({ [CLIENT_ID_KEY]: clientId });',
    to: '        void 0;',
    test: 'test/analytics.test.mjs',
  },
  {
    name: '统计请求带凭据（cookie 跟着出本机）',
    file: 'src/shared/analytics.js',
    from: "        credentials: 'omit',",
    to: "        credentials: 'include',",
    test: 'test/analytics.test.mjs',
  },

  /* ---- 单条快照的导出 / 导入 ---- */
  {
    /**
     * 导入的域不登记进 `domains` 索引。
     *
     * 数据确实进了库，但设置页的列表是**按索引遍历**的（`allProfiles()`），
     * 于是用户在界面上一条都看不到 —— 对他来说就是"导入失败了"，
     * 而库里的数据又占着空间、还能被再导一次。
     */
    name: '导入的域不登记索引（号在库里，设置页里看不见）',
    file: 'src/background/app.js',
    from: `      await indexDomain(row.domain);
      imported++;`,
    to: '      imported++;',
    test: 'test/snapshot-file.test.mjs',
  },
  {
    /**
     * 覆盖时用错了 id（载荷没写进去，只把计数加了一）。
     *
     * 用户选了「覆盖」，界面上报"覆盖 1 条"，但库里那条还是旧的登录态 ——
     * 下次切过去发现还是旧号，最难查的那种。
     */
    name: '覆盖写到别的 id 上（报覆盖成功，载荷其实没换）',
    file: 'src/background/app.js',
    from: '        await vault.update(row.domain, hit.id, {',
    to: '        await vault.update(row.domain, `${hit.id}-x`, {',
    test: 'test/snapshot-file.test.mjs',
  },
  {
    /**
     * 判重不分容器。
     *
     * 两个容器各有一个「工作号」是两回事。跨容器比会让用户明明选了"追加"，
     * 却被判成重名 —— 而且被"跳过"的偏偏是另一条完全无关的号。
     */
    name: '判重跨容器（两个容器的同名快照被当成重名）',
    file: 'src/background/vault.js',
    from: '      (e) => String(e.label || \'\').trim() === name && (!owner || (e.owner || \'\') === owner)',
    to: '      (e) => String(e.label || \'\').trim() === name',
    test: 'test/snapshot-file.test.mjs',
  },
  {
    /**
     * 整份备份的 `plan` 不再短路：判重阶段直接往下写。
     *
     * 用户还没点「覆盖 / 跳过」，库就已经被改了一半 —— 这时他点取消，
     * 数据也回不去了。判重必须是只读的。
     */
    name: '整份备份的判重阶段就开始写（点取消也回不去）',
    file: 'src/background/app.js',
    from: `        if (msg.plan) {
          const ownerOf = await ownerResolver(data.sessions);`,
    to: `        if (false) {
          const ownerOf = await ownerResolver(data.sessions);`,
    test: 'test/snapshot-file.test.mjs',
  },
  {
    /**
     * 单条导出不要求口令（空口令也照导）。
     *
     * 文件里是这个号的完整登录态，导出一份弱口令 / 空口令的文件等于把
     * cookie 摊在下载目录里 —— 而界面上"导出成功"看起来一切正常。
     */
    name: '单条导出不要求口令（空口令也照导）',
    file: 'src/background/app.js',
    from: '      return { file: await encryptBundle(bundle, password), name: meta.label };',
    to: "      return { file: await encryptBundle(bundle, 'fallback pass'), name: meta.label };",
    test: 'test/snapshot-file.test.mjs',
  },
];

function runTests(dir, testFile) {
  try {
    execFileSync(NODE, ['--test', testFile], { cwd: dir, stdio: 'pipe' });
    return { ok: true };
  } catch (e) {
    return { ok: false, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

function copyProject(dest) {
  /*
   * `lib` 必须一起复制：`src/shared/license.js` 会 `import '../../lib/online-license.js'`，
   * 少了它，任何一条 import 到 app.js 的用例在临时目录里都是
   * `ERR_MODULE_NOT_FOUND` —— 报出来是"基线就是红的"，看着像测试坏了。
   */
  for (const entry of ['src', 'test', 'lib', 'package.json']) {
    const from = path.join(ROOT, entry);
    const to = path.join(dest, entry);
    try {
      // 用系统的 cp，不用 fs.cpSync：沙箱里 cpSync 会被文件系统代理拦掉
      // （要么抛 ENOENT、要么直接把进程 SIGTERM 掉），复制失败会让后面每条
      // 变异体都读不到文件，报出来像是"锚点不存在"。
      execFileSync('cp', ['-R', from, to], { stdio: 'ignore' });
    } catch {
      /* package.json 可能不存在 */
    }
  }
}

let failed = 0;

// 基线：未变异的代码必须全绿
const baseDir = mkdtempSync(path.join(tmpdir(), 'dc-base-'));
copyProject(baseDir);
/*
 * 每个测试文件只跑一次。以前是按变异体逐个跑（同一份文件被跑十几遍），
 * 128 条变异体就是十几分钟的等待，而且报错还重复十几行 —— 真正要看的是
 * "哪个测试文件在干净代码下是红的"。
 */
const checked = new Set();
for (const m of MUTATIONS) {
  if (checked.has(m.test)) continue;
  checked.add(m.test);
  const r = runTests(baseDir, m.test);
  if (!r.ok) {
    console.error(`✗ 基线就是红的：${m.test}`);
    failed++;
  }
}
rmSync(baseDir, { recursive: true, force: true });
console.log(`基线：${checked.size} 个测试文件全部通过\n`);

for (const m of MUTATIONS) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dc-mut-'));
  copyProject(dir);

  const file = path.join(dir, m.file);
  const src = readFileSync(file, 'utf8');
  if (!src.includes(m.from)) {
    console.error(`✗ 锚点不存在，变异体生成失败：${m.name}`);
    console.error(`  期望找到：${m.from}`);
    failed++;
    rmSync(dir, { recursive: true, force: true });
    continue;
  }
  writeFileSync(file, src.replace(m.from, m.to));

  const r = runTests(dir, m.test);
  if (r.ok) {
    console.error(`✗ ${m.name} —— 改坏了测试仍然通过，这条断言在空跑`);
    failed++;
  } else {
    console.log(`✓ ${m.name} —— 测试正确变红`);
  }
  rmSync(dir, { recursive: true, force: true });
}

console.log('');
if (failed) {
  console.error(`变异自检失败：${failed} 项`);
  process.exit(1);
}
console.log('变异自检通过：每个关键修复都有对应的断言在守着');
