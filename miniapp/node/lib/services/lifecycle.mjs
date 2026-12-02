// 退出编排服务：从 domain.mjs 纯搬迁，无行为变更。
// 只依赖 ports / store / jobs-runtime / 纯工具；共享状态以 deps 注入引用。
import { STOP_REASON } from '../rotation.mjs';
import { COLLECTION_STATUS, COLLECTION_STOP } from '../collection.mjs';
import { JOB_STATUS, JOB_PAUSE_REASON, JOB_KINDS } from '../jobs.mjs';

export function createLifecycleService(deps) {
  const {
    backendOpener, authorizer, jobsRuntime, jobs, logger,
    rotations, collections, backlogs, rebatches, stocks,
    danmakuPollers, fieldControls, commentSenders, aborts,
    unregisterNotifier, getPersistQueue,
  } = deps;

  async function dispose() {
    try { await backendOpener.dispose(); } catch {}
    try { authorizer.cancel(); } catch {}
    // 定时器必须在退出前摘掉：否则进程被 dispose 之后还会有一拍在后台发讲解请求。
    for (const [id, entry] of rotations) {
      jobsRuntime.clear(entry);
      entry.rotation.stop(STOP_REASON.MANUAL, '服务已停止');
      if (!entry.released) {
        jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, {
          accountId: id, status: 'done', error: '服务已停止',
        });
        entry.released = true;
      }
      // 退出时写成「已暂停（进程退出）」而不是「运行中」：这是界面重开时看到的事实，
      // 也是唯一能让用户判断「要不要接着跑」的信息。停止（终态）会丢掉这个选择。
      try {
        await jobsRuntime.pause(JOB_KINDS.rotation.kind, id, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），任务已暂停；重新打开后可从断点继续',
          cursor: entry.rotation.cursor(),
        });
      } catch (e) {
        logger?.warn?.('job_pause_on_dispose_failed', { error: e?.message || String(e) });
      }
    }
    rotations.clear();

    // 采集与补上架：同样先摘定时器再落「已暂停（进程退出）」。
    // 顺序不能反：先写台账再摘定时器，进程恰好在中间退出就会留下一拍没摘掉的请求。
    for (const [id, entry] of collections) {
      jobsRuntime.clear(entry);
      entry.run.stop(COLLECTION_STOP.MANUAL, '服务已停止');
      if (!entry.released) {
        jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await jobsRuntime.pause(JOB_KINDS.collection.kind, id, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），自动采集已暂停；重新打开后可从断点继续',
          cursor: { ...entry.run.cursor(), preset: entry.meta.preset, hours: entry.meta.hours },
        });
      } catch (e) {
        logger?.warn?.('job_pause_on_dispose_failed', { error: e?.message || String(e) });
      }
    }
    collections.clear();

    for (const [id, entry] of backlogs) {
      jobsRuntime.clear(entry);
      entry.status = COLLECTION_STATUS.PAUSED;
      if (!entry.released) {
        jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await jobsRuntime.pause(JOB_KINDS.backlog.kind, id, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），自动补上架已暂停；重新打开后可从断点继续',
        });
      } catch (e) {
        logger?.warn?.('job_pause_on_dispose_failed', { error: e?.message || String(e) });
      }
    }
    backlogs.clear();

    // 换车与备货：同样先摘定时器再落「已暂停（进程退出）」。
    // 换车的游标里带着「已下几件 / 已上几件」，暂停时必须原样留下来 ——
    // 那是用户重开界面后判断「要不要继续」的唯一依据。
    for (const [id, entry] of rebatches) {
      jobsRuntime.clear(entry);
      entry.done = true;
      if (!entry.released) {
        jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await jobsRuntime.pause(JOB_KINDS.rebatch.kind, id, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），整批换车已暂停；重新打开后可先对账再继续',
          cursor: entry.cursor,
        });
      } catch (e) {
        logger?.warn?.('job_pause_on_dispose_failed', { error: e?.message || String(e) });
      }
    }
    rebatches.clear();

    for (const [id, entry] of stocks) {
      jobsRuntime.clear(entry);
      entry.status = COLLECTION_STATUS.PAUSED;
      if (!entry.released) {
        jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await jobsRuntime.pause(JOB_KINDS.stock.kind, id, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），备货已暂停；重新打开后可先对账再继续',
          cursor: entry.cursor,
        });
      } catch (e) {
        logger?.warn?.('job_pause_on_dispose_failed', { error: e?.message || String(e) });
      }
    }
    stocks.clear();

    // 跟播：弹幕监听与场控先摘定时器/停轮询，再落「已暂停（进程退出）」。
    for (const [id, entry] of danmakuPollers) {
      entry.running = false;
      if (entry.poller) entry.poller.stop();
      jobsRuntime.clear(entry);
      if (!entry.released) {
        jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await jobsRuntime.pause(JOB_KINDS.danmaku.kind, id, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），弹幕监听已暂停；重新打开后可从断点继续',
          cursor: { liveStreamId: String(entry.liveId || ''), seenCount: entry.newCount, streak: entry.poller ? entry.poller.streak : 0 },
        });
      } catch (e2) { logger?.warn?.('job_pause_on_dispose_failed', { error: e2?.message || String(e2) }); }
    }
    danmakuPollers.clear();

    for (const [id, entry] of fieldControls) {
      entry.running = false;
      jobsRuntime.clear(entry);
      if (!entry.released) {
        jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: '服务已停止' });
        entry.released = true;
      }
      try {
        await jobsRuntime.pause(JOB_KINDS.field_control.kind, id, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），定时场控已暂停；重新打开后可从断点继续',
          cursor: entry.ctrl.cursor,
        });
      } catch (e2) { logger?.warn?.('job_pause_on_dispose_failed', { error: e2?.message || String(e2) }); }
    }
    fieldControls.clear();
    commentSenders.clear();

    // 兜底：台账里任何仍是 running 的记录（例如没有内存对象的种类）都收口成暂停，
    // 保证进程退出后不存在「幽灵运行态」。
    for (const rec of jobs.list()) {
      if (rec.status !== JOB_STATUS.RUNNING) continue;
      try {
        await jobsRuntime.pause(rec.kind, rec.accountId, {
          reason: JOB_PAUSE_REASON.PROCESS_EXIT,
          message: '服务已停止（进程退出），任务已暂停；重新打开后可从断点继续',
        });
      } catch (e) {
        logger?.warn?.('job_pause_on_dispose_failed', { error: e?.message || String(e) });
      }
    }
    for (const [, set] of aborts) for (const stop of set) { try { stop(); } catch {} }
    aborts.clear();
    unregisterNotifier?.();
    try { await getPersistQueue(); } catch {}
  }

  return { dispose };
}
