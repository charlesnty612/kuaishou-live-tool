// 领域编排：S0 的全部能力在这里收口。
//
// 单一入口原则：路由层只做参数校验 + 调这里，不直接碰 client / 浏览器 / 文件。
// 这样"同一账号只允许一条任务链"、"cookie 失效必须停线"这两条约束只有一个实现点，
// 不会因为某个新路由绕过去而失效。
import path from 'node:path';
import { ok, fail, isOk, AppError, appError } from './result.mjs';
import { JsonStore } from './store.mjs';
import { dirs } from './paths.mjs';
import { LogStore } from './logs.mjs';
import { StatsStore } from './stats.mjs';
import { SecretStore } from './secrets.mjs';
import { AccountLocks } from './lock.mjs';
import { Authorizer, MIN_LOGIN_COOKIE_HITS, loginCookieHits } from './auth.mjs';
import { BackendOpener } from './backend.mjs';
import { parseCookieJson } from './cookie-import.mjs';
import { AccountChecker, CHECK_TIMEOUT_MS } from './check.mjs';
import { SessionInvalidNotifier, ERROR_CODES, businessMessage } from './ks-errors.mjs';
import { buildSession } from './ks-session.mjs';
import { KsClient } from './ks-client.mjs';
import {
  accountIdFromCookies, normalizeAccountRecord, toAccountView, cookieIdentity,
} from './accounts.mjs';
import { SYSTEM_ACCOUNT_ID, maskAccountLabel } from './privacy.mjs';
import { CatalogStore, FIXED_MAX, ADD_REASONS } from './catalog-store.mjs';
import { applyShelfOne, SHELF_STATE_TEXT } from './shelf-service.mjs';
import {
  CART_WRITE, readCart, addToCart, removeFromCart, explainItem, currentExplaining,
  detectLiveStreamId, createExplainThrottle, createSnapshotTracker,
} from './cart-service.mjs';
import {
  planSettlement, settlementGate, maskLiveStreamId, EXPLAIN_MIN_INTERVAL_MS, CART_TARGET, CART_BATCH,
} from './cart.mjs';
import {
  createRotation, ROTATION_STATUS, STOP_REASON, EXPLAIN_HOLD_MS, EXPLAIN_BACKOFF_MAX_MS,
} from './rotation.mjs';
import { rotationStep } from './rotation-service.mjs';
import {
  JOB_STATUS, JOB_PAUSE_REASON, JOB_KINDS, createJob,
} from './jobs.mjs';
import { JobStore } from './job-store.mjs';
import { JobLedger } from './job-ledger.mjs';
import {
  planRotationResume, planCollectionResume, planBacklogResume,
  planRebatchResume, planStockResume, RESUME_ACTION,
} from './job-reconcile.mjs';
import { paginateSearch, importByVerification, verifyOneById, normalizeRanges } from './catalog-service.mjs';
import {
  channelIdFor, sortSpecFor, tagCodesFor, parseFixedIdText, parseLinkOrIdText,
  filterItems, sortItems, MIN_SOLD_DEFAULT, MAX_PAGES, CATEGORIES, ITEM_TAGS, SORTS, LOCAL_SORTS,
} from './catalog.mjs';
import {
  PRESET, PRESET_META, PRICE_BANDS, COMMISSION_BANDS, PAGE_SIZE as COLLECT_PAGE_SIZE,
  PAGES_PER_GROUP, HOURS_DEFAULT, HOURS_MIN, HOURS_MAX, RHYTHM_DEFAULTS, RHYTHM_SAFE_MS,
  MAX_CONSECUTIVE_ERRORS, MAX_EMPTY_ROUNDS, ZERO_DATA_MULTIPLIERS, EMPTY_BACKOFF_MS,
  COLLECTION_STATUS, COLLECTION_STOP,
  normalizeRhythm, normalizeHours, dwellMsOf, buildGroups, trimToBudget,
  priceBandLabel, commissionBandLabel,
  errorBackoffMs, fullRoundRetryMs, createCollectionRun,
} from './collection.mjs';
import { collectOneGroup, mergeGroupCounts, describeGroup, GROUP_RESULT } from './collection-service.mjs';
import { CollectionStore } from './collection-store.mjs';
import { BACKLOG_DEFAULTS, BACKLOG_KIND_TEXT, backlogBuckets, normalizeInterval } from './backlog.mjs';
import { fillOneBacklog, BACKLOG_STEP } from './backlog-service.mjs';
import {
  REBATCH_BATCH_SIZE, REBATCH_MIN_INTERVAL_MS, REBATCH_REASON, REBATCH_REASON_TEXT,
  buildRebatchPlan, emptyRebatchCursor, normalizeRebatchConfig, rebatchProgress,
  withRebatchPlan,
} from './rebatch.mjs';
import { readCartForRebatch, runRebatchStep } from './rebatch-service.mjs';
import {
  SHELF_OWNER, STOCK_DEFAULTS, emptyStockCursor, normalizeStockConfig,
  shelfOwnerText, stockProgress,
} from './stock.mjs';
import { runStockStep } from './stock-service.mjs';
import { ReplyStore } from './reply-store.mjs';
import {
  buildSelfProfile, isSelfMessage, classifyManualReplyFailure,
  resolveMentionUser, buildMentionedReply,
} from './reply.mjs';
import { createCommentSender } from './comment-service.mjs';
import { createDanmakuPoller } from './danmaku.mjs';
import { createFieldController, normalizeFieldIntervalMs, FIELD_CONTROL_DEFAULTS } from './field-control.mjs';

export const defaultState = () => ({
  version: 1,
  accounts: [],
  tasks: [],
  sessionInvalid: {},
  bootCount: 0,
});

const MAX_TASKS = 60;

/** 逐条验证导入时每条之间的等待（毫秒）：平台对高频搜索有风控，宁可慢一点。 */
export const IMPORT_THROTTLE_MS = 1000;

/** 本地库里找不到这件商品时，行状态仍按三态里的「未知」显示（不发请求，也不写成失败）。 */
const SHELF_STATE_UNKNOWN_ROW = 'unknown';

const SEARCH_NOTE_TEXT = Object.freeze({
  empty: '平台返回 0 条结果（这个关键词/筛选组合下确实没有可分销商品）',
  biz_error: '平台返回业务错误，未取到商品（不是"已经搜索到底"）',
  no_body: '平台没有返回内容（空响应/网络截断），请重试',
  malformed: '平台返回的结构无法识别，未取到商品',
});

export class LiveAssistantDomain {
  #unregisterNotifier = null;

  constructor({
    dataDir, logger = null, emit = () => {}, now = () => Date.now(),
    logStore = null, statsStore = null, secretStore = null, locks = null,
    authorizer = null, checker = null, clientFactory = null, notifier = null,
    launcherFactory = null, fetchImpl = undefined, checkTimeoutMs = CHECK_TIMEOUT_MS,
    areaOverrides = null, catalogStore = null, importSleep = null, importThrottleMs = IMPORT_THROTTLE_MS,
    explainSleep = null, explainHoldMs = EXPLAIN_HOLD_MS, explainBackoffMaxMs = EXPLAIN_BACKOFF_MAX_MS,
    explainTooFastLimit = 4, rotationTimers = null,
    jobStore = null, jobLedger = null, runtimeId = null,
    collectionStore = null, collectionRhythm = null, collectionHours = undefined,
    collectionMaxErrors = MAX_CONSECUTIVE_ERRORS, collectionMaxEmptyRounds = MAX_EMPTY_ROUNDS,
    collectionPagesPerGroup = PAGES_PER_GROUP, collectionSleep = null,
    backlogIntervalMs = undefined, backlogIdlePollMs = undefined, backlogMaxRetries = undefined,
    rebatchBatchSize = undefined, rebatchBatchIntervalMs = undefined, rebatchMaxCount = undefined,
    stockNeed = undefined, stockIntervalMs = undefined, stockPageIntervalMs = undefined,
    stockMaxPages = undefined, stockPageSize = 20,
    replyStore = null, followSleep = null,
  } = {}) {
    if (!dataDir) throw new Error('Domain 需要 dataDir');
    this.dataDir = path.resolve(dataDir);
    this.paths = dirs(this.dataDir);
    this.now = now;
    this.emit = emit;
    this.logger = logger;
    this.lastError = null;
    this.state = defaultState();
    this.seq = 0;
    this.aborts = new Map();     // accountId -> Set<() => void>
    this.persistQueue = Promise.resolve();

    this.store = new JsonStore({ file: this.paths.state, defaults: defaultState });
    this.logs = logStore || new LogStore({ dir: this.paths.logs, now });
    this.stats = statsStore || new StatsStore({ file: this.paths.stats, now });
    this.secrets = secretStore || new SecretStore({ dir: this.paths.secrets });
    this.locks = locks || new AccountLocks({ now });
    // 选品：本地库/固定区持久化 + 每账号最近一次搜索结果（内存，不落盘）。
    this.catalog = catalogStore || new CatalogStore({ file: this.paths.catalog, now });
    this.searchStates = new Map();
    this.importSleep = typeof importSleep === 'function' ? importSleep : null;
    // 讲解退避与节流用的等待实现：测试注入瞬时版本，生产用真实定时器。
    this.explainSleep = typeof explainSleep === 'function' ? explainSleep : null;
    this.importThrottleMs = Math.max(0, Number(importThrottleMs) || 0);
    this.notifier = notifier || new SessionInvalidNotifier({ now });
    // 讲解节流与快照过期计数都是「每账号一份」的跨调用状态：
    // 节流必须共享（否则两个入口各自算出 wait≈0，间隔看起来配了实际没生效）；
    // 快照计数必须跨轮累积（阈值 3 轮，单次请求看不到它）。
    this.explainThrottles = new Map();
    this.snapshotTrackers = new Map();
    // 本阶段没有常驻任务：直播间 ID 由用户点「探测直播间」取回后存在这里，
    // 不落盘——它属于「这一场直播」的现场值，跨场复用会把货挂到上一场去。
    this.liveSessions = new Map();

    // 讲解轮换：每个账号最多一份，状态机 + 这一拍的客户端 + 定时器句柄。
    // 定时器与「拍」分离，是为了让轮换在测试里能被逐拍驱动，不必真等 15 秒；
    // 也为了停止时能确切地摘掉那一个定时器（不是「看起来停了」）。
    this.rotations = new Map();
    this.explainHoldMs = Math.max(EXPLAIN_MIN_INTERVAL_MS, Number(explainHoldMs) || EXPLAIN_HOLD_MS);
    this.explainBackoffMaxMs = Math.max(this.explainHoldMs, Number(explainBackoffMaxMs) || EXPLAIN_BACKOFF_MAX_MS);
    this.explainTooFastLimit = Math.max(1, Number(explainTooFastLimit) || 4);
    this.rotationTimers = rotationTimers && typeof rotationTimers.setTimeout === 'function'
      ? rotationTimers
      : {
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (handle) => clearTimeout(handle),
      };

    // 自动采集（D 组）：关键词库 + 累计计数落一个独立文件（写频率远低于商品库）。
    this.collectionStore = collectionStore || new CollectionStore({ file: this.paths.collection, now });
    // 跟播（F 组）：关键词回复库/场控文案落盘；发送器与监听器每账号一份。
    // commentSenders 跨自动回复/手动回复/场控共享同一个节流时钟。
    this.replyStore = replyStore || new ReplyStore({ file: this.paths.reply, now });
    this.commentSenders = new Map();
    this.danmakuPollers = new Map();
    this.fieldControls = new Map();
    this.followSleep = typeof followSleep === 'function' ? followSleep : null;
    // 采集节奏与每词时长：启动时快照一次（运行中改节奏会让「这组跑了几页」失去参照）。
    this.collectionRhythm = normalizeRhythm(collectionRhythm || RHYTHM_DEFAULTS);
    this.collectionHours = normalizeHours(collectionHours === undefined ? HOURS_DEFAULT : collectionHours);
    this.collectionMaxErrors = Math.max(1, Number(collectionMaxErrors) || MAX_CONSECUTIVE_ERRORS);
    this.collectionMaxEmptyRounds = Math.max(1, Number(collectionMaxEmptyRounds) || MAX_EMPTY_ROUNDS);
    this.collectionPagesPerGroup = Math.max(1, Number(collectionPagesPerGroup) || PAGES_PER_GROUP);
    // 采集的等待实现：测试注入瞬时版本，生产用真实定时器（分片等待，停止能秒级响应）。
    this.collectionSleep = typeof collectionSleep === 'function' ? collectionSleep : null;

    // 自动补上架（D6）：间隔与重试上限。间隔是风控值，低于下限会被夹到下限。
    this.backlogIntervalMs = normalizeInterval(backlogIntervalMs === undefined ? BACKLOG_DEFAULTS.intervalMs : backlogIntervalMs);
    this.backlogIdlePollMs = Math.max(1000, Number(backlogIdlePollMs) || BACKLOG_DEFAULTS.idlePollMs);
    this.backlogMaxRetries = Math.max(1, Number(backlogMaxRetries) || BACKLOG_DEFAULTS.maxRetries);

    // 采集与补上架的内存运行态：键是账号，与轮换同形（各自最多一份）。
    this.collections = new Map();
    this.backlogs = new Map();

    // 整批换车（E2）：批大小 / 批间节流 / 单次上限。批间节流是风控值，低于下限夹到下限。
    const rebatchCfg = normalizeRebatchConfig({
      batchSize: rebatchBatchSize === undefined ? REBATCH_BATCH_SIZE : rebatchBatchSize,
      batchIntervalMs: rebatchBatchIntervalMs === undefined ? REBATCH_MIN_INTERVAL_MS : rebatchBatchIntervalMs,
      maxCount: rebatchMaxCount === undefined ? 0 : rebatchMaxCount,
    });
    this.rebatchBatchSize = rebatchCfg.batchSize;
    this.rebatchBatchIntervalMs = rebatchCfg.batchIntervalMs;
    this.rebatchMaxCount = rebatchCfg.maxCount;

    // 备货（E5）：本批件数 / 加货架间隔 / 翻页间隔 / 翻页上限。
    const stockCfg = normalizeStockConfig({
      need: stockNeed === undefined ? STOCK_DEFAULTS.need : stockNeed,
      intervalMs: stockIntervalMs === undefined ? STOCK_DEFAULTS.intervalMs : stockIntervalMs,
      pageIntervalMs: stockPageIntervalMs === undefined ? STOCK_DEFAULTS.pageIntervalMs : stockPageIntervalMs,
      maxPages: stockMaxPages === undefined ? STOCK_DEFAULTS.maxPages : stockMaxPages,
    });
    this.stockDefaults = stockCfg;
    this.stockPageSize = Math.max(1, Number(stockPageSize) || 20);

    // 两类任务的内存运行态（各自每账号最多一份）。
    this.rebatches = new Map();
    this.stocks = new Map();

    // 长驻任务台账：每一次启动/暂停/恢复/停止与每一拍的游标都落在这里。
    // runtimeId 是「本实例」的身份，异常退出的判据就是记录里的 owner 与它不一致。
    this.runtimeId = String(runtimeId || ('rt-' + process.pid + '-' + this.now().toString(36)
      + '-' + Math.random().toString(36).slice(2, 8)));
    this.jobs = jobLedger || new JobLedger({
      store: jobStore || new JobStore({ file: this.paths.jobs, now }),
      now,
      runtimeId: this.runtimeId,
    });

    this.fetchImpl = fetchImpl;
    // areaOverrides 只服务本地联调（把接口域名指向本机替身）；默认永远是官方域名。
    this.areaOverrides = areaOverrides && typeof areaOverrides === 'object' ? areaOverrides : {};
    this.clientFactory = clientFactory || (({ accountId, cookies, signal }) => {
      const session = buildSession({ cookies, area: 'zs', overrides: this.areaOverrides });
      return new KsClient({
        session, accountId, notifier: this.notifier, fetchImpl: this.fetchImpl || globalThis.fetch,
      });
    });
    this.checker = checker || new AccountChecker({ clientFactory: this.clientFactory, timeoutMs: checkTimeoutMs });
    // A5：用该账号 cookie 在 playwright 持久化 profile 里打开中控后台（可见浏览器窗口）。
    this.backendOpener = new BackendOpener({
      dataDir: this.dataDir,
      launcherFactory: launcherFactory || (() => null),
      logger: this.logger,
    });
    this.authorizer = authorizer || new Authorizer({
      dataDir: this.paths.authProfiles, launcherFactory, emit, logger, now,
    });
    this.#unregisterNotifier = this.notifier.register((accountId) => this.#onSessionInvalid(accountId));
  }

  #log(accountId, level, kind, message, fields) {
    return this.logs.append(accountId || SYSTEM_ACCOUNT_ID, { level, kind, message, fields })
      .catch((e) => { this.logger?.warn?.('log.write_failed', { error: e?.message || String(e) }); });
  }

  async #persist() {
    const snapshot = this.state;
    const next = this.persistQueue.then(() => this.store.save(snapshot), () => this.store.save(snapshot));
    this.persistQueue = next.then(() => {}, () => {});
    return next;
  }

  async init() {
    const loaded = await this.store.load();
    const base = defaultState();
    if (loaded.value && typeof loaded.value === 'object') {
      base.accounts = Array.isArray(loaded.value.accounts) ? loaded.value.accounts : [];
      base.tasks = Array.isArray(loaded.value.tasks) ? loaded.value.tasks : [];
      base.sessionInvalid = loaded.value.sessionInvalid && typeof loaded.value.sessionInvalid === 'object'
        ? loaded.value.sessionInvalid : {};
    }
    base.accounts = base.accounts
      .filter((a) => a && typeof a.id === 'string' && a.id)
      .map((a) => normalizeAccountRecord(a, this.now()));
    base.bootCount = (Number(loaded.value?.bootCount) || 0) + 1;
    base.startedAt = this.now();

    // 启动对账：上次进程留下的 running 任务一律中断。内存单例本身不残留占用，
    // 但任务记录会残留——不处理的话界面会显示一个永远不会结束的"进行中"。
    let interrupted = 0;
    for (const t of base.tasks) {
      if (t && t.status === 'running') {
        t.status = 'interrupted';
        t.endedAt = this.now();
        t.error = '进程重启，任务已中断（不会保留占用）';
        interrupted += 1;
      }
    }
    this.state = base;
    this.locks.clear();
    // 登录态是否存在以磁盘为准（state.json 只是记录，不能拿它当"有 cookie"的证据）。
    for (const a of this.state.accounts) {
      a.hasCookies = await this.secrets.has(a.id);
    }

    // 长驻任务：读台账 + 启动对账。上次进程留下的「运行中」在这里转成
    // 「已暂停（进程已退出）」，界面重开看到的是真实状态，不会残留幽灵运行态。
    const jobLoad = await this.jobs.load();
    if (jobLoad.recovered > 0) {
      await this.#log(SYSTEM_ACCOUNT_ID, 'warn', 'job_recovered',
        '上次进程退出时有 ' + jobLoad.recovered + ' 个长驻任务仍在运行，已转为暂停（可从断点继续）',
        { recovered: jobLoad.recovered, torn: jobLoad.torn });
    }
    if (jobLoad.torn > 0) {
      await this.#log(SYSTEM_ACCOUNT_ID, 'warn', 'job_journal_torn',
        '任务台账有 ' + jobLoad.torn + ' 行是写入中断留下的半截记录，已丢弃（不会当作完整记录使用）',
        { torn: jobLoad.torn });
    }

    await this.catalog.load();
    if (this.catalog.corrupt) {
      // 本地库损坏不能静默当成"空库"：用户会以为几百件商品凭空消失。
      await this.#log(SYSTEM_ACCOUNT_ID, 'warn', 'catalog_corrupt',
        '本地商品库文件损坏，已备份原文件并按空库启动：' + String(this.catalog.corruptReason || '').slice(0, 160));
    }

    // 关键词库：损坏同样如实提示。丢关键词的后果是「采集跑起来却一个词都没有」，
    // 用户只会以为软件坏了，所以这条日志必须留。
    await this.collectionStore.load();
    if (this.collectionStore.corrupt) {
      await this.#log(SYSTEM_ACCOUNT_ID, 'warn', 'collection_corrupt',
        '关键词库文件损坏，已备份原文件并按空库启动：' + String(this.collectionStore.corruptReason || '').slice(0, 160));
    }

    // 跟播配置库：关键词回复与场控文案，损坏也要如实提示（否则规则会「凭空消失」）。
    await this.replyStore.init();

    const statsLoaded = await this.stats.load();
    if (loaded.corrupt) {
      this.lastError = { code: 'STATE_CORRUPT', message: loaded.reason, at: this.now() };
    } else if (statsLoaded.corrupt) {
      this.lastError = { code: 'STATS_CORRUPT', message: statsLoaded.reason, at: this.now() };
    }

    await this.#persist();
    await this.#log(SYSTEM_ACCOUNT_ID, interrupted ? 'warn' : 'info', 'boot',
      '服务已启动；账号 ' + this.state.accounts.length + ' 个'
      + (interrupted ? '；上次未结束的任务 ' + interrupted + ' 个已标记为中断' : ''),
      { accounts: this.state.accounts.length, interrupted });
    return this;
  }

  // ---------- 查询 ----------

  #find(accountId) {
    return this.state.accounts.find((a) => a.id === String(accountId)) || null;
  }

  #aggregateStats() {
    const totals = { roundCarted: 0, totalCarted: 0, explainedTotal: 0 };
    for (const a of this.state.accounts) {
      const s = this.stats.snapshot(a.id);
      totals.roundCarted += s.roundCarted;
      totals.totalCarted += s.totalCarted;
      totals.explainedTotal += s.explainedTotal;
    }
    return totals;
  }

  sessionInvalidList() {
    return Object.entries(this.state.sessionInvalid || {})
      .map(([accountId, v]) => ({ accountId, account: maskAccountLabel(accountId), at: Number(v?.at) || 0, reason: String(v?.reason || '') }))
      .sort((a, b) => b.at - a.at);
  }

  snapshot() {
    return {
      version: 1,
      accounts: this.state.accounts.map((a) => toAccountView(a, this.stats.snapshot(a.id))),
      running: this.locks.snapshot().map((r) => ({ ...r, account: maskAccountLabel(r.accountId) })),
      tasks: this.state.tasks.slice(-12).reverse(),
      auth: this.authorizer.status(),
      sessionInvalid: this.sessionInvalidList(),
      totals: this.#aggregateStats(),
      lastError: this.lastError,
      // 选品控件所需的常量由服务端下发：界面不自己抄一份类目/属性表，
      // 否则协议一改就要同时改两处，且一定会漏。
      live: this.state.accounts.length
        ? Object.fromEntries(this.state.accounts.map((a) => [a.id, this.#liveView(a.id)]))
        : {},
      // 轮换视图与 live 同形：按账号下发，界面不需要自己拼状态。
      rotation: this.state.accounts.length
        ? Object.fromEntries(this.state.accounts.map((a) => [a.id, this.rotationView(a.id)]))
        : {},
      // 采集与补上架：同样按账号下发；界面不做任何「推导状态」，只照画。
      collection: this.state.accounts.length
        ? Object.fromEntries(this.state.accounts.map((a) => [a.id, this.collectionView(a.id)]))
        : {},
      backlog: this.state.accounts.length
        ? Object.fromEntries(this.state.accounts.map((a) => [a.id, this.backlogView(a.id)]))
        : {},
      // 整批换车与备货：同样按账号下发，界面不做任何「推导状态」，只照画。
      rebatch: this.state.accounts.length
        ? Object.fromEntries(this.state.accounts.map((a) => [a.id, this.rebatchView(a.id)]))
        : {},
      stock: this.state.accounts.length
        ? Object.fromEntries(this.state.accounts.map((a) => [a.id, this.stockView(a.id)]))
        : {},
      // 跟播（F 组）：自身画像/关键词回复库/弹幕监听/场控，按账号下发，界面照画。
      replyKeywords: this.state.accounts.length
        ? Object.fromEntries(this.state.accounts.map((a) => [a.id, this.replyStore.snapshot(a.id).keywordReplies]))
        : {},
      fieldMsgs: this.state.accounts.length
        ? Object.fromEntries(this.state.accounts.map((a) => [a.id, this.replyStore.snapshot(a.id).fieldMsgs]))
        : {},
      danmaku: this.state.accounts.length
        ? Object.fromEntries(this.state.accounts.map((a) => [a.id, this.danmakuView(a.id)]))
        : {},
      fieldControl: this.state.accounts.length
        ? Object.fromEntries(this.state.accounts.map((a) => [a.id, this.fieldControlView(a.id)]))
        : {},
      followMeta: {
        commentMinIntervalMs: 3000,
        commentMaxLen: 40,
        seenMax: 2000,
        liveStoppedThreshold: 5,
        fieldControlIntervalMs: FIELD_CONTROL_DEFAULTS.intervalMs,
      },
      // 谁在负责上架（备货 / 自动补上架 / 都没有）：两条线共用同一个写动作，界面必须能看见。
      shelfOwner: this.state.accounts.length
        ? Object.fromEntries(this.state.accounts.map((a) => [a.id, this.shelfOwnerView(a.id)]))
        : {},
      // 采集的参数表与上限由服务端下发：界面不自己抄一份预订/档位/节奏，
      // 否则协议一改就要同时改两处，且一定会漏。
      collectionMeta: this.collectionMeta(),
      backlogMeta: this.backlogMeta(),
      rebatchMeta: this.rebatchMeta(),
      stockMeta: this.stockMeta(),
      // 长驻任务的现状（含暂停原因与「从哪继续」）：界面直接照画，不自己猜。
      jobs: this.jobs.views().map((v) => ({ ...v, account: maskAccountLabel(v.accountId) })),
      cartMeta: { target: CART_TARGET, batch: CART_BATCH, explainMinIntervalMs: EXPLAIN_MIN_INTERVAL_MS },
      catalogMeta: {
        categories: CATEGORIES.map((c) => ({ name: c.name, channelId: c.channelId })),
        tags: ITEM_TAGS.map((t) => ({ name: t.name })),
        sorts: SORTS.map((s) => ({ label: s.label })),
        localSorts: LOCAL_SORTS,
        minSold: MIN_SOLD_DEFAULT,
        fixedMax: FIXED_MAX,
      },
      limits: {
        minLoginCookieHits: MIN_LOGIN_COOKIE_HITS,
        checkTimeoutMs: this.checker.timeoutMs,
        logRetentionRows: this.logs.retentionRows,
      },
      startedAt: this.state.startedAt || null,
    };
  }

  async accountView(accountId) {
    const rec = this.#find(accountId);
    if (!rec) return fail(new AppError('ACCOUNT_NOT_FOUND', '账号不存在：' + String(accountId)));
    return ok(toAccountView(rec, this.stats.snapshot(rec.id)));
  }

  // ---------- A6：单账号单例 ----------

  async runExclusive(accountId, { label }, fn) {
    const taskId = 't' + (++this.seq) + '-' + this.now();
    const got = this.locks.acquire(accountId, { label, taskId });
    if (!isOk(got)) {
      await this.#log(accountId, 'warn', 'task_rejected', got.error.message);
      return got;
    }
    const record = {
      id: taskId, accountId: String(accountId), account: maskAccountLabel(accountId),
      label: String(label), status: 'running', startedAt: this.now(), endedAt: 0, error: '',
    };
    this.state.tasks.push(record);
    if (this.state.tasks.length > MAX_TASKS) this.state.tasks = this.state.tasks.slice(-MAX_TASKS);
    await this.#persist();
    try {
      const out = await fn({ taskId });
      record.status = isOk(out) ? 'done' : 'failed';
      record.error = isOk(out) ? '' : String(out.error?.message || '').slice(0, 200);
      return out;
    } catch (e) {
      record.status = 'failed';
      record.error = String(e?.message || e).slice(0, 200);
      throw e;
    } finally {
      record.endedAt = this.now();
      this.locks.release(accountId, taskId);
      await this.#persist();
      this.emit('tasks', this.snapshot().tasks);
    }
  }

  // ---------- A5：打开账号对应的中控后台 ----------

  async openBackend({ accountId, which }) {
    const id = String(accountId || '');
    if (!id) return fail(new AppError('NO_ACCOUNT', '请先选择账号'));
    const rec = this.#find(id);
    if (rec.error) return fail(rec.error);
    const cookies = await this.#cookiesFor(id);
    const res = await this.backendOpener.open({ accountId: id, which, cookies: cookies || [] });
    if (isOk(res)) {
      await this.#log(id, 'info', 'backend_open',
        '已在内置浏览器打开' + (which === 'zs' ? '商家小店后台' : '创作服务平台后台'),
        { which, reused: res.value.reused, atLogin: res.value.atLogin, cookieCount: res.value.cookieCount });
    }
    return res;
  }

  // ---------- A1：扫码授权 ----------

  async authorize({ label = '' } = {}) {
    if (this.authorizer.isRunning()) {
      return fail(new AppError('AUTH_RUNNING', '已有扫码授权正在进行，请先完成扫码或点取消'));
    }
    const res = await this.authorizer.start({ label });
    if (!isOk(res)) {
      await this.#log(SYSTEM_ACCOUNT_ID, 'warn', 'auth_failed', res.error.message);
      return res;
    }
    const { cookies, hits, keys } = res.value;
    const accountId = accountIdFromCookies(cookies);
    if (!accountId) {
      const id = cookieIdentity(cookies);
      await this.#log(SYSTEM_ACCOUNT_ID, 'error', 'auth_no_identity',
        '扫码完成但未识别出账号身份字段，未保存登录态',
        { identityKeys: Object.keys(id) });
      return fail(new AppError('NO_IDENTITY',
        '已读到登录态，但没有识别出账号身份字段（需含 userId/sellerId/merchantSellerId 之一）。'
        + '请确认扫码的是商家/达人账号，而不是普通消费者账号。'));
    }
    await this.secrets.save(accountId, cookies);
    const existing = this.#find(accountId);
    const record = normalizeAccountRecord({
      ...(existing || { id: accountId }),
      id: accountId,
      label: (existing && existing.label) || label || accountId,
      status: existing ? existing.status : 'unknown',
      lastMessage: '已保存登录态，正在校验',
      cookieCount: cookies.length,
      loginCookieHits: hits,
      hasCookies: true,
      updatedAt: this.now(),
    }, this.now());
    if (existing) Object.assign(existing, record);
    else this.state.accounts.push(record);
    delete this.state.sessionInvalid[accountId];
    this.notifier.reset(accountId);
    await this.#persist();
    await this.#log(accountId, 'info', 'auth_ok',
      '扫码授权成功，已保存登录态（关键 cookie 命中 ' + hits + '/' + MIN_LOGIN_COOKIE_HITS + '）',
      { hits, keys: keys.length, cookieCount: cookies.length });

    // 授权后立刻校验一次：状态必须来自平台，而不是"刚读到 cookie 就算在线"。
    const checked = await this.checkAccount(accountId);
    return ok({ accountId, check: isOk(checked) ? checked.value : { status: 'unknown', message: checked.error.message } });
  }

  // ---------- A2：导入 cookie JSON ----------

  async importCookies({ text = '', label = '' } = {}) {
    const parsed = parseCookieJson(text, { now: this.now });
    if (!isOk(parsed)) {
      await this.#log(SYSTEM_ACCOUNT_ID, 'warn', 'cookie_import_invalid', parsed.error.message);
      return parsed;
    }
    const { cookies, accountId, hits, keys, missing, dropped, expiredCount } = parsed.value;
    if (this.locks.get(accountId)) {
      return fail(new AppError('ACCOUNT_BUSY',
        '该账号正在执行任务，请等它结束或先停止后再导入；直接覆盖登录态会让在途请求用新旧两套 cookie。'));
    }
    await this.secrets.save(accountId, cookies);
    const existing = this.#find(accountId);
    const record = normalizeAccountRecord({
      ...(existing || { id: accountId }),
      id: accountId,
      label: (existing && existing.label) || label || accountId,
      status: existing ? existing.status : 'checking',
      lastMessage: '已导入登录态，正在校验',
      cookieCount: cookies.length,
      loginCookieHits: hits,
      hasCookies: true,
      updatedAt: this.now(),
    }, this.now());
    if (existing) Object.assign(existing, record);
    else this.state.accounts.push(record);
    delete this.state.sessionInvalid[accountId];
    this.notifier.reset(accountId);
    await this.#persist();
    await this.#log(accountId, 'info', 'cookie_import_ok',
      '已导入 cookie 登录态（关键 cookie 命中 ' + hits + '/' + MIN_LOGIN_COOKIE_HITS + '）',
      { hits, keys: keys.length, cookieCount: cookies.length, dropped, expiredCount, missing: missing.length });
    const checked = await this.checkAccount(accountId);
    const check = isOk(checked)
      ? checked.value
      : { status: 'unknown', message: checked.error.message };
    return ok({ accountId, hits, keys, missing, check });
  }

  async cancelAuthorize() {
    const cancelled = this.authorizer.cancel();
    return ok({ cancelled });
  }

  // ---------- A3：登录态校验 ----------

  async checkAccount(accountId) {
    const id = String(accountId);
    const rec = this.#find(id);
    if (!rec) return fail(new AppError('ACCOUNT_NOT_FOUND', '账号不存在：' + id));
    return this.runExclusive(id, { label: '登录态校验' }, async () => {
      const cookies = await this.secrets.load(id);
      rec.status = 'checking';
      rec.updatedAt = this.now();
      this.emit('accounts', this.snapshot().accounts);
      const startedAt = this.now();
      const res = await this.checker.check({ accountId: id, cookies });
      if (!isOk(res)) {
        rec.status = 'offline';
        rec.lastMessage = res.error.message;
        rec.lastCheckedAt = this.now();
        rec.updatedAt = this.now();
        await this.#persist();
        await this.#log(id, 'error', 'check_failed', res.error.message);
        return res;
      }
      const v = res.value;
      // 校验自己判出"失效"时也要走停线通道：否则界面显示已失效、日志里却没有
      // 停线记录，用户排查时看不到"什么时候停的、为什么停"。
      // 用 notifier 触发（而不是直接写状态）保证两条入口共用同一个去重窗口：
      // 请求层已经报过失效时，这里是一次空操作，不会重复写日志。
      if (v.status === 'expired') this.notifier.notify(id);

      const invalid = this.state.sessionInvalid[id];
      if (invalid && Number(invalid.at) >= startedAt) {
        // 校验期间已触发停线：以停线结论为准，不要被这次结果覆盖成在线。
        rec.status = 'expired';
        rec.lastMessage = '登录态已失效，请重新扫码授权';
      } else {
        rec.status = v.status === 'online' ? 'online' : (v.status === 'expired' ? 'expired' : 'offline');
        rec.lastMessage = v.message;
        if (v.nickname) rec.nickname = v.nickname;
        if (rec.status === 'online') {
          delete this.state.sessionInvalid[id];
          this.notifier.reset(id);
        }
      }
      rec.lastCheckedAt = this.now();
      rec.updatedAt = this.now();
      rec.cookieCount = Array.isArray(cookies) ? cookies.length : 0;
      rec.loginCookieHits = Array.isArray(cookies) ? loginCookieHits(cookies).hits : 0;
      await this.#persist();
      await this.#log(id, rec.status === 'online' ? 'info' : 'warn', 'check',
        '登录态校验：' + rec.lastMessage, { status: rec.status });
      this.emit('accounts', this.snapshot().accounts);
      return ok({ ...v, status: rec.status, message: rec.lastMessage });
    });
  }

  async checkAll() {
    const results = [];
    for (const a of [...this.state.accounts]) {
      const r = await this.checkAccount(a.id);
      results.push({ accountId: a.id, ok: isOk(r), message: isOk(r) ? r.value.message : r.error.message });
    }
    return ok({ results, totals: this.#aggregateStats() });
  }

  // ---------- I2：导出运行日志 ----------

  async exportLogs(accountId) {
    const id = String(accountId ?? '');
    if (id !== SYSTEM_ACCOUNT_ID && !this.#find(id)) {
      return fail(new AppError('ACCOUNT_NOT_FOUND', '账号不存在：' + id));
    }
    const out = await this.logs.exportText(id, { now: this.now });
    await this.#log(SYSTEM_ACCOUNT_ID, 'info', 'log_export',
      '已导出 ' + maskAccountLabel(id) + ' 的运行日志（' + out.rows + ' 条）',
      { rows: out.rows, prunedBefore: out.stats.prunedBefore });
    return ok(out);
  }

  // ---------- 账号删除 ----------

  async removeAccount(accountId, { confirm = false } = {}) {
    const id = String(accountId);
    const rec = this.#find(id);
    if (!rec) return fail(new AppError('ACCOUNT_NOT_FOUND', '账号不存在：' + id));
    if (confirm !== true) {
      return fail(new AppError('CONFIRM_REQUIRED', '删除账号会同时清掉本机登录态与统计，请确认后再执行'));
    }
    const held = this.locks.get(id);
    if (held) {
      return fail(new AppError('ACCOUNT_BUSY',
        '该账号正在执行「' + held.label + '」，请先等它结束或停止后再删除'));
    }
    // 清理范围严格按账号主键分桶，绝不清整个文件或其它账号的分桶。
    // 桌面版删的是 data/<safe>.db + .lock + wal/shm；Mini App 没有文件锁
    // （见 lock.mjs：内存单例 + 进程退出即消失），对应的是这里释放内存占用，
    // 以及把下面这些按账号落盘的运行库分桶逐一键删掉。
    const cleaned = [];
    const clean = async (name, fn) => {
      try { await fn(); cleaned.push(name); } catch (e) {
        this.logger?.warn?.('account_cleanup_failed', { account: maskAccountLabel(id), part: name, error: e?.message || String(e) });
      }
    };

    this.state.accounts = this.state.accounts.filter((a) => a.id !== id);
    delete this.state.sessionInvalid[id];
    this.notifier.reset(id);
    this.locks.release(id);
    for (const map of [this.aborts, this.liveSessions, this.rotations, this.collections,
      this.backlogs, this.rebatches, this.stocks, this.danmakuPollers, this.fieldControls,
      this.commentSenders, this.searchStates, this.explainThrottles, this.snapshotTrackers]) {
      map.delete(id);
    }
    await clean('state', () => this.#persist());
    await clean('secrets', () => this.secrets.remove(id));
    await clean('stats', () => this.stats.remove(id));
    await clean('catalog', () => this.catalog.removeAccount(id));
    await clean('collection', () => this.collectionStore.removeAccount(id));
    await clean('reply', () => this.replyStore.removeAccount(id));
    await clean('logs', () => this.logs.removeAccount(id));
    await clean('jobs', () => this.jobs.removeAccount(id));
    await this.#log(SYSTEM_ACCOUNT_ID, 'warn', 'account_removed',
      '已删除账号及其本机运行库/登录态/任务记录：' + maskAccountLabel(id),
      { cleaned, failed: ['state', 'secrets', 'stats', 'catalog', 'collection', 'reply', 'logs', 'jobs'].filter((p) => !cleaned.includes(p)) });
    return ok({ removed: id, cleaned });
  }

  // ---------- B7：失效停线 ----------

  #onSessionInvalid(accountId, reason = '接口返回登录失效（401/403 或业务鉴权码/登录文案）') {
    const id = String(accountId);
    const rec = this.#find(id);
    const at = this.now();
    this.state.sessionInvalid[id] = { at, reason };
    if (rec) {
      rec.status = 'expired';
      rec.lastMessage = '登录态已失效，请重新扫码授权';
      rec.updatedAt = at;
    }
    // 停掉该账号在跑的任务：先中止在途请求，再让任务自己收尾（不在这里强删锁）。
    const stops = this.aborts.get(id);
    if (stops) for (const stop of [...stops]) { try { stop(); } catch { /* 单个中止失败不阻塞其它 */ } }
    // 讲解轮换也必须停：登录态失效后每一次 start 都只会失败，
    // 留着它跑就是持续撞平台、并在日志里刷满同样的错误。
    const rot = this.#rotationEntry(id);
    if (rot) {
      rot.rotation.stop(STOP_REASON.SESSION_INVALID, '登录态已失效，讲解轮换已停止');
      this.#rotationUnschedule(rot);
      if (!rot.released) {
        this.#rotationRelease({ taskId: rot.taskId, record: rot.record }, {
          accountId: id, status: 'failed', error: '登录态已失效',
        });
        rot.released = true;
      }
      this.emit('rotation', { accountId: id, view: this.rotationView(id) });
    }
    // 采集与补上架同理：登录态失效后每一次搜索/加货架都只会失败，
    // 留着它们跑就是持续撞平台、并把同样的错误刷满日志。
    // 这里用「停」而不是「暂停」：失效不能靠点「继续」恢复，必须先重新扫码授权。
    // 收口本身要写台账，失败不能变成未处理的 Promise 拒绝（那会让进程打一堆无意义告警）。
    void this.#stopCollectionOffline(id, '登录态已失效，自动采集已停止')
      .catch((err) => this.logger?.warn?.('collection_stop_offline_failed', { error: err?.message || String(err) }));
    void this.#stopBacklogOffline(id, '登录态已失效，自动补上架已停止')
      .catch((err) => this.logger?.warn?.('backlog_stop_offline_failed', { error: err?.message || String(err) }));
    // 换车与备货同样停线：它们都在写平台（整车增删 / 加货架），失效后继续跑只会把
    // 同样的错误刷满日志，并让「停在中间态」的真相被噪声埋掉。
    void this.#stopRebatchOffline(id, '登录态已失效，整批换车已停止')
      .catch((err) => this.logger?.warn?.('rebatch_stop_offline_failed', { error: err?.message || String(err) }));
    void this.#stopStockOffline(id, '登录态已失效，备货已停止')
      .catch((err) => this.logger?.warn?.('stock_stop_offline_failed', { error: err?.message || String(err) }));
    this.#persist().catch(() => {});
    void this.#log(id, 'error', 'session_invalid',
      '登录态已失效，已停止该账号正在跑的任务；请重新扫码授权（5 分钟内不重复提示）');
    this.emit('session-invalid', { accountId: id, at, reason: this.state.sessionInvalid[id].reason });
    this.emit('accounts', this.snapshot().accounts);
  }

  registerAbort(accountId, stop) {
    const id = String(accountId);
    if (!this.aborts.has(id)) this.aborts.set(id, new Set());
    const set = this.aborts.get(id);
    set.add(stop);
    return () => set.delete(stop);
  }

  /** 手动停线入口（供后续任务链与界面使用）。 */
  async stopAccount(accountId, reason = '手动停止') {
    const id = String(accountId);
    this.notifier.reset(id);
    const triggered = this.notifier.notify(id);
    await this.#log(id, 'warn', 'stop_requested', '已请求停止该账号的任务：' + reason);
    return ok({ triggered });
  }

  // ---------- I1 / I3：日志与统计 ----------

  async recentLogs(accountId, limit = 200) {
    const rows = await this.logs.recent(String(accountId), limit);
    const stats = await this.logs.stats(String(accountId));
    return ok({ rows, stats });
  }

  async logAccounts() {
    const ids = [...this.state.accounts.map((a) => a.id), SYSTEM_ACCOUNT_ID];
    return ok(ids.map((id) => ({ id, label: id === SYSTEM_ACCOUNT_ID ? '系统' : id })));
  }

  async accountStats(accountId) {
    const id = String(accountId);
    if (id !== SYSTEM_ACCOUNT_ID && !this.#find(id)) {
      return fail(new AppError('ACCOUNT_NOT_FOUND', '账号不存在：' + id));
    }
    return ok({ stats: this.stats.snapshot(id), log: await this.logs.stats(id) });
  }

  async startRound(accountId) {
    const id = String(accountId);
    if (!this.#find(id)) return fail(new AppError('ACCOUNT_NOT_FOUND', '账号不存在：' + id));
    const stats = await this.stats.startRound(id);
    await this.#log(id, 'info', 'round_start', '开始新一轮：本轮上车计数已清零，累计与讲解历史保留');
    return ok({ stats });
  }

  /** 后续阶段（上车成功后）调用；本批不产生业务调用。 */
  async recordCartAdded(accountId, n = 1) {
    const id = String(accountId);
    const stats = await this.stats.cartAdded(id, n);
    await this.#log(id, 'info', 'cart_added', '上车成功 ' + n + ' 件', { round: stats.roundCarted, total: stats.totalCarted });
    return ok({ stats });
  }

  /** 后续阶段（开始讲解后）调用；本批不产生业务调用。 */
  async recordExplained(accountId, itemId) {
    const id = String(accountId);
    const stats = await this.stats.explained(id, itemId);
    await this.#log(id, 'info', 'explained', '开始讲解商品 ' + String(itemId).slice(0, 32), { total: stats.explainedTotal });
    return ok({ stats });
  }

  // ---------- C1–C7：选品（找货 → 收进自己的库 → 管本地库） ----------
  //
  // 只在只读平台上工作：搜索、按 ID 验证都是读；写入只落在本机 catalog.json。
  // 每个会打平台的动作都走账号单例，避免"搜索还在翻页、导入又开一条"把同一账号
  // 打成两条并发链。

  #requireAccount(accountId) {
    const id = String(accountId ?? '');
    if (!id) return { error: new AppError('BAD_REQUEST', '缺少账号标识') };
    const rec = this.#find(id);
    if (!rec) return { error: new AppError('ACCOUNT_NOT_FOUND', '账号不存在：' + id) };
    return { id, rec };
  }

  async #cookiesFor(id) {
    const cookies = await this.secrets.load(id);
    return Array.isArray(cookies) && cookies.length ? cookies : null;
  }

  #searchView(id) {
    const s = this.searchStates.get(id);
    const localIds = this.catalog.localIds(id);
    if (!s) {
      return {
        keyword: '', items: [], total: 0, fetchedPages: 0, hasMore: false,
        nextCursor: 0, emptyKind: '', emptyNote: '', at: 0, filters: null, sortBy: 'platform',
      };
    }
    const items = (s.shown || s.items).map((it) => ({
      relItemId: it.relItemId,
      distributeItemId: it.distributeItemId,
      title: it.title,
      price: it.price,
      commissionRate: it.commissionRate,
      profitAmount: it.profitAmount,
      soldCount: it.soldCount,
      seller: it.seller,
      imgUrl: it.imgUrl,
      isAdded: Boolean(it.isAdded),
      inLibrary: localIds.has(it.relItemId),
    }));
    return {
      keyword: s.keyword,
      items,
      total: s.items.length,
      shown: items.length,
      fetchedPages: s.fetchedPages,
      hasMore: s.hasMore,
      nextCursor: s.nextCursor,
      emptyKind: s.emptyKind,
      emptyNote: s.emptyNote,
      at: s.at,
      filters: s.filters || null,
      sortBy: s.sortBy || 'platform',
    };
  }

  /** C1：关键词搜索（按页累加，可从上次游标继续抓）。 */
  async searchCatalog(params = {}) {
    const { id, error } = this.#requireAccount(params.accountId);
    if (error) return fail(error);
    const keyword = String(params.keyword ?? '').trim();
    if (!keyword) return fail(new AppError('BAD_REQUEST', '请输入搜索关键词'));
    const cookies = await this.#cookiesFor(id);
    if (!cookies) {
      return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权后再搜索'));
    }
    const ranges = normalizeRanges(params);
    const sortSpec = sortSpecFor(params.sort);
    const channelId = channelIdFor(params.category);
    const tagCodes = tagCodesFor(params.tags);
    const startCursor = Math.max(0, Math.trunc(Number(params.pcursor) || 0));
    const maxPages = Math.max(1, Math.min(MAX_PAGES, Math.trunc(Number(params.maxPages) || MAX_PAGES)));

    return this.runExclusive(id, { label: '选品搜索' }, async () => {
      let stopped = false;
      const off = this.registerAbort(id, () => { stopped = true; });
      try {
        const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
        const res = await paginateSearch({
          client, isStopped: () => stopped, keyword, channelId,
          orderType: sortSpec.orderType, orderVal: sortSpec.orderVal, tagCodes,
          priceMin: ranges.priceMin, priceMax: ranges.priceMax,
          commissionMin: ranges.commissionMin, commissionMax: ranges.commissionMax,
          soldMin: ranges.soldMin, soldMax: ranges.soldMax,
          startCursor, maxPages,
        });
        if (!res) return ok({ stopped: true, message: '已停止搜索' });
        if (!isOk(res)) {
          await this.#log(id, 'warn', 'catalog_search_failed', '选品搜索失败：' + res.error.message);
          return res;
        }
        const v = res.value;
        const prev = this.searchStates.get(id);
        const items = startCursor > 0 && prev ? prev.items.concat(v.items) : v.items.slice();
        const state = {
          keyword, channelId, tagCodes, ranges,
          sort: params.sort || '', orderType: sortSpec.orderType, orderVal: sortSpec.orderVal,
          items, shown: null, filters: null, sortBy: 'platform',
          fetchedPages: v.fetchedPages, hasMore: v.hasMore, nextCursor: v.nextCursor,
          emptyKind: v.emptyKind, emptyNote: v.emptyNote, at: this.now(),
        };
        this.searchStates.set(id, state);
        const note = v.emptyKind ? (SEARCH_NOTE_TEXT[v.emptyKind] || '') : '';
        await this.#log(id, v.items.length ? 'info' : 'warn', 'catalog_search',
          '选品搜索「' + keyword + '」：' + items.length + ' 个商品'
          + (v.hasMore ? '（还有更多）' : '（已到底）') + (note ? '；' + note : ''),
          { pages: v.fetchedPages, count: items.length, emptyKind: v.emptyKind || '' });
        return ok({ ...this.#searchView(id), note });
      } finally {
        off();
      }
    });
  }

  /** C2：本地筛选与本地排序（纯本地计算，不请求平台）。 */
  async refineCatalog({ accountId, filters = {}, sortBy = 'platform' } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const s = this.searchStates.get(id);
    if (!s || !s.items.length) {
      return fail(new AppError('EMPTY_SEARCH', '还没有搜索结果，请先搜索再筛选'));
    }
    const ranges = normalizeRanges(filters || {});
    let items;
    try {
      items = filterItems(s.items, ranges);
    } catch (e) {
      return fail(new AppError('BAD_ITEMS', '筛选失败：' + (e?.message || String(e))));
    }
    const sorted = sortItems(items, sortBy);
    s.shown = sorted;
    s.filters = ranges;
    s.sortBy = sortBy;
    await this.#log(id, 'info', 'catalog_refine',
      '本地筛选：' + sorted.length + '/' + s.items.length + ' 个商品符合条件（未请求平台）',
      { shown: sorted.length, total: s.items.length });
    return ok(this.#searchView(id));
  }

  /** C3：把搜索结果里的商品加入本地库（幂等：已在库的直接跳过）。 */
  async addToLocal({ accountId, ids = [] } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const wanted = [...new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x ?? '').trim()).filter(Boolean))];
    if (!wanted.length) return fail(new AppError('BAD_REQUEST', '请先勾选要加入本地库的商品'));
    const s = this.searchStates.get(id);
    const byId = new Map((s ? s.items : []).map((it) => [String(it.relItemId), it]));
    const picked = [];
    const missing = [];
    for (const rid of wanted) {
      const it = byId.get(rid);
      if (it) picked.push(it); else missing.push(rid);
    }
    const out = await this.catalog.addLocalMany(id, picked, { addedFrom: 'search' });
    const failures = [
      ...missing.map((rid) => ({ id: rid, reason: '不在本次搜索结果中（请重新搜索后再入库）' })),
      ...out.zeroSales.map((rid) => ({ id: rid, reason: '月销量小于 ' + MIN_SOLD_DEFAULT + '，已跳过' })),
    ];
    await this.#log(id, 'info', 'catalog_add_local',
      '加入本地库：新增 ' + out.added.length + ' 件，已在库跳过 ' + out.exists.length + ' 件'
      + (out.zeroSales.length ? '，月销为 0 跳过 ' + out.zeroSales.length + ' 件' : ''),
      { added: out.added.length, exists: out.exists.length, zeroSales: out.zeroSales.length });
    return ok({
      added: out.added.length,
      addedIds: out.added,
      skipped: out.exists,
      zeroSales: out.zeroSales,
      missing,
      failures,
      search: this.#searchView(id),
      catalog: this.catalog.snapshot(id),
    });
  }

  /**
   * C4 / C5：粘贴文本导入。
   * mode='link' 走"链接或 ID"（每个 token 里抽 6 位以上数字），target='fixed' 只认纯数字。
   * 每条都真的搜一次并匹配 relItemId，月销量 < 1 的跳过。
   */
  async importIds({ accountId, text = '', target = 'local', mode = 'link', throttleMs = null } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const asFixed = target === 'fixed';
    const raw = String(text ?? '');
    const useStrict = asFixed || mode === 'plain';
    const ids = useStrict ? parseFixedIdText(raw) : parseLinkOrIdText(raw);
    if (!ids.length) {
      return fail(new AppError('BAD_REQUEST', useStrict
        ? '没有识别出商品 ID：固定商品区只接受纯数字 ID（每行一个或逗号分隔）'
        : '没有识别出商品 ID：请粘贴商品链接或商品 ID（需含 6 位以上数字）'));
    }
    if (ids.length > 300) {
      return fail(new AppError('BAD_REQUEST', '一次最多导入 300 个商品 ID，请分批粘贴（当前 ' + ids.length + ' 个）'));
    }
    const cookies = await this.#cookiesFor(id);
    if (!cookies) {
      return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权后再导入'));
    }
    const existing = asFixed ? this.catalog.fixedIds(id) : this.catalog.localIds(id);

    return this.runExclusive(id, { label: asFixed ? '批量导入固定商品' : '按链接/ID 导入本地库' }, async () => {
      let stopped = false;
      const off = this.registerAbort(id, () => { stopped = true; });
      try {
        const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
        const throttle = throttleMs === null ? this.importThrottleMs : Math.max(0, Number(throttleMs) || 0);
        const sleep = this.importSleep || ((ms) => new Promise((r) => { setTimeout(r, ms); }));
        const res = await importByVerification({
          client, ids, target: asFixed ? 'fixed' : 'local', existingIds: existing,
          throttleMs: throttle, sleep, isStopped: () => stopped,
          onProgress: (message) => this.emit('catalog-progress', { accountId: id, message }),
          addLocal: (item) => this.catalog.addLocal(id, item, { addedFrom: 'link' }),
          addFixed: (item) => this.catalog.addFixed(id, {
            relItemId: item.relItemId, title: item.title, price: item.price,
          }),
          minSold: MIN_SOLD_DEFAULT,
          isFull: () => this.catalog.fixedCount(id) >= FIXED_MAX,
        });
        if (!res) return ok({ stopped: true, message: '已停止导入' });
        if (!isOk(res)) return res;
        const v = res.value;
        const summary = '新增 ' + v.success.length + ' 个，已存在 ' + v.skipped.length + ' 个'
          + (v.invalid.length ? '，无效 ' + v.invalid.length + ' 个' : '')
          + (v.zeroSales && v.zeroSales.length ? '，月销为 0 跳过 ' + v.zeroSales.length + ' 个' : '')
          + ((v.full && v.full.length) ? '，固定区已满 ' + v.full.length + ' 个' : '');
        await this.#log(id, 'info', asFixed ? 'catalog_import_fixed' : 'catalog_import_local',
          (asFixed ? '批量导入固定商品' : '按链接/ID 导入本地库') + '：' + summary,
          { total: v.total, success: v.success.length, invalid: v.invalid.length });
        return ok({
          target: asFixed ? 'fixed' : 'local',
          total: v.total,
          success: v.success,
          skipped: v.skipped,
          invalid: v.invalid,
          zeroSales: v.zeroSales || [],
          full: v.full || [],
          failures: v.failures || [],
          summary,
          catalog: this.catalog.snapshot(id),
        });
      } finally {
        off();
      }
    });
  }

  /** C5：固定区单条添加（同样先按 ID 验证、同样过月销门槛）。 */
  async addFixedOne({ accountId, relItemId = '' } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const rid = String(relItemId ?? '').trim();
    if (!rid) return fail(new AppError('BAD_REQUEST', '请输入商品 ID'));
    if (!/^\d+$/.test(rid)) return fail(new AppError('BAD_REQUEST', '商品 ID 必须是纯数字'));
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权后再添加'));

    return this.runExclusive(id, { label: '添加固定商品' }, async () => {
      let stopped = false;
      const off = this.registerAbort(id, () => { stopped = true; });
      try {
        if (this.catalog.fixedIds(id).has(rid)) {
          return ok({ added: false, exists: true, message: '该商品已在固定商品区（未重复添加）', catalog: this.catalog.snapshot(id) });
        }
        const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
        const verified = await verifyOneById({ client, id: rid, minSold: MIN_SOLD_DEFAULT });
        if (stopped) return ok({ stopped: true, message: '已停止' });
        if (!isOk(verified)) {
          await this.#log(id, 'warn', 'catalog_fixed_verify_failed', verified.error.message);
          return verified;
        }
        const item = verified.value;
        const written = await this.catalog.addFixed(id, { relItemId: rid, title: item.title, price: item.price });
        if (written.reason === ADD_REASONS.FULL) {
          return fail(new AppError('FIXED_FULL',
            '固定商品区最多 ' + FIXED_MAX + ' 个，请先在下方固定清单里删除一些再添加'));
        }
        await this.#log(id, 'info', 'catalog_fixed_add', '固定商品添加成功：' + String(item.title || rid).slice(0, 40));
        return ok({
          added: written.added,
          exists: written.reason === ADD_REASONS.EXISTS,
          item: { relItemId: rid, title: item.title, price: item.price },
          message: written.added ? '已加入固定商品区' : '该商品已在固定商品区（未重复添加）',
          catalog: this.catalog.snapshot(id),
        });
      } finally {
        off();
      }
    });
  }

  /** C6：本地库视图（表格数据 + 计数 + 上限）。 */
  async listCatalog({ accountId } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const view = this.catalog.snapshot(id);
    return ok({
      ...view,
      accountId: id,
      search: this.#searchView(id),
      minSold: MIN_SOLD_DEFAULT,
      maxPages: MAX_PAGES,
      throttleMs: this.importThrottleMs,
    });
  }

  /** C6：删除本地商品（单条与批量共用）。 */
  async deleteLocal({ accountId, ids = [] } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const list = (Array.isArray(ids) ? ids : [ids]).map((x) => String(x ?? '').trim()).filter(Boolean);
    if (!list.length) return fail(new AppError('BAD_REQUEST', '请先勾选要删除的商品'));
    const out = await this.catalog.deleteLocal(id, list);
    await this.#log(id, 'warn', 'catalog_local_delete', '已删除本地商品 ' + out.removed + ' 件', { requested: list.length });
    return ok({ removed: out.removed, catalog: this.catalog.snapshot(id) });
  }

  /** C6：清空本地库（不可逆，必须显式确认）。 */
  async clearLocal({ accountId, confirm = false } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const count = this.catalog.listLocal(id).length;
    if (confirm !== true) {
      return fail(new AppError('CONFIRM_REQUIRED',
        '清空会删除该账号本地库的全部 ' + count + ' 件商品，且不可撤销，请确认后再执行'));
    }
    if (!count) return ok({ removed: 0, message: '本地库已为空', catalog: this.catalog.snapshot(id) });
    const out = await this.catalog.clearLocal(id);
    // 清空后放弃该账号的搜索游标：否则用户重新搜同一个词会"接着以前的进度抓"，
    // 表现为清空之后加载更多拿不到最前面的商品。
    const s = this.searchStates.get(id);
    if (s) { s.nextCursor = 0; s.hasMore = false; }
    await this.#log(id, 'warn', 'catalog_local_clear', '已清空本地库 ' + out.removed + ' 件，并重置本次搜索进度', { removed: out.removed });
    return ok({ removed: out.removed, catalog: this.catalog.snapshot(id) });
  }

  /** C5：删除固定商品（单条与批量共用）。 */
  async deleteFixed({ accountId, ids = [] } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const list = (Array.isArray(ids) ? ids : [ids]).map((x) => String(x ?? '').trim()).filter(Boolean);
    if (!list.length) return fail(new AppError('BAD_REQUEST', '请先勾选要删除的固定商品'));
    const out = await this.catalog.deleteFixed(id, list);
    await this.#log(id, 'warn', 'catalog_fixed_delete', '已删除固定商品 ' + out.removed + ' 个');
    return ok({ removed: out.removed, catalog: this.catalog.snapshot(id) });
  }

  /**
   * C7：把"待手动授权"的商品放回待上架队列。
   *
   * 文案必须如实：放回队列只是让它重新排队，**并没有上架**；本阶段没有上架流水线，
   * 商品会停在"待上货架"，直到用户到快手侧手动完成上架/授权。
   */
  async retryAuth({ accountId, ids = [] } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const list = (Array.isArray(ids) ? ids : [ids]).map((x) => String(x ?? '').trim()).filter(Boolean);
    if (!list.length) return fail(new AppError('BAD_REQUEST', '请先勾选「待手动授权」的商品行'));
    const out = await this.catalog.clearAuthBlock(id, list);
    const message = out.updated
      ? '已放回待上架队列 ' + out.updated + ' 个商品。注意：放回队列只是让它重新排队，并没有上架；'
        + '本阶段没有自动上架流程，它们会停在「待上货架」，需要你到快手侧手动上架一次完成授权。'
        + (out.missing.length ? ' 另有 ' + out.missing.length + ' 个没找到（可能已被删除），请刷新后重试。' : '')
      : '没有可放回队列的商品（选中的行可能已被删除），请刷新后重试。';
    await this.#log(id, 'info', 'catalog_retry_auth',
      '待手动授权放回队列：' + out.updated + ' 个（未上架）', { updated: out.updated, missing: out.missing.length });
    return ok({ updated: out.updated, missing: out.missing, message, catalog: this.catalog.snapshot(id) });
  }

  /**
   * 把商品标记为"待手动授权"。
   *
   * 说明：平台上"需要授权"这个状态是**上货架时**平台拒绝产生的；本阶段还没有上架
   * 流水线，所以提供这个手动入口，让用户在快手侧真的遇到"需要授权"时能把状态记下来，
   * 后续 C7 的"放回队列"才有对象可操作。
   */
  async markAuthBlocked({ accountId, ids = [] } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const list = (Array.isArray(ids) ? ids : [ids]).map((x) => String(x ?? '').trim()).filter(Boolean);
    if (!list.length) return fail(new AppError('BAD_REQUEST', '请先勾选商品'));
    const out = await this.catalog.markAuthBlocked(id, list);
    const message = out.updated
      ? '已标记 ' + out.updated + ' 个商品为「待手动授权」。请先在快手侧手动上架一次完成授权，再点「放回队列」重新尝试。'
      : '没有可标记的商品（选中的行可能已被删除），请刷新后重试。';
    await this.#log(id, 'warn', 'catalog_mark_auth', '标记待手动授权：' + out.updated + ' 个', { updated: out.updated });
    return ok({ updated: out.updated, missing: out.missing, message, catalog: this.catalog.snapshot(id) });
  }


  // ---------- C8–C12：货架、小黄车、讲解、读车与成交 ----------
  //
  // 这一段的每个写操作都必须回答同一个问题：「平台到底执行了没有？」
  //   - 加货架：平台没给明确结果 -> unknown，**不再发写请求**（见 shelf-service）；
  //   - 上车/下车：没拿到确认 -> 只读回查，绝不重发 cart_modify（见 cart-service）；
  //   - 讲解：21 视为已在讲（成功），120103005 才允许退避重试一次。
  // 读车失败时整轮跳过结算——这条护栏写在 settlementGate 里，只此一处。

  #explainThrottleFor(id) {
    if (!this.explainThrottles.has(id)) {
      this.explainThrottles.set(id, createExplainThrottle({
        minIntervalMs: EXPLAIN_MIN_INTERVAL_MS, now: this.now,
        sleep: this.explainSleep || undefined,
      }));
    }
    return this.explainThrottles.get(id);
  }

  #snapshotTrackerFor(id) {
    if (!this.snapshotTrackers.has(id)) this.snapshotTrackers.set(id, createSnapshotTracker());
    return this.snapshotTrackers.get(id);
  }

  /** 当前这一场的直播间 ID（内存，不落盘）。 */
  #liveIdFor(id) {
    return this.liveSessions.get(id) || null;
  }

  /** 产线位视图：界面据此画「中控」区（不触发任何平台调用）。 */
  #liveView(id) {
    const live = this.#liveIdFor(id);
    const snap = this.#snapshotTrackerFor(id);
    return {
      liveStreamId: live ? live.id : null,
      liveStreamIdMasked: live ? maskLiveStreamId(live.id) : '—',
      detectedAt: live ? live.at : 0,
      snapshotStaleCount: snap.count,
      snapshotStaleThreshold: snap.threshold,
      snapshotInvalid: snap.reached(),
      explainMinIntervalMs: EXPLAIN_MIN_INTERVAL_MS,
    };
  }

  /**
   * 取当前直播间 ID：先探测，失败则用这一场已经探测到的值（如果有）。
   *
   * 不硬编码默认值：探测失败且手上没有上一场的值时，直接把「没有直播间」交给调用方。
   */
  async #ensureLiveId(id, client) {
    const cached = this.#liveIdFor(id);
    if (cached && cached.id) return { id: cached.id, detected: false };
    const probe = await detectLiveStreamId(client);
    if (probe.id !== null) {
      this.liveSessions.set(id, { id: probe.id, at: this.now() });
      return { id: probe.id, detected: true };
    }
    return { id: null, detected: false, reason: probe.reason };
  }

  /**
   * B1：探测当前直播间（开播后平台有几十秒延迟，所以给出可读引导）。
   * 只读操作，但探测结果决定后续写操作的目标，因此也走账号单例。
   */
  async probeLive({ accountId } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    return this.runExclusive(id, { label: '探测直播间' }, async () => {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const probe = await detectLiveStreamId(client);
      if (probe.id === null) {
        await this.#log(id, 'warn', 'live_probe_failed', probe.reason || '没有读到直播间 ID');
        this.liveSessions.delete(id);
        return fail(new AppError('NO_LIVE_STREAM', probe.reason || '没有读到当前直播间 ID'));
      }
      this.liveSessions.set(id, { id: probe.id, at: this.now() });
      await this.#log(id, 'info', 'live_probe', '已定位直播间 ' + maskLiveStreamId(probe.id), { live: maskLiveStreamId(probe.id) });
      return ok(this.#liveView(id));
    });
  }

  /** 清掉这一场的直播间 ID（换场/下播后必须清，否则写车会打到上一场）。 */
  async clearLive({ accountId } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    this.liveSessions.delete(id);
    this.#snapshotTrackerFor(id).reset();
    await this.#log(id, 'warn', 'live_cleared', '已清掉本场直播间 ID 与快照计数');
    return ok(this.#liveView(id));
  }

  /**
   * C8：把一个商品加进「我的推广货架」。
   *
   * 三态原样回给界面：success / failure / unknown。
   * unknown 的意思就是「不知道上架没有」——界面必须显示成待确认，且不提供
   * 「自动重试」按钮；用户要重试是用户的决定，不是我们的自动补偿写。
   */
  async shelveItems({ accountId, ids = [] } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const list = (Array.isArray(ids) ? ids : [ids]).map((x) => String(x ?? '').trim()).filter(Boolean);
    if (!list.length) return fail(new AppError('BAD_REQUEST', '请先勾选要上架的商品'));
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));

    return this.runExclusive(id, { label: '加货架' }, async () => {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const rows = [];
      let succeeded = 0;
      let failed = 0;
      let unknown = 0;
      let authRequired = 0;
      for (const rid of list) {
        const local = this.catalog.findLocal(id, rid);
        if (!local) {
          rows.push({ relItemId: rid, state: SHELF_STATE_UNKNOWN_ROW, detail: '本地库里没有这件商品（可能已被删除）', title: '' });
          unknown += 1;
          continue;
        }
        if (!String(local.distributeItemId || '').trim()) {
          // 缺少分销商品 ID 时不能拿空串顶替：平台会把它当真实条件写错货架关系。
          rows.push({
            relItemId: rid, title: local.title, state: 'failure',
            detail: '这件商品没有分销商品 ID，无法加货架（请在本地库删除后重新按 ID 导入一次）',
          });
          await this.catalog.markShelfResult(id, rid, { state: 'failure', detail: '缺少分销商品 ID' });
          failed += 1;
          continue;
        }
        const out = await applyShelfOne({
          client, relItemId: rid, distributeItemId: local.distributeItemId,
          commissionId: local.bestCommissionId || null, sellerName: local.seller,
        });
        if (out.sessionInvalid) {
          await this.#log(id, 'error', 'shelf_session_invalid', '加货架过程中登录态失效，已停止本批');
          return fail(new AppError('SESSION_INVALID', '登录态已失效，请重新扫码授权后再上架'));
        }
        const marked = await this.catalog.markShelfResult(id, rid, {
          state: out.state, authRequired: out.authRequired, detail: out.detail,
        });
        rows.push({
          relItemId: rid, title: local.title, state: out.state,
          detail: out.detail, remind: out.remind, authRequired: out.authRequired,
          writeCalls: out.writeCalls, shelvedAt: marked.shelvedAt || 0,
          stateText: SHELF_STATE_TEXT[out.state] || out.state,
        });
        if (out.state === 'success') succeeded += 1;
        else if (out.state === 'unknown') unknown += 1;
        else { failed += 1; if (out.authRequired) authRequired += 1; }
        const level = out.state === 'success' ? 'info' : (out.state === 'unknown' ? 'warn' : 'warn');
        await this.#log(id, level, 'shelf_' + out.state,
          SHELF_STATE_TEXT[out.state] + '：' + String(local.title || rid).slice(0, 60)
          + (out.detail ? '（' + out.detail + '）' : ''),
          { item: rid, writes: out.writeCalls, authRequired: out.authRequired });
      }
      const message = '上架完成：成功 ' + succeeded + ' / 失败 ' + failed
        + (unknown ? ' / 待确认 ' + unknown + '（平台没给明确结果，未重发写请求）' : '')
        + (authRequired ? '；其中 ' + authRequired + ' 件需你到快手侧手动上架一次完成授权' : '');
      return ok({
        rows, succeeded, failed, unknown, authRequired, message,
        catalog: this.catalog.snapshot(id), live: this.#liveView(id),
      });
    });
  }

  /** C11：读当前车上商品与成交件数（纯读，不进单例——它不改变任何状态）。 */
  async readCart({ accountId } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
    const fresh = await readCart(client);
    if (!fresh.ok) {
      await this.#log(id, 'warn', 'cart_read_failed', '读小黄车失败：' + fresh.reason);
      return ok({
        ok: false, reason: fresh.reason, items: [], unknownSales: 0,
        live: this.#liveView(id), fixedIds: this.catalog.fixedIds(id).size,
      });
    }
    const fixed = this.catalog.fixedIds(id);
    const localById = new Map(this.catalog.listLocal(id).map((x) => [String(x.relItemId), x]));
    const items = fresh.ids.map((cid) => {
      const row = localById.get(String(cid)) || null;
      return {
        relItemId: String(cid),
        title: row ? row.title : '',
        price: row ? row.price : '',
        inLibrary: Boolean(row),
        fixed: fixed.has(String(cid)),
        sold: fresh.sales[cid] === undefined ? null : fresh.sales[cid],
      };
    });
    const unknownSales = items.filter((x) => x.sold === null).length;
    await this.#log(id, 'info', 'cart_read',
      '读车：车上 ' + items.length + ' 件' + (unknownSales ? '（' + unknownSales + ' 件成交读不到）' : ''),
      { count: items.length, unknownSales, dup: fresh.dupCount });
    return ok({
      ok: true, items, count: items.length, unknownSales,
      dupCount: fresh.dupCount, fixedIds: fixed.size, live: this.#liveView(id),
    });
  }

  /** C9：上车。ids 里已经在车上的会被跳过，重复点不会挂两次。 */
  async addToCart({ accountId, ids = [] } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const list = (Array.isArray(ids) ? ids : [ids]).map((x) => Number(x)).filter(Number.isSafeInteger);
    if (!list.length) return fail(new AppError('BAD_REQUEST', '请先勾选要上车的商品'));
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    return this.runExclusive(id, { label: '上车' }, async () => {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const live = await this.#ensureLiveId(id, client);
      if (!live.id) {
        await this.#log(id, 'warn', 'cart_add_no_live', live.reason || '没有直播间 ID');
        return fail(new AppError('NO_LIVE_STREAM', live.reason || '没有读到当前直播间，请先开播并点「探测直播间」'));
      }
      const out = await addToCart({ client, liveStreamId: live.id, ids: list, sleep: this.explainSleep || undefined });
      const track = this.#snapshotTrackerFor(id);
      track.note(out);
      if (out.readFailed) {
        await this.#log(id, 'warn', 'cart_add_read_failed', out.errText);
        return ok({ ...out, live: this.#liveView(id), message: out.errText });
      }
      if (out.added) await this.catalog.markCartAdded(id, list);
      if (out.notOnShelf && out.notOnShelf.length) {
        await this.catalog.markNotOnShelf(id, out.notOnShelf);
      }
      if (out.outcome === 'unknown') {
        await this.#log(id, 'warn', 'cart_add_unknown',
          '上车结果未知（平台没有确认，且回查也读不出车况）：未重发写请求',
          { items: list.length });
      } else if (out.outcome === 'ok') {
        await this.#log(id, 'info', 'cart_add', '上车 +' + out.added + ' 件，车上 ' + (out.ids || []).length, { added: out.added });
        if (out.added) await this.recordCartAdded(id, out.added);
      } else {
        await this.#log(id, 'warn', 'cart_add_failed', '上车失败：' + out.errText);
      }
      return ok({
        ...out,
        live: this.#liveView(id),
        catalog: this.catalog.snapshot(id),
        message: out.outcome === 'ok' ? '上车 +' + out.added + ' 件'
          : (out.outcome === 'unknown' ? '结果未知：平台未确认，已只读回查过，不会自动重发' : '上车失败：' + out.errText),
      });
    });
  }

  /** C9：下车。不在车上的 id 直接忽略。 */
  async removeFromCart({ accountId, ids = [] } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const list = (Array.isArray(ids) ? ids : [ids]).map((x) => Number(x)).filter(Number.isSafeInteger);
    if (!list.length) return fail(new AppError('BAD_REQUEST', '请先勾选要下车的商品'));
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    return this.runExclusive(id, { label: '下车' }, async () => {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const live = await this.#ensureLiveId(id, client);
      if (!live.id) {
        await this.#log(id, 'warn', 'cart_remove_no_live', live.reason || '没有直播间 ID');
        return fail(new AppError('NO_LIVE_STREAM', live.reason || '没有读到当前直播间，请先开播并点「探测直播间」'));
      }
      const out = await removeFromCart({ client, liveStreamId: live.id, ids: list, sleep: this.explainSleep || undefined });
      const track = this.#snapshotTrackerFor(id);
      track.note(out);
      if (out.readFailed) {
        await this.#log(id, 'warn', 'cart_remove_read_failed', out.errText);
        return ok({ ...out, live: this.#liveView(id), message: out.errText });
      }
      if (out.outcome === 'unknown') {
        await this.#log(id, 'warn', 'cart_remove_unknown', '下车结果未知（未重发写请求）', { items: list.length });
      } else if (out.outcome === 'ok') {
        await this.#log(id, 'info', 'cart_remove', '下车 -' + out.removed + ' 件，车上 ' + (out.ids || []).length, { removed: out.removed });
      } else {
        await this.#log(id, 'warn', 'cart_remove_failed', '下车失败：' + out.errText);
      }
      return ok({
        ...out, live: this.#liveView(id),
        message: out.outcome === 'ok' ? '下车 -' + out.removed + ' 件'
          : (out.outcome === 'unknown' ? '结果未知：平台未确认，已只读回查过，不会自动重发' : '下车失败：' + out.errText),
      });
    });
  }

  /**
   * C10：开始讲解（覆盖语义）。同品重复 start 返回 21 = 已在讲，按成功处理。
   * 两次 start 至少间隔 2.5 秒（节流按账号共享，见 cart-service.explainWaitMs）。
   */
  async explainItem({ accountId, relItemId = '' } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const rid = String(relItemId ?? '').trim();
    if (!rid) return fail(new AppError('BAD_REQUEST', '请先选择要讲解的商品'));
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    return this.runExclusive(id, { label: '讲解' }, async () => {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const live = await this.#ensureLiveId(id, client);
      if (!live.id) {
        await this.#log(id, 'warn', 'explain_no_live', live.reason || '没有直播间 ID');
        return fail(new AppError('NO_LIVE_STREAM', live.reason || '没有读到当前直播间，请先开播并点「探测直播间」'));
      }
      const out = await explainItem({
        client, liveStreamId: live.id, itemId: rid,
        throttle: this.#explainThrottleFor(id), sleep: this.explainSleep || undefined,
      });
      const text = out.kind === 'already' ? '这件商品已经在讲解中（平台返回 21，视为已覆盖）'
        : (out.ok ? '已开始讲解' : ('讲解未成功：' + out.text));
      const level = out.ok ? 'info' : 'warn';
      await this.#log(id, level, 'explain_' + out.kind, text, { item: rid, retried: Boolean(out.retried) });
      if (out.ok) {
        await this.recordExplained(id, rid);
      }
      return ok({
        ...out, text, live: this.#liveView(id),
        stats: this.stats.snapshot(id),
      });
    });
  }

  /** B3：读「当前正在讲解的商品」。只用于显示与一致性核对，不作为写依据。 */
  async readExplaining({ accountId } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
    const cid = await currentExplaining(client);
    if (cid === null) return ok({ itemId: null, title: '', live: this.#liveView(id), readable: true });
    const row = this.catalog.findLocal(id, String(cid));
    return ok({ itemId: cid, title: row ? row.title : '', live: this.#liveView(id), readable: true });
  }

  /**
   * C12：结算——出单的升级为固定，确凿无成交的动态清下车。
   *
   * 最要紧的一条护栏：**读车失败整轮跳过**。读不到车时不清任何商品、也不升级，
   * 因为「读不到」不是「都没成交」；把它当空车继续清理会把整车误清。
   *
   * exemptIds：本轮豁免集合（刚上车的商品），新加的货至少要有一轮讲解窗口再判生死，
   * 否则会形成「加车 → 立即清 → 再加」的稳定风暴。
   */
  async settleCart({ accountId, exemptIds = [], dryRun = false } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    const local = this.catalog.listLocal(id);
    // 默认豁免：本地库里刚上过车、但还没讲过一轮的（首次上车时间就是它的窗口起点）。
    const exempt = new Set((Array.isArray(exemptIds) ? exemptIds : []).map((x) => Number(x)).filter(Number.isSafeInteger));

    return this.runExclusive(id, { label: '结算（成交升级 / 清无成交）' }, async () => {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const fresh = await readCart(client);
      const gate = settlementGate(fresh);
      if (!gate.allowed) {
        await this.#log(id, 'warn', 'settle_skipped', gate.message + '：' + String(fresh.reason || ''));
        return ok({
          skipped: true, reason: 'read_failed', message: gate.message,
          upgraded: 0, removed: 0, plan: null, cart: null, live: this.#liveView(id),
        });
      }
      const fixedIds = Array.from(this.catalog.fixedIds(id));
      const plan = planSettlement({
        onCarIds: fresh.ids, sales: fresh.sales, fixedIds, exemptIds: Array.from(exempt),
      });
      if (dryRun) {
        return ok({
          skipped: false, dryRun: true, plan,
          count: fresh.ids.length, unknownSales: plan.unknown.length,
          message: '试运行：将升级 ' + plan.upgrade.length + ' 件、清下车 ' + plan.remove.length
            + ' 件（未做任何写操作）',
          live: this.#liveView(id),
        });
      }

      let upgraded = 0;
      if (plan.upgrade.length) {
        const up = await this.catalog.upgradeToFixed(id, { ids: plan.upgrade, sales: fresh.sales });
        upgraded = up.upgraded;
        if (upgraded) {
          await this.#log(id, 'info', 'settle_upgrade',
            '成交商品升级为固定 ' + upgraded + ' 件' + (up.capped ? '（固定区已满，其余不再升级）' : ''),
            { count: upgraded, capped: Boolean(up.capped) });
        }
      }

      let removed = 0;
      let removeFailed = 0;
      let removeUnknown = 0;
      if (plan.remove.length) {
        const live = await this.#ensureLiveId(id, client);
        if (!live.id) {
          await this.#log(id, 'warn', 'settle_no_live', '要清无成交商品但没有直播间 ID，跳过清理');
          return ok({
            skipped: true, reason: 'no_live', message: '没有直播间 ID，未清车（成交升级已完成 ' + upgraded + ' 件）',
            upgraded, removed: 0, plan, live: this.#liveView(id), cart: null,
          });
        }
        // 分批下车：一次大批失败会整批不进车，分批能把「坏的少数」隔离出来。
        const batches = [];
        for (let i = 0; i < plan.remove.length; i += CART_BATCH) batches.push(plan.remove.slice(i, i + CART_BATCH));
        let cur = fresh.ids;
        for (const batch of batches) {
          const out = await removeFromCart({ client, liveStreamId: live.id, ids: batch, sleep: this.explainSleep || undefined });
          if (out.readFailed) { removeFailed += batch.length; break; }
          if (out.outcome === 'ok') { removed += out.removed; cur = out.ids || cur; }
          else if (out.outcome === 'unknown') removeUnknown += batch.length;
          else removeFailed += batch.length;
        }
        if (removed) {
          await this.#log(id, 'info', 'settle_prune', '清无成交非固定商品 ' + removed + ' 件', { removed, batches: batches.length });
        }
        if (removeFailed || removeUnknown) {
          await this.#log(id, 'warn', 'settle_prune_partial',
            '清车未全部完成：失败 ' + removeFailed + ' 件' + (removeUnknown ? '、结果未知 ' + removeUnknown + ' 件（未重发）' : ''), { removeFailed, removeUnknown });
        }
      }

      return ok({
        skipped: false, upgraded, removed, removeFailed, removeUnknown,
        unknownSales: plan.unknown.length, plan,
        count: fresh.ids.length,
        message: '结算完成：升级固定 ' + upgraded + ' 件，清下车 ' + removed + ' 件'
          + (plan.unknown.length ? '；' + plan.unknown.length + ' 件成交读不到已保留' : '')
          + (removeUnknown ? '；' + removeUnknown + ' 件下车结果未知（未重发）' : ''),
        cart: null, live: this.#liveView(id),
      });
    });
  }

  // ---------- E1/E3/E4/E6：讲解轮换 ----------
  //
  // 轮换是「一场直播内」的短周期状态机：开始 → 逐拍讲解 → 一轮走完重开一轮，
  // 中途可暂停 / 继续 / 停止。它只做两件写操作：讲解（覆盖语义）与轮末「出单升级固定」。
  // 不做长驻采集与备货，也不新增任何写车路径（换下由用户点「结算」）。
  //
  // 三条不能让步的东西：
  //   1) 没有直播流就不轮换，流没了立刻停（并在状态里留下可读原因），不靠重试等回来；
  //   2) 暂停/停止必须真的摘下定时器并释放账号锁，否则界面说"停了"、后台还在讲；
  //   3) 读不到成交时既不升级也不降级 —— 判据只在 planSettlement 里，这里不另写一套。

  #rotationEntry(accountId) {
    return this.rotations.get(String(accountId)) || null;
  }

  // ---------- 长驻任务公共层（S5） ----------
  //
  // 轮换是这套契约的第一个真实使用者：它的启动/暂停/恢复/停止与每一拍游标都经过
  // 同一套台账。后续的采集、批量换车、备货登记新的 kind 后直接复用，不另写一套状态。

  /** 台账视图列表（界面唯一来源）。 */
  jobViews() {
    return this.jobs.views();
  }

  /** 单个任务的视图；没有记录返回 null。 */
  jobView(kind, accountId) {
    return this.jobs.view(kind, accountId);
  }

  /**
   * 窗口关闭 / 页面卸载：把声明「随窗口暂停」的运行中任务转成暂停。
   *
   * 注意这是**尽力而为**：宿主可能在页面卸载后立刻回收进程，请求不一定发得出去。
   * 真正的兜底是启动对账（owner 不一致 -> process_exit），两者合起来才不会出现
   * 「界面说在跑、其实早就停了」。
   */
  async suspendJobs({ reason = JOB_PAUSE_REASON.WINDOW, message = '窗口已关闭，任务已暂停；重新打开后可从断点继续' } = {}) {
    const paused = [];
    for (const rec of this.jobs.list()) {
      if (rec.status !== JOB_STATUS.RUNNING || !rec.windowBound) continue;
      if (rec.kind === JOB_KINDS.rotation.kind) {
        const out = await this.pauseRotation({ accountId: rec.accountId, reason: message, reasonCode: reason });
        if (isOk(out)) paused.push({ kind: rec.kind, accountId: rec.accountId });
        continue;
      }
      if (rec.kind === JOB_KINDS.rebatch.kind) {
        const out = await this.pauseRebatch({ accountId: rec.accountId, reason: message, reasonCode: reason });
        if (isOk(out)) paused.push({ kind: rec.kind, accountId: rec.accountId });
        continue;
      }
      if (rec.kind === JOB_KINDS.stock.kind) {
        const out = await this.pauseStock({ accountId: rec.accountId, reason: message, reasonCode: reason });
        if (isOk(out)) paused.push({ kind: rec.kind, accountId: rec.accountId });
        continue;
      }
      // 采集与补上架：必须真的摘掉定时器、放掉账号锁，只写台账不摘定时器就是「假暂停」——
      // 界面显示已暂停，后台还在对着平台发请求。
      if (rec.kind === JOB_KINDS.collection.kind) {
        const out = await this.pauseCollection({ accountId: rec.accountId, reason: message, reasonCode: reason });
        if (isOk(out)) paused.push({ kind: rec.kind, accountId: rec.accountId });
        continue;
      }
      if (rec.kind === JOB_KINDS.backlog.kind) {
        const out = await this.pauseBacklog({ accountId: rec.accountId, reason: message, reasonCode: reason });
        if (isOk(out)) paused.push({ kind: rec.kind, accountId: rec.accountId });
        continue;
      }
      // 跟播：弹幕监听与场控必须真的停掉轮询/摘掉定时器，不能只写台账假装暂停。
      if (rec.kind === JOB_KINDS.danmaku.kind) {
        const out = await this.pauseDanmaku({ accountId: rec.accountId, reason: message, reasonCode: reason });
        if (isOk(out)) paused.push({ kind: rec.kind, accountId: rec.accountId });
        continue;
      }
      if (rec.kind === JOB_KINDS.field_control.kind) {
        const out = await this.pauseFieldControl({ accountId: rec.accountId, reason: message, reasonCode: reason });
        if (isOk(out)) paused.push({ kind: rec.kind, accountId: rec.accountId });
        continue;
      }
      // 未接执行体的种类（目前没有）：只落台账，并明确不做假的停止动作。
      await this.jobs.pause(rec.kind, rec.accountId, { reason, message });
      paused.push({ kind: rec.kind, accountId: rec.accountId });
    }
    return { paused: paused.length, jobs: this.jobViews() };
  }

  /**
   * 把「内存里的轮换」同步进台账。
   *
   * cursor 每次整体替换：只写一半的游标比不写更危险——恢复时会按半截数据接着跑。
   * 没有内存对象（例如刚重启）时要求显式传 cursor，否则不猜。
   */
  async #rotationJobSync(id, patch = {}) {
    const entry = this.#rotationEntry(id);
    const cursor = patch.cursor || (entry ? entry.rotation.cursor() : undefined);
    if (!cursor) return null;
    return this.jobs.upsert({
      kind: JOB_KINDS.rotation.kind,
      accountId: id,
      status: patch.status,
      pauseReason: patch.pauseReason,
      message: patch.message,
      cursor,
      windowBound: patch.windowBound === undefined ? undefined : patch.windowBound,
    });
  }

  /** 状态的中文说法：错误信息与日志都用它，不把英文枚举丢给用户。 */
  static #rotationStatusText(status) {
    return ({
      [ROTATION_STATUS.IDLE]: '未开始',
      [ROTATION_STATUS.RUNNING]: '运行中',
      [ROTATION_STATUS.PAUSED]: '已暂停',
      [ROTATION_STATUS.STOPPED]: '已停止',
    })[status] || String(status);
  }

  /** 占用账号单例并登记一条任务记录（与 runExclusive 同形，但生命周期由停止动作决定）。 */
  #rotationAcquire(accountId, label) {
    const id = String(accountId);
    const taskId = 'r' + (++this.seq) + '-' + this.now();
    const got = this.locks.acquire(id, { label, taskId });
    if (!isOk(got)) return { taskId: null, record: null, error: got.error };
    const record = {
      id: taskId, accountId: id, account: maskAccountLabel(id), label: String(label),
      status: 'running', startedAt: this.now(), endedAt: 0, error: '',
    };
    this.state.tasks.push(record);
    if (this.state.tasks.length > MAX_TASKS) this.state.tasks = this.state.tasks.slice(-MAX_TASKS);
    void this.#persist();
    this.emit('tasks', this.snapshot().tasks);
    return { taskId, record, error: null };
  }

  /** 收尾：释放锁 + 落定任务状态。重复调用安全（锁只释放一次）。 */
  #rotationRelease(claim, { accountId, status = 'done', error = '' } = {}) {
    if (!claim || !claim.taskId) return false;
    const released = this.locks.release(String(accountId ?? claim.record?.accountId ?? ''), claim.taskId);
    if (claim.record) {
      claim.record.status = status;
      claim.record.error = String(error || '').slice(0, 200);
      claim.record.endedAt = this.now();
      void this.#persist();
      this.emit('tasks', this.snapshot().tasks);
    }
    return released;
  }

  #rotationUnschedule(entry) {
    if (!entry || !entry.hasTimer) return false;
    try { this.rotationTimers.clearTimeout(entry.timer); } catch { /* 定时器已失效则无事可做 */ }
    entry.timer = null;
    entry.hasTimer = false;
    entry.scheduledAt = 0;
    return true;
  }

  #rotationSchedule(accountId, waitMs) {
    const entry = this.#rotationEntry(accountId);
    if (!entry) return false;
    this.#rotationUnschedule(entry);
    if (entry.rotation.status !== ROTATION_STATUS.RUNNING) return false;
    const delay = Math.max(0, Number(waitMs) || 0);
    const handle = this.rotationTimers.setTimeout(() => {
      entry.timer = null;
      entry.hasTimer = false;
      void this.rotationTick({ accountId }).catch(() => {});
    }, delay);
    try { handle?.unref?.(); } catch { /* 无 unref 的定时器实现（如测试替身）照常工作 */ }
    entry.timer = handle ?? null;
    entry.hasTimer = true;
    entry.scheduledAt = this.now() + delay;
    return true;
  }

  /** 轮换日志的级别由事件种类决定：停线与失败必须 warn，正常推进用 info。 */
  #rotationLog(accountId, kind, message, fields) {
    const level = /(no_live|unreadable|too_fast|empty_cart|error|_failed)/.test(String(kind)) ? 'warn' : 'info';
    void this.#log(accountId, level, kind, message, fields);
  }

  /** 轮换状态视图（界面唯一来源）。没有轮换对象时返回 null，界面据此显示"未开始"。 */
  rotationView(accountId) {
    const id = String(accountId ?? '');
    const entry = this.#rotationEntry(id);
    if (!entry) return null;
    const titles = {};
    for (const row of this.catalog.listLocal(id)) titles[String(row.relItemId)] = row.title;
    const view = entry.rotation.view(titles);
    return {
      ...view,
      accountId: id,
      liveStreamIdMasked: view.liveStreamId ? maskLiveStreamId(view.liveStreamId) : '—',
      holdMs: this.explainHoldMs,
      backoffMaxMs: this.explainBackoffMaxMs,
    };
  }

  /** E1/E3：开始轮换。队列与游标由状态机按「本地顺序 + 锚点续讲」算，不采信平台车序。 */
  async startRotation({ accountId } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const existing = this.#rotationEntry(id);
    if (existing && existing.rotation.status === ROTATION_STATUS.RUNNING) {
      return fail(new AppError('ROTATION_RUNNING', '该账号的讲解轮换已经在跑：先「停止」再重新开始'));
    }
    if (existing && existing.rotation.status === ROTATION_STATUS.PAUSED) {
      return fail(new AppError('ROTATION_RUNNING', '该账号的讲解轮换在暂停中：点「继续」接着跑，或点「停止」结束'));
    }
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    const claim = this.#rotationAcquire(id, '讲解轮换');
    if (claim.error) return fail(claim.error);
    try {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const live = await this.#ensureLiveId(id, client);
      if (!live.id) {
        this.#rotationRelease(claim, { accountId: id, status: 'failed', error: '没有直播间' });
        await this.#log(id, 'warn', 'rotation_no_live', live.reason || '没有直播间 ID，未开始轮换');
        return fail(new AppError('NO_LIVE_STREAM', live.reason || '没有读到当前直播间：请先开播并点「探测直播间」'));
      }
      const fresh = await readCart(client);
      if (!fresh.ok) {
        this.#rotationRelease(claim, { accountId: id, status: 'failed', error: fresh.reason });
        await this.#log(id, 'warn', 'rotation_start_read_failed', '读小黄车失败，未开始轮换：' + String(fresh.reason || ''));
        return fail(new AppError('CART_UNREADABLE',
          '读不到小黄车，不能开始轮换（读不到车就不知道车上有什么）：' + String(fresh.reason || '')));
      }
      const rotation = createRotation({
        now: this.now, holdMs: this.explainHoldMs, capMs: this.explainBackoffMaxMs, tooFastLimit: this.explainTooFastLimit,
      });
      rotation.attachLive(live.id);
      const built = rotation.beginRound({ curIds: fresh.ids });
      if (built.reason === 'empty') {
        this.#rotationRelease(claim, { accountId: id, status: 'failed', error: '车上没有商品' });
        await this.#log(id, 'warn', 'rotation_empty_cart', '车上没有可讲解的商品，未开始轮换');
        return fail(new AppError('EMPTY_CART', '车上没有可讲解的商品：先「上车」再开始轮换'));
      }
      rotation.start(live.id);
      this.rotations.set(id, {
        rotation, client, taskId: claim.taskId, record: claim.record,
        timer: null, hasTimer: false, scheduledAt: 0, busy: false, released: false,
      });
      await this.#log(id, 'info', 'rotation_start',
        '开始讲解轮换：队列 ' + built.queue.length + ' 个，从第 ' + (built.idx + 1) + ' 个开始',
        { queue: built.queue.length, idx: built.idx, live: maskLiveStreamId(live.id) });
      // 台账写入必须发生在排下一拍之前：否则「已开始」只存在于内存，进程一退就丢了。
      await this.#rotationJobSync(id, {
        status: JOB_STATUS.RUNNING,
        pauseReason: '',
        message: '',
        windowBound: Boolean(JOB_KINDS.rotation.windowBound),
      });
      this.#rotationSchedule(id, 0);
      this.emit('rotation', { accountId: id, view: this.rotationView(id) });
      return ok(this.rotationView(id));
    } catch (e) {
      this.#rotationRelease(claim, { accountId: id, status: 'failed', error: String(e?.message || e) });
      return fail(new AppError('ROTATION_ERROR', '开始轮换失败：' + String(e?.message || e)));
    }
  }

  /** 暂停：摘下定时器并释放账号锁，让用户能去做别的写操作。 */
  async pauseRotation({ accountId, reason = '用户暂停', reasonCode = JOB_PAUSE_REASON.USER } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#rotationEntry(id);
    if (!entry) {
      // 重启后内存里没有状态机，但台账里可能已经是暂停：按「已经暂停」如实回答，
      // 而不是报一个会让界面误以为任务还在跑的错误。
      const view = this.jobView(JOB_KINDS.rotation.kind, id);
      if (view && view.status === JOB_STATUS.PAUSED) return ok(view);
      return fail(new AppError('ROTATION_NOT_RUNNING', '当前没有在跑的讲解轮换'));
    }
    if (!entry.rotation.pause(reason)) {
      return fail(new AppError('ROTATION_NOT_RUNNING',
        '当前轮换状态是「' + LiveAssistantDomain.#rotationStatusText(entry.rotation.status) + '」，不能暂停；只有运行中才能暂停'));
    }
    this.#rotationUnschedule(entry);
    if (!entry.released) {
      this.#rotationRelease({ taskId: entry.taskId, record: entry.record }, { status: 'done', error: '已暂停' });
      entry.released = true;
    }
    // 台账先落盘再回话：界面看到「已暂停」时，磁盘上也必须已经是暂停，
    // 否则进程恰好在这一瞬间退出，重开就会变成「运行中」（幽灵）。
    await this.#rotationJobSync(id, {
      status: JOB_STATUS.PAUSED, pauseReason: reasonCode, message: String(reason),
    });
    await this.#log(id, 'info', 'rotation_pause', '讲解轮换已暂停：' + String(reason),
      { reason: reasonCode });
    this.emit('rotation', { accountId: id, view: this.rotationView(id) });
    return ok(this.rotationView(id));
  }

  /**
   * 继续：先做**只读对账**，再决定继续 / 重建队列 / 原地不动。
   *
   * 顺序不能省：恢复时按旧记录直接写，是这一层最危险的失败方式——本地记着「车上 1、2、3」，
   * 平台实际已经不是这批了，接着讲就是把货讲错、把账算错。所以这里先只读地读两样东西
   * （当前直播间、车上商品），比对之后才允许写。
   *
   * 三种结论：
   *   continue  本地与平台一致 -> 从游标原位置继续
   *   rebuild   集合变了      -> 按本地顺序重建队列、锚点续讲（不从头再来）
   *   block     读不到 / 换场 -> 保持暂停并说明原因，**不发任何写请求**
   *
   * 进程重启后内存里没有状态机：从台账的游标重建，这就是「重开能接着跑」。
   */
  async resumeRotation({ accountId } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#rotationEntry(id);
    if (entry && entry.rotation.status === ROTATION_STATUS.RUNNING) {
      return fail(new AppError('ROTATION_RUNNING', '该账号的讲解轮换已经在跑，不需要「继续」'));
    }
    if (entry && entry.rotation.status === ROTATION_STATUS.STOPPED) {
      return fail(new AppError('ROTATION_NOT_RUNNING',
        '当前轮换已停止（停止是终态）：要再跑请重新点「开始轮换」'));
    }
    const saved = this.jobView(JOB_KINDS.rotation.kind, id);
    const cursor = entry ? entry.rotation.cursor() : (saved && saved.cursor);
    const canRehydrate = !entry && saved && saved.status === JOB_STATUS.PAUSED
      && cursor && Array.isArray(cursor.queue) && cursor.queue.length > 0;
    if (!entry && !canRehydrate) {
      return fail(new AppError('ROTATION_NOT_RUNNING', '当前没有可继续的讲解轮换：先「开始轮换」'));
    }

    const cookies = await this.#cookiesFor(id);
    if (!cookies) {
      await this.jobs.pause(JOB_KINDS.rotation.kind, id, {
        reason: JOB_PAUSE_REASON.ACCOUNT_OFFLINE,
        message: '本机没有该账号的登录态，无法继续；请重新扫码授权',
        cursor: cursor || {},
      });
      return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    }

    let plan;
    let client;
    try {
      client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      // 只读：探测直播间 + 读车。两步都不改平台状态。
      const live = await detectLiveStreamId(client);
      const fresh = await readCart(client);
      plan = planRotationResume({
        cursor,
        platform: {
          ok: fresh.ok, ids: fresh.ids, liveStreamId: live.id,
          reason: fresh.ok ? live.reason : (fresh.reason || live.reason),
        },
      });
    } catch (e) {
      const message = '恢复前对账失败，未做任何写入：' + String(e?.message || e);
      await this.jobs.pause(JOB_KINDS.rotation.kind, id, {
        reason: JOB_PAUSE_REASON.RECONCILE, message, cursor: cursor || {},
      });
      await this.#log(id, 'warn', 'rotation_resume_reconcile_error', message);
      return fail(new AppError('RECONCILE_BLOCKED', message));
    }

    if (plan.action === RESUME_ACTION.BLOCK) {
      await this.jobs.pause(JOB_KINDS.rotation.kind, id, {
        reason: JOB_PAUSE_REASON.RECONCILE, message: plan.message, cursor: cursor || {},
      });
      await this.#log(id, 'warn', 'rotation_resume_blocked', plan.message, { verdict: plan.verdict });
      this.emit('rotation', { accountId: id, view: this.rotationView(id) });
      return fail(new AppError('RECONCILE_BLOCKED', plan.message, { verdict: plan.verdict }));
    }

    if (plan.action === RESUME_ACTION.STOP) {
      if (entry) {
        entry.rotation.stop(STOP_REASON.EMPTY_CART, plan.message);
        this.#rotationUnschedule(entry);
        if (!entry.released) {
          this.#rotationRelease({ taskId: entry.taskId, record: entry.record }, { status: 'failed', error: plan.message });
          entry.released = true;
        }
      }
      await this.jobs.stop(JOB_KINDS.rotation.kind, id, { message: plan.message });
      await this.#log(id, 'warn', 'rotation_resume_stopped', plan.message, { verdict: plan.verdict });
      this.emit('rotation', { accountId: id, view: this.rotationView(id) });
      return fail(new AppError('EMPTY_CART', plan.message));
    }

    const claim = this.#rotationAcquire(id, '讲解轮换');
    if (claim.error) return fail(claim.error);
    try {
      // 用对账后的队列/游标新建一份状态机：旧的（若有）可能带着上一场的计数，
      // 直接改它的内部字段比新建更容易留下「半旧半新」的状态。
      const rotation = createRotation({
        now: this.now, holdMs: this.explainHoldMs, capMs: this.explainBackoffMaxMs, tooFastLimit: this.explainTooFastLimit,
      });
      rotation.attachLive(plan.liveStreamId);
      rotation.restore({
        queue: plan.queue,
        idx: plan.idx,
        lastItemId: cursor.lastItemId,
        round: cursor.round,
        explained: cursor.explained,
        failed: cursor.failed,
      });
      rotation.start(plan.liveStreamId);
      this.#rotationUnschedule(entry);
      this.rotations.set(id, {
        rotation, client, taskId: claim.taskId, record: claim.record,
        timer: null, hasTimer: false, scheduledAt: 0, busy: false, released: false,
      });
      await this.#rotationJobSync(id, {
        status: JOB_STATUS.RUNNING, pauseReason: '', message: plan.note || '',
        cursor: rotation.cursor(), windowBound: Boolean(JOB_KINDS.rotation.windowBound),
      });
      await this.#log(id, plan.action === RESUME_ACTION.REBUILD ? 'warn' : 'info',
        plan.action === RESUME_ACTION.REBUILD ? 'rotation_resume_rebuilt' : 'rotation_resume',
        (plan.note || '讲解轮换已继续') + '（对账结论：' + plan.verdict + '）',
        { verdict: plan.verdict, queue: plan.queue.length, idx: plan.idx });
      this.#rotationSchedule(id, 0);
      this.emit('rotation', { accountId: id, view: this.rotationView(id) });
      return ok(this.rotationView(id));
    } catch (e) {
      this.#rotationRelease(claim, { accountId: id, status: 'failed', error: String(e?.message || e) });
      return fail(new AppError('ROTATION_ERROR', '恢复轮换失败：' + String(e?.message || e)));
    }
  }

  /** 停止：状态机置 stopped、摘定时器、释放锁。这三件事必须一起做，缺一个就是"假停"。 */
  async stopRotation({ accountId, reason = '用户停止' } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#rotationEntry(id);
    if (!entry) {
      // 重启后没有内存状态机，但台账里仍有暂停中的任务：停止要能把它收口成终态，
      // 否则界面上会永远留一条「可恢复」的记录，用户无法真正结束它。
      const view = this.jobView(JOB_KINDS.rotation.kind, id);
      if (!view || view.status === JOB_STATUS.STOPPED) {
        return fail(new AppError('ROTATION_NOT_RUNNING', '当前没有在跑的讲解轮换'));
      }
      await this.jobs.stop(JOB_KINDS.rotation.kind, id, { message: String(reason) });
      await this.#log(id, 'warn', 'rotation_stop', '讲解轮换已停止：' + String(reason));
      this.emit('rotation', { accountId: id, view: this.rotationView(id) });
      return ok(this.jobView(JOB_KINDS.rotation.kind, id));
    }
    entry.rotation.stop(STOP_REASON.MANUAL, reason);
    this.#rotationUnschedule(entry);
    if (!entry.released) {
      this.#rotationRelease({ taskId: entry.taskId, record: entry.record }, { status: 'done', error: String(reason) });
      entry.released = true;
    }
    await this.jobs.stop(JOB_KINDS.rotation.kind, id, { message: String(reason) });
    await this.#log(id, 'warn', 'rotation_stop', '讲解轮换已停止：' + String(reason));
    this.emit('rotation', { accountId: id, view: this.rotationView(id) });
    return ok(this.rotationView(id));
  }

  /**
   * 跑一拍。由定时器驱动，也允许被测试直接驱动（同一段逻辑，不另设测试入口）。
   * 返回本拍结论 + 下一拍的等待时长；stop=true 表示这一拍已经把轮换停下。
   */
  async rotationTick({ accountId } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#rotationEntry(id);
    if (!entry) return { action: 'idle', stop: false, waitMs: 0 };
    if (entry.busy) return { action: 'busy', stop: false, waitMs: 0 };
    entry.busy = true;
    try {
      const out = await rotationStep({
        rotation: entry.rotation,
        client: entry.client,
        throttle: this.#explainThrottleFor(id),
        upgrade: ({ ids, sales }) => this.catalog.upgradeToFixed(id, { ids, sales }),
        fixedIds: () => Array.from(this.catalog.fixedIds(id)),
        log: (kind, message, fields) => this.#rotationLog(id, kind, message, fields),
      });
      if (out.stop) {
        this.#rotationUnschedule(entry);
        if (!entry.released) {
          const failed = entry.rotation.status === ROTATION_STATUS.STOPPED;
          this.#rotationRelease({ taskId: entry.taskId, record: entry.record }, {
            status: failed ? 'failed' : 'done', error: String(out.message || ''),
          });
          entry.released = true;
        }
        // 每拍停下都要把「为什么停」写进台账：限频是暂停（可恢复），
        // 流消失/读不到车是停止（不可恢复），两者在界面上必须长得不一样。
        const stopped = entry.rotation.status === ROTATION_STATUS.STOPPED;
        await this.#rotationJobSync(id, {
          status: stopped ? JOB_STATUS.STOPPED : JOB_STATUS.PAUSED,
          pauseReason: stopped ? '' : JOB_PAUSE_REASON.RATE_LIMIT,
          message: String(out.message || ''),
        });
      } else {
        // 游标每拍落一次：崩溃时最多丢掉「正在飞的那一拍」，不会丢掉整轮进度。
        await this.#rotationJobSync(id, { status: JOB_STATUS.RUNNING, cursor: entry.rotation.cursor() });
        this.#rotationSchedule(id, out.waitMs);
      }
      this.emit('rotation', { accountId: id, view: this.rotationView(id) });
      return out;
    } catch (e) {
      const message = '轮换执行出错，已停止：' + String(e?.message || e);
      entry.rotation.stop(STOP_REASON.ERROR, message);
      this.#rotationUnschedule(entry);
      this.#rotationLog(id, 'rotation_error', message, {});
      if (!entry.released) {
        this.#rotationRelease({ taskId: entry.taskId, record: entry.record }, { status: 'failed', error: message });
        entry.released = true;
      }
      this.emit('rotation', { accountId: id, view: this.rotationView(id) });
      return { action: 'stopped', stop: true, waitMs: 0, stopKind: STOP_REASON.ERROR, message };
    } finally {
      entry.busy = false;
    }
  }

  // ---------- D 组：自动采集与自动补上架 ----------
  //
  // 这两类任务与讲解轮换共用同一套生命周期契约（jobs.mjs）与同一把账号锁：
  //   - 启动 / 暂停 / 恢复 / 停止都落台账，界面读到的就是磁盘上的；
  //   - 每拍把游标整体写一遍，进程被杀最多丢「正在飞的那一拍」；
  //   - 恢复前先只读对账（登录态 + 本地关键词/积压），对不上就保持暂停、零写入；
  //   - 同一账号同时只允许一条任务链：采集与轮换抢同一把锁，冲突给可读原因。
  //
  // 采集只读平台（搜索）与写本地库；补上架是真实写操作（加推广货架）。
  // 两者的写入口都不在这里新开：加货架走既有的三态服务层与本地库回写口径。

  #collectionEntry(accountId) {
    return this.collections.get(String(accountId)) || null;
  }

  #backlogEntry(accountId) {
    return this.backlogs.get(String(accountId)) || null;
  }

  /** 采集参数表：界面照画，不自己抄档位/节奏/上限。 */
  collectionMeta() {
    return {
      presets: PRESET_META.map((x) => ({ ...x })),
      priceBands: PRICE_BANDS.map(([min, max]) => ({ min, max, label: priceBandLabel(min, max) })),
      commissionBands: COMMISSION_BANDS.map(([min, max]) => ({ min, max, label: commissionBandLabel(min, max) })),
      rhythm: { ...this.collectionRhythm },
      rhythmSafe: { ...RHYTHM_SAFE_MS },
      hours: { default: this.collectionHours, min: HOURS_MIN, max: HOURS_MAX },
      limits: {
        maxErrors: this.collectionMaxErrors,
        maxEmptyRounds: this.collectionMaxEmptyRounds,
        pagesPerGroup: this.collectionPagesPerGroup,
        pageSize: COLLECT_PAGE_SIZE,
        zeroDataMultipliers: [...ZERO_DATA_MULTIPLIERS],
        emptyBackoffMs: EMPTY_BACKOFF_MS,
      },
    };
  }

  /** 补上架参数表。 */
  backlogMeta() {
    return {
      intervalMs: this.backlogIntervalMs,
      minIntervalMs: BACKLOG_DEFAULTS.minIntervalMs,
      idlePollMs: this.backlogIdlePollMs,
      maxRetries: this.backlogMaxRetries,
      kinds: Object.entries(BACKLOG_KIND_TEXT).map(([value, label]) => ({ value, label })),
    };
  }

  /** 某一账号的采集视图（界面唯一来源）：关键词、累计计数、运行态、台账、积压。 */
  collectionView(accountId) {
    const id = String(accountId ?? '');
    if (!id) return null;
    const store = this.collectionStore.snapshot(id);
    const entry = this.#collectionEntry(id);
    const job = this.jobView(JOB_KINDS.collection.kind, id);
    const run = entry ? entry.run.view() : null;
    const status = run ? run.status : (job ? job.status : COLLECTION_STATUS.IDLE);
    const statusText = run
      ? (run.running ? '运行中' : (run.paused ? '已暂停' : '已停止'))
      : (job ? job.statusText : '未开始');
    return {
      accountId: id,
      keywords: store.keywords,
      keywordLimits: store.limits,
      totals: store.stats,
      lastAt: store.lastAt,
      run,
      job,
      status,
      statusText,
      pauseReasonText: job ? job.pauseReasonText : '',
      resumeHint: job ? job.resumeHint : '',
      waitMs: run ? run.waitMs : 0,
      hours: entry ? entry.meta.hours : this.collectionHours,
      preset: entry ? entry.meta.preset : PRESET.OFF,
      rhythm: { ...this.collectionRhythm },
      // 采集与补上架在同一屏上，界面要能同时看到「采进来的货」与「还有多少没上架」。
      backlog: this.backlogView(id),
    };
  }

  /** 某一账号的补上架视图：分桶计数 + 运行态 + 台账。 */
  backlogView(accountId) {
    const id = String(accountId ?? '');
    if (!id) return null;
    const rows = this.catalog.listLocal(id);
    const buckets = backlogBuckets(rows, { maxRetries: this.backlogMaxRetries });
    const entry = this.#backlogEntry(id);
    const job = this.jobView(JOB_KINDS.backlog.kind, id);
    const running = Boolean(entry && entry.status === COLLECTION_STATUS.RUNNING);
    const paused = Boolean(entry && entry.status === COLLECTION_STATUS.PAUSED)
      || Boolean(!entry && job && job.status === JOB_STATUS.PAUSED);
    const status = entry ? entry.status : (job ? job.status : COLLECTION_STATUS.IDLE);
    const statusText = entry
      ? (running ? '运行中' : (paused ? '已暂停' : '已停止'))
      : (job ? job.statusText : '未开始');
    return {
      accountId: id,
      buckets,
      counters: entry ? { ...entry.counters } : { done: 0, failed: 0, manual: 0, awaiting: 0, nonRetryable: 0 },
      status,
      statusText,
      running,
      paused,
      pauseReasonText: job ? job.pauseReasonText : '',
      resumeHint: job ? job.resumeHint : '',
      message: entry ? String(entry.message || '') : '',
      intervalMs: this.backlogIntervalMs,
      idlePollMs: this.backlogIdlePollMs,
      maxRetries: this.backlogMaxRetries,
      kinds: Object.entries(BACKLOG_KIND_TEXT).map(([value, label]) => ({ value, label })),
    };
  }

  // ---------- D1：关键词库 ----------

  async listKeywords({ accountId } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    return ok(this.collectionStore.snapshot(id));
  }

  /**
   * 添加关键词：支持一次粘贴多行（换行/逗号/分号都当分隔符）。
   * 重复的按幂等跳过，空行忽略——重复添加不该产生第二行，否则同一词会被跑两遍。
   */
  async addKeywords({ accountId, text = '', keywords = null } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const list = Array.isArray(keywords)
      ? keywords
      : String(text ?? '').split(/[\r\n,，;；]+/).map((s) => s.trim()).filter(Boolean);
    if (!list.length) return fail(new AppError('BAD_REQUEST', '请填写至少一个关键词'));
    const out = await this.collectionStore.addKeywords(id, list);
    await this.#log(id, 'info', 'collection_keywords_add',
      '关键词库新增 ' + out.added.length + ' 个' + (out.exists.length ? '（已有 ' + out.exists.length + ' 个重复已跳过）' : '')
      + (out.full ? '；已达上限，' + out.full + ' 个未加入' : ''),
      { added: out.added.length, exists: out.exists.length, full: out.full });
    const snap = this.collectionStore.snapshot(id);
    this.emit('collection', { accountId: id, view: this.collectionView(id) });
    return ok({ added: out.added, exists: out.exists, full: out.full, empty: out.empty, ...snap });
  }

  async removeKeyword({ accountId, keyword = '' } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const text = String(keyword ?? '').trim();
    if (!text) return fail(new AppError('BAD_REQUEST', '缺少要删除的关键词'));
    const out = await this.collectionStore.removeKeyword(id, text);
    if (!out.removed) return fail(new AppError('KEYWORD_NOT_FOUND', '关键词「' + text + '」不在库里（可能已被删除）'));
    await this.#log(id, 'info', 'collection_keywords_del', '关键词库删除：' + text);
    const snap = this.collectionStore.snapshot(id);
    this.emit('collection', { accountId: id, view: this.collectionView(id) });
    return ok(snap);
  }

  /** 按当前关键词库生成采集计划：每个词一份筛选组序列，按每词时长预算裁剪。 */
  #collectionPlan(id, keywords, preset, hours) {
    const list = (Array.isArray(keywords) ? keywords : []).map((k) => String(k || '').trim()).filter(Boolean);
    if (!list.length) return [];
    const budgetMs = dwellMsOf(hours === undefined ? this.collectionHours : hours);
    const all = buildGroups({ preset, categories: CATEGORIES });
    const kept = trimToBudget({
      groups: all, budgetMs, rhythm: this.collectionRhythm, pagesPerGroup: this.collectionPagesPerGroup,
    }).groups;
    return list.map((keyword) => ({ keyword, groups: kept.map((gr) => ({ ...gr })) }));
  }

  /** 采集游标：运行态游标 + 本次运行的参数（恢复时要按同一组参数重建计划）。 */
  #collectionCursor(id) {
    const entry = this.#collectionEntry(id);
    if (!entry) return undefined;
    return { ...entry.run.cursor(), preset: entry.meta.preset, hours: entry.meta.hours };
  }

  #collectionJobSync(id, patch = {}) {
    const cursor = patch.cursor || this.#collectionCursor(id);
    if (!cursor) return null;
    return this.jobs.upsert({
      kind: JOB_KINDS.collection.kind,
      accountId: id,
      status: patch.status,
      pauseReason: patch.pauseReason,
      message: patch.message,
      cursor,
      windowBound: patch.windowBound === undefined ? undefined : patch.windowBound,
    });
  }

  #backlogJobSync(id, patch = {}) {
    const cursor = patch.cursor || this.#backlogCursor(id);
    if (!cursor) return null;
    return this.jobs.upsert({
      kind: JOB_KINDS.backlog.kind,
      accountId: id,
      status: patch.status,
      pauseReason: patch.pauseReason,
      message: patch.message,
      cursor,
      windowBound: patch.windowBound === undefined ? undefined : patch.windowBound,
    });
  }

  #backlogCursor(id) {
    const entry = this.#backlogEntry(id);
    if (!entry) return undefined;
    const buckets = backlogBuckets(this.catalog.listLocal(id), { maxRetries: this.backlogMaxRetries });
    return { pendingCount: buckets.pending, ...entry.counters };
  }

  /** 定时器：与轮换同一套「摘掉才叫停」的口径，避免假停。 */
  #jobTimerClear(entry) {
    if (!entry || !entry.hasTimer) return false;
    try { this.rotationTimers.clearTimeout(entry.timer); } catch { /* 定时器已失效则无事可做 */ }
    entry.timer = null;
    entry.hasTimer = false;
    entry.scheduledAt = 0;
    return true;
  }

  #jobTimerSet(entry, waitMs, tick) {
    if (!entry) return false;
    this.#jobTimerClear(entry);
    const delay = Math.max(0, Number(waitMs) || 0);
    const handle = this.rotationTimers.setTimeout(() => {
      entry.timer = null;
      entry.hasTimer = false;
      void tick().catch(() => {});
    }, delay);
    try { handle?.unref?.(); } catch { /* 无 unref 的定时器实现（如测试替身）照常工作 */ }
    entry.timer = handle ?? null;
    entry.hasTimer = true;
    entry.scheduledAt = this.now() + delay;
    return true;
  }

  // 账号锁与任务记录的登记/收尾只有一处实现（#rotationAcquire / #rotationRelease）：
  // 采集与补上架直接复用，不另写一份「占锁」，否则两条链的释放语义会漂移。
  #jobClaim(accountId, label) { return this.#rotationAcquire(accountId, label); }
  #jobRelease(claim, patch = {}) { return this.#rotationRelease(claim, patch); }

  /**
   * 开始采集。
   *
   * 三条前置必须都在：账号存在、本机有登录态、关键词库非空。
   * 少任何一条都直接失败并说清缺什么，而不是「先跑起来再说」——空跑会在日志里
   * 留下一条永远没有下一拍的「运行中」。
   */
  async startCollection({ accountId, hours = undefined, preset = PRESET.OFF } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const existing = this.#collectionEntry(id);
    if (existing && existing.run.status === COLLECTION_STATUS.RUNNING) {
      return fail(new AppError('COLLECTION_RUNNING', '该账号的自动采集已经在跑：先「暂停」或「停止」再重新开始'));
    }
    if (existing && existing.run.status === COLLECTION_STATUS.PAUSED) {
      return fail(new AppError('COLLECTION_RUNNING', '该账号的自动采集在暂停中：点「继续」接着跑，或点「停止」结束'));
    }
    const keywords = this.collectionStore.listKeywords(id);
    if (!keywords.length) {
      return fail(new AppError('NO_KEYWORDS', '关键词库是空的：先在关键词库添加至少一个关键词，再开始采集'));
    }
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    const plan = this.#collectionPlan(id, keywords, preset, hours);
    if (!plan.length) return fail(new AppError('NO_KEYWORDS', '关键词库里没有可用关键词'));

    const claim = this.#jobClaim(id, '自动采集');
    if (claim.error) return fail(claim.error);
    try {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const run = createCollectionRun({
        now: this.now,
        rhythm: this.collectionRhythm,
        hours: hours === undefined ? this.collectionHours : hours,
        maxErrors: this.collectionMaxErrors,
        maxEmptyRounds: this.collectionMaxEmptyRounds,
        pagesPerGroup: this.collectionPagesPerGroup,
      });
      run.loadPlan(plan);
      run.start();
      const entry = {
        run, client, taskId: claim.taskId, record: claim.record,
        timer: null, hasTimer: false, scheduledAt: 0, busy: false, released: false,
        seen: new Set(), seenKeyword: run.keyword,
        passAccepted: 0,
        meta: { preset: String(preset || PRESET.OFF), hours: hours === undefined ? this.collectionHours : hours },
      };
      this.collections.set(id, entry);
      await this.#log(id, 'info', 'collection_start',
        '开始自动采集：关键词 ' + plan.length + ' 个，每词上限 ' + entry.meta.hours + ' 小时，'
        + '每组最多 ' + this.collectionPagesPerGroup + ' 页（翻页间隔 ' + this.collectionRhythm.searchIntervalMs + 'ms）',
        { keywords: plan.length, hours: entry.meta.hours, preset: entry.meta.preset, groups: plan[0].groups.length });
      await this.#collectionJobSync(id, {
        status: JOB_STATUS.RUNNING, pauseReason: '', message: '',
        windowBound: Boolean(JOB_KINDS.collection.windowBound),
      });
      this.#jobTimerSet(entry, 0, () => this.collectionTick({ accountId: id }));
      this.emit('collection', { accountId: id, view: this.collectionView(id) });
      return ok(this.collectionView(id));
    } catch (e) {
      this.#jobRelease(claim, { accountId: id, status: 'failed', error: String(e?.message || e) });
      return fail(new AppError('COLLECTION_ERROR', '开始采集失败：' + String(e?.message || e)));
    }
  }

  /** 暂停：摘定时器 + 释放账号锁，让用户能去做别的写操作。 */
  async pauseCollection({ accountId, reason = '用户暂停采集', reasonCode = JOB_PAUSE_REASON.USER } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#collectionEntry(id);
    if (!entry) {
      const view = this.jobView(JOB_KINDS.collection.kind, id);
      if (view && view.status === JOB_STATUS.PAUSED) return ok(this.collectionView(id));
      return fail(new AppError('COLLECTION_NOT_RUNNING', '当前没有在跑的自动采集'));
    }
    if (entry.run.status === COLLECTION_STATUS.RUNNING && !entry.run.pause(reason)) {
      return fail(new AppError('COLLECTION_NOT_RUNNING',
        '当前采集状态是「' + entry.run.view().status + '」，不能暂停；只有运行中才能暂停'));
    }
    this.#jobTimerClear(entry);
    if (!entry.released) {
      this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '已暂停' });
      entry.released = true;
    }
    await this.#collectionJobSync(id, {
      status: JOB_STATUS.PAUSED, pauseReason: reasonCode, message: String(reason),
    });
    await this.#log(id, 'info', 'collection_pause', '自动采集已暂停：' + String(reason), { reason: reasonCode });
    this.emit('collection', { accountId: id, view: this.collectionView(id) });
    return ok(this.collectionView(id));
  }

  /**
   * 继续：先只读对账（登录态可读 + 关键词库与上次是否一致），再决定继续 / 重建 / 不动。
   *
   * 采集只读平台，但「按旧关键词硬跑」会让用户以为在采他已经删掉的词，
   * 所以关键词库变了就按新库重建（尽量停在同一个词上），而不是照旧游标硬跑。
   */
  async resumeCollection({ accountId } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#collectionEntry(id);
    if (entry && entry.run.status === COLLECTION_STATUS.RUNNING) {
      return fail(new AppError('COLLECTION_RUNNING', '该账号的自动采集已经在跑，不需要「继续」'));
    }
    if (entry && entry.run.status === COLLECTION_STATUS.STOPPED) {
      return fail(new AppError('COLLECTION_NOT_RUNNING', '当前采集已停止（停止是终态）：要再跑请重新点「开始采集」'));
    }
    const saved = this.jobView(JOB_KINDS.collection.kind, id);
    const cursor = entry ? this.#collectionCursor(id) : (saved && saved.cursor);
    const canRehydrate = !entry && saved && saved.status === JOB_STATUS.PAUSED
      && cursor && Array.isArray(cursor.plan) && cursor.plan.length > 0;
    if (!entry && !canRehydrate) {
      return fail(new AppError('COLLECTION_NOT_RUNNING', '当前没有可继续的自动采集：先「开始采集」'));
    }

    const cookies = await this.#cookiesFor(id);
    if (!cookies) {
      await this.jobs.pause(JOB_KINDS.collection.kind, id, {
        reason: JOB_PAUSE_REASON.ACCOUNT_OFFLINE,
        message: '本机没有该账号的登录态，无法继续；请重新扫码授权',
        cursor: cursor || {},
      });
      return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    }

    const meta = entry
      ? { ...entry.meta }
      : { preset: cursor?.preset || PRESET.OFF, hours: cursor?.hours === undefined ? this.collectionHours : cursor.hours };
    const plan = this.#collectionPlan(id, this.collectionStore.listKeywords(id), meta.preset, meta.hours);

    let decision;
    try {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      // 只读探测：一次登录态读，不碰商品池、不产生写。
      const probeRes = await client.sysInfo();
      const probe = {
        ok: isOk(probeRes),
        reason: isOk(probeRes) ? '' : String(probeRes.error?.message || '登录态读取失败'),
      };
      decision = planCollectionResume({ cursor: cursor || {}, platform: probe, plan });
    } catch (e) {
      const message = '恢复前对账失败，未做任何写入：' + String(e?.message || e);
      await this.jobs.pause(JOB_KINDS.collection.kind, id, {
        reason: JOB_PAUSE_REASON.RECONCILE, message, cursor: cursor || {},
      });
      await this.#log(id, 'warn', 'collection_resume_reconcile_error', message);
      return fail(new AppError('RECONCILE_BLOCKED', message));
    }

    if (decision.action === RESUME_ACTION.BLOCK) {
      await this.jobs.pause(JOB_KINDS.collection.kind, id, {
        reason: JOB_PAUSE_REASON.RECONCILE, message: decision.message, cursor: cursor || {},
      });
      await this.#log(id, 'warn', 'collection_resume_blocked', decision.message, { verdict: decision.verdict });
      this.emit('collection', { accountId: id, view: this.collectionView(id) });
      return fail(new AppError('RECONCILE_BLOCKED', decision.message, { verdict: decision.verdict }));
    }
    if (decision.action === RESUME_ACTION.STOP) {
      await this.jobs.stop(JOB_KINDS.collection.kind, id, { message: decision.message });
      await this.#log(id, 'warn', 'collection_resume_stopped', decision.message, { verdict: decision.verdict });
      this.emit('collection', { accountId: id, view: this.collectionView(id) });
      return fail(new AppError('NO_KEYWORDS', decision.message));
    }

    const claim = this.#jobClaim(id, '自动采集');
    if (claim.error) return fail(claim.error);
    try {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const run = createCollectionRun({
        now: this.now,
        rhythm: this.collectionRhythm,
        hours: meta.hours,
        maxErrors: this.collectionMaxErrors,
        maxEmptyRounds: this.collectionMaxEmptyRounds,
        pagesPerGroup: this.collectionPagesPerGroup,
      });
      run.loadPlan(decision.plan);
      run.restore({
        ...(cursor || {}),
        plan: decision.plan,
        planIdx: decision.planIdx,
        groupIdx: decision.groupIdx,
      });
      run.start();
      this.#jobTimerClear(entry);
      const next = {
        run, client, taskId: claim.taskId, record: claim.record,
        timer: null, hasTimer: false, scheduledAt: 0, busy: false, released: false,
        seen: new Set(), seenKeyword: run.keyword, passAccepted: 0,
        meta,
      };
      this.collections.set(id, next);
      await this.#collectionJobSync(id, {
        status: JOB_STATUS.RUNNING, pauseReason: '', message: decision.note || '',
        windowBound: Boolean(JOB_KINDS.collection.windowBound),
      });
      await this.#log(id, decision.action === RESUME_ACTION.REBUILD ? 'warn' : 'info',
        decision.action === RESUME_ACTION.REBUILD ? 'collection_resume_rebuilt' : 'collection_resume',
        (decision.note || '自动采集已继续') + '（对账结论：' + decision.verdict + '）',
        { verdict: decision.verdict, keyword: run.keyword });
      this.#jobTimerSet(next, 0, () => this.collectionTick({ accountId: id }));
      this.emit('collection', { accountId: id, view: this.collectionView(id) });
      return ok(this.collectionView(id));
    } catch (e) {
      this.#jobRelease(claim, { accountId: id, status: 'failed', error: String(e?.message || e) });
      return fail(new AppError('COLLECTION_ERROR', '恢复采集失败：' + String(e?.message || e)));
    }
  }

  async stopCollection({ accountId, reason = '用户停止采集' } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#collectionEntry(id);
    if (!entry) {
      const view = this.jobView(JOB_KINDS.collection.kind, id);
      if (!view || view.status === JOB_STATUS.STOPPED) {
        return fail(new AppError('COLLECTION_NOT_RUNNING', '当前没有在跑的自动采集'));
      }
      await this.jobs.stop(JOB_KINDS.collection.kind, id, { message: String(reason) });
      await this.#log(id, 'warn', 'collection_stop', '自动采集已停止：' + String(reason));
      this.emit('collection', { accountId: id, view: this.collectionView(id) });
      return ok(this.collectionView(id));
    }
    if (!entry.run.stop(COLLECTION_STOP.MANUAL, String(reason))) {
      return fail(new AppError('COLLECTION_NOT_RUNNING', '当前采集状态不能停止'));
    }
    this.#jobTimerClear(entry);
    if (!entry.released) {
      this.#jobRelease({ taskId: entry.taskId, record: entry.record }, {
        accountId: id, status: 'done', error: String(reason),
      });
      entry.released = true;
    }
    await this.jobs.stop(JOB_KINDS.collection.kind, id, { message: String(reason) });
    await this.#log(id, 'warn', 'collection_stop', '自动采集已停止：' + String(reason));
    this.emit('collection', { accountId: id, view: this.collectionView(id) });
    return ok(this.collectionView(id));
  }

  /** 登录态失效：按「停线」处理（终态），与轮换同一条通道。 */
  async #stopCollectionOffline(id, message) {
    const entry = this.#collectionEntry(id);
    if (entry) {
      entry.run.stop(COLLECTION_STOP.SESSION_INVALID, message);
      this.#jobTimerClear(entry);
      if (!entry.released) {
        this.#jobRelease({ taskId: entry.taskId, record: entry.record }, {
          accountId: id, status: 'failed', error: message,
        });
        entry.released = true;
      }
      await this.jobs.stop(JOB_KINDS.collection.kind, id, { message });
      this.emit('collection', { accountId: id, view: this.collectionView(id) });
    }
  }

  /** 换车停线：留下游标（停在中间态的真相不能被清掉），台账收口成终态。 */
  async #stopRebatchOffline(id, message) {
    const entry = this.#rebatchEntry(id);
    if (!entry) {
      const view = this.jobView(JOB_KINDS.rebatch.kind, id);
      if (view && view.status === JOB_STATUS.RUNNING) {
        await this.jobs.stop(JOB_KINDS.rebatch.kind, id, { message });
      }
      return;
    }
    entry.done = true;
    entry.stopRequested = true;
    entry.message = String(message);
    this.#jobTimerClear(entry);
    if (!entry.released) {
      this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'failed', error: message });
      entry.released = true;
    }
    entry.cursor = { ...entry.cursor, phase: 'stopped', stopReason: 'session', stopText: String(message) };
    await this.jobs.stop(JOB_KINDS.rebatch.kind, id, { message, cursor: entry.cursor });
    this.emit('rebatch', { accountId: id, view: this.rebatchView(id) });
  }

  /** 备货停线：同样是终态（失效不能靠「继续」恢复）。 */
  async #stopStockOffline(id, message) {
    const entry = this.#stockEntry(id);
    if (!entry) {
      const view = this.jobView(JOB_KINDS.stock.kind, id);
      if (view && view.status === JOB_STATUS.RUNNING) {
        await this.jobs.stop(JOB_KINDS.stock.kind, id, { message });
      }
      return;
    }
    entry.status = COLLECTION_STATUS.STOPPED;
    entry.message = String(message);
    this.#jobTimerClear(entry);
    if (!entry.released) {
      this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'failed', error: message });
      entry.released = true;
    }
    entry.cursor = { ...entry.cursor, phase: 'stopped', stopReason: 'session', stopText: String(message) };
    await this.jobs.stop(JOB_KINDS.stock.kind, id, { message, cursor: entry.cursor });
    this.emit('stock', { accountId: id, view: this.stockView(id) });
  }

  async #stopBacklogOffline(id, message) {
    const entry = this.#backlogEntry(id);
    if (entry) {
      entry.status = COLLECTION_STATUS.STOPPED;
      entry.message = message;
      this.#jobTimerClear(entry);
      if (!entry.released) {
        this.#jobRelease({ taskId: entry.taskId, record: entry.record }, {
          accountId: id, status: 'failed', error: message,
        });
        entry.released = true;
      }
      await this.jobs.stop(JOB_KINDS.backlog.kind, id, { message });
      this.emit('backlog', { accountId: id, view: this.backlogView(id) });
    }
  }

  /**
   * 跑一拍采集：翻当前组 → 去重/入库 → 按结果决定「换组 / 换词 / 退避 / 停」。
   *
   * 顺序不能调换：先判「本词到点没有」（到点必换词，否则一个词会把整场占满），
   * 再跑一组，最后才按本组结果推进。反过来就会出现「刚换词又立刻被判超时」。
   */
  async collectionTick({ accountId } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#collectionEntry(id);
    if (!entry) return { action: 'idle', stop: false, waitMs: 0 };
    if (entry.busy) return { action: 'busy', stop: false, waitMs: 0 };
    entry.busy = true;
    try {
      const run = entry.run;
      if (run.status !== COLLECTION_STATUS.RUNNING) return { action: 'idle', stop: false, waitMs: 0 };

      // ---- 1) 本词到点：换词（不管有没有新品）----
      if (run.due(this.now())) {
        const before = run.keyword;
        const moved = run.advanceKeyword();
        entry.seen.clear();
        entry.seenKeyword = run.keyword;
        let wait = this.collectionRhythm.keywordSwitchMs;
        if (moved.wrapped) {
          const rounds = run.recordFullRound({ accepted: entry.passAccepted });
          entry.passAccepted = 0;
          if (rounds > 0) {
            wait = fullRoundRetryMs({ emptyFullRounds: rounds });
            await this.#log(id, 'info', 'collection_full_round_empty',
              '关键词整轮跑完但没有采到新品（连续 ' + rounds + ' 轮），' + Math.round(wait / 1000) + ' 秒后重新开始',
              { rounds, waitMs: wait });
          }
        }
        await this.#collectionJobSync(id, { status: JOB_STATUS.RUNNING });
        this.#jobTimerSet(entry, wait, () => this.collectionTick({ accountId: id }));
        await this.#log(id, 'info', 'collection_keyword_switch',
          '换词：' + (before ? '「' + before + '」' : '') + ' → 「' + run.keyword + '」', { waitMs: wait });
        this.emit('collection', { accountId: id, view: this.collectionView(id) });
        return { action: 'switch_keyword', keyword: run.keyword, waitMs: wait };
      }

      // ---- 2) 跑当前组 ----
      const target = run.current();
      if (!target) {
        const message = '没有可用的采集组（关键词库可能被清空），采集已停止';
        run.stop(COLLECTION_STOP.NO_KEYWORDS, message);
        this.#jobTimerClear(entry);
        if (!entry.released) {
          this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'failed', error: message });
          entry.released = true;
        }
        await this.jobs.stop(JOB_KINDS.collection.kind, id, { message });
        await this.#log(id, 'warn', 'collection_no_target', message);
        this.emit('collection', { accountId: id, view: this.collectionView(id) });
        return { action: 'stopped', stop: true, message, waitMs: 0 };
      }
      if (entry.seenKeyword !== target.keyword) {
        entry.seen.clear();
        entry.seenKeyword = target.keyword;
      }

      const groupOut = await collectOneGroup({
        client: entry.client,
        keyword: target.keyword,
        spec: target.group.spec,
        existingIds: this.catalog.localIds(id),
        seen: entry.seen,
        sleep: this.collectionSleep || undefined,
        isStopped: () => run.status !== COLLECTION_STATUS.RUNNING,
        rhythm: this.collectionRhythm,
        maxPages: this.collectionPagesPerGroup,
        pageSize: COLLECT_PAGE_SIZE,
      });

      if (groupOut.status === GROUP_RESULT.STOPPED) {
        return { action: 'paused', stop: false, waitMs: 0 };
      }

      // ---- 3) 失败：分类 → 退避 / 停线 ----
      if (groupOut.status === GROUP_RESULT.ERROR) {
        const err = groupOut.error || { kind: 'unknown', detail: '未知错误' };
        const streak = run.recordError({ detail: err.detail, kind: err.kind });
        if (err.kind === 'session') {
          const message = '登录态已失效，自动采集已停线：' + String(err.detail || '');
          await this.#stopCollectionOffline(id, message);
          this.notifier.notify(id);
          await this.#log(id, 'error', 'collection_session_invalid', message);
          return { action: 'stopped', stop: true, message, waitMs: 0 };
        }
        if (run.errorsExhausted()) {
          const message = '连续 ' + streak + ' 次请求失败（最近：' + String(err.detail || '') + '），已暂停自动采集：'
            + '请检查网络或账号状态后再点「继续」';
          run.pause(message);
          this.#jobTimerClear(entry);
          if (!entry.released) {
            this.#jobRelease({ taskId: entry.taskId, record: entry.record }, {
              accountId: id, status: 'failed', error: message,
            });
            entry.released = true;
          }
          await this.jobs.pause(JOB_KINDS.collection.kind, id, {
            reason: JOB_PAUSE_REASON.RATE_LIMIT, message, cursor: this.#collectionCursor(id),
          });
          await this.#log(id, 'warn', 'collection_pause_errors', message, { streak, kind: err.kind });
          this.emit('collection', { accountId: id, view: this.collectionView(id) });
          return { action: 'paused', stop: true, message, waitMs: 0 };
        }
        const wait = run.nextWaitMs();
        await this.#collectionJobSync(id, { status: JOB_STATUS.RUNNING });
        this.#jobTimerSet(entry, wait, () => this.collectionTick({ accountId: id }));
        await this.#log(id, 'warn', 'collection_error',
          '采集请求失败（第 ' + streak + ' 次连续失败，' + err.kind + '）：' + String(err.detail || '')
          + '；' + Math.round(wait / 1000) + ' 秒后重试', { streak, kind: err.kind, waitMs: wait });
        this.emit('collection', { accountId: id, view: this.collectionView(id) });
        return { action: 'error', stop: false, waitMs: wait, kind: err.kind };
      }

      // ---- 4) 成功：入库 + 计数 ----
      const writeOut = groupOut.items.length
        ? await this.catalog.addLocalMany(id, groupOut.items, { addedFrom: 'auto:collection' })
        : { added: [], exists: [], zeroSales: [], invalid: [] };
      const counts = mergeGroupCounts(groupOut, writeOut);
      const zeroData = groupOut.status === GROUP_RESULT.ZERO_DATA;
      run.recordGroup({
        keyword: target.keyword, groupKey: target.group.key,
        fetched: counts.fetched, accepted: counts.accepted,
        duplicate: counts.duplicate, repeated: counts.repeated,
        belowMin: counts.belowMin, invalid: counts.invalid,
        zeroData, failed: false,
        note: describeGroup({
          status: groupOut.status, keyword: target.keyword, groupLabel: target.group.label, counts,
        }),
      });
      if (counts.accepted > 0) run.clearErrors();
      entry.passAccepted += counts.accepted;
      if (counts.fetched || counts.accepted) {
        await this.collectionStore.bumpStats(id, counts);
      }

      const level = counts.accepted > 0 ? 'info' : 'info';
      await this.#log(id, level, counts.accepted ? 'collection_batch' : 'collection_group_done',
        describeGroup({ status: groupOut.status, keyword: target.keyword, groupLabel: target.group.label, counts }),
        {
          keyword: target.keyword, group: target.group.key, fetched: counts.fetched,
          accepted: counts.accepted, duplicate: counts.duplicate + counts.repeated,
          belowMin: counts.belowMin, invalid: counts.invalid, rounds: groupOut.pages,
        });

      // ---- 5) 决定下一步 ----
      let wait;
      let action = 'collected';
      if (run.zeroExhausted()) {
        const before = run.keyword;
        run.advanceKeyword();
        entry.seen.clear();
        entry.seenKeyword = run.keyword;
        wait = this.collectionRhythm.keywordSwitchMs;
        action = 'switch_keyword_zero';
        await this.#log(id, 'warn', 'collection_zero_data',
          '关键词「' + before + '」连续 ' + ZERO_DATA_MULTIPLIERS.length
          + ' 档退避仍无数据（平台可能在做频控），已换词继续；建议稍后检查该账号登录态',
          { keyword: before });
      } else if (run.emptyExhausted()) {
        const before = run.keyword;
        run.nextGroup();
        run.advanceKeyword();
        entry.seen.clear();
        entry.seenKeyword = run.keyword;
        wait = EMPTY_BACKOFF_MS;
        action = 'switch_keyword_empty';
        await this.#log(id, 'info', 'collection_empty_rounds',
          '关键词「' + before + '」连续 ' + this.collectionMaxEmptyRounds + ' 轮没有新品，'
          + Math.round(wait / 1000) + ' 秒后换到下一个词（新上架的商品下一轮会被捞到）',
          { keyword: before, waitMs: wait });
      } else {
        run.nextGroup();
        wait = run.nextWaitMs();
      }

      await this.#collectionJobSync(id, { status: JOB_STATUS.RUNNING });
      this.#jobTimerSet(entry, wait, () => this.collectionTick({ accountId: id }));
      this.emit('collection', { accountId: id, view: this.collectionView(id) });
      return { action, stop: false, waitMs: wait, ...counts, status: groupOut.status };
    } catch (e) {
      const message = '采集执行出错，已停止：' + String(e?.message || e);
      entry.run.stop(COLLECTION_STOP.ERROR, message);
      this.#jobTimerClear(entry);
      if (!entry.released) {
        this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'failed', error: message });
        entry.released = true;
      }
      await this.jobs.stop(JOB_KINDS.collection.kind, id, { message });
      await this.#log(id, 'error', 'collection_error_fatal', message);
      this.emit('collection', { accountId: id, view: this.collectionView(id) });
      return { action: 'stopped', stop: true, waitMs: 0, message };
    } finally {
      entry.busy = false;
    }
  }

  /** 开始自动补上架：显式启动的后台任务（不学「默认开着一直跑」）。 */
  async startBacklog({ accountId, intervalMs = undefined } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const existing = this.#backlogEntry(id);
    if (existing && existing.status === COLLECTION_STATUS.RUNNING) {
      return fail(new AppError('BACKLOG_RUNNING', '该账号的自动补上架已经在跑：先「暂停」或「停止」再重新开始'));
    }
    if (existing && existing.status === COLLECTION_STATUS.PAUSED) {
      return fail(new AppError('BACKLOG_RUNNING', '该账号的自动补上架在暂停中：点「继续」接着跑，或点「停止」结束'));
    }
    // 上架职责互斥：备货在跑时，补上架不去写同一批货架（同一条被两条线各写一次就是两次真实写入）。
    if (this.#shelfOwner(id) === SHELF_OWNER.STOCK) {
      return fail(new AppError('SHELF_OWNER_BUSY', shelfOwnerText(SHELF_OWNER.STOCK)
        + '：先暂停或停止「备货」，再开始自动补上架'));
    }
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    const buckets = backlogBuckets(this.catalog.listLocal(id), { maxRetries: this.backlogMaxRetries });
    if (!buckets.pending) {
      return fail(new AppError('NO_BACKLOG', '当前没有待上架的积压（' + buckets.total + ' 件已全部处理或需人工），先采集或导入商品再试'));
    }
    const interval = normalizeInterval(intervalMs === undefined ? this.backlogIntervalMs : intervalMs);
    const claim = this.#jobClaim(id, '自动补上架');
    if (claim.error) return fail(claim.error);
    try {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const entry = {
        client, taskId: claim.taskId, record: claim.record,
        timer: null, hasTimer: false, scheduledAt: 0, busy: false, released: false,
        status: COLLECTION_STATUS.RUNNING, message: '',
        errorStreak: 0, idleLogged: false,
        counters: { done: 0, failed: 0, manual: 0, awaiting: 0, nonRetryable: 0 },
        intervalMs: interval,
      };
      this.backlogs.set(id, entry);
      await this.#log(id, 'info', 'backlog_start',
        '开始自动补上架：待上架 ' + buckets.pending + ' 件，每条间隔 ' + Math.round(interval / 1000) + ' 秒',
        { pending: buckets.pending, intervalMs: interval });
      await this.#backlogJobSync(id, {
        status: JOB_STATUS.RUNNING, pauseReason: '', message: '',
        windowBound: Boolean(JOB_KINDS.backlog.windowBound),
      });
      this.#jobTimerSet(entry, 0, () => this.backlogTick({ accountId: id }));
      this.emit('backlog', { accountId: id, view: this.backlogView(id) });
      return ok(this.backlogView(id));
    } catch (e) {
      this.#jobRelease(claim, { accountId: id, status: 'failed', error: String(e?.message || e) });
      return fail(new AppError('BACKLOG_ERROR', '开始自动补上架失败：' + String(e?.message || e)));
    }
  }

  async pauseBacklog({ accountId, reason = '用户暂停补上架', reasonCode = JOB_PAUSE_REASON.USER } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#backlogEntry(id);
    if (!entry) {
      const view = this.jobView(JOB_KINDS.backlog.kind, id);
      if (view && view.status === JOB_STATUS.PAUSED) return ok(this.backlogView(id));
      return fail(new AppError('BACKLOG_NOT_RUNNING', '当前没有在跑的自动补上架'));
    }
    if (entry.status === COLLECTION_STATUS.RUNNING) entry.status = COLLECTION_STATUS.PAUSED;
    entry.message = String(reason);
    this.#jobTimerClear(entry);
    if (!entry.released) {
      this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '已暂停' });
      entry.released = true;
    }
    await this.#backlogJobSync(id, {
      status: JOB_STATUS.PAUSED, pauseReason: reasonCode, message: String(reason),
    });
    await this.#log(id, 'info', 'backlog_pause', '自动补上架已暂停：' + String(reason), { reason: reasonCode });
    this.emit('backlog', { accountId: id, view: this.backlogView(id) });
    return ok(this.backlogView(id));
  }

  /** 继续补上架：先只读对账（登录态 + 当前积压件数），对不上就按现状重建或保持暂停。 */
  async resumeBacklog({ accountId } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#backlogEntry(id);
    if (entry && entry.status === COLLECTION_STATUS.RUNNING) {
      return fail(new AppError('BACKLOG_RUNNING', '该账号的自动补上架已经在跑，不需要「继续」'));
    }
    const saved = this.jobView(JOB_KINDS.backlog.kind, id);
    const cursor = saved ? saved.cursor : {};
    if (!entry && (!saved || saved.status !== JOB_STATUS.PAUSED)) {
      return fail(new AppError('BACKLOG_NOT_RUNNING', '当前没有可继续的自动补上架：先「开始补上架」'));
    }
    if (this.#shelfOwner(id) === SHELF_OWNER.STOCK) {
      return fail(new AppError('SHELF_OWNER_BUSY', shelfOwnerText(SHELF_OWNER.STOCK)
        + '：先暂停或停止「备货」，再继续自动补上架'));
    }
    const cookies = await this.#cookiesFor(id);
    if (!cookies) {
      await this.jobs.pause(JOB_KINDS.backlog.kind, id, {
        reason: JOB_PAUSE_REASON.ACCOUNT_OFFLINE,
        message: '本机没有该账号的登录态，无法继续；请重新扫码授权',
        cursor,
      });
      return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    }
    const buckets = backlogBuckets(this.catalog.listLocal(id), { maxRetries: this.backlogMaxRetries });

    let decision;
    try {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const probeRes = await client.sysInfo();
      decision = planBacklogResume({
        cursor,
        platform: {
          ok: isOk(probeRes),
          reason: isOk(probeRes) ? '' : String(probeRes.error?.message || '登录态读取失败'),
          pending: buckets.pending,
        },
      });
    } catch (e) {
      const message = '恢复前对账失败，未做任何写入：' + String(e?.message || e);
      await this.jobs.pause(JOB_KINDS.backlog.kind, id, {
        reason: JOB_PAUSE_REASON.RECONCILE, message, cursor,
      });
      await this.#log(id, 'warn', 'backlog_resume_reconcile_error', message);
      return fail(new AppError('RECONCILE_BLOCKED', message));
    }

    if (decision.action === RESUME_ACTION.BLOCK) {
      await this.jobs.pause(JOB_KINDS.backlog.kind, id, {
        reason: JOB_PAUSE_REASON.RECONCILE, message: decision.message, cursor,
      });
      await this.#log(id, 'warn', 'backlog_resume_blocked', decision.message, { verdict: decision.verdict });
      this.emit('backlog', { accountId: id, view: this.backlogView(id) });
      return fail(new AppError('RECONCILE_BLOCKED', decision.message, { verdict: decision.verdict }));
    }
    if (decision.action === RESUME_ACTION.STOP) {
      await this.jobs.stop(JOB_KINDS.backlog.kind, id, { message: decision.message });
      await this.#log(id, 'warn', 'backlog_resume_stopped', decision.message, { verdict: decision.verdict });
      this.emit('backlog', { accountId: id, view: this.backlogView(id) });
      return fail(new AppError('NO_BACKLOG', decision.message));
    }

    const claim = this.#jobClaim(id, '自动补上架');
    if (claim.error) return fail(claim.error);
    try {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const next = {
        client, taskId: claim.taskId, record: claim.record,
        timer: null, hasTimer: false, scheduledAt: 0, busy: false, released: false,
        status: COLLECTION_STATUS.RUNNING, message: '',
        errorStreak: 0, idleLogged: false,
        counters: entry ? { ...entry.counters } : { done: 0, failed: 0, manual: 0, awaiting: 0, nonRetryable: 0 },
        intervalMs: entry ? entry.intervalMs : this.backlogIntervalMs,
      };
      this.backlogs.set(id, next);
      await this.#backlogJobSync(id, {
        status: JOB_STATUS.RUNNING, pauseReason: '', message: decision.note || '',
        windowBound: Boolean(JOB_KINDS.backlog.windowBound),
      });
      await this.#log(id, decision.action === RESUME_ACTION.REBUILD ? 'warn' : 'info',
        decision.action === RESUME_ACTION.REBUILD ? 'backlog_resume_rebuilt' : 'backlog_resume',
        (decision.note || '自动补上架已继续') + '（对账结论：' + decision.verdict + '）',
        { verdict: decision.verdict, pending: decision.pendingCount });
      this.#jobTimerSet(next, 0, () => this.backlogTick({ accountId: id }));
      this.emit('backlog', { accountId: id, view: this.backlogView(id) });
      return ok(this.backlogView(id));
    } catch (e) {
      this.#jobRelease(claim, { accountId: id, status: 'failed', error: String(e?.message || e) });
      return fail(new AppError('BACKLOG_ERROR', '恢复补上架失败：' + String(e?.message || e)));
    }
  }

  async stopBacklog({ accountId, reason = '用户停止补上架' } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#backlogEntry(id);
    if (!entry) {
      const view = this.jobView(JOB_KINDS.backlog.kind, id);
      if (!view || view.status === JOB_STATUS.STOPPED) {
        return fail(new AppError('BACKLOG_NOT_RUNNING', '当前没有在跑的自动补上架'));
      }
      await this.jobs.stop(JOB_KINDS.backlog.kind, id, { message: String(reason) });
      await this.#log(id, 'warn', 'backlog_stop', '自动补上架已停止：' + String(reason));
      this.emit('backlog', { accountId: id, view: this.backlogView(id) });
      return ok(this.backlogView(id));
    }
    entry.status = COLLECTION_STATUS.STOPPED;
    entry.message = String(reason);
    this.#jobTimerClear(entry);
    if (!entry.released) {
      this.#jobRelease({ taskId: entry.taskId, record: entry.record }, {
        accountId: id, status: 'done', error: String(reason),
      });
      entry.released = true;
    }
    await this.jobs.stop(JOB_KINDS.backlog.kind, id, { message: String(reason) });
    await this.#log(id, 'warn', 'backlog_stop', '自动补上架已停止：' + String(reason));
    this.emit('backlog', { accountId: id, view: this.backlogView(id) });
    return ok(this.backlogView(id));
  }

  /**
   * 跑一拍补上架：挑一条 → 加一次货架 → 按三态回写。
   *
   * 「不无限重试同一条」由三处保证：
   *   1) 结果未知（unknown）不再自动重发，标成「待确认」；
   *   2) 需人工授权的永久搁置；
   *   3) 明确拒绝累计到上限后移出自动队列。
   */
  async backlogTick({ accountId } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#backlogEntry(id);
    if (!entry) return { action: 'idle', stop: false, waitMs: 0 };
    if (entry.busy) return { action: 'busy', stop: false, waitMs: 0 };
    entry.busy = true;
    try {
      if (entry.status !== COLLECTION_STATUS.RUNNING) return { action: 'idle', stop: false, waitMs: 0 };
      const rows = this.catalog.listLocal(id);
      const out = await fillOneBacklog({
        rows,
        maxRetries: this.backlogMaxRetries,
        applyShelf: (args) => applyShelfOne({ client: entry.client, ...args }),
        markResult: (rel, patch) => this.catalog.markShelfResult(id, rel, patch),
      });

      if (out.status === BACKLOG_STEP.SESSION_INVALID) {
        const message = '登录态已失效，自动补上架已停线：' + String(out.detail || '');
        await this.#stopBacklogOffline(id, message);
        this.notifier.notify(id);
        await this.#log(id, 'error', 'backlog_session_invalid', message);
        return { action: 'stopped', stop: true, message, waitMs: 0 };
      }

      if (out.status === BACKLOG_STEP.EMPTY) {
        if (!entry.idleLogged) {
          entry.idleLogged = true;
          await this.#log(id, 'info', 'backlog_idle',
            '积压已清空，进入低速轮询（每 ' + Math.round(this.backlogIdlePollMs / 1000) + ' 秒检查一次新积压）');
        }
        await this.#backlogJobSync(id, { status: JOB_STATUS.RUNNING });
        this.#jobTimerSet(entry, this.backlogIdlePollMs, () => this.backlogTick({ accountId: id }));
        this.emit('backlog', { accountId: id, view: this.backlogView(id) });
        return { action: 'empty', stop: false, waitMs: this.backlogIdlePollMs };
      }
      entry.idleLogged = false;

      if (out.status === BACKLOG_STEP.ERROR) {
        entry.errorStreak += 1;
        if (entry.errorStreak >= this.collectionMaxErrors) {
          const message = '连续 ' + entry.errorStreak + ' 次加货架异常（最近：' + String(out.detail || '') + '），'
            + '已暂停自动补上架：请检查网络后点「继续」';
          entry.status = COLLECTION_STATUS.PAUSED;
          entry.message = message;
          this.#jobTimerClear(entry);
          if (!entry.released) {
            this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'failed', error: message });
            entry.released = true;
          }
          await this.jobs.pause(JOB_KINDS.backlog.kind, id, {
            reason: JOB_PAUSE_REASON.RATE_LIMIT, message, cursor: this.#backlogCursor(id),
          });
          await this.#log(id, 'warn', 'backlog_pause_errors', message);
          this.emit('backlog', { accountId: id, view: this.backlogView(id) });
          return { action: 'paused', stop: true, message, waitMs: 0 };
        }
        const wait = errorBackoffMs({ streak: entry.errorStreak, baseMs: this.collectionRhythm.errorBackoffMs });
        await this.#backlogJobSync(id, { status: JOB_STATUS.RUNNING });
        this.#jobTimerSet(entry, wait, () => this.backlogTick({ accountId: id }));
        await this.#log(id, 'warn', 'backlog_error',
          '加货架异常（第 ' + entry.errorStreak + ' 次连续失败）：' + String(out.detail || '')
          + '；' + Math.round(wait / 1000) + ' 秒后重试', { streak: entry.errorStreak, waitMs: wait });
        this.emit('backlog', { accountId: id, view: this.backlogView(id) });
        return { action: 'error', stop: false, waitMs: wait };
      }

      // 处理掉一条（成功或已定性）：计数 + 日志 + 下一拍
      if (out.status === BACKLOG_STEP.SHELVED) {
        entry.counters.done += 1;
        entry.errorStreak = 0;
      } else if (out.status === BACKLOG_STEP.RETRYABLE) {
        entry.counters.failed += 1;
        entry.errorStreak += 1;
      } else if (out.status === BACKLOG_STEP.NON_RETRYABLE) {
        entry.counters.nonRetryable += 1;
        entry.errorStreak = 0;
      } else if (out.status === BACKLOG_STEP.MANUAL) {
        entry.counters.manual += 1;
        entry.errorStreak = 0;
      } else if (out.status === BACKLOG_STEP.AWAITING_CONFIRM) {
        entry.counters.awaiting += 1;
        entry.errorStreak = 0;
      }

      if (entry.errorStreak >= this.collectionMaxErrors) {
        const message = '连续 ' + entry.errorStreak + ' 条商品都被平台拒绝，已暂停自动补上架：'
          + '请确认货架状态或稍后再继续（同一条不会被无限重试）';
        entry.status = COLLECTION_STATUS.PAUSED;
        entry.message = message;
        this.#jobTimerClear(entry);
        if (!entry.released) {
          this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'failed', error: message });
          entry.released = true;
        }
        await this.jobs.pause(JOB_KINDS.backlog.kind, id, {
          reason: JOB_PAUSE_REASON.RATE_LIMIT, message, cursor: this.#backlogCursor(id),
        });
        await this.#log(id, 'warn', 'backlog_pause_rejected', message);
        this.emit('backlog', { accountId: id, view: this.backlogView(id) });
        return { action: 'paused', stop: true, message, waitMs: 0 };
      }

      const buckets = backlogBuckets(this.catalog.listLocal(id), { maxRetries: this.backlogMaxRetries });
      await this.#log(id, out.status === BACKLOG_STEP.SHELVED ? 'info' : 'warn', 'backlog_' + out.status,
        (BACKLOG_KIND_TEXT[out.kind] || String(out.status)) + '：' + String(out.title || out.relItemId || '').slice(0, 60)
        + (out.detail ? '（' + out.detail + '）' : '') + '；剩余待上架 ' + buckets.pending + ' 件',
        { item: out.relItemId, kind: out.kind, writes: out.writeCalls, pending: buckets.pending });
      await this.#backlogJobSync(id, { status: JOB_STATUS.RUNNING });
      this.#jobTimerSet(entry, entry.intervalMs, () => this.backlogTick({ accountId: id }));
      this.emit('backlog', { accountId: id, view: this.backlogView(id) });
      return {
        action: out.status, stop: false, waitMs: entry.intervalMs,
        relItemId: out.relItemId, kind: out.kind, pending: buckets.pending,
      };
    } catch (e) {
      const message = '自动补上架执行出错，已暂停：' + String(e?.message || e);
      entry.status = COLLECTION_STATUS.PAUSED;
      entry.message = message;
      this.#jobTimerClear(entry);
      if (!entry.released) {
        this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'failed', error: message });
        entry.released = true;
      }
      await this.jobs.pause(JOB_KINDS.backlog.kind, id, {
        reason: JOB_PAUSE_REASON.USER, message, cursor: this.#backlogCursor(id),
      });
      await this.#log(id, 'error', 'backlog_error_fatal', message);
      this.emit('backlog', { accountId: id, view: this.backlogView(id) });
      return { action: 'paused', stop: true, message, waitMs: 0 };
    } finally {
      entry.busy = false;
    }
  }

  // ---------- E2：整批换车（长驻任务） ----------
  //
  // 与讲解轮换（E3）的区别：轮换改的是「讲哪一件」，换车改的是「车上有哪一批货」。
  // 后者全是非幂等写（下车 / 上车），所以它的生命周期比轮换更保守：
  //   - 开始前必须读到车（读不到就不知道车上有什么，绝不能开始写）；
  //   - 每一拍只做一「对」（REMOVE 一批 + 配对 ADD 一批），游标每拍落台账；
  //   - 中途失败停在真实中间态（已下几件、已上几件、失败原因），不回滚式乱补；
  //   - 暂停/恢复必须走台账，恢复前先只读对账，车上集合变了就按平台重建计划。

  #rebatchEntry(accountId) {
    return this.rebatches.get(String(accountId)) || null;
  }

  #stockEntry(accountId) {
    return this.stocks.get(String(accountId)) || null;
  }

  /** 换车参数表：界面照画，不自己抄批大小与节流下限。 */
  rebatchMeta() {
    return {
      batchSize: this.rebatchBatchSize,
      maxBatchSize: REBATCH_BATCH_SIZE,
      batchIntervalMs: this.rebatchBatchIntervalMs,
      minBatchIntervalMs: REBATCH_MIN_INTERVAL_MS,
      maxCount: this.rebatchMaxCount,
      reasons: Object.entries(REBATCH_REASON_TEXT)
        .filter(([value]) => value !== REBATCH_REASON.OK)
        .map(([value, label]) => ({ value, label })),
    };
  }

  /** 备货参数表。 */
  stockMeta() {
    return {
      need: this.stockDefaults.need,
      maxNeed: STOCK_DEFAULTS.maxNeed,
      intervalMs: this.stockDefaults.intervalMs,
      minIntervalMs: STOCK_DEFAULTS.minIntervalMs,
      pageIntervalMs: this.stockDefaults.pageIntervalMs,
      maxPages: STOCK_DEFAULTS.maxPages,
      idleThreshold: STOCK_DEFAULTS.idleThreshold,
    };
  }

  /**
   * 当前是谁在负责上架（同一账号同一时刻只能有一个）。
   *
   * 这不是「礼貌性提示」，而是两条线共用一个写动作时的互斥判据：备货（E5）与
   * 自动补上架（D6）都会去挑「已入库未上架」的商品加货架，同一条被两条线各写一次，
   * 就是两次真实写入 —— 平台那边会加两次或拒一次，而本地账只记得一次。
   */
  #shelfOwner(id) {
    const st = this.#stockEntry(id);
    if (st && st.status === COLLECTION_STATUS.RUNNING) return SHELF_OWNER.STOCK;
    const bl = this.#backlogEntry(id);
    if (bl && bl.status === COLLECTION_STATUS.RUNNING) return SHELF_OWNER.BACKLOG;
    return SHELF_OWNER.NONE;
  }

  shelfOwnerView(accountId) {
    const id = String(accountId ?? '');
    const owner = id ? this.#shelfOwner(id) : SHELF_OWNER.NONE;
    return { accountId: id, owner, text: shelfOwnerText(owner) };
  }

  /** 换车视图：界面唯一来源。没有运行态时返回台账里的记录视图（可能为空）。 */
  rebatchView(accountId) {
    const id = String(accountId ?? '');
    if (!id) return null;
    const entry = this.#rebatchEntry(id);
    const job = this.jobView(JOB_KINDS.rebatch.kind, id);
    const cursor = entry ? entry.cursor : (job && job.cursor) || {};
    const progress = rebatchProgress(cursor || {});
    const status = entry
      ? (entry.paused ? JOB_STATUS.PAUSED : (entry.done ? JOB_STATUS.STOPPED : JOB_STATUS.RUNNING))
      : (job ? job.status : JOB_STATUS.IDLE);
    const statusText = entry
      ? (entry.paused ? '已暂停' : (entry.done ? '已停止' : '运行中'))
      : (job ? job.statusText : '未开始');
    const titles = {};
    for (const row of this.catalog.listLocal(id)) titles[String(row.relItemId)] = row.title;
    const detail = (ids) => (Array.isArray(ids) ? ids : []).map((raw) => {
      const cid = Number(raw);
      return { id: cid, title: titles[String(cid)] || '' };
    });
    return {
      accountId: id,
      status,
      statusText,
      running: status === JOB_STATUS.RUNNING,
      paused: status === JOB_STATUS.PAUSED,
      pauseReasonText: job ? job.pauseReasonText : '',
      resumeHint: job ? job.resumeHint : '',
      message: entry ? String(entry.message || '') : (job ? job.message : ''),
      progress,
      planned: progress.planned,
      evicted: progress.evicted,
      added: progress.added,
      failed: progress.failed,
      remaining: progress.remaining,
      stoppedAt: progress.stoppedAt,
      intermediate: progress.intermediate,
      evictCursor: Math.max(0, Number(cursor.evictCursor) || 0),
      addCursor: Math.max(0, Number(cursor.addCursor) || 0),
      // 第一眼看的是「车上现在有几件 / 本批换了几件」；游标值只是次要细节。
      onCar: Array.isArray(cursor.cur) ? cursor.cur.length : 0,
      planEvict: detail(cursor.plan && cursor.plan.evict),
      planAdd: detail(cursor.plan && cursor.plan.add),
      failures: Array.isArray(cursor.failed) ? cursor.failed.slice(-5) : [],
      liveStreamIdMasked: cursor.liveStreamId ? maskLiveStreamId(cursor.liveStreamId) : '—',
      batchSize: Number(cursor.batchSize) || this.rebatchBatchSize,
      batchIntervalMs: Number(cursor.batchIntervalMs) || this.rebatchBatchIntervalMs,
      job,
    };
  }

  /** 备货视图：进度 + 上架职责归属（谁在管上架）。 */
  stockView(accountId) {
    const id = String(accountId ?? '');
    if (!id) return null;
    const entry = this.#stockEntry(id);
    const job = this.jobView(JOB_KINDS.stock.kind, id);
    const cursor = entry ? entry.cursor : (job && job.cursor) || {};
    const progress = stockProgress(cursor || {});
    const owner = this.#shelfOwner(id);
    const status = entry
      ? entry.status
      : (job ? job.status : JOB_STATUS.IDLE);
    const statusText = entry
      ? (entry.status === COLLECTION_STATUS.RUNNING ? '运行中'
        : (entry.status === COLLECTION_STATUS.PAUSED ? '已暂停' : '已停止'))
      : (job ? job.statusText : '未开始');
    return {
      accountId: id,
      status,
      statusText,
      running: status === JOB_STATUS.RUNNING,
      paused: status === JOB_STATUS.PAUSED,
      pauseReasonText: job ? job.pauseReasonText : '',
      resumeHint: job ? job.resumeHint : '',
      message: entry ? String(entry.message || '') : (job ? job.message : ''),
      progress,
      need: progress.need,
      shelved: progress.shelved,
      skipped: progress.skipped,
      failedCount: progress.failed,
      remaining: progress.remaining,
      keyword: String(cursor.keyword || ''),
      pending: progress.pending,
      owner,
      ownerText: shelfOwnerText(owner),
      intervalMs: Number(cursor.intervalMs) || this.stockDefaults.intervalMs,
      job,
    };
  }

  #rebatchCursorLocal(id) {
    const entry = this.#rebatchEntry(id);
    return entry ? entry.cursor : undefined;
  }

  #rebatchJobSync(id, patch = {}) {
    const cursor = patch.cursor || this.#rebatchCursorLocal(id);
    if (!cursor) return null;
    return this.jobs.upsert({
      kind: JOB_KINDS.rebatch.kind,
      accountId: id,
      status: patch.status,
      pauseReason: patch.pauseReason,
      message: patch.message,
      cursor,
      windowBound: patch.windowBound === undefined ? undefined : patch.windowBound,
    });
  }

  #stockJobSync(id, patch = {}) {
    const cursor = patch.cursor || (this.#stockEntry(id) ? this.#stockEntry(id).cursor : undefined);
    if (!cursor) return null;
    return this.jobs.upsert({
      kind: JOB_KINDS.stock.kind,
      accountId: id,
      status: patch.status,
      pauseReason: patch.pauseReason,
      message: patch.message,
      cursor,
      windowBound: patch.windowBound === undefined ? undefined : patch.windowBound,
    });
  }

  #rebatchLog(accountId, kind, message, fields) {
    const level = /(failed|stopped|unknown|blocked|no_live|unreadable|error|capacity|not_on_shelf)/.test(String(kind))
      ? 'warn' : 'info';
    void this.#log(accountId, level, kind, message, fields);
  }

  #stockLog(accountId, kind, message, fields) {
    const level = /(failed|unknown|error|session|idle|blocked|conflict)/.test(String(kind)) ? 'warn' : 'info';
    void this.#log(accountId, level, kind, message, fields);
  }

  /**
   * 发起整批换车。
   *
   * 前置三件都要有：账号、登录态、**能读到车**。读不到车的换车是最糟的一种开始方式：
   * 不知道车上有什么，任何「下车」都是盲写。
   */
  async startRebatch({ accountId, batchSize, batchIntervalMs, maxCount } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const existing = this.#rebatchEntry(id);
    if (existing && !existing.done && !existing.paused) {
      return fail(new AppError('REBATCH_RUNNING', '该账号的整批换车已经在跑：先「暂停」或「停止」再重新发起'));
    }
    if (existing && existing.paused) {
      return fail(new AppError('REBATCH_RUNNING', '该账号的整批换车在暂停中：点「继续」接着跑，或点「停止」结束'));
    }
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    const claim = this.#jobClaim(id, '整批换车');
    if (claim.error) return fail(claim.error);
    try {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const live = await this.#ensureLiveId(id, client);
      if (!live.id) {
        this.#jobRelease(claim, { accountId: id, status: 'failed', error: '没有直播间' });
        await this.#log(id, 'warn', 'rebatch_no_live', live.reason || '没有直播间 ID，未开始换车');
        return fail(new AppError('NO_LIVE_STREAM', live.reason || '没有读到当前直播间：请先开播并点「探测直播间」'));
      }
      const fresh = await readCartForRebatch(client);
      if (!fresh.ok) {
        this.#jobRelease(claim, { accountId: id, status: 'failed', error: fresh.reason });
        await this.#log(id, 'warn', 'rebatch_cart_unreadable', '读小黄车失败，未开始换车：' + String(fresh.reason || ''));
        return fail(new AppError('CART_UNREADABLE',
          '读不到小黄车，不能开始换车（读不到车就不知道车上有什么）：' + String(fresh.reason || '')));
      }
      const cfg = normalizeRebatchConfig({
        batchSize: batchSize === undefined ? this.rebatchBatchSize : batchSize,
        batchIntervalMs: batchIntervalMs === undefined ? this.rebatchBatchIntervalMs : batchIntervalMs,
        maxCount: maxCount === undefined ? this.rebatchMaxCount : maxCount,
      });
      const fixed = Array.from(this.catalog.fixedIds(id));
      const plan = buildRebatchPlan({
        curIds: fresh.ids, fixedIds: fixed, rows: this.catalog.listLocal(id),
        batchSize: cfg.batchSize, maxCount: cfg.maxCount,
      });
      if (plan.reason !== REBATCH_REASON.OK) {
        this.#jobRelease(claim, { accountId: id, status: 'failed', error: plan.reason });
        await this.#log(id, 'warn', 'rebatch_no_plan', plan.note || REBATCH_REASON_TEXT[plan.reason] || '没有可换的商品',
          { reason: plan.reason, onCar: fresh.ids.length, evictable: plan.evictableCount, addable: plan.addableCount });
        const code = plan.reason === REBATCH_REASON.NO_ADDABLE ? 'NO_ADDABLE'
          : (plan.reason === REBATCH_REASON.NO_EVICTABLE ? 'NO_EVICTABLE' : 'NO_PLAN');
        return fail(new AppError(code, plan.note || REBATCH_REASON_TEXT[plan.reason] || '没有可换的商品', {
          onCar: fresh.ids.length, evictable: plan.evictableCount, addable: plan.addableCount,
        }));
      }
      const base = emptyRebatchCursor({
        liveStreamId: live.id, batchSize: cfg.batchSize,
        batchIntervalMs: cfg.batchIntervalMs, maxCount: cfg.maxCount,
      });
      base.cur = fresh.ids;
      base.fixedIds = fixed;
      const cursor = withRebatchPlan(base, plan, { at: this.now() });
      cursor.phase = 'evict';
      const entry = {
        cursor, client, taskId: claim.taskId, record: claim.record,
        timer: null, hasTimer: false, scheduledAt: 0, busy: false, released: false,
        paused: false, done: false, stopRequested: false, message: '',
      };
      this.rebatches.set(id, entry);
      await this.#log(id, 'info', 'rebatch_start',
        '开始整批换车：本批 ' + plan.planned + ' 件（下车 ' + plan.evict.length + ' / 上车 ' + plan.add.length
        + '），车上 ' + fresh.ids.length + ' 件，每批最多 ' + cfg.batchSize + ' 件、批间隔 ' + cfg.batchIntervalMs + 'ms',
        { planned: plan.planned, onCar: fresh.ids.length, live: maskLiveStreamId(live.id) });
      await this.#rebatchJobSync(id, {
        status: JOB_STATUS.RUNNING, pauseReason: '', message: '',
        cursor, windowBound: Boolean(JOB_KINDS.rebatch.windowBound),
      });
      this.#jobTimerSet(entry, 0, () => this.rebatchTick({ accountId: id }));
      this.emit('rebatch', { accountId: id, view: this.rebatchView(id) });
      return ok(this.rebatchView(id));
    } catch (e) {
      this.#jobRelease(claim, { accountId: id, status: 'failed', error: String(e?.message || e) });
      return fail(new AppError('REBATCH_ERROR', '发起整批换车失败：' + String(e?.message || e)));
    }
  }

  /** 暂停换车：摘定时器 + 释放账号锁，并让正在飞的那一拍在下一个边界停下（当前这一对仍会配对完成）。 */
  async pauseRebatch({ accountId, reason = '用户暂停换车', reasonCode = JOB_PAUSE_REASON.USER } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#rebatchEntry(id);
    if (!entry) {
      const view = this.jobView(JOB_KINDS.rebatch.kind, id);
      if (view && view.status === JOB_STATUS.PAUSED) return ok(this.rebatchView(id));
      return fail(new AppError('REBATCH_NOT_RUNNING', '当前没有在跑的整批换车'));
    }
    if (entry.done || entry.paused) {
      return fail(new AppError('REBATCH_NOT_RUNNING', '当前换车已经不在运行中，无需暂停'));
    }
    entry.stopRequested = true;
    entry.paused = true;
    entry.message = String(reason);
    this.#jobTimerClear(entry);
    if (!entry.released) {
      this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '已暂停' });
      entry.released = true;
    }
    await this.#rebatchJobSync(id, {
      status: JOB_STATUS.PAUSED, pauseReason: reasonCode, message: String(reason),
      cursor: entry.cursor,
    });
    await this.#log(id, 'info', 'rebatch_pause', '整批换车已暂停：' + String(reason), { reason: reasonCode });
    this.emit('rebatch', { accountId: id, view: this.rebatchView(id) });
    return ok(this.rebatchView(id));
  }

  /**
   * 继续换车：先只读对账（读直播间 + 读车），再决定继续 / 按平台重建 / 原地不动。
   *
   * 为什么重建必须在这里做：暂停期间用户可能手动上过车、下过车；上一拍也可能
   * 撞了「结果未知」（写请求可能已经生效）。按旧计划硬写会重复挂车，或者把用户
   * 手动上的货再挂一次 —— 这是这一条链路里最贵的一种错。
   */
  async resumeRebatch({ accountId } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#rebatchEntry(id);
    if (entry && !entry.done && !entry.paused) {
      return fail(new AppError('REBATCH_RUNNING', '该账号的整批换车已经在跑，不需要「继续」'));
    }
    const saved = this.jobView(JOB_KINDS.rebatch.kind, id);
    const cursor = entry ? entry.cursor : (saved && saved.cursor);
    const canRehydrate = !entry && saved && saved.status === JOB_STATUS.PAUSED && cursor
      && cursor.plan && (Array.isArray(cursor.plan.evict) || Array.isArray(cursor.plan.add));
    if (!entry && !canRehydrate) {
      return fail(new AppError('REBATCH_NOT_RUNNING', '当前没有可继续的整批换车：先「发起整批换车」'));
    }
    if (entry && entry.done) {
      return fail(new AppError('REBATCH_NOT_RUNNING', '当前这批换车已经结束（停止是终态）：要再换一批请重新发起'));
    }
    const cookies = await this.#cookiesFor(id);
    if (!cookies) {
      await this.jobs.pause(JOB_KINDS.rebatch.kind, id, {
        reason: JOB_PAUSE_REASON.ACCOUNT_OFFLINE,
        message: '本机没有该账号的登录态，无法继续；请重新扫码授权',
        cursor: cursor || {},
      });
      return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    }

    let decision;
    let client;
    try {
      client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const live = await detectLiveStreamId(client);
      const fresh = await readCartForRebatch(client);
      decision = planRebatchResume({
        cursor: cursor || {},
        platform: {
          ok: fresh.ok,
          ids: fresh.ids,
          liveStreamId: live.id,
          reason: fresh.ok ? live.reason : (fresh.reason || live.reason),
        },
      });
    } catch (e) {
      const message = '恢复前对账失败，未做任何写入：' + String(e?.message || e);
      await this.jobs.pause(JOB_KINDS.rebatch.kind, id, {
        reason: JOB_PAUSE_REASON.RECONCILE, message, cursor: cursor || {},
      });
      await this.#log(id, 'warn', 'rebatch_resume_reconcile_error', message);
      return fail(new AppError('RECONCILE_BLOCKED', message));
    }

    if (decision.action === RESUME_ACTION.BLOCK) {
      await this.jobs.pause(JOB_KINDS.rebatch.kind, id, {
        reason: JOB_PAUSE_REASON.RECONCILE, message: decision.message, cursor: cursor || {},
      });
      await this.#log(id, 'warn', 'rebatch_resume_blocked', decision.message, { verdict: decision.verdict });
      this.emit('rebatch', { accountId: id, view: this.rebatchView(id) });
      return fail(new AppError('RECONCILE_BLOCKED', decision.message, { verdict: decision.verdict }));
    }
    if (decision.action === RESUME_ACTION.STOP) {
      if (entry) {
        entry.done = true;
        entry.message = decision.message;
        this.#jobTimerClear(entry);
        if (!entry.released) {
          this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: decision.message });
          entry.released = true;
        }
      }
      await this.jobs.stop(JOB_KINDS.rebatch.kind, id, { message: decision.message });
      await this.#log(id, 'warn', 'rebatch_resume_stopped', decision.message, { verdict: decision.verdict });
      this.emit('rebatch', { accountId: id, view: this.rebatchView(id) });
      return fail(new AppError('REBATCH_DONE', decision.message, { verdict: decision.verdict }));
    }

    const claim = this.#jobClaim(id, '整批换车');
    if (claim.error) return fail(claim.error);
    try {
      const rebuilt = withRebatchPlan({
        ...(cursor || {}),
        // 计划被重建：两个游标归零，历史计数保留（进度是累计的，不该被对账清零）。
        evicted: Array.isArray(cursor && cursor.evicted) ? cursor.evicted : [],
        added: Array.isArray(cursor && cursor.added) ? cursor.added : [],
        failed: Array.isArray(cursor && cursor.failed) ? cursor.failed : [],
      }, decision.plan, { at: this.now() });
      rebuilt.cur = Array.isArray(decision.cart) ? decision.cart : (cursor && cursor.cur) || [];
      rebuilt.fixedIds = Array.isArray(cursor && cursor.fixedIds) ? cursor.fixedIds : Array.from(this.catalog.fixedIds(id));
      rebuilt.liveStreamId = decision.liveStreamId;
      rebuilt.phase = 'evict';
      const next = {
        cursor: rebuilt, client, taskId: claim.taskId, record: claim.record,
        timer: null, hasTimer: false, scheduledAt: 0, busy: false, released: false,
        paused: false, done: false, stopRequested: false, message: decision.note || '',
      };
      this.#jobTimerClear(entry);
      this.rebatches.set(id, next);
      await this.#rebatchJobSync(id, {
        status: JOB_STATUS.RUNNING, pauseReason: '', message: decision.note || '',
        cursor: rebuilt, windowBound: Boolean(JOB_KINDS.rebatch.windowBound),
      });
      await this.#log(id, decision.action === RESUME_ACTION.REBUILD ? 'warn' : 'info',
        decision.action === RESUME_ACTION.REBUILD ? 'rebatch_resume_rebuilt' : 'rebatch_resume',
        (decision.note || '整批换车已继续') + '（对账结论：' + decision.verdict + '）',
        { verdict: decision.verdict, evict: rebuilt.plan.evict.length, add: rebuilt.plan.add.length });
      this.#jobTimerSet(next, 0, () => this.rebatchTick({ accountId: id }));
      this.emit('rebatch', { accountId: id, view: this.rebatchView(id) });
      return ok(this.rebatchView(id));
    } catch (e) {
      this.#jobRelease(claim, { accountId: id, status: 'failed', error: String(e?.message || e) });
      return fail(new AppError('REBATCH_ERROR', '恢复换车失败：' + String(e?.message || e)));
    }
  }

  async stopRebatch({ accountId, reason = '用户停止换车' } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#rebatchEntry(id);
    if (!entry) {
      const view = this.jobView(JOB_KINDS.rebatch.kind, id);
      if (!view || view.status === JOB_STATUS.STOPPED) {
        return fail(new AppError('REBATCH_NOT_RUNNING', '当前没有在跑的整批换车'));
      }
      await this.jobs.stop(JOB_KINDS.rebatch.kind, id, { message: String(reason) });
      await this.#log(id, 'warn', 'rebatch_stop', '整批换车已停止：' + String(reason));
      this.emit('rebatch', { accountId: id, view: this.rebatchView(id) });
      return ok(this.jobView(JOB_KINDS.rebatch.kind, id));
    }
    entry.done = true;
    entry.stopRequested = true;
    entry.message = String(reason);
    this.#jobTimerClear(entry);
    if (!entry.released) {
      this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: String(reason) });
      entry.released = true;
    }
    const progress = rebatchProgress(entry.cursor);
    await this.jobs.stop(JOB_KINDS.rebatch.kind, id, {
      message: String(reason) + '（' + progress.text + '）',
      cursor: entry.cursor,
    });
    await this.#log(id, 'warn', 'rebatch_stop', '整批换车已停止：' + String(reason) + '；' + progress.text, {
      evicted: progress.evicted, added: progress.added, remaining: progress.remaining,
    });
    this.emit('rebatch', { accountId: id, view: this.rebatchView(id) });
    return ok(this.rebatchView(id));
  }

  /** 跑一「对」：REMOVE 一批 + 配对 ADD 一批。由定时器驱动，也允许测试逐拍驱动。 */
  async rebatchTick({ accountId } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#rebatchEntry(id);
    if (!entry) return { action: 'idle', stop: false, waitMs: 0 };
    if (entry.busy) return { action: 'busy', stop: false, waitMs: 0 };
    entry.busy = true;
    try {
      if (entry.done || entry.paused) return { action: 'idle', stop: false, waitMs: 0 };
      const out = await runRebatchStep({
        client: entry.client,
        liveStreamId: entry.cursor.liveStreamId,
        cursor: entry.cursor,
        sleep: this.explainSleep || undefined,
        isStopped: () => Boolean(entry.stopRequested),
        log: (kind, message, fields) => this.#rebatchLog(id, kind, message, fields),
      });
      entry.cursor = out.cursor;
      entry.message = out.message;
      // 上车成功要写回本地库的「首次上车」标记：这是「从未上过车」候选的唯一来源，
      // 漏写会让同一件货在下一批又被选中（反复上下车）。
      if (out.addedIds && out.addedIds.length) {
        try { await this.catalog.markCartAdded(id, out.addedIds); } catch (e) {
          this.logger?.warn?.('rebatch_mark_cart_added_failed', { error: e?.message || String(e) });
        }
      }
      // 平台报「不在架」的商品：淘汰出本地候选（清已上架标记 + 累计失败），
      // 否则下一批还会挑到它，每次都白撞一次写。
      if (out.notOnShelfIds && out.notOnShelfIds.length) {
        try { await this.catalog.markNotOnShelf(id, out.notOnShelfIds); } catch (e) {
          this.logger?.warn?.('rebatch_mark_not_on_shelf_failed', { error: e?.message || String(e) });
        }
      }

      if (entry.paused) {
        // 暂停指令已经落台账：这一拍只把游标补上，不改状态（否则会把「已暂停」覆盖成「运行中」）。
        await this.jobs.syncCursor(JOB_KINDS.rebatch.kind, id, entry.cursor, { message: entry.message });
        return { action: out.action, stop: false, waitMs: 0, message: out.message };
      }

      if (out.stop) {
        entry.done = true;
        this.#jobTimerClear(entry);
        if (!entry.released) {
          const failed = Boolean(out.stopReason);
          this.#jobRelease({ taskId: entry.taskId, record: entry.record }, {
            accountId: id, status: failed ? 'failed' : 'done', error: String(out.message || ''),
          });
          entry.released = true;
        }
        await this.jobs.stop(JOB_KINDS.rebatch.kind, id, {
          message: String(out.message || ''), cursor: entry.cursor,
        });
        await this.#log(id, out.stopReason ? 'warn' : 'info',
          out.stopReason ? 'rebatch_stopped' : 'rebatch_done', String(out.message || ''),
          { stopReason: out.stopReason, evicted: out.cursor.evicted.length, added: out.cursor.added.length });
      } else {
        await this.#rebatchJobSync(id, {
          status: JOB_STATUS.RUNNING, cursor: entry.cursor, message: entry.message,
        });
        this.#jobTimerSet(entry, out.waitMs, () => this.rebatchTick({ accountId: id }));
      }
      this.emit('rebatch', { accountId: id, view: this.rebatchView(id) });
      return out;
    } catch (e) {
      const message = '整批换车执行出错，已停止：' + String(e?.message || e);
      entry.done = true;
      this.#jobTimerClear(entry);
      this.#rebatchLog(id, 'rebatch_error', message, {});
      if (!entry.released) {
        this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'failed', error: message });
        entry.released = true;
      }
      entry.cursor = { ...entry.cursor, phase: 'stopped', stopReason: 'error', stopText: message };
      await this.jobs.stop(JOB_KINDS.rebatch.kind, id, { message, cursor: entry.cursor });
      this.emit('rebatch', { accountId: id, view: this.rebatchView(id) });
      return { action: 'stopped', stop: true, waitMs: 0, stopReason: 'error', message };
    } finally {
      entry.busy = false;
    }
  }

  // ---------- E5：备货（长驻任务） ----------
  //
  // 与 D6「自动补上架」的关系（口径照搬参考实现：开着自动更换就由它备货）：
  //   - 备货是**常驻**的：跟车与讲解一起跑，积压优先消化，再用关键词搜新品补货架；
  //   - 自动补上架是**显式启动**的：只消化积压，一条一条来；
  //   - 两者共用「加推广货架」这一个写动作，所以**同一账号同一时刻只允许一个**在跑
  //     （见 #shelfOwner）。冲突时给可读原因，不静默让两条线一起写同一条商品。
  //   - 关键词是显式参数/任务配置（不再读另一个页面的共享状态），默认取本账号关键词库的第一个。

  /** 备货用哪个关键词：显式参数 > 采集任务当前词 > 关键词库第一个 > 空（由调用方报错）。 */
  #stockKeywordOf(id, explicit) {
    const given = String(explicit ?? '').trim();
    if (given) return given;
    const col = this.#collectionEntry(id);
    if (col && col.run && col.run.keyword) return String(col.run.keyword);
    const list = this.collectionStore.listKeywords(id);
    return list.length ? String(list[0] || '').trim() : '';
  }

  async startStock({ accountId, keyword, need, intervalMs } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const existing = this.#stockEntry(id);
    if (existing && existing.status === COLLECTION_STATUS.RUNNING) {
      return fail(new AppError('STOCK_RUNNING', '该账号的备货已经在跑：先「暂停」或「停止」再重新开始'));
    }
    if (existing && existing.status === COLLECTION_STATUS.PAUSED) {
      return fail(new AppError('STOCK_RUNNING', '该账号的备货在暂停中：点「继续」接着跑，或点「停止」结束'));
    }
    // 上架职责互斥：自动补上架在跑时不让备货也去写货架（同一条会被两条线各写一次）。
    const owner = this.#shelfOwner(id);
    if (owner === SHELF_OWNER.BACKLOG) {
      return fail(new AppError('SHELF_OWNER_BUSY', shelfOwnerText(SHELF_OWNER.BACKLOG)
        + '：先暂停或停止「自动补上架」，再开始备货'));
    }
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    const kw = this.#stockKeywordOf(id, keyword);
    if (!kw) {
      return fail(new AppError('NO_KEYWORDS', '没有关键词：先在「关键词库」添加关键词，或在发起备货时填写关键词'));
    }
    const cfg = normalizeStockConfig({
      need: need === undefined ? this.stockDefaults.need : need,
      intervalMs: intervalMs === undefined ? this.stockDefaults.intervalMs : intervalMs,
      pageIntervalMs: this.stockDefaults.pageIntervalMs,
      maxPages: this.stockDefaults.maxPages,
    });
    const rows = this.catalog.listLocal(id);
    const pending = backlogBuckets(rows, { maxRetries: this.backlogMaxRetries }).pending;
    const claim = this.#jobClaim(id, '备货');
    if (claim.error) return fail(claim.error);
    try {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const cursor = emptyStockCursor({
        need: cfg.need, keyword: kw, intervalMs: cfg.intervalMs,
        pageIntervalMs: cfg.pageIntervalMs, maxPages: cfg.maxPages,
        pending, at: this.now(),
      });
      cursor.phase = 'search';
      const entry = {
        cursor, client, taskId: claim.taskId, record: claim.record,
        timer: null, hasTimer: false, scheduledAt: 0, busy: false, released: false,
        status: COLLECTION_STATUS.RUNNING, message: '', pageSize: this.stockPageSize,
      };
      this.stocks.set(id, entry);
      await this.#log(id, 'info', 'stock_start',
        '开始备货：本批 ' + cfg.need + ' 件，关键词「' + kw + '」，加货架间隔 ' + cfg.intervalMs + 'ms'
        + '（积压 ' + pending + ' 件优先消化）',
        { need: cfg.need, keyword: kw, pending, intervalMs: cfg.intervalMs });
      await this.#stockJobSync(id, {
        status: JOB_STATUS.RUNNING, pauseReason: '', message: '',
        cursor, windowBound: Boolean(JOB_KINDS.stock.windowBound),
      });
      this.#jobTimerSet(entry, 0, () => this.stockTick({ accountId: id }));
      this.emit('stock', { accountId: id, view: this.stockView(id) });
      return ok(this.stockView(id));
    } catch (e) {
      this.#jobRelease(claim, { accountId: id, status: 'failed', error: String(e?.message || e) });
      return fail(new AppError('STOCK_ERROR', '开始备货失败：' + String(e?.message || e)));
    }
  }

  async pauseStock({ accountId, reason = '用户暂停备货', reasonCode = JOB_PAUSE_REASON.USER } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#stockEntry(id);
    if (!entry) {
      const view = this.jobView(JOB_KINDS.stock.kind, id);
      if (view && view.status === JOB_STATUS.PAUSED) return ok(this.stockView(id));
      return fail(new AppError('STOCK_NOT_RUNNING', '当前没有在跑的备货'));
    }
    if (entry.status === COLLECTION_STATUS.RUNNING) entry.status = COLLECTION_STATUS.PAUSED;
    entry.message = String(reason);
    this.#jobTimerClear(entry);
    if (!entry.released) {
      this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '已暂停' });
      entry.released = true;
    }
    await this.#stockJobSync(id, {
      status: JOB_STATUS.PAUSED, pauseReason: reasonCode, message: String(reason),
      cursor: entry.cursor,
    });
    await this.#log(id, 'info', 'stock_pause', '备货已暂停：' + String(reason), { reason: reasonCode });
    this.emit('stock', { accountId: id, view: this.stockView(id) });
    return ok(this.stockView(id));
  }

  /** 继续备货：先只读对账（登录态 + 当前积压 + 关键词），对不上就按现状重建或保持暂停。 */
  async resumeStock({ accountId, keyword } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#stockEntry(id);
    if (entry && entry.status === COLLECTION_STATUS.RUNNING) {
      return fail(new AppError('STOCK_RUNNING', '该账号的备货已经在跑，不需要「继续」'));
    }
    if (entry && entry.status === COLLECTION_STATUS.STOPPED) {
      return fail(new AppError('STOCK_NOT_RUNNING', '当前备货已停止（停止是终态）：要再备请重新点「开始备货」'));
    }
    const saved = this.jobView(JOB_KINDS.stock.kind, id);
    const cursor = entry ? entry.cursor : (saved && saved.cursor);
    if (!entry && (!saved || saved.status !== JOB_STATUS.PAUSED || !cursor)) {
      return fail(new AppError('STOCK_NOT_RUNNING', '当前没有可继续的备货：先「开始备货」'));
    }
    const cookies = await this.#cookiesFor(id);
    if (!cookies) {
      await this.jobs.pause(JOB_KINDS.stock.kind, id, {
        reason: JOB_PAUSE_REASON.ACCOUNT_OFFLINE,
        message: '本机没有该账号的登录态，无法继续；请重新扫码授权',
        cursor: cursor || {},
      });
      return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    }
    const owner = this.#shelfOwner(id);
    if (owner === SHELF_OWNER.BACKLOG) {
      return fail(new AppError('SHELF_OWNER_BUSY', shelfOwnerText(SHELF_OWNER.BACKLOG)
        + '：先暂停或停止「自动补上架」，再继续备货'));
    }
    const rows = this.catalog.listLocal(id);
    const pending = backlogBuckets(rows, { maxRetries: this.backlogMaxRetries }).pending;
    const kw = this.#stockKeywordOf(id, keyword === undefined ? (cursor && cursor.keyword) : keyword);

    let decision;
    try {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const probeRes = await client.sysInfo();
      decision = planStockResume({
        cursor: cursor || {},
        platform: {
          ok: isOk(probeRes),
          reason: isOk(probeRes) ? '' : String(probeRes.error?.message || '登录态读取失败'),
          pending,
          keyword: kw,
        },
      });
    } catch (e) {
      const message = '恢复前对账失败，未做任何写入：' + String(e?.message || e);
      await this.jobs.pause(JOB_KINDS.stock.kind, id, {
        reason: JOB_PAUSE_REASON.RECONCILE, message, cursor: cursor || {},
      });
      await this.#log(id, 'warn', 'stock_resume_reconcile_error', message);
      return fail(new AppError('RECONCILE_BLOCKED', message));
    }
    if (decision.action === RESUME_ACTION.BLOCK) {
      await this.jobs.pause(JOB_KINDS.stock.kind, id, {
        reason: JOB_PAUSE_REASON.RECONCILE, message: decision.message, cursor: cursor || {},
      });
      await this.#log(id, 'warn', 'stock_resume_blocked', decision.message, { verdict: decision.verdict });
      this.emit('stock', { accountId: id, view: this.stockView(id) });
      return fail(new AppError('RECONCILE_BLOCKED', decision.message, { verdict: decision.verdict }));
    }
    if (decision.action === RESUME_ACTION.STOP) {
      await this.jobs.stop(JOB_KINDS.stock.kind, id, { message: decision.message });
      await this.#log(id, 'warn', 'stock_resume_stopped', decision.message, { verdict: decision.verdict });
      this.emit('stock', { accountId: id, view: this.stockView(id) });
      return fail(new AppError('STOCK_DONE', decision.message));
    }

    const claim = this.#jobClaim(id, '备货');
    if (claim.error) return fail(claim.error);
    try {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const nextCursor = {
        ...(cursor || {}),
        keyword: decision.keyword,
        pending,
        phase: 'search',
      };
      const next = {
        cursor: nextCursor, client, taskId: claim.taskId, record: claim.record,
        timer: null, hasTimer: false, scheduledAt: 0, busy: false, released: false,
        status: COLLECTION_STATUS.RUNNING, message: decision.note || '',
        pageSize: this.stockPageSize,
      };
      this.#jobTimerClear(entry);
      this.stocks.set(id, next);
      await this.#stockJobSync(id, {
        status: JOB_STATUS.RUNNING, pauseReason: '', message: decision.note || '',
        cursor: nextCursor, windowBound: Boolean(JOB_KINDS.stock.windowBound),
      });
      await this.#log(id, decision.action === RESUME_ACTION.REBUILD ? 'warn' : 'info',
        decision.action === RESUME_ACTION.REBUILD ? 'stock_resume_rebuilt' : 'stock_resume',
        (decision.note || '备货已继续') + '（对账结论：' + decision.verdict + '）',
        { verdict: decision.verdict, pending, keyword: decision.keyword });
      this.#jobTimerSet(next, 0, () => this.stockTick({ accountId: id }));
      this.emit('stock', { accountId: id, view: this.stockView(id) });
      return ok(this.stockView(id));
    } catch (e) {
      this.#jobRelease(claim, { accountId: id, status: 'failed', error: String(e?.message || e) });
      return fail(new AppError('STOCK_ERROR', '恢复备货失败：' + String(e?.message || e)));
    }
  }

  async stopStock({ accountId, reason = '用户停止备货' } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#stockEntry(id);
    if (!entry) {
      const view = this.jobView(JOB_KINDS.stock.kind, id);
      if (!view || view.status === JOB_STATUS.STOPPED) {
        return fail(new AppError('STOCK_NOT_RUNNING', '当前没有在跑的备货'));
      }
      await this.jobs.stop(JOB_KINDS.stock.kind, id, { message: String(reason) });
      await this.#log(id, 'warn', 'stock_stop', '备货已停止：' + String(reason));
      this.emit('stock', { accountId: id, view: this.stockView(id) });
      return ok(this.jobView(JOB_KINDS.stock.kind, id));
    }
    entry.status = COLLECTION_STATUS.STOPPED;
    entry.message = String(reason);
    this.#jobTimerClear(entry);
    if (!entry.released) {
      this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: String(reason) });
      entry.released = true;
    }
    const progress = stockProgress({ ...entry.cursor, phase: 'stopped', stopText: String(reason) });
    await this.jobs.stop(JOB_KINDS.stock.kind, id, { message: String(reason), cursor: entry.cursor });
    await this.#log(id, 'warn', 'stock_stop', '备货已停止：' + String(reason) + '；' + progress.text, {
      shelved: progress.shelved, remaining: progress.remaining,
    });
    this.emit('stock', { accountId: id, view: this.stockView(id) });
    return ok(this.stockView(id));
  }

  /** 跑一步备货：一次加货架。 */
  async stockTick({ accountId } = {}) {
    const id = String(accountId ?? '');
    const entry = this.#stockEntry(id);
    if (!entry) return { action: 'idle', stop: false, waitMs: 0 };
    if (entry.busy) return { action: 'busy', stop: false, waitMs: 0 };
    entry.busy = true;
    try {
      if (entry.status !== COLLECTION_STATUS.RUNNING) return { action: 'idle', stop: false, waitMs: 0 };
      const rows = this.catalog.listLocal(id);
      const out = await runStockStep({
        client: entry.client,
        cursor: entry.cursor,
        rows,
        minSold: MIN_SOLD_DEFAULT,
        pageSize: entry.pageSize || this.stockPageSize,
        sleep: this.collectionSleep || undefined,
        isStopped: () => entry.status !== COLLECTION_STATUS.RUNNING,
        deps: {
          applyShelf: (args) => applyShelfOne({ client: entry.client, ...args }),
          markResult: (rel, patch) => this.catalog.markShelfResult(id, rel, patch),
          ensureLocal: (item) => this.catalog.addLocal(id, item, { shelved: true, addedFrom: 'stock' }),
          localIds: Array.from(this.catalog.localIds(id)),
        },
      });
      entry.cursor = out.cursor;
      entry.message = out.message;
      entry.cursor.pending = backlogBuckets(this.catalog.listLocal(id), { maxRetries: this.backlogMaxRetries }).pending;

      if (entry.status !== COLLECTION_STATUS.RUNNING) {
        await this.jobs.syncCursor(JOB_KINDS.stock.kind, id, entry.cursor, { message: entry.message });
        return { action: out.action, stop: false, waitMs: 0, message: out.message };
      }

      if (out.stop) {
        entry.status = COLLECTION_STATUS.STOPPED;
        this.#jobTimerClear(entry);
        if (!entry.released) {
          this.#jobRelease({ taskId: entry.taskId, record: entry.record }, {
            accountId: id, status: out.stopReason ? 'failed' : 'done', error: String(out.message || ''),
          });
          entry.released = true;
        }
        await this.jobs.stop(JOB_KINDS.stock.kind, id, {
          message: String(out.message || ''), cursor: entry.cursor,
        });
        await this.#log(id, out.stopReason ? 'warn' : 'info',
          out.stopReason ? 'stock_stopped' : 'stock_done', String(out.message || ''),
          { stopReason: out.stopReason, shelved: entry.cursor.shelved });
      } else {
        await this.#stockJobSync(id, { status: JOB_STATUS.RUNNING, cursor: entry.cursor, message: entry.message });
        this.#jobTimerSet(entry, out.waitMs, () => this.stockTick({ accountId: id }));
      }
      await this.#log(id, out.action === 'failed' || out.action === 'error' || out.action === 'unknown' ? 'warn' : 'info',
        'stock_' + out.action, String(out.message || ''), {
          action: out.action, shelved: entry.cursor.shelved, need: entry.cursor.need, writes: out.writeCalls,
        });
      this.emit('stock', { accountId: id, view: this.stockView(id) });
      return out;
    } catch (e) {
      const message = '备货执行出错，已暂停：' + String(e?.message || e);
      entry.status = COLLECTION_STATUS.PAUSED;
      entry.message = message;
      this.#jobTimerClear(entry);
      if (!entry.released) {
        this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'failed', error: message });
        entry.released = true;
      }
      await this.jobs.pause(JOB_KINDS.stock.kind, id, { reason: JOB_PAUSE_REASON.USER, message, cursor: entry.cursor });
      await this.#log(id, 'error', 'stock_error_fatal', message);
      this.emit('stock', { accountId: id, view: this.stockView(id) });
      return { action: 'paused', stop: true, message, waitMs: 0 };
    } finally {
      entry.busy = false;
    }
  }

  // ---------- 生命周期 ----------

  // ================= 跟播互动（F 组） =================
  //
  // 七项能力共用一套地基：账号单例锁、自身画像、共享节流时钟的发言发送器。
  // 发评论是非幂等写，任何重试路径都不重发；结果未知只做只读回查，查不到标待人工确认。

  /** 自身画像：cookie 身份字段（强）+ 登记昵称（弱）。cookie 从磁盘读，不落日志。 */
  async #selfProfile(id) {
    const rec = this.#find(id);
    const cookies = await this.#cookiesFor(id);
    return buildSelfProfile(rec, cookies);
  }

  /** 该账号的任务客户端：优先复用监听器/场控已建立的 client，否则按登录态重建。 */
  async #followClient(id) {
    const entry = this.danmakuPollers.get(id) || this.fieldControls.get(id);
    if (entry && entry.client) return entry.client;
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return null;
    return this.clientFactory({ accountId: id, cookies, signal: undefined });
  }

  /**
   * 每账号一份发言发送器（跨自动回复/手动回复/场控共享节流时钟）。
   * send 调平台非幂等写；verify 是只读回查：拉最新评论找「自己发的同内容」。
   */
  #commentSenderFor(id) {
    let sender = this.commentSenders.get(id);
    if (sender) return sender;
    sender = createCommentSender({
      send: async ({ liveId, content }) => {
        const client = await this.#followClient(id);
        if (!client) return appError(ERROR_CODES.NO_COOKIES, '该账号本机没有登录态，无法发评论');
        const r = await client.commentPublish({ liveStreamId: liveId, commentContent: content });
        if (isOk(r) && Number(r.value && r.value.result) !== 1) {
          return appError(ERROR_CODES.PLATFORM_ERROR, businessMessage(r.value) || '平台拒绝发言');
        }
        return r;
      },
      verify: async ({ liveId, content }) => {
        const client = await this.#followClient(id);
        if (!client) return false;
        const r = await client.fetchLatestComments({ liveStreamId: liveId });
        if (!isOk(r)) return false;
        const profile = await this.#selfProfile(id);
        const body = String(content || '').replace(/^@\S+\s/, '');
        return r.value.some((c) => isSelfMessage(c, profile)
          && String(c && c.commentContent || '').includes(body));
      },
      now: this.now,
      sleep: this.followSleep || undefined,
    });
    this.commentSenders.set(id, sender);
    return sender;
  }

  // ---------- F6：关键词回复库（落盘、去重、重启保留） ----------

  listKeywordReplies({ accountId } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    return ok(this.replyStore.listKeywordReplies(id));
  }

  async addKeywordReply({ accountId, keyword = '', replyContent = '' } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const out = await this.replyStore.addKeywordReply(id, keyword, replyContent);
    if (out.reason === 'empty') return fail(new AppError('BAD_REQUEST', '关键词和回复内容都不能为空'));
    await this.#log(id, out.exists ? 'info' : 'info', 'reply_kw_add',
      out.exists ? '关键词「' + String(keyword) + '」已存在，未重复入库'
        : '关键词回复已新增：' + String(keyword));
    this.emit('reply', { accountId: id, kind: 'keywords' });
    return ok({ ...out, keywords: this.replyStore.listKeywordReplies(id) });
  }

  async importKeywordReplies({ accountId, text = '' } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const { parseReplyImportLines } = await import('./reply.mjs');
    const parsed = parseReplyImportLines(text);
    if (!parsed.pairs.length) {
      return fail(new AppError('BAD_REQUEST',
        '没有可导入的行（格式：关键词<Tab>回复；每行一条）' + (parsed.badLines.length ? '，格式错误 ' + parsed.badLines.length + ' 行' : '')));
    }
    const out = await this.replyStore.importKeywordReplies(id, parsed.pairs);
    await this.#log(id, 'info', 'reply_kw_import',
      '批量导入关键词：新增 ' + out.added + '，库内重复 ' + out.exists + '，输入内重复 ' + out.dups
      + (parsed.badLines.length ? '，格式错误 ' + parsed.badLines.length + ' 行' : ''));
    this.emit('reply', { accountId: id, kind: 'keywords' });
    return ok({ ...out, badLines: parsed.badLines, keywords: this.replyStore.listKeywordReplies(id) });
  }

  async updateKeywordReply({ accountId, id: kwId = '', replyContent, enabled } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const patch = {};
    if (replyContent !== undefined) patch.replyContent = replyContent;
    if (enabled !== undefined) patch.enabled = enabled;
    const okUpdate = await this.replyStore.updateKeywordReply(id, kwId, patch);
    if (!okUpdate) return fail(new AppError('KEYWORD_NOT_FOUND', '关键词规则不存在（可能已被删除）'));
    this.emit('reply', { accountId: id, kind: 'keywords' });
    return ok({ keywords: this.replyStore.listKeywordReplies(id) });
  }

  async deleteKeywordReply({ accountId, id: kwId = '' } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const removed = await this.replyStore.deleteKeywordReply(id, kwId);
    if (!removed) return fail(new AppError('KEYWORD_NOT_FOUND', '关键词规则不存在（可能已被删除）'));
    this.emit('reply', { accountId: id, kind: 'keywords' });
    return ok({ keywords: this.replyStore.listKeywordReplies(id) });
  }

  async toggleKeywordReply({ accountId, id: kwId = '', enabled = true } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const toggled = await this.replyStore.toggleKeywordReply(id, kwId, enabled);
    if (!toggled) return fail(new AppError('KEYWORD_NOT_FOUND', '关键词规则不存在（可能已被删除）'));
    this.emit('reply', { accountId: id, kind: 'keywords' });
    return ok({ keywords: this.replyStore.listKeywordReplies(id) });
  }

  // ---------- F4 文案：定时场控的文案表（落盘、按位置 diff） ----------

  listFieldMsgs({ accountId } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    return ok(this.replyStore.listFieldMsgs(id));
  }

  async saveFieldMsgs({ accountId, text = '' } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const msgs = await this.replyStore.saveFieldMsgs(id, text);
    await this.#log(id, 'info', 'field_msgs_save', '场控文案已保存：' + msgs.filter((m) => Number(m.enabled) === 1).length + ' 条');
    this.emit('reply', { accountId: id, kind: 'fieldMsgs' });
    return ok({ fieldMsgs: msgs });
  }

  // ---------- F3：手动 @ 回复 ----------

  /**
   * 手动回复：校验手填 ID/内容、拼 @前缀、走共享发送器（非幂等，不重发）。
   * 选中弹幕不存在时给可读提示，不静默失败。
   */
  async sendManualReply({ accountId, commentId = '', content = '' } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const cid = String(commentId || '').trim();
    const body = String(content || '').trim();
    if (!cid) return fail(new AppError('BAD_REQUEST', '请先在弹幕列表选中一条弹幕'));
    if (!body) return fail(new AppError('BAD_REQUEST', '回复内容不能为空'));
    const entry = this.danmakuPollers.get(id);
    const selected = entry && entry.lastComments
      ? entry.lastComments.find((c) => String(c && c.commentId) === cid) : null;
    if (!selected) {
      return fail(new AppError('DANMAKU_NOT_FOUND', '这条弹幕已不在最近列表中，请重新选中后再回复'));
    }
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    const client = await this.#followClient(id);
    if (!client) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    const live = await this.#ensureLiveId(id, client);
    if (!live.id) return fail(new AppError('NO_LIVE_STREAM', live.reason || '没有读到当前直播间，无法回复'));
    const user = resolveMentionUser(selected);
    const sentContent = buildMentionedReply(user, body);
    const sender = this.#commentSenderFor(id);
    const out = await sender.send({ liveId: live.id, content: sentContent });
    const classified = classifyManualReplyFailure(out.message || '');
    await this.#log(id, out.state === 'sent' ? 'info' : 'warn', 'manual_reply',
      '手动回复 ' + (out.state === 'sent' ? '成功' : out.state === 'needs_confirm' ? '结果未知待人工确认' : '失败')
      + '（commentId=' + cid + '，@' + user + '）：' + String(out.message || ''));
    return ok({ ...out, commentId: cid, mention: user, classified, content: sentContent });
  }

  // ---------- F7：手填直播间 ID 校验（避免监听错场） ----------

  /**
   * 校验手填的直播间 ID：格式非法给可读提示；合法则以「手填值优先、探测兜底」
   * 落这一场的 liveSessions（不落盘，跨场即失效）。ID 必须是十进制数字串。
   */
  async ensureLiveId({ accountId, liveId = '' } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const hint = String(liveId || '').trim();
    if (hint && !/^\d+$/.test(hint)) {
      return fail(new AppError('BAD_LIVE_ID', '直播间 ID 必须是纯数字（不含字母、空格或符号），请检查后重试'));
    }
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    return this.runExclusive(id, { label: '校验直播间 ID' }, async () => {
      const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
      const probe = await detectLiveStreamId(client);
      const finalId = hint || probe.id;
      if (!finalId) {
        this.liveSessions.delete(id);
        return fail(new AppError('NO_LIVE_STREAM', probe.reason || '没有读到当前直播间，请先开播或点「探测直播间」'));
      }
      this.liveSessions.set(id, { id: String(finalId), at: this.now(), manual: Boolean(hint) });
      await this.#log(id, 'info', 'live_id_ensure',
        (hint ? '手填直播间 ID 已校验通过：' : '探测到直播间：') + maskLiveStreamId(finalId));
      return ok({ ...this.#liveView(id), manual: Boolean(hint) });
    });
  }

  // ---------- F1/F2/F5：弹幕监听（长驻任务，接公共层四态） ----------

  #followAcquire(accountId, label) {
    const id = String(accountId);
    const taskId = 'f' + (++this.seq) + '-' + this.now();
    const got = this.locks.acquire(id, { label, taskId });
    if (isOk(got) === false) return { taskId: null, record: null, error: got.error };
    const record = {
      id: taskId, accountId: id, account: maskAccountLabel(id), label: String(label),
      status: 'running', startedAt: this.now(), endedAt: 0, error: '',
    };
    this.state.tasks.push(record);
    if (this.state.tasks.length > MAX_TASKS) this.state.tasks = this.state.tasks.slice(-MAX_TASKS);
    void this.#persist();
    this.emit('tasks', this.snapshot().tasks);
    return { taskId, record, error: null };
  }

  #followRelease(claim, { accountId, status = 'done', error = '' } = {}) {
    if (!claim || !claim.taskId) return false;
    const released = this.locks.release(String(accountId ?? claim.record?.accountId ?? ''), claim.taskId);
    if (claim.record) {
      claim.record.status = status;
      claim.record.error = String(error || '').slice(0, 200);
      claim.record.endedAt = this.now();
      void this.#persist();
      this.emit('tasks', this.snapshot().tasks);
    }
    return released;
  }

  danmakuView(accountId) {
    const id = String(accountId ?? '');
    const entry = this.danmakuPollers.get(id);
    const rec = this.jobs.view(JOB_KINDS.danmaku.kind, id);
    if (!entry && !rec) return null;
    const base = rec || {};
    return {
      kind: JOB_KINDS.danmaku.kind,
      accountId: id,
      status: base.status || (entry && entry.poller && entry.poller.stopped ? 'paused' : 'idle'),
      statusText: base.statusText || '',
      running: Boolean(base.running),
      paused: Boolean(base.paused),
      pauseReason: String(base.pauseReason || ''),
      pauseReasonText: String(base.pauseReasonText || ''),
      resumeHint: String(base.resumeHint || ''),
      seenCount: entry ? entry.poller.seenSize : 0,
      streak: entry ? entry.poller.streak : 0,
      newCount: entry ? entry.newCount : 0,
      selfSkipped: entry ? entry.selfSkipped : 0,
      autoReplies: entry ? entry.autoReplies.slice(-20) : [],
      lastComments: entry ? entry.lastComments.slice(-30) : [],
      liveStreamIdMasked: base.cursor && base.cursor.liveStreamId
        ? maskLiveStreamId(base.cursor.liveStreamId) : '—',
      message: String(base.message || ''),
    };
  }

  async startDanmaku({ accountId, pollIntervalMs = undefined } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const existing = this.danmakuPollers.get(id);
    if (existing && existing.running) {
      return fail(new AppError('DANMAKU_RUNNING', '该账号的弹幕监听已在运行：先停止再重新开始'));
    }
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
    const live = await this.#ensureLiveId(id, client);
    if (!live.id) return fail(new AppError('NO_LIVE_STREAM', live.reason || '没有读到当前直播间，请先开播并点「探测直播间」'));
    const profile = await this.#selfProfile(id);
    const claim = this.#followAcquire(id, '弹幕监听');
    if (claim.error) return fail(claim.error);
    try {
      const job = createJob({ kind: JOB_KINDS.danmaku.kind, accountId: id, now: this.now });
      job.start();
      job.setCursor({ liveStreamId: live.id, seenCount: 0, streak: 0, selfSkipped: 0, newCount: 0 });
      const entry = {
        job, client, taskId: claim.taskId, record: claim.record, released: false,
        running: true, poller: null, newCount: 0, selfSkipped: 0, liveId: live.id,
        lastComments: [], autoReplies: [], timer: null, hasTimer: false,
      };
      const sender = this.#commentSenderFor(id);
      const poller = createDanmakuPoller({
        liveId: live.id, accountId: id, profile,
        getKeywords: () => this.replyStore.listKeywordReplies(id).filter((r) => Number(r.enabled) === 1),
        emitDanmaku: (c) => {
          entry.lastComments.push(c);
          if (entry.lastComments.length > 200) entry.lastComments.shift();
          this.emit('danmaku', { accountId: id, kind: 'comment', comment: c });
        },
        emitAutoReply: (e) => {
          entry.autoReplies.push(e);
          if (entry.autoReplies.length > 100) entry.autoReplies.shift();
          this.emit('danmaku', { accountId: id, kind: 'autoReply', ...e });
        },
        emitLog: (m) => { void this.#log(id, 'info', 'danmaku', String(m)); },
        emitError: (m) => { void this.#log(id, 'warn', 'danmaku_error', String(m)); },
        emitLiveStopped: (m) => {
          void this.pauseDanmaku({ accountId: id, reason: String(m), reasonCode: JOB_PAUSE_REASON.RECONCILE });
        },
        sendReply: async (p) => sender.send({ liveId: p.liveId, content: p.content }),
        now: this.now, sleep: this.followSleep || undefined,
        ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
      });
      entry.poller = poller;
      this.danmakuPollers.set(id, entry);
      await this.jobs.upsert({
        kind: JOB_KINDS.danmaku.kind, accountId: id, status: JOB_STATUS.RUNNING,
        windowBound: true, cursor: { liveStreamId: live.id, seenCount: 0, streak: 0, selfSkipped: 0, newCount: 0 },
      });
      // 每轮拉取作为一拍：用定时器串起来，停止/暂停时确切摘掉，不留后台请求。
      const fetchOnce = async () => {
        if (!entry.running || poller.stopped) return;
        let comments = null;
        let lastErr = null;
        for (let attempt = 0; attempt <= 2; attempt += 1) {
          try {
            const r = await client.fetchLatestComments({ liveStreamId: live.id });
            if (!isOk(r)) { lastErr = r.error?.message || '拉取失败'; break; }
            comments = r.value;
            break;
          } catch (e) { lastErr = String(e?.message || e); }
        }
        if (!entry.running || poller.stopped) return;
        const out = await poller.processComments(comments === null ? [] : comments, null);
        entry.newCount = poller.seenSize;
        entry.selfSkipped = 0;
        if (out.newCount) await this.#log(id, 'info', 'danmaku_new', '新增 ' + out.newCount + ' 条弹幕');
        if (comments === null) await this.#log(id, 'warn', 'danmaku_error', '弹幕拉取失败：' + lastErr);
        try {
          await this.jobs.syncCursor(JOB_KINDS.danmaku.kind, id, {
            liveStreamId: live.id, seenCount: poller.seenSize, streak: poller.streak,
            selfSkipped: out.selfSkipped, newCount: entry.newCount,
          });
        } catch { /* 台账写入失败不阻断监听 */ }
        if (out.shouldStop) {
          await this.pauseDanmaku({ accountId: id, reason: '直播间持续无弹幕或接口异常，可能已下播', reasonCode: JOB_PAUSE_REASON.RECONCILE });
          return;
        }
        if (entry.running && !poller.stopped) this.#followSchedule(entry, fetchOnce, 3000);
      };
      this.#followSchedule(entry, fetchOnce, 0);
      await this.#log(id, 'info', 'danmaku_start', '弹幕监听已启动（直播间 ' + maskLiveStreamId(live.id) + '）');
      this.emit('danmaku', { accountId: id, view: this.danmakuView(id) });
      return ok(this.danmakuView(id));
    } catch (e) {
      this.#followRelease(claim, { accountId: id, status: 'failed', error: String(e?.message || e) });
      return fail(new AppError('DANMAKU_ERROR', '启动弹幕监听失败：' + String(e?.message || e)));
    }
  }

  #followSchedule(entry, tick, waitMs) {
    if (!entry || !entry.running) return false;
    this.#jobTimerClear(entry);
    const delay = Math.max(0, Number(waitMs) || 0);
    const handle = this.rotationTimers.setTimeout(() => {
      entry.timer = null;
      entry.hasTimer = false;
      return tick().catch(() => {});
    }, delay);
    try { handle?.unref?.(); } catch {}
    entry.timer = handle ?? null;
    entry.hasTimer = true;
    return true;
  }

  async pauseDanmaku({ accountId, reason = '用户暂停', reasonCode = JOB_PAUSE_REASON.USER } = {}) {
    const id = String(accountId ?? '');
    const entry = this.danmakuPollers.get(id);
    if (!entry) {
      const view = this.jobView(JOB_KINDS.danmaku.kind, id);
      if (view && view.status === JOB_STATUS.PAUSED) return ok(view);
      return fail(new AppError('DANMAKU_NOT_RUNNING', '当前没有在跑的弹幕监听'));
    }
    entry.running = false;
    if (entry.poller) entry.poller.stop();
    this.#jobTimerClear(entry);
    entry.job.pause({ reason: reasonCode, message: String(reason) });
    if (!entry.released) {
      this.#followRelease({ taskId: entry.taskId, record: entry.record }, { status: 'done', error: '已暂停' });
      entry.released = true;
    }
    await this.jobs.pause(JOB_KINDS.danmaku.kind, id, {
      reason: reasonCode, message: String(reason), cursor: entry.job.cursor,
    });
    await this.#log(id, 'info', 'danmaku_pause', '弹幕监听已暂停：' + String(reason), { reason: reasonCode });
    this.emit('danmaku', { accountId: id, view: this.danmakuView(id) });
    return ok(this.danmakuView(id));
  }

  async resumeDanmaku({ accountId } = {}) {
    const id = String(accountId ?? '');
    const view = this.jobView(JOB_KINDS.danmaku.kind, id);
    if (!view || view.status !== JOB_STATUS.PAUSED) {
      return fail(new AppError('DANMAKU_NOT_PAUSED', '当前没有暂停中的弹幕监听，不能继续'));
    }
    const entry = this.danmakuPollers.get(id);
    if (entry) { entry.running = false; if (entry.poller) entry.poller.stop(); this.#jobTimerClear(entry); this.danmakuPollers.delete(id); }
    return this.startDanmaku({ accountId: id });
  }

  async stopDanmaku({ accountId, reason = '用户停止' } = {}) {
    const id = String(accountId ?? '');
    const entry = this.danmakuPollers.get(id);
    if (!entry) return fail(new AppError('DANMAKU_NOT_RUNNING', '当前没有在跑的弹幕监听'));
    entry.running = false;
    if (entry.poller) entry.poller.stop();
    this.#jobTimerClear(entry);
    entry.job.stop({ message: String(reason) });
    if (!entry.released) {
      this.#followRelease({ taskId: entry.taskId, record: entry.record }, { status: 'done', error: String(reason) });
      entry.released = true;
    }
    await this.jobs.stop(JOB_KINDS.danmaku.kind, id, { message: String(reason), cursor: entry.job.cursor });
    this.danmakuPollers.delete(id);
    await this.#log(id, 'info', 'danmaku_stop', '弹幕监听已停止：' + String(reason));
    this.emit('danmaku', { accountId: id, view: this.danmakuView(id) });
    return ok(this.danmakuView(id));
  }

  // ---------- F4：定时场控（长驻任务，接公共层四态） ----------

  fieldControlView(accountId) {
    const id = String(accountId ?? '');
    const entry = this.fieldControls.get(id);
    const rec = this.jobs.view(JOB_KINDS.field_control.kind, id);
    if (!entry && !rec) return null;
    if (entry && entry.ctrl) {
      const v = entry.ctrl.view();
      return { ...v, accountId: id, intervalMs: entry.intervalMs,
        newMessages: this.replyStore.listFieldMsgs(id).filter((m) => Number(m.enabled) === 1).length };
    }
    const base = rec || {};
    const c = base.cursor || {};
    return {
      kind: JOB_KINDS.field_control.kind, accountId: id,
      status: base.status || 'idle', statusText: base.statusText || '',
      running: Boolean(base.running), paused: Boolean(base.paused),
      pauseReason: String(base.pauseReason || ''), pauseReasonText: String(base.pauseReasonText || ''),
      resumeHint: String(base.resumeHint || ''), message: String(base.message || ''),
      idx: Number(c.idx) || 0, round: Number(c.round) || 0,
      sent: Number(c.sent) || 0, failed: Number(c.failed) || 0,
      lastState: String(c.lastState || ''), totalMsgs: 0,
      liveStreamIdMasked: c.liveStreamId ? maskLiveStreamId(c.liveStreamId) : '—',
    };
  }

  async startFieldControl({ accountId, intervalMs = undefined } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    // 先校验再动任何状态：非法值不许悄悄夹到边界后照跑。
    const interval = normalizeFieldIntervalMs(intervalMs);
    if (!interval.ok) return fail(new AppError('BAD_REQUEST', interval.error, { field: 'intervalMs' }));
    const effectiveMs = interval.value;
    const existing = this.fieldControls.get(id);
    if (existing && existing.running) {
      return fail(new AppError('FIELD_CONTROL_RUNNING', '该账号的定时场控已在运行：先停止再重新开始'));
    }
    const msgs = this.replyStore.listFieldMsgs(id).filter((m) => Number(m.enabled) === 1 && String(m.content || '').trim());
    if (!msgs.length) {
      return fail(new AppError('NO_FIELD_MSGS', '没有启用场控文案，请先在「场控文案」里添加并保存至少一条'));
    }
    const cookies = await this.#cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    const client = this.clientFactory({ accountId: id, cookies, signal: undefined });
    const live = await this.#ensureLiveId(id, client);
    if (!live.id) return fail(new AppError('NO_LIVE_STREAM', live.reason || '没有读到当前直播间，请先开播并点「探测直播间」'));
    // 恢复优先用台账游标（暂停时记下的 idx/round），让「从上次位置继续」成立。
    const prior = this.jobs.view(JOB_KINDS.field_control.kind, id);
    const resumeCursor = prior && prior.status === JOB_STATUS.PAUSED ? prior.cursor : null;
    const claim = this.#followAcquire(id, '定时场控');
    if (claim.error) return fail(claim.error);
    try {
      const job = createJob({ kind: JOB_KINDS.field_control.kind, accountId: id, now: this.now });
      job.start();
      job.setCursor({
        idx: Number(resumeCursor && resumeCursor.idx) || 0,
        round: Number(resumeCursor && resumeCursor.round) || 0,
        sent: Number(resumeCursor && resumeCursor.sent) || 0,
        failed: Number(resumeCursor && resumeCursor.failed) || 0,
        lastState: '', liveStreamId: live.id, msgs: msgs.map((m) => m.content), intervalMs: effectiveMs,
      });
      const sender = this.#commentSenderFor(id);
      const ctrl = createFieldController({
        liveId: live.id, accountId: id, job,
        getMsgs: () => this.replyStore.listFieldMsgs(id),
        send: async (p) => sender.send({ liveId: p.liveId, content: p.content }),
        onWarn: (m) => { void this.#log(id, 'warn', 'field_warn', String(m)); },
        onLog: (m) => { void this.#log(id, 'info', 'field_log', String(m)); },
        onSent: (e) => { this.emit('fieldControl', { accountId: id, kind: 'sent', ...e }); },
        now: this.now, sleep: this.followSleep || undefined, intervalMs: effectiveMs,
      });
      // 把台账恢复的 cursor 灌回 controller（它有自己独立的 cursor 副本）。
      if (resumeCursor) ctrl.restoreCursor(resumeCursor);
      const entry = {
        job, ctrl, client, taskId: claim.taskId, record: claim.record, released: false,
        running: true, timer: null, hasTimer: false, intervalMs: effectiveMs,
      };
      this.fieldControls.set(id, entry);
      await this.jobs.upsert({
        kind: JOB_KINDS.field_control.kind, accountId: id, status: JOB_STATUS.RUNNING,
        windowBound: true, cursor: job.cursor,
      });
      const loop = async () => {
        if (!entry.running) return;
        await ctrl.tick();
        try { await this.jobs.syncCursor(JOB_KINDS.field_control.kind, id, ctrl.cursor); } catch {}
        if (entry.running) this.#followSchedule(entry, loop, entry.intervalMs);
      };
      this.#followSchedule(entry, loop, 0);
      await this.#log(id, 'info', 'field_control_start', '定时场控已启动（直播间 ' + maskLiveStreamId(live.id)
        + '，' + msgs.length + ' 条文案，间隔 ' + Math.round(effectiveMs / 1000) + ' 秒）',
        { intervalMs: effectiveMs });
      this.emit('fieldControl', { accountId: id, view: this.fieldControlView(id) });
      return ok(this.fieldControlView(id));
    } catch (e) {
      this.#followRelease(claim, { accountId: id, status: 'failed', error: String(e?.message || e) });
      return fail(new AppError('FIELD_CONTROL_ERROR', '启动定时场控失败：' + String(e?.message || e)));
    }
  }

  async pauseFieldControl({ accountId, reason = '用户暂停', reasonCode = JOB_PAUSE_REASON.USER } = {}) {
    const id = String(accountId ?? '');
    const entry = this.fieldControls.get(id);
    if (!entry) {
      const view = this.jobView(JOB_KINDS.field_control.kind, id);
      if (view && view.status === JOB_STATUS.PAUSED) return ok(view);
      return fail(new AppError('FIELD_CONTROL_NOT_RUNNING', '当前没有在跑的定时场控'));
    }
    entry.running = false;
    this.#jobTimerClear(entry);
    entry.job.pause({ reason: reasonCode, message: String(reason) });
    if (!entry.released) {
      this.#followRelease({ taskId: entry.taskId, record: entry.record }, { status: 'done', error: '已暂停' });
      entry.released = true;
    }
    await this.jobs.pause(JOB_KINDS.field_control.kind, id, {
      reason: reasonCode, message: String(reason), cursor: entry.ctrl.cursor,
    });
    await this.#log(id, 'info', 'field_control_pause', '定时场控已暂停：' + String(reason), { reason: reasonCode });
    this.emit('fieldControl', { accountId: id, view: this.fieldControlView(id) });
    return ok(this.fieldControlView(id));
  }

  async resumeFieldControl({ accountId } = {}) {
    const id = String(accountId ?? '');
    const view = this.jobView(JOB_KINDS.field_control.kind, id);
    if (!view || view.status !== JOB_STATUS.PAUSED) {
      return fail(new AppError('FIELD_CONTROL_NOT_PAUSED', '当前没有暂停中的定时场控，不能继续'));
    }
    const entry = this.fieldControls.get(id);
    if (entry) { entry.running = false; this.#jobTimerClear(entry); this.fieldControls.delete(id); }
    return this.startFieldControl({ accountId: id });
  }

  async stopFieldControl({ accountId, reason = '用户停止' } = {}) {
    const id = String(accountId ?? '');
    const entry = this.fieldControls.get(id);
    if (!entry) return fail(new AppError('FIELD_CONTROL_NOT_RUNNING', '当前没有在跑的定时场控'));
    entry.running = false;
    this.#jobTimerClear(entry);
    entry.job.stop({ message: String(reason) });
    if (!entry.released) {
      this.#followRelease({ taskId: entry.taskId, record: entry.record }, { status: 'done', error: String(reason) });
      entry.released = true;
    }
    await this.jobs.stop(JOB_KINDS.field_control.kind, id, { message: String(reason), cursor: entry.ctrl.cursor });
    this.fieldControls.delete(id);
    await this.#log(id, 'info', 'field_control_stop', '定时场控已停止：' + String(reason));
    this.emit('fieldControl', { accountId: id, view: this.fieldControlView(id) });
    return ok(this.fieldControlView(id));
  }

  /** 单拍驱动（测试/手动推进用）：只在运行中发一条。 */
  async fieldControlTick({ accountId } = {}) {
    const { id, error } = this.#requireAccount(accountId);
    if (error) return fail(error);
    const entry = this.fieldControls.get(id);
    if (!entry) return fail(new AppError('FIELD_CONTROL_NOT_RUNNING', '当前没有在跑的定时场控'));
    const out = await entry.ctrl.tick();
    try { await this.jobs.syncCursor(JOB_KINDS.field_control.kind, id, entry.ctrl.cursor); } catch {}
    this.emit('fieldControl', { accountId: id, view: this.fieldControlView(id) });
    return ok({ ...out, view: this.fieldControlView(id) });
  }

  async dispose() {
    try { await this.backendOpener.dispose(); } catch {}
    try { this.authorizer.cancel(); } catch {}
    // 定时器必须在退出前摘掉：否则进程被 dispose 之后还会有一拍在后台发讲解请求。
    for (const [id, entry] of this.rotations) {
      this.#rotationUnschedule(entry);
      entry.rotation.stop(STOP_REASON.MANUAL, '服务已停止');
      if (!entry.released) {
        this.#rotationRelease({ taskId: entry.taskId, record: entry.record }, {
          accountId: id, status: 'done', error: '服务已停止',
        });
        entry.released = true;
      }
      // 退出时写成「已暂停（进程退出）」而不是「运行中」：这是界面重开时看到的事实，
      // 也是唯一能让用户判断「要不要接着跑」的信息。停止（终态）会丢掉这个选择。
      try {
        await this.jobs.pause(JOB_KINDS.rotation.kind, id, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），任务已暂停；重新打开后可从断点继续',
          cursor: entry.rotation.cursor(),
        });
      } catch (e) {
        this.logger?.warn?.('job_pause_on_dispose_failed', { error: e?.message || String(e) });
      }
    }
    this.rotations.clear();

    // 采集与补上架：同样先摘定时器再落「已暂停（进程退出）」。
    // 顺序不能反：先写台账再摘定时器，进程恰好在中间退出就会留下一拍没摘掉的请求。
    for (const [id, entry] of this.collections) {
      this.#jobTimerClear(entry);
      entry.run.stop(COLLECTION_STOP.MANUAL, '服务已停止');
      if (!entry.released) {
        this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await this.jobs.pause(JOB_KINDS.collection.kind, id, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），自动采集已暂停；重新打开后可从断点继续',
          cursor: { ...entry.run.cursor(), preset: entry.meta.preset, hours: entry.meta.hours },
        });
      } catch (e) {
        this.logger?.warn?.('job_pause_on_dispose_failed', { error: e?.message || String(e) });
      }
    }
    this.collections.clear();

    for (const [id, entry] of this.backlogs) {
      this.#jobTimerClear(entry);
      entry.status = COLLECTION_STATUS.PAUSED;
      if (!entry.released) {
        this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await this.jobs.pause(JOB_KINDS.backlog.kind, id, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），自动补上架已暂停；重新打开后可从断点继续',
        });
      } catch (e) {
        this.logger?.warn?.('job_pause_on_dispose_failed', { error: e?.message || String(e) });
      }
    }
    this.backlogs.clear();

    // 换车与备货：同样先摘定时器再落「已暂停（进程退出）」。
    // 换车的游标里带着「已下几件 / 已上几件」，暂停时必须原样留下来 ——
    // 那是用户重开界面后判断「要不要继续」的唯一依据。
    for (const [id, entry] of this.rebatches) {
      this.#jobTimerClear(entry);
      entry.done = true;
      if (!entry.released) {
        this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await this.jobs.pause(JOB_KINDS.rebatch.kind, id, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），整批换车已暂停；重新打开后可先对账再继续',
          cursor: entry.cursor,
        });
      } catch (e) {
        this.logger?.warn?.('job_pause_on_dispose_failed', { error: e?.message || String(e) });
      }
    }
    this.rebatches.clear();

    for (const [id, entry] of this.stocks) {
      this.#jobTimerClear(entry);
      entry.status = COLLECTION_STATUS.PAUSED;
      if (!entry.released) {
        this.#jobRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await this.jobs.pause(JOB_KINDS.stock.kind, id, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），备货已暂停；重新打开后可先对账再继续',
          cursor: entry.cursor,
        });
      } catch (e) {
        this.logger?.warn?.('job_pause_on_dispose_failed', { error: e?.message || String(e) });
      }
    }
    this.stocks.clear();

    // 跟播：弹幕监听与场控先摘定时器/停轮询，再落「已暂停（进程退出）」。
    for (const [id, entry] of this.danmakuPollers) {
      entry.running = false;
      if (entry.poller) entry.poller.stop();
      this.#jobTimerClear(entry);
      if (!entry.released) {
        this.#followRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await this.jobs.pause(JOB_KINDS.danmaku.kind, id, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），弹幕监听已暂停；重新打开后可从断点继续',
          cursor: { liveStreamId: String(entry.liveId || ''), seenCount: entry.newCount, streak: entry.poller ? entry.poller.streak : 0 },
        });
      } catch (e2) { this.logger?.warn?.('job_pause_on_dispose_failed', { error: e2?.message || String(e2) }); }
    }
    this.danmakuPollers.clear();

    for (const [id, entry] of this.fieldControls) {
      entry.running = false;
      this.#jobTimerClear(entry);
      if (!entry.released) {
        this.#followRelease({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await this.jobs.pause(JOB_KINDS.field_control.kind, id, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），定时场控已暂停；重新打开后可从断点继续',
          cursor: entry.ctrl.cursor,
        });
      } catch (e2) { this.logger?.warn?.('job_pause_on_dispose_failed', { error: e2?.message || String(e2) }); }
    }
    this.fieldControls.clear();
    this.commentSenders.clear();

    // 兜底：台账里任何仍是 running 的记录（例如没有内存对象的种类）都收口成暂停，
    // 保证进程退出后不存在「幽灵运行态」。
    for (const rec of this.jobs.list()) {
      if (rec.status !== JOB_STATUS.RUNNING) continue;
      try {
        await this.jobs.pause(rec.kind, rec.accountId, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），任务已暂停；重新打开后可从断点继续',
        });
      } catch (e) {
        this.logger?.warn?.('job_pause_on_dispose_failed', { error: e?.message || String(e) });
      }
    }
    for (const [, set] of this.aborts) for (const stop of set) { try { stop(); } catch {} }
    this.aborts.clear();
    this.#unregisterNotifier?.();
    try { await this.persistQueue; } catch {}
  }
}
