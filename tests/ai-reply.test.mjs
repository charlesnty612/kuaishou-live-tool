// AI 自动回复回归测试：模型校验 / 策略判定 / 启停与中止 / 配置持久化 / 弹幕联动 / HTTP 路由 / UI 契约。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, testAsync, assert, equal, throws, tempDir, summary } from './_harness.mjs';
import { clientSource } from './_client-source.mjs';
import {
  AIReplyEngine, normalizeModelSelection, shouldReply, buildPrompt,
} from '../miniapp/node/lib/ai-reply.mjs';
import { LiveAssistantDomain } from '../miniapp/node/lib/domain.mjs';
import { start } from '../miniapp/node/server.mjs';
import { ok, fail, AppError } from '../miniapp/node/lib/result.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const flush = async (n = 8) => { for (let i = 0; i < n; i += 1) await Promise.resolve(); };

test('miniapp.json 声明 agent.run 权限', () => {
  const mini = JSON.parse(readFileSync(path.join(ROOT, 'miniapp/miniapp.json'), 'utf8'));
  assert(Array.isArray(mini.permissions?.agent) && mini.permissions.agent.includes('run'), '缺少 permissions.agent=["run"]');
});

test('normalizeModelSelection：对象校验与字符串拒绝', () => {
  equal(normalizeModelSelection(null).ok, true);
  equal(normalizeModelSelection(null).value, null);
  equal(normalizeModelSelection('[object Object]').ok, false);
  equal(normalizeModelSelection({}).ok, false);
  equal(normalizeModelSelection([]).ok, false);
  const g = normalizeModelSelection({
    providerId: 'minimax', modelId: 'MiniMax-M3.1-Flash', variant: 'thinking', thinking: { effort: 'high' },
  });
  equal(g.ok, true);
  equal(g.value.providerId, 'minimax');
  equal(g.value.modelId, 'MiniMax-M3.1-Flash');
  equal(g.value.variant, 'thinking');
  equal(g.value.thinking.effort, 'high');
});

test('shouldReply：排除词优先于触发词，兼容快手弹幕字段', () => {
  equal(shouldReply({}, { commentContent: '   ' }).reason, 'empty');
  equal(shouldReply({ triggerKeywords: ['价格'], excludeKeywords: ['退款'] }, { commentContent: '价格多少能退款吗' }).reason, 'excluded');
  equal(shouldReply({ triggerKeywords: ['价格'] }, { commentContent: '你好' }).reason, 'no-keyword-match');
  equal(shouldReply({ triggerKeywords: ['价格'] }, { commentContent: '这个价格多少' }).reply, true);
  equal(shouldReply({}, { commentContent: '主播好' }).reply, true);
  assert(buildPrompt('', '多少钱', { nickName: '小王' }).includes('快手直播间主播助理'));
});

await testAsync('AIReplyEngine：默认不传 model、选模型传对象、复用 sessionId、空文本失败', async () => {
  const calls = [];
  const fakeAgent = {
    run: async (input) => { calls.push(input); return { sessionId: 'sess-1', status: 'finished', text: '拍一号链接哦' }; },
  };
  const e = new AIReplyEngine({ agent: fakeAgent, send: async () => ok(true) });
  const r1 = await e.generate({ commentContent: '怎么拍', fromUserName: '小王' });
  equal(r1.ok, true);
  equal(r1.value, '拍一号链接哦');
  equal(calls[0].model, undefined);

  e.setConfig({ model: { providerId: 'minimax', modelId: 'MiniMax-M3' } });
  await e.generate({ commentContent: '有运费险吗', fromUserName: '小王' });
  equal(calls[1].model.providerId, 'minimax');
  equal(calls[1].model.modelId, 'MiniMax-M3');
  equal(calls[1].sessionId, 'sess-1');

  let threw = '';
  try { e.setConfig({ model: 'minimax/M3' }); } catch (err) { threw = err.message; }
  assert(threw.includes('不接受字符串'));

  const eEmpty = new AIReplyEngine({ agent: { run: async () => ({ status: 'finished', text: '  ' }) } });
  const rEmpty = await eEmpty.generate({ commentContent: 'hi' });
  equal(rEmpty.ok, false);
  assert(/未返回可用文本/.test(rEmpty.error.message));
});

await testAsync('AIReplyEngine：停止中止在途生成且不发送、不入待确认、阻断 confirm', async () => {
  const pendingResolvers = [];
  let abortedFlag = false;
  const sends = [];
  const gatedAgent = {
    run: (_input, opts) => new Promise((resolve) => {
      opts?.signal?.addEventListener?.('abort', () => { abortedFlag = true; });
      pendingResolvers.push(resolve);
    }),
  };
  const e = new AIReplyEngine({
    agent: gatedAgent,
    send: async (cand) => { sends.push(cand.reply); return ok(true); },
  });
  e.setConfig({ autoSend: true, perMinute: 30 });
  e.start({ accountId: 'acc1' });

  const p = e.onComment({ commentId: 'c1', commentContent: '多少钱', fromUserName: '小李' }, { accountId: 'acc1' });
  await flush();
  e.stop();
  equal(abortedFlag, true);
  // 即使不听话的 Agent 在 stop 后仍 resolve，代次检查也必须挡住发送
  pendingResolvers.forEach((fn) => fn({ sessionId: 's', status: 'finished', text: '十九块九' }));
  await p;
  equal(sends.length, 0);
  equal(e.snapshot().pending.length, 0);

  // 非自动发送：生成候选后 stop，confirm 必须被阻断且不丢候选
  e.setConfig({ autoSend: false });
  e.start({ accountId: 'acc1' });
  const p2 = e.onComment({ commentId: 'c2', commentContent: '发什么快递', fromUserName: '小张' }, { accountId: 'acc1' });
  await flush();
  pendingResolvers[pendingResolvers.length - 1]({ sessionId: 's2', status: 'finished', text: '默认中通快递' });
  await p2;
  equal(e.snapshot().pending.length, 1);
  const candId = e.snapshot().pending[0].id;
  e.stop();
  const cRes = await e.confirm(candId);
  equal(cRes.ok, false);
  assert(/已停止/.test(cRes.error.message));
  equal(e.snapshot().pending.length, 1);
  equal(sends.length, 0);
});

await testAsync('AIReplyEngine：SEND_UNCONFIRMED 标记待核查不自动重试', async () => {
  const e = new AIReplyEngine({
    agent: { run: async () => ({ sessionId: 's1', status: 'finished', text: '有现货' }) },
    send: async () => fail(new AppError('SEND_UNCONFIRMED', '结果未知，未重发')),
  });
  e.setConfig({ autoSend: true, perMinute: 30 });
  e.start({ accountId: 'acc1' });
  await e.onComment({ commentId: 'c3', commentContent: '有现货吗', fromUserName: '小赵' }, { accountId: 'acc1' });
  const snap = e.snapshot();
  equal(snap.stats.sent, 0);
  equal(snap.stats.failed, 1);
  equal(snap.pending.length, 1);
  equal(snap.pending[0].unconfirmed, true);
});

await testAsync('Domain + 弹幕联动：关键词优先短路 AI，未命中走 AI，重启回灌配置不自启', async () => {
  const t = tempDir('ks-ai-domain-');
  try {
    const aiCalls = [];
    const sentComments = [];
    const fakeAgent = {
      models: async () => ({ default: { providerId: 'minimax', modelId: 'MiniMax-M3' }, models: [{ providerId: 'minimax', modelId: 'MiniMax-M3', displayName: 'MiniMax M3' }] }),
      run: async (input) => { aiCalls.push(input); return { sessionId: 's-live', status: 'finished', text: '亲这是纯棉的哦' }; },
    };
    let polledOnce = false;
    const clientFactory = () => ({
      fetchLatestComments: async () => {
        if (polledOnce) return ok([]);
        polledOnce = true;
        return ok([
          { commentId: '101', fromUserId: 'u1', fromUserName: '买家A', commentContent: '拍了' },
          { commentId: '102', fromUserId: 'u2', fromUserName: '买家B', commentContent: '这是什么面料' },
        ]);
      },
      commentPublish: async ({ commentContent }) => { sentComments.push(commentContent); return ok({ result: 1 }); },
      checkLiveStatus: async () => ok({ liveStreamId: '888888' }),
    });

    const d1 = new LiveAssistantDomain({
      dataDir: t.dir, agent: fakeAgent, clientFactory,
      followSleep: async () => {},
    });
    await d1.init();
    // 写入一个带 cookie 的测试账号
    d1.state.accounts.push({ id: 'acc-1', label: '测试号', nickname: '主播', status: 'online', hasCookies: true });
    await d1.secrets.save('acc-1', [{ name: 'userId', value: '999999' }]);
    d1.liveSessions.set('acc-1', { id: '888888', at: Date.now() });

    await d1.addKeywordReply({ accountId: 'acc-1', keyword: '拍了', replyContent: '感谢下单' });
    const cfgRes = await d1.aiSetConfig({
      autoSend: true, prompt: '简短友好回答', triggerKeywords: [], excludeKeywords: ['退货'],
      perMinute: 10, model: { providerId: 'minimax', modelId: 'MiniMax-M3' },
    });
    equal(cfgRes.ok, true);

    const startRes = await d1.aiStart({ accountId: 'acc-1' });
    equal(startRes.ok, true);
    equal(startRes.value.running, true);

    const dmRes = await d1.startDanmaku({ accountId: 'acc-1' });
    equal(dmRes.ok, true);
    await new Promise((r) => setTimeout(r, 80));

    // 评论 101 命中关键词「拍了」→ 固定话术发送，AI 不应被调用；评论 102 未命中 → AI 回复发送
    equal(aiCalls.length, 1);
    assert(aiCalls[0].text.includes('这是什么面料'));
    assert(sentComments.some((s) => s.includes('感谢下单')));
    assert(sentComments.some((s) => s.includes('亲这是纯棉的哦')));

    const modelsRes = await d1.aiModels();
    equal(modelsRes.ok, true);
    equal(modelsRes.value.models.length, 1);

    await d1.dispose();

    // 重启新实例：配置回灌成功，但 running 必须为 false
    const d2 = new LiveAssistantDomain({ dataDir: t.dir, agent: fakeAgent, clientFactory });
    await d2.init();
    const snap2 = d2.snapshot().ai;
    equal(snap2.prompt, '简短友好回答');
    equal(snap2.autoSend, true);
    equal(snap2.perMinute, 10);
    equal(snap2.model.modelId, 'MiniMax-M3');
    equal(snap2.running, false);
    equal(snap2.enabled, false);
    await d2.dispose();
  } finally {
    t.cleanup();
  }
});

await testAsync('HTTP 路由：/api/ai/* 全链路可用', async () => {
  const t = tempDir('ks-ai-http-');
  const fakeAgent = {
    models: async () => ({ default: { providerId: 'minimax', modelId: 'M3' }, models: [{ providerId: 'minimax', modelId: 'M3', displayName: 'M3' }] }),
    run: async () => ({ sessionId: 's1', status: 'finished', text: '欢迎光临' }),
  };
  const srv = await start({
    listen: { host: '127.0.0.1', port: 0 },
    dataDir: t.dir,
    pluginRoot: ROOT,
    agent: fakeAgent,
  });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const post = async (p, body) => {
      const r = await fetch(base + p, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-miniapp-request': '1' },
        body: JSON.stringify(body || {}),
      });
      return { status: r.status, json: await r.json() };
    };
    const g1 = await (await fetch(base + '/api/ai')).json();
    equal(g1.ok, true);
    equal(g1.data.running, false);

    const m1 = await (await fetch(base + '/api/ai/models')).json();
    equal(m1.ok, true);
    equal(m1.data.models[0].modelId, 'M3');

    const c1 = await post('/api/ai/config', { config: { prompt: '路由测试', perMinute: 8, model: { providerId: 'minimax', modelId: 'M3' } } });
    equal(c1.status, 200);
    equal(c1.json.data.prompt, '路由测试');

    const s1 = await post('/api/ai/stop', {});
    equal(s1.status, 200);
    equal(s1.json.data.running, false);
  } finally {
    await srv.dispose();
    t.cleanup();
  }
});

await testAsync('AIReplyEngine：回合未 finished / 停在问卷上时绝不发送（status 与 pendingQuestion 守卫）', async () => {
  const sent = [];
  const cases = [
    ['error 带文本', { sessionId: 's', status: 'error', text: '半截失败回复', error: { code: 'X' } }],
    ['aborted 非我方中止', { sessionId: 's', status: 'aborted', text: '半截中止回复' }],
    ['停在问卷上', { sessionId: 's', status: 'finished', text: '未完成的半截回答', pendingQuestion: { requestId: 'q1', request: { steps: [] } } }],
  ];
  for (const [label, result] of cases) {
    const e = new AIReplyEngine({
      agent: { run: async () => result },
      send: async (c) => { sent.push(c.reply); return ok(true); },
    });
    e.setConfig({ autoSend: true, perMinute: 30 });
    e.start({ accountId: 'acc1' });
    await e.onComment({ commentId: 'c-' + label, commentContent: '多少钱', fromUserName: 'A' }, { accountId: 'acc1' });
    const snap = e.snapshot();
    equal(sent.length, 0, label + '：不应发送');
    equal(snap.stats.sent, 0, label + '：sent 必须为 0');
    equal(snap.stats.generated, 0, label + '：generated 必须为 0');
    equal(snap.stats.failed, 1, label + '：应记一次失败');
    equal(snap.pending.length, 0, label + '：不应进待确认');
    assert(snap.lastError && snap.lastError.message, label + '：必须留痕失败原因');
  }
});

await testAsync('AIReplyEngine：权限被拒优先于 abort 判定并留痕（不能记成跳过）', async () => {
  const e = new AIReplyEngine({
    agent: { run: async () => { throw { code: 'PERMISSION_DENIED', message: '回合已中止' }; } },
    send: async () => ok(true),
  });
  e.setConfig({ autoSend: true, perMinute: 30 });
  e.start({ accountId: 'acc1' });
  await e.onComment({ commentId: 'p1', commentContent: '多少钱', fromUserName: 'A' }, { accountId: 'acc1' });
  const snap = e.snapshot();
  equal(snap.stats.failed, 1, '权限被拒必须记失败');
  equal(snap.stats.skipped, 0, '不能被 abort 正则误判成跳过');
  equal(snap.lastError.code, 'PERMISSION_DENIED');
  assert(/agent:run/.test(snap.lastError.message), '必须提示去插件详情开 agent:run');
});

await testAsync('AIReplyEngine：unconfirmed 候选 confirm 拒绝且不重发', async () => {
  const sent = [];
  const e = new AIReplyEngine({
    agent: { run: async () => ({ sessionId: 's', status: 'finished', text: '有现货' }) },
    send: async (c) => {
      sent.push(c.reply);
      return sent.length === 1 ? fail(new AppError('SEND_UNCONFIRMED', '结果未知')) : ok(true);
    },
  });
  e.setConfig({ autoSend: true, perMinute: 30 });
  e.start({ accountId: 'acc1' });
  await e.onComment({ commentId: 'u1', commentContent: '有现货吗', fromUserName: 'C' }, { accountId: 'acc1' });
  const pend = e.snapshot().pending;
  equal(pend.length, 1);
  equal(pend[0].unconfirmed, true);
  const r = await e.confirm(pend[0].id);
  equal(r.ok, false, '未确认候选必须拒绝确认');
  equal(r.error.code, 'AI_CANDIDATE_UNCONFIRMED');
  equal(sent.length, 1, '绝不能重发第二次');
  equal(e.snapshot().pending.length, 1, '候选必须留在列表里供人工核查');
});

test('AIReplyEngine：maxConcurrent 固定单并发，回灌忽略持久化旧值', () => {
  const e = new AIReplyEngine({ agent: { run: async () => ({ status: 'finished', text: 'x' }) } });
  equal(e.snapshot().maxConcurrent, 1);
  e.setConfig({ maxConcurrent: 1 });
  equal(e.snapshot().maxConcurrent, 1, '传 1 视为幂等');
  throws(() => e.setConfig({ maxConcurrent: 2 }), '单并发');
  throws(() => e.setConfig({ maxConcurrent: 5 }), '单并发');
  e.applyPersisted({ prompt: 'p', maxConcurrent: 5 });
  equal(e.snapshot().maxConcurrent, 1, '持久化旧值不得抬高并发');
  equal(e.snapshot().prompt, 'p');
});

test('buildPrompt：无论是否自定义提示词都固定禁工具', () => {
  const a = buildPrompt('', '多少钱', { nickName: '小王' });
  const b = buildPrompt('只回答价格', '多少钱', { nickName: '小王' });
  assert(a.includes('不要调用任何工具') && b.includes('不要调用任何工具'), '两种提示词都必须禁工具');
  assert(b.includes('只回答价格'));
});

await testAsync('HTTP 路由：/api/ai/start、/confirm、/reject 写路由存在且语义正确', async () => {
  const t = tempDir('ks-ai-http2-');
  const fakeAgent = {
    models: async () => ({ default: { providerId: 'minimax', modelId: 'M3' }, models: [{ providerId: 'minimax', modelId: 'M3' }] }),
    run: async () => ({ sessionId: 's1', status: 'finished', text: '欢迎光临' }),
  };
  const srv = await start({ listen: { host: '127.0.0.1', port: 0 }, dataDir: t.dir, pluginRoot: ROOT, agent: fakeAgent });
  try {
    const base = 'http://127.0.0.1:' + srv.port;
    const post = async (p, body) => {
      const r = await fetch(base + p, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-miniapp-request': '1' },
        body: JSON.stringify(body || {}),
      });
      return { status: r.status, json: await r.json() };
    };
    const st = await post('/api/ai/start', { accountId: 'no-such-account' });
    equal(st.json.ok, false, '未知账号必须拒绝启动');
    assert(st.status >= 400 && st.status < 500, '应是 4xx 业务拒绝而不是 404/500：' + st.status);
    const cf = await post('/api/ai/confirm', { id: 'nope' });
    equal(cf.json.ok, false, '不存在的候选必须拒绝确认');
    const rj = await post('/api/ai/reject', { id: 'nope' });
    equal(rj.status, 200);
    equal(rj.json.ok, true, '忽略不存在的候选是幂等成功');
  } finally {
    await srv.dispose();
    t.cleanup();
  }
});
test('前端 UI 契约：AI 自动回复 Tab 与核心控件完整、无内联事件', () => {
  const html = readFileSync(path.join(ROOT, 'miniapp/client/index.html'), 'utf8');
  const js = clientSource();
  for (const id of ['follow-tab-ai', 'btn-ai-start', 'btn-ai-stop', 'btn-ai-save', 'btn-ai-models', 'ai-model', 'ai-prompt', 'ai-pending', 'ai-stats']) {
    assert(html.includes('id="' + id + '"'), '缺少控件：' + id);
  }
  assert(html.includes('data-tab="ai"'), '缺少 AI Tab 按钮');
  assert(js.includes('/api/ai/config') && js.includes('/api/ai/start') && js.includes('/api/ai/models'));
});

summary();
