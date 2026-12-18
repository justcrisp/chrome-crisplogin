/* ============================================================
   Changelog · single source of truth
   ============================================================

   **Three readers, one dataset, two formats**:
     · Upgrade popup       src/popup/popup.js        (shown once, only when the version changed)
     · Options "Changelog" src/options/options.js
       Both are inside the extension: they cover only the current release, and only
       a digest (`DIGEST_MAX` entries). The full timeline lives on the website, with
       a link at the bottom (`changelogUrl()` in links.js). Putting the whole timeline
       in the options page means scrolling past five releases to find "the one I just
       installed".
     · Website changelog   source/scripts/build-web.mjs (rendered to static HTML at build time)
       The website appends to the timeline: every release is there, all entries are
       listed, deep links work, and search engines can quote full sentences.

   Why not i18n entries: a dictionary row has 51 segments, and adding one key means
   filling all 51 languages, while release notes are naturally late (written at
   release time and frozen afterwards). In the dictionary they would be "missing in
   all 51 languages, or force-translated into 51 languages just to pass tests". Here
   notes are given per language, falling back to English when a language is missing.

   ------------------------------------------------------------------
   Before writing an entry, ask: after installing this version, is any feature
   in the user's hands different?
   ------------------------------------------------------------------
   If not, do not write it. The following are never written (test/changelog.test.mjs
   enforces a blocklist):

     · Licensing and subscriptions: licence codes, activation, expiry, revocation,
       device binding, subscription state. Not even "fixed a licensing issue", which
       is a channel problem, not a product change.
     · Business planning: plan boundaries, pricing changes, channel distribution,
       business targets.
     · Marketing: review prompts, store copy and screenshots, brand renames,
       promotional campaigns.
     · Internal engineering: config unification, build scripts, refactors, tests,
       analytics instrumentation.
     · Commit-message filler: "fixed some issues", "various improvements". They say
       nothing, so delete the entry.

   A good entry: **which feature → what it became → what the user gets**, in one
   sentence, including the feature's own name (spacebar / cinema mode / cross-origin
   iframe / screenshot / screen recording…), so users can search for it and
   generative engines can quote the sentence.

   Use the exact wording from the UI (the characters found in
   `src/shared/i18n-dict.js`), not a paraphrase. Users search for what they see on
   screen. Writing "leaves no history" when the UI says "do not write to history while
   visiting" makes the entry unfindable.

   More than 6 entries for one release means it should be summarised: combine several
   small changes to the same feature into one clear entry. summary says why upgrading
   is worth it; entries say what specifically changed. Do not repeat the same thing in
   both.

   ------------------------------------------------------------------
   Version policy
   ------------------------------------------------------------------
   · version must exactly match [app].version in login.config.toml (the source of
     truth; manifest.json and package.json mirror it). A mismatch does not raise an
     error; it means "installing the new version shows nothing", so
     test/changelog.test.mjs pins it against the config.
   · Releases with no functional change (brand rename, store copy) are not listed at
     all; the timeline skips them.
   · Version numbers that existed but were never released are not listed. Including
     them produces an inversion where an older version follows a newer one (the 4.x
     series in this project is like that).
   · When releasing a new version: prepend one entry and write its summary. This is
     part of the release checklist.
   ============================================================ */
export const FALLBACK_LANG = 'en';

/**
 * 版本记录，**新的在最前面**。
 *
 * 字段：
 *   version  'x.y.z'，与 login.config.toml 的 [app].version 一致
 *   date     'YYYY-MM-DD'，对外发布那天
 *   summary  { 语言: 一句话导语 } —— 弹窗顶部与时间线导语共用
 *   notes    { 语言: 条目数组 | { groups: [{ label, items }] } }
 *
 * 为什么 summary 也按语言给：它和条目一样是给人读的整句。写成单个字符串，
 * 阿拉伯语页面就会在阿语标题下面挂一句英文导语 —— 和「每条都翻译」自相矛盾。
 *
 * notes 的两种写法都支持：分组（新增 / 改进 / 修复）适合一版改了好几块；
 * 纯数组适合只有一两条的小版本，渲染时不出现分组小标题。
 */
export const CHANGELOG = [
  {
    version: '2.1.1',
    date: '2026-11-29',
    summary: {
      en: 'Snapshots stop being something you look at and start being something you use: click one to open that site on that account, move a single account in or out as its own file, and work in a settings page that got quieter and easier to scan.',
      'zh-CN': '快照从「只能看」变成「直接用」：点一下就打开那个站点上的那个账号，单个账号能自己导出导入，设置页也收拾得更安静、更好扫。',
      'zh-TW': '快照從「只能看」變成「直接用」：點一下就開啟那個站點上的那個帳號，單一帳號能自己匯出匯入，設定頁也收拾得更安靜、更好掃。',
    },
    notes: {
      en: {
        groups: [
          {
            label: 'Added',
            items: [
              'A site’s snapshot list is now clickable: clicking an account opens that site inside the container that owns the snapshot and switches to it, so there is no detour through a details view.',
              'A single account’s snapshot can be exported to a file of its own and imported back on its own: right-click an account for «Export this snapshot» and «Import a snapshot», so moving one account no longer means moving the whole setup.',
            ],
          },
          {
            label: 'Improved',
            items: [
              'The settings page went from ten tabs to five groups, and in the popup, the side panel and the settings page the bars, the content and the floating panels now sit at visibly different depths — long explanations fold into one line that opens on click, so more of each list fits on one screen and you no longer have to guess where a setting lives.',
            ],
          },
        ],
      },
      'zh-CN': {
        groups: [
          {
            label: '新增',
            items: [
              '站点下的快照列表现在点一下就能用：直接在那个容器里打开这个站，并切到这条快照，不用先进详情页再找「切换」。',
              '单个账号的快照可以单独导出成一个文件，也能单独导入：右键点那条快照就有「导出这个快照」和「导入快照」，只搬一个账号时不用连整份设置一起搬。',
            ],
          },
          {
            label: '改进',
            items: [
              '设置页的导航从十个 tab 并成五组，popup、侧边栏和设置页里，标题栏、底栏、内容与浮层之间分出了明暗层次，输入框微微凹下去，长说明收成一行、点开才展开 —— 一屏看到的条目更多，找一项设置不用先猜它在哪一组。',
            ],
          },
        ],
      },
      'zh-TW': {
        groups: [
          {
            label: '新增',
            items: [
              '站點下的快照清單現在點一下就能用：直接在那個容器裡開啟這個站，並切到這條快照，不用先進詳情頁再找「切換」。',
              '單一帳號的快照可以單獨匯出成一個檔案，也能單獨匯入：右鍵點那條快照就有「匯出這個快照」和「匯入快照」，只搬一個帳號時不用連整份設定一起搬。',
            ],
          },
          {
            label: '改進',
            items: [
              '設定頁的導覽從十個 tab 併成五組，popup、側邊欄和設定頁裡，標題列、底列、內容與浮層之間分出了明暗層次，輸入框微微凹下去，長說明收成一行、點開才展開 —— 一屏看到的條目更多，找一項設定不用先猜它在哪一組。',
            ],
          },
        ],
      },
    },
  },
  {
    version: '2.1.0',
    date: '2026-11-02',
    summary: {
      en: 'Fixes «Don’t write history while visiting» sending a site’s Back button one step too far, and removes an extra click from the popup and the side panel.',
      'zh-CN': '修掉「访问时不写入历史」会让网页「返回」多退一步的问题，并去掉 popup 与侧边栏里多余的一次点击。',
      'zh-TW': '修掉「造訪時不寫入歷史」會讓網頁「返回」多退一步的問題，並去掉 popup 與側邊欄裡多餘的一次點擊。',
    },
    notes: {
      en: {
        groups: [
          {
            label: 'Fixed',
            items: [
              'With «Don’t write history while visiting» turned on, a site’s own Back button works again: the page you came from stays reachable, so Back goes back one step instead of two.',
              'The popup’s «Sign out» opens its two choices — «Sign out now» and «Save, then sign out» — on the first click.',
            ],
          },
          {
            label: 'Improved',
            items: [
              'The side panel has a settings entry of its own, so container and proxy settings are reachable without going back to the toolbar icon.',
            ],
          },
        ],
      },
      'zh-CN': {
        groups: [
          {
            label: '修复',
            items: [
              '打开「访问时不写入历史」之后，网页自己的「返回」恢复正常：来路那一页会留着，按一次只退一步，不再一次退两格。',
              'popup 里的「登出」第一次点就展开「直接登出」和「保存并登出」两个选项。',
            ],
          },
          {
            label: '改进',
            items: [
              '侧边栏新增设置入口，改容器或改代理不用再绕回工具栏图标。',
            ],
          },
        ],
      },
      'zh-TW': {
        groups: [
          {
            label: '修正',
            items: [
              '開啟「造訪時不寫入歷史」之後，網頁自己的「返回」恢復正常：來路那一頁會留著，按一次只退一步，不再一次退兩格。',
              'popup 裡的「登出」第一次點就展開「直接登出」和「儲存並登出」兩個選項。',
            ],
          },
          {
            label: '改進',
            items: [
              '側邊欄新增設定入口，改容器或改代理不用再繞回工具列圖示。',
            ],
          },
        ],
      },
    },
  },
  {
    version: '2.0.0',
    date: '2026-10-31',
    summary: {
      en: 'The release that made a container a whole identity: snapshots stay inside the container that made them, the entire setup can be encrypted and moved to another computer, and proxies learned PAC and Clash.',
      'zh-CN': '这一版把「一个容器一套身份」补完整：快照留在创建它的容器里，整份设置能加密搬走，代理也认得 PAC 和 Clash 了。',
      'zh-TW': '這一版把「一個容器一套身分」補完整：快照留在建立它的容器裡，整份設定能加密搬走，代理也認得 PAC 和 Clash 了。',
    },
    notes: {
      en: {
        groups: [
          {
            label: 'Added',
            items: [
              'A snapshot now belongs to the container that saved it, so two containers can never sign in with each other’s account.',
              'Everything — containers, snapshots, proxies and site rules — exports to one encrypted file, and imports on another computer with the same passphrase.',
              'The side panel works as a container switcher, every container gets its own tab group, and new tabs open right next to the one you are on.',
              'A container’s exit proxy can be a PAC script or a Clash config, from a URL or a local file, so routing follows the domain instead of one fixed exit.',
            ],
          },
        ],
      },
      'zh-CN': {
        groups: [
          {
            label: '新增',
            items: [
              '快照归属到保存它的容器，两个容器之间不会再串用对方的账号。',
              '容器、快照、代理和站点规则可以打包成一个加密文件导出，换电脑时用同一句口令导回来。',
              '侧边栏可以直接切换容器，每个容器自动归入自己的标签组，新标签页开在当前页右边。',
              '容器级出口代理可以填 PAC 脚本或导入 Clash 配置，网址和本地文件都行，分流按域名走。',
            ],
          },
        ],
      },
      'zh-TW': {
        groups: [
          {
            label: '新增',
            items: [
              '快照歸屬到儲存它的容器，兩個容器之間不會再串用對方的帳號。',
              '容器、快照、代理和站點規則可以打包成一個加密檔案匯出，換電腦時用同一句口令匯回來。',
              '側邊欄可以直接切換容器，每個容器自動歸入自己的標籤組，新分頁開在目前頁面右邊。',
              '容器級出口代理可以填 PAC 腳本或匯入 Clash 設定，網址和本機檔案都行，分流按網域走。',
            ],
          },
        ],
      },
    },
  },
];

/* ------------------------------------------------------------------ *
 * 取词
 * ------------------------------------------------------------------ */

/**
 * 从 `{ 语言: 值 }` 里取当前语言那一份，缺了就回落英文。
 *
 * 只做**精确匹配**，不做「同语族就近取」：`zh-TW` 缺译文时拿 `zh-CN` 顶上，
 * 用户看到的是简体字套在繁体界面里 —— 那比看到英文更像 bug。
 * 唯一的例外是调用方给的是不带地区的代码（`ja`），这时允许匹配 `ja-JP`。
 */
export function pickLocalized(map, lang) {
  if (map == null) return '';
  if (typeof map === 'string') return map;
  if (typeof map !== 'object') return '';

  const code = String(lang || '');
  if (map[code] != null) return map[code];

  if (code && code.indexOf('-') === -1) {
    const base = code.toLowerCase();
    for (const key of Object.keys(map)) {
      if (key.toLowerCase() === base || key.toLowerCase().split('-')[0] === base) {
        if (map[key] != null) return map[key];
      }
    }
  }

  return map[FALLBACK_LANG] != null ? map[FALLBACK_LANG] : '';
}

/** 某条记录的导语（当前语言，缺了回落英文）。 */
export function summaryOf(entry, lang) {
  if (!entry) return '';
  return String(pickLocalized(entry.summary, lang) || '');
}

/**
 * 某条记录的分组，统一成 `[{ label, items }]`。
 *
 * 数据里两种写法（纯数组 / 分组对象）在这里归一，调用方只认一种形状 ——
 * 否则「数组要当一组、分组要循环」的分支会散落到三个页面上各写一遍。
 */
export function groupsOf(entry, lang) {
  if (!entry || !entry.notes) return [];
  const raw = pickLocalized(entry.notes, lang);
  if (!raw) return [];

  if (Array.isArray(raw)) {
    return raw.length ? [{ label: '', items: raw.slice() }] : [];
  }
  if (Array.isArray(raw.groups)) {
    return raw.groups
      .map((g) => ({ label: String((g && g.label) || ''), items: ((g && g.items) || []).slice() }))
      .filter((g) => g.items.length);
  }
  return [];
}

/** 这一版一共几条（跨分组累加）—— 上限 6 条那条规矩数的是它。 */
export function noteCount(entry) {
  if (!entry || !entry.notes) return 0;
  // 数**英文**那一份：译文是逐条对应的，数哪门都一样；英文永远在，不会漏
  return groupsOf(entry, FALLBACK_LANG).reduce((n, g) => n + g.items.length, 0);
}

/**
 * 扩展里最多列几条。
 *
 * 官网是时间线，一版有几条就列几条（那是它存在的意义：完整、可引用）。
 * 扩展里是**这一版的摘要**：装上之后弹一次、设置页看一次，超过三条就成了
 * 逐条罗列的唠叨。多出来的部分由官网承接，这里只留一句「还有 N 条」。
 */
export const DIGEST_MAX = 3;

/**
 * 扩展用的摘要：导语 + 至多 `max` 条（按分组顺序取）。
 *
 * 为什么按顺序取而不是挑「最重要的」：挑就要人肉排优先级，而排过的那份顺序
 * 和官网的顺序迟早会不一致 —— 两处读者看到的第一条不一样，是最难解释的那种不一致。
 *
 * 截断的部分不在这里解释（不画「还有 N 条」）：调用方紧跟着就给一个
 * 「查看完整更新日志」的出口，那句话说清了「这不是全部」。
 *
 * @returns {{ summary: string, groups: { label: string, items: string[] }[] }}
 */
export function digestOf(entry, lang, max = DIGEST_MAX) {
  const limit = Math.max(1, Number(max) || DIGEST_MAX);
  const out = [];
  let taken = 0;

  for (const group of groupsOf(entry, lang)) {
    if (taken >= limit) break;
    const items = group.items.slice(0, limit - taken);
    taken += items.length;
    if (items.length) out.push({ label: group.label, items });
  }

  return { summary: summaryOf(entry, lang), groups: out };
}

/* ------------------------------------------------------------------ *
 * 版本
 * ------------------------------------------------------------------ */

/** 版本号 → 数字数组；不是点分数字就返回 null（排序与比较都靠它）。 */
export function versionParts(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** 比较两个点分数字版本：a>b 返回 1，a<b 返回 -1，相等 0。 */
export function compareVersions(a, b) {
  const pa = versionParts(a);
  const pb = versionParts(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

/** 查某个版本号的记录；没有就返回 null。 */
export function changelogEntry(version) {
  const want = String(version || '');
  return CHANGELOG.find((e) => e.version === want) || null;
}

/** 最新一条（数据是按新→旧排的，但别假设，排一次更稳）。 */
export function latestRelease() {
  return CHANGELOG.slice().sort((a, b) => compareVersions(b.version, a.version))[0] || null;
}

/**
 * 该不该弹升级弹窗 —— 返回要弹的那条记录，或 null。
 *
 * 四条规矩，缺一条都会弹出「写着别的版本内容的窗口」：
 *   1. 当前版本号必须**在数据里有一条**。对不上就不弹（宁可什么都不弹）；
 *   2. `seen` 与当前版本相同 → 已经看过，不弹；
 *   3. `seen` 为空 → 这是**第一次装**（不是升级）。给新用户看「新版有什么变化」
 *      毫无意义，只记下版本号，不弹；
 *   4. `seen` 比当前版本还新（用户装了旧包 / 回滚）→ 不弹。
 *
 * @param {string} current  chrome.runtime.getManifest().version
 * @param {string} seen     上次弹过（或装过）的版本号，没记录过传空
 */
export function announcementFor(current, seen) {
  const entry = changelogEntry(current);
  if (!entry) return null;
  const was = String(seen || '');
  if (!was) return null;
  if (was === entry.version) return null;
  if (compareVersions(was, entry.version) > 0) return null;
  return entry;
}

/* ------------------------------------------------------------------ *
 * 日期
 * ------------------------------------------------------------------ */

/**
 * 'YYYY-MM-DD' → 当前语言的长日期（'2 November 2026' / '2026年11月2日'）。
 *
 * 用 Intl 而不是在数据里给每门语言手写一遍月份名：月份名是平台知识，
 * 手写 14 份等于给自己加 14 个错字面。Intl 拿不到这门语言时退回 ISO 原文 ——
 * 日期难看总比日期错好。
 */
export function dateText(iso, lang) {
  const raw = String(iso || '');
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!m) return raw;
  const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  try {
    return new Intl.DateTimeFormat(String(lang || FALLBACK_LANG), {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(date);
  } catch {
    return raw;
  }
}

/* ------------------------------------------------------------------ *
 * 渲染（弹窗 / 设置页共用）
 * ------------------------------------------------------------------ */

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

/**
 * 把一条版本记录画成 DOM 片段。**弹窗和设置页共用这一个函数** ——
 * 两处各写一份渲染，改了一处忘了另一处，就会出现「弹窗说改了 A、设置页说改了 B」。
 *
 * @param {Document} doc
 * @param {object} entry   CHANGELOG 里的一条
 * @param {object} [opts]
 * @param {string} [opts.lang]            语言（决定取哪份译文与日期写法）
 * @param {string} [opts.versionHeading]  版本号用什么标签，null = 不画（弹窗标题里已经有了）
 * @param {string} [opts.groupHeading]    分组小标题用什么标签，null = 不画
 * @param {number} [opts.limit]           最多画几条（扩展里传 DIGEST_MAX）；不传 = 全画
 * @returns {HTMLElement}  class="log-entry"
 */
export function renderEntry(doc, entry, opts) {
  const o = opts || {};
  const lang = o.lang || FALLBACK_LANG;
  const versionTag = o.versionHeading === undefined ? 'h3' : o.versionHeading;
  const groupTag = o.groupHeading === undefined ? 'h4' : o.groupHeading;
  /* 传了 limit 就走 digestOf：截断与「还剩几条」的算法只有一份，
     弹窗和设置页不会一边截一边不截。 */
  const limited = o.limit == null ? null : digestOf(entry, lang, o.limit);
  const groups = limited ? limited.groups : groupsOf(entry, lang);

  const root = el(doc, 'div', 'log-entry');
  /* 属性名**不能**叫 data-version：设置页的 `[data-version]` 是「填版本号」的钩子
     （paintVersion 会把它的 textContent 整块写成 v2.1.0），撞上就等于把整条记录清空。 */
  root.setAttribute('data-release', entry.version);

  const head = el(doc, 'div', 'log-head');
  if (versionTag) head.appendChild(el(doc, versionTag, 'log-v', entry.version));
  const time = el(doc, 'time', 'log-date', dateText(entry.date, lang));
  time.setAttribute('datetime', entry.date);
  head.appendChild(time);
  root.appendChild(head);

  const summary = summaryOf(entry, lang);
  if (summary) {
    /* dir="auto"：这句话自己的语言决定对齐方向。词典有 51 门、更新日志只有三份译文，
       所以阿语 / 希伯来语界面里这一栏多半是英文回落 —— 不标的话英文句子会被右对齐。 */
    const sum = el(doc, 'p', 'log-sum', summary);
    sum.setAttribute('dir', 'auto');
    root.appendChild(sum);
  }

  for (const group of groups) {
    const box = el(doc, 'div', 'log-group');
    if (group.label && groupTag) {
      /* 小标题和它下面的条目是同一种语言，两边都 dir="auto" 才能对齐到同一边 */
      const label = el(doc, groupTag, 'log-label', group.label);
      label.setAttribute('dir', 'auto');
      box.appendChild(label);
    }
    const list = el(doc, 'ul', 'log-items');
    for (const item of group.items) {
      const li = el(doc, 'li', '', item);
      li.setAttribute('dir', 'auto');
      list.appendChild(li);
    }
    box.appendChild(list);
    root.appendChild(box);
  }

  /* 截断之后**不画**「还有 N 条」：调用方紧跟着就给一个「查看完整更新日志」的出口，
     那句话说清了「这不是全部」。在这里再数一遍条数，等于把摘要又变回清单。 */

  return root;
}
