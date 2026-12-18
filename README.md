# CrispLogin

**English** | [简体中文](README.zh-CN.md)

CrispLogin is a Chrome extension built on Manifest V3 that manages login state in the browser. It does three things:

1. Switch between several accounts on one site with one click. No incognito window and no logging out and back in.
2. Clear a site when its last tab closes. Cookies, site storage and history for that domain are removed.
3. Give each container its own proxy, so switching containers switches the egress IP.

CrispLogin never opens a Chrome incognito window. Custom containers open tabs in the current window by default, or in a separate normal window if you choose. They are isolated by a DNR virtual cookie jar and a namespaced page-storage shim. Closing a custom container clears only its own virtual data. The default container is a Chrome tab group. It uses the real cookie store and follows the "auto-clean" setting.

Closing a tab also covers local client logins such as `gh`, `gcloud`, `aws` and VS Code. The provider redirects back to localhost, you close that tab, and the session is gone. No extra cleanup step is needed.

![Popup](docs/shot-popup.png)

## Three scenarios

### Several accounts on one site

You have a SaaS console with a work account `alice@company.com` and a personal account `alice@gmail.com`.

- Sign in with the work account, click the extension and click **Save current account**. The account becomes a snapshot.
- Click **Switch to new account**. CrispLogin saves the current session to the snapshot and clears the browser cookies. The page shows the sign-in screen.
- Sign in with the personal account and click **Save current account** again.
- After that, clicking a snapshot switches to that account without typing the password again.
- To use the work account by default, set it as the "switch on open" account in settings.

Closing a tab does not archive the account. To keep an account, click **Save current account** before closing the tab, or use **Switch to new account**, which saves first and then clears.

![Options](docs/shot-options.png)

### Local client login

```
You:      gcloud auth login
Browser:  Google sign-in page, pick the work account, consent
Google:   302 to http://localhost:8085/?code=4/0A...
gcloud:   exchanges the code for a token and exits
Browser:  still signed in as your work account
```

Close that tab. For a custom container you do not need to add `accounts.google.com` to the managed list first, because closing the container clears every domain it touched. The next login starts with no session, and the browser keeps no identity between logins.

Closing the tab is the signal. These login flows always end with the tab closing, and the user performs that action, so it cannot misfire. CrispLogin tracks every domain a tab visited, not only the address where the tab ended. A tab that ends on `127.0.0.1` after the redirect still has the provider domain cleared.

### The next person on the same machine

For managed sites, closing the last tab clears cookies, site storage and history for that domain. The next person sees a signed-out site and no address-bar autocomplete for your paths.

## Two kinds of containers

Both kinds run in normal Chrome windows. Neither is an incognito window, and neither creates a Chrome profile. They differ in where data lives and when it is cleared.

| | Custom container | Default container |
| --- | --- | --- |
| Where it runs | Tabs in the current window, or a separate normal window | A Chrome tab group in the current window |
| Cookies | A per-container virtual jar, injected by DNR for each tab | Chrome's real cookie store |
| Page storage | `localStorage`, `sessionStorage`, `IndexedDB` and `CacheStorage` namespaced per container; `document.cookie` and the CookieStore API use shadow cookies | Real site data |
| When cleared | On close, or when the last tab of that container for the domain closes | When the last tab for the domain closes and "auto-clean" is on |
| History | Cleared for the domain when the container closes | Controlled by the "auto-clean / delete history" setting |
| Snapshots | Create, update, copy, switch, delete and sign out; stores virtual cookies and namespaced storage | Same actions; stores real cookies and real storage |
| Affects other containers | Never touches real cookies or site data | Shares the store; cleared only when it is the last one |

## Snapshots belong to containers

A snapshot belongs to the container that created it. The data layer enforces ownership in `vault.list`, `vault.open`, `vault.update`, `vault.remove` and `vault.clone`, so a snapshot id from another container cannot be used. Deleting a container deletes its snapshots. Closing a tab never creates a snapshot. Only **Save current account** does. Snapshots can be encrypted with a passphrase using AES-256-GCM and PBKDF2-SHA256 at 250,000 iterations. The key is kept in memory only.

## Per-container egress: proxies

Cookie isolation still leaves the egress IP shared. CrispLogin attaches proxies to containers, not to tabs.

- All tabs of a container share one egress. Switching containers switches the egress.
- A proxy entry is reusable. It is either a fixed server with protocol, host, port, optional credentials and bypass list, or a PAC script from a URL or a local file. Several containers can point at the same entry.
- The "Clash config" tab imports a YAML subscription and turns selected nodes into fixed-server entries. Local `mixed-port`, `port` and `socks-port` appear first and are the only egresses that always work. Nodes of type `http`, `https`, `socks5` and `socks4` are usable. Other types such as SS, VMess, Trojan and Hysteria are listed and marked unusable with the reason.
- Chrome stores one proxy setting for the whole profile (`chrome.proxy.settings`), so only the active tab's container proxy takes effect at any moment. Background tabs, timers and service-worker fetches use the active tab's egress. Switching does not reload open pages.
- To stop the next request from using the new egress, CrispLogin freezes other containers whose egress differs from the active one, using a DNR `block` rule per tab. This is on by default, and the order is block first, then switch. Frozen pages may show network errors.
- Proxy authentication uses `webRequest.onAuthRequired` for HTTP and HTTPS proxies. Chrome does not support SOCKS username and password. The default bypass list is `<local>`, so localhost callbacks for local client logins never go through the proxy.
- Proxy credentials are stored in plain text in local `chrome.storage.local`. Exports and snapshots do not include them. The UI states this. Use a system-level local proxy if that is not acceptable.

## How custom containers isolate data

MV3 extensions cannot create Chrome profiles or incognito stores, so isolation uses two layers.

1. Network layer: a DNR virtual cookie jar. Each tab of a custom container maps to its session. Session rules remove the real `Cookie` header from requests, strip `Set-Cookie` from responses, and inject cookies from the container's virtual jar. `webRequest.onHeadersReceived` reads `Set-Cookie` and writes to the jar in `chrome.storage.session`. That storage is cleared when the browser closes.
2. Page layer: a MAIN-world storage shim at `document_start`. `localStorage` and `sessionStorage` are proxied with a per-container prefix. `indexedDB` and `caches` get a container namespace while pages still see their original names. `document.cookie` and the CookieStore API use shadow cookies. `storage` events are filtered to the page's own namespace. Pages in the default container cannot enumerate internal `__crisplogin_` keys either.

Wiping a custom container never calls `chrome.cookies` or `browsingData` on real data. It clears the virtual jar, the namespaced storage, history and, optionally, the HTTP cache.

## Switch and close

```
Save: write current cookies and storage to the snapshot
Wipe: freeze tabs, clear cookies, clear site data, clear history
Load: write the target snapshot cookies back, then the content script restores localStorage
```

Tabs are frozen first so page JavaScript stops before the wipe. Otherwise heartbeats write the session back. Closing the last tab for a domain runs the same logic. The default container checks the whole browser. A custom container checks only its own tabs for that domain.

## Capability boundaries

- **Not a Chrome profile or incognito window.** CrispLogin runs in the same browser process with the same network stack and the same fingerprint. DNR rules and a page shim are the isolation an extension can provide. This is not kernel-level isolation.
- **Workers are not guaranteed to be isolated.** Service Worker, SharedWorker and Dedicated Worker storage, and requests initiated by a Service Worker, are not covered by the per-tab DNR rules.
- **DNR cookie handling does not implement the full RFC.** `Path`, `SameSite` and CHIPS `Partitioned` boundaries are approximated in the page APIs. Do not treat a custom container as a security sandbox against hostile pages.
- **Pages can bypass the shims.** A page can read native getters directly from prototypes or call browser APIs the shim does not cover, and reach real data.
- **First-paint races.** Tabs opened with `window.open` and iframes may read real storage in the first document before the async shim config arrives. A reload settles them.
- **Server-side sessions stay valid.** Clearing local cookies is not signing out. Sign out on the site first. Tokens already issued to local clients stay valid until revoked at the provider.
- **Fingerprint and IP.** Canvas, WebGL, fonts, timezone, resolution and hardware concurrency still identify the machine. A proxy changes the egress IP, not the fingerprint, and only one proxy is active at a time. SOCKS4 resolves DNS locally. WebRTC may bypass the proxy.
- **User-Agent changes are per container and do not hide the fingerprint.** DNR changes request headers, including `user-agent` and Client Hints. A MAIN-world shim changes `navigator.*` values. Canvas, WebGL, fonts and timezone are untouched. The synchronous UA path works only on the first navigation the extension opens.
- Chrome also keeps recently closed tabs, downloads, HSTS entries, the DNS cache and TLS session state. Autofill and saved passwords can only be cleared as a whole. Virtual jars do not survive a browser restart; only snapshots do.
- **The default container clears managed sites only.** A custom container clears every domain it touched. The default container counts the last tab across the whole browser.

## Development

The business configuration is not committed. Copy `login.config.example.toml` to `private/login.config.toml` and fill in real values. The `private/` directory is ignored by the outer repository and is an independent repository. You can also pass `--config=<path>` or set `CRISP_CONFIG_DIR`. Public builds and CI set `CRISP_PUBLIC=1` or pass `--public` to use the example config.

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

node tools/local-proxies.mjs              # local HTTP / HTTPS / SOCKS4 / SOCKS5 egresses for proxy testing
node tools/local-proxies.mjs --auth u:p   # same, requiring auth (HTTP/HTTPS 407, SOCKS5 negotiation)
```

To load a public build in Chrome, run `CRISP_PUBLIC=1 node tools/build.mjs --public --target=chrome`, then load `dist/public/chrome/staging` as an unpacked extension.

The full engineering notes in Chinese cover every design decision, the smoke scenarios A to I, the UI details and the changelog rules. See [docs/notes-zh.md](docs/notes-zh.md). For the module map and an index of design decisions, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Privacy

All data stays on the local machine in `chrome.storage.local` and `chrome.storage.session`. The extension makes no network requests unrelated to its features and does not probe the egress IP. It ships no remote code and reports no logs. Two kinds of external requests exist. Activating or refreshing a license contacts the license service configured in the config. Anonymous usage analytics over GA4 are sent only when enabled in the config, use a whitelisted set of events, can be turned off in settings and are off in the public example config. The domains a tab touched and the virtual cookie jars live in session storage and are cleared when the browser closes.

## Contributing

Issues are welcome. Pull requests are not accepted at the moment, so please open an issue first. The repository language policy and commit rules are in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

GPL-3.0-only. See [LICENSE](LICENSE). You can use, modify and distribute the extension. If you distribute a modified version, you must release it under the same license. The companion license server runs as a separate Worker and is not part of this repository.

## Disclaimer

CrispLogin manages login state in your own browser. Using it to bypass security controls set by others or to violate terms of service is the user's responsibility.
