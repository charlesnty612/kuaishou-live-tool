// 前端行为测试：在 vm 沙箱里真正执行拼接后的前端源码，驱动交互并断言可见副作用。
// 静态正则测试只能证明「文案在源码里」，这类测试证明「点了按钮真的会发请求/刷新」。
import { testAsync, assert, equal, summary } from './_harness.mjs';
import { createClientEnv, flush } from './_client-vm.mjs';

const LOCAL_ROWS = [
  { relItemId: 101, title: '商品101', soldCount: '9' },
  { relItemId: 102, title: '商品102', soldCount: '9' },
];

const stateData = {
  accounts: [{ id: 'a1', nickname: '店A', status: 'online' }],
  live: {}, rotation: {}, rebatch:{}, stock: {}, jobs: [],
  fieldMsgs: {}, replyKeywords: {}, danmaku: {}, shelfOwner: {},
};

function makeRoute(overrides = {}) {
  return (url, init) => {
    const path = url.split('?')[0];
    if (path === '/api/state') return { ok: true, data: stateData };
    if (path === '/api/logs') return { ok: true, data: { rows: [], stats: {} } };
    // 本地库由服务端下发：测试不手工改 catalog.view，避免与 loadCatalog 的异步落定竞态。
    if (path === '/api/catalog') return { ok: true, data: { local: LOCAL_ROWS, fixed: [], counts: { local: LOCAL_ROWS.length } } };
    if (overrides[path]) return overrides[path](init);
    return { ok: true, data: {} };
  };
}

async function envWith(overrides = {}) {
  const env = createClientEnv({ route: makeRoute(overrides), confirm: () => true });
  await flush(40); // 等首轮 loadState/loadCatalog 落定，避免与后续交互竞态
  env.probe.live.account = 'a1';
  env.probe.catalog.account = 'a1';
  env.fetchCalls.length = 0;
  return env;
}

// ---------------------------------------------------------------------------
// P1-6：写后自动读车不能被 busy 锁挡住
// ---------------------------------------------------------------------------
await testAsync('P1-6 addPickToCart 写完车后确实发出读车请求，且不误弹 busy 提示', async () => {
  const env = await envWith({
    '/api/cart/add': () => ({ ok: true, data: { ok: true, outcome: 'ok', added: 1, ids: [101], message: '上车 +1 件' } }),
    '/api/cart': () => ({ ok: true, data: { ok: true, items: [{ relItemId: 101, sold: 0, title: '商品101' }] } }),
  });
  env.probe.catalog.localPicked.add('101');
  await env.probe.addPickToCart();
  await flush();
  const reads = env.calls('/api/cart?');
  assert(reads.length >= 1, '写车后没有发出 /api/cart 读车请求（实际 ' + reads.length + ' 次）');
  assert(!env.el('toast').textContent.includes('上一个操作还没结束'), '写后自动读车被 busy 锁误挡：' + env.el('toast').textContent);
});

await testAsync('P1-6 removePickFromCart 写完车后确实发出读车请求', async () => {
  const env = await envWith({
    '/api/cart/remove': () => ({ ok: true, data: { ok: true, outcome: 'ok', removed: 1, ids: [], message: '下车 1 件' } }),
    '/api/cart': () => ({ ok: true, data: { ok: true, items: [] } }),
  });
  env.probe.live.cartPicked.add('101');
  await env.probe.removePickFromCart();
  await flush();
  assert(env.calls('/api/cart?').length >= 1, '下车后没有发出读车请求');
  assert(!env.el('toast').textContent.includes('上一个操作还没结束'), '下车后被 busy 锁误挡');
});

await testAsync('P1-6 settleCart(false) 结算后确实发出读车请求', async () => {
  const env = await envWith({
    '/api/cart/settle': () => ({ ok: true, data: { ok: true, message: '结算完成', plan: { upgrade: [], remove: [], unknown: [] } } }),
    '/api/cart': () => ({ ok: true, data: { ok: true, items: [] } }),
  });
  await env.probe.settleCart(false);
  await flush();
  assert(env.calls('/api/cart?').length >= 1, '结算后没有发出读车请求');
  assert(!env.el('toast').textContent.includes('上一个操作还没结束'), '结算后被 busy 锁误挡');
});

// ---------------------------------------------------------------------------
// P2-11：读车后必须裁剪 cartPicked 里的残留 ID
// ---------------------------------------------------------------------------
await testAsync('P2-11 读车后 cartPicked 自动裁掉已不在车上的商品', async () => {
  const env = await envWith({
    '/api/cart': () => ({ ok: true, data: { ok: true, items: [{ relItemId: 102, sold: 0, title: '商品102' }] } }),
  });
  env.probe.live.cartPicked.add('101');
  env.probe.live.cartPicked.add('102');
  await env.probe.readCartNow();
  await flush();
  const picked = [...env.probe.live.cartPicked];
  assert(!picked.includes('101'), '已不在车上的 101 没有被裁掉（残留：' + JSON.stringify(picked) + '）');
  assert(picked.includes('102'), '仍在车上的 102 被误裁掉了');
});

await testAsync('P2-11 读车失败时不裁剪 cartPicked（读不到 ≠ 都没了）', async () => {
  const env = await envWith({
    '/api/cart': () => ({ ok: true, data: { ok: false, reason: '读不到车况' } }),
  });
  env.probe.live.cartPicked.add('101');
  await env.probe.readCartNow();
  await flush();
  assert(env.probe.live.cartPicked.has('101'), '读车失败时不该清掉勾选状态');
});

// ---------------------------------------------------------------------------
// P1-8：本地库账号与中控账号不一致时，禁止跨账号写，并防止视图污染
// ---------------------------------------------------------------------------
await testAsync('P1-8 选品账号与中控账号不一致时 shelveSelected 不发写请求并给出提示', async () => {
  const env = await envWith({
    '/api/cart/shelve': () => ({ ok: true, data: { rows: [], succeeded: 1, failed: 0, unknown: 0, message: '上架完成' } }),
  });
  env.probe.catalog.account = 'a1';
  env.probe.live.account = 'a2'; // 中控切到了另一个账号
  env.probe.catalog.localPicked.add('101');
  await env.probe.shelveSelected();
  await flush();
  equal(env.calls('/api/cart/shelve').length, 0, '账号不一致时仍然发了上架写请求');
  assert(env.el('toast').textContent.includes('不一致'), '缺少账号不一致的可执行提示：' + env.el('toast').textContent);
});

await testAsync('P1-8 选品账号与中控账号不一致时 addPickToCart 不发写请求并给出提示', async () => {
  const env = await envWith({
    '/api/cart/add': () => ({ ok: true, data: { ok: true, outcome: 'ok', added: 1, ids: [101], message: '上车 +1 件' } }),
  });
  env.probe.catalog.account = 'a1';
  env.probe.live.account = 'a2';
  env.probe.catalog.localPicked.add('101');
  await env.probe.addPickToCart();
  await flush();
  equal(env.calls('/api/cart/add').length, 0, '账号不一致时仍然发了上车写请求');
  assert(env.el('toast').textContent.includes('不一致'), '缺少账号不一致的可执行提示：' + env.el('toast').textContent);
});

await testAsync('P1-8 账号一致时照常写车（不误拦）', async () => {
  const env = await envWith({
    '/api/cart/add': () => ({ ok: true, data: { ok: true, outcome: 'ok', added: 1, ids: [101], message: '上车 +1 件' } }),
    '/api/cart': () => ({ ok: true, data: { ok: true, items: [{ relItemId: 101, sold: 0, title: '商品101' }] } }),
  });
  env.probe.catalog.account = 'a1';
  env.probe.live.account = 'a1';
  env.probe.catalog.localPicked.add('101');
  await env.probe.addPickToCart();
  await flush();
  equal(env.calls('/api/cart/add').length, 1, '账号一致时不该被拦下');
});

await testAsync('P1-8 响应里的 accountId 与本地库账号不符时不覆写 catalog.view', async () => {
  const env = await envWith({
    '/api/cart/shelve': () => ({ ok: true, data: { rows: [], succeeded: 1, failed: 0, unknown: 0, message: '上架完成', accountId: 'a2', catalog: { local: [{ relItemId: 999, title: '别的账号的商品' }] } } }),
  });
  env.probe.catalog.account = 'a1';
  env.probe.live.account = 'a1';
  env.probe.catalog.localPicked.add('101');
  const before = env.probe.catalog.view;
  await env.probe.shelveSelected();
  await flush();
  equal(env.probe.catalog.view, before, '别人的账号视图被覆写到了本地库视图上');
});

summary();
