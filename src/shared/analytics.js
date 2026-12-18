/**
 * src/shared/analytics.js —— 功能使用统计（GA4 Measurement Protocol）
 *
 * ── 为什么不用 gtag.js ────────────────────────────────────────────────
 * MV3 的 CSP 禁止加载远程脚本。官网那套「动态插入 googletagmanager.com/gtag/js」
 * 在扩展里根本跑不起来（控制台一行 CSP 报错，然后静默无数据）。所以扩展改成
 * **直发** Measurement Protocol：一个 POST 到 /mp/collect，不带 cookie、不加载
 * 任何第三方代码。代价是没有 gtag 的自动采集（page_view / scroll 那些）——
 * 那些本来也不该有：扩展没有"页面"，用户在意的是**功能有没有被用到**。
 *
 * ── 三条硬规则 ────────────────────────────────────────────────────────
 *   1. **没配就一个请求都不发。** `[analytics]` 的 id / secret 任一为空，
 *      或者测量 ID 形状不对（比如填了老的 UA-），整个模块退化成空操作。
 *      开发期 / 测试里永远走这条路 —— 所以 `npm test` 不会往 Google 打请求。
 *   2. **绝不发内容，只发形状。** 参数里只有动作名、成不成功、是不是被 PRO 拦下、
 *      免费还是 PRO。页面 URL / 标题 / 域名 / 快照内容 / 授权码一个字节都不出本机。
 *      白名单在 TRACKED_ACTIONS，参数在 sanitize() 里逐项过。
 *   3. **统计失败不能影响功能。** track() 是同步的、不返回 Promise、内部吞掉
 *      一切异常 —— 统计挂了最多是少一条数据，绝不能让「切号失败」变成
 *      「切号成功但界面报错」。
 *
 * ── 为什么在后台发，不在页面发 ────────────────────────────────────────
 * 所有功能都收敛到后台的消息路由（src/background/app.js 的 onMessage），
 * 在那里挂一次就覆盖了 popup / 侧边栏 / 设置页 / 右键菜单四个入口。
 * 页面各自埋点的后果是"新加一个入口忘了埋"，而那种漏是看不出来的。
 */

/**
 * 打包期注入的对象字面量（kind: 'json'，源码里**不带引号**）。
 *
 * 直接跑源码时 `__CG_ANALYTICS_CFG__` 这个标识符根本不存在，裸引用会抛
 * ReferenceError 把整个模块带崩 —— 所以必须先 `typeof` 再取值。
 * 这是全仓库唯一一种"注入成对象"的占位符，别的都是字符串。
 */
const RAW = (typeof __CG_ANALYTICS_CFG__ !== 'undefined' && __CG_ANALYTICS_CFG__) || null;

export const ANALYTICS_CFG = Object.freeze({
  /* 三道一起判，不只信 `enabled`：配置构建那边已经这么算过一次了，这里是
     第二道闸。多一道的代价是一个 && ，收益是"哪天有人手工改配置对象"
     也不会变成对着 GA4 打 403 的半套请求。 */
  enabled: !!(RAW && RAW.enabled && RAW.id && RAW.secret),
  id: String((RAW && RAW.id) || ''),
  secret: String((RAW && RAW.secret) || ''),
  endpoint: String((RAW && RAW.endpoint) || 'https://www.google-analytics.com/mp/collect'),
  debug: !!(RAW && RAW.debug),
  /* 版本 / 目标 / 环境由配置一并注入（见 tools/lib/config.mjs 的 analyticsOf）。
     不在源码里各写一个占位符：那三个值本来就是「打包时才知道」的，
     与统计配置同一批，多一个占位符就多一处可能忘改的地方。 */
  app: Object.freeze({
    version: String((RAW && RAW.app && RAW.app.version) || ''),
    target: String((RAW && RAW.app && RAW.app.target) || ''),
    env: String((RAW && RAW.app && RAW.app.env) || ''),
  }),
});

/**
 * 会进统计的动作白名单。
 *
 * 只收**会改变状态**的动作：读接口（STATUS / OVERVIEW / PROFILES / SESSIONS /
 * PROXIES / GET_SETTINGS…）是界面自己轮询的，埋进来只会把报表灌满噪声，
 * 而且它们每秒都在跑 —— 一个 popup 开着就能把当天的配额打穿。
 *
 * 名字用 SCREAMING_CASE（与 app.js 的 case 一致，抄错一眼能看出来），
 * 上报前统一转成 `cg_snake_case`：GA4 的事件名只认小写字母 / 数字 / 下划线，
 * 且 `cg_` 前缀能避开 GA4 的保留名（session_start / app_remove 那些）。
 */
export const TRACKED_ACTIONS = Object.freeze([
  // 容器
  'CREATE_SESSION', 'COPY_SESSION', 'RENAME_SESSION', 'SET_SESSION_COLOR', 'DELETE_SESSION',
  'ACTIVATE_SESSION', 'SET_SESSION_UA', 'OPEN_IN_SESSION', 'OPEN_SITE_IN_SESSION',
  // 出口代理
  'SAVE_PROXY', 'SAVE_PROXIES', 'DELETE_PROXY', 'SET_SESSION_PROXY',
  // 快照 / 切号 / 清理
  'CAPTURE', 'CREATE_SNAPSHOT', 'UPDATE_SNAPSHOT', 'COPY_SNAPSHOT', 'RESTORE_SNAPSHOT',
  'DELETE_SNAPSHOT', 'RENAME_SNAPSHOT', 'SWITCH', 'LOGOUT', 'LOGOUT_SNAPSHOT', 'WIPE',
  // 站点托管 / 默认策略
  'SET_POLICY', 'REMOVE_POLICY', 'SET_DEFAULTS',
  // 快照库加密
  'VAULT_ENABLE', 'VAULT_UNLOCK', 'VAULT_CHANGE', 'VAULT_DISABLE',
  // 备份
  'BACKUP_EXPORT', 'BACKUP_IMPORT',
  // 单条快照（导出 / 导入一个账号）
  'SNAPSHOT_EXPORT', 'SNAPSHOT_IMPORT',
  // 授权
  'LICENSE_ACTIVATE', 'LICENSE_DEACTIVATE',
  // 危险操作
  'PURGE_ALL', 'CLEAR_EVERYTHING', 'CLEAR_FORM_DATA',
  // 界面入口（看用户从哪儿进来）
  'OPEN_OPTIONS', 'OPEN_SIDE_PANEL',
  // 评价引导
  'REVIEW_SNOOZE', 'REVIEW_RATED',
]);

const TRACKED = new Set(TRACKED_ACTIONS);

/** GA4 自定义参数值上限 100 字符；超了会被整条丢掉（不是截断）。 */
const MAX_PARAM_LEN = 100;
/** 一个请求最多带这么多条事件（GA4 的硬上限是 25）。 */
const MAX_BATCH = 25;
/** client_id 落盘的键。扩展自己命名空间，别和 store.js 的 KEYS 混。 */
const CLIENT_ID_KEY = 'cg.analytics.clientId';
/** plan 缓存多久。统计维度差几十秒没关系，别为了它每次动作读一遍存储。 */
const PLAN_TTL_MS = 60_000;

/** `CREATE_SESSION` → `cg_create_session`。GA4 只认小写 + 数字 + 下划线。 */
export function eventName(action) {
  return 'cg_' + String(action || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

/** 去掉空值、压平布尔、截断长字符串。只允许原始类型 —— 对象会把 GA4 的请求打回 400。 */
function sanitize(params) {
  const out = {};
  for (const key of Object.keys(params || {})) {
    const v = params[key];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'boolean') out[key] = v ? 'yes' : 'no';
    else if (typeof v === 'number') out[key] = Number.isFinite(v) ? v : 0;
    else {
      const s = String(v);
      out[key] = s.length > MAX_PARAM_LEN ? s.slice(0, MAX_PARAM_LEN) : s;
    }
  }
  return out;
}

function randomId() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
  } catch {
    /* 老环境没有 randomUUID，落到下面 */
  }
  // 非加密随机就够：这个 id 只用来在 GA 里把同一个安装的会话串起来
  return `${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * @param {object} chromeApi  需要 storage.local（存 client_id）
 * @param {object} [opts]
 * @param {() => Promise<'free'|'pro'>} [opts.getPlan]  取当前档位（可选）
 */
export function createAnalytics(chromeApi, opts = {}) {
  const cfg = ANALYTICS_CFG;
  const getPlan = typeof opts.getPlan === 'function' ? opts.getPlan : null;

  let queue = [];
  let flushing = false;
  let scheduled = false;
  let clientId = '';
  let plan = '';
  let planAt = 0;

  const usable = () => cfg.enabled
    && !!cfg.id && !!cfg.secret
    && typeof fetch === 'function';

  async function currentPlan() {
    if (!getPlan) return '';
    const now = Date.now();
    if (plan && now - planAt < PLAN_TTL_MS) return plan;
    try {
      plan = String((await getPlan()) || '');
      planAt = now;
    } catch {
      plan = '';
    }
    return plan;
  }

  async function currentClientId() {
    if (clientId) return clientId;
    try {
      const got = await chromeApi.storage.local.get(CLIENT_ID_KEY);
      clientId = String((got && got[CLIENT_ID_KEY]) || '');
      if (!clientId) {
        clientId = randomId();
        await chromeApi.storage.local.set({ [CLIENT_ID_KEY]: clientId });
      }
    } catch {
      /* 存储不可用（无痕 / 配额满）：这一次用内存里的临时 id，下次再试 */
      clientId = randomId();
    }
    return clientId;
  }

  /**
   * 一个请求带走队列里的全部事件。
   *
   * 失败**不重排队**：GA4 挂掉的时候重排就是死循环，而统计丢几条远好过
   * 一个 SW 被自己的重试拖住。
   */
  async function flush() {
    if (flushing || !queue.length) return;
    flushing = true;
    const batch = queue.splice(0, MAX_BATCH);
    try {
      const id = await currentClientId();
      const url = `${cfg.endpoint}?measurement_id=${encodeURIComponent(cfg.id)}`
        + `&api_secret=${encodeURIComponent(cfg.secret)}`;
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // client_id 是 GA4 唯一的"会话"锚点；engagement_time_msec 让它进实时报表
        body: JSON.stringify({ client_id: id, events: batch }),
        // keepalive：SW 可能在这一拍之后就被回收，普通 fetch 会被掐断
        keepalive: true,
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      });
    } catch {
      /* 网络 / 被拦 / 配额：都不该影响调用方 */
    } finally {
      flushing = false;
      if (queue.length) schedule();
    }
  }

  /** 攒到下一个宏任务再发：一次 SAVE_PROXIES 里的多条事件合成一个请求。 */
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      flush();
    }, 0);
  }

  /**
   * 记一条事件。**同步、不抛、不返回 Promise。**
   *
   * 返回 Promise 会诱使调用方 `await` 它 —— 一次统计把「点一下按钮」拖慢
   * 一个 RTT，而且网络不通时会拖到超时。
   */
  function track(action, params) {
    if (!usable()) return;
    if (!action) return;
    const name = eventName(action);
    queue.push({
      name,
      params: sanitize({
        // 每条都带：实时报表要它，否则事件会挂在"未知会话"下
        engagement_time_msec: 1,
        ...params,
      }),
    });
    if (queue.length > MAX_BATCH * 4) queue = queue.slice(-MAX_BATCH * 4);
    schedule();
  }

  /**
   * 记一次 RPC 结果。白名单外的动作直接忽略。
   * @param {string} action 消息 type（app.js 的 case 名）
   * @param {{ ok: boolean, code?: string }} result
   */
  function trackAction(action, result) {
    if (!usable() || !TRACKED.has(action)) return;
    const ok = !!(result && result.ok);
    const code = String((result && result.code) || '');
    const base = { outcome: ok ? 'ok' : 'error' };
    /* code 只有几个约定值（PRO / LICENSE / VAULT_LOCKED / pass…）。把 PRO 单列，
       是因为"点了付费功能被拦下"是转化漏斗里最关键的那一步。 */
    if (!ok && code) base.reason = code;

    /* 档位要读一次存储，而 track 必须同步 —— 所以整条事件丢进微任务里补，
       调用方（消息路由）不会被拖住。补不到档位就少一个维度，照样发。 */
    Promise.resolve()
      .then(() => currentPlan())
      .then((p) => track(action, p ? { ...base, plan: p } : base))
      .catch(() => track(action, base));
  }

  /** 启动事件：一次 SW 生命周期一条，带版本 / 目标 / 环境 / 档位。 */
  function trackStart() {
    if (!usable()) return;
    Promise.resolve()
      .then(() => currentPlan())
      .then((p) => {
        track('app_start', {
          extension_version: cfg.app.version,
          build_target: cfg.app.target,
          build_env: cfg.app.env,
          plan: p || '',
        });
      })
      .catch(() => {});
  }

  return {
    enabled: usable(),
    cfg,
    track,
    trackAction,
    trackStart,
    /** 只给测试 / 卸载前收尾用；正常路径不需要手动调。 */
    flush,
  };
}
