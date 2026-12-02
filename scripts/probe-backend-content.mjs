// 增强探针：打开后台页后等待稳定，判断是真后台还是未登录外壳。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPlaywrightLauncher } from '../miniapp/node/lib/browser-launcher.mjs';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a5probe2-'));
const launcher = createPlaywrightLauncher();
const context = await launcher.launch({ userDataDir: dir, headless: true });
const page = context.pages()[0] || await context.newPage();
const out = {};
for (const [key, url] of [['cps','https://cps.kwaixiaodian.com/pc/promoter/selection-center/home'],['zs','https://zs.kwaixiaodian.com/page/helper']]) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(6000);
  out[key] = { url: page.url(), title: await page.title() };
  const txt = (await page.locator('body').innerText().catch(()=>'')) || '';
  out[key].bodyLen = txt.length;
  out[key].bodyHead = txt.slice(0, 300).replace(/\s+/g,' ');
  out[key].hasLoginWord = /登录|扫码|验证码|选择您登录的身份/.test(txt);
  out[key].loginFormCount = await page.locator('input[type=password], [class*=login], [class*=Login]').count().catch(()=>0);
  await page.screenshot({ path: path.join(dir, key + '.png') }).catch(()=>{});
}
console.log(JSON.stringify(out, null, 2));
await context.close();
fs.rmSync(dir, { recursive: true, force: true });
