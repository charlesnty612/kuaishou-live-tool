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
  // sseBroken：记住这条流断过没有。断线重连后追平一次全页状态；首次连接不追平（不刷屏）。
  let sseBroken = false;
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
      if (msg.type === 'jobs' && Array.isArray(msg.payload)) {
        // 长驻任务台账变了：只重画任务区，不整页重拉（会把输入框刷掉）。
        if (state.data) state.data.jobs = msg.payload;
        renderJobs(state.data || { jobs: msg.payload });
      }
      if (msg.type === 'accounts') void loadState();
    };
    es.onerror = () => { sseBroken = true; setConn(false, '事件流中断'); };
    es.onopen = () => { setConn(true, '服务正常'); if (sseBroken) { sseBroken = false; void loadState(); } };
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
