// 小黄车服务层：读车、上车、下车、讲解。
//
// 三条平台事实决定了这里的每个分支，改动前请先读一遍：
//
// 1) **写车非幂等**。cart_modify 超时/5xx 不等于平台没执行。所以：
//    - 失败时**绝不**自动再发一次 cart_modify；
//    - 唯一允许的收敛手段是**只读回查**（再读一次 onsale），按平台实际状态判定到底
//      生效没有；连回查都读不出来时，结论是「不知道」，而不是「失败」。
//    回查结论与本地原视图的关系：不知道时**保留本地原视图**（不把车判空），
//    也不谎报成功（那会把没上车的商品记成已上车，等于丢单）。
//
// 2) **快照过期要分级**。「已产生变更」/「请刷新」说明我们提交的车上快照与平台
//    不一致（讲解切换瞬间平台会瞬态变动）。这类失败允许做**一次**「重读快照 + 重试
//    同一个写」；连续多轮都发生且刷新也失败，才升级为「直播间/会话可能已失效」。
//    注意这不是「重放」：重试用的是**刚读回来的新快照**，目标状态与第一次不同。
//    单层限制（retried 标记）保证不会无限递归。
//
// 3) **讲解有覆盖语义 + 两条硬限制**。同品重复 start 返回 21（它已经在讲，视为成功、
//    不再重试）；两次 start 间隔不足会撞 120103005（必须退避一次再试，仍失败就跳过）。
import {
  CART_READ, CART_OP, CODE_ALREADY_EXPLAINING, CODE_EXPLAIN_TOO_FREQUENT,
  EXPLAIN_MIN_INTERVAL_MS, SNAPSHOT_STALE_INVALID_THRESHOLD,
  parseOnsale, explainingItemId, liveStreamIdFrom, cartErrorText, isSnapshotStale,
  isCapacityFull, parseNotOnShelfIds, classifyExplain, explainWaitMs, recomputeCartRetryTarget,
} from './cart.mjs';
import { isOk } from './result.mjs';

/** 回查结论。 */
export const RECHECK = Object.freeze({ ACHIEVED: 'achieved', NOT_ACHIEVED: 'not_achieved', UNKNOWN: 'unknown' });

/** 写车的结论：成功 / 明确失败 / 不知道（可能已生效）。 */
export const CART_WRITE = Object.freeze({ OK: 'ok', FAILED: 'failed', UNKNOWN: 'unknown' });

const defaultSleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/**
 * 读当前车上商品与成交件数。
 *
 * 返回 { ok, ids, sales, dupCount, reason }。ok=false 时**调用方必须整轮跳过**：
 * 把读失败当空车会让上层把已经在车上的商品再补一遍（风控面与丢单面同时被打开）。
 */
export async function readCart(client) {
  const res = await client.onsale();
  if (!isOk(res)) {
    return {
      ok: false, ids: [], sales: {}, dupCount: 0,
      reason: String(res.error?.message || '读小黄车失败（接口未成功）'),
      code: res.error?.code || null,
    };
  }
  const parsed = parseOnsale(res.value);
  return { ...parsed, code: parsed.ok ? null : 'CART_STRUCT', };
}

/**
 * 写车（ADD / REMOVE / MOVE）。一次调用 = 最多一次真实写入（快照过期时允许一次
 * 「重读快照后重试」，且只允许一层）。
 *
 * 返回：
 *   outcome   ok | failed | unknown
 *   errText   平台给的失败文案（ok 时为空）
 *   curIds    操作后车上快照（读不到时回退为传入的 afterIds / beforeIds）
 *   events    日志事件
 *   capacityFull / notOnShelf  供调用方做汇总与本地淘汰
 *   writeCalls 实际发出的写请求次数（用于测试守住「不重放」）
 */
export async function writeCart({
  client, liveStreamId, opType, beforeIds, afterIds, sleep = defaultSleep, log = () => {},
} = {}) {
  const events = [];
  let writeCalls = 0;
  let before = (Array.isArray(beforeIds) ? beforeIds : []).map(Number).filter(Number.isSafeInteger);
  const after = (Array.isArray(afterIds) ? afterIds : []).map(Number).filter(Number.isSafeInteger);
  // P0-1：首次快照与目标永久保留；重试只按新快照重算目标，绝不沿用旧 after。
  const origBefore = before.slice();
  let currentAfter = after.slice();

  // 结果车况：ADD/MOVE 的 afterIds 本身就是操作后的完整车况；
  // REMOVE 的 afterIds 是「本次要下车的列表」，操作后的车况 = 快照 - 待删。
  // 把两者混用会让界面上的「车上 N 件」显示成被删掉的那批数量。
  const remainingAfter = (snapshot, targetAfter) => {
    if (String(opType).toUpperCase() !== CART_OP.REMOVE) return targetAfter;
    const drop = new Set(targetAfter);
    return (Array.isArray(snapshot) ? snapshot : []).filter((x) => !drop.has(x));
  };

  const send = async (snapshot, targetAfter) => {
    writeCalls += 1;
    try {
      return await client.cartModify({ liveStreamId, opType, beforeIds: snapshot, afterIds: targetAfter });
    } catch (e) {
      // 替身抛异常也按「没拿到确认」处理，与 Result 失败同路。
      return { ok: false, error: { code: 'NETWORK_ERROR', message: String(e?.message || e) } };
    }
  };

  const res = await send(before, currentAfter);
  if (isOk(res)) {
    const body = res.value;
    const err = cartErrorText(body);
    if (!err && (Number(body?.result) === 1 || body?.result === '1')) {
      events.push({ kind: 'ok', detail: '' });
      return { outcome: CART_WRITE.OK, errText: '', curIds: remainingAfter(before, currentAfter), events, writeCalls, capacityFull: false, notOnShelf: [] };
    }
    if (err) {
      // 快照过期：允许重读快照后重试**一次**（用的是新快照，不是重放旧请求）。
      if (isSnapshotStale(err)) {
        const fresh = await readCart(client);
        if (!fresh.ok) {
          events.push({ kind: 'snapshot_stale_read_failed', detail: err });
          return {
            outcome: CART_WRITE.FAILED, errText: err, curIds: before, events,
            writeCalls, capacityFull: false, notOnShelf: [], snapshotStale: true, staleRefreshFailed: true,
          };
        }
        if (!fresh.ids.length) {
          events.push({ kind: 'snapshot_stale_empty', detail: err });
          return {
            outcome: CART_WRITE.FAILED, errText: err, curIds: before, events,
            writeCalls, capacityFull: false, notOnShelf: [], snapshotStale: true, staleRefreshFailed: true,
          };
        }
        // P0-1：按新快照重算目标；noop=目标已达成不再写，abort=成员已变放弃重试。
        const plan = recomputeCartRetryTarget({ opType, origBefore, origAfter: after, freshIds: fresh.ids });
        if (plan.action === 'noop') {
          events.push({ kind: 'snapshot_stale_already_achieved', detail: plan.reason });
          return { outcome: CART_WRITE.OK, errText: '', curIds: fresh.ids, events, writeCalls, capacityFull: false, notOnShelf: [] };
        }
        if (plan.action === 'abort') {
          events.push({ kind: 'snapshot_stale_abort', detail: plan.reason });
          return { outcome: CART_WRITE.FAILED, errText: plan.reason, curIds: fresh.ids, events, writeCalls, capacityFull: false, notOnShelf: [], snapshotStale: true };
        }
        events.push({ kind: 'snapshot_stale_retry', detail: '重读快照 ' + fresh.ids.length + ' 项后重试一次' });
        before = fresh.ids;
        currentAfter = plan.afterIds;
        const retry = await send(before, currentAfter);
        if (!isOk(retry)) {
          const c = classifyWriteFailure(retry.error);
          // 明确拒绝直接失败；其余（超时/未知）只读回查，绝不把非幂等写当没发生再发一次。
          if (c.outcome !== CART_WRITE.FAILED) {
            const verdict = await recheckCart(client, { opType, beforeIds: before, afterIds: currentAfter });
            events.push({ kind: 'recheck', detail: verdict.verdict });
            return {
              outcome: verdict.verdict === RECHECK.ACHIEVED ? CART_WRITE.OK
                : (verdict.verdict === RECHECK.NOT_ACHIEVED ? CART_WRITE.FAILED : CART_WRITE.UNKNOWN),
              errText: verdict.detail, curIds: verdict.curIds || before,
              events, writeCalls, capacityFull: false, notOnShelf: [], sessionInvalid: c.sessionInvalid,
            };
          }
          return { outcome: c.outcome, errText: c.errText, curIds: before, events, writeCalls, capacityFull: false, notOnShelf: [], sessionInvalid: c.sessionInvalid };
        }
        const retryBody = retry.value;
        const retryErr = cartErrorText(retryBody);
        if (retryErr) {
          return {
            outcome: CART_WRITE.FAILED, errText: retryErr, curIds: before, events, writeCalls,
            capacityFull: isCapacityFull(retryErr), notOnShelf: parseNotOnShelfIds(retryErr),
            snapshotStale: isSnapshotStale(retryErr),
          };
        }
        // 成功但没有明确 result=1：只读回查确认，不能凭「没报错」就当写成功。
        if (!(Number(retryBody?.result) === 1 || retryBody?.result === '1')) {
          const verdict = await recheckCart(client, { opType, beforeIds: before, afterIds: currentAfter });
          events.push({ kind: 'recheck', detail: verdict.verdict });
          return {
            outcome: verdict.verdict === RECHECK.ACHIEVED ? CART_WRITE.OK
              : (verdict.verdict === RECHECK.NOT_ACHIEVED ? CART_WRITE.FAILED : CART_WRITE.UNKNOWN),
            errText: verdict.detail, curIds: verdict.curIds || remainingAfter(before, currentAfter),
            events, writeCalls, capacityFull: false, notOnShelf: [],
          };
        }
        events.push({ kind: 'ok_after_retry', detail: '' });
        return { outcome: CART_WRITE.OK, errText: '', curIds: remainingAfter(before, currentAfter), events, writeCalls, capacityFull: false, notOnShelf: [] };
      }
      events.push({ kind: 'failed', detail: err });
      return {
        outcome: CART_WRITE.FAILED, errText: err, curIds: before, events, writeCalls,
        capacityFull: isCapacityFull(err), notOnShelf: parseNotOnShelfIds(err),
      };
    }
    // 没有 error_msg 但 result 也不是 1：平台没给明确结论。
    events.push({ kind: 'unknown', detail: '平台没有给出明确结果' });
    const verdict = await recheckCart(client, { opType, beforeIds: before, afterIds: currentAfter });
    events.push({ kind: 'recheck', detail: verdict.verdict });
    return {
      outcome: verdict.verdict === RECHECK.ACHIEVED ? CART_WRITE.OK
        : (verdict.verdict === RECHECK.NOT_ACHIEVED ? CART_WRITE.FAILED : CART_WRITE.UNKNOWN),
      errText: verdict.detail, curIds: verdict.curIds || before, events, writeCalls,
      capacityFull: false, notOnShelf: [],
    };
  }

  // 没拿到平台确认（超时 / 断连 / 5xx / 限流）：只读回查，绝不重发写请求。
  const c = classifyWriteFailure(res.error);
  events.push({ kind: 'no_confirmation', detail: c.errText });
  const verdict = await recheckCart(client, { opType, beforeIds: before, afterIds: currentAfter });
  events.push({ kind: 'recheck', detail: verdict.verdict });
  if (verdict.verdict === RECHECK.ACHIEVED) {
    return { outcome: CART_WRITE.OK, errText: '', curIds: verdict.curIds || remainingAfter(before, currentAfter), events, writeCalls, capacityFull: false, notOnShelf: [] };
  }
  if (verdict.verdict === RECHECK.NOT_ACHIEVED) {
    return {
      outcome: CART_WRITE.FAILED, errText: c.errText, curIds: verdict.curIds || before, events, writeCalls,
      capacityFull: false, notOnShelf: [], sessionInvalid: c.sessionInvalid,
    };
  }
  return {
    outcome: CART_WRITE.UNKNOWN, errText: c.errText, curIds: before, events, writeCalls,
    capacityFull: false, notOnShelf: [], sessionInvalid: c.sessionInvalid,
  };
}

/** 把一次写失败归类成 outcome。4xx = 平台明确拒绝；其余 = 不知道。 */
export function classifyWriteFailure(error) {
  const code = String(error?.code || '');
  const status = Number(error?.extra?.status);
  const msg = String(error?.message || '写车失败');
  if (code === 'SESSION_INVALID') return { outcome: CART_WRITE.FAILED, errText: msg, sessionInvalid: true };
  if (code === 'RATE_LIMITED') return { outcome: CART_WRITE.FAILED, errText: msg, sessionInvalid: false };
  if (code === 'HTTP_ERROR' && Number.isFinite(status) && status >= 400 && status < 500 && status !== 429) {
    return { outcome: CART_WRITE.FAILED, errText: msg, sessionInvalid: false };
  }
  if (code === 'PLATFORM_ERROR') {
    // 平台明确回了业务错误（有 error_msg），是确定的拒绝。
    return { outcome: CART_WRITE.FAILED, errText: msg, sessionInvalid: false };
  }
  return { outcome: CART_WRITE.UNKNOWN, errText: msg, sessionInvalid: false };
}

/**
 * 写车之后的**只读回查**：这次变更到底生效没有。
 *
 * 口径按 opType 不同（与平台语义一致）：
 *   ADD    本次**新增**的那批是否都在车上
 *   REMOVE 本次要下车的那批是否都不在车上
 *   MOVE   双方共有 id 的相对次序是否等于目标序
 *
 * 只比「本次变更涉及的部分」：拿整份 afterIds 去比，只要平台读数漏报一个
 * **操作前就有**的 id，就会把「其实已经上车」误判成「没上车」。
 */
export async function recheckCart(client, { opType, beforeIds, afterIds } = {}) {
  let fresh;
  try {
    fresh = await readCart(client);
  } catch (e) {
    return { verdict: RECHECK.UNKNOWN, detail: '回查读车失败: ' + String(e?.message || e), curIds: null };
  }
  if (!fresh.ok) return { verdict: RECHECK.UNKNOWN, detail: '回查读车失败: ' + fresh.reason, curIds: null };
  const cur = fresh.ids;
  const curSet = new Set(cur);
  const beforeSet = new Set((beforeIds || []).map(Number));
  const afterList = (afterIds || []).map(Number);

  if (opType === CART_OP.ADD) {
    const delta = afterList.filter((x) => !beforeSet.has(x));
    const missing = delta.filter((x) => !curSet.has(x));
    if (missing.length) {
      return { verdict: RECHECK.NOT_ACHIEVED, detail: '回查后本批 ' + missing.length + '/' + delta.length + ' 个仍不在车', curIds: cur };
    }
    return { verdict: RECHECK.ACHIEVED, detail: '回查后本批 ' + delta.length + ' 个均已在车', curIds: cur };
  }
  if (opType === CART_OP.REMOVE) {
    const still = afterList.filter((x) => curSet.has(x));
    if (still.length) {
      return { verdict: RECHECK.NOT_ACHIEVED, detail: '回查后本批 ' + still.length + '/' + afterList.length + ' 个仍在车', curIds: cur };
    }
    return { verdict: RECHECK.ACHIEVED, detail: '回查后本批 ' + afterList.length + ' 个均已不在车', curIds: cur };
  }
  if (opType === CART_OP.MOVE) {
    const afterSet = new Set(afterList);
    const want = afterList.filter((x) => curSet.has(x));
    const got = cur.filter((x) => afterSet.has(x));
    const same = want.length === got.length && want.every((x, i) => x === got[i]);
    return same
      ? { verdict: RECHECK.ACHIEVED, detail: '回查后共有商品次序与目标一致', curIds: cur }
      : { verdict: RECHECK.NOT_ACHIEVED, detail: '回查后共有商品次序仍不一致', curIds: cur };
  }
  return { verdict: RECHECK.UNKNOWN, detail: '未知操作类型: ' + String(opType), curIds: cur };
}

/**
 * 上车：把 ids 里还不在车上的追加到车尾（保序去重）。
 *
 * 请求语义：itemIds = 操作前完整快照；opItemIds = 操作后目标全量。
 * 只加「不在车上」的，重复点「上车」不会把同一件挂两次。
 */
export async function addToCart({ client, liveStreamId, ids = [], sleep = defaultSleep, log = () => {} } = {}) {
  const events = [];
  const fresh = await readCart(client);
  if (!fresh.ok) {
    return {
      outcome: CART_WRITE.FAILED, added: 0, ids: [], events,
      errText: '读车失败，本轮不上车：' + fresh.reason, writeCalls: 0, readFailed: true,
    };
  }
  const cur = fresh.ids;
  const onCar = new Set(cur);
  const wanted = [];
  for (const raw of ids) {
    const id = Number(raw);
    if (!Number.isSafeInteger(id)) continue;
    if (onCar.has(id) || wanted.includes(id)) continue;
    wanted.push(id);
  }
  if (!wanted.length) {
    return { outcome: CART_WRITE.OK, added: 0, ids: cur, events: [{ kind: 'noop', detail: '都已在车上' }], errText: '', writeCalls: 0 };
  }
  const target = cur.concat(wanted);
  const out = await writeCart({ client, liveStreamId, opType: CART_OP.ADD, beforeIds: cur, afterIds: target, sleep, log });
  return {
    outcome: out.outcome, added: out.outcome === CART_WRITE.OK ? wanted.length : 0,
    ids: out.curIds || cur, events: events.concat(out.events), errText: out.errText,
    writeCalls: out.writeCalls, curIdsBefore: cur, wanted,
    capacityFull: out.capacityFull, notOnShelf: out.notOnShelf,
    snapshotStale: out.snapshotStale, staleRefreshFailed: out.staleRefreshFailed,
    sessionInvalid: out.sessionInvalid,
  };
}

/**
 * 下车：把 ids 从车上移除。
 *
 * 请求语义：itemIds = 操作前完整快照；opItemIds = 本次要下车的列表。
 * 不在车上的 id 直接忽略（平台会把它当成「操作后仍有这个 id」而报快照不一致）。
 */
export async function removeFromCart({ client, liveStreamId, ids = [], sleep = defaultSleep, log = () => {} } = {}) {
  const fresh = await readCart(client);
  if (!fresh.ok) {
    return {
      outcome: CART_WRITE.FAILED, removed: 0, ids: [], events: [],
      errText: '读车失败，本轮不下车：' + fresh.reason, writeCalls: 0, readFailed: true,
    };
  }
  const cur = fresh.ids;
  const onCar = new Set(cur);
  const wanted = [];
  for (const raw of ids) {
    const id = Number(raw);
    if (!Number.isSafeInteger(id)) continue;
    if (!onCar.has(id) || wanted.includes(id)) continue;
    wanted.push(id);
  }
  if (!wanted.length) {
    return { outcome: CART_WRITE.OK, removed: 0, ids: cur, events: [{ kind: 'noop', detail: '都不在车上' }], errText: '', writeCalls: 0 };
  }
  const out = await writeCart({ client, liveStreamId, opType: CART_OP.REMOVE, beforeIds: cur, afterIds: wanted, sleep, log });
  // 结果车况由 writeCart 统一算（REMOVE 的 afterIds 是待删列表，不能当结果）。
  return {
    outcome: out.outcome, removed: out.outcome === CART_WRITE.OK ? wanted.length : 0,
    ids: out.curIds || cur, events: out.events, errText: out.errText,
    writeCalls: out.writeCalls, curIdsBefore: cur, wanted,
    snapshotStale: out.snapshotStale, staleRefreshFailed: out.staleRefreshFailed,
    sessionInvalid: out.sessionInvalid,
  };
}

/**
 * 开始讲解（覆盖语义：对下一个商品直接 start，不需要先结束上一个）。
 *
 * 平台限制（本轮硬要求，原样保留）：
 *   - 同品重复 start 返回 21 -> 视为「已在讲解中」，**成功**，不重试；
 *   - 两次 start 间隔 < 2.5 秒 -> 120103005；这里先按「距上次发送的间隔」补齐等待，
 *     万一仍撞上就按平台事实退避一次再试，再失败则跳过本商品（不硬撞）。
 *
 * 节流状态放在调用方传入的 throttle 上（同账号共享一个），不是每次 new 一个：
 * 否则两个入口各自算出 wait≈0，间隔看起来配了、实际没生效。
 */
export function createExplainThrottle({ minIntervalMs = EXPLAIN_MIN_INTERVAL_MS, now = () => Date.now(), sleep = defaultSleep } = {}) {
  return {
    minIntervalMs: Math.max(0, Number(minIntervalMs) || 0),
    lastSentAt: 0,
    now,
    sleep,
    async waitReady() {
      const wait = explainWaitMs(this.lastSentAt, this.now(), this.minIntervalMs);
      if (wait > 0) await this.sleep(wait);
      return wait;
    },
    markSent() { this.lastSentAt = this.now(); },
    reset() { this.lastSentAt = 0; },
  };
}

export async function explainItem({
  client, liveStreamId, itemId, throttle = null, backoffMs = 10000, sleep = defaultSleep, retryOnTooFast = true,
} = {}) {
  const events = [];
  const item = Number(itemId);
  if (!Number.isSafeInteger(item) || item <= 0) {
    return { ok: false, kind: 'failure', itemId: null, events, text: '商品 ID 不可用，未发讲解请求' };
  }
  const send = async () => {
    if (throttle) await throttle.waitReady();
    const res = await client.recordStart({ liveStreamId, itemId: item });
    if (throttle) throttle.markSent();
    return res;
  };

  let res = await send();
  if (!isOk(res)) {
    const code = res.error?.code;
    const status = Number(res.error?.extra?.status);
    if (code === 'INDETERMINATE_WRITE') {
      // 讲解是非幂等写：没拿到确认时不重发。只读回查「当前正在讲的是不是它」。
      const now = await currentExplaining(client);
      if (now === item) {
        events.push({ kind: 'recheck_achieved', detail: '回查后确认正在讲解' });
        return { ok: true, kind: 'success', itemId: item, events, text: '', rechecked: true };
      }
      events.push({ kind: 'unknown', detail: String(res.error?.message || '') });
      return { ok: false, kind: 'unknown', itemId: item, events, text: String(res.error?.message || '讲解结果未知') };
    }
    if (code === 'HTTP_ERROR' && Number.isFinite(status) && status >= 400 && status < 500) {
      return { ok: false, kind: 'failure', itemId: item, events, text: String(res.error?.message || '平台拒绝讲解请求') };
    }
    return { ok: false, kind: 'failure', itemId: item, events, text: String(res.error?.message || '讲解请求失败') };
  }

  let verdict = classifyExplain(res.value);
  if (verdict.kind === 'success' || verdict.kind === 'already') {
    return { ok: true, kind: verdict.kind, itemId: item, events, text: verdict.text || '' };
  }

  if (verdict.kind === 'tooFast' && retryOnTooFast) {
    // 平台明确说「太快」= 这次讲解**没有生效**（请求被拒），退避后重试一次是安全的。
    events.push({ kind: 'too_fast', detail: verdict.text });
    await sleep(Math.max(Number(backoffMs) || 0, EXPLAIN_MIN_INTERVAL_MS));
    res = await send();
    if (!isOk(res)) {
      return { ok: false, kind: 'failure', itemId: item, events, text: String(res.error?.message || '退避后仍失败') };
    }
    verdict = classifyExplain(res.value);
    if (verdict.kind === 'success' || verdict.kind === 'already') {
      events.push({ kind: 'ok_after_backoff', detail: verdict.text || '' });
      return { ok: true, kind: verdict.kind, itemId: item, events, text: verdict.text || '', retried: true };
    }
    events.push({ kind: 'too_fast_giveup', detail: verdict.text });
    return { ok: false, kind: verdict.kind, itemId: item, events, text: verdict.text };
  }

  return { ok: false, kind: verdict.kind, itemId: item, events, text: verdict.text };
}

/** 读「当前正在讲解的商品」。读不到返回 null（只用于显示与回查，不作为写依据）。 */
export async function currentExplaining(client) {
  const res = await client.waitOnSale();
  if (!isOk(res)) return null;
  return explainingItemId(res.value);
}

/** 探测当前直播间 ID。读不到返回 null，由调用方给出可读提示（绝不硬编码默认值）。 */
export async function detectLiveStreamId(client) {
  const res = await client.waitOnSale();
  if (!isOk(res)) {
    return { id: null, reason: String(res.error?.message || '探测直播间失败') };
  }
  const id = liveStreamIdFrom(res.value);
  return {
    id,
    reason: id === null ? '没有读到当前直播间：请确认直播已经开播（开播后平台有几十秒延迟），并确认选的是正在开播的那个账号' : null,
  };
}

/**
 * 快照过期失败计数器：连续多少轮「快照过期且刷新失败」。
 *
 * 用途只有一个——达到阈值时把结论升级为「直播间或登录态可能已失效」，
 * 提示用户重新扫码/换直播间，而不是让写车在一整场里无声地全部失败。
 * 单轮瞬态（刷新重试成功）不计数。
 */
export function createSnapshotTracker({ threshold = SNAPSHOT_STALE_INVALID_THRESHOLD } = {}) {
  return {
    threshold: Math.max(1, Number(threshold) || 1),
    count: 0,
    note(outcome) {
      if (outcome && outcome.snapshotStale && outcome.outcome !== CART_WRITE.OK) this.count += 1;
      else if (outcome && outcome.outcome === CART_WRITE.OK) this.count = 0;
      return this.count;
    },
    reached() { return this.count >= this.threshold; },
    reset() { this.count = 0; },
  };
}

export { CART_READ, CODE_ALREADY_EXPLAINING, CODE_EXPLAIN_TOO_FREQUENT, EXPLAIN_MIN_INTERVAL_MS };
