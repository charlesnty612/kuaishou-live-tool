// 探针：验证「用账号 cookie 注入 playwright persistent context 打开中控后台」这条链路。
// 不读/不打印任何真实 cookie；默认用合成 cookie。真实登录态验证需用户自己提供 cookie。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPlaywrightLauncher } from '../miniapp/node/lib/browser-launcher.mjs';

const PORT = 18781;
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname === '/check') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('COOKIE:' + (req.headers.cookie || 'none'));
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a5probe-'));
const launcher = createPlaywrightLauncher();
const context = await launcher.launch({ userDataDir: dir, headless: true });
const page = context.pages()[0] || await context.newPage();

// 1) addCookies 注入是否会被浏览器带到目标域
await context.addCookies([{ name: 'a5inject', value: 'FROM_ADDCOOKIES', url: 'http://127.0.0.1:' + PORT + '/check' }]);
await page.goto('http://127.0.0.1:' + PORT + '/check', { waitUntil: 'domcontentloaded' });
const injectCheck = (await page.content()).replace(/<[^>]*>/g, '').trim();

// 2) 用这份 context 打开 CPS 后台页，记录落点（合成 cookie 预期落登录页）
await page.goto('https://cps.kwaixiaodian.com/pc/promoter/selection-center/home', { waitUntil: 'domcontentloaded', timeout: 60000 });
const cpsUrl = page.url();
const cpsTitle = await page.title();

// 3) 同 context 打开 ZS 后台页
await page.goto('https://zs.kwaixiaodian.com/page/helper', { waitUntil: 'domcontentloaded', timeout: 60000 });
const zsUrl = page.url();
const zsTitle = await page.title();

console.log(JSON.stringify({ injectCheck, cpsUrl, cpsTitle, zsUrl, zsTitle }, null, 2));
await context.close();
server.close();
fs.rmSync(dir, { recursive: true, force: true });
