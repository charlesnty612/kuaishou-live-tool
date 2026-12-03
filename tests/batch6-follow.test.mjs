// P0-16：手动回复是非幂等写，四种结果（sent / needs_confirm / rejected / aborted）
// 必须如实展示；只有「确认已发出」才清空输入。弹幕列表的回复标签也必须按 state 区分。
import { createClientEnv, flush } from './_client-vm.mjs';
import { testAsync, assert, equal, summary } from './_harness.mjs';

const replyRoute = (payload) => (url) => {
  if (url.startsWith('/api/follow/reply/manual')) {
    if (payload && payload.throw) throw new Error(payload.throw);
    return { ok: true, data: payload };
  }
  return { ok: true, data: {} };
};

async function setup(payload) {
  const env = createClientEnv({ route: replyRoute(payload) });
  await flush();
  env.probe.follow.account = '1';
  env.probe.follow.selectedCommentId = 'c1';
  env.el('manual-reply-text').value = '你好，这款还有货吗';
  return env;
}

async function sendManual(env) {
  env.fire('btn-manual-reply', 'click');
  await flush(24);
}

await testAsync('P0-16 手动回复 sent：弹成功并清空输入', async () => {
  const env = await setup({ state: 'sent', message: 'ok' });
  await sendManual(env);
  equal(env.el('manual-reply-text').value, '', '确认发出后才清空输入');
  equal(env.el('toast').textContent, '手动回复已发送');
  assert(env.el('toast').className.includes('ok'), '成功提示应是 ok 色');
  equal(env.el('manual-note').textContent, '已发送');
});

await testAsync('P0-16 手动回复 needs_confirm：明确待确认，且保留输入', async () => {
  const env = await setup({ state: 'needs_confirm', message: '结果未知，未重发' });
  await sendManual(env);
  equal(env.el('manual-reply-text').value, '你好，这款还有货吗', '待确认时必须保留用户原文');
  assert(env.el('toast').textContent.includes('待人工确认'), '提示要说清待确认：' + env.el('toast').textContent);
  assert(!env.el('toast').className.includes('ok'), '待确认不能弹成功色');
  assert(env.el('manual-note').textContent.includes('结果未知'), '说明区要写清可能已发出：' + env.el('manual-note').textContent);
});

await testAsync('P0-16 手动回复 rejected：弹失败并保留输入', async () => {
  const env = await setup({ state: 'rejected', message: '平台拒绝：内容含敏感词' });
  await sendManual(env);
  equal(env.el('manual-reply-text').value, '你好，这款还有货吗', '失败时输入必须保留，方便改词重试');
  assert(env.el('toast').textContent.includes('回复失败'), '失败 toast 缺失：' + env.el('toast').textContent);
  assert(env.el('toast').textContent.includes('敏感词'), '要带出服务端原因：' + env.el('toast').textContent);
  assert(env.el('manual-note').textContent.includes('回复失败'), '说明区要写明失败');
});

await testAsync('P0-16 手动回复 aborted：弹中止提示并保留输入', async () => {
  const env = await setup({ state: 'aborted', message: '评论发送已中止，未发出' });
  await sendManual(env);
  equal(env.el('manual-reply-text').value, '你好，这款还有货吗', '中止时输入必须保留');
  assert(env.el('toast').textContent.includes('中止'), '中止提示缺失：' + env.el('toast').textContent);
  assert(env.el('manual-note').textContent.includes('未发出'), '要明确这条没有发出');
});

await testAsync('P0-16 手动回复请求异常：不得弹成功、不得清空输入', async () => {
  const env = await setup({ throw: '网络连接被重置' });
  await sendManual(env);
  equal(env.el('manual-reply-text').value, '你好，这款还有货吗', '请求失败时输入必须保留');
  assert(!env.el('toast').className.includes('ok'), '异常时不能弹成功色');
  assert(env.el('toast').textContent.includes('网络连接被重置'), '要展示失败原因');
});

async function withView(env, state) {
  const es = env.eventSources[0];
  es.onmessage({ data: JSON.stringify({
    type: 'danmaku',
    payload: {
      accountId: '1',
      view: {
        seenCount: 1,
        lastComments: [{ commentId: 'c1', fromUserName: '观众', commentContent: '多少钱' }],
        autoReplies: [{ comment: { commentId: 'c1' }, kw: '多少钱', content: '99 元', state }],
      },
    },
  }) });
  await flush();
  return env.el('danmaku-list').innerHTML;
}

await testAsync('P0-16 弹幕标签：只有 sent 显示「已回复」，待确认/失败分别显示', async () => {
  const env = createClientEnv();
  await flush();
  env.probe.follow.account = '1';
  env.probe.state.data = {};

  const sent = await withView(env, 'sent');
  assert(sent.includes('已回复'), 'sent 应显示已回复：' + sent);

  const pending = await withView(env, 'needs_confirm');
  assert(pending.includes('待确认'), 'needs_confirm 应显示待确认：' + pending);
  assert(!pending.includes('已回复'), '待确认不能标成已回复');

  const failed = await withView(env, 'rejected');
  assert(failed.includes('回复失败'), 'rejected 应显示回复失败：' + failed);
  assert(!failed.includes('已回复'), '失败不能标成已回复');

  const aborted = await withView(env, 'aborted');
  assert(aborted.includes('回复中止'), 'aborted 应显示回复中止：' + aborted);
});

summary();
