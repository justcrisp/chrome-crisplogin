import { send, fmtTime, fmtSize, withBusy, downloadJSON } from '../shared/rpc.js';
import { createToast } from '../shared/toast.js';
import { colorHex } from '../shared/colors.js';
import {
  PAC_DATA_MAX,
  PROXY_SCHEMES,
  looksLikePac,
  parseProxyText,
  schemeLabel,
  schemeSupportsAuth,
} from '../shared/proxy.js';
import { CLASH_TEXT_MAX, clashCandidates, parseClashConfig } from '../shared/clash.js';
import { BACKUP_MIN_PASS } from '../shared/backup.js';
import { openMenu } from '../shared/menu.js';
import { LICENSE_CFG, configLooksInjected } from '../shared/license.js';
import { footerLinks, opensNewTab } from '../shared/links.js';
import { applyPlan } from '../shared/plan.js';
import { changelogEntry, renderEntry, DIGEST_MAX } from '../shared/changelog.js';
import { changelogUrl } from '../shared/links.js';
import { LANGS, applyI18n, bootI18n, currentLang, onLangChange, setLang, t } from '../shared/i18n.js';
import { watchBarLift } from '../shared/scroll-shadow.js';

const $ = (id) => document.getElementById(id);

const toast = createToast($('toast'));

/**
 * 出错时统一走这里：PRO 功能的拒绝要带「我去激活」。
 *
 * 设置页自己也有 PRO 开关（「自定义容器用新窗口」），所以这条路径和
 * popup / 侧边栏是同一套；只是这里的"去激活"不用跳转 —— 用户本来就在
 * 设置页，滚到授权那一栏就够了。
 */
function toastError(e) {
  if (e && e.code === 'PRO') {
    toast(t('err.proOnly'), true, {
      label: t('pro.goto'),
      run: () => document.getElementById('license')?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
    });
    return;
  }
  toast((e && e.message) || String(e), true);
}

const busy = (btn, text, fn) => withBusy(btn, text, fn, toastError);

/** 计数徽标：没有内容时整块隐藏，否则会留下一个空胶囊。
 *  量词由词典给（中文「3 个」、英文就一个「3」），不在代码里拼 ——
 *  拼了就只对中文成立，别的语言会多出一个空格加一个外来词。 */
function setCount(id, n, key) {
  const el = $(id);
  if (!el) return;
  if (!n) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  el.textContent = key ? t(key, { n }) : String(n);
}

function h(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

/** 两步确认：第一次点变成"确认？"，3 秒内再点才执行。 */
function armButton(btn, label, fn) {
  let armed = false;
  let timer = null;
  btn.addEventListener('click', async () => {
    if (!armed) {
      armed = true;
      btn.dataset.label = btn.textContent;
      btn.textContent = t('common.confirmArmed');
      timer = setTimeout(() => {
        armed = false;
        btn.textContent = btn.dataset.label || label;
      }, 3000);
      return;
    }
    clearTimeout(timer);
    armed = false;
    await fn();
    btn.textContent = btn.dataset.label || label;
  });
}

/* ---------------------------------------------------------------- 弹窗 */

/**
 * 一个最小的模态框：标题 + 说明 + 自定义内容 + 一排按钮。
 *
 * 为什么自己画：这里要问的东西原生对话框表达不了 —— 导出要两个 password 输入框
 * （口令不能回显在 prompt 里），同名冲突要「跳过 / 覆盖」再加一个「不再提示」，
 * 而 `confirm()` 只有两个按钮、`prompt()` 只有一行明文。
 *
 * 返回值是被点那颗按钮的 `value`；点遮罩 / 按 Esc 一律回 null。
 * `onClick` 返回 false 时**不关**（校验没过、或者动作失败），这是它和
 * "点一下就关"的普通按钮的唯一区别。
 */
function openModal({ title, body, extra, actions = [] } = {}) {
  const box = $('modal');
  $('modal-title').textContent = title || '';
  $('modal-body').textContent = body || '';
  const extraBox = $('modal-extra');
  extraBox.innerHTML = '';
  if (extra) extraBox.appendChild(extra);
  const acts = $('modal-acts');
  acts.innerHTML = '';

  return new Promise((resolve) => {
    let done = false;
    const close = (value) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      box.classList.add('hidden');
      // 口令是**一次性**的：流程一结束就清掉，别留在 DOM 里等下次打开
      for (const input of extraBox.querySelectorAll('input[type="password"]')) input.value = '';
      resolve(value === undefined ? null : value);
    };

    function onKey(e) {
      if (e.key !== 'Escape' && e.key !== 'Esc') return;
      e.preventDefault();
      // 只关这一层：Esc 不该顺带把页面里别的浮层也关掉
      if (e.stopPropagation) e.stopPropagation();
      close(null);
    }

    for (const a of actions) {
      const btn = h('button', `btn btn-sm ${a.kind === 'primary' ? 'btn-primary' : 'btn-ghost'}`, a.label);
      btn.type = 'button';
      btn.addEventListener('click', async () => {
        if (a.onClick) {
          const ok = await a.onClick({ btn, close });
          if (ok === false) return;
        }
        close(a.value);
      });
      acts.appendChild(btn);
    }

    $('modal-veil').onclick = () => close(null);
    document.addEventListener('keydown', onKey, true);
    box.classList.remove('hidden');
    const first = extraBox.querySelector('input') || acts.querySelector('button');
    if (first) first.focus();
  });
}

/** 弹窗里的输入框。口令一律 password，且不参与任何自动填充。 */
function modalInput(type, placeholder) {
  const input = document.createElement('input');
  input.type = type;
  input.placeholder = placeholder;
  // 只有 placeholder 的话读屏软件读不出这个框是干什么的 —— 补一个同名标签
  input.setAttribute('aria-label', placeholder);
  input.autocomplete = type === 'password' ? 'new-password' : 'off';
  input.spellcheck = false;
  return input;
}

/** 选一个文件（选完把 input 清空，否则再选同一个文件不会触发 change）。 */
function pickFile(input) {
  return new Promise((resolve) => {
    const onChange = () => {
      input.removeEventListener('change', onChange);
      const file = input.files && input.files[0];
      input.value = '';
      resolve(file || null);
    };
    input.addEventListener('change', onChange);
    input.click();
  });
}

/* ---------------------------------------------------------------- 概览 */

async function loadOverview() {
  const o = await send({ type: 'OVERVIEW' });
  $('s-domains').textContent = o.domains;
  $('s-profiles').textContent = o.profiles;
  $('s-awipe').textContent = o.autoWipe;
  $('s-hist').textContent = o.wipeHistory;
}

/* ---------------------------------------------------------------- 快照 */

function renderProfiles(groups) {
  const box = $('profile-groups');
  box.innerHTML = '';
  const total = groups.reduce((n, g) => n + g.profiles.length, 0);
  setCount('profiles-n', total, 'opt.countProfiles');

  if (!groups.length) {
    box.appendChild(h('div', 'empty-row', t('opt.emptyProfiles')));
    return;
  }

  for (const g of groups) {
    const wrap = h('div', 'pgroup');

    const hd = h('div', 'pgroup-hd');
    hd.appendChild(h('div', 'pgroup-domain', g.domain));

    const auto = h('div', 'pgroup-auto');
    auto.appendChild(h('span', '', t('opt.autoSwitchTo')));
    const sel = document.createElement('select');
    sel.className = 'sel';
    sel.title = t('opt.autoSwitchHint');
    sel.appendChild(new Option(t('opt.noAutoSwitch'), ''));
    // 同一个域下可能有多条快照（分属不同容器），选项里必须标出归属，
    // 否则两行字一模一样，选哪个都说不清。
    for (const p of g.profiles) {
      sel.appendChild(new Option(`${p.display} · ${p.ownerName}`, p.id));
    }
    sel.value = g.autoSwitch ? g.autoProfile : '';
    sel.addEventListener('change', async () => {
      const v = sel.value;
      try {
        await send({
          type: 'SET_POLICY',
          domain: g.domain,
          patch: { autoSwitch: !!v, autoProfile: v },
        });
        toast(v ? t('opt.toastAutoSwitchOn', { domain: g.domain }) : t('opt.toastAutoSwitchOff'));
      } catch (e) {
        toast(e.message, true);
        sel.value = g.autoSwitch ? g.autoProfile : '';
      }
    });
    auto.appendChild(sel);
    hd.appendChild(auto);
    wrap.appendChild(hd);

    const chips = h('div', 'pchips');
    for (const p of g.profiles) {
      const chip = h('span', `pchip${p.active ? ' active' : ''}`);

      /*
       * 点名字 = 「打开这个站，并切到这个容器下的这个号」。
       *
       * 可点的部分单独做成一颗 <button>，而不是给整颗胶囊挂 click：
       * 胶囊里还有一颗删除按钮，嵌在按钮里既不合规、点起来也会互相抢。
       * 走 RESTORE_SNAPSHOT 而不是 OPEN_SITE_IN_SESSION：后者是「站点菜单」
       * 那条付费路径，这里要的是切号本身（免费档也能切）。
       */
      const open = h('button', 'pchip-open');
      open.type = 'button';
      open.title = t('opt.snapOpen', { name: p.display });
      const dot = h('span', 'pchip-dot');
      dot.style.setProperty('--ava', colorHex(p.ownerColor));
      open.appendChild(dot);
      open.appendChild(h('span', 'pchip-name', p.display));
      open.appendChild(h('span', 'pchip-owner', p.ownerName));
      if (p.active) open.appendChild(h('span', 'pchip-now', t('opt.currentBadge')));
      open.addEventListener('click', () => openProfile(g.domain, p, open));
      chip.appendChild(open);

      // 右键 = 单个账号的进出口（导出这一个号 / 导入一个快照文件）
      chip.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openProfileMenu(chip, g.domain, p);
      });

      const x = h('button', 'pchip-x', '×');
      x.type = 'button';
      x.title = t('opt.deleteProfile');
      armButton(x, '×', async () => {
        await busy(x, '…', async () => {
          // 归属校验在后台：设置页没有"当前容器"，只能以快照所属容器的身份删
          await send({ type: 'DELETE_SNAPSHOT', domain: g.domain, id: p.id, sessionId: p.owner });
          toast(t('opt.toastProfileDeleted', { name: p.display }));
          await loadProfiles();
          await loadOverview();
        });
      });
      chip.appendChild(x);

      chips.appendChild(chip);
    }
    wrap.appendChild(chips);
    box.appendChild(wrap);
  }
}

async function loadProfiles() {
  renderProfiles(await send({ type: 'PROFILES' }));
}

/**
 * 点一颗胶囊：在这个容器里打开这个站，并切到这条快照。
 *
 * 不用 `withBusy`：它会改写按钮的 `textContent`，而胶囊里是「圆点 + 名字 + 归属」
 * 三个节点，改写完就再也拼不回来了。这里只禁用。
 */
async function openProfile(domain, p, btn) {
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  try {
    const r = await send({ type: 'RESTORE_SNAPSHOT', domain, id: p.id, sessionId: p.owner });
    toast(
      t('toast.snapshotSwitched', {
        name: p.display,
        cookies: r.cookies,
        origins: r.origins,
      })
    );
    // 指针换了，列表里的「当前」徽标要跟着走
    await loadProfiles();
  } catch (e) {
    toastError(e);
  } finally {
    btn.disabled = false;
  }
}

/** 右键菜单：这一个账号的进出口。 */
async function openProfileMenu(anchor, domain, p) {
  const action = await openMenu(anchor, {
    title: p.display,
    ariaLabel: p.display,
    items: [
      { value: 'export', label: t('opt.snapExport'), icon: 'export' },
      { value: 'import', label: t('opt.snapImport'), icon: 'import' },
    ],
  });
  if (action === 'export') await exportProfileFlow(domain, p);
  else if (action === 'import') await importProfileFlow(domain, p.owner);
}

/** 导出的文件名：站点 + 账号名，去掉文件名里不能用的字符。 */
function snapshotFileName(domain, label) {
  const safe = String(label || '')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
  return `crisplogin-${domain}${safe ? `-${safe}` : ''}.json`;
}

/* ---- 单条快照：导出 / 导入 ---- */

async function exportProfileFlow(domain, p) {
  const pass1 = modalInput('password', t('bk.ph'));
  const pass2 = modalInput('password', t('bk.passAgain'));
  const fields = h('div', 'modal-fields');
  fields.append(pass1, pass2);

  await openModal({
    title: t('opt.exportSnapTitle', { name: p.display }),
    body: t('opt.exportSnapBody'),
    extra: fields,
    actions: [
      { label: t('common.cancel'), value: null },
      {
        label: t('bk.export'),
        kind: 'primary',
        value: 'ok',
        /*
         * 校验在**发请求之前**：口令太短或两次对不上时，后台要先解出整条载荷
         * 才会检查，用户等一圈才被拒；而口令错了的话，导出的文件谁也打不开 ——
         * 那时候他多半已经把它存到别处去了。
         */
        onClick: async ({ btn }) => {
          const pass = pass1.value;
          if (pass.length < BACKUP_MIN_PASS) {
            toast(t('bk.passShort'), true);
            pass1.focus();
            return false;
          }
          if (pass !== pass2.value) {
            toast(t('bk.passMismatch'), true);
            pass2.focus();
            return false;
          }
          const ok = await busy(btn, t('opt.exporting'), async () => {
            const r = await send({
              type: 'SNAPSHOT_EXPORT',
              domain,
              id: p.id,
              sessionId: p.owner,
              password: pass,
            });
            downloadJSON(snapshotFileName(domain, r.name || p.display), r.file);
            return true;
          });
          if (ok !== true) return false;
          toast(t('opt.toastExportedOne', { name: p.display }));
          return true;
        },
      },
    ],
  });
}

/**
 * 导入一个快照文件。
 *
 * 三步，顺序不能换：**选文件 → 口令 → 判重 → 写**。
 * 判重（`plan`）发生在写之前，所以用户在弹窗上点「取消」时，库里一条都不会被改。
 * 口令在两次请求里复用同一个字符串（内存里过一手，不落盘、不回显）。
 */
async function importProfileFlow(domain, owner) {
  const file = await pickFile($('snap-file'));
  if (!file) return;

  const passInput = modalInput('password', t('bk.ph'));
  const fields = h('div', 'modal-fields');
  fields.append(passInput);
  /* 口令必须在**点按钮的那一刻**取走：`openModal` 关掉时会清空所有 password 框
     （一次性的东西不留在 DOM 里），关完再读就是空串。 */
  let password = '';
  const ok = await openModal({
    title: t('opt.snapImport'),
    body: t('opt.snapImportBody', { file: file.name }),
    extra: fields,
    actions: [
      { label: t('common.cancel'), value: null },
      {
        label: t('bk.import'),
        kind: 'primary',
        value: 'go',
        onClick: () => {
          password = passInput.value;
          return true;
        },
      },
    ],
  });
  if (ok !== 'go') return;

  let envelope;
  try {
    envelope = JSON.parse(await file.text());
  } catch {
    // 不是 JSON：连"是不是本扩展的备份"都谈不上
    toast(t('bk.foreign'), true);
    return;
  }

  try {
    const plan = await send({
      type: 'SNAPSHOT_IMPORT',
      file: envelope,
      password,
      plan: true,
      sessionId: owner,
    });
    const decision = await decideConflict(plan.conflicts || []);
    if (!decision) return;

    const r = await send({
      type: 'SNAPSHOT_IMPORT',
      file: envelope,
      password,
      sessionId: owner,
      overwrite: decision === 'overwrite',
    });
    toastImportResult(r);
    await Promise.all([loadProfiles(), loadOverview(), loadDomains()]);
  } catch (e) {
    toastError(e);
  }
}

/** 导入结果的一句话：新增了几条、覆盖了几条、跳过了几条。 */
function toastImportResult(r) {
  const done = (Number(r.imported) || 0) + (Number(r.overwritten) || 0);
  if (done) toast(t('opt.toastImportedProfiles', { n: done }));
  const skipped = Number(r.skipped) || 0;
  if (skipped) toast(t('opt.toastImportSkipped', { n: skipped }));
}

/* ---- 同名冲突 ---- */

/** 记住的「不再提示」选择：'' = 每次问；'skip' / 'overwrite' = 直接照办。 */
let importConflict = '';

/**
 * 同名快照的决定：跳过还是覆盖。
 *
 * 先看记住的选择 —— 用户勾过「不再提示」时不该再被问第二遍；
 * 没有就直接问。返回 null 表示用户取消了整个导入（一条都不写）。
 */
async function decideConflict(conflicts) {
  if (!conflicts.length) return 'skip';
  if (importConflict) return importConflict;
  return askConflict(conflicts);
}

async function askConflict(conflicts) {
  const list = h('div', 'modal-list');
  // 只点名前几条：整份备份可能撞几十条，全列出来会把按钮挤出屏幕
  for (const c of conflicts.slice(0, 6)) {
    list.appendChild(h('div', 'modal-list-row', `${c.domain} · ${c.label}`));
  }
  if (conflicts.length > 6) {
    list.appendChild(h('div', 'modal-list-row faint', `+${conflicts.length - 6}`));
  }

  const check = document.createElement('label');
  check.className = 'modal-check';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  check.append(cb, h('span', '', t('opt.conflictRemember')));

  const fields = h('div', 'modal-fields');
  fields.append(list, check);

  const value = await openModal({
    title: t('opt.conflictTitle'),
    body: t('opt.conflictBody', { n: conflicts.length }),
    extra: fields,
    actions: [
      { label: t('opt.conflictSkip'), value: 'skip' },
      { label: t('opt.conflictOverwrite'), value: 'overwrite', kind: 'primary' },
    ],
  });
  if (value && cb.checked) await rememberConflict(value);
  return value;
}

async function rememberConflict(value) {
  const next = value === 'overwrite' || value === 'skip' ? value : '';
  try {
    await send({ type: 'SET_SETTINGS', patch: { importConflict: next } });
    importConflict = next;
    paintConflictPref();
  } catch (e) {
    toastError(e);
  }
}

/**
 * 「同名导入：一律覆盖 / 一律跳过」那一行。
 *
 * 只在记住过选择时出现 —— 平时它是一条不说话的设置，摆在快照列表下面
 * 只会让人问"这是什么"。恢复询问就是把它清回 ''。
 */
function paintConflictPref() {
  const row = $('conflict-pref-row');
  if (!row) return;
  row.classList.toggle('hidden', !importConflict);
  if (!importConflict) return;
  $('conflict-pref-text').textContent = t('opt.conflictPref', {
    mode: t(importConflict === 'overwrite' ? 'opt.conflictOverwrite' : 'opt.conflictSkip'),
  });
}

/* ---------------------------------------------------------------- 默认策略 */

async function loadDefaults() {
  const d = await send({ type: 'GET_DEFAULTS' });
  $('d-auto').checked = !!d.autoWipe;
  $('d-hist').checked = !!d.wipeHistory;
  $('d-boot').checked = !!d.wipeOnStartup;
  $('d-cache').checked = !!d.purgeCache;
}

function bindDefaults() {
  const bind = (id, key) => {
    $(id).addEventListener('change', async (e) => {
      const value = e.target.checked;
      try {
        await send({ type: 'SET_DEFAULTS', patch: { [key]: value } });
        toast(t('opt.toastDefaultsSaved'));
      } catch (err) {
        e.target.checked = !value;
        toast(err.message, true);
      }
    });
  };
  bind('d-auto', 'autoWipe');
  bind('d-hist', 'wipeHistory');
  bind('d-boot', 'wipeOnStartup');
  bind('d-cache', 'purgeCache');
}

/* ---------------------------------------------------------------- 外观 */

/* 主题三档的名字来自词典（theme.auto / theme.light / theme.dark）。
   不缓存 —— 语言一换，这三个词就变了。 */
function themeLabel(mode) {
  return t('theme.' + mode);
}

/** 把"选了哪一档"画到三张缩略图上（只有选中的那张有强调边框）。 */
function paintThemeChoice(mode) {
  for (const btn of document.querySelectorAll('#theme-pick .theme-opt')) {
    btn.setAttribute('aria-checked', String(btn.dataset.mode === mode));
  }
}

function bindTheme() {
  for (const btn of document.querySelectorAll('#theme-pick .theme-opt')) {
    btn.addEventListener('click', async () => {
      const mode = btn.dataset.mode;
      // 先本地生效、再落盘：主题是"看得见"的设置，等一次消息往返会显得卡。
      // 落盘后 theme.js 会收到 storage.onChanged，其他页面跟着变。
      if (window.crispTheme) window.crispTheme.paint(mode);
      paintThemeChoice(mode);
      try {
        await send({ type: 'SET_SETTINGS', patch: { theme: mode } });
        toast(t('toast.themeChanged', { name: themeLabel(mode) }));
      } catch (err) {
        toast(err.message || String(err), true);
      }
    });
  }
}

/* ---------------------------------------------------------------- 语言 */

/* 选项文案一律用**本族语名**（I18N_LANGS 的第 2 列），不做 t()。
   一个看不懂当前界面语言的人，唯一认得出来的就是自己那门语言的名字 ——
   把「日本語」翻成 "Japanese" 正好帮倒忙。
   顺序就是 I18N_LANGS 的顺序（英文第一，其余按代码排），不按当前语言重排：
   重排会让下拉框每次切语言都跳一下，位置记忆全废。 */
function fillLangOptions() {
  const sel = $('lang-select');
  if (!sel) return;
  const cur = currentLang();
  sel.textContent = '';
  for (const [code, name] of LANGS) {
    const opt = new Option(name, code);
    /* lang 标出这一段文字本身是哪门语言：屏幕阅读器才会用对的发音去读，
       也顺手让浏览器知道它不是当前界面语言。 */
    opt.lang = code;
    opt.selected = code === cur;
    sel.appendChild(opt);
  }
}

function bindLanguage() {
  fillLangOptions();
  const sel = $('lang-select');
  if (!sel) return;
  sel.addEventListener('change', () => {
    /* setLang 落盘 + 广播；本页的 onLangChange 会跟着重铺文案。
       所以这里只负责确认提示，不自己 applyI18n —— 免得两条路径各刷一遍。 */
    const code = setLang(sel.value);
    const hit = LANGS.find(([c]) => c === code);
    toast(t('toast.languageChanged', { name: hit ? hit[1] : code }));
  });
}

/* ---------------------------------------------------------------- 全局设置 */

async function loadSettings() {
  const s = await send({ type: 'GET_SETTINGS' });
  $('d-group').checked = !!s.autoGroup;
  $('d-temp-window').checked = !!s.tempNewWindow;
  // 默认开：只有显式关掉才是关
  $('proxy-freeze').checked = s.proxyFreeze !== false;
  // 默认关：只有显式打开，才会连没配代理的容器一起断
  $('freeze-inactive').checked = s.freezeInactive === true;
  importConflict = s.importConflict === 'overwrite' || s.importConflict === 'skip' ? s.importConflict : '';
  paintConflictPref();
  paintThemeChoice(s.theme || 'auto');
}

function bindSettings() {
  $('d-group').addEventListener('change', async (e) => {
    const value = e.target.checked;
    try {
      await send({ type: 'SET_SETTINGS', patch: { autoGroup: value } });
      toast(value ? t('opt.toastGroupOn') : t('opt.toastGroupOff'));
    } catch (err) {
      e.target.checked = !value;
      toast(err.message, true);
    }
  });

  $('d-temp-window').addEventListener('change', async (e) => {
    const value = e.target.checked;
    try {
      await send({ type: 'SET_SETTINGS', patch: { tempNewWindow: value } });
      toast(value ? t('opt.toastWindowOn') : t('opt.toastWindowOff'));
    } catch (err) {
      e.target.checked = !value;
      toast(err.message, true);
    }
  });

  // 「恢复询问」：把记住的同名处理清回"每次问"
  $('conflict-pref-reset').addEventListener('click', () => rememberConflict(''));
}

/* ---------------------------------------------------------------- 代理 */

/** 代理库 + 生效状态（后台一次给全）。 */
let proxies = { list: [], state: null };
/** 正在编辑的代理 id；'' = 新建 */
let proxyEditId = '';
/** 表单形态：`fixed` / `pac` / `clash`。clash 只用来导入，不会产生一条 kind=clash 的条目。 */
let proxyKind = 'fixed';
/** 本地 PAC 这次读到的脚本文本；'' = 没选新文件（编辑时表示"沿用已存的那份"）。 */
let pacData = '';
/** 这次选的文件名（只用来显示）。 */
let pacFileName = '';
/** 已存的本地脚本字节数：只用来显示，脚本本身不下发到界面。 */
let pacBytes = 0;
/** 上一次读到的 Clash 候选（含拨不动的，勾选后才变成条目）。 */
let clashRows = [];

function renderProxies() {
  const box = $('proxy-list');
  box.innerHTML = '';
  const list = proxies.list || [];
  setCount('proxy-n', list.length, 'opt.countProxies');

  if (!list.length) {
    box.appendChild(h('div', 'empty-row', t('opt.emptyProxies')));
    return;
  }

  const state = proxies.state || {};
  for (const p of list) {
    const row = h('div', 'prow');

    const left = h('div');
    const title = h('div', 'tname');
    title.appendChild(h('span', '', p.label || p.name));
    // 「生效中」只挂在**此刻真的写进 Chrome 的那一条**上：多个容器配了不同代理时，
    // 只有活动标签页所属容器的那条在生效，别的都是"等切过去"。
    if (state.appliedProxyId === p.id) title.appendChild(h('span', 'ptag on', t('opt.proxyActive')));
    left.appendChild(title);
    left.appendChild(
      h(
        'div',
        'tmeta',
        [
          // PAC 的 address 自己就带着「PAC · …」，再拼一次协议名会变成「HTTP · PAC · …」
          p.kind === 'pac' ? p.address : `${schemeLabel(p.scheme)} · ${p.address}`,
          p.kind === 'pac' ? '' : p.auth ? t('opt.proxyAuth') : '',
          p.usedBy && p.usedBy.length
            ? t('opt.proxyUsedBy', { names: p.usedBy.map((s) => s.name).join(' · ') })
            : t('opt.proxyUnused'),
        ]
          .filter(Boolean)
          .join(' · ')
      )
    );

    const used = h('div', 'tnum', p.usedBy && p.usedBy.length ? String(p.usedBy.length) : '—');

    const act = h('div', 'ta-r');
    const edit = h('button', 'btn btn-ghost btn-sm', t('opt.edit'));
    edit.addEventListener('click', () => fillProxyForm(p));
    const del = h('button', 'btn btn-ghost btn-sm', t('common.delete'));
    armButton(del, t('common.delete'), async () => {
      await busy(del, '…', async () => {
        const r = await send({ type: 'DELETE_PROXY', id: p.id });
        toast(
          r.released
            ? t('opt.toastProxyDeletedN', { n: r.released })
            : t('opt.toastProxyDeleted')
        );
        if (proxyEditId === p.id) resetProxyForm();
        await loadProxies();
      });
    });
    act.append(edit, del);

    row.append(left, used, act);
    box.appendChild(row);
  }
}

async function loadProxies() {
  proxies = await send({ type: 'PROXIES' });
  renderProxies();
}

/* ---------- 表单：三种形态 ---------- */

/**
 * 三种来源互斥地占一块表单：一条代理 / PAC 脚本 / Clash 配置。
 *
 * `clash` **不是**一种条目类型 —— 它只是导入来源：读一份 YAML，挑几个节点，
 * 每个节点落成一条普通的 fixed 代理。所以它的按钮是「导入选中」，也没有「取消编辑」。
 */
function setProxyKind(kind) {
  proxyKind = kind === 'pac' || kind === 'clash' ? kind : 'fixed';
  for (const btn of document.querySelectorAll('#proxy-kind .seg-btn')) {
    btn.setAttribute('aria-selected', String(btn.dataset.kind === proxyKind));
  }
  $('pane-fixed').classList.toggle('hidden', proxyKind !== 'fixed');
  $('pane-pac').classList.toggle('hidden', proxyKind !== 'pac');
  $('pane-clash').classList.toggle('hidden', proxyKind !== 'clash');
  $('proxy-cancel').classList.toggle('hidden', !proxyEditId || proxyKind === 'clash');
  paintProxySave();
}

function paintProxySave() {
  const btn = $('proxy-save');
  if (proxyKind === 'clash') {
    const n = clashRows.filter((r) => r.usable && r.checked).length;
    btn.textContent = n ? t('opt.importN', { n }) : t('opt.importSelected');
    return;
  }
  btn.textContent = proxyEditId ? t('opt.saveChanges') : t('opt.save');
}

/** 选中文件 / 已存脚本那一行灰字：优先说这次选的文件，其次说库里已经有的那份。 */
function paintPacPicked() {
  if (pacFileName) {
    $('pac-picked').textContent = `${pacFileName} · ${fmtSize(pacData.length)}`;
  } else if (pacBytes) {
    $('pac-picked').textContent = t('opt.pacSavedScript', { size: fmtSize(pacBytes) });
  } else {
    $('pac-picked').textContent = t('opt.noFileYet');
  }
}

function syncPacSource() {
  const local = $('pac-source').value === 'local';
  $('pac-file-row').classList.toggle('hidden', !local);
  $('pac-url').classList.toggle('hidden', local);
  $('pac-check').classList.toggle('hidden', local);
  paintPacPicked();
}

function syncClashSource() {
  const local = $('clash-source').value === 'local';
  $('clash-file-row').classList.toggle('hidden', !local);
  $('clash-url').classList.toggle('hidden', local);
  $('clash-load').classList.toggle('hidden', local);
}

/**
 * 取一份远端文本（PAC 脚本 / Clash 配置）。
 *
 * 直接在设置页 fetch：扩展页面有 `<all_urls>` 的主机权限，不受 CORS 限制。
 * `credentials: 'omit'` 是刻意的 —— 订阅地址常常带 token，但没必要把浏览器
 * 现有的 cookie 一起带过去；`cache: 'no-store'` 保证读到的是"此刻的那份"。
 */
async function readRemote(url, limit, what) {
  if (!/^https?:\/\//i.test(url)) throw new Error(t('opt.errUrlScheme', { what }));
  let res;
  try {
    res = await fetch(url, { credentials: 'omit', cache: 'no-store' });
  } catch (e) {
    throw new Error(t('opt.errFetch', { what, msg: (e && e.message) || e }));
  }
  if (!res.ok) throw new Error(t('opt.errHttpStatus', { what, status: res.status }));
  const text = await res.text();
  if (text.length > limit) throw new Error(t('opt.errTooBig', { what, n: Math.round(limit / 1024) }));
  return text;
}

/* ---------- 表单：Clash 候选 ---------- */

function renderClashRows() {
  const box = $('clash-list');
  box.innerHTML = '';
  if (!clashRows.length) return;
  for (const row of clashRows) {
    const el = h('label', `clash-row${row.usable ? '' : ' bad'}`);
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.disabled = !row.usable;
    cb.checked = !!row.checked;
    cb.addEventListener('change', () => {
      row.checked = cb.checked;
      paintProxySave();
    });
    // 拨不动的节点：名字照给，右边直接写原因（Chrome 不支持某协议），
    // 而不是一句含糊的"不可用" —— 那是"为什么 30 个节点只有 1 个能用"的答案。
    el.append(
      cb,
      h('span', 'cname', row.name),
      h(
        'span',
        'cmeta',
        row.usable ? `${schemeLabel(row.scheme)} ${row.host}:${row.port}` : row.note
      )
    );
    if (row.note) el.title = row.note;
    box.appendChild(el);
  }
}

async function loadClashText(text, label) {
  const parsed = parseClashConfig(text);
  const rows = clashCandidates(parsed);
  if (!rows.length) throw new Error(t('opt.errNoClashNodes'));
  clashRows = rows.map((r) => ({ ...r, checked: false }));
  // 默认勾第一条能用的（通常是 Clash 本地端口）：最常见的那次操作一步到位
  const first = clashRows.find((r) => r.usable);
  if (first) first.checked = true;
  $('clash-picked').textContent = label;
  renderClashRows();
  paintProxySave();
  const usable = clashRows.filter((r) => r.usable).length;
  toast(t('opt.toastClashRead', { n: clashRows.length, usable }));
}

/** 导入选中的节点；返回 true 表示真的存进去了（调用方据此清表单）。 */
async function importClash(btn) {
  const picked = clashRows.filter((r) => r.usable && r.checked);
  if (!picked.length) {
    toast(t('opt.errReadFirst'), true);
    return false;
  }
  const done = await busy(btn, t('opt.importing'), async () => {
    const r = await send({
      type: 'SAVE_PROXIES',
      proxies: picked.map((c) => ({
        kind: 'fixed',
        name: c.name,
        scheme: c.scheme,
        host: c.host,
        port: c.port,
        username: c.username,
        password: c.password,
      })),
    });
    const failed = r.failed || [];
    toast(
      failed.length
        ? t('opt.toastImportPartial', { n: r.saved, failed: failed.length, first: failed[0] })
        : t('opt.toastImportDone', { n: r.saved })
    );
    return true;
  });
  return done === true;
}

/* ---------- 表单：重置 / 回填 ---------- */

function resetProxyForm() {
  proxyEditId = '';
  pacData = '';
  pacBytes = 0;
  pacFileName = '';
  clashRows = [];
  $('proxy-form-title').textContent = t('opt.addProxy');

  $('proxy-url').value = '';
  $('proxy-name').value = '';
  $('proxy-scheme').value = 'http';
  $('proxy-host').value = '';
  $('proxy-port').value = '';
  $('proxy-user').value = '';
  $('proxy-pass').value = '';
  $('proxy-pass').placeholder = t('opt.phPass');
  $('proxy-bypass').value = '';

  $('pac-source').value = 'url';
  $('pac-url').value = '';
  $('pac-name').value = '';
  $('pac-file').value = '';

  $('clash-source').value = 'url';
  $('clash-url').value = '';
  $('clash-file').value = '';
  $('clash-picked').textContent = t('opt.noFileYet');
  $('clash-list').innerHTML = '';

  syncPacSource();
  syncClashSource();
  setProxyKind('fixed');
}

function fillProxyForm(p) {
  resetProxyForm();
  proxyEditId = p.id;
  $('proxy-form-title').textContent = t('opt.editProxy');

  if (p.kind === 'pac') {
    setProxyKind('pac');
    $('pac-source').value = p.pacMode === 'local' ? 'local' : 'url';
    $('pac-url').value = p.pacMode === 'local' ? '' : p.pacUrl || '';
    $('pac-name').value = p.name || '';
    // 脚本内容不下发到界面：只记字节数。留空 = 不换脚本（后端沿用已存的那份）。
    pacBytes = Number(p.pacBytes) || 0;
    syncPacSource();
    if (p.pacMode === 'local') $('pac-pick').focus();
    else $('pac-url').focus();
    return;
  }

  setProxyKind('fixed');
  $('proxy-url').value = '';
  $('proxy-name').value = p.name || '';
  $('proxy-scheme').value = p.scheme || 'http';
  $('proxy-host').value = p.host || '';
  $('proxy-port').value = String(p.port || '');
  $('proxy-user').value = p.username || '';
  // 密码不下发到界面：留空 = 不改。要彻底去掉认证，把用户名也清空。
  $('proxy-pass').value = '';
  $('proxy-pass').placeholder = p.hasPassword ? t('opt.phPassKeep') : t('opt.phPass');
  $('proxy-bypass').value = (p.bypass || []).join(', ');
  $('proxy-cancel').classList.remove('hidden');
  paintProxySave();
  $('proxy-host').focus();
}

function fixedProxyPayload() {
  const proxy = {
    id: proxyEditId || undefined,
    kind: 'fixed',
    name: $('proxy-name').value.trim(),
    scheme: $('proxy-scheme').value,
    host: $('proxy-host').value,
    port: $('proxy-port').value,
    username: $('proxy-user').value.trim(),
    password: $('proxy-pass').value,
    bypass: $('proxy-bypass').value,
  };
  // SOCKS 的账号密码 Chrome 不支持，留着只会让人以为它生效了
  if (!schemeSupportsAuth(proxy.scheme)) {
    proxy.username = '';
    proxy.password = '';
  }
  return proxy;
}

function pacProxyPayload() {
  const local = $('pac-source').value === 'local';
  const base = {
    id: proxyEditId || undefined,
    kind: 'pac',
    name: $('pac-name').value.trim(),
    pacMode: local ? 'local' : 'url',
  };
  if (!local) {
    return { ...base, pacUrl: $('pac-url').value.trim() };
  }
  if (!pacData && !pacBytes) throw new Error(t('opt.errPickPacFile'));
  // 编辑时没重新选文件 → 送空串，后端沿用已存的那份（和密码框一个道理）
  return { ...base, pacData };
}

function bindProxy() {
  for (const s of PROXY_SCHEMES) $('proxy-scheme').appendChild(new Option(s.label, s.id));

  for (const btn of document.querySelectorAll('#proxy-kind .seg-btn')) {
    btn.addEventListener('click', () => setProxyKind(btn.dataset.kind));
  }

  $('proxy-freeze').addEventListener('change', async (e) => {
    const value = e.target.checked;
    try {
      await send({ type: 'SET_SETTINGS', patch: { proxyFreeze: value } });
      toast(
        value
          ? t('opt.toastFreezeOn')
          : t('opt.toastFreezeOff')
      );
    } catch (err) {
      e.target.checked = !value;
      toast(err.message, true);
    }
  });

  $('freeze-inactive').addEventListener('change', async (e) => {
    const value = e.target.checked;
    try {
      await send({ type: 'SET_SETTINGS', patch: { freezeInactive: value } });
      toast(
        value
          ? t('opt.toastFreezeAllOn')
          : t('opt.toastFreezeAllOff')
      );
    } catch (err) {
      e.target.checked = !value;
      toast(err.message, true);
    }
  });

  // 粘一条链接进来：解析得出来就填进去，解析不出来就明说，不猜
  $('proxy-fill').addEventListener('click', () => {
    const parsed = parseProxyText($('proxy-url').value);
    if (!parsed) {
      toast(t('opt.toastProxyUrlBad'), true);
      return;
    }
    $('proxy-scheme').value = parsed.scheme;
    $('proxy-host').value = parsed.host;
    $('proxy-port').value = String(parsed.port);
    $('proxy-user').value = parsed.username || '';
    $('proxy-pass').value = parsed.password || '';
    $('proxy-url').value = '';
    toast(t('opt.toastFilled'));
  });

  /* ---- PAC ---- */

  $('pac-source').addEventListener('change', syncPacSource);

  $('pac-check').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    await busy(btn, t('opt.checking'), async () => {
      const text = await readRemote($('pac-url').value.trim(), PAC_DATA_MAX, t('opt.whatScript'));
      if (!looksLikePac(text)) {
        throw new Error(t('opt.errNotPacUrl'));
      }
      toast(t('opt.toastPacOk', { size: fmtSize(text.length) }));
    });
  });

  $('pac-pick').addEventListener('click', () => $('pac-file').click());

  $('pac-file').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      if (file.size > PAC_DATA_MAX) {
        throw new Error(t('opt.errPacTooBig', { n: Math.round(PAC_DATA_MAX / 1024) }));
      }
      const text = await file.text();
      if (!looksLikePac(text)) throw new Error(t('opt.errNotPacFile'));
      pacData = text;
      pacBytes = 0;
      pacFileName = file.name;
      paintPacPicked();
      toast(t('opt.toastPacRead'));
    } catch (err) {
      pacData = '';
      pacFileName = '';
      paintPacPicked();
      toast(err.message, true);
    } finally {
      e.target.value = '';
    }
  });

  /* ---- Clash ---- */

  $('clash-source').addEventListener('change', syncClashSource);

  $('clash-load').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    await busy(btn, t('opt.reading'), async () => {
      const url = $('clash-url').value.trim();
      const text = await readRemote(url, CLASH_TEXT_MAX, t('opt.whatConfig'));
      await loadClashText(text, url);
    });
  });

  $('clash-pick').addEventListener('click', () => $('clash-file').click());

  $('clash-file').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      if (file.size > CLASH_TEXT_MAX) {
        throw new Error(t('opt.errTooBig', { what: t('opt.whatConfig'), n: Math.round(CLASH_TEXT_MAX / 1024) }));
      }
      await loadClashText(await file.text(), `${file.name} · ${fmtSize(file.size)}`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      e.target.value = '';
    }
  });

  /* ---- 保存 ---- */

  $('proxy-save').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (proxyKind === 'clash') {
      if (!(await importClash(btn))) return;
      resetProxyForm();
      // 留在「Clash 配置」这一档：刚导完一份，最常见的下一步是再读一份，
      // 弹回「一条代理」会让人以为操作被取消了。
      setProxyKind('clash');
      await loadProxies();
      return;
    }

    // 清表单放在 busy 之外：`withBusy` 结束时会把按钮文案还原成进来时的样子，
    // 在里面清掉的话，编辑态保存完会留下一颗写着「保存修改」的按钮 —— 表单已经是新建了。
    const saved = await busy(btn, t('common.saving'), async () => {
      const proxy = proxyKind === 'pac' ? pacProxyPayload() : fixedProxyPayload();
      const r = await send({ type: 'SAVE_PROXY', proxy });
      const state = r.state || {};
      toast(
        state.error
          ? t('opt.toastSavedNotApplied', { error: state.error })
          : proxyEditId
            ? t('opt.toastProxyUpdated')
            : t('opt.toastProxyAdded')
      );
      return true;
    });
    if (saved !== true) return;
    resetProxyForm();
    await loadProxies();
  });

  $('proxy-cancel').addEventListener('click', resetProxyForm);
}

/* ---------------------------------------------------------------- 站点表 */

function renderDomains(list) {
  const box = $('domains');
  box.innerHTML = '';
  setCount('domains-n', list.length, 'opt.countSites');

  if (!list.length) {
    box.appendChild(h('div', 'empty-row', t('opt.emptySites')));
    return;
  }

  for (const item of list) {
    const row = h('div', `trow${item.policy ? '' : ' dormant'}`);

    const left = h('div');
    left.appendChild(h('div', 'tname', item.domain));
    const meta = item.policy
      ? item.policy.lastWipeAt
        ? t('opt.lastWipe', { rel: fmtTime(item.policy.lastWipeAt) })
        : t('opt.neverWiped')
      : t('opt.disabled');
    left.appendChild(h('div', 'tmeta', meta));

    const sw = h('label', 'switch');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = item.policy ? !!item.policy.autoWipe : false;
    cb.addEventListener('change', async (e) => {
      const value = e.target.checked;
      try {
        await send({ type: 'SET_POLICY', domain: item.domain, patch: { autoWipe: value } });
        toast(
          value
            ? t('opt.toastAutoClearOn', { domain: item.domain })
            : t('opt.toastAutoClearOff', { domain: item.domain })
        );
      } catch (err) {
        e.target.checked = !value;
        toast(err.message, true);
      }
    });
    sw.appendChild(cb);

    const num = h('div', 'tnum', item.snapshots ? String(item.snapshots) : '—');

    const act = h('div', 'ta-r');
    const btn = h('button', 'btn btn-ghost btn-sm', item.policy ? t('opt.disable') : t('opt.enable'));
    btn.addEventListener('click', async () => {
      await busy(btn, '…', async () => {
        if (item.policy) {
          await send({ type: 'REMOVE_POLICY', domain: item.domain });
          toast(t('opt.toastSiteDisabled', { domain: item.domain }));
        } else {
          await send({ type: 'SET_POLICY', domain: item.domain, patch: {} });
          toast(t('opt.toastSiteEnabled', { domain: item.domain }));
        }
        await loadDomains();
        await loadOverview();
      });
    });
    act.appendChild(btn);

    row.append(left, sw, num, act);
    box.appendChild(row);
  }
}

async function loadDomains() {
  renderDomains(await send({ type: 'LIST_POLICIES' }));
}

/* ---------------------------------------------------------------- 快照加密 */

function renderVault(state) {
  const box = $('vault-state');
  box.innerHTML = '';

  if (!state.protected) {
    box.appendChild(h('span', 'vault-badge off', t('opt.vaultUnencrypted')));
    box.appendChild(h('div', 'row-d', t('opt.vaultIntro')));

    const form = h('div', 'vault-form');
    const p1 = document.createElement('input');
    p1.type = 'password';
    p1.placeholder = t('opt.phPassSet');
    const btn = h('button', 'btn btn-primary btn-sm', t('opt.enableEncryption'));
    btn.addEventListener('click', () =>
      busy(btn, t('opt.encrypting'), async () => {
        const s = await send({ type: 'VAULT_ENABLE', passphrase: p1.value });
        toast(t('opt.toastVaultOn'));
        renderVault(s);
      })
    );
    form.append(p1, btn);
    box.appendChild(form);
    return;
  }

  if (state.locked) {
    box.appendChild(h('span', 'vault-badge off', t('opt.vaultLocked')));
    box.appendChild(h('div', 'row-d', t('opt.vaultLockedSub')));
    const form = h('div', 'vault-form');
    const p = document.createElement('input');
    p.type = 'password';
    p.placeholder = t('opt.phPassphrase');
    const btn = h('button', 'btn btn-primary btn-sm', t('site.unlock'));
    btn.addEventListener('click', () =>
      busy(btn, '…', async () => {
        const s = await send({ type: 'VAULT_UNLOCK', passphrase: p.value });
        toast(t('opt.toastUnlocked'));
        renderVault(s);
      })
    );
    form.append(p, btn);
    box.appendChild(form);
    return;
  }

  box.appendChild(h('span', 'vault-badge on', t('opt.vaultOpen')));
  box.appendChild(h('div', 'row-d', t('opt.vaultOpenSub')));

  const form = h('div', 'vault-form');
  const oldP = document.createElement('input');
  oldP.type = 'password';
  oldP.placeholder = t('opt.phPassCurrent');
  const newP = document.createElement('input');
  newP.type = 'password';
  newP.placeholder = t('opt.phPassNew');
  const changeBtn = h('button', 'btn btn-ghost btn-sm', t('opt.changePass'));
  changeBtn.addEventListener('click', () =>
    busy(changeBtn, '…', async () => {
      const s = await send({ type: 'VAULT_CHANGE', oldPass: oldP.value, newPass: newP.value });
      toast(t('opt.toastPassChanged'));
      renderVault(s);
    })
  );
  form.append(oldP, newP, changeBtn);
  box.appendChild(form);

  const form2 = h('div', 'vault-form');
  const p2 = document.createElement('input');
  p2.type = 'password';
  p2.placeholder = t('opt.phPassphrase');
  const offBtn = h('button', 'btn btn-ghost btn-sm', t('opt.disableEncryption'));
  offBtn.addEventListener('click', () =>
    busy(offBtn, '…', async () => {
      const s = await send({ type: 'VAULT_DISABLE', passphrase: p2.value });
      toast(t('opt.toastVaultOff'));
      renderVault(s);
    })
  );
  form2.append(p2, offBtn);
  box.appendChild(form2);
}

async function loadVault() {
  renderVault(await send({ type: 'VAULT_STATE' }));
}

/* ------------------------------------------------------------ 加密备份 */

/*
 * 两个流程都**按需展开**：
 *
 *   导出：点「导出」→ 才出现"密码 + 再输一次"→ 确认导出
 *   导入：点「选择文件」→ 选中文件后才出现密码框 → 确认导入
 *
 * 为什么不让密码框常驻：一个空着的「密码（至少 8 位）」摆在那儿，
 * 读起来像"密码已经设好了"；而且它分不清是给导出用的还是给导入用的
 * （两个流程的密码完全无关，一个是新设的，一个是文件里那把）。
 *
 * 口令**只在内存里过一手**：不进 storage、不进日志、不写回输入框。
 * 流程一结束就清空并收起 —— 一次性的东西留在 DOM 里，下次打开设置页
 * 它还在那儿，用户会以为"这就是我备份的口令"。
 */
let pickedFile = null;

function setPickedFile(file) {
  pickedFile = file || null;
  const label = $('bk-file');
  label.textContent = pickedFile ? pickedFile.name : '';
  label.title = pickedFile ? pickedFile.name : '';
}

/** 展开 / 收起一块表单，并清掉里面的密码（收起时不留下半句口令）。 */
function toggleBackupForm(id, open) {
  const box = $(id);
  box.classList.toggle('hidden', !open);
  if (!open) {
    for (const input of box.querySelectorAll('input[type="password"]')) input.value = '';
  }
}

function closeBackupForms() {
  toggleBackupForm('bk-export-form', false);
  toggleBackupForm('bk-import-form', false);
}

function bindVaultActions() {
  /* ---------------- 导出：先要密码 ---------------- */
  $('bk-export-open').addEventListener('click', () => {
    const opening = $('bk-export-form').classList.contains('hidden');
    closeBackupForms();
    toggleBackupForm('bk-export-form', opening);
    if (opening) $('bk-export-pass').focus();
  });

  $('bk-export-cancel').addEventListener('click', () => toggleBackupForm('bk-export-form', false));

  $('bk-export-go').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const pass = $('bk-export-pass').value;
    const again = $('bk-export-pass2').value;
    /* 口令太短就别发请求：后台要先打包整份数据（几百条 cookie）才会检查长度，
       用户等完一圈才被拒；而且这条下限是 BACKUP_MIN_PASS 说了算，页面别自己
       再写一个 8 —— 两边写死两个数，改了一边就成了"提示说 8、其实要 10"。 */
    if (pass.length < BACKUP_MIN_PASS) {
      toast(t('bk.passShort'), true);
      $('bk-export-pass').focus();
      return;
    }
    /* 两次输入对不上就别发请求：口令错的话，导出的文件谁也打不开，
       而那时候用户已经把它存到别处去了。 */
    if (pass !== again) {
      toast(t('bk.passMismatch'), true);
      $('bk-export-pass2').focus();
      return;
    }
    await busy(btn, t('opt.exporting'), async () => {
      const r = await send({ type: 'BACKUP_EXPORT', password: pass });
      const stamp = new Date().toISOString().slice(0, 10);
      downloadJSON(`crisplogin-backup-${stamp}.json`, r.file);
      toggleBackupForm('bk-export-form', false);
      toast(t('opt.toastExported', { n: r.counts.snapshots }));
    });
  });

  /* ---------------- 导入：先选文件，再要密码 ---------------- */
  $('bk-import-open').addEventListener('click', () => $('file').click());

  $('file').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    // 清掉 value，否则再选**同一个文件**不会触发 change（浏览器认为没变过）
    e.target.value = '';
    if (!file) return;
    setPickedFile(file);
    closeBackupForms();
    toggleBackupForm('bk-import-form', true);
    $('bk-import-pass').focus();
  });

  $('bk-import-cancel').addEventListener('click', () => {
    setPickedFile(null);
    toggleBackupForm('bk-import-form', false);
  });

  $('bk-import-go').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (!pickedFile) {
      toast(t('opt.noFileYet'), true);
      return;
    }
    const pass = $('bk-import-pass').value;
    await busy(btn, t('opt.importing'), async () => {
      let envelope;
      try {
        envelope = JSON.parse(await pickedFile.text());
      } catch {
        // 不是 JSON：连"是不是本扩展的备份"都谈不上
        throw new Error(t('bk.foreign'));
      }
      /*
       * 先判重、再写。
       *
       * 整份备份里可能有几十条与库里同域名同名的快照，逐条问是不现实的 ——
       * 所以后台一次算清清单，这里问**一次**，然后把决定带回去。
       * 判重阶段一个字都不写：用户点「取消」时，库里不该有任何改动。
       */
      const plan = await send({ type: 'BACKUP_IMPORT', file: envelope, password: pass, plan: true });
      const decision = await decideConflict(plan.conflicts || []);
      if (!decision) return;

      const r = await send({
        type: 'BACKUP_IMPORT',
        file: envelope,
        password: pass,
        conflict: decision,
      });
      setPickedFile(null);
      toggleBackupForm('bk-import-form', false);
      toast(t('bk.imported', { c: r.containers, s: r.snapshots, p: r.proxies }));
      if (r.skipped) toast(t('opt.toastImportSkipped', { n: r.skipped }));
      await Promise.all([loadOverview(), loadProfiles(), loadDomains(), loadProxies()]);
    });
  });
}

/**
 * 页脚三个出口：官网 / 反馈 / 隐私政策。
 *
 * 地址全部来自打包期注入（[deploy] 的 site_url / feedback_url / privacy_url），
 * 所以 staging 与 production 会各指各的站点。`footerLinks()` 只返回**能用的**
 * 那几条 —— 一条都没有时把整行隐藏，而不是留一个空 <nav> 撑出间距。
 *
 * 文案走 `t()` 而不是写死在 HTML 里：换语言时 `applyI18n` 只认 `data-i18n`
 * 节点，而这些 <a> 是运行时生成的，得靠 repaintForLang 重画一遍。
 */
function renderFooterLinks() {
  const box = $('ft-links');
  if (!box) return;
  box.innerHTML = '';

  for (const link of footerLinks()) {
    const a = h('a', null, t(link.key));
    a.href = link.url;
    /* mailto 不开新标签页 —— 它不会导航走，开新页只会留下一个空白页。
       http(s) 一律新开：设置页是这个扩展唯一的窗口，跟着跳走就回不来了。 */
    if (opensNewTab(link.url)) {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
    box.appendChild(a);
  }

  box.classList.toggle('hidden', box.childElementCount === 0);
}

/* ---------------------------------------------------------------- 更新日志 */

/**
 * 设置页的更新日志栏：**只放当前这一版**的摘要。
 *
 * 完整时间线在官网 —— 设置页放一屏时间线，用户要往下滚过五个版本才能找到
 * 「我刚装的这版改了什么」，那不是文档，是流水账。所以这里只画 `changelogEntry(当前版本)`，
 * 再多给一个去官网看历史的出口。
 *
 * 数据来自 `shared/changelog.js`，渲染用它导出的 `renderEntry()` —— 和 popup 的升级弹窗
 * 是**同一个函数**。两处各写一份的结果，一定是「弹窗说改了 A、设置页说改了 B」。
 *
 * 层级：区块标题是 h2，所以版本号用 h3、分组小标题用 h4 —— 不跳级。
 * 换语言时要重画（日期写法跟着语言变），见 repaintForLang。
 */
function renderChangelog() {
  const box = $('changelog-list');
  if (!box) return;
  box.innerHTML = '';

  const entry = changelogEntry(manifestVersion());
  if (!entry) {
    /* 版本号在更新日志里查不到（开发中改了 manifest 还没写记录）：
       宁可整块不显示，也不要拿一条别的版本的记录顶上 —— 那是「版本 2.1.0
       下面写着 2.0.0 的内容」，比空着更难发现。 */
    $('changelog').classList.add('hidden');
    return;
  }
  $('changelog').classList.remove('hidden');

  box.appendChild(renderEntry(document, entry, {
    lang: currentLang(),
    versionHeading: 'h3',
    groupHeading: 'h4',
    limit: DIGEST_MAX,
  }));

  const more = $('changelog-more');
  if (!more) return;
  const url = changelogUrl(currentLang());
  more.classList.toggle('hidden', !url);
  if (url) more.href = url;
}

/* ---------------------------------------------------------------- 授权 */

function fmtDate(ts) {
  try {
    return new Date(ts).toLocaleDateString(currentLang(), {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return new Date(ts).toISOString().slice(0, 10);
  }
}

/**
 * 授权状态。
 *
 * 只画**后台算出来的结论**（`state`），不在这里重新判一次"有没有过期" ——
 * 两处判据迟早会分叉，那时用户看到的是"徽标写着 PRO，功能却在要钱"。
 */
function renderLicense(st) {
  const pro = st.plan === 'pro';
  const badge = $('lic-plan');
  badge.textContent = pro ? 'PRO' : 'FREE';
  badge.className = `plan ${pro ? 'is-pro' : 'is-free'}`;

  // 页头 logo 的角标 + 各功能名后面那把锁，都跟着同一个状态走
  applyPlan(pro);

  const box = $('lic-state');
  box.innerHTML = '';

  const LABEL = {
    active: ['on', t('lic.stateActive')],
    grace: ['off', t('lic.stateGrace')],
    expired: ['off', t('lic.stateExpired')],
    revoked: ['off', t('lic.stateRevoked')],
    unbound: ['off', t('lic.stateBound')],
  };
  /*
   * 免费版不画状态徽标：标题右边那个 FREE 已经说完了，再加一行「免费版」
   * 是把同一件事说两遍。只有"本来该是 PRO、但现在不是"的四种状态才需要解释。
   */
  const mark = LABEL[st.state];
  if (mark) box.appendChild(h('span', `vault-badge ${mark[0]}`, mark[1]));

  /* 有效期：0 = 永久，那时不画这一行 —— 「永不过期」是默认期待，
     写出来反而像在强调"我可能会过期"。宽限期也不单独算一个日期：
     徽标已经写着「宽限期」，这里给的是授权本身到哪一天。 */
  if (pro && st.expiresAt) {
    box.appendChild(h('div', 'lic-meta', t('lic.expires', { date: fmtDate(st.expiresAt) })));
  }

  /*
   * 输入框与按钮是**同一个状态的两面**：
   *
   *   未激活 → 可编辑的输入框 + 「激活」
   *   已激活 → **只读**的文本框（内容就是那把码）+ 「取消激活」
   *
   * 以前是"输入框 + 激活 + 另有一颗「停用本浏览器」"，两颗按钮并排，
   * 用户得先判断哪一颗是"反操作"。一个状态配一个动作，就没有这个问题。
   */
  const input = $('lic-code');
  input.readOnly = pro;
  input.classList.toggle('is-ro', pro);
  /* 已激活时输入框显示那把码；未激活时只在空着时回填，别覆盖用户正在输入的东西 */
  if (pro && st.code) input.value = st.code;
  else if (st.code && !input.value) input.value = st.code;

  const btn = $('lic-activate');
  btn.dataset.mode = pro ? 'off' : 'on';
  btn.textContent = pro ? t('lic.deactivate') : t('lic.activate');
  btn.classList.toggle('btn-primary', !pro);
  btn.classList.toggle('btn-ghost', pro);
  btn.disabled = false;

  /*
   * 「能力边界」里那行限额说明。
   *
   * 数字必须来自 `st.limits`（后台的 LIMITS），不能写死在 HTML 的
   * data-i18n-args 里 —— 改一个数就得记得改两处，而这里正是"改一个数"的地方。
   * 免费档才显示：PRO 的 limits 全是 0（不限），照着填会写出"免费版：0 个自定义容器"。
   */
  const note = $('lim-free');
  if (note) {
    const lim = st.limits || {};
    note.textContent = pro
      ? ''
      : t('lim.free', {
          c: Number(lim.containers) || 0,
          s: Number(lim.snapshots) || 0,
          p: Number(lim.proxies) || 0,
        });
    note.classList.toggle('hidden', pro);
  }
}

async function loadLicense() {
  renderLicense(await send({ type: 'LICENSE_STATE' }));
}

function bindLicense() {
  $('lic-activate').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    /*
     * 取消激活：本地清掉授权，不联网（席位由服务端按 LRU 管）。
     * 一次点击就执行，不再"再点一次确认" —— 它只是把本机变回免费版，
     * 一条数据都不删，随时可以重新激活。
     */
    if (btn.dataset.mode === 'off') {
      /* 文案由 renderLicense 在 busy 结束**之后**写：withBusy 结束会把
         textContent 还原成进来时的那句，提前写会被它盖掉。 */
      const st = await busy(btn, t('common.working'), async () => {
        const s = await send({ type: 'LICENSE_DEACTIVATE' });
        toast(t('lic.deactivated'));
        return s;
      });
      if (st) renderLicense(st);
      return;
    }

    const code = $('lic-code').value.trim();
    if (!code) {
      toast(t('lic.needCode'), true);
      $('lic-code').focus();
      return;
    }
    const st = await busy(btn, t('common.working'), async () => {
      const s = await send({ type: 'LICENSE_ACTIVATE', code });
      toast(t('lic.activated'));
      return s;
    });
    if (st) renderLicense(st);
  });

  $('lic-buy').addEventListener('click', () => {
    /* 没注入购买地址（源码 / 调试构建）时不给一个点了没反应的按钮 */
    if (!configLooksInjected() || !LICENSE_CFG.buyUrl) return;
    chrome.tabs.create({ url: LICENSE_CFG.buyUrl });
  });
}

/* ---------------------------------------------------------------- 危险区 */

function bindDanger() {
  armButton($('purge-all'), t('opt.run'), async () => {
    const btn = $('purge-all');
    await busy(btn, t('opt.clearing'), async () => {
      const reports = await send({ type: 'PURGE_ALL' });
      const cookies = reports.reduce((n, r) => n + r.cookies, 0);
      const hist = reports.reduce((n, r) => n + r.history, 0);
      toast(t('opt.toastPurged', { sites: reports.length, cookies, history: hist }));
    });
  });

  armButton($('clear-form'), t('opt.run'), async () => {
    await busy($('clear-form'), '…', async () => {
      await send({ type: 'CLEAR_FORM_DATA' });
      toast(t('opt.toastFormsCleared'));
    });
  });

  armButton($('clear-all'), t('opt.run'), async () => {
    await busy($('clear-all'), t('opt.wiping'), async () => {
      await send({ type: 'CLEAR_EVERYTHING' });
      toast(t('opt.toastAllCleared'));
    });
  });
}

/* ---------------------------------------------------------------- 启动 */

/**
 * 量一次吸顶导航的高度，写进 `--nav-h`。
 *
 * 锚点跳转靠它算落点（见 options.css 里 `.sec` 的 `scroll-margin-top`）：
 * 不量的话只能把 46 写死在 CSS 里，而那个数其实由「导航里那几个词有多高」
 * 决定 —— 换一门语言、或者用户把浏览器最小字号调大，它就不再是 46 了。
 * 量一次的代价是一次布局读取，比"偶尔差几像素、标题又被盖住"划算。
 */
function syncNavHeight() {
  const nav = document.querySelector('.nav');
  if (!nav) return;
  document.documentElement.style.setProperty('--nav-h', `${nav.getBoundingClientRect().height}px`);
}

/**
 * 版本号从 manifest 读，不在 HTML 里写死。
 *
 * 写死过一次，然后就和 `manifest.json` 脱了节：页面底部还挂着 v4.2.0，
 * 扩展已经是 4.3.0 —— 用户报 bug 时报的版本号是错的，等于把排查带偏。
 * 所有 `[data-version]` 一次填完，页头和页脚不会各写一份。
 */
function paintVersion() {
  let v = '';
  try {
    v = `v${chrome.runtime.getManifest().version}`;
  } catch {
    v = 'v—';
  }
  for (const el of document.querySelectorAll('[data-version]')) el.textContent = v;
}

/** 裸版本号（`2.1.0`，不带 v）—— 查更新日志记录要用它，和 `paintVersion` 同一个来源。 */
function manifestVersion() {
  try {
    return chrome.runtime.getManifest().version || '';
  } catch {
    return '';
  }
}

/* 语言变了要重画的那些视图。
   只重跑"只读渲染"那五个：loadDefaults / loadSettings 画的是开关状态，
   和语言无关，重跑反而会把用户正在改的勾选拨回去。 */
async function repaintForLang() {
  await Promise.all([
    loadOverview(),
    loadProfiles(),
    loadDomains(),
    loadProxies(),
    loadVault(),
    loadLicense(),
  ]);
  /* 页脚链接是运行时生成的 <a>，applyI18n 碰不到它们的文案 —— 得重画一遍 */
  renderFooterLinks();
  /* 更新日志同理：条目和日期都是渲染时取的词 */
  renderChangelog();
  /* 「同名导入：一律覆盖」那一行也是运行时拼的 */
  paintConflictPref();
}

async function main() {
  /* 先铺语言再绑事件：标签里**不留原文**（留着就是第二份真源），
     所以 applyI18n 之前这些节点是空的。它必须在任何渲染之前跑完，
     否则第一次 render 会把 key 当成文案画到界面上。 */
  await bootI18n();
  /* 导航的字是上面这一步才填进去的 —— 量高度必须排在它后面 */
  syncNavHeight();
  /* 吸顶导航的投影只在滚动之后出现（见 ui.css 的 `.nav.is-lifted`） */
  watchBarLift(document.querySelector('.nav'));

  onLangChange((code) => {
    applyI18n(document);
    /* 换语言 = 换掉导航里那九个词，行盒可能跟着变，落点得重算 */
    syncNavHeight();
    /* 下拉框自己不会因为 applyI18n 改变选中项（选项是语言名，不翻译），
       但从别的窗口改了语言时这里要跟上 */
    const sel = $('lang-select');
    if (sel) sel.value = code;
    /* 动态文案（时间、计数、表格里的按钮）都是渲染时取的词，得重画一遍 */
    repaintForLang().catch(() => {});
  });

  paintVersion();
  /* 页脚链接不依赖任何 RPC：地址是打包期注入的常量，先画出来 ——
     否则后台还没响应时页脚是空的，看起来像"少了一行"。 */
  renderFooterLinks();
  /* 更新日志不依赖任何 RPC（数据就在包里），先画出来 —— 后台慢的时候
     这一栏不该是空的。 */
  renderChangelog();
  bindLanguage();
  bindDefaults();
  bindSettings();
  bindTheme();
  bindVaultActions();
  bindLicense();
  bindDanger();
  bindProxy();

  try {
    await Promise.all([
      loadOverview(),
      loadProfiles(),
      loadDefaults(),
      loadSettings(),
      loadDomains(),
      loadProxies(),
      loadVault(),
      loadLicense(),
    ]);
  } catch (e) {
    toast(e.message || String(e), true);
  }

  if (location.hash) {
    const target = document.querySelector(location.hash);
    if (target) setTimeout(() => target.scrollIntoView({ behavior: 'smooth', block: 'start' }), 140);
  }
}

main();
