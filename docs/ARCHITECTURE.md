# Architecture

This page is the entry point for contributors. It maps the source tree and lists the design decisions that are easy to get wrong. The user-facing overview is in [../README.md](../README.md). The full engineering notes in Chinese are in [notes-zh.md](notes-zh.md).

## Module map

```
src/
  background/
    service-worker.js   entry point, wires dependencies only
    app.js              orchestration: containers, snapshots, wipe, tab-close settlement, events
    sessions.js         container data model: custom tabs, separate window, default tab group
    isolation.js        custom container isolation: virtual jar, DNR rules, Set-Cookie parsing
    proxy.js            proxy library, chrome.proxy application, proxy auth credentials
    policy.js           managed sites, scopes and policies as pure functions
    vault.js            snapshot store with optional passphrase encryption
    naming.js           default names, badge, tab group colors
    identity.js         guesses the account name from localStorage
    cookies.js  webdata.js  history.js  tabs.js  store.js
  content/
    session-bridge.js   ISOLATED world bridge: config, cookie writes, cleanup
    storage-shim.js     MAIN world: storage, cookie, IndexedDB, Cache, CookieStore
    ua-shim.js          MAIN world: navigator.* and Client Hints overrides
    restore.js          restores localStorage after a snapshot switch
  shared/               UI tokens, theme, transitions, pager, icons, UA presets, proxy parsing,
                        menu, bring, rpc, sites, toast, view
    changelog.js        single source for the in-app changelog
  popup/                popup UI
  sidepanel/            container side panel
  options/              options page
test/                   Node tests: a fake chrome environment drives the real app.js
tools/
  check.mjs             static checks: node --check, manifest, html, imports, DOM ids
  mutation-check.mjs    mutation check: break key fixes, tests must fail
  smoke-chrome.mjs      end-to-end in real Chrome over CDP
  local-proxies.mjs     local HTTP, HTTPS, SOCKS4 and SOCKS5 proxy lab
  build.mjs             config pipeline and packaging
  prepush-guard.mjs     public push guard for the GitHub remote
  make_icons.py         icon generation
```

## Design decisions

1. No Chrome profiles and no incognito windows. A custom container is a DNR virtual cookie jar plus a page storage shim in `src/background/isolation.js` and `src/content/storage-shim.js`. Read the capability boundaries in the README before changing isolation.
2. A snapshot belongs to one container. Ownership is enforced in `src/background/vault.js`, not in the UI.
3. Close means settle. Closing the last tab of a managed domain triggers the wipe. Tabs are frozen first so page scripts cannot write the session back. The logic lives in `src/background/app.js`.
4. Track every domain a tab touched, not only the final URL. OAuth callbacks end on `127.0.0.1`, and the provider domain still has to be cleared.
5. One proxy per container, applied to the active tab. Chrome keeps one proxy setting per profile, so other containers with a different egress are frozen with DNR block rules. The order is block first, then switch. See `src/background/proxy.js` and `src/background/isolation.js`.
6. UA is a container-level setting. Request headers and `navigator.*` are derived from one UA string in `src/shared/ua.js` and `src/content/ua-shim.js`.
7. Config is data, not code. `login.config.example.toml` is the public schema. Real values live in `private/login.config.toml` and are resolved by `tools/lib/config.mjs`. Public builds set `CRISP_PUBLIC=1`.
8. The changelog has one source in `src/shared/changelog.js`. Its version must match `[app].version` in the config.
9. Every build output carries the channel: `dist/<master|public>/<chrome|edge>/<env>/`.
10. Tests drive the real `app.js` through a fake chrome environment in `test/mock-chrome.mjs`. `npm run mutate` checks that assertions fail when a fix is broken.

## Language policy

English is the source of truth for the public repository. Code comments and docs use English in new code. Existing Chinese comments are translated when the surrounding code is changed. `notes-zh.md` is a Chinese reference that may lag behind the code. See [../CONTRIBUTING.md](../CONTRIBUTING.md).
