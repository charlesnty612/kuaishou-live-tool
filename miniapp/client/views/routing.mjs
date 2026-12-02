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

