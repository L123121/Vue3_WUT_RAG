#!/usr/bin/env node
/**
 * 部署后冒烟检查（只读、无副作用）。
 *
 * 覆盖这次收尾改动里"单测覆盖不到、只能在真实进程/nginx 上验证"的几项：
 *   - 基础探针 /api/live、/api/ready、/api/health 的形状
 *   - 前端构建产物可访问，index.html 不含内联 onload 事件属性（严格 CSP 回归）
 *   - /sandbox-runner.html（CodeRunner 沙箱独立页）可访问
 *   - 经 nginx 部署时：主页面 CSP 为 script-src 'self'，沙箱页 CSP 单独放宽
 *   - 提供管理员凭据时：/api/config/effective 返回 200 且不含密钥字段
 *
 * 用法：
 *   node scripts/smoke-check.mjs
 *   SMOKE_BASE_URL=https://your-domain.com node scripts/smoke-check.mjs
 *   SMOKE_ADMIN_TOKEN='<jwt>' node scripts/smoke-check.mjs
 *   SMOKE_ADMIN_COOKIE='auth_token=...' node scripts/smoke-check.mjs
 *   node scripts/smoke-check.mjs --require-csp   # 要求响应必须带 CSP 头（nginx 前置时用）
 *
 * 退出码：0 全部通过；1 有失败项。
 */

const args = new Set(process.argv.slice(2));
const REQUIRE_CSP = args.has('--require-csp');
const BASE_URL = (process.env.SMOKE_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const ADMIN_TOKEN = process.env.SMOKE_ADMIN_TOKEN || '';
const ADMIN_COOKIE = process.env.SMOKE_ADMIN_COOKIE || '';
const TIMEOUT_MS = Number.parseInt(process.env.SMOKE_TIMEOUT_MS || '10000', 10);

const results = [];
let failed = 0;

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failed += 1;
  const mark = ok ? '✓' : '✗';
  console.log(`${mark} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function fetchWithTimeout(path, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(`${BASE_URL}${path}`, { ...options, signal: controller.signal, redirect: 'manual' });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(path, options = {}) {
  const res = await fetchWithTimeout(path, options);
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { res, body };
}

async function checkLiveness() {
  try {
    const { res, body } = await fetchJson('/api/live');
    const ok = res.status === 200 && body?.status === 'ok';
    record('GET /api/live', ok, ok ? '' : `status=${res.status} body=${JSON.stringify(body)}`);
  } catch (err) {
    record('GET /api/live', false, err.message);
  }
}

async function checkReadiness() {
  try {
    const { res, body } = await fetchJson('/api/ready');
    const ready = res.status === 200 && body?.ready === true;
    let detail = '';
    if (!ready) {
      const reasons = Array.isArray(body?.reasons) ? body.reasons.join('; ') : JSON.stringify(body || {});
      detail = `status=${res.status} ${reasons}`.slice(0, 300);
    }
    record('GET /api/ready', ready, detail);
  } catch (err) {
    record('GET /api/ready', false, err.message);
  }
}

async function checkHealth() {
  try {
    const { res, body } = await fetchJson('/api/health');
    const okStatus = res.status === 200 || res.status === 503;
    const hasShape = Boolean(body && typeof body === 'object'
      && body.retrieval?.embedding
      && body.decision_model
      && body.ai_service);
    const ok = okStatus && hasShape;
    record('GET /api/health 形状', ok, ok ? `status=${res.status} status=${body.status}` : `status=${res.status}`);
  } catch (err) {
    record('GET /api/health 形状', false, err.message);
  }
}

let cspSeenOnHtml = false;
async function checkFrontendHtml() {
  try {
    const res = await fetchWithTimeout('/');
    const html = await res.text();
    const ok = res.status === 200 && html.includes('id="app"');
    record('GET / 前端入口', ok, ok ? `${html.length} chars` : `status=${res.status}`);

    const hasInlineOnload = /\sonload\s*=/i.test(html);
    record('index.html 无内联 onload 事件属性', !hasInlineOnload, hasInlineOnload ? '发现 onload= 属性，会被严格 CSP 拦截' : '');

    const csp = res.headers.get('content-security-policy');
    if (csp) {
      cspSeenOnHtml = true;
      const scriptSrc = (csp.match(/script-src[^;]*/) || [''])[0];
      const strict = /script-src\s+'self'/.test(scriptSrc) && !/'unsafe-inline'/.test(scriptSrc) && !/'unsafe-eval'/.test(scriptSrc);
      record('主页面 CSP script-src 严格（无 unsafe-inline/eval）', strict, scriptSrc || '未找到 script-src');
    } else if (REQUIRE_CSP) {
      record('主页面 CSP 头存在', false, '响应缺少 Content-Security-Policy（是否未经过 nginx？）');
    } else {
      console.log('· 跳过 CSP 头校验（直连后端无 CSP；经 nginx 时加 --require-csp）');
    }

    // 抽一个同源静态资源确认构建产物可访问
    const assetMatch = html.match(/(?:src|href)="(\/assets\/[^"]+\.(?:js|css))"/);
    if (assetMatch) {
      const assetRes = await fetchWithTimeout(assetMatch[1]);
      record(`静态资源可访问 ${assetMatch[1].slice(0, 40)}`, assetRes.status === 200, `status=${assetRes.status}`);
    }
  } catch (err) {
    record('GET / 前端入口', false, err.message);
  }
}

async function checkSandboxPage() {
  try {
    const res = await fetchWithTimeout('/sandbox-runner.html');
    const html = await res.text();
    const ok = res.status === 200 && html.includes('run') && html.includes('message');
    record('GET /sandbox-runner.html 沙箱页', ok, `status=${res.status}`);

    const csp = res.headers.get('content-security-policy');
    if (csp) {
      const relaxed = /script-src\s+'unsafe-inline'/.test(csp) && /default-src\s+'none'/.test(csp);
      record('沙箱页 CSP 单独放宽且默认拒绝', relaxed, relaxed ? '' : csp.slice(0, 200));
    } else if (REQUIRE_CSP) {
      record('沙箱页 CSP 头存在', false, '响应缺少 Content-Security-Policy');
    }
  } catch (err) {
    record('GET /sandbox-runner.html 沙箱页', false, err.message);
  }
}

async function checkEffectiveConfig() {
  const headers = {};
  if (ADMIN_TOKEN) headers.Authorization = `Bearer ${ADMIN_TOKEN}`;
  if (ADMIN_COOKIE) headers.Cookie = ADMIN_COOKIE;
  if (!ADMIN_TOKEN && !ADMIN_COOKIE) {
    console.log('· 跳过 /api/config/effective（未提供 SMOKE_ADMIN_TOKEN / SMOKE_ADMIN_COOKIE）');
    return;
  }
  try {
    const { res, body } = await fetchJson('/api/config/effective', { headers });
    const ok = res.status === 200 && body?.success === true && body?.data?.schemaVersion === 1;
    record('GET /api/config/effective', ok, ok ? `diagnostics=${(body.data.diagnostics || []).length}` : `status=${res.status}`);

    if (ok) {
      const serialized = JSON.stringify(body.data);
      const leaked = /"(apiKey|api_key|password|secret|accessKeyId|secretAccessKey|token)"\s*:\s*"(?!\s*")/i.test(serialized);
      record('有效配置快照不含密钥值', !leaked, leaked ? '疑似泄漏敏感字段' : '');
    }
  } catch (err) {
    record('GET /api/config/effective', false, err.message);
  }
}

async function main() {
  console.log(`[smoke] base=${BASE_URL} requireCsp=${REQUIRE_CSP}`);
  await checkLiveness();
  await checkReadiness();
  await checkHealth();
  await checkFrontendHtml();
  await checkSandboxPage();
  await checkEffectiveConfig();

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n[smoke] ${passed}/${results.length} 通过${failed ? `，${failed} 项失败` : ''}`);
  if (!cspSeenOnHtml && REQUIRE_CSP) console.log('[smoke] 提示：未观察到 CSP 头，请确认请求是否经过 nginx');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(`[smoke] 运行异常：${err.message}`);
  process.exit(1);
});
