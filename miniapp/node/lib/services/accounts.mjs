// 账号与会话服务：从 domain.mjs 纯搬迁，无行为变更。
//
// 关键不变量：state 会被 init 替换，所以 state / lastError / seq 一律通过 deps 的
// getter / setter 闭包共享；其余存储与内存 Map 直接传引用。服务不复制任何状态，
// server 与测试拿到的始终是同一个 LiveAssistantDomain 实例上的同一份状态。
import { ok, fail, isOk, AppError } from '../result.mjs';
import { MIN_LOGIN_COOKIE_HITS, loginCookieHits } from '../auth.mjs';
import { parseCookieJson } from '../cookie-import.mjs';
import {
  accountIdFromCookies, normalizeAccountRecord, toAccountView, cookieIdentity,
} from '../accounts.mjs';
import { SYSTEM_ACCOUNT_ID, maskAccountLabel } from '../privacy.mjs';
import { detectLiveStreamId } from '../cart-service.mjs';
import {
  maskLiveStreamId, EXPLAIN_MIN_INTERVAL_MS, CART_TARGET, CART_BATCH,
} from '../cart.mjs';
import { STOP_REASON } from '../rotation.mjs';
import { JOB_STATUS, JOB_KINDS } from '../jobs.mjs';
import {
  CATEGORIES, ITEM_TAGS, SORTS, LOCAL_SORTS, MIN_SOLD_DEFAULT,
} from '../catalog.mjs';
import { FIXED_MAX } from '../catalog-store.mjs';
import { FIELD_CONTROL_DEFAULTS } from '../field-control.mjs';

export const defaultState = () => ({
  version: 1,
  accounts: [],
  tasks: [],
  sessionInvalid: {},
  bootCount: 0,
});

export function createAccountsService(deps) {
  const {
    // 可变标量：一律用闭包 getter / setter，绝不缓存引用。
    getState, setState, getLastError, setLastError, nextSeq,
    // 存储层（引用共享，读写同一份）
    store, locks, secrets, stats, jobs, catalog, collectionStore, replyStore, logs,
    // 平台入口（注入，测试用替身）
    authorizer, backendOpener, checker, notifier, clientFactory,
    // 内存 Map（引用共享）
    aborts, liveSessions, rotations, collections, backlogs, rebatches, stocks,
    danmakuPollers, fieldControls, commentSenders, searchStates,
    explainThrottles, snapshotTrackers,
    // domain 私有助手（回调，行为留在 domain，不改）
    now, log, persist, emit, logger, requireAccount, cookiesFor, liveView,
    // snapshot 的视图来源：直接指向各服务的实现，不经 domain 门面。
    rotationView, collectionView, backlogView, rebatchView, stockView,
    danmakuView, fieldControlView, shelfOwnerView,
    collectionMeta, backlogMeta, rebatchMeta, stockMeta, jobViews,
    // 登录失效停线的收口助手（回调，实现留在 domain）
    rotationEntry, jobsRuntime, stopCollectionOffline, stopBacklogOffline,
    stopRebatchOffline, stopStockOffline,
    // 配置
    maxTasks,
  } = deps;

  function find(accountId) {
    return getState().accounts.find((a) => a.id === String(accountId)) || null;
  }

  function aggregateStats() {
    const totals = { roundCarted: 0, totalCarted: 0, explainedTotal: 0 };
    for (const a of getState().accounts) {
      const s = stats.snapshot(a.id);
      totals.roundCarted += s.roundCarted;
      totals.totalCarted += s.totalCarted;
      totals.explainedTotal += s.explainedTotal;
    }
    return totals;
  }

  function sessionInvalidList() {
    return Object.entries(getState().sessionInvalid || {})
      .map(([accountId, v]) => ({ accountId, account: maskAccountLabel(accountId), at: Number(v?.at) || 0, reason: String(v?.reason || '') }))
      .sort((a, b) => b.at - a.at);
  }

  function snapshot() {
    const state = getState();
    return {
      version: 1,
      accounts: state.accounts.map((a) => toAccountView(a, stats.snapshot(a.id))),
      running: locks.snapshot().map((r) => ({ ...r, account: maskAccountLabel(r.accountId) })),
      tasks: state.tasks.slice(-12).reverse(),
      auth: authorizer.status(),
      sessionInvalid: sessionInvalidList(),
      totals: aggregateStats(),
      lastError: getLastError(),
      // 选品控件所需的常量由服务端下发：界面不自己抄一份类目/属性表，
      // 否则协议一改就要同时改两处，且一定会漏。
      live: state.accounts.length
        ? Object.fromEntries(state.accounts.map((a) => [a.id, liveView(a.id)]))
        : {},
      // 轮换视图与 live 同形：按账号下发，界面不需要自己拼状态。
      rotation: state.accounts.length
        ? Object.fromEntries(state.accounts.map((a) => [a.id, rotationView(a.id)]))
        : {},
      // 采集与补上架：同样按账号下发；界面不做任何「推导状态」，只照画。
      collection: state.accounts.length
        ? Object.fromEntries(state.accounts.map((a) => [a.id, collectionView(a.id)]))
        : {},
      backlog: state.accounts.length
        ? Object.fromEntries(state.accounts.map((a) => [a.id, backlogView(a.id)]))
        : {},
      // 整批换车与备货：同样按账号下发，界面不做任何「推导状态」，只照画。
      rebatch: state.accounts.length
        ? Object.fromEntries(state.accounts.map((a) => [a.id, rebatchView(a.id)]))
        : {},
      stock: state.accounts.length
        ? Object.fromEntries(state.accounts.map((a) => [a.id, stockView(a.id)]))
        : {},
      // 跟播（F 组）：自身画像/关键词回复库/弹幕监听/场控，按账号下发，界面照画。
      replyKeywords: state.accounts.length
        ? Object.fromEntries(state.accounts.map((a) => [a.id, replyStore.snapshot(a.id).keywordReplies]))
        : {},
      fieldMsgs: state.accounts.length
        ? Object.fromEntries(state.accounts.map((a) => [a.id, replyStore.snapshot(a.id).fieldMsgs]))
        : {},
      danmaku: state.accounts.length
        ? Object.fromEntries(state.accounts.map((a) => [a.id, danmakuView(a.id)]))
        : {},
      fieldControl: state.accounts.length
        ? Object.fromEntries(state.accounts.map((a) => [a.id, fieldControlView(a.id)]))
        : {},
      followMeta: {
        commentMinIntervalMs: 3000,
        commentMaxLen: 40,
        seenMax: 2000,
        liveStoppedThreshold: 5,
        fieldControlIntervalMs: FIELD_CONTROL_DEFAULTS.intervalMs,
      },
      // 谁在负责上架（备货 / 自动补上架 / 都没有）：两条线共用同一个写动作，界面必须能看见。
      shelfOwner: state.accounts.length
        ? Object.fromEntries(state.accounts.map((a) => [a.id, shelfOwnerView(a.id)]))
        : {},
      // 采集的参数表与上限由服务端下发：界面不自己抄一份预订/档位/节奏，
      // 否则协议一改就要同时改两处，且一定会漏。
      collectionMeta: collectionMeta(),
      backlogMeta: backlogMeta(),
      rebatchMeta: rebatchMeta(),
      stockMeta: stockMeta(),
      // 长驻任务的现状（含暂停原因与「从哪继续」）：界面直接照画，不自己猜。
      jobs: jobViews().map((v) => ({ ...v, account: maskAccountLabel(v.accountId) })),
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
        checkTimeoutMs: checker.timeoutMs,
        logRetentionRows: logs.retentionRows,
      },
      startedAt: state.startedAt || null,
    };
  }

  async function accountView(accountId) {
    const rec = find(accountId);
    if (!rec) return fail(new AppError('ACCOUNT_NOT_FOUND', '账号不存在：' + String(accountId)));
    return ok(toAccountView(rec, stats.snapshot(rec.id)));
  }

  async function runExclusive(accountId, { label }, fn) {
    const taskId = 't' + (nextSeq()) + '-' + now();
    const got = locks.acquire(accountId, { label, taskId });
    if (!isOk(got)) {
      await log(accountId, 'warn', 'task_rejected', got.error.message);
      return got;
    }
    const record = {
      id: taskId, accountId: String(accountId), account: maskAccountLabel(accountId),
      label: String(label), status: 'running', startedAt: now(), endedAt: 0, error: '',
    };
    getState().tasks.push(record);
    if (getState().tasks.length > maxTasks) getState().tasks = getState().tasks.slice(-maxTasks);
    await persist();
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
      record.endedAt = now();
      locks.release(accountId, taskId);
      await persist();
      emit('tasks', snapshot().tasks);
    }
  }

  async function openBackend({ accountId, which }) {
    const id = String(accountId || '');
    if (!id) return fail(new AppError('NO_ACCOUNT', '请先选择账号'));
    const rec = find(id);
    if (!rec) return fail(new AppError('ACCOUNT_NOT_FOUND', '账号不存在：' + id));
    const cookies = await cookiesFor(id);
    const res = await backendOpener.open({ accountId: id, which, cookies: cookies || [] });
    if (isOk(res)) {
      await log(id, 'info', 'backend_open',
        '已在内置浏览器打开' + (which === 'zs' ? '商家小店后台' : '创作服务平台后台'),
        { which, reused: res.value.reused, atLogin: res.value.atLogin, cookieCount: res.value.cookieCount });
    }
    return res;
  }

  async function checkAccount(accountId) {
    const id = String(accountId);
    const rec = find(id);
    if (!rec) return fail(new AppError('ACCOUNT_NOT_FOUND', '账号不存在：' + id));
    return runExclusive(id, { label: '登录态校验' }, async () => {
      const cookies = await secrets.load(id);
      rec.status = 'checking';
      rec.updatedAt = now();
      emit('accounts', snapshot().accounts);
      const startedAt = now();
      const res = await checker.check({ accountId: id, cookies });
      if (!isOk(res)) {
        rec.status = 'offline';
        rec.lastMessage = res.error.message;
        rec.lastCheckedAt = now();
        rec.updatedAt = now();
        await persist();
        await log(id, 'error', 'check_failed', res.error.message);
        return res;
      }
      const v = res.value;
      // 校验自己判出"失效"时也要走停线通道：否则界面显示已失效、日志里却没有
      // 停线记录，用户排查时看不到"什么时候停的、为什么停"。
      // 用 notifier 触发（而不是直接写状态）保证两条入口共用同一个去重窗口：
      // 请求层已经报过失效时，这里是一次空操作，不会重复写日志。
      if (v.status === 'expired') notifier.notify(id);

      const invalid = getState().sessionInvalid[id];
      if (invalid && Number(invalid.at) >= startedAt) {
        // 校验期间已触发停线：以停线结论为准，不要被这次结果覆盖成在线。
        rec.status = 'expired';
        rec.lastMessage = '登录态已失效，请重新扫码授权';
      } else {
        rec.status = v.status === 'online' ? 'online' : (v.status === 'expired' ? 'expired' : 'offline');
        rec.lastMessage = v.message;
        if (v.nickname) rec.nickname = v.nickname;
        if (rec.status === 'online') {
          delete getState().sessionInvalid[id];
          notifier.reset(id);
        }
      }
      rec.lastCheckedAt = now();
      rec.updatedAt = now();
      rec.cookieCount = Array.isArray(cookies) ? cookies.length : 0;
      rec.loginCookieHits = Array.isArray(cookies) ? loginCookieHits(cookies).hits : 0;
      await persist();
      await log(id, rec.status === 'online' ? 'info' : 'warn', 'check',
        '登录态校验：' + rec.lastMessage, { status: rec.status });
      emit('accounts', snapshot().accounts);
      return ok({ ...v, status: rec.status, message: rec.lastMessage });
    });
  }

  async function authorize({ label = '' } = {}) {
    if (authorizer.isRunning()) {
      return fail(new AppError('AUTH_RUNNING', '已有扫码授权正在进行，请先完成扫码或点取消'));
    }
    const res = await authorizer.start({ label });
    if (!isOk(res)) {
      await log(SYSTEM_ACCOUNT_ID, 'warn', 'auth_failed', res.error.message);
      return res;
    }
    const { cookies, hits, keys } = res.value;
    const accountId = accountIdFromCookies(cookies);
    if (!accountId) {
      const id = cookieIdentity(cookies);
      await log(SYSTEM_ACCOUNT_ID, 'error', 'auth_no_identity',
        '扫码完成但未识别出账号身份字段，未保存登录态',
        { identityKeys: Object.keys(id) });
      return fail(new AppError('NO_IDENTITY',
        '已读到登录态，但没有识别出账号身份字段（需含 userId/sellerId/merchantSellerId 之一）。'
        + '请确认扫码的是商家/达人账号，而不是普通消费者账号。'));
    }
    // P1-7：与 importCookies 同口径，账号有在跑任务时拒绝覆盖登录态（防新旧 cookie 串用）。
    if (locks.get(accountId)) {
      await log(accountId, 'warn', 'auth_account_busy', '该账号正在执行任务，拒绝覆盖登录态');
      return fail(new AppError('ACCOUNT_BUSY',
        '该账号正在执行任务，请等它结束或先停止后再重新授权；直接覆盖登录态会让在途请求用新旧两套 cookie。'));
    }
    await secrets.save(accountId, cookies);
    const existing = find(accountId);
    const record = normalizeAccountRecord({
      ...(existing || { id: accountId }),
      id: accountId,
      label: (existing && existing.label) || label || accountId,
      status: existing ? existing.status : 'unknown',
      lastMessage: '已保存登录态，正在校验',
      cookieCount: cookies.length,
      loginCookieHits: hits,
      hasCookies: true,
      updatedAt: now(),
    }, now());
    if (existing) Object.assign(existing, record);
    else getState().accounts.push(record);
    delete getState().sessionInvalid[accountId];
    notifier.reset(accountId);
    await persist();
    await log(accountId, 'info', 'auth_ok',
      '扫码授权成功，已保存登录态（关键 cookie 命中 ' + hits + '/' + MIN_LOGIN_COOKIE_HITS + '）',
      { hits, keys: keys.length, cookieCount: cookies.length });

    // 授权后立刻校验一次：状态必须来自平台，而不是"刚读到 cookie 就算在线"。
    const checked = await checkAccount(accountId);
    return ok({ accountId, check: isOk(checked) ? checked.value : { status: 'unknown', message: checked.error.message } });
  }

  async function importCookies({ text = '', label = '' } = {}) {
    const parsed = parseCookieJson(text, { now });
    if (!isOk(parsed)) {
      await log(SYSTEM_ACCOUNT_ID, 'warn', 'cookie_import_invalid', parsed.error.message);
      return parsed;
    }
    const { cookies, accountId, hits, keys, missing, dropped, expiredCount } = parsed.value;
    if (locks.get(accountId)) {
      return fail(new AppError('ACCOUNT_BUSY',
        '该账号正在执行任务，请等它结束或先停止后再导入；直接覆盖登录态会让在途请求用新旧两套 cookie。'));
    }
    await secrets.save(accountId, cookies);
    const existing = find(accountId);
    const record = normalizeAccountRecord({
      ...(existing || { id: accountId }),
      id: accountId,
      label: (existing && existing.label) || label || accountId,
      status: existing ? existing.status : 'checking',
      lastMessage: '已导入登录态，正在校验',
      cookieCount: cookies.length,
      loginCookieHits: hits,
      hasCookies: true,
      updatedAt: now(),
    }, now());
    if (existing) Object.assign(existing, record);
    else getState().accounts.push(record);
    delete getState().sessionInvalid[accountId];
    notifier.reset(accountId);
    await persist();
    await log(accountId, 'info', 'cookie_import_ok',
      '已导入 cookie 登录态（关键 cookie 命中 ' + hits + '/' + MIN_LOGIN_COOKIE_HITS + '）',
      { hits, keys: keys.length, cookieCount: cookies.length, dropped, expiredCount, missing: missing.length });
    const checked = await checkAccount(accountId);
    const check = isOk(checked)
      ? checked.value
      : { status: 'unknown', message: checked.error.message };
    return ok({ accountId, hits, keys, missing, check });
  }

  async function cancelAuthorize() {
    const cancelled = authorizer.cancel();
    return ok({ cancelled });
  }

  async function checkAll() {
    const results = [];
    for (const a of [...getState().accounts]) {
      const r = await checkAccount(a.id);
      results.push({ accountId: a.id, ok: isOk(r), message: isOk(r) ? r.value.message : r.error.message });
    }
    return ok({ results, totals: aggregateStats() });
  }

  async function removeAccount(accountId, { confirm = false } = {}) {
    const id = String(accountId);
    const rec = find(id);
    if (!rec) return fail(new AppError('ACCOUNT_NOT_FOUND', '账号不存在：' + id));
    if (confirm !== true) {
      return fail(new AppError('CONFIRM_REQUIRED', '删除账号会同时清掉本机登录态与统计，请确认后再执行'));
    }
    const held = locks.get(id);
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
        await log(SYSTEM_ACCOUNT_ID, 'warn', 'account_cleanup_failed', '账号清理失败：' + name,
          { account: maskAccountLabel(id), part: name, error: e?.message || String(e) });
      }
    };

    getState().accounts = getState().accounts.filter((a) => a.id !== id);
    delete getState().sessionInvalid[id];
    notifier.reset(id);
    locks.release(id);
    for (const map of [aborts, liveSessions, rotations, collections, backlogs, rebatches, stocks,
      danmakuPollers, fieldControls, commentSenders, searchStates, explainThrottles, snapshotTrackers]) {
      map.delete(id);
    }
    await clean('state', () => persist());
    await clean('secrets', () => secrets.remove(id));
    await clean('stats', () => stats.remove(id));
    await clean('catalog', () => catalog.removeAccount(id));
    await clean('collection', () => collectionStore.removeAccount(id));
    await clean('reply', () => replyStore.removeAccount(id));
    await clean('logs', () => logs.removeAccount(id));
    await clean('jobs', () => jobs.removeAccount(id));
    await log(SYSTEM_ACCOUNT_ID, 'warn', 'account_removed',
      '已删除账号及其本机运行库/登录态/任务记录：' + maskAccountLabel(id),
      { cleaned, failed: ['state', 'secrets', 'stats', 'catalog', 'collection', 'reply', 'logs', 'jobs'].filter((p) => !cleaned.includes(p)) });
    return ok({ removed: id, cleaned });
  }

  function onSessionInvalid(accountId, reason = '接口返回登录失效（401/403 或业务鉴权码/登录文案）') {
    const id = String(accountId);
    const rec = find(id);
    const at = now();
    getState().sessionInvalid[id] = { at, reason };
    if (rec) {
      rec.status = 'expired';
      rec.lastMessage = '登录态已失效，请重新扫码授权';
      rec.updatedAt = at;
    }
    // 停掉该账号在跑的任务：先中止在途请求，再让任务自己收尾（不在这里强删锁）。
    const stops = aborts.get(id);
    if (stops) for (const stop of [...stops]) { try { stop(); } catch { /* 单个中止失败不阻塞其它 */ } }
    // 讲解轮换也必须停：登录态失效后每一次 start 都只会失败，
    // 留着它跑就是持续撞平台、并在日志里刷满同样的错误。
    const rot = rotationEntry(id);
    if (rot) {
      rot.rotation.stop(STOP_REASON.SESSION_INVALID, '登录态已失效，讲解轮换已停止');
      jobsRuntime.clear(rot);
      if (!rot.released) {
        jobsRuntime.release({ taskId: rot.taskId, record: rot.record }, {
          accountId: id, status: 'failed', error: '登录态已失效',
        });
        rot.released = true;
      }
      emit('rotation', { accountId: id, view: rotationView(id) });
    }
    // 采集与补上架同理：登录态失效后每一次搜索/加货架都只会失败，
    // 留着它们跑就是持续撞平台、并把同样的错误刷满日志。
    // 这里用「停」而不是「暂停」：失效不能靠点「继续」恢复，必须先重新扫码授权。
    // 收口本身要写台账，失败不能变成未处理的 Promise 拒绝（那会让进程打一堆无意义告警）。
    void stopCollectionOffline(id, '登录态已失效，自动采集已停止')
      .catch((err) => logger?.warn?.('collection_stop_offline_failed', { error: err?.message || String(err) }));
    void stopBacklogOffline(id, '登录态已失效，自动补上架已停止')
      .catch((err) => logger?.warn?.('backlog_stop_offline_failed', { error: err?.message || String(err) }));
    // 换车与备货同样停线：它们都在写平台（整车增删 / 加货架），失效后继续跑只会把
    // 同样的错误刷满日志，并让「停在中间态」的真相被噪声埋掉。
    void stopRebatchOffline(id, '登录态已失效，整批换车已停止')
      .catch((err) => logger?.warn?.('rebatch_stop_offline_failed', { error: err?.message || String(err) }));
    void stopStockOffline(id, '登录态已失效，备货已停止')
      .catch((err) => logger?.warn?.('stock_stop_offline_failed', { error: err?.message || String(err) }));
    persist().catch(() => {});
    void log(id, 'error', 'session_invalid',
      '登录态已失效，已停止该账号正在跑的任务；请重新扫码授权（5 分钟内不重复提示）');
    emit('session-invalid', { accountId: id, at, reason: getState().sessionInvalid[id].reason });
    emit('accounts', snapshot().accounts);
  }

  function registerAbort(accountId, stop) {
    const id = String(accountId);
    if (!aborts.has(id)) aborts.set(id, new Set());
    const set = aborts.get(id);
    set.add(stop);
    return () => set.delete(stop);
  }

  /** 手动停线入口（供后续任务链与界面使用）。 */
  async function stopAccount(accountId, reason = '手动停止') {
    const id = String(accountId);
    notifier.reset(id);
    const triggered = notifier.notify(id);
    await log(id, 'warn', 'stop_requested', '已请求停止该账号的任务：' + reason);
    return ok({ triggered });
  }

  /**
   * B1/F7：校验手填的直播间 ID：格式非法给可读提示；合法则以「手填值优先、探测兜底」
   * 落这一场的 liveSessions（不落盘，跨场即失效）。ID 必须是十进制数字串。
   */
  async function ensureLiveId({ accountId, liveId = '' } = {}) {
    const { id, error } = requireAccount(accountId);
    if (error) return fail(error);
    const hint = String(liveId || '').trim();
    if (hint && !/^\d+$/.test(hint)) {
      return fail(new AppError('BAD_LIVE_ID', '直播间 ID 必须是纯数字（不含字母、空格或符号），请检查后重试'));
    }
    const cookies = await cookiesFor(id);
    if (!cookies) return fail(new AppError('NO_COOKIES', '该账号本机没有登录态，请先扫码授权'));
    return runExclusive(id, { label: '校验直播间 ID' }, async () => {
      const client = clientFactory({ accountId: id, cookies, signal: undefined });
      const probe = await detectLiveStreamId(client);
      const finalId = hint || probe.id;
      if (!finalId) {
        liveSessions.delete(id);
        return fail(new AppError('NO_LIVE_STREAM', probe.reason || '没有读到当前直播间，请先开播或点「探测直播间」'));
      }
      liveSessions.set(id, { id: String(finalId), at: now(), manual: Boolean(hint) });
      await log(id, 'info', 'live_id_ensure',
        (hint ? '手填直播间 ID 已校验通过：' : '探测到直播间：') + maskLiveStreamId(finalId));
      return ok({ ...liveView(id), manual: Boolean(hint) });
    });
  }

  async function init() {
    const loaded = await store.load();
    const base = defaultState();
    if (loaded.value && typeof loaded.value === 'object') {
      base.accounts = Array.isArray(loaded.value.accounts) ? loaded.value.accounts : [];
      base.tasks = Array.isArray(loaded.value.tasks) ? loaded.value.tasks : [];
      base.sessionInvalid = loaded.value.sessionInvalid && typeof loaded.value.sessionInvalid === 'object'
        ? loaded.value.sessionInvalid : {};
    }
    base.accounts = base.accounts
      .filter((a) => a && typeof a.id === 'string' && a.id)
      .map((a) => normalizeAccountRecord(a, now()));
    base.bootCount = (Number(loaded.value?.bootCount) || 0) + 1;
    base.startedAt = now();

    // 启动对账：上次进程留下的 running 任务一律中断。内存单例本身不残留占用，
    // 但任务记录会残留——不处理的话界面会显示一个永远不会结束的"进行中"。
    let interrupted = 0;
    for (const t of base.tasks) {
      if (t && t.status === 'running') {
        t.status = 'interrupted';
        t.endedAt = now();
        t.error = '进程重启，任务已中断（不会保留占用）';
        interrupted += 1;
      }
    }
    setState(base);
    locks.clear();
    // 登录态是否存在以磁盘为准（state.json 只是记录，不能拿它当"有 cookie"的证据）。
    for (const a of getState().accounts) {
      a.hasCookies = await secrets.has(a.id);
    }

    // 长驻任务：读台账 + 启动对账。上次进程留下的「运行中」在这里转成
    // 「已暂停（进程已退出）」，界面重开看到的是真实状态，不会残留幽灵运行态。
    const jobLoad = await jobs.load();
    if (jobLoad.recovered > 0) {
      await log(SYSTEM_ACCOUNT_ID, 'warn', 'job_recovered',
        '上次进程退出时有 ' + jobLoad.recovered + ' 个长驻任务仍在运行，已转为暂停（可从断点继续）',
        { recovered: jobLoad.recovered, torn: jobLoad.torn });
    }
    if (jobLoad.torn > 0) {
      await log(SYSTEM_ACCOUNT_ID, 'warn', 'job_journal_torn',
        '任务台账有 ' + jobLoad.torn + ' 行是写入中断留下的半截记录，已丢弃（不会当作完整记录使用）',
        { torn: jobLoad.torn });
    }

    await catalog.load();
    if (catalog.corrupt) {
      // 本地库损坏不能静默当成"空库"：用户会以为几百件商品凭空消失。
      await log(SYSTEM_ACCOUNT_ID, 'warn', 'catalog_corrupt',
        '本地商品库文件损坏，已备份原文件并按空库启动：' + String(catalog.corruptReason || '').slice(0, 160));
    }

    // 关键词库：损坏同样如实提示。丢关键词的后果是「采集跑起来却一个词都没有」，
    // 用户只会以为软件坏了，所以这条日志必须留。
    await collectionStore.load();
    if (collectionStore.corrupt) {
      await log(SYSTEM_ACCOUNT_ID, 'warn', 'collection_corrupt',
        '关键词库文件损坏，已备份原文件并按空库启动：' + String(collectionStore.corruptReason || '').slice(0, 160));
    }

    // 跟播配置库：关键词回复与场控文案，损坏也要如实提示（否则规则会「凭空消失」）。
    await replyStore.init();

    const statsLoaded = await stats.load();
    if (loaded.corrupt) {
      setLastError({ code: 'STATE_CORRUPT', message: loaded.reason, at: now() });
    } else if (statsLoaded.corrupt) {
      setLastError({ code: 'STATS_CORRUPT', message: statsLoaded.reason, at: now() });
    }

    await persist();
    await log(SYSTEM_ACCOUNT_ID, interrupted ? 'warn' : 'info', 'boot',
      '服务已启动；账号 ' + getState().accounts.length + ' 个'
      + (interrupted ? '；上次未结束的任务 ' + interrupted + ' 个已标记为中断' : ''),
      { accounts: getState().accounts.length, interrupted });
  }

  return {
    init, find, aggregateStats, sessionInvalidList, snapshot, accountView, runExclusive,
    openBackend, authorize, importCookies, cancelAuthorize, checkAccount, checkAll,
    removeAccount, onSessionInvalid, registerAbort, stopAccount, ensureLiveId,
  };
}
