// Zero-Wrangler uploader: uploads dist/worker.mjs directly to Cloudflare Workers REST API.
// Required env vars:
//   CF_ACCOUNT_ID    Cloudflare Account ID
//   CF_API_TOKEN     Cloudflare API Token (Workers Scripts: Edit)
// Optional env vars:
//   CF_WORKER_NAME   Worker name (default: mcp-workspace-gateway)
//   GATEWAY_ORIGIN   e.g. https://mcp.example.org
//   ACCESS_KEY       Single secret key (auto-read from .local/cf-secrets.txt if present)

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
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq > 0) map[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
  }
  return map;
}

const accountId = process.env.CF_ACCOUNT_ID?.trim();
const apiToken = process.env.CF_API_TOKEN?.trim();
const workerName = (process.env.CF_WORKER_NAME || 'mcp-workspace-gateway').trim();

if (!accountId || !apiToken) {
  console.error('请先设置环境变量 CF_ACCOUNT_ID 和 CF_API_TOKEN（需要 Workers Scripts: Edit 权限）。');
  process.exit(1);
}
if (!existsSync(bundlePath)) {
  console.error(`未找到 ${bundlePath}，请先执行 npm run build:worker`);
  process.exit(1);
}

const fileSecrets = loadSecretsFile();
const accessKey = process.env.ACCESS_KEY?.trim() || fileSecrets.ACCESS_KEY || fileSecrets.OWNER_LOGIN_CODE || '';
const apiBase = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(workerName)}`;
const authHeaders = { Authorization: `Bearer ${apiToken}` };

const checkRes = await fetch(apiBase, { method: 'GET', headers: authHeaders });
const isFirstDeploy = checkRes.status === 404;
if (!checkRes.ok && !isFirstDeploy) {
  throw Error(`查询现有 Worker 失败 (${checkRes.status}): ${await checkRes.text()}`);
}

const bindings = [
  { type: 'durable_object_namespace', name: 'GATEWAY', class_name: 'WorkspaceGatewayDO' }
];
if (process.env.GATEWAY_ORIGIN?.trim()) {
  bindings.push({ type: 'plain_text', name: 'GATEWAY_ORIGIN', text: process.env.GATEWAY_ORIGIN.trim() });
}
if (accessKey) {
  bindings.push({ type: 'secret_text', name: 'ACCESS_KEY', text: accessKey });
} else if (isFirstDeploy) {
  console.error('首次部署请先运行 npm run prepare:secrets 生成 ACCESS_KEY，或设置环境变量 ACCESS_KEY。');
  process.exit(1);
}

const metadata = {
  main_module: 'worker.mjs',
  compatibility_date: '2026-04-01',
  compatibility_flags: ['nodejs_compat'],
  bindings,
  ...(isFirstDeploy
    ? { migrations: { new_tag: 'v1', new_sqlite_classes: ['WorkspaceGatewayDO'] } }
    : { keep_bindings: ['secret_text', 'plain_text'] })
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
console.log(`部署成功！访问 https://<你的域名>/status 查看状态。`);
