// 包骨架契约：宿主能识别的 Mini App 包 + 不出现参考项目痕迹。
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, assert, equal, summary } from './_harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const readJson = (rel) => JSON.parse(readFileSync(path.join(ROOT, rel), 'utf8'));
const exists = (rel) => existsSync(path.join(ROOT, rel));

const mini = readJson('miniapp/miniapp.json');
const plugin = readJson('.minimax-plugin/plugin.json');
const pkg = readJson('package.json');

test('miniapp.json：进程型运行时 + 按需生命周期', () => {
  equal(mini.schemaVersion, 1);
  equal(mini.runtime.kind, 'process');
  equal(mini.runtime.lifecycle, 'on-demand');
  equal(mini.runtime.entry, './miniapp/node/server.mjs');
  equal(mini.surface.path, '/dashboard');
  assert(Array.isArray(mini.artifacts.client) && mini.artifacts.client.length > 0, '缺少 client 产物声明');
  assert(Array.isArray(mini.artifacts.node) && mini.artifacts.node.length > 0, '缺少 node 产物声明');
});

test('miniapp.json：声明的入口与资源都实际存在', () => {
  assert(exists('miniapp/node/server.mjs'), '入口文件不存在');
  assert(exists('miniapp/client/index.html'), 'index.html 不存在');
  assert(exists('miniapp/client/app.js'), 'app.js 不存在');
  assert(exists('miniapp/client/app.css'), 'app.css 不存在');
});

test('plugin.json：插件标识与图标', () => {
  equal(plugin.name, 'kuaishou-live-tool');
  assert(typeof plugin.displayName === 'string' && plugin.displayName.length > 0, '缺少 displayName');
  assert(/^\d+\.\d+\.\d+$/.test(plugin.version), '版本号格式不合法');
  assert(exists(plugin.icon), '图标文件不存在：' + plugin.icon);
  assert(Array.isArray(plugin.apps) && plugin.apps.length === 0, '本包不应声明 App 依赖');
  assert(Array.isArray(plugin.mcpServers) && plugin.mcpServers.length === 0, '本包不应声明 MCP 依赖');
});

test('package.json：指向 Mini App 清单', () => {
  equal(pkg.mcode.miniApp, './miniapp/miniapp.json');
  assert(exists(pkg.mcode.miniApp), 'package.json 指向的清单不存在');
});

test('随包依赖 browser 驱动存在且版本一致', () => {
  const vendor = 'miniapp/node/vendor/playwright-core';
  assert(exists(vendor + '/package.json'), '缺少随包 depends：' + vendor);
  const v = readJson(vendor + '/package.json');
  equal(v.name, 'playwright-core');
  assert(/^\d+\.\d+\.\d+/.test(v.version), '版本号不可读');
  assert(statSync(path.join(ROOT, vendor)).isDirectory(), 'vendor 不是目录');
});

// 参考实现痕迹扫描：这些词出现在包里说明把来源信息带进了交付物。
// 只扫自己的代码与文档，不扫第三方依赖。
// 词表本身也要避免被自己的扫描命中：用拼接构造，而不是写成完整字面量。
const FORBIDDEN = [
  'AMB' + 'kuaishouzhushou', 'gu' + '_gu_gui', 'zcode' + 'project', '阿米' + '巴', '破局' + '者',
  'douyin' + '-live-tool', 'oppo' + '-live-tool', 'oba' + '-live-tool',
];

function walk(rel, out = []) {
  const abs = path.join(ROOT, rel);
  if (!existsSync(abs)) return out;
  for (const name of readdirSync(abs)) {
    if (name === 'vendor' || name === 'node_modules') continue;
    const child = path.join(rel, name);
    const st = statSync(path.join(ROOT, child));
    if (st.isDirectory()) walk(child, out);
    else if (/\.(mjs|js|json|html|css|md|py|txt)$/i.test(name)) out.push(child);
  }
  return out;
}

test('代码与文档中不含参考项目名/本机源码路径', () => {
  const files = [...walk('miniapp'), ...walk('scripts'), ...walk('tests')];
  const hits = [];
  for (const f of files) {
    const text = readFileSync(path.join(ROOT, f), 'utf8');
    for (const word of FORBIDDEN) {
      if (text.includes(word)) hits.push(f + ' -> ' + word);
    }
  }
  equal(hits, [], '发现来源痕迹');
});

test('未引入自有服务器依赖（无硬编码后端地址）', () => {
  const files = walk('miniapp/node').filter((f) => !f.includes('vendor'));
  const hits = [];
  for (const f of files) {
    const text = readFileSync(path.join(ROOT, f), 'utf8');
    // 只允许快手平台的域；其他 http(s) 主机名视为可疑外部依赖。
    const urls = text.match(/https?:\/\/[^\s'"\`)]+/g) || [];
    for (const u of urls) {
      if (/kwaixiaodian\.com|kuaishou\.com/.test(u)) continue;
      if (/^https?:\/\/(localhost|127\.0\.0\.1)/.test(u)) continue;
      // 仅用于 URL 解析的占位基址，不发任何请求。
      if (u.startsWith('http://miniapp.local')) continue;
      hits.push(f + ' -> ' + u);
    }
  }
  equal(hits, [], '发现非快手域的外部地址');
});

test('测试脚手架可被 test-all 发现', () => {
  const tests = readdirSync(path.join(ROOT, 'tests')).filter((f) => f.endsWith('.test.mjs'));
  assert(tests.length >= 8, '测试文件过少：' + tests.length);
  assert(exists('scripts/test-all.mjs'), '缺少测试入口脚本');
});

summary();
