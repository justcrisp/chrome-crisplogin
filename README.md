# CrispLogin — Login Specialist

**English** | [简体中文](README.zh-CN.md)

**The browser is a login channel, not a vault for login state.**

CrispLogin is a Chrome extension (Manifest V3) built around three ideas:

1. **Several accounts on one site, switch with one click** — no incognito window, no logging out and back in.
2. **Close the tab and you're done** — for managed sites, when the last tab for a domain closes, its cookies, site storage and history go with it.
3. **One exit per container** — proxies are attached to containers, so switching containers switches the egress IP. Cookies are isolated; IPs should not still be linked.

Everything runs in normal windows — **CrispLogin never uses Chrome incognito windows**. Custom containers open tabs in the current window by default (optionally in a dedicated normal window) and are isolated by a DNR virtual cookie jar plus a namespaced page-storage shim; closing one clears only its own virtual data. The default container is a Chrome tab group that shares the real cookie store and settles on the "auto-clean" switch.

The second idea also finishes the job for local client logins (`gh`, `gcloud`, `aws`, VS Code): the provider redirects back to `localhost`, you close that tab, and the session is gone. **No extra "cleanup" hook is needed — closing the tab is the cleanup.**

![Popup](docs/shot-popup.png)

## Three scenarios

### 1. Several accounts on one site

You have a SaaS console: a work account `alice@company.com` and a personal account `alice@gmail.com`.

- Sign in with the work account → click the extension → **Save current account**. It becomes a snapshot.
- Click **Switch to new account** → the current session is saved back to the snapshot, the browser's cookies are cleared, and the page lands on the sign-in screen.
- Sign in with the personal account → **Save current account** again.
- From now on, clicking a snapshot switches to that account — no password re-entry.
- Want the work account by default? Set it as "switch on open" in settings.

Closing a tab is **not** archiving: to keep an account, click **Save current account** before closing (or use "Switch to new account", which saves first and then wipes).

![Options](docs/shot-options.png)

### 2. Local client login — the browser shouldn't remember you afterwards

```
You:      gcloud auth login
Browser:  Google sign-in page → pick the work account → consent
Google:   302 to http://localhost:8085/?code=4/0A...
gcloud:   exchanges the code for a token — done
Browser:  ...still signed in as your work account.
```

All you have to do is **close that tab**. For a custom container you don't even need to pre-register `accounts.google.com`: closing the container wipes every domain it touched. Next login starts clean, and the browser itself holds nobody's identity — it opens and closes the door, but does not live inside.

Why closing the tab is enough: these flows always end by closing the tab, and the close action is a signal the user provides — it cannot misfire. One pitfall is handled: a tab is tracked by **every domain it touched**, not by where it ended up, so a tab that lands on `127.0.0.1` after the redirect still gets the provider (`accounts.google.com`) wiped.

### 3. The next person on the same machine

For managed sites, closing the last tab clears cookies, site storage and history for that domain. The next person sees a signed-out site and no address-bar autocomplete for your paths.

## Two kinds of containers

Neither is a Chrome incognito window, and neither creates a Chrome profile. They differ in where data lives and when it is cleared:

| | Custom container | Default container |
| --- | --- | --- |
| Where it runs | Tabs in the current window (optionally a separate normal window) | A Chrome tab group in the current window |
| Cookies | Per-container virtual jar injected by DNR per tab | Chrome's real cookie store |
| Page storage | `localStorage` / `sessionStorage` / `IndexedDB` / `CacheStorage` namespaced per container; `document.cookie` / CookieStore API via shadow cookies | Real site data |
| When cleared | On close, or when the container's last tab for that domain closes | When the last tab for that domain closes and "auto-clean" is on |
| History | Cleared for the domain when the container closes | Governed by the auto-clean / delete-history setting |
| Snapshots | Create / update / copy / switch / delete / sign out; stores virtual cookies + namespaced storage | Same, with real cookies + real storage |
| Affects other containers | Never touches real cookies or site data | Shared store; only cleared when it is the last one |

## Snapshots belong to containers

A snapshot belongs to exactly **the container that created it** — ownership is enforced in the data layer (`vault.list / open / update / remove / clone`), not just filtered in the UI. Deleting a container deletes its snapshots. Closing a tab never creates a snapshot silently; only "Save current account" persists one. Snapshots can optionally be encrypted with a passphrase (AES-256-GCM, PBKDF2-SHA256, 250k iterations, key kept in memory only).

## Per-container egress: proxies

Cookie isolation alone leaves one thing shared: the **egress IP**. So proxies attach to **containers**, not tabs:

- All tabs of a container share one exit; switching containers switches the exit.
- A proxy entry is reusable: either a fixed server (protocol / host / port / optional credentials / bypass list) or a PAC script (URL or local file). Several containers can point at the same entry.
- A "Clash config" tab imports a YAML subscription and turns selected nodes into ordinary fixed-server entries. Local `mixed-port` / `port` / `socks-port` is listed first (the only exit that is guaranteed to work); `http` / `https` / `socks5` / `socks4` nodes are usable; other protocols (SS / VMess / Trojan / Hysteria) are listed but marked unusable, with the reason.
- Chrome's proxy setting is **profile-wide** (`chrome.proxy.settings`), so only the **active tab's** container proxy is in effect at any moment. Background tabs, timers and service-worker fetches use the current active tab's exit; switching does not reload already-open pages.
- To prevent the "next request leaks to the new exit" race, other containers whose exit differs from the active one are **frozen** (DNR `block` per tabIds) — default on, with the order "block first, then switch". Pages may show network errors while frozen; that is the trade-off.
- Proxy auth is handled via `webRequest.onAuthRequired` for HTTP / HTTPS proxies; Chrome does not support SOCKS username/password. The default bypass list is `<local>` so localhost callbacks (the local-client login flow) never go through the proxy.
- Proxy credentials are stored in plain text in local `chrome.storage.local` (never in exports or snapshots) — this is stated in the UI. If that is not acceptable, use a system-level local proxy instead.

## How custom containers isolate data

No Chrome profile is available and MV3 cannot create incognito stores, so isolation is two layers:

1. **Network layer — DNR virtual cookie jar.** Each tab of a custom container is mapped to its session. Session rules remove the real `Cookie` header on requests, strip `Set-Cookie` from responses, and inject cookies from the container's virtual jar. `webRequest.onHeadersReceived` observes `Set-Cookie` and writes into the jar kept in `chrome.storage.session` (gone when the browser closes).
2. **Page layer — MAIN-world storage shim** at `document_start`: `localStorage` / `sessionStorage` are proxied with a per-container prefix; `indexedDB` and `caches` get a container namespace while pages still see their original names; `document.cookie` and CookieStore API use shadow cookies; `storage` events are filtered to the page's own namespace. Pages in the default container cannot enumerate internal `__crisplogin_` keys either.

Wiping a custom container never calls `chrome.cookies` or `browsingData` on real data — it only clears its virtual jar, namespaced storage, history and (optionally) HTTP cache.

## Switch = save → wipe → load; close = settle

```
Save: write current cookies + storage into the snapshot
Wipe: freeze tabs → clear cookies → clear site data → clear history
Load: write target snapshot cookies back, then content script restores localStorage
```

Tabs are frozen first so page JS stops before the wipe (otherwise heartbeats write the session straight back). Closing the last tab for a domain runs the same settle logic per container: default container checks the whole browser; custom container checks only its own tabs for that domain.

## Capability boundaries

This section matters more than the feature list:

- **Not a Chrome profile, not an incognito window.** Same browser process, same network stack, same fingerprint surface. DNR + page shim is what an extension can do, not kernel-level isolation.
- **Workers are not guaranteed to be isolated.** Service Worker / SharedWorker / Dedicated Worker storage and SW-initiated requests are not covered by the per-tab DNR rules.
- **DNR cookie semantics are not a full RFC simulation.** `Path` / `SameSite` / CHIPS `Partitioned` boundaries are only approximated in the page APIs. Do not treat custom containers as an adversarial security sandbox.
- **Pages can bypass shims.** Native getters grabbed directly from prototypes, or uncovered browser APIs, can still reach real data.
- **First-paint races.** `window.open` tabs and iframes may read real storage in the very first document before the async shim config arrives; a reload settles them.
- **Server-side sessions are not revoked.** Clearing local cookies is not signing out; sign out on the site first. Same for local clients: tokens already issued stay valid until revoked at the provider.
- **Fingerprint / IP.** Canvas, WebGL, fonts, timezone, resolution and hardware concurrency still identify the machine. Proxies change the exit IP, not the fingerprint; and only one proxy is active at a time. SOCKS4 resolves DNS locally; WebRTC may bypass the proxy.
- **User-Agent is per-container, not a full fingerprint.** Request headers (`user-agent`, Client Hints) via DNR and `navigator.*` via a MAIN-world shim are changed consistently; Canvas / WebGL / fonts / timezone are untouched. The synchronous UA path exists only on the first navigation opened by the extension.
- Chrome's recently-closed tabs, downloads, HSTS, DNS cache, TLS session reuse; autofill / saved passwords (only clearable as a whole); virtual jars across browser restarts (only snapshots persist).
- **Default container only clears managed sites**; custom containers clear everything they touched. Default container "last tab" is counted across the whole browser.

## Development

Business configuration is **not committed**: copy `login.config.example.toml` to `private/login.config.toml` and fill in real values (`private/` is an ignored, independent repo), or point `--config=<path>` / `CRISP_CONFIG_DIR` at it. Public builds and CI use `CRISP_PUBLIC=1` (or `--public`) to force the example config.

```bash
cp login.config.example.toml private/login.config.toml   # first time: fill in your values
npm run check        # static checks: node --check every file, then manifest / html / import / DOM ids
npm test             # Node test suite (fake chrome environment driving the real app.js)
npm run mutate       # mutation check: break each key fix, tests must turn red
npm run smoke        # real-Chrome end-to-end (CDP; needs Chrome installed)
npm run verify       # all of the above

# Channel-scoped output: dist/<master|public>/<chrome|edge>/<env>/, zip names carry the channel
node tools/build.mjs --target=chrome                          # internal: dist/master/...
CRISP_PUBLIC=1 node tools/build.mjs --public --target=chrome  # public example config: dist/public/...

# Preview whether the current branch would pass the public push guard (no push)
node tools/prepush-guard.mjs --check --branch=public

node tools/local-proxies.mjs              # local HTTP / HTTPS / SOCKS4 / SOCKS5 exits for proxy testing
node tools/local-proxies.mjs --auth u:p   # same, requiring auth (HTTP/HTTPS 407, SOCKS5 negotiation)
```

To load a public build in Chrome: run `CRISP_PUBLIC=1 node tools/build.mjs --public --target=chrome`, then load `dist/public/chrome/staging` as an unpacked extension.

The full engineering notes (in Chinese) — every design decision, the smoke scenarios A–I, the theming and UI details, the changelog rules — are in [README.zh-CN.md](README.zh-CN.md).

## Privacy

All data stays on the local machine (`chrome.storage.local` + `chrome.storage.session`). The extension makes no network requests unrelated to its features (**including no "check my egress IP" probes**), ships no remote code, and reports no logs. The only external requests are: the license service configured in the config when activating / refreshing a license, and anonymous usage analytics (GA4) only when enabled in the config — whitelisted events, can be turned off in settings, and **off by default in the public example config**. Domains a tab touched and virtual cookie jars live only in session storage and vanish when the browser closes.

## License

Released under [GPL-3.0-only](LICENSE). You may use, modify and distribute it; derivative works must be open-sourced under the same license. The companion license server (Worker) is a separate program and is not part of this repository.

## Disclaimer

This is an account-management tool for login state on your own browser. Using it to bypass security controls set by others, or to violate terms of service, is the responsibility of the user.
