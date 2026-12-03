// pause/stop 的锁收口（P1-22）：在途 tick 未收尾就把释放延后到它的 finally，
// 避免「暂停即放锁」让在途写与后续任务并发。判定与收口复用 defer-release.mjs，
// 不另写一套在途锁逻辑。
import { shouldDefer, releaseInFinally } from './defer-release.mjs';

export { releaseInFinally };

/** 释放或延后释放账号锁；返回 true 表示已立即释放。 */
export function pauseRelease(entry, { jobsRuntime, id, error }) {
  if (!entry || entry.released) return false;
  if (shouldDefer(entry)) {
    entry.deferRelease = { status: 'done', error: String(error || '') };
    return false;
  }
  jobsRuntime.release({ taskId: entry.taskId, record: entry.record }, { accountId: id, status: 'done', error: String(error || '') });
  entry.released = true;
  return true;
}
