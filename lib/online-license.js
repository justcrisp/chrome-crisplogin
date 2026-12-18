/**
 * lib/online-license.js —— 在线授权的客户端原语
 *
 * 这套东西解决的是「服务器说什么就信什么」的问题。最初的激活逻辑是：
 *   POST 一次 → 看 data.ok === true 就把 PRO 写进本地。
 * 两个洞：
 *   · 响应没有任何签名 —— 能改 HTTP 响应的人（企业代理、恶意 DNS、hosts）
 *     返回 {"ok":true,"expiresAt":0} 就能永久解锁；
 *   · 激活之后再也不回源 —— 退款 / 后台吊销在本地永远不生效。
 *
 * 现在是：
 *   POST /api/verify → {ok, jwt, expiresAt, inGrace} → **本地用公钥验 ES256**
 *   验签通过才落库；之后按心跳周期回源换新令牌；吊销是「降级」而不是删数据。
 *
 * 【必须是普通脚本，不能写 export】
 *   这个文件与 crispip（multiple-pip）的同名文件**逐行同构**，由
 *   test/license-parity.test.mjs 钉住 —— 它用 new Function 载入两边，
 *   出现 export / import 会直接 SyntaxError，那层保护就没了。
 *   统一挂到 root.CgOnlineLicense。
 *
 *   CrispLogin 的扩展是 ESM（service worker 是 "type":"module"），所以入口这样写：
 *     import '../lib/online-license.js';        // 副作用：挂上命名空间
 *     const L = self.CgOnlineLicense;
 *   一个 IIFE 文件在 ESM 里是完全合法的模块（只是没有导出）。
 *   src/shared/license.js 就是那层薄门面，别在页面里直接摸全局。
 *
 * 占位符（打包时由 tools/build.mjs 注入，见 login.config.toml 的 [license]）：
 *   __CG_LICENSE_GRACE_DAYS__
 * 这里用 typeof 守卫而不是裸引用：直接跑源码（测试 / 调试）时拿到兜底值，
 * 不会因为占位符没注入就抛 ReferenceError。
 */
(function (root) {
  'use strict';

  const GRACE_DAYS = (typeof __CG_LICENSE_GRACE_DAYS__ !== 'undefined')
    ? (Number(__CG_LICENSE_GRACE_DAYS__) || 7) : 7;

  /* 存储键。都带 cg 前缀，避免和容器 / 快照 / 代理那些键混在一起，
     也方便排查时一眼看出这是授权链路的。 */
  const STORAGE_DEVICE = 'cgDeviceId';
  const STORAGE_JWT = 'cgJwt';
  const STORAGE_GRACE = 'cgGraceUntil';
  const STORAGE_STATE = 'cgLicenseState';

  /* ------------------------------------------------------------------ *
   * 授权码形状
   *
   * 必须与 Worker 的 worker/src/lib/license-key.js 完全一致：
   *   CLG → 外部渠道销售（支付 webhook 生成）
   *   ICG → 内部使用（admin 后台生成：员工自用 / 测试 / 客服补偿）
   * 两者都是**在线码**，都要走 /api/verify，差别只在来源。
   *
   * 不是这个形状的码一律当无效码 —— CrispLogin 没有离线码这条路，
   * 所以这里漏一个前缀，那一类码的用户就会看到「授权码无效」，
   * 而服务器那边一切正常。
   * ------------------------------------------------------------------ */
  const KEY_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  const KEY_CLASS = KEY_ALPHABET.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
  const KEY_PREFIXES = ['CLG', 'ICG'];
  const KEY_RE = new RegExp('^(?:' + KEY_PREFIXES.join('|') + ')(-[' + KEY_CLASS + ']{4}){4}$');

  function normalizeOnlineKey(key) {
    return String(key || '').trim().toUpperCase().replace(/[\s_]/g, '');
  }

  function looksLikeOnlineKey(key) {
    return KEY_RE.test(normalizeOnlineKey(key));
  }

  /** 'CLG' → 'external'，'ICG' → 'internal'；认不出返回 null（不参与判定） */
  function keyKind(key) {
    const s = normalizeOnlineKey(key);
    const i = s.indexOf('-');
    if (i <= 0) return null;
    const head = s.slice(0, i);
    if (KEY_PREFIXES.indexOf(head) === -1) return null;
    return head === 'ICG' ? 'internal' : 'external';
  }

  /** 与 worker/src/lib/paths.js 的 basePathOf 同一套规则 */
  function normalizeBasePath(v) {
    const raw = String(v == null ? '' : v).trim();
    if (!raw || raw === '/') return '';
    const withLeading = raw.charAt(0) === '/' ? raw : '/' + raw;
    return withLeading.replace(/\/+$/, '');
  }

  /* ------------------------------------------------------------------ *
   * base64url / UTF-8 / 公钥
   * ------------------------------------------------------------------ */
  function b64uToBytes(str) {
    const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function importPublicKey(publicKeyPem) {
    const b64 = String(publicKeyPem)
      .replace(/-----BEGIN [^-]+-----/, '')
      .replace(/-----END [^-]+-----/, '')
      .replace(/\s+/g, '');
    return crypto.subtle.importKey(
      'spki', b64uToBytes(b64),
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']
    );
  }

  /**
   * 校验 ES256 JWT。
   * JWS 的 ES256 签名段是 "r.s"（含一个点），所以 split('.') 得到的是
   * 4 段而不是 3 段 —— 按 3 段解析会把签名截断，验签永远失败。
   */
  async function verifyJwt(token, publicKeyPem) {
    try {
      const parts = String(token).split('.');
      if (parts.length < 3) return { ok: false, reason: 'malformed' };

      const h = parts[0], p = parts[1];
      const sig = parts.slice(2).join('.');
      if (!h || !p) return { ok: false, reason: 'malformed' };

      let header;
      try {
        header = JSON.parse(new TextDecoder().decode(b64uToBytes(h)));
      } catch (e) {
        return { ok: false, reason: 'malformed' };
      }
      // 先锁死算法再看签名：alg=none 必须报 bad_alg，而不是笼统的 malformed
      if (header.alg !== 'ES256') return { ok: false, reason: 'bad_alg' };
      if (!sig) return { ok: false, reason: 'malformed' };

      const [r, s] = sig.split('.');
      if (!r || !s) return { ok: false, reason: 'malformed' };

      // JOSE{r,s} → WebCrypto 需要的 P1363(r||s)
      const rb = b64uToBytes(r), sb = b64uToBytes(s);
      const raw = new Uint8Array(64);
      raw.set(rb, 0);
      raw.set(sb, 32);

      const key = await importPublicKey(publicKeyPem);
      const ok = await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' }, key, raw,
        new TextEncoder().encode(`${h}.${p}`)
      );
      if (!ok) return { ok: false, reason: 'bad_signature' };

      const payload = JSON.parse(new TextDecoder().decode(b64uToBytes(p)));
      const now = Math.floor(Date.now() / 1000);
      if (typeof payload.exp === 'number' && payload.exp <= now) {
        return { ok: false, reason: 'expired', payload };
      }
      return { ok: true, payload };
    } catch (e) {
      return { ok: false, reason: 'malformed' };
    }
  }

  /* ------------------------------------------------------------------ *
   * deviceId
   * ------------------------------------------------------------------ */
  async function getDeviceId() {
    // 优先 sync：重装 / 换设备后仍能找回同一台「设备」，不会白占一个席位
    let id = null;
    try { id = (await chrome.storage.sync.get([STORAGE_DEVICE]))[STORAGE_DEVICE] || null; } catch (e) {}
    if (!id) {
      try { id = (await chrome.storage.local.get([STORAGE_DEVICE]))[STORAGE_DEVICE] || null; } catch (e) {}
    }
    if (!id) {
      id = 'dev_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24);
      try { await chrome.storage.sync.set({ [STORAGE_DEVICE]: id }); } catch (e) {}
      try { await chrome.storage.local.set({ [STORAGE_DEVICE]: id }); } catch (e) {}
    }
    return id;
  }

  /* ------------------------------------------------------------------ *
   * 状态推导
   * ------------------------------------------------------------------ */
  function computeState(serverPayload, jwtPayload, graceUntil, nowMs) {
    const now = Number(nowMs) || Date.now();

    // 服务器明确说吊销了 —— 最高优先级，哪怕本地令牌还没过期
    if (serverPayload && serverPayload.reason === 'revoked') {
      return { state: 'revoked', paid: false, inGrace: false };
    }
    if (!jwtPayload) {
      return { state: 'unactivated', paid: false, inGrace: false };
    }

    const exp = jwtPayload.exp ? jwtPayload.exp * 1000 : null;
    if (exp && exp <= now) {
      return { state: 'expired', paid: false, inGrace: graceUntil > now, graceUntil };
    }

    const inGrace = !!(serverPayload && serverPayload.inGrace);
    return {
      state: inGrace ? 'expiring' : 'active',
      paid: jwtPayload.act === true,
      inGrace,
      plan: jwtPayload.plan,
      deviceId: jwtPayload.deviceId,
      features: jwtPayload.features || [],
    };
  }

  /** 本地已存 JWT 是否仍然可用（避免每次都打服务器） */
  async function isLocalTokenValid(publicKeyPem, deviceId) {
    let jwt = null;
    try { jwt = (await chrome.storage.local.get([STORAGE_JWT]))[STORAGE_JWT] || null; } catch (e) {}
    if (!jwt) return { usable: false, reason: 'no_token' };

    const res = await verifyJwt(jwt, publicKeyPem);
    if (!res.ok) return { usable: false, reason: res.reason };

    // 令牌必须属于本机，否则一台机器能复用另一台的
    if (deviceId && res.payload.deviceId && res.payload.deviceId !== deviceId) {
      return { usable: false, reason: 'device_mismatch' };
    }
    return { usable: true, payload: res.payload };
  }

  /* ------------------------------------------------------------------ *
   * 与 Worker 通信
   * ------------------------------------------------------------------ */

  /**
   * 服务器返回的 expiresAt → 毫秒时间戳。
   *
   * /api/verify 回的是**库里那个 ISO 字符串**（`fresh.expires_at`）。
   * `Number('2027-01-01T…')` 是 NaN，落库后就变成 0 —— 而 0 在界面上的含义是
   * 「永久」，订阅用户会看到自己买断了。所以数字 / ISO 两种形状都在这里收敛成
   * 毫秒，授权记录里**只有一种类型**。
   */
  function toMs(v) {
    if (!v) return 0;
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    const ms = Date.parse(String(v));
    return Number.isFinite(ms) ? ms : 0;
  }

  async function verifyWithServer(o) {
    const {
      apiBase, basePath, licenseKey, deviceId, publicKeyPem,
      bind = false, timeoutMs = 12000,
    } = o || {};

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);

    try {
      const url = `${String(apiBase || '').replace(/\/+$/, '')}${normalizeBasePath(basePath)}/api/verify`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenseKey,
          deviceId,
          /* bind 的语义：
               true  = 用户刚点「激活」，服务端真正绑定这台设备（含 LRU 腾位）；
               不传  = 只读刷新，**绝不写绑定**。混在一起的话，官网刚解绑的
                       设备下一次心跳就会把席位自动绑回去。 */
          bind: bind === true,
          userAgent: navigator.userAgent,
          platform: navigator.platform,
          extensionVersion: chrome.runtime.getManifest().version,
        }),
        signal: ctrl.signal,
      });

      if (!res.ok) {
        // 服务器明确报错：没有任何鉴权依据，也**不能**进宽限期
        return {
          ok: false,
          reason: res.status >= 500 ? 'server_error' : `http_${res.status}`,
          status: res.status,
          serverDown: false,
          inGrace: false,
        };
      }

      const data = await res.json();

      if (data.ok && data.jwt) {
        // 服务器给的令牌必须本地复验一遍才落库 —— 这正是这套改动存在的理由
        const local = await verifyJwt(data.jwt, publicKeyPem);
        if (!local.ok) {
          return { ok: false, reason: 'server_jwt_invalid:' + local.reason, serverDown: false, inGrace: false };
        }
        if (local.payload.deviceId && local.payload.deviceId !== deviceId) {
          return { ok: false, reason: 'server_jwt_device_mismatch', serverDown: false, inGrace: false };
        }
        await saveJwt(data.jwt, !!data.inGrace);
        return {
          ok: true, data, payload: local.payload,
          inGrace: !!data.inGrace,
          plan: local.payload.plan,
          expiresAt: toMs(data.expiresAt),
        };
      }

      if (data.reason === 'revoked') {
        await markRevoked();
        return { ok: false, reason: 'revoked', revoked: true, serverDown: false, inGrace: false, data };
      }

      // 这台设备没绑在这张码上：刚买还没激活，或在官网被移除了。
      // 两种都意味着「现在不能用」，必须立刻清掉本地令牌。
      if (data.needsDeviceBinding) {
        await markRevoked('unbound');
        return {
          ok: false, reason: 'needs_device_binding', needsDeviceBinding: true,
          unbound: true, serverDown: false, inGrace: false, data,
        };
      }

      // 宽限期由服务器判定：它知道真实到期时间，也不依赖本地时钟
      if (data.reason === 'expired') {
        const inGrace = !!data.inGrace && await ensureGraceWindow();
        return { ok: false, reason: 'expired', serverDown: false, inGrace, data };
      }

      return { ok: false, reason: data.reason || 'unknown', serverDown: false, inGrace: false, data };
    } catch (e) {
      // 网络异常：只有「之前确实拿到过有效令牌」才延续宽限期
      const inGrace = await enterGraceIfPreviouslyValid(publicKeyPem);
      /* reason 用 'network_error'（与 crispip 的 lib/online-license.js 逐字一致）：
         这个串会一路透到界面的错误文案，两个产品对同一件事必须叫同一个名字。 */
      return { ok: false, reason: 'network_error', serverDown: true, inGrace, error: String(e && e.message) };
    } finally {
      clearTimeout(timer);
    }
  }

  /* ------------------------------------------------------------------ *
   * 持久化
   * ------------------------------------------------------------------ */
  /**
   * 落一张新令牌 + 按服务器口径重开 / 清零宽限窗口。
   *
   * ⚠ 这里**不写** STORAGE_STATE（那是我方给「吊销 / 解绑」留的标记）。
   * 早期版本在这里顺手写 `'active' / 'expiring'`，等于让「一次成功回源」和
   * 「清掉失败标记」变成同一个副作用 —— 看着能用，但读代码的人会以为
   * STORAGE_STATE 有两个写入方。与 crispip 一致：成功回源要恢复状态，
   * 就由调用方**显式**清标记（app.js 的 refreshLicense 成功分支）。
   */
  async function saveJwt(jwt, inGrace) {
    try { await chrome.storage.local.set({ [STORAGE_JWT]: jwt }); } catch (e) {}
    const graceUntil = inGrace ? Date.now() + GRACE_DAYS * 24 * 3600 * 1000 : 0;
    try { await chrome.storage.local.set({ [STORAGE_GRACE]: graceUntil }); } catch (e) {}
  }

  async function clearJwt() {
    try { await chrome.storage.local.remove([STORAGE_JWT]); } catch (e) {}
    try { await chrome.storage.local.set({ [STORAGE_GRACE]: 0 }); } catch (e) {}
  }

  /**
   * 吊销 / 解绑：清令牌，并留下一个「上次为什么被降级」的标记。
   *
   * 标记只给调用方排期用（见 app.js 的 licenseRevokedLocally）：
   * 吊销是终态，不该再按心跳回源。**授权码清不清不在这里决定** ——
   * 吊销（revoked）连码一起清，解绑（unbound）必须留码
   * （用户去官网解绑之后还要能认出这把码）。
   */
  async function markRevoked(state) {
    await clearJwt();
    try {
      await chrome.storage.local.set({ [STORAGE_STATE]: state === 'unbound' ? 'unbound' : 'revoked' });
    } catch (e) {}
  }

  /** 之前是否真的拿到过有效令牌（宽限期的前提是「本来有授权」） */
  async function hadValidTokenBefore(publicKeyPem) {
    if (!publicKeyPem) return false;
    let jwt = null;
    try { jwt = (await chrome.storage.local.get([STORAGE_JWT]))[STORAGE_JWT] || null; } catch (e) {}
    if (!jwt) return false;
    const res = await verifyJwt(jwt, publicKeyPem);
    return res.ok || res.reason === 'expired';
  }

  async function ensureGraceWindow() {
    let cur = 0;
    try { cur = (await chrome.storage.local.get([STORAGE_GRACE]))[STORAGE_GRACE] || 0; } catch (e) {}
    if (cur > Date.now()) return true;
    try {
      await chrome.storage.local.set({ [STORAGE_GRACE]: Date.now() + GRACE_DAYS * 24 * 3600 * 1000 });
    } catch (e) {}
    return true;
  }

  /**
   * 只有「之前确实拿到过有效令牌」的人才有资格进宽限期。
   * 以前这里是「没有就凭空补一个窗口」，于是任何一次失败（包括服务器 500）
   * 都会变成「已激活」—— 宽限期必须是有授权的人的特权，不是通用兜底。
   */
  async function enterGraceIfPreviouslyValid(publicKeyPem) {
    let cur = 0;
    try { cur = (await chrome.storage.local.get([STORAGE_GRACE]))[STORAGE_GRACE] || 0; } catch (e) {}
    if (cur > Date.now()) return true;
    if (!(await hadValidTokenBefore(publicKeyPem))) return false;
    return ensureGraceWindow();
  }

  /* ------------------------------------------------------------------ *
   * 定时刷新
   * ------------------------------------------------------------------ */
  const MIN_REFRESH_MIN = 1;

  /**
   * 下一次回源的间隔（分钟）= min(心跳周期, JWT 剩余寿命)。
   *   · 心跳周期是**吊销延迟的上限**，不能拉长；
   *   · JWT 剩余寿命是**下限**：令牌一过期本地就降级，必须赶在它之前换新的。
   */
  function nextRefreshMinutes(o) {
    const opt = o || {};
    const heartbeat = Number(opt.heartbeatMin);
    if (!(heartbeat > 0)) return null;
    const left = opt.secondsLeft;
    if (typeof left !== 'number' || !isFinite(left)) return heartbeat;
    const ttlMin = Math.ceil(Math.max(0, left) / 60);
    return Math.max(MIN_REFRESH_MIN, Math.min(heartbeat, ttlMin));
  }

  /** 本地 JWT 还剩多少秒过期；没有令牌 / 验签不过 / 没有 exp → null */
  async function secondsUntilExpiry(publicKeyPem) {
    let jwt = null;
    try { jwt = (await chrome.storage.local.get([STORAGE_JWT]))[STORAGE_JWT] || null; } catch (e) {}
    if (!jwt || !publicKeyPem) return null;
    const res = await verifyJwt(jwt, publicKeyPem);
    if (!res.payload || typeof res.payload.exp !== 'number') return null;
    return res.payload.exp - Math.floor(Date.now() / 1000);
  }

  const CgOnlineLicense = {
    GRACE_DAYS,
    KEY_PREFIXES,
    verifyJwt,
    getDeviceId,
    computeState,
    isLocalTokenValid,
    verifyWithServer,
    saveJwt,
    clearJwt,
    markRevoked,
    nextRefreshMinutes,
    secondsUntilExpiry,
    normalizeOnlineKey,
    looksLikeOnlineKey,
    keyKind,
    normalizeBasePath,
  };

  root.CgOnlineLicense = CgOnlineLicense;
  if (typeof module !== 'undefined' && module.exports) module.exports = CgOnlineLicense;
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this));
