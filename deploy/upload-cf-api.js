// Zero-Wrangler uploader: uploads dist/worker.mjs directly to Cloudflare Workers REST API.
// Required env vars:
//   CF_ACCOUNT_ID    Cloudflare Account ID
//   CF_API_TOKEN     Cloudflare API Token (Workers Scripts: Edit)
// Optional env vars:
//   CF_WORKER_NAME   Worker name (default: mcp-workspace-gateway)
//   GATEWAY_ORIGIN   e.g. https://mcp.example.org (recommended for production)
//   EVENT_KEY        Required on first deploy (from .local/cf-secrets.txt)
//   OWNER_LOGIN_HASH Required on first deploy (or pass OWNER_LOGIN_CODE)
//   OWNER_LOGIN_CODE Alternative plaintext initial code (hashed by Worker)
//   STAGED_WRITE_ENABLED    "1" (default) or "0"
//   STAGED_WRITE_MAX_BYTES  "16384" (default)

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const bundlePath = join(root, 'dist', 'worker.mjs');

function loadSecretsFile() {
  const f = join(root, '.local', 'cf-secrets.txt');
  if (!existsSync(f)) return {};
  const map = {};
  for (const line of readFileSync(f, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) map[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return map;
}

const accountId = process.env.CF_ACCOUNT_ID?.trim();
const apiToken = process.env.CF_API_TOKEN?.trim();
const workerName = (process.env.CF_WORKER_NAME || 'mcp-workspace-gateway').trim();

if (!accountId || !apiToken) {
  console.error('缺少环境变量：请先设置 CF_ACCOUNT_ID 与 CF_API_TOKEN（需要 Workers Scripts: Edit 权限）。');
  console.error('示例（PowerShell）：');
  console.error('  $env:CF_ACCOUNT_ID="你的AccountID"');
  console.error('  $env:CF_API_TOKEN="你的APIToken"');
  console.error('  $env:GATEWAY_ORIGIN="https://mcp.example.org"');
  console.error('  npm run build:worker && npm run deploy:api');
  process.exit(1);
}

if (!existsSync(bundlePath)) {
  console.error(`未找到打包产物 ${bundlePath}，请先执行：npm run build:worker`);
  process.exit(1);
}

const localSecrets = loadSecretsFile();
const eventKey = process.env.EVENT_KEY?.trim() || localSecrets.EVENT_KEY || '';
const loginHash = process.env.OWNER_LOGIN_HASH?.trim() || localSecrets.OWNER_LOGIN_HASH || '';
const loginCode = process.env.OWNER_LOGIN_CODE?.trim() || '';

const apiBase = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(workerName)}`;
const authHeaders = { Authorization: `Bearer ${apiToken}` };

// Detect first-time deployment so we attach the v1 SQLite DO migration only when needed.
const checkRes = await fetch(apiBase, { method: 'GET', headers: authHeaders });
const isFirstDeploy = checkRes.status === 404;
if (!checkRes.ok && !isFirstDeploy) {
  const errText = await checkRes.text();
  throw Error(`查询现有 Worker 失败 (${checkRes.status}): ${errText}`);
}

const bindings = [
  { type: 'durable_object_namespace', name: 'GATEWAY', class_name: 'WorkspaceGatewayDO' },
  { type: 'plain_text', name: 'AUTH_MODE', text: (process.env.AUTH_MODE || 'owner').trim() },
  { type: 'plain_text', name: 'OWNER_SUBJECT', text: (process.env.OWNER_SUBJECT || 'owner').trim() },
  { type: 'plain_text', name: 'GATEWAY_ORIGIN', text: (process.env.GATEWAY_ORIGIN || '').trim() },
  { type: 'plain_text', name: 'STAGED_WRITE_ENABLED', text: (process.env.STAGED_WRITE_ENABLED ?? '1').trim() },
  { type: 'plain_text', name: 'STAGED_WRITE_MAX_BYTES', text: (process.env.STAGED_WRITE_MAX_BYTES ?? '16384').trim() }
];

if (eventKey) bindings.push({ type: 'secret_text', name: 'EVENT_KEY', text: eventKey });
if (loginHash) bindings.push({ type: 'secret_text', name: 'OWNER_LOGIN_HASH', text: loginHash });
else if (loginCode) bindings.push({ type: 'secret_text', name: 'OWNER_LOGIN_CODE', text: loginCode });

if (isFirstDeploy && (!eventKey || (!loginHash && !loginCode))) {
  console.error('首次部署需要 EVENT_KEY 和 OWNER_LOGIN_HASH（或先运行 npm run prepare:secrets 自动生成 .local/cf-secrets.txt）。');
  process.exit(1);
}

const metadata = {
  main_module: 'worker.mjs',
  compatibility_date: '2026-04-01',
  compatibility_flags: ['nodejs_compat'],
  bindings,
  ...(isFirstDeploy
    ? { migrations: { new_tag: 'v1', new_sqlite_classes: ['WorkspaceGatewayDO'] } }
    : { keep_bindings: ['secret_text'] })
};

const form = new FormData();
form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }), 'metadata.json');
form.append('worker.mjs', new Blob([readFileSync(bundlePath)], { type: 'application/javascript+module' }), 'worker.mjs');

console.log(`${isFirstDeploy ? '首次创建' : '更新部署'} Cloudflare Worker "${workerName}"...`);
const uploadRes = await fetch(apiBase, { method: 'PUT', headers: authHeaders, body: form });
const payload = await uploadRes.json().catch(() => null);

if (!uploadRes.ok || !payload?.success) {
  console.error('部署失败：', JSON.stringify(payload ?? { status: uploadRes.status }, null, 2));
  process.exit(1);
}

console.log(`部署成功！Worker "${workerName}" 已上线。`);
console.log('接下来请在 Cloudflare 网页控制台 → Workers & Pages →', workerName, '→ Settings → Domains & Routes 绑定你的自定义域名（或启用 workers.dev）。');
