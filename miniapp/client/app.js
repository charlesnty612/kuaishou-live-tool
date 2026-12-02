// 前端：状态一律以服务端接口为准，本地只做展示与「已选中」这类临时交互状态。
//
// 三处刻意的做法：
//   1) 扫码授权是长请求（最长等待 180 秒），期间用 SSE 推来的 auth.phase 更新进度，
//      并始终给出「取消」入口——用户可能不想扫了，不能让他只能关窗口；
//   2) 删除账号/清空本地库必须二次确认，且把「不可撤销」讲清楚；
//   3) 选品的筛选分两层：平台侧（搜索时下发）与本机侧（本地筛选，不重新请求）。
//      界面必须让人看得出这两者的差别，否则「我改了条件怎么没变」会被当成故障。
const REQUEST_HEADER = 'x-miniapp-request';

const $ = (id) => document.getElementById(id);

const state = {
  data: null,
  pulledAt: 0,
  logAccount: '',
  authRunning: false,
  busy: false,
};

const catalog = {
  account: '',
  view: null,
  results: [],
  picked: new Set(),      // 搜索结果里勾选的 relItemId
  localPicked: new Set(), // 本地库勾选
  fixedPicked: new Set(), // 固定区勾选
  params: null,           // 本次搜索用的参数（加载更多要复用）
  hasMore: false,
  cursor: 0,
  // 是否已经搜过（本机侧筛选的"有没有可筛的数据"看它，不看当前可见行数）：
  // 把结果筛到 0 条之后仍然要能放宽条件重新筛，否则一旦筛空就再也回不来。
  searchedKeyword: '',
};

const STATUS_TEXT = {
  online: '在线',
  offline: '离线',
  expired: '已失效',
  checking: '校验中',
  unknown: '未校验',
};

const SHELF_TEXT = {
  auth: '待手动授权',
  on: '已上货架',
  pending: '待上货架',
};

async function api(path, { method = 'GET', body } = {}) {
  const init = { method, headers: {} };
  if (method === 'POST') {
    init.headers['content-type'] = 'application/json';
    init.headers[REQUEST_HEADER] = '1';
    init.body = JSON.stringify(body || {});
  }
  const res = await fetch(path, init);
  let payload = null;
  try { payload = await res.json(); } catch { payload = null; }
  if (!res.ok || !payload || payload.ok === false) {
    const err = new Error((payload && payload.error) || ('请求失败（HTTP ' + res.status + '）'));
    err.code = payload && payload.code;
    err.status = res.status;
    throw err;
  }
  return payload.data;
}

function toast(message, kind = '') {
  const el = $('toast');
  el.textContent = message;
  el.className = 'toast ' + (kind || '');
  el.classList.remove('hidden');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => el.classList.add('hidden'), 5200);
}

const fmtTime = (ts) => {
  if (!ts) return '—';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
};

const agoText = (ts) => {
  if (!ts) return '—';
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return sec + ' 秒前';
  if (sec < 3600) return Math.round(sec / 60) + ' 分钟前';
  if (sec < 86400) return Math.round(sec / 3600) + ' 小时前';
  return Math.round(sec / 86400) + ' 天前';
};

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function setConn(ok, text) {
  const el = $('conn');
  el.textContent = text;
  el.className = 'pill ' + (ok ? 'pill-ok' : 'pill-bad');
}

function renderBanner(data) {
  const el = $('banner');
  const list = data.sessionInvalid || [];
  if (!list.length) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  const items = list.slice(0, 3).map((x) => {
    return '<div>账号 <span class="mono">' + escapeHtml(x.accountId) + '</span>：'
      + escapeHtml(x.reason || '登录态已失效') + '（' + agoText(x.at) + '）</div>';
  }).join('');
  el.innerHTML = '<strong>登录态已失效，相关任务已停止。</strong>'
    + '<div class="small" style="margin:6px 0 8px">请在账号列表点「重新授权」完成扫码；失效提示 5 分钟内不会重复触发。</div>'
    + items;
  el.classList.remove('hidden');
}

function renderAccounts(data) {
  const body = $('accounts-body');
  const table = $('accounts-table');
  const empty = $('accounts-empty');
  const list = data.accounts || [];
  if (!list.length) {
    table.classList.add('hidden');
    empty.classList.remove('hidden');
    body.innerHTML = '';
    return;
  }
  empty.classList.add('hidden');
  table.classList.remove('hidden');
  body.innerHTML = list.map((a) => {
    const st = STATUS_TEXT[a.status] || a.status;
    const stats = a.stats || {};
    return '<tr>'
      + '<td><div class="acct-name">' + escapeHtml(a.nickname || a.label) + '</div>'
      + '<div class="acct-sub">' + escapeHtml(a.id)
      + (a.hasCookies ? '' : ' · 本机无登录态') + '</div></td>'
      + '<td><span class="status status-' + escapeHtml(a.status) + '">' + escapeHtml(st) + '</span></td>'
      + '<td><div>' + agoText(a.lastCheckedAt) + '</div>'
      + '<div class="acct-sub">' + escapeHtml(a.lastMessage || '—') + '</div></td>'
      + '<td class="mono">' + (stats.roundCarted || 0) + ' / ' + (stats.totalCarted || 0) + '</td>'
      + '<td class="mono">' + (stats.explainedTotal || 0) + '</td>'
      + '<td><div class="row gap">'
      + '<button class="btn small" data-act="check" data-id="' + escapeHtml(a.id) + '">校验</button>'
      + '<button class="btn small" data-act="round" data-id="' + escapeHtml(a.id) + '">新一轮</button>'
      + '<button class="btn small" data-act="scan" data-id="' + escapeHtml(a.id) + '">重新授权</button>'
      + '<button class="btn small" data-act="cps" data-id="' + escapeHtml(a.id) + '">CPS 后台</button>'
      + '<button class="btn small" data-act="zs" data-id="' + escapeHtml(a.id) + '">ZS 后台</button>'
      + '<button class="btn small danger-ghost" data-act="remove" data-id="' + escapeHtml(a.id) + '">删除</button>'
      + '</div></td>'
      + '</tr>';
  }).join('');
}

function renderKpis(data) {
  const t = data.totals || {};
  $('kpi-round').textContent = t.roundCarted || 0;
  $('kpi-total').textContent = t.totalCarted || 0;
  $('kpi-explain').textContent = t.explainedTotal || 0;
  $('kpi-accounts').textContent = (data.accounts || []).length;
}

function renderRunning(data) {
  const el = $('running');
  const running = data.running || [];
  if (!running.length) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  el.classList.remove('hidden');
  el.innerHTML = '<div class="muted small">正在执行</div>'
    + running.map((r) => '<div class="r-item">' + escapeHtml(r.account) + ' · ' + escapeHtml(r.label)
      + '（' + r.runningSec + ' 秒）</div>').join('');
}

function renderAuth(data) {
  const panel = $('auth-panel');
  const auth = data.auth || {};
  state.authRunning = Boolean(auth.running);
  if (!auth.running) {
    if (!state.busy) panel.classList.add('hidden');
    $('btn-scan').disabled = false;
    return;
  }
  panel.classList.remove('hidden');
  $('btn-scan').disabled = true;
  $('auth-progress').textContent = (auth.hits || 0) + '/' + (auth.required || 3) + ' 个关键 cookie';
  $('auth-elapsed').textContent = '已等待 ' + (auth.elapsedSec || 0) + ' 秒';
}

function renderLogAccounts(data) {
  const sel = $('log-account');
  const accounts = data.accounts || [];
  const entries = [{ id: '__system__', label: '系统' }].concat(accounts.map((a) => ({ id: a.id, label: a.nickname || a.label })));
  const prev = state.logAccount || sel.value || '';
  sel.innerHTML = entries.map((e) => '<option value="' + escapeHtml(e.id) + '">' + escapeHtml(e.label) + '</option>').join('');
  const pick = entries.some((e) => e.id === prev) ? prev : entries[0].id;
  sel.value = pick;
  state.logAccount = pick;
}

// ---------------------------------------------------------------------------
// 选品：账号选择、结果表、入库、导入、固定区、本地库
// ---------------------------------------------------------------------------

function renderCatalogAccounts(data) {
  const sel = $('cat-account');
  const accounts = data.accounts || [];
  const prev = catalog.account || sel.value || '';
  if (!accounts.length) {
    sel.innerHTML = '<option value="">（先扫码添加账号）</option>';
    sel.value = '';
    catalog.account = '';
    return;
  }
  sel.innerHTML = accounts.map((a) => '<option value="' + escapeHtml(a.id) + '">'
    + escapeHtml(a.nickname || a.label) + (a.status === 'online' ? '' : '（' + escapeHtml(STATUS_TEXT[a.status] || a.status) + '）')
    + '</option>').join('');
  const pick = accounts.some((a) => a.id === prev) ? prev : accounts[0].id;
  sel.value = pick;
  catalog.account = pick;
}

const shelfOf = (row) => (Number(row.authBlocked) > 0 ? 'auth' : (Number(row.shelvedAt) > 0 ? 'on' : 'pending'));

function localRowsFiltered() {
  const rows = (catalog.view && catalog.view.local) || [];
  const tier = $('local-filter').value || 'all';
  const needle = $('local-keyword').value.trim().toLowerCase();
  return rows.filter((row) => {
    if (tier === 'pending' && shelfOf(row) !== 'pending') return false;
    if (tier === 'auth' && shelfOf(row) !== 'auth') return false;
    if (!needle) return true;
    return String(row.title || '').toLowerCase().includes(needle)
      || String(row.relItemId || '').includes(needle);
  });
}

function renderResults() {
  const body = $('cat-result-body');
  const table = $('cat-result-table');
  const empty = $('cat-result-empty');
  const rows = catalog.results || [];
  if (!rows.length) {
    table.classList.add('hidden');
    empty.classList.remove('hidden');
    body.innerHTML = '';
    $('cat-tip').textContent = '';
    return;
  }
  empty.classList.add('hidden');
  table.classList.remove('hidden');
  body.innerHTML = rows.map((it) => {
    const checked = catalog.picked.has(String(it.relItemId)) ? ' checked' : '';
    const status = it.inLibrary ? '<span class="tag tag-ok">已在库</span>'
      : (it.isAdded ? '<span class="tag">已加购</span>' : '<span class="tag tag-muted">可加购</span>');
    return '<tr>'
      + '<td><input type="checkbox" data-pick="result" value="' + escapeHtml(it.relItemId) + '"' + checked + ' /></td>'
      + '<td class="ellipsis" title="' + escapeHtml(it.title) + '">' + escapeHtml(it.title) + '</td>'
      + '<td class="mono">' + escapeHtml(it.price || '—') + '</td>'
      + '<td class="mono">' + escapeHtml(it.commissionRate || '—') + '</td>'
      + '<td class="mono">' + escapeHtml(it.soldCount || '—') + '</td>'
      + '<td class="ellipsis">' + escapeHtml(it.seller || '—') + '</td>'
      + '<td>' + status + '</td>'
      + '</tr>';
  }).join('');
  $('cat-tip').textContent = '共 ' + rows.length + ' 条，已勾选 ' + catalog.picked.size + ' 条';
}

function renderFixed() {
  const rows = (catalog.view && catalog.view.fixed) || [];
  const body = $('fixed-body');
  const table = $('fixed-table');
  const empty = $('fixed-empty');
  const limits = (catalog.view && catalog.view.limits) || { fixedMax: 150 };
  $('fixed-meta').textContent = rows.length + ' / ' + limits.fixedMax + '（上限）';
  if (!rows.length) {
    table.classList.add('hidden');
    empty.classList.remove('hidden');
    body.innerHTML = '';
    return;
  }
  empty.classList.add('hidden');
  table.classList.remove('hidden');
  body.innerHTML = rows.map((it) => {
    const checked = catalog.fixedPicked.has(String(it.relItemId)) ? ' checked' : '';
    return '<tr>'
      + '<td><input type="checkbox" data-pick="fixed" value="' + escapeHtml(it.relItemId) + '"' + checked + ' /></td>'
      + '<td class="ellipsis">' + escapeHtml(it.title || '—') + '</td>'
      + '<td class="mono">' + escapeHtml(it.price || '—') + '</td>'
      + '<td class="mono">' + escapeHtml(it.relItemId) + '</td>'
      + '</tr>';
  }).join('');
}

// 货架状态展示：在旧三档（待上货架 / 已上货架 / 待手动授权）之上补一档「待确认」。
// 这一档不是"新增状态"，而是把「平台没给明确结果」如实显示出来——以前它会被
// 混进"待上货架"，用户会以为是自己没点过，于是再点一次，而那就是一次多余的写。
function shelfLabel(it) {
  if (it.shelfState === 'unknown') return '待确认（未重发）';
  if (it.shelfState === 'failure' && Number(it.shelfFails) >= 3) return '多次失败';
  return SHELF_TEXT[shelfOf(it)];
}

function shelfTagClass(it) {
  if (it.shelfState === 'unknown') return 'tag-warn';
  if (it.shelfState === 'failure') return 'tag-bad';
  const s = shelfOf(it);
  return s === 'auth' ? 'tag-warn' : (s === 'on' ? 'tag-ok' : 'tag-muted');
}

function renderLocal() {
  const view = catalog.view;
  const rows = localRowsFiltered();
  const body = $('local-body');
  const table = $('local-table');
  const empty = $('local-empty');
  const counts = (view && view.counts) || { local: 0, authBlocked: 0 };
  $('local-meta').textContent = '共 ' + counts.local + ' 件 · 待手动授权 ' + counts.authBlocked + ' 件'
    + (rows.length !== counts.local ? ' · 当前显示 ' + rows.length + ' 件' : '');
  if (!rows.length) {
    table.classList.add('hidden');
    empty.classList.remove('hidden');
    body.innerHTML = '';
    syncRetryButton();
    return;
  }
  empty.classList.add('hidden');
  table.classList.remove('hidden');
  body.innerHTML = rows.map((it) => {
    const checked = catalog.localPicked.has(String(it.relItemId)) ? ' checked' : '';
    const shelf = shelfOf(it);
    return '<tr>'
      + '<td><input type="checkbox" data-pick="local" value="' + escapeHtml(it.relItemId) + '"' + checked + ' /></td>'
      + '<td class="ellipsis" title="' + escapeHtml(it.title) + '">' + escapeHtml(it.title || '—') + '</td>'
      + '<td class="mono">' + escapeHtml(it.price || '—') + '</td>'
      + '<td class="mono">' + escapeHtml(it.commissionRate || '—') + '</td>'
      + '<td class="mono">' + escapeHtml(it.soldCount || '—') + '</td>'
      + '<td>' + escapeHtml(it.addedFrom === 'link' ? '链接导入' : (it.addedFrom === 'fixed' ? '固定区' : '搜索入库')) + '</td>'
      + '<td><span class="tag ' + shelfTagClass(it) + '">' + shelfLabel(it) + '</span></td>'
      + '<td>' + (Number(it.cartAddedAt) > 0
        ? '<span class="tag tag-ok" title="' + escapeHtml(fmtTime(it.cartAddedAt)) + '">已上过车</span>'
        : '<span class="muted">—</span>') + '</td>'
      + '<td class="mono">' + escapeHtml(it.relItemId) + '</td>'
      + '</tr>';
  }).join('');
  syncRetryButton();
}

function selectedLocalRows() {
  const rows = (catalog.view && catalog.view.local) || [];
  return rows.filter((it) => catalog.localPicked.has(String(it.relItemId)));
}

function syncRetryButton() {
  const btn = $('btn-local-retry');
  const picked = selectedLocalRows();
  const authCount = picked.filter((it) => shelfOf(it) === 'auth').length;
  btn.disabled = authCount === 0;
  btn.title = authCount
    ? '把选中的 ' + authCount + ' 个「待手动授权」商品放回待上架队列（不会上架）'
    : '先勾选「待手动授权」的商品行';
  $('btn-local-del').disabled = picked.length === 0;
}

function renderCatalog() {
  renderResults();
  renderFixed();
  renderLocal();
}

async function loadCatalog() {
  if (!catalog.account) {
    catalog.view = null;
    catalog.results = [];
    renderCatalog();
    return;
  }
  try {
    const data = await api('/api/catalog?account=' + encodeURIComponent(catalog.account));
    catalog.view = data;
    const search = data.search || {};
    catalog.results = search.items || [];
    catalog.hasMore = Boolean(search.hasMore);
    catalog.cursor = Number(search.nextCursor) || 0;
    if (search.keyword) {
      $('cat-keyword').value = search.keyword;
      catalog.searchedKeyword = search.keyword;
      // 只在状态行还空着时补一句"上次搜索"，否则会把搜索刚写下的
      // 「已抓 N 页 / 还有更多 / 平台返回分类」这些信息覆盖掉——那几句是判断
      // "到底了还是接口异常"的唯一线索。
      if (!$('cat-status').textContent.trim()) {
        $('cat-status').textContent = '上次搜索「' + search.keyword + '」：' + (search.total || 0) + ' 条'
          + (search.hasMore ? '（还有更多）' : '（已到底）');
      }
    }
    $('btn-cat-more').disabled = !catalog.hasMore;
    renderCatalog();
  } catch (e) {
    toast('读取本地库失败：' + e.message, 'bad');
  }
}

function readSearchParams() {
  const tags = [...document.querySelectorAll('#cat-tags input[type=checkbox]:checked')].map((el) => el.value);
  const num = (id) => {
    const v = $(id).value.trim();
    return v === '' ? null : Number(v);
  };
  return {
    accountId: catalog.account,
    keyword: $('cat-keyword').value.trim(),
    category: $('cat-category').value,
    sort: $('cat-sort').value,
    tags,
    priceMin: num('cat-price-min'), priceMax: num('cat-price-max'),
    commissionMin: num('cat-comm-min'), commissionMax: num('cat-comm-max'),
    soldMin: num('cat-sold-min'),
  };
}

async function doSearch({ more = false } = {}) {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  if (!catalog.account) { toast('请先扫码添加并选择一个账号', 'bad'); return; }
  const params = more && catalog.params ? catalog.params : readSearchParams();
  if (!params.keyword) { toast('请输入搜索关键词', 'bad'); return; }
  state.busy = true;
  $('btn-cat-search').disabled = true;
  $('btn-cat-search').textContent = more ? '加载中…' : '搜索中…';
  $('cat-status').textContent = more ? '正在从上次位置继续抓取…' : '正在搜索…（最多翻 5 页）';
  try {
    const data = await api('/api/catalog/search', {
      method: 'POST',
      body: { ...params, pcursor: more ? catalog.cursor : 0 },
    });
    if (data.stopped) { toast(data.message || '已停止搜索'); return; }
    catalog.params = params;
    catalog.searchedKeyword = params.keyword;
    catalog.results = data.items || [];
    catalog.hasMore = Boolean(data.hasMore);
    catalog.cursor = Number(data.nextCursor) || 0;
    catalog.picked.clear();
    $('cat-select-all').checked = false;
    $('btn-cat-more').disabled = !catalog.hasMore;
    const pages = data.fetchedPages || 0;
    const note = data.note ? '（' + data.note + '）' : '';
    $('cat-status').textContent = '搜索完成：' + catalog.results.length + ' 条 · 已抓 ' + pages + ' 页'
      + (data.hasMore ? ' · 还有更多可加载' : ' · 已到底') + note;
    renderResults();
    await loadCatalog();
  } catch (e) {
    $('cat-status').textContent = '';
    toast(e.message, 'bad');
  } finally {
    state.busy = false;
    $('btn-cat-search').disabled = false;
    $('btn-cat-search').textContent = '搜索';
  }
}

async function doRefine() {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  if (!catalog.account) { toast('请先选择账号', 'bad'); return; }
  if (!catalog.searchedKeyword) { toast('还没有搜索结果，请先搜索', 'bad'); return; }
  const p = readSearchParams();
  state.busy = true;
  try {
    const data = await api('/api/catalog/refine', {
      method: 'POST',
      body: {
        accountId: catalog.account, sortBy: $('cat-local-sort').value,
        filters: {
          priceMin: p.priceMin, priceMax: p.priceMax,
          commissionMin: p.commissionMin, commissionMax: p.commissionMax,
          soldMin: p.soldMin,
        },
      },
    });
    catalog.results = data.items || [];
    catalog.picked.clear();
    renderResults();
    $('cat-status').textContent = '本地筛选：' + (data.shown || 0) + '/' + (data.total || 0)
      + ' 条符合条件（未重新请求平台）';
  } catch (e) {
    toast(e.message, 'bad');
  } finally {
    state.busy = false;
  }
}

async function addSelectedToLocal() {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  const ids = [...catalog.picked];
  if (!ids.length) { toast('请先勾选要加入本地库的商品', 'bad'); return; }
  state.busy = true;
  $('btn-cat-add').disabled = true;
  try {
    const data = await api('/api/catalog/add-local', { method: 'POST', body: { accountId: catalog.account, ids } });
    const parts = ['已加入本地库 ' + data.added + ' 件'];
    if (data.skipped.length) parts.push('已在库跳过 ' + data.skipped.length + ' 件');
    if (data.zeroSales.length) parts.push('月销量为 0 跳过 ' + data.zeroSales.length + ' 件');
    if (data.missing.length) parts.push('不在本次结果中 ' + data.missing.length + ' 件');
    toast(parts.join('；'), data.added ? 'ok' : '');
    catalog.picked.clear();
    $('cat-select-all').checked = false;
    catalog.view = data.catalog;
    catalog.results = data.search.items || catalog.results;
    renderCatalog();
  } catch (e) {
    toast(e.message, 'bad');
  } finally {
    state.busy = false;
    $('btn-cat-add').disabled = false;
  }
}

function renderImportResult(data) {
  const el = $('import-result');
  const lines = [];
  if (data.success && data.success.length) {
    lines.push('<li class="ok">成功 ' + data.success.length + ' 个：' + data.success.map(escapeHtml).join('、') + '</li>');
  }
  if (data.skipped && data.skipped.length) {
    lines.push('<li>已存在跳过 ' + data.skipped.length + ' 个：' + data.skipped.map(escapeHtml).join('、') + '</li>');
  }
  for (const f of data.failures || []) {
    lines.push('<li class="bad">' + escapeHtml(f.id) + '：' + escapeHtml(f.reason) + '</li>');
  }
  if (!lines.length) lines.push('<li class="muted">没有可导入的商品</li>');
  el.innerHTML = lines.join('');
  el.classList.remove('hidden');
}

async function importText(target) {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  if (!catalog.account) { toast('请先扫码添加并选择一个账号', 'bad'); return; }
  const text = $('import-text').value.trim();
  if (!text) { toast('请先粘贴商品链接或 ID', 'bad'); return; }
  state.busy = true;
  const btn = target === 'fixed' ? $('btn-import-fixed') : $('btn-import-local');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '验证中…';
  $('import-status').textContent = '正在逐条验证（每条都要问一次平台，请稍候）…';
  try {
    const data = await api('/api/catalog/import', {
      method: 'POST', body: { accountId: catalog.account, text, target },
    });
    if (data.stopped) { $('import-status').textContent = data.message || '已停止'; return; }
    $('import-status').textContent = data.summary;
    renderImportResult(data);
    catalog.view = data.catalog;
    renderCatalog();
    if (target === 'fixed' && data.full && data.full.length) {
      toast('固定区已满：' + data.full.length + ' 个未能写入，请先删除一些再导入', 'bad');
    }
  } catch (e) {
    $('import-status').textContent = '';
    toast(e.message, 'bad');
  } finally {
    state.busy = false;
    btn.disabled = false;
    btn.textContent = label;
  }
}

async function addFixedOne() {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  const rid = $('fixed-id').value.trim();
  if (!rid) { toast('请输入商品 ID', 'bad'); return; }
  state.busy = true;
  $('btn-fixed-add').disabled = true;
  $('btn-fixed-add').textContent = '验证中…';
  try {
    const data = await api('/api/catalog/fixed/add', { method: 'POST', body: { accountId: catalog.account, relItemId: rid } });
    $('fixed-id').value = '';
    toast(data.message, data.added ? 'ok' : '');
    catalog.view = data.catalog;
    renderCatalog();
  } catch (e) {
    toast(e.message, 'bad');
  } finally {
    state.busy = false;
    $('btn-fixed-add').disabled = false;
    $('btn-fixed-add').textContent = '添加固定商品';
  }
}

async function deleteFixedSelected() {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  const ids = [...catalog.fixedPicked];
  if (!ids.length) { toast('请先勾选要删除的固定商品', 'bad'); return; }
  if (!window.confirm('从固定区删除 ' + ids.length + ' 个商品？\n\n只影响本机固定清单，不会改动线上小黄车。')) return;
  state.busy = true;
  try {
    const data = await api('/api/catalog/fixed/delete', { method: 'POST', body: { accountId: catalog.account, ids } });
    toast('已从固定区删除 ' + data.removed + ' 个');
    catalog.fixedPicked.clear();
    catalog.view = data.catalog;
    renderCatalog();
  } catch (e) {
    toast(e.message, 'bad');
  } finally {
    state.busy = false;
  }
}

async function deleteLocalSelected() {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  const rows = selectedLocalRows();
  if (!rows.length) { toast('请先勾选要删除的商品', 'bad'); return; }
  const preview = rows.slice(0, 3).map((r) => String(r.title || r.relItemId).slice(0, 20)).join('、');
  if (!window.confirm('从本地库删除选中的 ' + rows.length + ' 件商品？\n包含：' + preview + (rows.length > 3 ? ' 等' : '')
    + '\n\n此操作不可撤销。')) return;
  state.busy = true;
  try {
    const data = await api('/api/catalog/local/delete', {
      method: 'POST', body: { accountId: catalog.account, ids: rows.map((r) => r.relItemId) },
    });
    toast('已删除 ' + data.removed + ' 件');
    catalog.localPicked.clear();
    catalog.view = data.catalog;
    renderCatalog();
  } catch (e) {
    toast(e.message, 'bad');
  } finally {
    state.busy = false;
  }
}

async function clearLocal() {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  const total = (catalog.view && catalog.view.counts && catalog.view.counts.local) || 0;
  if (!total) { toast('本地库已为空'); return; }
  // 二次确认：先问一次总量，再要求明确输入确认，避免"手滑双击"清空几百件商品。
  if (!window.confirm('清空本地库会删除全部 ' + total + ' 件商品。\n\n此操作不可撤销，确定继续？')) return;
  if (!window.confirm('再确认一次：真的要清空这 ' + total + ' 件本地商品吗？')) return;
  state.busy = true;
  try {
    const data = await api('/api/catalog/local/clear', {
      method: 'POST', body: { accountId: catalog.account, confirm: true },
    });
    toast('已清空本地库 ' + data.removed + ' 件', 'ok');
    catalog.localPicked.clear();
    catalog.view = data.catalog;
    renderCatalog();
    await loadCatalog();
  } catch (e) {
    toast(e.message, 'bad');
  } finally {
    state.busy = false;
  }
}

async function retryAuth() {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  const picked = selectedLocalRows().filter((it) => shelfOf(it) === 'auth');
  if (!picked.length) { toast('请先勾选「待手动授权」的商品行', 'bad'); return; }
  state.busy = true;
  try {
    const data = await api('/api/catalog/retry-auth', {
      method: 'POST', body: { accountId: catalog.account, ids: picked.map((r) => r.relItemId) },
    });
    catalog.view = data.catalog;
    catalog.localPicked.clear();
    renderCatalog();
    const note = $('retry-note');
    note.textContent = data.message;
    note.classList.remove('hidden');
  } catch (e) {
    toast(e.message, 'bad');
  } finally {
    state.busy = false;
  }
}

async function markAuth() {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  const picked = selectedLocalRows();
  if (!picked.length) { toast('请先勾选商品', 'bad'); return; }
  state.busy = true;
  try {
    const data = await api('/api/catalog/mark-auth', {
      method: 'POST', body: { accountId: catalog.account, ids: picked.map((r) => r.relItemId) },
    });
    toast(data.message, 'ok');
    catalog.view = data.catalog;
    catalog.localPicked.clear();
    renderCatalog();
  } catch (e) {
    toast(e.message, 'bad');
  } finally {
    state.busy = false;
  }
}

function fillSelect(el, items, { valueKey, labelKey, selected }) {
  el.innerHTML = items.map((it) => '<option value="' + escapeHtml(it[valueKey]) + '">'
    + escapeHtml(it[labelKey]) + '</option>').join('');
  if (selected !== undefined) el.value = selected;
}

function buildCatalogControls() {
  // 类目/排序/本地排序/属性都由服务端常量下发（页面不自己抄一份，避免与协议漂移）。
  //
  // 只建一次：这些下拉的值是用户选的条件，而状态推送（账号校验、任务起停）会反复
  // 触发重渲染；每次都重建会把用户刚选的类目/排序打回第一项，看起来像"选了没用"。
  const meta = state.data && state.data.catalogMeta;
  if (!meta) return;
  const box = $('cat-tags');
  if (box.dataset.filled) return;
  fillSelect($('cat-category'), meta.categories || [], { valueKey: 'name', labelKey: 'name' });
  fillSelect($('cat-sort'), meta.sorts || [], { valueKey: 'label', labelKey: 'label' });
  fillSelect($('cat-local-sort'), meta.localSorts || [], { valueKey: 'value', labelKey: 'label' });
  box.innerHTML = (meta.tags || []).map((t) => '<label class="chk"><input type="checkbox" value="'
    + escapeHtml(t.name) + '" /> ' + escapeHtml(t.name) + '</label>').join('');
  box.dataset.filled = '1';
  $('cat-sold-min').value = String(meta.minSold || 1);
}


// ---------------------------------------------------------------------------
// 直播中控：货架 → 小车 → 讲解 → 读车与成交（C8–C12）
//
// 界面的职责只有一个：把服务端的三态**原样**显示出来，不做"看起来更好"的加工。
// 特别是「待确认」不能被画成失败，也不能给一个「重试」按钮——再点一次就是一次
// 真实的写请求，而用户此时并不知道平台到底成功没有。
// ---------------------------------------------------------------------------
const live = {
  account: '',
  cart: null,        // 最近一次读车结果
  cartPicked: new Set(),
  shelfRows: [],
};

const SHELF_STATE_LABEL = {
  success: '已上货架',
  failure: '上货架失败',
  unknown: '待确认（未重发）',
};

const CART_OUTCOME_LABEL = {
  ok: '已完成',
  failed: '平台拒绝',
  unknown: '结果未知（已只读回查，未重发）',
};

function liveAccount() {
  return live.account || catalog.account || '';
}

function renderLiveAccounts(data) {
  const sel = $('live-account');
  const accounts = data.accounts || [];
  const prev = sel.value || live.account || '';
  sel.innerHTML = accounts.map((a) => '<option value="' + escapeHtml(a.id) + '">'
    + escapeHtml(a.nickname || a.label) + '</option>').join('')
    || '<option value="">（先扫码添加账号）</option>';
  const keep = accounts.some((a) => a.id === prev) ? prev : (accounts[0] ? accounts[0].id : '');
  sel.value = keep;
  live.account = keep;
}

function renderLive(data) {
  const view = (data.live || {})[liveAccount()] || {};
  const st = $('live-state');
  if (view.liveStreamId) {
    st.textContent = '已就绪 ' + (view.liveStreamIdMasked || '');
    st.className = 'pill pill-ok';
    $('live-meta').textContent = '本场直播间已定位（' + fmtTime(view.detectedAt) + '）';
  } else {
    st.textContent = '未探测';
    st.className = 'pill pill-wait';
    $('live-meta').textContent = '写车/讲解前需要先探测到直播间';
  }
  if (view.snapshotInvalid) {
    const note = $('live-note');
    note.textContent = '已连续 ' + view.snapshotStaleCount + ' 轮写车都撞「快照已过期」：'
      + '这通常说明直播间或登录态已经变了，请重新探测直播间或重新扫码。';
    note.classList.remove('hidden');
  } else {
    $('live-note').classList.add('hidden');
  }
}

function renderShelfRows() {
  const box = $('shelf-rows');
  if (!live.shelfRows.length) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  box.classList.remove('hidden');
  box.innerHTML = live.shelfRows.map((r) => {
    const cls = r.state === 'success' ? 'tag-ok' : (r.state === 'unknown' ? 'tag-warn' : 'tag-bad');
    return '<li><span class="' + cls + '">' + escapeHtml(SHELF_STATE_LABEL[r.state] || r.state) + '</span>'
      + ' ' + escapeHtml(r.title || r.relItemId) + ' <span class="mono muted">' + escapeHtml(r.relItemId) + '</span>'
      + (r.detail ? '<div class="small muted">' + escapeHtml(r.detail) + '</div>' : '')
      + (r.remind ? '<div class="small muted">平台提示：' + escapeHtml(r.remind) + '</div>' : '')
      + '</li>';
  }).join('');
}

function renderCart() {
  const body = $('cart-body');
  const table = $('cart-table');
  const empty = $('cart-empty');
  const data = live.cart;
  if (!data || !data.ok) {
    table?.classList.add('hidden');
    empty?.classList.remove('hidden');
    if (!data) { $('cart-meta').textContent = '未读取'; return; }
    $('cart-meta').textContent = '读车失败：' + (data.reason || '未知原因');
    $('cart-meta').className = 'muted small tag-bad';
    return;
  }
  const items = data.items || [];
  $('cart-meta').textContent = '车上 ' + items.length + ' 件'
    + (data.unknownSales ? ' · ' + data.unknownSales + ' 件成交读不到（已保留）' : '')
    + (data.dupCount ? ' · 平台返回了 ' + data.dupCount + ' 张重复卡片（已去重）' : '');
  $('cart-meta').className = 'muted small';
  if (!items.length) {
    table.classList.add('hidden');
    empty.classList.remove('hidden');
    body.innerHTML = '';
    return;
  }
  empty.classList.add('hidden');
  table.classList.remove('hidden');
  body.innerHTML = items.map((it) => {
    const picked = live.cartPicked.has(String(it.relItemId));
    const sold = it.sold === null ? '<span class="tag-warn">读不到</span>' : String(it.sold);
    return '<tr>'
      + '<td><input type="checkbox" data-cart-pick="' + escapeHtml(it.relItemId) + '"' + (picked ? ' checked' : '') + ' /></td>'
      + '<td>' + (escapeHtml(it.title) || '<span class="muted">（本地库没有这件）</span>') + '</td>'
      + '<td class="mono">' + escapeHtml(it.relItemId) + '</td>'
      + '<td class="mono">' + sold + '</td>'
      + '<td>' + (it.fixed ? '<span class="tag-ok">固定</span>' : '—') + '</td>'
      + '<td>' + (it.inLibrary ? '是' : '<span class="muted">否</span>') + '</td>'
      + '</tr>';
  }).join('');
}

async function livePost(path, body) {
  return api(path, { method: 'POST', body: Object.assign({ accountId: liveAccount() }, body || {}) });
}

async function probeLive() {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  state.busy = true;
  try {
    const data = await livePost('/api/live/probe');
    toast('已定位直播间 ' + (data.liveStreamIdMasked || ''), 'ok');
    $('live-note').classList.add('hidden');
    await loadState();
  } catch (e) {
    toast('探测失败：' + e.message, 'bad');
    const note = $('live-note');
    note.textContent = e.message;
    note.classList.remove('hidden');
  } finally {
    state.busy = false;
  }
}

async function clearLive() {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  state.busy = true;
  try {
    await livePost('/api/live/clear');
    toast('已清掉本场直播间与快照计数');
    live.cart = null;
    renderCart();
    await loadState();
  } catch (e) { toast(e.message, 'bad'); } finally { state.busy = false; }
}

async function shelveSelected() {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  const picked = selectedLocalRows();
  if (!picked.length) { toast('请先在本地库勾选要上架的商品', 'bad'); return; }
  state.busy = true;
  try {
    const data = await livePost('/api/cart/shelve', { ids: picked.map((r) => r.relItemId) });
    live.shelfRows = data.rows || [];
    renderShelfRows();
    $('shelf-summary').textContent = data.message;
    const kind = data.unknown ? 'bad' : (data.failed ? 'bad' : 'ok');
    toast(data.message, kind);
    catalog.view = data.catalog;
    renderCatalog();
    await loadLogs();
  } catch (e) { toast('上架失败：' + e.message, 'bad'); } finally { state.busy = false; }
}

async function readCartNow() {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  state.busy = true;
  try {
    const data = await api('/api/cart?account=' + encodeURIComponent(liveAccount()));
    live.cart = data;
    renderCart();
    if (!data.ok) toast('读车失败：' + (data.reason || ''), 'bad');
  } catch (e) { toast('读车失败：' + e.message, 'bad'); } finally { state.busy = false; }
}

async function addPickToCart() {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  const picked = selectedLocalRows();
  if (!picked.length) { toast('请先在本地库勾选要上车的商品', 'bad'); return; }
  const stack = window.confirm('把选中的 ' + picked.length + ' 件商品挂到小黄车？\n\n这是对平台真实状态的修改，'
    + '上车是不可撤销的自动重试：如果平台没有确认，只会做一次只读回查，不会重复挂。');
  if (!stack) return;
  state.busy = true;
  try {
    const data = await livePost('/api/cart/add', { ids: picked.map((r) => r.relItemId) });
    const note = $('cart-note');
    note.textContent = data.message + '（' + (CART_OUTCOME_LABEL[data.outcome] || data.outcome) + '）';
    note.classList.remove('hidden');
    toast(data.message, data.outcome === 'ok' ? 'ok' : 'bad');
    if (data.ids) {
      live.cart = Object.assign({}, live.cart || {}, { ok: true, items: (live.cart && live.cart.items) || [] });
    }
    await readCartNow();
    await loadState();
    await loadLogs();
  } catch (e) { toast('上车失败：' + e.message, 'bad'); } finally { state.busy = false; }
}

function pickedCartIds() {
  return [...live.cartPicked];
}

async function removePickFromCart() {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  const ids = pickedCartIds();
  if (!ids.length) { toast('请先勾选车上的商品', 'bad'); return; }
  const okDel = window.confirm('把选中的 ' + ids.length + ' 件商品从小黄车取下？\n\n这会改变平台上的真实车况。');
  if (!okDel) return;
  state.busy = true;
  try {
    const data = await livePost('/api/cart/remove', { ids });
    const note = $('cart-note');
    note.textContent = data.message + '（' + (CART_OUTCOME_LABEL[data.outcome] || data.outcome) + '）';
    note.classList.remove('hidden');
    toast(data.message, data.outcome === 'ok' ? 'ok' : 'bad');
    live.cartPicked.clear();
    await readCartNow();
    await loadLogs();
  } catch (e) { toast('下车失败：' + e.message, 'bad'); } finally { state.busy = false; }
}

async function explainPick() {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  const ids = pickedCartIds();
  if (!ids.length) { toast('请先勾选车上要讲解的商品', 'bad'); return; }
  if (ids.length > 1) { toast('一次只讲解一件，请只勾选一件', 'bad'); return; }
  state.busy = true;
  try {
    const data = await livePost('/api/cart/explain', { relItemId: ids[0] });
    const note = $('cart-note');
    note.textContent = data.text;
    note.classList.remove('hidden');
    toast(data.text, data.ok ? 'ok' : 'bad');
    $('explaining-text').textContent = '正在讲解：' + (data.ok ? ids[0] : '—');
    await loadState();
    await loadLogs();
  } catch (e) { toast('讲解失败：' + e.message, 'bad'); } finally { state.busy = false; }
}

async function readExplaining() {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  state.busy = true;
  try {
    const data = await livePost('/api/cart/explaining');
    $('explaining-text').textContent = '正在讲解：'
      + (data.itemId ? (data.itemId + (data.title ? '（' + data.title + '）' : '')) : '没有商品在讲解');
    toast(data.itemId ? '当前讲解 ' + data.itemId : '当前没有商品在讲解');
  } catch (e) { toast('读取失败：' + e.message, 'bad'); } finally { state.busy = false; }
}

async function settleCart(dryRun) {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  if (!dryRun) {
    const okRun = window.confirm('执行结算会做两件真实的写操作：\n'
      + '· 把已有成交的商品升级为固定；\n'
      + '· 把「确凿 0 成交」的非固定商品从小黄车取下。\n\n'
      + '读不到车的一律跳过（不清车）。确定执行？');
    if (!okRun) return;
  }
  state.busy = true;
  try {
    const data = await livePost('/api/cart/settle', { dryRun });
    const note = $('cart-note');
    note.textContent = data.message
      + (data.plan ? '（升级 ' + data.plan.upgrade.length + ' / 清车 ' + data.plan.remove.length
        + ' / 成交读不到 ' + data.plan.unknown.length + '）' : '');
    note.classList.remove('hidden');
    toast(data.message, (data.skipped || dryRun) ? '' : 'ok');
    if (!dryRun) await readCartNow();
    await loadState();
    await loadLogs();
  } catch (e) { toast('结算失败：' + e.message, 'bad'); } finally { state.busy = false; }
}

// ---------------------------------------------------------------------------
// 讲解轮换（E1/E3/E4/E6）
//
// 界面只做两件事：把服务端的状态原样画出来，把按钮的可用性跟着状态走。
// 「看起来在跑其实停了」这类事故，根因几乎都是按钮可用性与真实状态脱钩——
// 所以这里的状态一律取自服务端下发的 view，不在本地猜。
// ---------------------------------------------------------------------------
const ROT_STATUS_LABEL = {
  idle: '未开始',
  running: '运行中',
  paused: '已暂停',
  stopped: '已停止',
};

function rotationOf() {
  const map = (state.data && state.data.rotation) || {};
  return map[liveAccount()] || null;
}

function idLabel(id, title) {
  if (!id) return '—';
  return String(id) + (title ? '（' + title + '）' : '');
}

function renderRotation() {
  const view = rotationOf();
  const pill = $('rot-state');
  const note = $('rot-note');
  const status = view ? view.status : 'idle';
  pill.textContent = ROT_STATUS_LABEL[status] || status;
  pill.className = 'pill ' + (status === 'running' ? 'pill-ok' : (status === 'paused' ? 'pill-wait' : (status === 'stopped' ? 'pill-bad' : 'pill-wait')));

  $('btn-rot-start').disabled = status === 'running' || status === 'paused' || state.busy;
  $('btn-rot-pause').disabled = status !== 'running' || state.busy;
  $('btn-rot-resume').disabled = status !== 'paused' || state.busy;
  $('btn-rot-stop').disabled = (status !== 'running' && status !== 'paused') || state.busy;

  if (!view) {
    $('rot-current').textContent = '—';
    $('rot-next').textContent = '—';
    $('rot-remaining').textContent = '0';
    $('rot-round').textContent = '—';
    $('rot-pace').textContent = '—';
    $('rot-pinned').textContent = '—';
    note.classList.add('hidden');
    return;
  }

  $('rot-current').textContent = idLabel(view.currentId, view.currentTitle);
  $('rot-next').textContent = idLabel(view.nextId, view.nextTitle);
  $('rot-remaining').textContent = String(view.remaining);
  $('rot-round').textContent = view.roundNo
    ? ('第 ' + view.roundNo + ' 轮 · 本轮已讲 ' + view.roundExplained + '/' + view.queueLength)
    : '—';
  const hold = Math.round((view.holdMs || 0) / 1000);
  $('rot-pace').textContent = view.tooFastStreak
    ? ('退避到 ' + Math.round((view.waitMs || 0) / 1000) + ' 秒（连续 ' + view.tooFastStreak + ' 次判过快，上限 '
      + Math.round((view.backoffMaxMs || 0) / 1000) + ' 秒）')
    : (hold ? ('每件约 ' + hold + ' 秒') : '—');
  $('rot-pinned').textContent = (view.pinned || []).length
    ? (view.pinned || []).map((id, i) => idLabel(id, (view.pinnedTitles || [])[i])).join('、')
    : '还没有出单升级的商品';

  if (view.reason) {
    note.textContent = view.reason;
    note.classList.remove('hidden');
  } else if (view.note) {
    note.textContent = view.note;
    note.classList.remove('hidden');
  } else {
    note.classList.add('hidden');
  }
}

// ---------------------------------------------------------------------------
// 长驻任务（S5）：暂停语义 / 游标 / 恢复前对账
//
// 这里只做「如实展示」：状态、暂停原因、恢复后从哪继续，全部取服务端下发的字段。
// 界面不推断「应该还在跑」——本应用的所有任务都比页面活得短，猜一定会猜错。
// ---------------------------------------------------------------------------
function jobPillClass(status) {
  if (status === 'running') return 'pill pill-ok';
  if (status === 'paused') return 'pill pill-wait';
  if (status === 'stopped') return 'pill pill-bad';
  return 'pill pill-wait';
}

function jobLine(label, value) {
  const k = document.createElement('span');
  k.className = 'job-k';
  k.textContent = label;
  const v = document.createElement('span');
  v.className = 'job-v';
  v.textContent = value || '—';
  return [k, v];
}

function renderJobs(data) {
  const list = $('jobs-list');
  const pill = $('jobs-state');
  const note = $('jobs-note');
  if (!list) return;
  const jobs = Array.isArray(data && data.jobs) ? data.jobs : [];

  const running = jobs.filter((j) => j.status === 'running').length;
  const paused = jobs.filter((j) => j.status === 'paused').length;
  if (pill) {
    pill.textContent = jobs.length
      ? (running + ' 个在跑 · ' + paused + ' 个暂停 · 共 ' + jobs.length + ' 个')
      : '还没有任务';
    pill.className = jobPillClass(running ? 'running' : (paused ? 'paused' : 'stopped'));
  }

  list.textContent = '';
  if (!jobs.length) {
    const li = document.createElement('li');
    li.className = 'job-row muted';
    li.textContent = '还没有长驻任务记录。开始讲解轮换后，这里会显示它的状态与断点。';
    list.appendChild(li);
    if (note) note.classList.add('hidden');
    return;
  }

  let resumedFrom = '';
  for (const job of jobs) {
    const li = document.createElement('li');
    li.className = 'job-row';
    const head = document.createElement('div');
    head.className = 'job-head';
    const name = document.createElement('strong');
    name.textContent = job.kindLabel || job.kind || '任务';
    const status = document.createElement('span');
    status.className = jobPillClass(job.status);
    status.textContent = job.statusText || job.status || '—';
    const who = document.createElement('span');
    who.className = 'muted small';
    who.textContent = job.account || job.accountId || '';
    head.appendChild(name);
    head.appendChild(status);
    head.appendChild(who);
    li.appendChild(head);

    const reason = job.pauseReasonText || (job.status === 'running' ? '没有暂停' : '—');
    for (const node of jobLine('暂停原因', reason)) li.appendChild(node);
    const hint = job.resumeHint || job.cursorSummary || (job.status === 'running' ? '按队列继续推进' : '—');
    for (const node of jobLine('恢复后从哪继续', hint)) li.appendChild(node);
    for (const node of jobLine('随窗口暂停', job.windowBound ? '是（窗口关闭时暂停）' : '否')) li.appendChild(node);
    if (!resumedFrom && job.resumeHint) resumedFrom = job.resumeHint;
    list.appendChild(li);
  }

  if (note) {
    if (paused) {
      note.textContent = '有任务处于暂停：' + resumedFrom;
      note.classList.remove('hidden');
    } else {
      note.classList.add('hidden');
    }
  }
}

/**
 * 窗口关闭前的尽力暂停。
 *
 * keepalive 让请求在页面卸载后仍有短暂机会发出；发不出去也没关系——下次启动的
 * 「owner 不一致 -> process_exit」对账会把残留的运行中收口，不依赖这一次请求成功。
 */
let suspendSent = false;
function suspendJobsOnLeave() {
  if (suspendSent) return;
  const jobs = (state.data && state.data.jobs) || [];
  if (!jobs.some((j) => j.status === 'running' && j.windowBound)) return;
  suspendSent = true;
  try {
    fetch('/api/jobs/suspend', {
      method: 'POST',
      keepalive: true,
      headers: { 'content-type': 'application/json', 'x-miniapp-request': '1' },
      body: JSON.stringify({ reason: 'window_closed' }),
    });
  } catch { /* 卸载阶段的失败无从展示，交给启动对账 */ }
}

async function rotationAction(path, okText, confirmText) {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  if (confirmText && !window.confirm(confirmText)) return;
  state.busy = true;
  renderRotation();
  try {
    const data = await livePost(path);
    if (state.data) {
      state.data.rotation = state.data.rotation || {};
      state.data.rotation[liveAccount()] = data;
    }
    renderRotation();
    toast(okText, 'ok');
    await loadLogs();
  } catch (e) {
    toast(e.message, 'bad');
    const note = $('rot-note');
    note.textContent = e.message;
    note.classList.remove('hidden');
  } finally {
    state.busy = false;
    renderRotation();
  }
}

function startRotation() {
  return rotationAction('/api/rotation/start', '轮换已开始',
    '开始讲解轮换？\n\n它会按队列自动切换讲解商品（覆盖语义，没有「结束讲解」这一步）。\n'
    + '每次切换都是一次真实的平台写操作；直播流消失或平台判过快时会自动停下。');
}

function pauseRotation() {
  return rotationAction('/api/rotation/pause', '轮换已暂停');
}

function resumeRotation() {
  return rotationAction('/api/rotation/resume', '轮换已继续');
}

function stopRotation() {
  return rotationAction('/api/rotation/stop', '轮换已停止');
}

// ---------------------------------------------------------------------------
// 整批换车（E2）与备货（E5）
//
// 与桌面版「自动更换商品」页同构：讲解轮换、整批换车、备货是同一页上的三段，
// 所以这里紧挨着轮换区放。术语也照它：下车 / 上车 / 换批 / 备货。
//
// 信息层级（用户开播时第一眼要看的）：
//   车上商品、本批计划、已下车、已上车、剩余、失败 —— 放在状态格里；
//   游标值（下车走到第几个、上车走到第几个）与内部状态码属于次要细节，
//   留在服务端台账（「长驻任务」那一段的「恢复后从哪继续」），不往主视图平铺。
// 状态词沿用既有四档（未开始 / 运行中 / 已暂停 / 已停止），不另发明一套。
// ---------------------------------------------------------------------------
const JOB_STATUS_LABEL = {
  idle: '未开始',
  running: '运行中',
  paused: '已暂停',
  stopped: '已停止',
};

function statusPillClass(status) {
  if (status === 'running') return 'pill pill-ok';
  if (status === 'paused') return 'pill pill-wait';
  if (status === 'stopped') return 'pill pill-bad';
  return 'pill pill-wait';
}

function rebatchOf() {
  const map = (state.data && state.data.rebatch) || {};
  return map[liveAccount()] || null;
}

function stockOf() {
  const map = (state.data && state.data.stock) || {};
  return map[liveAccount()] || null;
}

function ownerOf() {
  const map = (state.data && state.data.shelfOwner) || {};
  return map[liveAccount()] || null;
}

function renderRebatch() {
  const view = rebatchOf();
  const status = view ? view.status : 'idle';
  const pill = $('rb-state');
  pill.textContent = JOB_STATUS_LABEL[status] || status;
  pill.className = statusPillClass(status);

  $('btn-rb-start').disabled = status === 'running' || status === 'paused' || state.busy;
  $('btn-rb-pause').disabled = status !== 'running' || state.busy;
  $('btn-rb-resume').disabled = status !== 'paused' || state.busy;
  $('btn-rb-stop').disabled = (status !== 'running' && status !== 'paused') || state.busy;

  const note = $('rb-note');
  if (!view) {
    $('rb-oncar').textContent = '—';
    $('rb-planned').textContent = '—';
    $('rb-evicted').textContent = '0';
    $('rb-added').textContent = '0';
    $('rb-remaining').textContent = '0';
    $('rb-failed').textContent = '0';
    $('rb-plan-hint').textContent = '';
    note.classList.add('hidden');
    return;
  }
  const p = view.progress || {};
  $('rb-oncar').textContent = String(view.onCar || 0) + ' 件';
  $('rb-planned').textContent = (p.evictTotal || 0) + ' / ' + (p.addTotal || 0) + ' 件';
  $('rb-evicted').textContent = String(p.evicted || 0) + ' 件';
  $('rb-added').textContent = String(p.added || 0) + ' 件';
  $('rb-remaining').textContent = String(p.remaining || 0) + ' 件';
  $('rb-failed').textContent = String(p.failed || 0) + ' 件';
  const pace = Math.round((view.batchIntervalMs || 0) / 1000);
  $('rb-plan-hint').textContent = '每批最多 ' + (view.batchSize || 0) + ' 件 · 批间隔 ' + pace + ' 秒';

  // 状态说明：优先说「停在哪、为什么停」，其次说进度本身。
  const bits = [];
  if (view.message) bits.push(view.message);
  if (p.text && p.text !== view.message) bits.push(p.text);
  if (view.pauseReasonText) bits.push('暂停原因：' + view.pauseReasonText);
  if (view.resumeHint) bits.push('恢复后从哪继续：' + view.resumeHint);
  if (Array.isArray(view.failures) && view.failures.length) {
    const last = view.failures[view.failures.length - 1];
    if (last && last.detail) bits.push('最近一次失败（' + (last.phase === 'evict' ? '下车' : '上车') + '）：' + last.detail);
  }
  if (bits.length) {
    note.textContent = bits.join('；');
    note.classList.remove('hidden');
  } else {
    note.classList.add('hidden');
  }
}

function renderStock() {
  const view = stockOf();
  const owner = ownerOf();
  const status = view ? view.status : 'idle';
  const pill = $('st-state');
  pill.textContent = JOB_STATUS_LABEL[status] || status;
  pill.className = statusPillClass(status);

  const ownedByBacklog = owner && owner.owner === 'backlog';
  $('btn-st-start').disabled = status === 'running' || status === 'paused' || state.busy || Boolean(ownedByBacklog);
  $('btn-st-pause').disabled = status !== 'running' || state.busy;
  $('btn-st-resume').disabled = status !== 'paused' || state.busy || Boolean(ownedByBacklog);
  $('btn-st-stop').disabled = (status !== 'running' && status !== 'paused') || state.busy;

  // 「谁在负责上架」是服务端判定的互斥结果：界面照画，不自己猜。
  if (owner && owner.text) $('st-owner').textContent = owner.text;

  const note = $('st-note');
  if (!view) {
    $('st-shelved').textContent = '0';
    $('st-need-view').textContent = '—';
    $('st-remaining').textContent = '0';
    $('st-skipped').textContent = '0';
    $('st-failed').textContent = '0';
    $('st-pending').textContent = '0';
    note.classList.add('hidden');
    return;
  }
  const p = view.progress || {};
  $('st-shelved').textContent = String(p.shelved || 0) + ' 件';
  $('st-need-view').textContent = String(p.need || 0) + ' 件';
  $('st-remaining').textContent = String(p.remaining || 0) + ' 件';
  $('st-skipped').textContent = String(p.skipped || 0) + ' 件';
  $('st-failed').textContent = String(p.failed || 0) + ' 件';
  $('st-pending').textContent = String(view.pending || 0) + ' 件';

  const bits = [];
  if (view.message) bits.push(view.message);
  if (p.text && p.text !== view.message) bits.push(p.text);
  if (view.keyword) bits.push('关键词「' + view.keyword + '」');
  if (view.pauseReasonText) bits.push('暂停原因：' + view.pauseReasonText);
  if (view.resumeHint) bits.push('恢复后从哪继续：' + view.resumeHint);
  if (bits.length) {
    note.textContent = bits.join('；');
    note.classList.remove('hidden');
  } else {
    note.classList.add('hidden');
  }
}

async function rebatchAction(path, okText, confirmText) {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  if (confirmText && !window.confirm(confirmText)) return;
  state.busy = true;
  renderRebatch();
  try {
    const data = await livePost(path);
    if (state.data) {
      state.data.rebatch = state.data.rebatch || {};
      state.data.rebatch[liveAccount()] = data;
    }
    renderRebatch();
    toast(okText, 'ok');
    await loadLogs();
  } catch (e) {
    toast(e.message, 'bad');
    const note = $('rb-note');
    note.textContent = e.message;
    note.classList.remove('hidden');
  } finally {
    state.busy = false;
    renderRebatch();
  }
}

function startRebatch() {
  return rebatchAction('/api/rebatch/start', '整批换车已发起',
    '发起整批换车？\n\n它会先下车一批、再上等量的一批（都是真实的平台写操作，非幂等）。\n'
    + '固定商品不会下车；中途失败会停在真实中间态，不会自动补写。');
}

function pauseRebatch() { return rebatchAction('/api/rebatch/pause', '整批换车已暂停'); }
function resumeRebatch() { return rebatchAction('/api/rebatch/resume', '整批换车已继续'); }
function stopRebatch() { return rebatchAction('/api/rebatch/stop', '整批换车已停止'); }

async function stockAction(path, okText, confirmText) {
  if (state.busy) { toast('上一个操作还没结束，请稍候'); return; }
  if (confirmText && !window.confirm(confirmText)) return;
  state.busy = true;
  renderStock();
  const body = {};
  if (path.endsWith('/start') || path.endsWith('/resume')) {
    const kw = String($('st-keyword').value || '').trim();
    if (kw) body.keyword = kw;
    const need = Number($('st-need').value);
    if (Number.isFinite(need) && need > 0) body.need = need;
  }
  try {
    const data = await livePost(path, body);
    if (state.data) {
      state.data.stock = state.data.stock || {};
      state.data.stock[liveAccount()] = data;
      state.data.shelfOwner = state.data.shelfOwner || {};
      state.data.shelfOwner[liveAccount()] = { accountId: liveAccount(), owner: data.owner, text: data.ownerText };
    }
    renderStock();
    toast(okText, 'ok');
    await loadLogs();
  } catch (e) {
    toast(e.message, 'bad');
    const note = $('st-note');
    note.textContent = e.message;
    note.classList.remove('hidden');
  } finally {
    state.busy = false;
    renderStock();
  }
}

function startStock() {
  return stockAction('/api/stock/start', '备货已开始',
    '开始备货？\n\n它会按关键词搜索新品并逐件加进推广货架（每件都是一次真实的平台写操作）。\n'
    + '与「自动补上架」互斥：它在跑时不能同时开自动补上架。');
}
function pauseStock() { return stockAction('/api/stock/pause', '备货已暂停'); }
function resumeStock() { return stockAction('/api/stock/resume', '备货已继续'); }
function stopStock() { return stockAction('/api/stock/stop', '备货已停止'); }

// ---------------------------------------------------------------------------
// 自动采集（D1–D5）与自动补上架（D6）
//
// 界面只做三件事：把服务端下发的参数画成控件、把计数原样显示、把「为什么停」
// 与「从哪继续」写在同屏。任何「预计还剩几件」「大概什么时候跑完」都不在这里算——
// 那种估算一旦和服务端口径漂移，用户看到的就是假进度。
// ---------------------------------------------------------------------------

const collect = { account: '', presetFilled: false };

function renderCollectAccounts(data) {
  const sel = $('col-account');
  if (!sel) return;
  const accounts = data.accounts || [];
  const prev = collect.account || sel.value || '';
  if (!accounts.length) {
    sel.innerHTML = '<option value="">（先扫码添加账号）</option>';
    sel.value = '';
    collect.account = '';
    return;
  }
  sel.innerHTML = accounts.map((a) => '<option value="' + escapeHtml(a.id) + '">'
    + escapeHtml(a.nickname || a.label) + (a.status === 'online' ? '' : '（' + escapeHtml(STATUS_TEXT[a.status] || a.status) + '）')
    + '</option>').join('');
  const pick = accounts.some((a) => a.id === prev) ? prev : accounts[0].id;
  sel.value = pick;
  collect.account = pick;
}

const FAIL_KIND_TEXT = {
  session: '登录失效', rate_limit: '限流', network: '网络', platform: '平台拒绝', unknown: '未知',
};

function failKindsText(kinds) {
  const entries = Object.entries(kinds || {}).filter(([, n]) => Number(n) > 0);
  if (!entries.length) return '—';
  return entries.map(([k, n]) => (FAIL_KIND_TEXT[k] || k) + ' ' + n).join(' · ');
}

function collectNote(text, bad = false) {
  const el = $('col-note');
  if (!el) return;
  if (!text) { el.textContent = ''; el.classList.add('hidden'); return; }
  el.textContent = text;
  el.classList.remove('hidden');
  el.className = 'note' + (bad ? ' note-bad' : '');
}

function renderCollection(data) {
  const meta = data.collectionMeta || {};
  const id = collectAccountId();
  const view = (data.collection || {})[id] || null;
  const bl = (data.backlog || {})[id] || (view && view.backlog) || null;

  // 拆分预设与每词时长只在服务端给表时填一次（不覆盖用户已选的值）。
  const preset = $('col-preset');
  if (preset && !collect.presetFilled && Array.isArray(meta.presets) && meta.presets.length) {
    preset.innerHTML = meta.presets.map((x) => '<option value="' + escapeHtml(x.value) + '">'
      + escapeHtml(x.label) + '</option>').join('');
    preset.value = 'off';
    collect.presetFilled = true;
  }
  const hours = $('col-hours');
  if (hours && meta.hours && !hours.dataset.touched) hours.value = String(meta.hours.default);

  const rhythm = meta.rhythm || {};
  $('col-rhythm').textContent = '翻页 ' + Math.round((rhythm.searchIntervalMs || 0) / 1000) + 's · 换词 '
    + Math.round((rhythm.keywordSwitchMs || 0) / 1000) + 's · 空返退避 '
    + Math.round((rhythm.zeroDataBackoffMs || 0) / 1000) + 's';

  // ---- 关键词库 ----
  const kws = (view && view.keywords) || [];
  const kwMax = (view && view.keywordLimits && view.keywordLimits.keywordsMax) || 200;
  $('col-kw-meta').textContent = kws.length + ' / ' + kwMax;
  $('col-kw-list').innerHTML = kws.length
    ? kws.map((k) => '<li class="kw-chip"><span>' + escapeHtml(k) + '</span>'
      + '<button class="btn tiny danger-ghost" type="button" data-kw="' + escapeHtml(k) + '">删除</button></li>').join('')
    : '<li class="muted small">关键词库为空：先添加关键词，采集才有东西可搜。</li>';

  // ---- 状态与断点 ----
  const run = view && view.run;
  const running = Boolean(view && view.status === 'running');
  const paused = Boolean(view && (view.status === 'paused' || (!run && view.pauseReasonText)));
  const stopped = Boolean(view && view.status === 'stopped');
  const pill = $('col-state');
  pill.textContent = view ? (view.statusText || '未开始') : '未开始';
  pill.className = 'pill ' + (running ? 'pill-ok' : (paused ? 'pill-warn' : (stopped ? 'pill-bad' : 'pill-wait')));
  $('btn-col-start').disabled = running || paused;
  $('btn-col-pause').disabled = !running;
  $('btn-col-resume').disabled = !paused;
  $('btn-col-stop').disabled = !running && !paused;

  const jobBits = [];
  if (view) {
    jobBits.push('状态：' + (view.statusText || '未开始'));
    if (view.pauseReasonText) jobBits.push('暂停原因：' + view.pauseReasonText);
    if (view.resumeHint) jobBits.push('恢复后从哪继续：' + view.resumeHint);
    if (run && run.keyword) {
      jobBits.push('当前：「' + run.keyword + '」第 ' + run.groupIndex + '/' + run.groupCount + ' 组'
        + (run.round ? '（第 ' + (run.round + 1) + ' 轮）' : ''));
    }
    if (run && run.status === 'running' && run.waitMs) jobBits.push('下一拍约 ' + Math.round(run.waitMs / 1000) + ' 秒后');
  }
  $('col-job').textContent = jobBits.length ? jobBits.join(' · ') : '状态：—';

  // ---- 计数：累计口径（跨运行，来自本地库文件），不是本次内存计数 ----
  const totals = (view && view.totals) || {};
  $('col-fetched').textContent = totals.fetched || 0;
  $('col-accepted').textContent = totals.accepted || 0;
  $('col-dup').textContent = totals.duplicate || 0;
  $('col-gate').textContent = totals.belowMin || 0;
  $('col-invalid').textContent = totals.invalid || 0;
  $('col-fail').textContent = totals.failed || 0;
  $('col-group').textContent = run && run.keyword
    ? ('「' + run.keyword + '」' + run.groupIndex + '/' + run.groupCount + ' 组 · 本轮已入库 '
      + ((run.stats && run.stats.accepted) || 0) + ' 条')
    : '—';
  $('col-fail-kinds').textContent = failKindsText(run && run.stats && run.stats.failKinds);

  // ---- 补上架 ----
  const buckets = (bl && bl.buckets) || { pending: 0, shelved: 0, awaitingConfirm: 0, manual: 0, exhausted: 0 };
  const counters = (bl && bl.counters) || {};
  $('bl-pending').textContent = buckets.pending || 0;
  $('bl-shelved').textContent = counters.done || 0;
  $('bl-awaiting').textContent = buckets.awaitingConfirm || 0;
  $('bl-manual').textContent = buckets.manual || 0;
  $('bl-exhausted').textContent = buckets.exhausted || 0;
  $('bl-kinds').textContent = buckets.total
    ? ('本地库共 ' + buckets.total + ' 件 · 上架成功 ' + (buckets.shelved || 0) + ' 件')
    : '本地库还没有商品';
  const blPill = $('bl-state');
  blPill.textContent = (bl && bl.statusText) || '未开始';
  blPill.className = 'pill ' + (bl && bl.running ? 'pill-ok' : (bl && bl.paused ? 'pill-warn' : 'pill-wait'));
  $('btn-bl-start').disabled = Boolean(bl && (bl.running || bl.paused));
  $('btn-bl-pause').disabled = !(bl && bl.running);
  $('btn-bl-resume').disabled = !(bl && bl.paused);
  $('btn-bl-stop').disabled = !(bl && (bl.running || bl.paused));
  const blNote = $('bl-note');
  if (bl && (bl.pauseReasonText || bl.message)) {
    blNote.textContent = [bl.pauseReasonText, bl.message, bl.resumeHint].filter(Boolean).join(' · ');
    blNote.classList.remove('hidden');
  } else {
    blNote.classList.add('hidden');
    blNote.textContent = '';
  }
}

function collectAccountId() {
  const sel = $('col-account');
  return (sel && sel.value) || collect.account || '';
}

async function collectionAction(path, body, okText, confirmText) {
  if (confirmText && !window.confirm(confirmText)) return;
  return withBusy(async () => {
    try {
      await api(path, { method: 'POST', body: Object.assign({ accountId: collectAccountId() }, body || {}) });
      if (okText) toast(okText, 'ok');
      collectNote('');
    } catch (e) {
      collectNote(e.message, true);
      toast(e.message, 'bad');
    }
    await loadState();
    await loadLogs();
  });
}

async function addKeywords() {
  const raw = $('col-kw-text').value.trim();
  if (!raw) { collectNote('请先填写关键词', true); return; }
  return withBusy(async () => {
    try {
      const out = await api('/api/collection/keywords/add', {
        method: 'POST', body: { accountId: collectAccountId(), text: raw },
      });
      $('col-kw-text').value = '';
      const dup = (out.exists || []).length;
      toast('已添加 ' + (out.added || []).length + ' 个关键词' + (dup ? '（' + dup + ' 个重复已跳过）' : ''), 'ok');
      collectNote('');
    } catch (e) {
      collectNote(e.message, true);
      toast(e.message, 'bad');
    }
    await loadState();
  });
}

async function removeKeyword(keyword) {
  return withBusy(async () => {
    try {
      await api('/api/collection/keywords/remove', {
        method: 'POST', body: { accountId: collectAccountId(), keyword },
      });
      toast('已删除关键词：' + keyword, 'ok');
    } catch (e) {
      collectNote(e.message, true);
    }
    await loadState();
  });
}

function startCollection() {
  const hours = Number($('col-hours').value) || undefined;
  const preset = $('col-preset').value || 'off';
  return collectionAction('/api/collection/start', { hours, preset }, '采集已开始',
    '开始自动采集？\n\n它会按关键词循环搜索平台商品池，去重后写入本地库（只读平台，不写平台）。\n'
    + '同一账号同时只允许一条任务链，若讲解轮换在跑会被拒绝。');
}

function pauseCollection() { return collectionAction('/api/collection/pause', {}, '采集已暂停'); }
function resumeCollection() { return collectionAction('/api/collection/resume', {}, '采集已继续'); }
function stopCollection() {
  return collectionAction('/api/collection/stop', {}, '采集已停止', '停止自动采集？\n\n停止是终态，之后要从头「开始采集」（已入库的商品不会丢）。');
}

function startBacklog() {
  return collectionAction('/api/backlog/start', {}, '补上架已开始',
    '开始自动补上架？\n\n它会对本地库里「已入库未上架」的商品逐条发起真实的加货架写请求（每条约 12 秒）。\n'
    + '结果未知时不会自动重发；明确失败累计到上限后不再自动重试。');
}
function pauseBacklog() { return collectionAction('/api/backlog/pause', {}, '补上架已暂停'); }
function resumeBacklog() { return collectionAction('/api/backlog/resume', {}, '补上架已继续'); }
function stopBacklog() { return collectionAction('/api/backlog/stop', {}, '补上架已停止'); }

// ================= 跟播互动（F 组）=================
// 状态一律以服务端为准：弹幕/回复/场控视图从 /api/state 读，界面不自己推导。
const follow = {
  account: '', selectedCommentId: '', tab: 'replies', fieldMsgsTouched: false,
};

function followAccount() { return follow.account || live.account || catalog.account || ''; }

function renderFollowAccounts(data) {
  const sel = $('follow-account');
  const accounts = data.accounts || [];
  const prev = sel.value || follow.account || '';
  sel.innerHTML = accounts.map((a) => '<option value="' + escapeHtml(a.id) + '">'
    + escapeHtml(a.nickname || a.label) + '</option>').join('')
    || '<option value="">（先扫码添加账号）</option>';
  const keep = accounts.some((a) => a.id === prev) ? prev : (accounts[0] ? accounts[0].id : '');
  sel.value = keep;
  follow.account = keep;
}

function dmStatusPill(view) {
  const el = $('dm-state');
  const st = view && view.status;
  const text = st === 'running' ? '监听中' : st === 'paused' ? '已暂停' : st === 'stopped' ? '已停止' : '未开始';
  el.textContent = text;
  el.className = 'pill ' + (st === 'running' ? 'pill-ok' : st === 'paused' ? 'pill-wait' : '');
  const note = $('dm-note');
  if (view && view.paused && (view.pauseReasonText || view.message)) {
    note.textContent = (view.pauseReasonText || '') + (view.message ? '：' + view.message : '');
    note.classList.remove('hidden');
  } else if (view && view.resumeHint) {
    note.textContent = view.resumeHint;
    note.classList.remove('hidden');
  } else note.classList.add('hidden');
  $('dm-progress').textContent = view
    ? '已见 ' + (view.seenCount || 0) + ' 条 · 新 ' + (view.newCount || 0) + ' · 自身过滤 ' + (view.selfSkipped || 0)
    : '';
}

function renderDanmaku(data) {
  const view = (data.danmaku || {})[followAccount()] || null;
  dmStatusPill(view);
  const list = $('danmaku-list');
  const comments = view && view.lastComments ? view.lastComments : [];
  const replies = view && view.autoReplies ? view.autoReplies : [];
  $('dm-count').textContent = (view ? view.seenCount : 0) + ' 条';
  if (!comments.length) {
    list.innerHTML = '<li class="muted">暂无弹幕。开启监听后这里会滚动显示。</li>';
  } else {
    const selfIds = new Set();
    list.innerHTML = comments.slice().reverse().map((c) => {
      const cid = String(c && c.commentId || '');
      const user = escapeHtml(c && c.fromUserName || c && c.fromUserId || '观众');
      const text = escapeHtml(c && c.commentContent || '');
      const isReply = replies.some((r) => r && String(r.comment && r.comment.commentId) === cid);
      const cls = (cid === follow.selectedCommentId ? ' selected' : '') + (isReply ? ' dm-reply' : '');
      return '<li class="' + cls + '" data-cid="' + escapeHtml(cid) + '"><span class="dm-user">@' + user
        + '</span><span class="dm-text">' + text + '</span>' + (isReply ? '<span class="dm-reply">已回复</span>' : '') + '</li>';
    }).join('');
  }
}

function renderReplies(data) {
  const rows = (data.replyKeywords || {})[followAccount()] || [];
  const body = $('reply-body');
  const empt = $('reply-empty');
  if (!rows.length) { body.innerHTML = ''; empt.classList.remove('hidden'); return; }
  empt.classList.add('hidden');
  body.innerHTML = rows.map((r) => '<tr data-kw-id="' + escapeHtml(r.id) + '">'
    + '<td><input type="checkbox" class="reply-pick" /></td>'
    + '<td>' + escapeHtml(r.keyword) + '</td>'
    + '<td>' + escapeHtml(r.replyContent !== undefined ? r.replyContent : r.reply_content) + '</td>'
    + '<td>' + (Number(r.enabled) === 1 ? '启用' : '停用') + '</td></tr>').join('');
}

function renderFieldMsgs(data) {
  const rows = (data.fieldMsgs || {})[followAccount()] || [];
  const el = $('field-msgs');
  if (!follow.fieldMsgsTouched) {
    el.value = rows.filter((m) => Number(m.enabled) === 1)
      .sort((a, b) => Number(a.sort) - Number(b.sort))
      .map((m) => m.content).join('\n');
  }
  $('field-msgs-status').textContent = rows.filter((m) => Number(m.enabled) === 1).length + ' 条启用文案';
}

function fieldStatusPill(view) {
  const el = $('field-state');
  const st = view && view.status;
  const text = st === 'running' ? '场控中' : st === 'paused' ? '已暂停' : st === 'stopped' ? '已停止' : '未开始';
  el.textContent = text;
  el.className = 'pill ' + (st === 'running' ? 'pill-ok' : st === 'paused' ? 'pill-wait' : '');
  const note = $('field-note');
  if (view && view.paused && (view.pauseReasonText || view.message)) {
    note.textContent = (view.pauseReasonText || '') + (view.message ? '：' + view.message : '');
    note.classList.remove('hidden');
  } else if (view && view.resumeHint) {
    note.textContent = view.resumeHint;
    note.classList.remove('hidden');
  } else note.classList.add('hidden');
  $('field-idx').textContent = view && view.idx !== undefined ? (Number(view.idx) + 1) : '—';
  $('field-total').textContent = view && view.totalMsgs !== undefined ? view.totalMsgs : '—';
  $('field-round').textContent = view && view.round !== undefined ? view.round + 1 : '—';
  $('field-sent').textContent = view ? (view.sent || 0) + ' / ' + (view.failed || 0) : '—';
  $('field-resume').textContent = view && (view.resumeHint || view.pauseReasonText) ? (view.resumeHint || view.pauseReasonText) : '—';
}

function renderFieldControl(data) {
  fieldStatusPill((data.fieldControl || {})[followAccount()] || null);
}

function renderFollow(data) {
  renderFollowAccounts(data);
  renderDanmaku(data);
  renderReplies(data);
  renderFieldMsgs(data);
  renderFieldControl(data);
}

async function followAction(path, body, okMsg) {
  try {
    const data = await api(path, { method: 'POST', body: Object.assign({ accountId: followAccount() }, body || {}) });
    if (okMsg) toast(okMsg);
    await loadState();
    return data;
  } catch (e) { toast(e.message, 'bad'); return null; }
}

function ensureLiveId() {
  const raw = $('follow-live-id').value.trim();
  if (raw && !/^\d+$/.test(raw)) { toast('直播间 ID 必须是纯数字（不含字母、空格或符号）', 'bad'); return Promise.resolve(null); }
  return followAction('/api/follow/live/ensure', { liveId: raw }, '直播间 ID 已校验');
}
function dmStart() { return followAction('/api/follow/danmaku/start', {}, '弹幕监听已开启'); }
function dmPause() { return followAction('/api/follow/danmaku/pause', {}, '弹幕监听已暂停'); }
function dmResume() { return followAction('/api/follow/danmaku/resume', {}, '弹幕监听已继续'); }
function dmStop() { return followAction('/api/follow/danmaku/stop', {}, '弹幕监听已停止'); }

function pickedReplyIds() {
  return Array.from(document.querySelectorAll('#reply-body tr')).filter((tr) => {
    const box = tr.querySelector('.reply-pick'); return box && box.checked;
  }).map((tr) => tr.getAttribute('data-kw-id')).filter(Boolean);
}

function addReply() {
  const keyword = $('reply-keyword').value.trim();
  const replyContent = $('reply-content').value.trim();
  if (!keyword || !replyContent) { toast('关键字和回复内容都要填', 'bad'); return Promise.resolve(null); }
  return followAction('/api/follow/replies/add', { keyword, replyContent }, '关键词回复已添加').then((r) => {
    if (r) { $('reply-keyword').value = ''; $('reply-content').value = ''; }
    return r;
  });
}
function delReply() {
  const ids = pickedReplyIds();
  if (!ids.length) { toast('先勾选要删除的规则', 'bad'); return Promise.resolve(null); }
  return Promise.all(ids.map((id) => followAction('/api/follow/replies/delete', { id }))).then(() => toast('已删除选中规则'));
}
function toggleReply() {
  const ids = pickedReplyIds();
  if (!ids.length) { toast('先勾选要切换的规则', 'bad'); return Promise.resolve(null); }
  const rows = (state.data && state.data.replyKeywords || {})[followAccount()] || [];
  return Promise.all(ids.map((id) => {
    const row = rows.find((r) => String(r.id) === String(id));
    return followAction('/api/follow/replies/toggle', { id, enabled: !(row && Number(row.enabled) === 1) });
  })).then(() => toast('已切换选中规则'));
}
function setAllReplies(enabled) {
  const rows = (state.data && state.data.replyKeywords || {})[followAccount()] || [];
  if (!rows.length) { toast('没有可操作的规则', 'bad'); return Promise.resolve(null); }
  return Promise.all(rows.map((r) => followAction('/api/follow/replies/toggle', { id: r.id, enabled })))
    .then(() => toast(enabled ? '已全部启用' : '已全部停用'));
}
function importReplies() {
  const text = $('reply-import-text').value;
  if (!text.trim()) { toast('先粘贴要导入的内容', 'bad'); return Promise.resolve(null); }
  return followAction('/api/follow/replies/import', { text }, '关键词已导入').then((r) => {
    if (r) { $('reply-import-text').value = ''; $('reply-import-text').classList.add('hidden'); $('reply-import-actions').classList.add('hidden'); }
    return r;
  });
}
function saveFieldMsgs() {
  const text = $('field-msgs').value;
  return followAction('/api/follow/field-msgs/save', { text }, '场控文案已保存').then((r) => { if (r) follow.fieldMsgsTouched = false; return r; });
}
function fieldStart() {
  const raw = $('field-interval').value.trim();
  if (raw === '') {
    toast('请填写场控间隔（3–3600 秒）', 'bad');
    return Promise.resolve(null);
  }
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 3 || seconds > 3600) {
    toast('场控间隔需在 3 到 3600 秒之间（当前：' + raw + '）', 'bad');
    return Promise.resolve(null);
  }
  // 界面填秒，接口收毫秒；服务端仍做同一口径校验，双重保险。
  return followAction('/api/follow/field-control/start', { intervalMs: seconds * 1000 }, '定时场控已开启');
}
function fieldPause() { return followAction('/api/follow/field-control/pause', {}, '定时场控已暂停'); }
function fieldResume() { return followAction('/api/follow/field-control/resume', {}, '定时场控已继续'); }
function fieldStop() { return followAction('/api/follow/field-control/stop', {}, '定时场控已停止'); }

function manualReply() {
  const commentId = follow.selectedCommentId;
  const content = $('manual-reply-text').value.trim();
  if (!commentId) { toast('先选中一条弹幕', 'bad'); return Promise.resolve(null); }
  if (!content) { toast('回复内容不能为空', 'bad'); return Promise.resolve(null); }
  return followAction('/api/follow/reply/manual', { commentId, content }, '手动回复已发送').then((r) => {
    if (r) { $('manual-reply-text').value = ''; $('manual-note').textContent = r.state === 'needs_confirm' ? '结果未知，待人工确认（未重发）' : '已发送'; }
    return r;
  });
}

function bindFollow() {
  $('follow-account').addEventListener('change', () => { follow.account = $('follow-account').value; follow.selectedCommentId = ''; renderFollow(state.data || {}); });
  $('btn-follow-ensure').addEventListener('click', () => { void ensureLiveId(); });
  $('btn-dm-start').addEventListener('click', () => { void dmStart(); });
  $('btn-dm-pause').addEventListener('click', () => { void dmPause(); });
  $('btn-dm-resume').addEventListener('click', () => { void dmResume(); });
  $('btn-dm-stop').addEventListener('click', () => { void dmStop(); });
  $('danmaku-list').addEventListener('click', (ev) => {
    const li = ev.target.closest('li[data-cid]');
    if (!li) return;
    follow.selectedCommentId = li.getAttribute('data-cid');
    $('manual-note').textContent = '已选中一条弹幕，输入内容后点「手动 @ 回复」';
    renderDanmaku(state.data || {});
  });
  $('btn-manual-reply').addEventListener('click', () => { void manualReply(); });
  $('btn-reply-add').addEventListener('click', () => { void addReply(); });
  $('btn-reply-del').addEventListener('click', () => { void delReply(); });
  $('btn-reply-toggle').addEventListener('click', () => { void toggleReply(); });
  $('btn-reply-enable-all').addEventListener('click', () => { void setAllReplies(true); });
  $('btn-reply-disable-all').addEventListener('click', () => { void setAllReplies(false); });
  $('btn-reply-import').addEventListener('click', () => {
    $('reply-import-text').classList.remove('hidden');
    $('reply-import-actions').classList.remove('hidden');
    $('reply-import-text').focus();
  });
  $('btn-reply-import-run').addEventListener('click', () => { void importReplies(); });
  $('btn-reply-import-cancel').addEventListener('click', () => {
    $('reply-import-text').classList.add('hidden');
    $('reply-import-actions').classList.add('hidden');
    $('reply-import-text').value = '';
  });
  document.querySelectorAll('.follow-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      follow.tab = tab.getAttribute('data-tab');
      document.querySelectorAll('.follow-tab').forEach((t) => t.classList.toggle('active', t === tab));
      $('follow-tab-replies').classList.toggle('hidden', follow.tab !== 'replies');
      $('follow-tab-field').classList.toggle('hidden', follow.tab !== 'field');
    });
  });
  $('field-msgs').addEventListener('input', () => { follow.fieldMsgsTouched = true; });
  $('btn-field-save').addEventListener('click', () => { void saveFieldMsgs(); });
  $('btn-field-start').addEventListener('click', () => { void fieldStart(); });
  $('btn-field-pause').addEventListener('click', () => { void fieldPause(); });
  $('btn-field-resume').addEventListener('click', () => { void fieldResume(); });
  $('btn-field-stop').addEventListener('click', () => { void fieldStop(); });
}

function render(data) {
  state.data = data;
  state.pulledAt = Date.now();
  renderBanner(data);
  renderAccounts(data);
  renderKpis(data);
  renderRunning(data);
  renderAuth(data);
  renderLogAccounts(data);
  renderLiveAccounts(data);
  renderLive(data);
  renderFollow(data);
  renderCart();
  renderRotation();
  renderRebatch();
  renderStock();
  renderJobs(data);
  renderCollectAccounts(data);
  renderCollection(data);
  renderCatalogAccounts(data);
  buildCatalogControls();
}

async function loadState() {
  try {
    const data = await api('/api/state');
    render(data);
    setConn(true, '服务正常');
    if (!catalog.view) await loadCatalog();
  } catch (e) {
    setConn(false, '服务不可用');
    toast('无法连接本地服务：' + e.message, 'bad');
  }
}

async function loadLogs() {
  const account = $('log-account').value || '__system__';
  state.logAccount = account;
  try {
    const data = await api('/api/logs?account=' + encodeURIComponent(account) + '&limit=200');
    const stats = data.stats || {};
    $('log-meta').textContent = '共 ' + (stats.rows || 0) + ' 条 / 上限 ' + (stats.retentionRows || 20000)
      + (stats.prunedBefore ? ' · 已裁剪至 ' + fmtTime(stats.prunedBefore) : ' · 未裁剪');
    const rows = (data.rows || []).slice().reverse();
    $('log-rows').innerHTML = rows.length
      ? rows.map((r) => '<li><span class="t">' + fmtTime(r.ts) + '</span>'
        + '<span class="lv lv-' + escapeHtml(r.level) + '">' + escapeHtml(r.level.toUpperCase()) + '</span>'
        + '<span class="m">' + escapeHtml(r.msg || '') + (r.fields ? ' ' + escapeHtml(JSON.stringify(r.fields)) : '') + '</span></li>').join('')
      : '<li><span class="t">—</span><span class="lv">INFO</span><span class="m muted">暂无日志</span></li>';
  } catch (e) {
    toast('读取日志失败：' + e.message, 'bad');
  }
}

// ---------- A2：导入 cookie ----------

function openCookieImport() {
  $('cookie-import-panel').classList.remove('hidden');
  $('cookie-import-status').textContent = '';
}

function closeCookieImport() {
  $('cookie-import-panel').classList.add('hidden');
  $('cookie-text').value = '';
  $('cookie-file').value = '';
  $('cookie-file-name').textContent = '';
  $('cookie-import-status').textContent = '';
}

async function importCookieFromText() {
  const text = $('cookie-text').value.trim();
  if (!text) {
    $('cookie-import-status').textContent = '内容为空。请选择 cookie JSON 文件或粘贴 JSON 内容；也可以点上方「扫码添加账号」。';
    toast('请先选择文件或粘贴 cookie JSON', 'bad');
    return;
  }
  $('cookie-import-status').textContent = '正在导入并校验登录态…';
  try {
    const data = await api('/api/account/import-cookie', { method: 'POST', body: { text } });
    const msg = data.check && data.check.message ? '；' + data.check.message : '';
    $('cookie-import-status').textContent = '导入成功，账号 ' + data.accountId + ' 已可用' + msg;
    toast('导入成功，已保存登录态' + msg, 'ok');
    closeCookieImport();
    await loadState();
    await loadLogs();
  } catch (e) {
    // 服务端每条失败原因都写成了可执行的下一步；这里原样展示，不只弹一行错误码。
    $('cookie-import-status').textContent = e.message;
    toast('导入失败：' + e.message, 'bad');
  }
}

// ---------- I2：导出日志 ----------

async function exportLogFile() {
  const account = $('log-account').value || '__system__';
  try {
    const data = await api('/api/logs/export?account=' + encodeURIComponent(account));
    // text 已带 BOM，Blob 直接编码即可，不要再补一个 BOM。
    const blob = new Blob([data.text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = data.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('已导出 ' + data.filename + '（' + data.rows + ' 条，已脱敏）', 'ok');
  } catch (e) {
    toast('导出失败：' + e.message, 'bad');
  }
}

async function viewLogFile() {
  const account = $('log-account').value || '__system__';
  try {
    const data = await api('/api/logs/export?account=' + encodeURIComponent(account));
    $('log-view-text').textContent = data.text.replace(/^\uFEFF/, '');
    $('log-view-title').textContent = data.filename + '（' + data.rows + ' 条，已脱敏）';
    $('log-view-panel').classList.remove('hidden');
  } catch (e) {
    toast('打开查看失败：' + e.message, 'bad');
  }
}

function closeLogView() {
  $('log-view-panel').classList.add('hidden');
}

async function withBusy(fn) {
  if (state.busy) return;
  state.busy = true;
  try { return await fn(); } finally { state.busy = false; }
}

async function startAuthorize(label) {
  return withBusy(async () => {
    $('auth-panel').classList.remove('hidden');
    $('auth-progress').textContent = '正在启动浏览器…';
    $('btn-scan').disabled = true;
    try {
      const data = await api('/api/authorize', { method: 'POST', body: { label: label || '' } });
      const msg = data.check && data.check.message ? '；' + data.check.message : '';
      toast('授权成功，已保存登录态' + msg, 'ok');
    } catch (e) {
      if (e.code === 'AUTH_CANCELLED') toast('已取消扫码授权');
      else toast(e.message, 'bad');
    } finally {
      $('auth-panel').classList.add('hidden');
      $('btn-scan').disabled = false;
      await loadState();
      await loadCatalog();
      await loadLogs();
    }
  });
}

async function cancelAuthorize() {
  try {
    await api('/api/authorize/cancel', { method: 'POST', body: {} });
    toast('已请求取消扫码');
  } catch (e) { toast(e.message, 'bad'); }
}

async function checkAccount(accountId) {
  return withBusy(async () => {
    try {
      const data = await api('/api/check', { method: 'POST', body: { accountId } });
      toast('校验结果：' + data.message, data.status === 'online' ? 'ok' : 'bad');
    } catch (e) { toast(e.message, 'bad'); }
    await loadState();
    await loadLogs();
  });
}

async function checkAll() {
  return withBusy(async () => {
    try {
      const data = await api('/api/check-all', { method: 'POST', body: {} });
      const bad = (data.results || []).filter((r) => !r.ok).length;
      toast('已校验 ' + (data.results || []).length + ' 个账号' + (bad ? '，其中 ' + bad + ' 个失败' : ''), bad ? 'bad' : 'ok');
    } catch (e) { toast(e.message, 'bad'); }
    await loadState();
    await loadLogs();
  });
}

async function startRound(accountId) {
  return withBusy(async () => {
    try {
      await api('/api/stats/start-round', { method: 'POST', body: { accountId } });
      toast('已开始新一轮：本轮计数清零，累计保留', 'ok');
    } catch (e) { toast(e.message, 'bad'); }
    await loadState();
    await loadLogs();
  });
}

async function removeAccount(accountId) {
  const ok = window.confirm('删除账号「' + accountId + '」？\n\n这会删除本机保存的登录态与统计，且不可恢复。');
  if (!ok) return;
  return withBusy(async () => {
    try {
      await api('/api/account/remove', { method: 'POST', body: { accountId, confirm: true } });
      toast('已删除账号与本机登录态', 'ok');
    } catch (e) { toast(e.message, 'bad'); }
    await loadState();
    await loadLogs();
  });
}

function onPickChange(ev) {
  const box = ev.target.closest('input[data-pick]');
  if (!box) return;
  const kind = box.dataset.pick;
  const store = kind === 'result' ? catalog.picked : (kind === 'fixed' ? catalog.fixedPicked : catalog.localPicked);
  const id = String(box.value);
  if (box.checked) store.add(id); else store.delete(id);
  if (kind === 'result') {
    $('cat-tip').textContent = '共 ' + catalog.results.length + ' 条，已勾选 ' + catalog.picked.size + ' 条';
  }
  if (kind === 'local') syncRetryButton();
}

// A5：用该账号扫码保存的登录态，在本工具自带浏览器里打开中控后台。
// 服务端 domain.openBackend 从 secrets 读该账号 cookie，注入到账号专属的 playwright
// 持久化 profile（launchPersistentContext，headless=false 可见窗口），再打开后台页。
// URL 只写在服务端（backend.mjs），前端不硬编码外域地址。
function openBackend(accountId, which) {
  return withBusy(async () => {
    try {
      const data = await api('/api/backend/open', {
        method: 'POST', body: { accountId, which },
      });
      const label = which === 'zs' ? '商家小店后台' : '创作服务平台后台';
      if (data.atLogin) {
        toast(label + '：登录态已失效，跳到了登录页，请点「重新授权」', 'bad');
      } else {
        toast('已在浏览器窗口打开' + label + '（复用该账号登录态）', 'ok');
      }
    } catch (e) { toast('打开后台失败：' + e.message, 'bad'); }
  });
}

function bind() {
  $('btn-refresh').addEventListener('click', async () => { await loadState(); await loadCatalog(); await loadLogs(); });
  $('btn-scan').addEventListener('click', () => { void startAuthorize(''); });
  $('btn-auth-cancel').addEventListener('click', () => { void cancelAuthorize(); });
  $('btn-check-all').addEventListener('click', () => { void checkAll(); });
  $('btn-log-refresh').addEventListener('click', () => { void loadLogs(); });
  $('btn-log-export').addEventListener('click', () => { void exportLogFile(); });
  $('btn-log-view').addEventListener('click', () => { void viewLogFile(); });
  $('btn-log-view-close').addEventListener('click', () => { closeLogView(); });
  $('log-account').addEventListener('change', () => { void loadLogs(); });
  $('btn-cookie-import').addEventListener('click', () => { openCookieImport(); });
  $('btn-cookie-import-cancel').addEventListener('click', () => { closeCookieImport(); });
  $('btn-cookie-import-run').addEventListener('click', () => { void importCookieFromText(); });
  $('cookie-file').addEventListener('change', async (ev) => {
    const file = ev.target.files && ev.target.files[0];
    if (!file) return;
    $('cookie-file-name').textContent = file.name;
    $('cookie-text').value = await file.text();
    $('cookie-import-status').textContent = '已读取文件，请点「确认导入」。';
  });

  $('accounts-body').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    const id = btn.dataset.id;
    if (act === 'check') void checkAccount(id);
    else if (act === 'round') void startRound(id);
    else if (act === 'scan') void startAuthorize(id);
    else if (act === 'cps') void openBackend(id, 'cps');
    else if (act === 'zs') void openBackend(id, 'zs');
    else if (act === 'remove') void removeAccount(id);
  });

  // 选品
  $('cat-account').addEventListener('change', () => {
    catalog.account = $('cat-account').value;
    catalog.picked.clear();
    catalog.localPicked.clear();
    catalog.fixedPicked.clear();
    catalog.params = null;
    catalog.results = [];
    catalog.searchedKeyword = '';
    $('cat-status').textContent = '';
    $('cat-keyword').value = '';
    $('cat-tip').textContent = '';
    void loadCatalog();
  });
  $('btn-cat-search').addEventListener('click', () => { void doSearch({}); });
  $('btn-cat-more').addEventListener('click', () => { void doSearch({ more: true }); });
  $('btn-cat-refine').addEventListener('click', () => { void doRefine(); });
  $('btn-cat-add').addEventListener('click', () => { void addSelectedToLocal(); });
  $('cat-select-all').addEventListener('change', (ev) => {
    const on = ev.target.checked;
    catalog.picked.clear();
    for (const it of catalog.results) {
      if (on) catalog.picked.add(String(it.relItemId));
      else catalog.picked.delete(String(it.relItemId));
    }
    renderResults();
  });
  $('cat-result-body').addEventListener('change', onPickChange);
  $('cat-keyword').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') void doSearch({}); });

  $('btn-import-local').addEventListener('click', () => { void importText('local'); });
  $('btn-import-fixed').addEventListener('click', () => { void importText('fixed'); });

  $('btn-fixed-add').addEventListener('click', () => { void addFixedOne(); });
  $('btn-fixed-del').addEventListener('click', () => { void deleteFixedSelected(); });
  $('fixed-body').addEventListener('change', onPickChange);

  $('local-filter').addEventListener('change', () => { renderLocal(); });
  $('local-keyword').addEventListener('input', () => { renderLocal(); });
  $('local-body').addEventListener('change', onPickChange);
  $('btn-local-del').addEventListener('click', () => { void deleteLocalSelected(); });
  $('btn-local-retry').addEventListener('click', () => { void retryAuth(); });
  $('btn-local-mark').addEventListener('click', () => { void markAuth(); });
  $('btn-local-clear').addEventListener('click', () => { void clearLocal(); });

  // 直播中控（C8–C12）
  $('live-account').addEventListener('change', () => {
    live.account = $('live-account').value;
    live.cart = null;
    live.cartPicked.clear();
    live.shelfRows = [];
    renderShelfRows();
    $('shelf-summary').textContent = '未操作';
    $('cart-note').classList.add('hidden');
    renderCart();
    renderRotation();
    renderLive(state.data || {});
  });
  $('btn-live-probe').addEventListener('click', () => { void probeLive(); });
  $('btn-live-clear').addEventListener('click', () => { void clearLive(); });
  $('btn-shelf-add').addEventListener('click', () => { void shelveSelected(); });
  $('btn-cart-read').addEventListener('click', () => { void readCartNow(); });
  $('btn-cart-add').addEventListener('click', () => { void addPickToCart(); });
  $('btn-cart-remove').addEventListener('click', () => { void removePickFromCart(); });
  $('btn-cart-explain').addEventListener('click', () => { void explainPick(); });
  $('btn-cart-explaining').addEventListener('click', () => { void readExplaining(); });
  $('btn-cart-settle').addEventListener('click', () => { void settleCart(true); });
  $('btn-cart-settle-run').addEventListener('click', () => { void settleCart(false); });
  $('btn-rot-start').addEventListener('click', () => { void startRotation(); });
  $('btn-rot-pause').addEventListener('click', () => { void pauseRotation(); });
  $('btn-rot-resume').addEventListener('click', () => { void resumeRotation(); });
  $('btn-rot-stop').addEventListener('click', () => { void stopRotation(); });

  // 整批换车与备货（与轮换同一区，按钮位置跟着服务端状态走）
  $('btn-rb-start').addEventListener('click', () => { void startRebatch(); });
  $('btn-rb-pause').addEventListener('click', () => { void pauseRebatch(); });
  $('btn-rb-resume').addEventListener('click', () => { void resumeRebatch(); });
  $('btn-rb-stop').addEventListener('click', () => { void stopRebatch(); });
  $('btn-st-start').addEventListener('click', () => { void startStock(); });
  $('btn-st-pause').addEventListener('click', () => { void pauseStock(); });
  $('btn-st-resume').addEventListener('click', () => { void resumeStock(); });
  $('btn-st-stop').addEventListener('click', () => { void stopStock(); });

  // 自动采集与补上架
  $('col-account').addEventListener('change', () => {
    collect.account = $('col-account').value;
    collectNote('');
    renderCollection(state.data || {});
  });
  $('btn-col-kw-add').addEventListener('click', () => { void addKeywords(); });
  $('col-kw-text').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') void addKeywords(); });
  $('col-kw-list').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-kw]');
    if (!btn) return;
    void removeKeyword(btn.dataset.kw);
  });
  $('col-hours').addEventListener('input', () => { $('col-hours').dataset.touched = '1'; });
  $('btn-col-start').addEventListener('click', () => { void startCollection(); });
  $('btn-col-pause').addEventListener('click', () => { void pauseCollection(); });
  $('btn-col-resume').addEventListener('click', () => { void resumeCollection(); });
  $('btn-col-stop').addEventListener('click', () => { void stopCollection(); });
  $('btn-bl-start').addEventListener('click', () => { void startBacklog(); });
  $('btn-bl-pause').addEventListener('click', () => { void pauseBacklog(); });
  $('btn-bl-resume').addEventListener('click', () => { void resumeBacklog(); });
  $('btn-bl-stop').addEventListener('click', () => { void stopBacklog(); });
  $('cart-body').addEventListener('change', (ev) => {
    const box = ev.target.closest('input[data-cart-pick]');
    if (!box) return;
    const id = String(box.dataset.cartPick);
    if (box.checked) live.cartPicked.add(id); else live.cartPicked.delete(id);
  });

  bindFollow();

  window.addEventListener('pagehide', suspendJobsOnLeave);

  // SSE：auth 进度需要实时，其余状态变更也可借此刷新
  try {
    const es = new EventSource('/api/events');
    es.onmessage = (ev) => {
      let msg = null;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (!msg) return;
      if (msg.type === 'state' && msg.payload) render(msg.payload);
      if (msg.type === 'auth') {
        const phase = msg.payload && msg.payload.phase;
        if (phase === 'waiting_scan') {
          $('auth-panel').classList.remove('hidden');
          $('auth-progress').textContent = (msg.payload.hits || 0) + '/' + (msg.payload.required || 3) + ' 个关键 cookie';
        }
        if (phase === 'authorized') $('auth-progress').textContent = '已读取登录态，正在保存…';
      }
      if (msg.type === 'catalog-progress' && msg.payload) {
        $('import-status').textContent = msg.payload.message || '';
      }
      if (msg.type === 'session-invalid') {
        toast('账号登录态已失效，相关任务已停止', 'bad');
        void loadState();
      }
      if (msg.type === 'rotation' && msg.payload && msg.payload.accountId) {
        // 轮换每拍都会推一次：只更新那一格状态再重画，不整页拉 /api/state。
        if (state.data) {
          state.data.rotation = state.data.rotation || {};
          state.data.rotation[msg.payload.accountId] = msg.payload.view || null;
        }
        renderRotation();
      }
      if (msg.type === 'rebatch' && msg.payload && msg.payload.accountId) {
        // 换车每拍推一次（一拍 = 一对下车/上车）：只替换那一格，避免整页重拉。
        if (state.data) {
          state.data.rebatch = state.data.rebatch || {};
          state.data.rebatch[msg.payload.accountId] = msg.payload.view || null;
        }
        renderRebatch();
      }
      if (msg.type === 'stock' && msg.payload && msg.payload.accountId) {
        if (state.data) {
          state.data.stock = state.data.stock || {};
          state.data.stock[msg.payload.accountId] = msg.payload.view || null;
          state.data.shelfOwner = state.data.shelfOwner || {};
          const v = msg.payload.view;
          if (v) state.data.shelfOwner[msg.payload.accountId] = { accountId: msg.payload.accountId, owner: v.owner, text: v.ownerText };
        }
        renderStock();
      }
      if (msg.type === 'collection' && msg.payload && msg.payload.accountId) {
        // 采集每拍推一次：只替换那一格，避免整页重拉（每拍都会发生，重拉会把输入框刷掉）。
        if (state.data) {
          state.data.collection = state.data.collection || {};
          state.data.collection[msg.payload.accountId] = msg.payload.view || null;
          if (msg.payload.view && msg.payload.view.backlog) {
            state.data.backlog = state.data.backlog || {};
            state.data.backlog[msg.payload.accountId] = msg.payload.view.backlog;
          }
        }
        renderCollection(state.data || {});
      }
      if (msg.type === 'backlog' && msg.payload && msg.payload.accountId) {
        if (state.data) {
          state.data.backlog = state.data.backlog || {};
          state.data.backlog[msg.payload.accountId] = msg.payload.view || null;
        }
        renderCollection(state.data || {});
      }
      if (msg.type === 'danmaku' && msg.payload && msg.payload.accountId) {
        // 弹幕/自动回复每拍都会推：只替换那一格，不整页重拉（重拉会把输入框刷掉）。
        if (state.data) {
          state.data.danmaku = state.data.danmaku || {};
          const v = msg.payload.view;
          if (v) state.data.danmaku[msg.payload.accountId] = v;
        }
        renderDanmaku(state.data || {});
      }
      if (msg.type === 'fieldControl' && msg.payload && msg.payload.accountId) {
        if (state.data) {
          state.data.fieldControl = state.data.fieldControl || {};
          const v = msg.payload.view;
          if (v) state.data.fieldControl[msg.payload.accountId] = v;
        }
        renderFieldControl(state.data || {});
      }
      if (msg.type === 'reply' && msg.payload && msg.payload.accountId) {
        // 关键词/文案变更：重拉状态（数据小，且要保证表格与库一致）。
        void loadState();
      }
      if (msg.type === 'accounts') void loadState();
    };
    es.onerror = () => setConn(false, '事件流中断');
  } catch { /* 事件流不可用时仍可手动刷新 */ }
}

bind();
void loadState().then(() => loadLogs());

// 计时器：让"已等待 N 秒"在长等待里持续变化（不额外请求后端）。
setInterval(() => {
  if (!state.authRunning) return;
  const d = state.data && state.data.auth;
  if (!d || !d.running) return;
  const base = state.pulledAt || Date.now();
  const sec = d.elapsedSec + Math.round((Date.now() - base) / 1000);
  $('auth-elapsed').textContent = '已等待 ' + sec + ' 秒';
}, 1000);
