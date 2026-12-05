# Kuaishou Live Control (`kuaishou-live-tool`)

[简体中文](README.zh-CN.md) | English

A live-room operations assistant for Kuaishou, running as a Mini App inside MiniMax Code. After a QR-code sign-in it helps you verify account login state, manage a local product catalog and fixed shelf, and run follow-along tasks such as barrage listening and keyword replies. Tasks run only while the Mini App is running: when the Host stops the process or reclaims the page they stop and never resume on their own.

## What it does

| Entry | What it does |
| --- | --- |
| Account & login | Connect a Kuaishou account by QR code and verify login state; only one account is active at a time |
| Login expiry | Detect expired login and stop the line automatically |
| Product selection | Search products by keyword, import by link, browse the local library and maintain a fixed shelf |
| Local logs & stats | Record operations locally and view basic statistics |
| Follow-along | Barrage listening, keyword auto-reply, manual `@` replies, scheduled room control, self-message filtering, keyword library and manual ID validation |

## Requirements

- **Windows only.** Browser lookup covers Windows install paths only; other platforms are refused at the authorize step.
- Google Chrome or Microsoft Edge installed. The app drives a real browser with a persistent profile and does not bundle one.
- MiniMax Code **3.1.20 or later** (`engines.mcode`).
- No build step and no `npm install`. Third-party runtime code is vendored under `miniapp/node/vendor/`; removing it leaves a package that cannot start.

## Install and open

1. In MiniMax Code, open the plugin panel and install the complete `kuaishou-live-tool` directory as a local Plugin, keeping its hidden `.minimax-plugin/` folder. The directory root is the package, so do not point the importer at a subdirectory.
2. Open "Kuaishou Live Control" from the Mini App launcher, or ask the Agent to open it. The plugin ID is `kuaishou-live-tool` and the page route is `/dashboard`.

Upstream development repository: https://github.com/charlesnty612/kuaishou-live-tool

## First use

1. Press **Authorize**. A browser window opens on the Kuaishou merchant sign-in page; scan the QR code with the Kuaishou app.
2. When sign-in is detected the account appears in the list. Check its login status before starting tasks.
3. Add products to the local library or the fixed shelf, then switch on the tasks you need. Each task has its own switch.
4. To switch accounts, stop the running tasks and remove the current account first.

## Data & access

### Files

All durable data lives in the plugin data directory the Host hands to the Node entry (`context.dataDir`), whose location is owned by the Host (falling back to `<pluginRoot>/.local-data` only when started standalone). No environment variable can redirect the data directory outside it.

| Path | Content | Written |
| --- | --- | --- |
| `state.json` | Account list, status, task and follow-along settings | On every change, atomically |
| `stats.json` | Local operation statistics | On change |
| `catalog.json` | Local product library and fixed shelf, separated by account | On change |
| `collection.json` | Keyword library and collection counters | On change |
| `reply.json` | Keyword reply library and room-control messages | On change |
| `jobs.log` | Long-running task ledger: cursors and pause reasons | Append-only |
| `logs/` | Local operation logs | Append-only |
| `secrets/` | Login cookies, one file per account | On authorization; stored in plaintext on this machine, isolated by file permissions |
| `auth-profiles/` | Temporary browser profile for QR sign-in | During authorization, removed afterwards |
| `backend-profiles/` | Per-account browser profile used to open the Kuaishou console, holding a copy of that account's login state | Created on first console open; delete the folder to clear it |

- Read: the package's own files under `miniapp/` and the files above in the data directory.
- Not read: workspace files, Host files, conversation history, or the system credential store.
- Cookie values never appear in exports, logs or statistics.

### Processes

The Node entry launches the installed Chrome or Edge via the vendored `playwright-core` (`chromium.launchPersistentContext`) with a persistent profile (`--user-data-dir`), `chromiumSandbox: true`, and first-party extra arguments `['--disable-blink-features=AutomationControlled']` (merged with `playwright-core`'s standard Chromium launch flags, plus `--headless` when headless). Arguments are passed directly as an argv array without a shell; with `chromiumSandbox: true`, `--no-sandbox` is not appended to the spawned browser argv and Chromium's standard sandbox remains enabled. It starts nothing else.

### Network

The Mini App only contacts Kuaishou pages, and only through the browser it drives:

| Host | Purpose |
| --- | --- |
| `login.kwaixiaodian.com` | Merchant QR sign-in page |
| `cps.kwaixiaodian.com` | Promoter selection center and live control console |
| `zs.kwaixiaodian.com` | Shop live-assistant console |

- The Node process makes no outbound request of its own. There is no self-hosted server, no telemetry, no update check and no analytics.
- The loaded Kuaishou pages bring their own scripts and assets from Kuaishou's domains, as in any browser.

### Sign-in

Sign-in is by QR code: the app opens the Kuaishou sign-in page in a visible browser window and you scan it with the Kuaishou app. Login state stays in `secrets/` on this machine in plaintext; file permissions are used to isolate it. Cookie values are read into memory only when a request is made.

### Host Agent turns

No Agent turn is run at runtime, no conversation is read and no MCP or Connector tool is called. The page talks to its own Node entry over the Host's loopback port only.

### Other access

No microphone, no camera, no system notifications, and no reading of which MiniMax Code page you are on.
