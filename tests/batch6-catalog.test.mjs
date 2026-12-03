// P1-36：商品库「添加固定商品」遇到服务端中止分支时，不得清空视图、不得清掉用户输入。
import { createClientEnv, flush } from './_client-vm.mjs';
import { testAsync, assert, equal, summary } from './_harness.mjs';

async function setupFixed(payload) {
  const env = createClientEnv({
    route: (url) => (url.startsWith('/api/catalog/fixed/add') ? payload : { ok: true, data: {} }),
  });
  await flush();
  env.probe.catalog.account = '1';
  env.probe.catalog.view = { fixed: [{ relItemId: '1', title: '已固定商品' }], local: [] };
  env.el('fixed-id').value = '12345';
  env.fire('btn-fixed-add', 'click');
  await flush(24);
  return env;
}

await testAsync('P1-36 添加固定商品遇 stopped：保留输入、保留视图、提示中止原因', async () => {
  const env = await setupFixed({ ok: true, data: { stopped: true, message: '已停止' } });
  equal(env.el('fixed-id').value, '12345', '中止时不能清掉用户输入的 ID');
  assert(env.probe.catalog.view, '视图被清成了 undefined');
  equal(env.probe.catalog.view.fixed.length, 1, '中止时商品库表格不能被清空');
  assert(env.el('toast').textContent.includes('已停止'), '要提示中止原因：' + env.el('toast').textContent);
});

await testAsync('P1-36 响应缺 catalog 字段：也不许把视图抹成 undefined', async () => {
  const env = await setupFixed({ ok: true, data: { message: '没有找到这个商品', added: false } });
  assert(env.probe.catalog.view, '缺 catalog 的响应把视图清空了');
  equal(env.probe.catalog.view.fixed.length, 1, '原有固定商品不能被清掉');
  assert(env.el('toast').textContent.includes('没有找到这个商品'), '服务端提示要原样展示');
});

summary();
