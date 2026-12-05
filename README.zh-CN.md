# 快手直播助手（`kuaishou-live-tool`）

[English](README.md) | 简体中文

装在 MiniMax Code 里的快手直播间运营助手。扫码授权后，它帮你核对账号登录态、管理本地商品库与固定商品区，并运行跟播任务（弹幕监听、关键词回复等）。任务**只在 Mini App 运行期间**执行；宿主停止进程或回收页面，任务即停，且不会自行恢复。

## 功能

| 入口 | 作用 |
| --- | --- |
| 账号与登录 | 扫码接入快手账号并核对登录态；同一时间只用一个账号 |
| 登录失效 | 检测到登录失效时自动停线 |
| 选品 | 关键词搜索、链接导入、本地商品库、固定商品区 |
| 本地日志与统计 | 本地记录操作并查看基础统计 |
| 跟播 | 弹幕监听、关键词自动回复、手动 `@` 回复、定时场控、自身消息过滤、关键词库、手填 ID 校验 |

## 运行要求

- **仅支持 Windows**。浏览器查找只覆盖 Windows 安装路径，其他平台在授权步骤即被拒绝。
- 本机需装有 Google Chrome 或 Microsoft Edge（工具以持久化 profile 驱动真实浏览器，不内置浏览器）。
- MiniMax Code **3.1.20 或更高**（`engines.mcode`）。
- 无需构建，也不要 `npm install`。第三方运行时代码已内置在 `miniapp/node/vendor/`；删掉该目录，包将无法启动。

## 安装与打开

1. 在 MiniMax Code 的插件面板里，把完整的 `kuaishou-live-tool` 目录作为本地 Plugin 安装，并保留隐藏的 `.minimax-plugin/` 文件夹。目录根目录即完整包，不要把导入指向子目录。
2. 从 Mini App 入口打开「快手直播助手」，或让 Agent 打开。插件 ID 为 `kuaishou-live-tool`，页面路由为 `/dashboard`。

上游开发仓库：https://github.com/charlesnty612/kuaishou-live-tool

## 首次使用

1. 点「授权」，会打开一个浏览器窗口停在快手商家登录页，用快手 App 扫码。
2. 识别到登录成功后账号出现在列表中；启动任务前先核对登录态。
3. 把商品加入本地商品库或固定商品区，再按需开启任务，每项任务都有自己的开关。
4. 需要换账号时，先停止运行中的任务并移除当前账号。

## 数据与访问

### 文件

所有持久数据都在宿主交给 Node 入口的插件数据目录（`context.dataDir`）里，该目录的位置由宿主掌管（仅独立启动时回退到 `<pluginRoot>/.local-data`）。不支持任何环境变量把数据目录重定向到其外部。

| 路径 | 内容 | 何时写 |
| --- | --- | --- |
| `state.json` | 账号列表、状态、任务与跟播设置 | 每次变更即写，原子写 |
| `stats.json` | 本地操作统计 | 变更时 |
| `catalog.json` | 本地商品库与固定商品区，按账号隔离 | 变更时 |
| `collection.json` | 关键词库与采集累计计数 | 变更时 |
| `reply.json` | 关键词回复库与场控文案 | 变更时 |
| `jobs.log` | 长驻任务台账：游标与暂停原因 | 追加写 |
| `logs/` | 本地操作日志 | 追加写 |
| `secrets/` | 登录 cookie，按账号分文件 | 授权时写入；以明文存于本机，靠文件权限隔离 |
| `auth-profiles/` | 扫码用的临时浏览器 profile | 授权期间，结束后删除 |
| `backend-profiles/` | 打开中控后台用的账号专属浏览器 profile，含该账号登录态副本 | 首次打开后台时创建；删掉该目录即清除 |

- 读取：包内 `miniapp/` 下的自身文件，以及数据目录里的上述文件。
- 不读取：工作区文件、宿主文件、会话内容、系统凭据库。
- cookie 值不会出现在导出、日志或统计中。

### 进程

Node 入口通过随包 `playwright-core`（`chromium.launchPersistentContext`）以持久化 profile（`--user-data-dir`）启动本机已安装的 Chrome 或 Edge，显式传入 `chromiumSandbox: true` 与一方附加参数 `['--disable-blink-features=AutomationControlled']`（会与 `playwright-core` 内置的标准 Chromium 启动参数合并，无头模式另附 `--headless`）。参数直接以数组传入进程、不经过 shell；因已显式开启 `chromiumSandbox: true`，实际生成的浏览器进程参数中不会附加 `--no-sandbox`，保持 Chromium 原生沙箱开启。除此之外不启动其他进程。

### 网络

Mini App 只接触下列快手域名，且都是它驱动的页面在访问：

| 域 | 用途 |
| --- | --- |
| `login.kwaixiaodian.com` | 商家扫码登录页 |
| `cps.kwaixiaodian.com` | 创作服务平台选品中心与直播中控台 |
| `zs.kwaixiaodian.com` | 直播助手后台 |

- Node 进程自身不发起任何外部请求：没有自有服务器，没有遥测、更新检查或统计上报。
- 被打开的快手页面会像在任何浏览器里一样，从快手自己的域名加载脚本与资源。

### 登录方式

是扫码登录：工具在可见的浏览器窗口里打开快手登录页，由你用快手 App 扫码。登录态以明文留在数据目录的 `secrets/` 中，靠文件权限隔离；cookie 值只在发起请求时读入内存。

### 宿主 Agent 轮次

应用运行时不调用 Agent 轮次，不读取会话，也不调用 MCP 或 Connector 工具；页面只通过宿主分配的回环端口与自己的 Node 入口通信。

### 其他权限

不使用麦克风、摄像头、系统通知，也不读取你正停留在宿主的哪个页面。
