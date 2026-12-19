#!/usr/bin/env node
/**
 * CSP 端到端验证（真实 Chrome/Edge，无需 Playwright 自带内核）。
 *
 * 为什么需要它：CSP 是"部署后才知道有没有配对"的典型改动——nginx 配置写错、
 * 构建产物里残留内联事件属性、沙箱页 CSP 没单独放宽，都只会在浏览器里暴露，
 * 而单测 / jsdom 完全测不到。本脚本用真实浏览器内核跑一遍关键路径。
 *
 * 验证内容：
 *   1. 主页面 CSP 直接从 deploy/nginx.conf 解析（避免脚本与配置漂移）
 *   2. 真实 dist 产物在该 CSP 下正常加载：应用挂载、内联关键 CSS 生效、
 *      完整样式表加载、字体 link 由 JS 动态插入
 *   3. 内联 on* 事件属性被拦截（证明 script-src 'self' 真的生效）
 *   4. 页面真实脚本上下文里 new Function / eval 被拦截
 *      （⚠️ 不能用 page.evaluate：它走 CDP Runtime.evaluate，默认绕过 CSP，是假阴性）
 *   5. CodeRunner 沙箱页：独立文档 + 单独放宽的 CSP 能执行用户代码，
 *      且因 sandbox 无 allow-same-origin 而无法访问父页面 DOM
 *
 * 用法：node scripts/e2e/csp-verify.cjs   （需先 npm run build）
 *   环境变量 CHROME_PATH 可指定浏览器可执行文件路径。
 * 退出码：0 全部通过；1 有失败项；2 环境不满足（无浏览器 / 无 dist / 无 playwright）。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const DIST = path.join(ROOT, 'dist');
const NGINX_CONF = path.join(ROOT, 'deploy', 'nginx.conf');

// ── 从真实 nginx 配置解析 CSP，避免脚本与配置漂移 ──────────────────────────
function parseNginxCsp() {
  const conf = fs.readFileSync(NGINX_CONF, 'utf8');
  const appLine = conf.split('\n').find((l) => l.includes('set $app_csp'));
  if (!appLine) throw new Error('deploy/nginx.conf 中找不到 set $app_csp');
  const appMatch = appLine.match(/set \$app_csp "(.*)";\s*$/);
  if (!appMatch) throw new Error('无法解析 $app_csp 的值');

  const sandboxBlock = conf.match(/location = \/sandbox-runner\.html \{([\s\S]*?)\n {4}\}/);
  if (!sandboxBlock) throw new Error('deploy/nginx.conf 中找不到 /sandbox-runner.html location');
  const sandboxMatch = sandboxBlock[1].match(/add_header Content-Security-Policy "([^"]*)"/);
  if (!sandboxMatch) throw new Error('沙箱 location 未下发 Content-Security-Policy');

  return { appCsp: appMatch[1], sandboxCsp: sandboxMatch[1] };
}

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

// 同源探测脚本：在页面自身脚本上下文里试 new Function / eval，
// 绕开 CDP Runtime.evaluate 对 CSP 的绕过行为。
const EVAL_PROBE_JS = `
(function () {
  var probe = {};
  try { new Function('window.__evalAllowed = true')(); probe.newFunction = 'allowed'; }
  catch (e) { probe.newFunction = 'blocked'; }
  try { eval('window.__evalAllowed2 = true'); probe.eval = 'allowed'; }
  catch (e) { probe.eval = 'blocked'; }
  window.__evalProbe = probe;
})();
`;

const { appCsp, sandboxCsp } = parseNginxCsp();
const browserPath = findBrowser();
if (!browserPath) {
  console.error('[csp-verify] 未找到 Chrome/Edge，可通过 CHROME_PATH 指定');
  process.exit(2);
}
if (!fs.existsSync(path.join(DIST, 'index.html'))) {
  console.error('[csp-verify] 未找到 dist/index.html，请先执行 npm run build');
  process.exit(2);
}

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  console.error('[csp-verify] 未安装 playwright，请执行 npm i -D playwright');
  process.exit(2);
}

// ── 静态服务：dist 产物 + nginx 配置里的 CSP 头 ───────────────────────────
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(req.url.split('?')[0]);

  if (urlPath === '/') {
    res.writeHead(200, { 'content-type': MIME['.html'], 'content-security-policy': appCsp });
    return res.end(fs.readFileSync(path.join(DIST, 'index.html')));
  }
  if (urlPath === '/sandbox-runner.html') {
    res.writeHead(200, {
      'content-type': MIME['.html'],
      'content-security-policy': sandboxCsp,
      'cache-control': 'no-store',
    });
    return res.end(fs.readFileSync(path.join(DIST, 'sandbox-runner.html')));
  }
  if (urlPath === '/__eval_probe.js') {
    res.writeHead(200, { 'content-type': MIME['.js'], 'cache-control': 'no-store' });
    return res.end(EVAL_PROBE_JS);
  }
  // 后端 API 不可用：返回合法 JSON，避免应用因解析错误崩溃
  if (urlPath.startsWith('/api')) {
    res.writeHead(200, { 'content-type': MIME['.json'] });
    return res.end(JSON.stringify({ success: true, data: null }));
  }

  const filePath = path.join(DIST, path.normalize(urlPath));
  if (!filePath.startsWith(DIST) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404);
    return res.end('nope');
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(filePath)] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

const results = {};
const notes = {};

function check(name, ok, detail = '') {
  results[name] = ok;
  if (detail) notes[name] = detail;
}

(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const browser = await chromium.launch({
    headless: true,
    executablePath: browserPath,
    args: ['--no-sandbox'],
  });
  const page = await browser.newPage();
  const cspViolations = [];
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => {
    if (/Content Security Policy/i.test(m.text())) cspViolations.push(m.text());
  });

  await page.goto(`${base}/`, { waitUntil: 'load' });
  await page.waitForTimeout(1500);

  // 1) 应用挂载
  const mounted = await page.evaluate(() => {
    const app = document.getElementById('app');
    return Boolean(app && app.children.length > 0);
  });
  check('真实 dist 在 CSP 下应用成功挂载', mounted);

  // 2) 内联关键 CSS 生效 —— 这是 style-src 'unsafe-inline' 的必要性证明
  const inlineStyle = await page.evaluate(() => {
    const style = document.querySelector('style');
    if (!style) return { exists: false };
    try {
      return { exists: true, rules: style.sheet ? style.sheet.cssRules.length : 0 };
    } catch (e) {
      return { exists: true, rules: -1, error: e.message };
    }
  });
  check(
    '内联 <style> 关键 CSS 已解析生效（style-src unsafe-inline 必需）',
    inlineStyle.exists && inlineStyle.rules > 0,
    `rules=${inlineStyle.rules}`,
  );

  // 3) 完整样式表已加载（移除内联 onload 异步改写后的回归点）
  const cssLoaded = await page.evaluate(() => {
    const link = document.querySelector('link[rel="stylesheet"][href*="/assets/"]');
    if (!link) return 'no-link';
    if (!link.sheet) return 'no-sheet';
    return link.sheet.cssRules.length > 10 ? 'loaded' : `empty(${link.sheet.cssRules.length})`;
  });
  check('完整 CSS 样式表已加载（无内联 onload 改写）', cssLoaded === 'loaded', `css=${cssLoaded}`);

  // 4) 字体 link 由 main.js 动态插入
  const fontLink = await page.evaluate(() => {
    const link = document.querySelector('link[rel="stylesheet"][href*="fonts.googleapis.com"]');
    return link ? link.href : null;
  });
  check('字体样式表由 JS 动态插入', Boolean(fontLink), fontLink || '未找到');

  // 5) 运行时 DOM 无内联 on* 事件属性
  const inlineHandlers = await page.evaluate(() => {
    let count = 0;
    for (const el of document.querySelectorAll('*')) {
      for (const attr of el.attributes) {
        if (/^on[a-z]+$/i.test(attr.name)) count += 1;
      }
    }
    return count;
  });
  check('页面运行时无内联 on* 事件属性', inlineHandlers === 0, `count=${inlineHandlers}`);

  // 6) 注入的内联 on* 处理器被 CSP 拦截（证明策略确实生效）
  const inlineBlocked = await page.evaluate(async () => {
    const div = document.createElement('div');
    div.setAttribute('onclick', 'window.__pwned = true');
    div.textContent = 'x';
    document.body.appendChild(div);
    div.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 100));
    return window.__pwned !== true;
  });
  check('注入的内联 on* 处理器被 CSP 拦截', inlineBlocked === true);

  // 7) eval / new Function 在页面真实脚本上下文被拦截
  const evalResult = await page.evaluate(async () => {
    const result = { inlineScriptBlocked: null, probe: null, detail: '' };
    // 7a) 动态插入内联 <script> 应被拦截
    try {
      const s = document.createElement('script');
      s.textContent = 'window.__inlineScriptRan = true;';
      document.body.appendChild(s);
    } catch { /* 忽略 */ }
    await new Promise((r) => setTimeout(r, 100));
    result.inlineScriptBlocked = window.__inlineScriptRan !== true;

    // 7b) 同源外部脚本里执行 new Function / eval
    window.__evalProbe = null;
    try {
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = '/__eval_probe.js';
        s.onload = resolve;
        s.onerror = reject;
        document.head.appendChild(s);
      });
    } catch (err) {
      result.detail = 'probe 脚本加载失败：' + err.message;
      return result;
    }
    result.probe = window.__evalProbe;
    result.detail = JSON.stringify(window.__evalProbe);
    return result;
  });
  check('动态内联 <script> 被 CSP 拦截', evalResult.inlineScriptBlocked === true);
  check(
    '页面脚本上下文 new Function 被 CSP 拦截',
    evalResult.probe?.newFunction === 'blocked',
    evalResult.detail,
  );
  check(
    '页面脚本上下文 eval 被 CSP 拦截',
    evalResult.probe?.eval === 'blocked',
    evalResult.detail,
  );

  // 8) CodeRunner 沙箱：独立文档 + 单独放宽 CSP
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.id = 'sb';
    frame.src = '/sandbox-runner.html';
    frame.setAttribute('sandbox', 'allow-scripts');
    document.body.appendChild(frame);
    window.__sandboxOut = null;
    window.addEventListener('message', (event) => {
      if (event.data && event.data.type === 'user-result') window.__sandboxOut = event.data.value;
    });
  });
  await page.waitForTimeout(500);

  const sandboxRan = await page.evaluate(async () => {
    const frame = document.getElementById('sb');
    frame.contentWindow.postMessage({
      type: 'run',
      script: 'parent.postMessage({ type: "user-result", value: 6 * 7 }, "*");',
    }, '*');
    await new Promise((r) => setTimeout(r, 500));
    return window.__sandboxOut;
  });
  check('沙箱页在放宽 CSP 下执行用户代码', sandboxRan === 42, `out=${sandboxRan}`);

  // 9) 沙箱隔离：sandbox 无 allow-same-origin，无法读写父页面 DOM
  const isolated = await page.evaluate(async () => {
    const frame = document.getElementById('sb');
    frame.contentWindow.postMessage({
      type: 'run',
      script: 'try { parent.document.title; parent.postMessage({type:"user-result", value:"ESCAPED"}, "*"); }'
        + ' catch (e) { parent.postMessage({type:"user-result", value:"ISOLATED"}, "*"); }',
    }, '*');
    await new Promise((r) => setTimeout(r, 500));
    return window.__sandboxOut;
  });
  check('沙箱无法访问父页面 DOM（无 allow-same-origin）', isolated === 'ISOLATED', `out=${isolated}`);

  // 10) 沙箱页 CSP 头确实是单独放宽的版本
  const sandboxHeader = await page.evaluate(async () => {
    const res = await fetch('/sandbox-runner.html', { cache: 'no-store' });
    return res.headers.get('content-security-policy');
  });
  check(
    '沙箱页 CSP 独立放宽且默认拒绝',
    Boolean(sandboxHeader)
      && /script-src[^;]*'unsafe-inline'/.test(sandboxHeader)
      && /default-src 'none'/.test(sandboxHeader),
    sandboxHeader || '无',
  );

  await browser.close();
  server.close();

  const failed = Object.entries(results).filter(([, v]) => v !== true);
  console.log('\n[csp-verify] CSP 来源：deploy/nginx.conf');
  console.log(`[csp-verify] 浏览器：${browserPath}`);
  for (const [name, ok] of Object.entries(results)) {
    console.log(`  ${ok ? '✓' : '✗'} ${name}${notes[name] ? ` — ${notes[name]}` : ''}`);
  }
  // 内联 on*/内联 script 被拦截是预期违规，其余需人工确认
  const unexpected = cspViolations.filter((t) => !/inline event handler|inline script|unsafe-inline/i.test(t));
  if (unexpected.length) {
    console.log(`\n[csp-verify] 非预期 CSP 违规 ${unexpected.length} 条：`);
    unexpected.slice(0, 5).forEach((t) => console.log('  - ' + t.slice(0, 200)));
  }
  if (pageErrors.length) {
    console.log(`\n[csp-verify] 页面脚本错误 ${pageErrors.length} 条（后端未启动属预期）：`);
    pageErrors.slice(0, 5).forEach((t) => console.log('  - ' + t.slice(0, 160)));
  }
  console.log(`\n[csp-verify] ${Object.keys(results).length - failed.length}/${Object.keys(results).length} 通过`);
  process.exit(failed.length ? 1 : 0);
})().catch((err) => {
  console.error('[csp-verify] 运行异常：' + err.message);
  server.close();
  process.exit(1);
});
