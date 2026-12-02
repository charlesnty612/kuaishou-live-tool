// A2 导入 cookie：把用户粘贴/选文件得到的 JSON 变成可用登录态的唯一入口。
//
// 三条硬规则（每条都对应一个会真实发生的坏结果）：
//   1) 域名/路径由平台域默认补全（见 ks-session.normalizeCookies），界面不许让用户
//      手填这些技术参数——填错一个字符就变成"偶发 401"，而用户根本无法自查；
//   2) 身份字段必须是 userId/sellerId/merchantSellerId 之一，否则和扫码路径一样
//      拒绝：拿不到稳定主键就会让同一账号重复入库，后续统计与日志被拆成多份；
//   3) 静态过期字段（expires/expirationDate）需要先于"关键 cookie 不足"判定，
//      否则用户会拿到"缺 sid"这种完全指错方向的提示。
import { ok, fail, AppError } from './result.mjs';
import { accountIdFromCookies } from './accounts.mjs';
import { loginCookieHits, MIN_LOGIN_COOKIE_HITS } from './auth.mjs';
import { normalizeCookies } from './ks-session.mjs';

/** 过期字段兼容三种常见导出形态：秒级/毫秒级 epoch 与日期字符串。 */
function expiryMs(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') return value > 1e12 ? value : value * 1000;
  if (typeof value === 'string') {
    if (/^\d+$/.test(value)) {
      const n = Number(value);
      return n > 1e12 ? n : n * 1000;
    }
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/**
 * 解析并校验 cookie 文本。返回 Result：
 *   ok 时 value = { cookies, accountId, hits, keys, missing, dropped, expiredCount }
 *   fail 时 error.message 是可直接照做的提示，不是一行错误码。
 */
export function parseCookieJson(text, { now = Date.now() } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw) {
    return fail(new AppError('COOKIE_EMPTY',
      '内容为空。请在已登录的快手商家后台浏览器里导出 cookie JSON 后粘贴到文本框，或点「扫码添加账号」重新授权。'));
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail(new AppError('COOKIE_BAD_JSON',
      '不是合法的 JSON。请确认复制的是完整的一段数组（形如 [{name,value,domain}]），不要带解释文字、不要截断；也可以改用「扫码添加账号」。'));
  }
  if (!Array.isArray(parsed)) {
    return fail(new AppError('COOKIE_NOT_ARRAY',
      '格式不对：需要 cookie 数组 [{name,value,domain}]，当前不是数组。请从浏览器导出完整 JSON 文件后再粘贴。'));
  }

  const nowMs = Number(now()) || Date.now();
  const live = [];
  let expiredCount = 0;
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const exp = expiryMs(item.expires ?? item.expirationDate);
    if (exp !== null && exp <= nowMs) { expiredCount += 1; continue; }
    live.push(item);
  }

  const normalized = normalizeCookies(live);
  if (!normalized.cookies.length) {
    if (expiredCount > 0) {
      return fail(new AppError('COOKIE_EXPIRED',
        'cookie 已过期（' + expiredCount + ' 条）。请重新从已登录的快手商家后台导出未过期的 cookie 再导入；旧文件无法恢复。'));
    }
    return fail(new AppError('COOKIE_NO_VALID',
      '没有可用的 cookie 条目：每条至少要有非空的 name 和 value。请检查导出内容是否完整，或改用「扫码添加账号」。'));
  }

  const accountId = accountIdFromCookies(normalized.cookies);
  if (!accountId) {
    return fail(new AppError('COOKIE_NO_IDENTITY',
      '缺少身份字段 userId / sellerId / merchantSellerId 之一，无法识别是哪一个账号。请从已登录的快手商家后台重新导出完整 cookie，或点「扫码添加账号」。'));
  }

  const hits = loginCookieHits(normalized.cookies);
  if (!hits.satisfied) {
    return fail(new AppError('COOKIE_INCOMPLETE',
      '关键 cookie 只有 ' + hits.hits + '/' + MIN_LOGIN_COOKIE_HITS + ' 个（缺 '
      + hits.missing.join('、') + '）。这份 cookie 不完整，导入后会被判为失效。请重新导出完整 cookie 或改用「扫码添加账号」。',
      { hits: hits.hits, missing: hits.missing, expiredCount }));
  }

  return ok({
    cookies: normalized.cookies,
    accountId,
    hits: hits.hits,
    keys: hits.keys,
    missing: hits.missing,
    dropped: normalized.dropped,
    expiredCount,
  });
}
