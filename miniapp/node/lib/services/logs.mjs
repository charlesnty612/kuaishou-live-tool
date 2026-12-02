// 日志与统计服务：从 domain.mjs 纯搬迁，无行为变更。
// 只依赖 ports/store/纯工具；共享助手以 deps 注入。
import { ok, fail, AppError } from '../result.mjs';
import { SYSTEM_ACCOUNT_ID, maskAccountLabel } from '../privacy.mjs';

export function createLogsService(deps) {
  const { logs, statsStore, find, accounts, log, now } = deps;

  async function svc_exportLogs(accountId) {
    const id = String(accountId ?? '');
    if (id !== SYSTEM_ACCOUNT_ID && !find(id)) {
      return fail(new AppError('ACCOUNT_NOT_FOUND', '账号不存在：' + id));
    }
    const out = await logs.exportText(id, { now: now });
    await log(SYSTEM_ACCOUNT_ID, 'info', 'log_export',
      '已导出 ' + maskAccountLabel(id) + ' 的运行日志（' + out.rows + ' 条）',
      { rows: out.rows, prunedBefore: out.stats.prunedBefore });
    return ok(out);
  }

  async function svc_recentLogs(accountId, limit = 200) {
    const rows = await logs.recent(String(accountId), limit);
    const stats = await logs.stats(String(accountId));
    return ok({ rows, stats });
  }

  async function svc_logAccounts() {
    const ids = [...accounts().map((a) => a.id), SYSTEM_ACCOUNT_ID];
    return ok(ids.map((id) => ({ id, label: id === SYSTEM_ACCOUNT_ID ? '系统' : id })));
  }

  async function svc_accountStats(accountId) {
    const id = String(accountId);
    if (id !== SYSTEM_ACCOUNT_ID && !find(id)) {
      return fail(new AppError('ACCOUNT_NOT_FOUND', '账号不存在：' + id));
    }
    return ok({ stats: statsStore.snapshot(id), log: await logs.stats(id) });
  }

  return {
    exportLogs: svc_exportLogs,
    recentLogs: svc_recentLogs,
    logAccounts: svc_logAccounts,
    accountStats: svc_accountStats,
  };
}
