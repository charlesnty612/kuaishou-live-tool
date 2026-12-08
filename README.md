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
| AI auto-reply | Optional. For barrage that no keyword matches, generate a reply with the Host's built-in model and send it (auto-send) or queue it for confirmation. Off by default; see "Host Agent turns" for what is sent |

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
| `state.json` | Account list, status, task and follow-along settings, and AI auto-reply settings (prompt, keywords, rate, model choice, auto-send) | On every change, atomically |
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
- Not read: workspace files, Host files, your existing Host conversations, or the system credential store. (AI auto-reply, when on, runs its own separate Agent session; see "Host Agent turns".)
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

- The Node process contacts no server of its own: there is no self-hosted backend, no telemetry, no update check and no analytics. When AI auto-reply is enabled it calls the Host's in-process Agent API (see "Host Agent turns"); that is a Host capability, not a request this package issues to the network.
- The loaded Kuaishou pages bring their own scripts and assets from Kuaishou's domains, as in any browser.

### Sign-in

Sign-in is by QR code: the app opens the Kuaishou sign-in page in a visible browser window and you scan it with the Kuaishou app. Login state stays in `secrets/` on this machine in plaintext; file permissions are used to isolate it. Cookie values are read into memory only when a request is made.

### Host Agent turns

AI auto-reply is off until you turn it on, and it is the only feature that runs a Host Agent turn. When enabled, for each barrage comment that no keyword reply matches, the package calls the Host's built-in Agent (`context.agent.run`, declared as `permissions.agent = ["run"]`) to generate a reply.

- What is sent to the model: the comment text and the viewer's nickname, plus your configured prompt (or the built-in default) and a fixed instruction not to use tools. Nothing else from your machine is included.
- The model used is the Host's current subscription model, or one you pick from the model list the Host exposes. No external API key is required or used.
- No conversation history is read by this package, and no MCP or Connector tool is called by it. The prompt asks the model not to call tools; the Host still governs tool approval.
- AI auto-reply can be set to send automatically or to queue candidates for your confirmation. A send whose result is unknown is never retried automatically.

With AI auto-reply off, no Agent turn is run and the page talks to its own Node entry over the Host's loopback port only.

### Other access

No microphone, no camera, no system notifications, and no reading of which MiniMax Code page you are on.
