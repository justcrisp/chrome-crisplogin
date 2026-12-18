/**
 * PRO licensing: state machine plus activate, deactivate and server refresh.
 *
 * Same chain as keyword-masker (keym), minus the offline code path:
 *
 *   Online code (CLG-… / ICG-…)
 *     POST {apiBase}{basePath}/api/verify → {ok, jwt, expiresAt, inGrace}
 *     The token must be verified locally with the ES256 public key before it is
 *     stored. After that, heartbeats refresh it from the server.
 *     Revocation and unbinding are a downgrade, not deletion of the user's licence
 *     code (the code is deleted only when the server says it does not exist).
 *
 * Why verification lives in the service worker and not the popup:
 *   · The popup disappears as soon as it closes, which cuts the request off.
 *   · There should be exactly one place allowed to send this request (see the
 *     comment in lib/online-license.js).
 *
 * ⚠ Three places that look skippable but cause bugs:
 *   1. `state` must be persisted to storage, not kept only in memory. An MV3
 *      service worker is reclaimed after tens of seconds; once the in-memory
 *      "revoked" flag is wiped, the UI flips back to PRO.
 *   2. Server refreshes must be throttled. The service worker re-runs its top-level
 *      code on every wake, and clicking the icon, opening the popup or switching
 *      tabs all wake it. Without throttling it floods the licence server.
 *   3. Only a successful server refresh can move a downgraded state back to active.
 *      Flipping back just because "the local token still verifies" turns a single
 *      5xx into "downgraded, then alive again on the next wake", which makes the
 *      revocation delay depend on when the service worker happens to be reclaimed.
 */
import { KEYS } from './store.js';
import { LICENSE_CFG, configLooksInjected, onlineLicense } from '../shared/license.js';
import { t } from '../shared/i18n.js';

/**
 * 免费档能做的事。0 = 不限。界面拿它画 "1/1"、后台拿它拦新增。
 *
 * 数值来自 login.config.toml 的 [behavior]（打包期注入）。直接跑源码时那三个
 * 标识符**根本不存在**，所以每个都要用 `typeof` 守卫取兜底值 ——
 * 把占位符当**实参**传给 limitOf() 是不行的：实参在调用前就求值，
 * 未声明的标识符会抛 ReferenceError，整个模块连带 popup 一起打不开。
 * （与 LICENSE_CFG 里 refreshMinutes / graceDays 同一个套路。）
 *
 * 改免费档只改配置，别在这里改数字：界面上那句 "1/1" 读的是同一份值。
 */
const FREE_CONTAINERS = (typeof __CG_FREE_MAX_CONTAINERS__ !== 'undefined')
  ? Number(__CG_FREE_MAX_CONTAINERS__) : 1;
const FREE_SNAPSHOTS = (typeof __CG_FREE_MAX_SNAPSHOTS__ !== 'undefined')
  ? Number(__CG_FREE_MAX_SNAPSHOTS__) : 3;
const FREE_PROXIES = (typeof __CG_FREE_MAX_PROXIES__ !== 'undefined')
  ? Number(__CG_FREE_MAX_PROXIES__) : 1;

export const LIMITS = Object.freeze({
  free: Object.freeze({ containers: FREE_CONTAINERS, snapshots: FREE_SNAPSHOTS, proxies: FREE_PROXIES }),
  pro: Object.freeze({ containers: 0, snapshots: 0, proxies: 0 }),
});

/**
 * 这份授权记录此刻算不算 PRO。
 *
 * state 是 background 根据验签结果写下的权威结论，比本地时钟可信：
 *   · revoked / unbound → 否；
 *   · grace → 是（宽限期由服务器算，不看本地时钟）；
 *   · expired → 否；
 *   · 老记录没有 state → 按过期时间判断（0 = 永久）。
 *
 * 抽成纯函数是为了能被单测直接喂一张表 —— 它是全产品唯一一处
 * "有没有付钱"的判据，写错一个分支就是把付费功能送给所有人。
 */
export function licensePro(rec) {
  if (!rec || rec.plan !== 'pro') return false;
  if (rec.state === 'revoked' || rec.state === 'unbound') return false;
  if (rec.state === 'grace') return true;
  if (rec.state === 'expired') return false;
  const exp = Number(rec.expiresAt) || 0;
  return exp === 0 || exp > Date.now();
}

/** 界面用的那份摘要。**不含**令牌、设备号以外的任何秘密。 */
export function licenseView(rec) {
  const pro = licensePro(rec);
  const state = !rec ? 'free' : String(rec.state || (pro ? 'active' : 'expired'));
  return {
    plan: pro ? 'pro' : 'free',
    state: rec ? state : 'free',
    // 授权码给设置页回显（用户要能核对"我填的是哪把"）。它本来就是用户自己的东西。
    code: rec ? String(rec.code || '') : '',
    tier: rec ? String(rec.tier || '') : '',
    expiresAt: rec ? Number(rec.expiresAt) || 0 : 0,
    inGrace: !!(rec && rec.inGrace),
    verifiedAt: rec ? Number(rec.verifiedAt) || 0 : 0,
    limits: pro ? LIMITS.pro : LIMITS.free,
  };
}

export function createLicense({ chrome, store }) {
  let attemptAt = 0;

  const ready = () => configLooksInjected();

  async function read() {
    const rec = await store.get(KEYS.license, null);
    return rec && typeof rec === 'object' ? rec : null;
  }

  async function write(rec) {
    await store.set(KEYS.license, rec || null);
  }

  async function marker() {
    return String((await store.get(KEYS.licenseMarker, '')) || '');
  }

  async function clearMarker() {
    await store.del(KEYS.licenseMarker);
  }

  async function graceUntil() {
    return Number((await store.get(KEYS.graceUntil, 0)) || 0);
  }

  async function state() {
    return { ready: ready(), ...licenseView(await read()) };
  }

  async function isPro() {
    return licensePro(await read());
  }

  /** 当前档位的限额（0 = 不限）。 */
  async function limits() {
    return (await isPro()) ? LIMITS.pro : LIMITS.free;
  }

  /* ------------------------------------------------------------ 状态折算 */

  /**
   * 把「本地令牌 / 宽限期 / 服务端标记」折算成界面认识的 state。只读本地，不发请求。
   *
   * ⚠ 只有一次成功的回源才能把降级状态升回 active —— 见文件头第 3 条。
   */
  async function syncState() {
    const rec = await read();
    if (!rec) return null;
    if (!ready()) return rec;

    const L = onlineLicense();
    const deviceId = await L.getDeviceId();
    const mark = await marker();
    const local = await L.isLocalTokenValid(LICENSE_CFG.jwtPublicKeyPem, deviceId);
    const grace = await graceUntil();

    let next;
    if (mark === 'revoked' || mark === 'unbound') next = mark;
    else if (rec.state === 'revoked' || rec.state === 'unbound') next = rec.state;
    else if (local.usable && local.payload && local.payload.act === true && rec.state !== 'expired') {
      // inGrace 是**上一次回源**时服务器给的：续费宽限期内仍可用，但要提醒续费
      next = rec.inGrace ? 'grace' : 'active';
    } else if (local.reason === 'expired' && grace > Date.now()) {
      next = 'grace';
    } else {
      next = 'expired';
    }

    if (rec.state !== next) {
      rec.state = next;
      await write(rec);
    }
    return rec;
  }

  /** 回源周期（分钟）= min(心跳, JWT 剩余寿命)。拿不到剩余寿命时就是心跳。 */
  async function desiredRefreshMinutes() {
    const L = onlineLicense();
    const secondsLeft = await L.secondsUntilExpiry(LICENSE_CFG.jwtPublicKeyPem);
    const want = L.nextRefreshMinutes({
      secondsLeft,
      heartbeatMin: LICENSE_CFG.refreshMinutes,
    });
    return want == null ? LICENSE_CFG.refreshMinutes : want;
  }

  async function lastAttemptAt() {
    const saved = Number((await store.get(KEYS.licenseAttempt, 0)) || 0);
    return Math.max(attemptAt, saved);
  }

  /**
   * 记账必须在**发请求之前**：并发唤醒时两边都读到旧时间戳，节流就形同虚设。
   */
  async function markAttempt() {
    attemptAt = Date.now();
    await store.set(KEYS.licenseAttempt, attemptAt);
  }

  async function refreshDue() {
    const last = await lastAttemptAt();
    if (!last) return true;
    return Date.now() - last >= (await desiredRefreshMinutes()) * 60000;
  }

  /** 远程吊销是终态：服务器那边这张码已经作废，再按心跳去问只是白打请求。 */
  async function revokedLocally() {
    const rec = await read();
    if (rec && rec.state === 'revoked') return true;
    return (await marker()) === 'revoked';
  }

  /**
   * 排下一次回源。
   *
   * ⚠ 必须**幂等**：`chrome.alarms.create` 对同名闹钟是「取消并重建」，
   * 无条件重建等于把计时清零 —— SW 被唤醒得比闹钟周期还频繁时，闹钟**永远不响**。
   * 所以周期没变就原样留着，只有周期真的变了才重建。
   */
  async function schedule() {
    try {
      if (!ready()) return;
      if (!(chrome.alarms && chrome.alarms.create)) return;
      const rec = await read();
      if (!rec) return;
      if (await revokedLocally()) return;
      const want = await desiredRefreshMinutes();
      const existing = chrome.alarms.get ? await chrome.alarms.get(LICENSE_CFG.alarm) : null;
      const have = existing && typeof existing.periodInMinutes === 'number'
        ? existing.periodInMinutes
        : null;
      if (have !== null && Math.abs(have - want) < 1e-6) return;
      // 算周期这段时间里状态可能刚被改掉（回源和排期是并发跑的两条链）
      const fresh = await read();
      if (!fresh) return;
      if (await revokedLocally()) return;
      chrome.alarms.create(LICENSE_CFG.alarm, { periodInMinutes: want });
    } catch {
      /* 排不上只是晚一点回源，不影响"现在能不能用" */
    }
  }

  /* ---------------------------------------------------------------- 回源 */

  /**
   * 回源换令牌。bind 一律 false：只有用户点「激活」才允许绑定设备 ——
   * 心跳顺手绑定的话，官网刚解绑的设备下一次刷新就把席位抢回去了。
   */
  async function refresh({ force = false } = {}) {
    const rec = await read();
    if (!rec) return null;
    if (!ready()) return rec;
    if (rec.state === 'revoked') return rec; // 死码不再回源
    if (!force && !(await refreshDue())) return syncState();

    const L = onlineLicense();
    const deviceId = await L.getDeviceId();
    await markAttempt();

    const r = await L.verifyWithServer({
      apiBase: LICENSE_CFG.apiBase,
      basePath: LICENSE_CFG.basePath,
      licenseKey: rec.code,
      deviceId,
      publicKeyPem: LICENSE_CFG.jwtPublicKeyPem,
      bind: false,
    });

    if (r.ok) {
      // 令牌里的 act 才是"有没有授权"的唯一判据：验签通过 ≠ 授权成立
      const act = !!(r.payload && r.payload.act === true);
      if (act) rec.plan = 'pro';
      rec.tier = r.plan || rec.tier || 'pro';
      rec.expiresAt = r.expiresAt || rec.expiresAt || 0;
      rec.inGrace = !!r.inGrace;
      rec.verifiedAt = Date.now();
      rec.deviceId = deviceId;
      rec.state = !act ? 'expired' : r.inGrace ? 'grace' : 'active';
      await write(rec);
      // 一次成功回源就清掉「上次为什么被降级」：不清的话，用户去官网重新绑定之后
      // 界面还按 unbound 把他按在免费档里，而服务器明明已经放行了。
      await clearMarker();
      await schedule();
      return rec;
    }

    if (r.revoked) {
      // 死码不留：留着只会让设置页挂着一句"已失效"而输入框空空如也
      await write(null);
      try {
        chrome.alarms && chrome.alarms.clear && chrome.alarms.clear(LICENSE_CFG.alarm);
      } catch {
        /* ignore */
      }
      return null;
    }

    // 这台设备没绑在这张码上：码是好的，**必须留着** —— 用户去官网解绑后
    // 本地还认得出这把码；本地令牌由 lib 自己清掉了。
    if (r.needsDeviceBinding) {
      rec.state = 'unbound';
      rec.inGrace = false;
      await write(rec);
      return rec;
    }

    // 服务器说"没这个码"：它从来就不是有效授权，本地不留
    if (r.reason === 'license_not_found') {
      await write(null);
      try {
        await onlineLicense().clearJwt();
      } catch {
        /* ignore */
      }
      await clearMarker();
      return null;
    }

    // 连不上服务器：宽限期由 lib 判定（只有"本来就有有效令牌"才进），
    // 这里只把本地状态折算出来 —— 绝不凭空补一个窗口。
    if (r.serverDown) return syncState();

    // 其余都是服务器**明确**的否定：不进宽限期，直接降级；下一次成功回源才恢复。
    // 宽限期还要本地窗口真的没到期才算 —— 服务器说"在宽限期里"而窗口已经被清掉时，
    // 不能凭一句话就放行。
    rec.verifiedAt = Date.now();
    rec.inGrace = !!r.inGrace && (await graceUntil()) > Date.now();
    rec.state = rec.inGrace ? 'grace' : 'expired';
    await write(rec);
    return rec;
  }

  /* ---------------------------------------------------------------- 激活 */

  /** 把服务器 / 网络的各种失败折成一句人话（界面只显示这一句）。 */
  function failReason(r) {
    const why = String((r && r.reason) || '');
    if (why === 'revoked') return t('lic.errRevoked');
    if (why === 'needs_device_binding') return t('lic.errBound');
    if (why === 'expired') return t('lic.errExpired');
    if (why === 'license_not_found' || why === 'invalid' || why === 'empty') {
      return t('lic.errInvalid');
    }
    if (r && r.serverDown) return t('lic.errNetwork');
    return t('lic.errOther');
  }

  /** 用户点「激活」。返回 { ok, license?, reason? }。 */
  async function activate(rawCode) {
    const code = String(rawCode || '').trim();
    if (!code) return { ok: false, reason: t('lic.errInvalid') };
    if (!onlineLicense().looksLikeOnlineKey(code)) {
      return { ok: false, reason: t('lic.errInvalid') };
    }
    if (!ready()) {
      // 只有「没打包就直接装上去」会走到这里：tools/build.mjs --check 会拦住
      // 空 apiBase / 空公钥。给开发一句 console，界面不为此多一条文案。
      console.warn('[crisplogin] license config is not injected; activation is unavailable');
      return { ok: false, reason: t('lic.errOther') };
    }

    const L = onlineLicense();
    // 设备号一律用 lib 那一个（sync + local 双写，重装 / 换设备还能找回来）。
    // 这里**不要**自己再生成一个：服务端认的是激活时上报的那个，
    // 换一个等于告诉服务器"这台没绑定"，所有已付费用户升级后都会被踢回免费版。
    const deviceId = await L.getDeviceId();

    const r = await L.verifyWithServer({
      apiBase: LICENSE_CFG.apiBase,
      basePath: LICENSE_CFG.basePath,
      licenseKey: L.normalizeOnlineKey(code),
      deviceId,
      publicKeyPem: LICENSE_CFG.jwtPublicKeyPem,
      bind: true,
    });
    if (!r.ok) return { ok: false, reason: failReason(r) };

    const rec = {
      code: L.normalizeOnlineKey(code),
      // 界面只认 'pro'（单一付费档）；具体套餐放 tier 里给详情展示
      plan: 'pro',
      tier: r.plan || 'pro',
      expiresAt: r.expiresAt || 0,
      inGrace: !!r.inGrace,
      state: r.inGrace ? 'grace' : 'active',
      activatedAt: Date.now(),
      verifiedAt: Date.now(),
      deviceId,
    };
    await write(rec);
    await clearMarker();
    await schedule();
    return { ok: true, license: licenseView(rec) };
  }

  /**
   * 取消激活：**纯本地**，不联网。
   *
   * 新契约里没有"释放席位"的接口，所以这里也不该编一个：席位由服务端按 LRU 管，
   * 这台机器不点取消、直接去别的机器激活，最久没用的那台也会被自动淘汰。
   * 好处顺带一个：网络不好也能取消成功。
   */
  async function deactivate() {
    await write(null);
    try {
      await onlineLicense().clearJwt();
    } catch {
      /* ignore */
    }
    await clearMarker();
    try {
      chrome.alarms && chrome.alarms.clear && chrome.alarms.clear(LICENSE_CFG.alarm);
    } catch {
      /* ignore */
    }
    return { ok: true };
  }

  /**
   * 启动时挂一次：先排期，再"补一次回源"（到期才真的发）。
   * 不 await —— SW 的启动路径不该等一次网络往返。
   */
  function start() {
    if (!ready()) return;
    schedule().catch(() => {});
    refresh({ force: false }).catch(() => {});
  }

  return {
    state,
    isPro,
    limits,
    read,
    refresh,
    schedule,
    activate,
    deactivate,
    start,
    ready,
  };
}
