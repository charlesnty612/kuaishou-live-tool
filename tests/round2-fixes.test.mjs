// 二期复审回归用例：覆盖 P0/P1/P2 核心修复点，防止再次回归。
import { test, testAsync, assert, equal, summary } from './_harness.mjs';
import { parseCookieJson } from '../miniapp/node/lib/cookie-import.mjs';
import { redactForLog, maskAccountLabel } from '../miniapp/node/lib/privacy.mjs';
import { planRebatchResume, planCollectionResume, RESUME_ACTION, RESUME_VERDICT } from '../miniapp/node/lib/job-reconcile.mjs';
import { createDanmakuPoller } from '../miniapp/node/lib/danmaku.mjs';
import { createCommentSender } from '../miniapp/node/lib/comment-service.mjs';
import { classifyWriteFailure, CART_WRITE } from '../miniapp/node/lib/shared/cart-outcome.mjs';
import { classifyCallError, applyShelfOne } from '../miniapp/node/lib/shelf-service.mjs';
import { SHELF_STATE } from '../miniapp/node/lib/shelf.mjs';
import { areaOverridesFromEnv } from '../miniapp/node/server.mjs';
import { ERROR_CODES } from '../miniapp/node/lib/ks-errors.mjs';
import { JobLedger } from '../miniapp/node/lib/job-ledger.mjs';
import { JOB_KINDS, JOB_STATUS } from '../miniapp/node/lib/jobs.mjs';

test('R2-P1-2 cookie-import 接受字符串负号 "-1" 会话 cookie，不误判过期', () => {
  const json = JSON.stringify([
    { name: 'userId', value: '123456', domain: '.kwaixiaodian.com', expires: '-1' },
    { name: 'kuaishou.shop.b_st', value: 'st_abc', domain: '.kwaixiaodian.com', expires: '-1' },
    { name: 'passToken', value: 'pt_abc', domain: '.kwaixiaodian.com', expirationDate: '-1.0' },
  ]);
  const r = parseCookieJson(json);
  equal(r.ok, true, '含 "-1" 会话 cookie 应解析成功');
  equal(r.value.expiredCount, 0, '不应误计过期');
  equal(r.value.cookies.length, 3, '三条会话 cookie 均应保留');
});

test('R2-P1-3 & P1-4 privacy 脱敏覆盖冒号非引号/转义引号，且 maskAccountLabel 幂等', () => {
  const s1 = redactForLog('Authorization: Bearer secret_token_123');
  assert(!s1.includes('secret_token_123'), 'Bearer 凭据必须脱敏：' + s1);
  equal(s1, 'Authorization: Bearer <redacted>', '应保留 Bearer 认证类型，不二次脱敏');
  const s2 = redactForLog('passToken: raw_secret_456');
  assert(!s2.includes('raw_secret_456'), '冒号分隔非引号凭据必须脱敏：' + s2);
  const s3 = redactForLog('{"cookie":"a=\\"1\\"; other=secret_789"}');
  assert(!s3.includes('secret_789'), '含转义引号的 JSON 凭据必须脱敏：' + s3);

  equal(maskAccountLabel(maskAccountLabel('__system__')), '系统', '系统账号二次脱敏必须幂等');
  equal(maskAccountLabel(maskAccountLabel('账号_99887766')), '账号_<redacted>', '平台派生账号二次脱敏必须幂等');
  equal(maskAccountLabel(maskAccountLabel('myshop1234')), 'mys****34', '普通账号二次脱敏必须幂等');
});

test('R2-P0-5 & P2-10 planRebatchResume 不超额下车、不踢刚上车新品、检出 add 变化', () => {
  const cursor = {
    liveStreamId: 9001,
    plan: { evict: [100, 101], add: [200, 201] },
    evictCursor: 1,
    addCursor: 0, // 100 已下车，200/201 均未上车（剩余下车配额仅 1 件）
    evicted: [100],
    added: [300], // 假设 300 为本轮已上车新品
    fixedIds: [],
  };
  const r = planRebatchResume({
    cursor,
    platform: { ok: true, ids: [300, 101, 400, 401], liveStreamId: 9001, reason: null },
  });
  assert(!r.plan.evict.includes(300), '本轮已上车新品 300 绝不能被排进下车队列');
  equal(r.plan.evict, [101], '剩余下车配额为 1 且优先保留原计划 101');
  equal(r.plan.add, [200, 201], '待上车项不得被截断丢失');
});

await testAsync('R2-P1-14 danmaku poller.run() 连续拉取失败达阈值后必须退出循环', async () => {
  let calls = 0;
  const poller = createDanmakuPoller({
    liveId: '9001', pollIntervalMs: 1, retryTimes: 0, retrySleepMs: 0, liveStoppedThreshold: 2,
    sleep: async () => {},
  });
  await poller.run({
    fetchComments: async () => {
      calls += 1;
      if (calls > 5) throw new Error('infinite_loop_guard');
      throw new Error('network_fail');
    },
  });
  equal(calls, 2, '达到 liveStoppedThreshold=2 后应退出循环');
});

await testAsync('R2-P2-15 comment-service reset() 同步清除 rateLimitUntil 冷却窗口', async () => {
  let t = 1000;
  let waited = 0;
  let n = 0;
  const sender = createCommentSender({
    now: () => t,
    sleep: async (ms) => { waited += ms; t += ms; },
    send: async () => {
      n += 1;
      if (n === 1) return { ok: false, error: { code: ERROR_CODES.RATE_LIMITED, message: '429', extra: { retryAfter: 30 } } };
      return { ok: true, value: { ok: true } };
    },
  });
  await sender.send({ liveId: 1, content: 'a' });
  sender.reset();
  waited = 0;
  const r2 = await sender.send({ liveId: 1, content: 'b' });
  equal(r2.state, 'sent');
  equal(waited, 0, 'reset 后不应再被旧 429 冷却阻塞');
});

await testAsync('R2-P2-6 BAD_REQUEST 归类为明确失败且缺 distributeItemId 不发请求', async () => {
  equal(classifyWriteFailure({ code: 'BAD_REQUEST', message: '缺参数' }).outcome, CART_WRITE.FAILED);
  equal(classifyCallError({ code: 'BAD_REQUEST', message: '缺参数' }).state, SHELF_STATE.FAILURE);
  let called = false;
  const out = await applyShelfOne({
    client: { saveShelfItem: async () => { called = true; return { ok: true }; } },
    relItemId: '1001',
    distributeItemId: '',
  });
  equal(called, false, '缺 distributeItemId 不应发出写请求');
  equal(out.state, SHELF_STATE.FAILURE);
  equal(out.writeCalls, 0);
});

test('R2-P2-1 areaOverridesFromEnv 支持 IPv6 [::1] 本地地址', () => {
  const out = areaOverridesFromEnv({ KUAISHOU_LIVE_TOOL_API_BASE_ZS: 'http://[::1]:18080/' });
  equal(out.zs, 'http://[::1]:18080', '应允许 IPv6 回环地址');
});

await testAsync('R2-PR-1 JobLedger.#save 并发保存：A 慢失败不得回滚覆盖 B 的成功写入', async () => {
  let rejectA;
  let calls = 0;
  const store = {
    async load() { return { records: [], torn: 0, lines: 0, missing: true }; },
    async put(rec) {
      calls += 1;
      if (calls === 1) return new Promise((_, rej) => { rejectA = rej; });
      return rec;
    },
    async compact() {},
  };
  const ledger = new JobLedger({ store });
  const pA = ledger.upsert({ kind: JOB_KINDS.rotation.kind, accountId: 'acc1', status: JOB_STATUS.RUNNING, message: 'A' });
  const pB = ledger.upsert({ kind: JOB_KINDS.rotation.kind, accountId: 'acc1', status: JOB_STATUS.PAUSED, message: 'B' });
  await pB;
  rejectA(new Error('disk full'));
  let failed = false;
  try { await pA; } catch { failed = true; }
  equal(failed, true, 'A 应正常抛出写失败');
  const cur = ledger.get(JOB_KINDS.rotation.kind, 'acc1');
  assert(cur && cur.message === 'B' && cur.status === JOB_STATUS.PAUSED, 'B 的成功写入不得被 A 的回滚冲掉');
});

summary();
