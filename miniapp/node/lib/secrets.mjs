// 登录态存储：按账号分文件，权限尽量收紧（0600）。
//
// 说明一个必须如实告知用户的事实：本机没有操作系统的密钥保护能力（等同于桌面端
// 的 DPAPI），所以登录态只能以明文存于本机的数据目录，靠文件权限隔离。界面里
// 必须把这一点讲清楚，不能让用户误以为"和桌面软件一样加密"。
//
// 另一个刻意的取舍：**导出/日志/统计永远不读这里**。cookie 值只在发起请求时
// 从内存取出，不进入任何可导出的文件。
import fs from 'node:fs/promises';
import path from 'node:path';
import { logFileKey } from './logs.mjs';

export class SecretStore {
  constructor({ dir } = {}) {
    if (!dir) throw new Error('SecretStore 需要 dir');
    this.dir = path.resolve(dir);
  }

  fileFor(accountId) {
    return path.join(this.dir, logFileKey(accountId) + '.json');
  }

  async save(accountId, cookies) {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const file = this.fileFor(accountId);
    const tmp = file + '.tmp';
    const body = JSON.stringify({ accountId, savedAt: Date.now(), cookies: Array.isArray(cookies) ? cookies : [] }, null, 2);
    await fs.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, file);
    try { await fs.chmod(file, 0o600); } catch { /* Windows 上 chmod 语义有限，忽略 */ }
    return file;
  }

  async load(accountId) {
    try {
      const raw = await fs.readFile(this.fileFor(accountId), 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed?.cookies) ? parsed.cookies : null;
    } catch (e) {
      if (e && e.code === 'ENOENT') return null;
      return null; // 损坏按"没有登录态"处理，让用户重新扫码，而不是拿半截 cookie 去请求
    }
  }

  async has(accountId) {
    try { await fs.access(this.fileFor(accountId)); return true; } catch { return false; }
  }

  async remove(accountId) {
    try { await fs.rm(this.fileFor(accountId), { force: true }); } catch { /* 已不存在视为删除成功 */ }
  }
}
