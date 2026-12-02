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
import { buildSelfProfile, isSelfMessage } from './reply.mjs';
import { createCommentSender } from './comment-service.mjs';
import { FIELD_CONTROL_DEFAULTS } from './field-control.mjs';
import { createClock } from './ports/clock.mjs';
import { createEvents } from './ports/events.mjs';
import { createJobsRuntime } from './jobs-runtime.mjs';
import { createCatalogService } from './services/catalog.mjs';
import { createCartService } from './services/cart.mjs';
import { createRotationService } from './services/rotation.mjs';
import { createCollectionService } from './services/collection.mjs';
import { createBacklogService } from './services/backlog.mjs';
import { createRebatchService } from './services/rebatch.mjs';
import { createStockService } from './services/stock.mjs';
import { createFollowService } from './services/follow.mjs';
import { createDanmakuService } from './services/danmaku.mjs';
import { createLogsService } from './services/logs.mjs';
import { createAccountsService, defaultState as accountsDefaultState } from './services/accounts.mjs';

export const defaultState = accountsDefaultState;

const MAX_TASKS = 60;

/** 逐条验证导入时每条之间的等待（毫秒）：平台对高频搜索有风控，宁可慢一点。 */
export const IMPORT_THROTTLE_MS = 1000;

export class LiveAssistantDomain {
  #unregisterNotifier = null;
  #accountsService = null;
  #catalogService = null;
  #cartService = null;
  #rotationService = null;
  #collectionService = null;
  #backlogService = null;
  #rebatchService = null;
  #stockService = null;
  #followService = null;
  #danmakuService = null;
  #logsService = null;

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

    // 共享基座：占位/定时器/游标/暂停原因的唯一收口点。业务差异以钩子注入，
    // 基座只守两条不变量（同账号单长驻任务、暂停原因与游标一起落盘）。
    this.clock = createClock({ now, timers: rotationTimers });
    this.events = createEvents({ emit });
    this.jobsRuntime = createJobsRuntime({
      clock: this.clock,
      events: this.events,
      locks: this.locks,
      getState: () => this.state,
      jobs: this.jobs,
      persist: () => { void this.#persist(); },
      snapshotTasks: () => this.snapshot().tasks,
      maskAccount: maskAccountLabel,
      maxTasks: MAX_TASKS,
      resolveEntry: {
        [JOB_KINDS.rotation.kind]: (id) => this.#rotationEntry(id),
        [JOB_KINDS.collection.kind]: (id) => this.#collectionEntry(id),
        [JOB_KINDS.backlog.kind]: (id) => this.#backlogEntry(id),
        [JOB_KINDS.rebatch.kind]: (id) => this.#rebatchEntry(id),
        [JOB_KINDS.stock.kind]: (id) => this.#stockEntry(id),
        [JOB_KINDS.danmaku.kind]: (id) => this.danmakuPollers.get(String(id)) || null,
        [JOB_KINDS.field_control.kind]: (id) => this.fieldControls.get(String(id)) || null,
      },
      resolveCursor: {
        // 轮换：状态机游标；恢复靠 job-reconcile 的只读对账重建队列。
        [JOB_KINDS.rotation.kind]: (entry) => (entry ? entry.rotation.cursor() : undefined),
        // 采集：游标带本次运行的参数（恢复时按同一组参数重建计划）。
        [JOB_KINDS.collection.kind]: (entry) => (entry
          ? { ...entry.run.cursor(), preset: entry.meta.preset, hours: entry.meta.hours } : undefined),
        // 补上架：没有顺序性，按当前积压重算 pendingCount（这是它相对其他家的特殊分支）。
        [JOB_KINDS.backlog.kind]: (entry, id) => {
          if (!entry) return undefined;
          const buckets = backlogBuckets(this.catalog.listLocal(id), { maxRetries: this.backlogMaxRetries });
          return { pendingCount: buckets.pending, ...entry.counters };
        },
        [JOB_KINDS.rebatch.kind]: (entry) => (entry ? entry.cursor : undefined),
        [JOB_KINDS.stock.kind]: (entry) => (entry ? entry.cursor : undefined),
        [JOB_KINDS.danmaku.kind]: (entry) => (entry ? entry.job.cursor : undefined),
        [JOB_KINDS.field_control.kind]: (entry) => (entry ? entry.ctrl.cursor : undefined),
      },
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
    const self = this;
    this.#accountsService = createAccountsService({
      getState: () => self.state, setState: (s) => { self.state = s; },
      getLastError: () => self.lastError, setLastError: (e) => { self.lastError = e; },
      nextSeq: () => (++self.seq),
      store: self.store, locks: self.locks, secrets: self.secrets, stats: self.stats,
      jobs: self.jobs, catalog: self.catalog, collectionStore: self.collectionStore,
      replyStore: self.replyStore, logs: self.logs,
      authorizer: self.authorizer, backendOpener: self.backendOpener, checker: self.checker,
      notifier: self.notifier, clientFactory: (...args) => self.clientFactory(...args),
      aborts: self.aborts, liveSessions: self.liveSessions, rotations: self.rotations,
      collections: self.collections, backlogs: self.backlogs, rebatches: self.rebatches,
      stocks: self.stocks, danmakuPollers: self.danmakuPollers, fieldControls: self.fieldControls,
      commentSenders: self.commentSenders, searchStates: self.searchStates,
      explainThrottles: self.explainThrottles, snapshotTrackers: self.snapshotTrackers,
      now: (...args) => self.now(...args), log: (...args) => self.#log(...args),
      persist: () => self.#persist(), emit: (...args) => self.emit(...args), logger: self.logger,
      requireAccount: (a) => self.#requireAccount(a), cookiesFor: (id) => self.#cookiesFor(id),
      liveView: (id) => self.#liveView(id),
      rotationView: (id) => self.#rotationService.rotationView(id),
      collectionView: (id) => self.#collectionService.collectionView(id),
      backlogView: (id) => self.#backlogService.backlogView(id),
      rebatchView: (id) => self.#rebatchService.rebatchView(id),
      stockView: (id) => self.#stockService.stockView(id),
      danmakuView: (id) => self.#danmakuService.danmakuView(id),
      fieldControlView: (id) => self.#followService.fieldControlView(id),
      shelfOwnerView: (id) => self.shelfOwnerView(id),
      collectionMeta: () => self.#collectionService.collectionMeta(),
      backlogMeta: () => self.#backlogService.backlogMeta(),
      rebatchMeta: () => self.#rebatchService.rebatchMeta(),
      stockMeta: () => self.#stockService.stockMeta(),
      jobViews: () => self.jobs.views(),
      rotationEntry: (id) => self.#rotationEntry(id), jobsRuntime: self.jobsRuntime,
      stopCollectionOffline: (id, msg) => self.#stopCollectionOffline(id, msg),
      stopBacklogOffline: (id, msg) => self.#stopBacklogOffline(id, msg),
      stopRebatchOffline: (id, msg) => self.#stopRebatchOffline(id, msg),
      stopStockOffline: (id, msg) => self.#stopStockOffline(id, msg),
      maxTasks: MAX_TASKS,
    });
    this.#unregisterNotifier = this.notifier.register((accountId) => this.#accountsService.onSessionInvalid(accountId));
    this.#catalogService = createCatalogService({ catalogStore: self.catalog, clientFactory: (...args) => self.clientFactory(...args), cookiesFor: (id) => self.#cookiesFor(id), emit: (...args) => self.emit(...args), importSleep: self.importSleep, importThrottleMs: self.importThrottleMs, log: (...args) => self.#log(...args), now: self.now, registerAbort: (id, fn) => self.registerAbort(id, fn), requireAccount: (a) => self.#requireAccount(a), runExclusive: (id, label, fn) => self.runExclusive(id, label, fn), searchStates: self.searchStates });
    this.#cartService = createCartService({ catalogStore: self.catalog, clientFactory: (...args) => self.clientFactory(...args), cookiesFor: (id) => self.#cookiesFor(id), ensureLiveId: (id, client) => self.#ensureLiveId(id, client), explainSleep: self.explainSleep, explainThrottleFor: (id) => self.#explainThrottleFor(id), liveSessions: self.liveSessions, liveView: (id) => self.#liveView(id), log: (...args) => self.#log(...args), now: self.now, recordCartAdded: (id, n) => self.recordCartAdded(id, n), recordExplained: (id, item) => self.recordExplained(id, item), requireAccount: (a) => self.#requireAccount(a), runExclusive: (id, label, fn) => self.runExclusive(id, label, fn), snapshotTrackerFor: (id) => self.#snapshotTrackerFor(id), stats: self.stats });
    this.#rotationService = createRotationService({
      requireAccount: (a) => self.#requireAccount(a), cookiesFor: (id) => self.#cookiesFor(id),
      ensureLiveId: (id, client) => self.#ensureLiveId(id, client), explainThrottleFor: (id) => self.#explainThrottleFor(id),
      log: (...args) => self.#log(...args), jobView: (kind, id) => self.jobView(kind, id),
      emit: (...args) => self.emit(...args), clientFactory: (...args) => self.clientFactory(...args),
      now: (...args) => self.now(...args), rotationEntry: (id) => self.#rotationEntry(id),
      catalog: self.catalog, jobs: self.jobs, jobsRuntime: self.jobsRuntime, rotations: self.rotations,
      explainHoldMs: self.explainHoldMs, explainBackoffMaxMs: self.explainBackoffMaxMs, explainTooFastLimit: self.explainTooFastLimit,
    });
    this.#collectionService = createCollectionService({
      requireAccount: (a) => self.#requireAccount(a), cookiesFor: (id) => self.#cookiesFor(id),
      log: (...args) => self.#log(...args), emit: (...args) => self.emit(...args),
      clientFactory: (...args) => self.clientFactory(...args), now: (...args) => self.now(...args), jobView: (k, id) => self.jobView(k, id),
      collectionEntry: (id) => self.#collectionEntry(id), collections: self.collections,
      backlogView: (id) => self.backlogView(id), stopCollectionOffline: (id, msg) => self.#stopCollectionOffline(id, msg),
      notifier: self.notifier, catalog: self.catalog, collectionStore: self.collectionStore, jobs: self.jobs, jobsRuntime: self.jobsRuntime,
      collectionHours: self.collectionHours, collectionMaxEmptyRounds: self.collectionMaxEmptyRounds, collectionMaxErrors: self.collectionMaxErrors,
      collectionPagesPerGroup: self.collectionPagesPerGroup, collectionRhythm: self.collectionRhythm, collectionSleep: self.collectionSleep,
    });
    this.#backlogService = createBacklogService({
      requireAccount: (a) => self.#requireAccount(a), cookiesFor: (id) => self.#cookiesFor(id),
      log: (...args) => self.#log(...args), emit: (...args) => self.emit(...args),
      clientFactory: (...args) => self.clientFactory(...args), jobView: (k, id) => self.jobView(k, id),
      backlogEntry: (id) => self.#backlogEntry(id), backlogs: self.backlogs,
      shelfOwner: (id) => self.#shelfOwner(id), stopBacklogOffline: (id, msg) => self.#stopBacklogOffline(id, msg),
      notifier: self.notifier, catalog: self.catalog, jobs: self.jobs, jobsRuntime: self.jobsRuntime,
      backlogIdlePollMs: self.backlogIdlePollMs, backlogIntervalMs: self.backlogIntervalMs, backlogMaxRetries: self.backlogMaxRetries,
      collectionMaxErrors: self.collectionMaxErrors, collectionRhythm: self.collectionRhythm,
    });
    this.#rebatchService = createRebatchService({
      requireAccount: (a) => self.#requireAccount(a), cookiesFor: (id) => self.#cookiesFor(id),
      ensureLiveId: (id, client) => self.#ensureLiveId(id, client), log: (...args) => self.#log(...args),
      emit: (...args) => self.emit(...args), clientFactory: (...args) => self.clientFactory(...args),
      jobView: (k, id) => self.jobView(k, id), now: (...args) => self.now(...args),
      rebatchEntry: (id) => self.#rebatchEntry(id), rebatches: self.rebatches, catalog: self.catalog,
      jobs: self.jobs, jobsRuntime: self.jobsRuntime, logger: self.logger, explainSleep: self.explainSleep,
      rebatchBatchIntervalMs: self.rebatchBatchIntervalMs, rebatchBatchSize: self.rebatchBatchSize, rebatchMaxCount: self.rebatchMaxCount,
    });
    this.#stockService = createStockService({
      requireAccount: (a) => self.#requireAccount(a), cookiesFor: (id) => self.#cookiesFor(id),
      log: (...args) => self.#log(...args), emit: (...args) => self.emit(...args),
      clientFactory: (...args) => self.clientFactory(...args), jobView: (k, id) => self.jobView(k, id),
      now: (...args) => self.now(...args), stockEntry: (id) => self.#stockEntry(id),
      collectionEntry: (id) => self.#collectionEntry(id), shelfOwner: (id) => self.#shelfOwner(id),
      catalog: self.catalog, collectionStore: self.collectionStore, jobs: self.jobs, jobsRuntime: self.jobsRuntime, stocks: self.stocks,
      stockDefaults: self.stockDefaults, stockPageSize: self.stockPageSize,
      backlogMaxRetries: self.backlogMaxRetries, collectionSleep: self.collectionSleep,
    });
    this.#followService = createFollowService({
      requireAccount: (a) => self.#requireAccount(a), cookiesFor: (id) => self.#cookiesFor(id),
      log: (...args) => self.#log(...args), emit: (...args) => self.emit(...args),
      clientFactory: (...args) => self.clientFactory(...args), now: (...args) => self.now(...args),
      jobView: (k, id) => self.jobView(k, id), jobs: self.jobs, jobsRuntime: self.jobsRuntime,
      replyStore: self.replyStore, fieldControls: self.fieldControls, followSleep: self.followSleep,
      selfProfile: (id) => self.#selfProfile(id), followClient: (id) => self.#followClient(id),
      commentSenderFor: (id) => self.#commentSenderFor(id),
      ensureLiveId: (id, client) => self.#ensureLiveId(id, client),
      followSchedule: (entry, tick, waitMs) => self.#followSchedule(entry, tick, waitMs),
      danmakuEntry: (id) => self.danmakuPollers.get(id),
    });
    this.#danmakuService = createDanmakuService({
      requireAccount: (a) => self.#requireAccount(a), cookiesFor: (id) => self.#cookiesFor(id),
      clientFactory: (...args) => self.clientFactory(...args), ensureLiveId: (id, client) => self.#ensureLiveId(id, client),
      selfProfile: (id) => self.#selfProfile(id), commentSenderFor: (id) => self.#commentSenderFor(id),
      followSleep: self.followSleep, danmakuPollers: self.danmakuPollers, replyStore: self.replyStore,
      emit: (...args) => self.emit(...args), log: (...args) => self.#log(...args),
      jobView: (k, id) => self.jobView(k, id), jobs: self.jobs, jobsRuntime: self.jobsRuntime,
      followSchedule: (entry, tick, waitMs) => self.#followSchedule(entry, tick, waitMs),
      now: (...args) => self.now(...args),
    });
    this.#logsService = createLogsService({
      logs: self.logs, statsStore: self.stats, find: (id) => self.#find(id),
      accounts: () => self.state.accounts, log: (...args) => self.#log(...args), now: self.now,
    });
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

  async init() { await this.#accountsService.init(); return this; }

  #find(accountId) { return this.#accountsService.find(accountId); }

  sessionInvalidList() { return this.#accountsService.sessionInvalidList(); }

  snapshot() { return this.#accountsService.snapshot(); }

  async accountView(accountId) { return this.#accountsService.accountView(accountId); }

  async runExclusive(...args) { return this.#accountsService.runExclusive(...args); }

  async openBackend(...args) { return this.#accountsService.openBackend(...args); }

  async authorize(...args) { return this.#accountsService.authorize(...args); }

  async importCookies(...args) { return this.#accountsService.importCookies(...args); }

  async cancelAuthorize() { return this.#accountsService.cancelAuthorize(); }

  async checkAccount(...args) { return this.#accountsService.checkAccount(...args); }

  async checkAll() { return this.#accountsService.checkAll(); }

  async exportLogs(accountId) { return this.#logsService.exportLogs(accountId); }

  // ---------- 账号删除 ----------

  async removeAccount(...args) { return this.#accountsService.removeAccount(...args); }

  registerAbort(...args) { return this.#accountsService.registerAbort(...args); }

  async stopAccount(...args) { return this.#accountsService.stopAccount(...args); }

  async recentLogs(accountId, limit = 200) { return this.#logsService.recentLogs(accountId, limit); }
  async logAccounts() { return this.#logsService.logAccounts(); }
  async accountStats(accountId) { return this.#logsService.accountStats(accountId); }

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

  async searchCatalog(params = {}) { return this.#catalogService.searchCatalog(params); }
  async refineCatalog({ accountId, filters = {}, sortBy = 'platform' } = {}) { return this.#catalogService.refineCatalog({ accountId, filters, sortBy }); }
  async addToLocal({ accountId, ids = [] } = {}) { return this.#catalogService.addToLocal({ accountId, ids }); }
  async importIds({ accountId, text = '', target = 'local', mode = 'link', throttleMs = null } = {}) { return this.#catalogService.importIds({ accountId, text, target, mode, throttleMs }); }
  async addFixedOne({ accountId, relItemId = '' } = {}) { return this.#catalogService.addFixedOne({ accountId, relItemId }); }
  async listCatalog({ accountId } = {}) { return this.#catalogService.listCatalog({ accountId }); }
  async deleteLocal({ accountId, ids = [] } = {}) { return this.#catalogService.deleteLocal({ accountId, ids }); }
  async clearLocal({ accountId, confirm = false } = {}) { return this.#catalogService.clearLocal({ accountId, confirm }); }
  async deleteFixed({ accountId, ids = [] } = {}) { return this.#catalogService.deleteFixed({ accountId, ids }); }
  async retryAuth({ accountId, ids = [] } = {}) { return this.#catalogService.retryAuth({ accountId, ids }); }
  async markAuthBlocked({ accountId, ids = [] } = {}) { return this.#catalogService.markAuthBlocked({ accountId, ids }); }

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
  async probeLive({ accountId } = {}) { return this.#cartService.probeLive({ accountId }); }
  async clearLive({ accountId } = {}) { return this.#cartService.clearLive({ accountId }); }
  async shelveItems({ accountId, ids = [] } = {}) { return this.#cartService.shelveItems({ accountId, ids }); }
  async readCart({ accountId } = {}) { return this.#cartService.readCart({ accountId }); }
  async addToCart({ accountId, ids = [] } = {}) { return this.#cartService.addToCart({ accountId, ids }); }
  async removeFromCart({ accountId, ids = [] } = {}) { return this.#cartService.removeFromCart({ accountId, ids }); }
  async explainItem({ accountId, relItemId = '' } = {}) { return this.#cartService.explainItem({ accountId, relItemId }); }
  async readExplaining({ accountId } = {}) { return this.#cartService.readExplaining({ accountId }); }
  async settleCart({ accountId, exemptIds = [], dryRun = false } = {}) { return this.#cartService.settleCart({ accountId, exemptIds, dryRun }); }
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
      await this.jobsRuntime.pause(rec.kind, rec.accountId, { reason, message });
      paused.push({ kind: rec.kind, accountId: rec.accountId });
    }
    return { paused: paused.length, jobs: this.jobViews() };
  }

  rotationView(accountId) { return this.#rotationService.rotationView(accountId); }

  async startRotation({ accountId } = {}) { return this.#rotationService.startRotation({ accountId }); }

  async pauseRotation({ accountId, reason = '用户暂停', reasonCode = JOB_PAUSE_REASON.USER } = {}) { return this.#rotationService.pauseRotation({ accountId, reason, reasonCode }); }

  async resumeRotation({ accountId } = {}) { return this.#rotationService.resumeRotation({ accountId }); }

  async stopRotation({ accountId, reason = '用户停止' } = {}) { return this.#rotationService.stopRotation({ accountId, reason }); }

  async rotationTick({ accountId } = {}) { return this.#rotationService.rotationTick({ accountId }); }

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

  collectionMeta() { return this.#collectionService.collectionMeta(); }

  backlogMeta() { return this.#backlogService.backlogMeta(); }

  collectionView(accountId) { return this.#collectionService.collectionView(accountId); }

  backlogView(accountId) { return this.#backlogService.backlogView(accountId); }

  // ---------- D1：关键词库 ----------

  async listKeywords({ accountId } = {}) { return this.#collectionService.listKeywords({ accountId }); }

  async addKeywords({ accountId, text = '', keywords = null } = {}) { return this.#collectionService.addKeywords({ accountId, text, keywords }); }

  async removeKeyword({ accountId, keyword = '' } = {}) { return this.#collectionService.removeKeyword({ accountId, keyword }); }

  async startCollection({ accountId, hours = undefined, preset = PRESET.OFF } = {}) { return this.#collectionService.startCollection({ accountId, hours, preset }); }

  async pauseCollection({ accountId, reason = '用户暂停采集', reasonCode = JOB_PAUSE_REASON.USER } = {}) { return this.#collectionService.pauseCollection({ accountId, reason, reasonCode }); }

  async resumeCollection({ accountId } = {}) { return this.#collectionService.resumeCollection({ accountId }); }

  async stopCollection({ accountId, reason = '用户停止采集' } = {}) { return this.#collectionService.stopCollection({ accountId, reason }); }

  /** 登录态失效：按「停线」处理（终态），与轮换同一条通道。 */
  async #stopCollectionOffline(id, message) {
    const entry = this.#collectionEntry(id);
    if (entry) {
      entry.run.stop(COLLECTION_STOP.SESSION_INVALID, message);
      this.jobsRuntime.clear(entry);
      if (!entry.released) {
        this.jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, {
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
    this.jobsRuntime.clear(entry);
    if (!entry.released) {
      this.jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'failed', error: message });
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
    this.jobsRuntime.clear(entry);
    if (!entry.released) {
      this.jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'failed', error: message });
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
      this.jobsRuntime.clear(entry);
      if (!entry.released) {
        this.jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, {
          accountId: id, status: 'failed', error: message,
        });
        entry.released = true;
      }
      await this.jobs.stop(JOB_KINDS.backlog.kind, id, { message });
      this.emit('backlog', { accountId: id, view: this.backlogView(id) });
    }
  }

  async collectionTick({ accountId } = {}) { return this.#collectionService.collectionTick({ accountId }); }

  async startBacklog({ accountId, intervalMs = undefined } = {}) { return this.#backlogService.startBacklog({ accountId, intervalMs }); }

  async pauseBacklog({ accountId, reason = '用户暂停补上架', reasonCode = JOB_PAUSE_REASON.USER } = {}) { return this.#backlogService.pauseBacklog({ accountId, reason, reasonCode }); }

  async resumeBacklog({ accountId } = {}) { return this.#backlogService.resumeBacklog({ accountId }); }

  async stopBacklog({ accountId, reason = '用户停止补上架' } = {}) { return this.#backlogService.stopBacklog({ accountId, reason }); }

  async backlogTick({ accountId } = {}) { return this.#backlogService.backlogTick({ accountId }); }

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

  rebatchMeta() { return this.#rebatchService.rebatchMeta(); }

  stockMeta() { return this.#stockService.stockMeta(); }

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

  rebatchView(accountId) { return this.#rebatchService.rebatchView(accountId); }

  stockView(accountId) { return this.#stockService.stockView(accountId); }

  async startRebatch({ accountId, batchSize, batchIntervalMs, maxCount } = {}) { return this.#rebatchService.startRebatch({ accountId, batchSize, batchIntervalMs, maxCount }); }

  async pauseRebatch({ accountId, reason = '用户暂停换车', reasonCode = JOB_PAUSE_REASON.USER } = {}) { return this.#rebatchService.pauseRebatch({ accountId, reason, reasonCode }); }

  async resumeRebatch({ accountId } = {}) { return this.#rebatchService.resumeRebatch({ accountId }); }

  async stopRebatch({ accountId, reason = '用户停止换车' } = {}) { return this.#rebatchService.stopRebatch({ accountId, reason }); }

  async rebatchTick({ accountId } = {}) { return this.#rebatchService.rebatchTick({ accountId }); }

  // ---------- E5：备货（长驻任务） ----------
  //
  // 与 D6「自动补上架」的关系（口径照搬参考实现：开着自动更换就由它备货）：
  //   - 备货是**常驻**的：跟车与讲解一起跑，积压优先消化，再用关键词搜新品补货架；
  //   - 自动补上架是**显式启动**的：只消化积压，一条一条来；
  //   - 两者共用「加推广货架」这一个写动作，所以**同一账号同一时刻只允许一个**在跑
  //     （见 #shelfOwner）。冲突时给可读原因，不静默让两条线一起写同一条商品。
  //   - 关键词是显式参数/任务配置（不再读另一个页面的共享状态），默认取本账号关键词库的第一个。

  async startStock({ accountId, keyword, need, intervalMs } = {}) { return this.#stockService.startStock({ accountId, keyword, need, intervalMs }); }

  async pauseStock({ accountId, reason = '用户暂停备货', reasonCode = JOB_PAUSE_REASON.USER } = {}) { return this.#stockService.pauseStock({ accountId, reason, reasonCode }); }

  async resumeStock({ accountId, keyword } = {}) { return this.#stockService.resumeStock({ accountId, keyword }); }

  async stopStock({ accountId, reason = '用户停止备货' } = {}) { return this.#stockService.stopStock({ accountId, reason }); }

  async stockTick({ accountId } = {}) { return this.#stockService.stockTick({ accountId }); }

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
  listKeywordReplies({ accountId } = {}) { return this.#followService.listKeywordReplies({ accountId }); }
  async addKeywordReply({ accountId, keyword = '', replyContent = '' } = {}) { return this.#followService.addKeywordReply({ accountId, keyword, replyContent }); }
  async importKeywordReplies({ accountId, text = '' } = {}) { return this.#followService.importKeywordReplies({ accountId, text }); }
  async updateKeywordReply({ accountId, id: kwId = '', replyContent, enabled } = {}) { return this.#followService.updateKeywordReply({ accountId, id: kwId, replyContent, enabled }); }
  async deleteKeywordReply({ accountId, id: kwId = '' } = {}) { return this.#followService.deleteKeywordReply({ accountId, id: kwId }); }
  async toggleKeywordReply({ accountId, id: kwId = '', enabled = true } = {}) { return this.#followService.toggleKeywordReply({ accountId, id: kwId, enabled }); }

  // ---------- F4 文案：定时场控的文案表（落盘、按位置 diff） ----------
  listFieldMsgs({ accountId } = {}) { return this.#followService.listFieldMsgs({ accountId }); }
  async saveFieldMsgs({ accountId, text = '' } = {}) { return this.#followService.saveFieldMsgs({ accountId, text }); }

  // ---------- F3：手动 @ 回复 ----------
  async sendManualReply({ accountId, commentId = '', content = '' } = {}) { return this.#followService.sendManualReply({ accountId, commentId, content }); }

  // ---------- F7：手填直播间 ID 校验（避免监听错场） ----------

  /**
   * 校验手填的直播间 ID：格式非法给可读提示；合法则以「手填值优先、探测兜底」
   * 落这一场的 liveSessions（不落盘，跨场即失效）。ID 必须是十进制数字串。
   */
  async ensureLiveId(...args) { return this.#accountsService.ensureLiveId(...args); }

  #followSchedule(entry, tick, waitMs) {
    // 业务差异：跟播要求 entry.running 才排、不写 scheduledAt，且回调返回 tick 的 promise。
    return this.jobsRuntime.schedule(entry, waitMs, tick, {
      requireRunning: true, trackScheduledAt: false, returnTick: true,
    });
  }

  danmakuView(accountId) { return this.#danmakuService.danmakuView(accountId); }
  async startDanmaku({ accountId, pollIntervalMs = undefined } = {}) { return this.#danmakuService.startDanmaku({ accountId, pollIntervalMs }); }
  async pauseDanmaku({ accountId, reason = '用户暂停', reasonCode = JOB_PAUSE_REASON.USER } = {}) { return this.#danmakuService.pauseDanmaku({ accountId, reason, reasonCode }); }
  async resumeDanmaku({ accountId } = {}) { return this.#danmakuService.resumeDanmaku({ accountId }); }
  async stopDanmaku({ accountId, reason = '用户停止' } = {}) { return this.#danmakuService.stopDanmaku({ accountId, reason }); }

  // ---------- F4：定时场控（长驻任务，接公共层四态） ----------
  fieldControlView(accountId) { return this.#followService.fieldControlView(accountId); }
  async startFieldControl({ accountId, intervalMs = undefined } = {}) { return this.#followService.startFieldControl({ accountId, intervalMs }); }
  async pauseFieldControl({ accountId, reason = '用户暂停', reasonCode = JOB_PAUSE_REASON.USER } = {}) { return this.#followService.pauseFieldControl({ accountId, reason, reasonCode }); }
  async resumeFieldControl({ accountId } = {}) { return this.#followService.resumeFieldControl({ accountId }); }
  async stopFieldControl({ accountId, reason = '用户停止' } = {}) { return this.#followService.stopFieldControl({ accountId, reason }); }
  async fieldControlTick({ accountId } = {}) { return this.#followService.fieldControlTick({ accountId }); }

  async dispose() {
    try { await this.backendOpener.dispose(); } catch {}
    try { this.authorizer.cancel(); } catch {}
    // 定时器必须在退出前摘掉：否则进程被 dispose 之后还会有一拍在后台发讲解请求。
    for (const [id, entry] of this.rotations) {
      this.jobsRuntime.clear(entry);
      entry.rotation.stop(STOP_REASON.MANUAL, '服务已停止');
      if (!entry.released) {
        this.jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, {
          accountId: id, status: 'done', error: '服务已停止',
        });
        entry.released = true;
      }
      // 退出时写成「已暂停（进程退出）」而不是「运行中」：这是界面重开时看到的事实，
      // 也是唯一能让用户判断「要不要接着跑」的信息。停止（终态）会丢掉这个选择。
      try {
        await this.jobsRuntime.pause(JOB_KINDS.rotation.kind, id, {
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
      this.jobsRuntime.clear(entry);
      entry.run.stop(COLLECTION_STOP.MANUAL, '服务已停止');
      if (!entry.released) {
        this.jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await this.jobsRuntime.pause(JOB_KINDS.collection.kind, id, {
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
      this.jobsRuntime.clear(entry);
      entry.status = COLLECTION_STATUS.PAUSED;
      if (!entry.released) {
        this.jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await this.jobsRuntime.pause(JOB_KINDS.backlog.kind, id, {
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
      this.jobsRuntime.clear(entry);
      entry.done = true;
      if (!entry.released) {
        this.jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await this.jobsRuntime.pause(JOB_KINDS.rebatch.kind, id, {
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
      this.jobsRuntime.clear(entry);
      entry.status = COLLECTION_STATUS.PAUSED;
      if (!entry.released) {
        this.jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await this.jobsRuntime.pause(JOB_KINDS.stock.kind, id, {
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
      this.jobsRuntime.clear(entry);
      if (!entry.released) {
        this.jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await this.jobsRuntime.pause(JOB_KINDS.danmaku.kind, id, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），弹幕监听已暂停；重新打开后可从断点继续',
          cursor: { liveStreamId: String(entry.liveId || ''), seenCount: entry.newCount, streak: entry.poller ? entry.poller.streak : 0 },
        });
      } catch (e2) { this.logger?.warn?.('job_pause_on_dispose_failed', { error: e2?.message || String(e2) }); }
    }
    this.danmakuPollers.clear();

    for (const [id, entry] of this.fieldControls) {
      entry.running = false;
      this.jobsRuntime.clear(entry);
      if (!entry.released) {
        this.jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await this.jobsRuntime.pause(JOB_KINDS.field_control.kind, id, {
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
        await this.jobsRuntime.pause(rec.kind, rec.accountId, {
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
