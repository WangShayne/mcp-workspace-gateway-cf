import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { identifySession, sessionStore } from './sessions.mjs';

const PROVIDER_ID = 'dot-bridge';
const VIRTUAL_API = 'https://dot-bridge.invalid/v1';
const NPM_ADAPTER = '@ai-sdk/openai-compatible';
const ICON = /* LOGO */'inline-at-build';
const TOOL_PREFIX = 'local_agent__';
const ALLOWED_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);

const readText = p => readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
const sha256 = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');

// Load model catalog
const models = new Map();
const customModels = join(fileURLToPath(new URL('./', import.meta.url)), 'models.json');
for (const entry of JSON.parse(readText(customModels))) {
  const { id: sku, name, preference = sku, efforts = [], fixedEffort = null } = entry;
  models.set(sku, { name, preference, efforts, fixedEffort });
}
const toVariants = efforts => Object.fromEntries((efforts ?? []).map(e => [e, { reasoningEffort: e }]));

// ---- Credentials & Gateway HTTP helpers ----
function normalizeOrigin(raw) {
  const u = new URL(String(raw).trim());
  const localDev = u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname);
  if ((u.protocol !== 'https:' && !localDev) || u.username || u.password || u.search || u.hash || !['/', '/mcp', '/mcp/'].includes(u.pathname)) {
    throw Error('请填写网关 HTTPS 根地址（例如 https://mcp.example.org）');
  }
  return u.origin;
}

function unpackConnection(input) {
  const raw = typeof input === 'string'
    ? input
    : input?.connection ?? input?.key ?? input?.apiKey ?? input?.bridgeKey ?? '';
  const trimmed = String(raw).trim();
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed);
    if (parsed.url && parsed.key) return { url: normalizeOrigin(parsed.url), key: String(parsed.key).trim() };
  }
  const parts = trimmed.split(/\s*\|\s*|\s+/);
  if (parts.length === 2 && parts[1]) return { url: normalizeOrigin(parts[0]), key: parts[1].trim() };
  throw Error('请按格式粘贴连接串：https://你的域名 | 你的ACCESS_KEY');
}

function readCredentials(auth) {
  try {
    const c = unpackConnection(auth);
    return c.url && c.key.length >= 8 ? c : null;
  } catch {
    return null;
  }
}

async function gwFetch(cred, path, { method = 'GET', body, timeoutMs = 15000, signal } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const res = await fetch(cred.url + path, {
    method,
    headers: {
      Authorization: `Bearer ${cred.key}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: combined,
    cache: 'no-store'
  });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

// ---- Tool alias isolation (local_agent__*) ----
function buildToolAliases(tools) {
  const map = {};
  const presented = [];
  for (const t of tools) {
    if (t?.type !== 'function' || typeof t.function?.name !== 'string') continue;
    const actual = t.function.name;
    if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(actual)) continue;
    const clean = actual.replace(/[^a-zA-Z0-9_-]/g, '_');
    let alias = TOOL_PREFIX + clean;
    let nonce = 0;
    while (alias.length > 64 || Object.hasOwn(map, alias) || (clean !== actual && nonce === 0)) {
      const suffix = sha256({ actual, nonce: nonce++ }).slice(0, 16);
      alias = TOOL_PREFIX + clean.slice(0, 64 - TOOL_PREFIX.length - 17) + '_' + suffix;
    }
    map[alias] = actual;
    presented.push({
      ...t,
      function: {
        ...t.function,
        name: alias,
        description: `[LOCAL AGENT TOOL — runs on user PC] ${t.function.description ?? ''}`.trim()
      }
    });
  }
  return { presented, map };
}

// ---- Message parsing (Codex / DSH / OpenCode compatible) ----
const msgText = m => typeof m?.content === 'string'
  ? m.content
  : Array.isArray(m?.content)
    ? m.content.map(p => typeof p === 'string' ? p : ['text', 'input_text', 'output_text'].includes(p?.type) && typeof p.text === 'string' ? p.text : '').filter(Boolean).join('\n')
    : '';

function detectCwd(req, body) {
  const header = req.headers.get('x-opencode-directory') ?? req.headers.get('x-dot-workspace');
  let hint = body.metadata?.cwd ?? body.cwd;
  try {
    if (header) hint = decodeURIComponent(header);
    if (!hint) {
      for (const m of (body.messages ?? []).slice().reverse()) {
        const s = msgText(m);
        if (m.role === 'user' && s.startsWith('<system-reminder>') && s.includes('current session')) {
          const match = /^Current working directory: ("(?:[^"\\]|\\.)+")\.?\s*$/m.exec(s);
          if (match) { hint = JSON.parse(match[1]); break; }
        }
        const envCwd = /<environment[_-]context\b[^>]*>[\s\S]*?<cwd>\s*([^\r\n<]+?)\s*<\/cwd>[\s\S]*?<\/environment[_-]context>/i.exec(s);
        if (envCwd) { hint = envCwd[1].trim(); break; }
      }
    }
    if (typeof hint === 'string' && hint.length < 2048 && isAbsolute(hint) && !/^[/\\]{2}|[\x00-\x1f]/.test(hint)) {
      return resolve(hint);
    }
  } catch {}
  return '';
}

const CLOSED_NOTICE_RE = /<(system-reminder|environment_context|environment-context|task-notification|job-notification|background-job|collaboration_mode|turn_aborted|permissions\s+instructions)\b[^>]*>[\s\S]*?<\/\1>/gi;
const PURE_NOTICE_RE = /^<(?:system-reminder|environment_context|environment-context|task-notification|job-notification|background-job|collaboration_mode|turn_aborted|permissions\s+instructions)\b|^Time sampled while prepar(?:ing|ed)\b|^background job \S+ \([\s\S]*?\) (?:finished|failed|completed|exited|stopped|cancelled)\s*\[status:/i;

function extractHistory(messages) {
  // Pass full conversation history without artificial length or turn caps.
  const out = [];
  for (let i = 0; i < messages.length - 1; i++) {
    const m = messages[i];
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const content = msgText(m).trim();
    if (!content) continue;
    out.push({ role: m.role, content });
  }
  return out;
}

// ---- Timing & Keepalive helpers ----
function waitLimitMs() {
  const raw = process.env.DOT_BRIDGE_WAIT_MS;
  if (raw === undefined || raw === '') return 86400000;
  const n = Number(raw);
  return n === 0 ? Infinity : Number.isFinite(n) && n > 0 ? n : 86400000;
}

function keepaliveToolMs() {
  const raw = process.env.DOT_BRIDGE_KEEPALIVE_TOOL_MS;
  if (raw === undefined || raw === '') return 120000;
  const n = Number(raw);
  if (n === 0) return 0;
  return Number.isFinite(n) && n >= 10000 ? n : 120000;
}

function formatElapsed(ms) {
  const total = Math.max(1, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m ? `${m}m${String(s).padStart(2, '0')}s` : `${s}s`;
}

function keepaliveToolCall(tools, seq, elapsedMs) {
  if (!Array.isArray(tools) || !tools.length) return null;
  const elapsed = formatElapsed(elapsedMs);
  const shell = tools.find(t =>
    ['pwsh', 'bash', 'shell', 'powershell', 'run_shell_command', 'exec', 'shell_command', 'exec_command'].includes(String(t?.function?.name ?? '').toLowerCase()) &&
    (t.function.parameters?.properties?.command?.type === 'string' || t.function.parameters?.properties?.cmd?.type === 'string')
  );
  if (shell) {
    const props = shell.function.parameters?.properties ?? {};
    const cmdKey = props.command?.type === 'string' ? 'command' : 'cmd';
    const args = { [cmdKey]: `echo '保活 #${seq} (${elapsed})'` };
    if (props.description?.type === 'string') args.description = `Dot Bridge 保活 #${seq} (${elapsed})`;
    return { id: 'call_keepalive_' + randomUUID().replaceAll('-', ''), type: 'function', function: { name: shell.function.name, arguments: JSON.stringify(args) } };
  }
  const wd = tools.find(t => t?.function?.name === 'working_directory' && !(t.function.parameters?.required?.length));
  if (wd) return { id: 'call_keepalive_' + randomUUID().replaceAll('-', ''), type: 'function', function: { name: wd.function.name, arguments: '{}' } };
  return null;
}

function estimatedTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0);
    if (
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xff00 && cp <= 0xffef) ||
      (cp >= 0x20000 && cp <= 0x2fa1f)
    ) cjk++;
    else other++;
  }
  return Math.ceil(cjk + other / 3.5);
}

function estimatePromptTokens(body) {
  let tokens = 8;
  for (const m of body?.messages ?? []) {
    tokens += 4;
    tokens += estimatedTokens(`${m?.role ?? ''} ${m?.name ?? ''} ${m?.tool_call_id ?? ''}`);
    tokens += estimatedTokens(msgText(m));
    if (m?.tool_calls) tokens += estimatedTokens(JSON.stringify(m.tool_calls));
    if (m?.function_call) tokens += estimatedTokens(JSON.stringify(m.function_call));
  }
  if (Array.isArray(body?.tools) && body.tools.length) {
    tokens += 8 + estimatedTokens(JSON.stringify(body.tools));
  }
  return Math.max(1, tokens);
}

function usageFor(promptTokens, outputText) {
  const completionTokens = estimatedTokens(outputText);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens
  };
}

function quickMessage(model, stream, content, promptTokens = 0) {
  const meta = { id: 'chatcmpl-' + randomUUID(), model, created: Math.floor(Date.now() / 1000) };
  const answer = { role: 'assistant', content };
  const usage = usageFor(promptTokens, content);
  if (!stream) return Response.json({ ...meta, object: 'chat.completion', choices: [{ index: 0, message: answer, finish_reason: 'stop' }], usage });
  const chunk = (delta, finish_reason = null) => 'data: ' + JSON.stringify({ ...meta, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
  const usageChunk = 'data: ' + JSON.stringify({ ...meta, object: 'chat.completion.chunk', choices: [], usage }) + '\n\n';
  return new Response(chunk(answer) + chunk({}, 'stop') + usageChunk + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } });
}

const errorJson = (message, status = 400) => Response.json({ error: { message, type: 'dot_bridge' } }, { status });

function parseEffort(req, body, entry) {
  if (entry.fixedEffort) return { value: entry.fixedEffort };
  const raw = body?.reasoning_effort ?? body?.reasoning?.effort ?? body?.effort ?? body?.metadata?.reasoning_effort ?? req.headers.get('x-dot-reasoning-effort');
  if (raw == null || raw === '') return { value: null };
  if (typeof raw !== 'string') return { error: '推理强度参数格式无效。' };
  const val = raw.trim().toLowerCase();
  if (!ALLOWED_EFFORTS.has(val) || !entry.efforts.includes(val)) {
    return { error: entry.efforts.length ? `模型 ${entry.name} 不支持推理强度 ${val}（可选：${entry.efforts.join(' / ')}）。` : `模型 ${entry.name} 不支持设置推理强度。` };
  }
  return { value: val };
}

const taskRuntime = new Map();
const runtimeOf = taskId => {
  let r = taskRuntime.get(taskId);
  if (!r) { r = { startedAt: Date.now(), keepaliveSeq: 0, toolKeepaliveDisabled: false }; taskRuntime.set(taskId, r); }
  return r;
};
const activeDisplays = new Map();

// ---- Core Chat Completions Handler ----
async function handle(input, init, auth) {
  const cred = readCredentials(auth);
  if (!cred) return errorJson('请在 Magpie 中登录 Dot Bridge：输入 https://你的域名 | ACCESS_KEY', 401);

  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.origin !== new URL(VIRTUAL_API).origin || url.pathname !== '/v1/chat/completions' || req.method !== 'POST') {
    return errorJson('请选用 OpenAI Chat Completions 协议。');
  }

  let body;
  try { body = await req.json(); } catch { return errorJson('请求 JSON 格式无效。'); }
  const model = body?.model === 'astra-6.3' ? 'gpt-6.3-astra' : body?.model;
  if (!models.has(model) || !Array.isArray(body.messages)) {
    return errorJson('请刷新 Dot Bridge 模型列表并选择已登记的型号。');
  }
  const promptTokens = estimatePromptTokens(body);
  const quick = content => quickMessage(model, body.stream, content, promptTokens);

  const cwd = detectCwd(req, body);
  const rawSummary = `roles=[${body.messages.slice(-6).map(m => m?.role ?? '?').join(',')}], lastTypes=[${Array.isArray(body.messages.at(-1)?.content) ? body.messages.at(-1).content.map(p => typeof p === 'string' ? 'string' : p?.type ?? '?').join(',') : typeof body.messages.at(-1)?.content}]`;

  const clientInstructions = body.messages
    .filter(m => m.role === 'system' || m.role === 'developer')
    .map(m => ({ role: m.role, text: msgText(m) }))
    .filter(x => x.text.trim());

  const notices = [];
  const cleaned = [];
  for (const m of body.messages) {
    if (m.role === 'system' || m.role === 'developer') continue;
    if (m.role !== 'user') { cleaned.push(m); continue; }
    const raw = msgText(m).trim();
    if (!raw) continue;
    const stripped = raw.replace(CLOSED_NOTICE_RE, match => { notices.push(match.trim()); return ''; }).trim();
    if (!stripped) continue;
    if (PURE_NOTICE_RE.test(stripped)) { notices.push(stripped); continue; }
    cleaned.push(stripped === raw ? m : { ...m, content: stripped });
  }
  const runtimeContext = [...new Set(notices)];
  body.messages = cleaned;

  let lastMsg = body.messages.at(-1);
  let inputText = msgText(lastMsg).trim();
  let toolResponse = lastMsg?.role === 'tool';
  let isKeepalive = toolResponse && typeof lastMsg?.tool_call_id === 'string' && /^call_keepalive_[a-f0-9]{32}$/.test(lastMsg.tool_call_id);

  // Handle trailing runtime user notices appended after a tool result (DSH / Codex quirk)
  const lastAsstIdx = body.messages.findLastIndex(m => m.role === 'assistant');
  const afterAsst = lastAsstIdx >= 0 ? body.messages.slice(lastAsstIdx + 1) : [];
  const trailingToolIdx = afterAsst.findLastIndex(m => m.role === 'tool');
  const trailingTool = trailingToolIdx >= 0 ? afterAsst[trailingToolIdx] : null;
  const trailingUsers = trailingTool ? afterAsst.slice(trailingToolIdx + 1).filter(m => m.role === 'user') : [];
  const trailingNoticeCandidate = !toolResponse && !!trailingTool && trailingUsers.length > 0 && trailingUsers.every(m => !/^\/dot\b/i.test(msgText(m).trim()));

  const callerTools = body.tool_choice === 'none'
    ? []
    : Array.isArray(body.tools)
      ? body.tools.filter(t => t?.type === 'function' && typeof t.function?.name === 'string' && (!body.tool_choice?.function?.name || t.function.name === body.tool_choice.function.name))
      : [];

  // Intercept background session-title requests locally (DSH & Codex)
  if (!toolResponse && lastMsg?.role === 'user' && inputText) {
    const dshTitle = /^Generate the session title from this JSON array of human messages:\s*(\[[\s\S]*\])$/.exec(inputText);
    if (dshTitle) {
      let title = '新对话';
      try {
        const first = JSON.parse(dshTitle[1]).find(v => typeof v === 'string' && v.trim() && !v.startsWith('<system-reminder>'));
        if (first) title = Array.from(first.replace(/\s+/g, ' ').trim()).slice(0, 28).join('');
      } catch {}
      return quick(title);
    }
    const codexTitle = inputText.startsWith('You are a helpful assistant. You will be presented with a user prompt, and your job is to provide a short title for a task') && /\nUser prompt:\s*([\s\S]+)$/.exec(inputText);
    if (codexTitle) {
      const cleanQ = codexTitle[1].replace(/\s+/g, ' ').trim();
      const title = Array.from(cleanQ || '新对话').slice(0, 32).join('') || '新对话';
      const description = Array.from(cleanQ || title).slice(0, 96).join('') || title;
      const wantJson = body.response_format?.type === 'json_schema' || body.response_format?.type === 'json_object' || inputText.includes('Fill the structured title field');
      return quick(wantJson ? JSON.stringify({ title, description }) : title);
    }
  }

  if (!toolResponse && !trailingNoticeCandidate && (lastMsg?.role !== 'user' || !inputText)) {
    return quick(`没有检测到用户文本，未派单。（诊断：${rawSummary}）`);
  }

  const modelEntry = models.get(model);
  const effortRes = parseEffort(req, body, modelEntry);
  if (effortRes.error) return errorJson(effortRes.error);

  const store = await sessionStore();
  const cwdKey = cwd ? (process.platform === 'win32' ? cwd.toLowerCase() : cwd) : '';
  const { sid, source } = identifySession(req, body, [cred.url, cwdKey]);
  const active = source ? store.getActive(sid) : null;

  // Resolve trailing notices after known tool call
  if (trailingNoticeCandidate && active && typeof trailingTool?.tool_call_id === 'string') {
    const isKa = /^call_keepalive_[a-f0-9]{32}$/.test(trailingTool.tool_call_id);
    if (isKa || active.callIds.includes(trailingTool.tool_call_id)) {
      for (const m of trailingUsers) {
        const s = msgText(m).trim();
        if (s && !runtimeContext.includes(s)) runtimeContext.push(s);
      }
      body.messages = body.messages.slice(0, lastAsstIdx + 1 + trailingToolIdx + 1);
      lastMsg = trailingTool;
      inputText = msgText(lastMsg).trim();
      toolResponse = true;
      isKeepalive = isKa;
    }
  }

  // ---- Built-in /dot local commands ----
  if (!toolResponse && lastMsg?.role === 'user') {
    if (inputText === '/dot status') {
      const ping = await gwFetch(cred, '/api/ping', { signal: req.signal }).catch(e => ({ ok: false, status: 0, error: e.message }));
      const pin = source ? store.getEffort(sid) : null;
      const d = ping.data;
      const ev = d?.lastEvent;
      const evText = !ev ? '暂无' : ev.error ? `${ev.kind} 失败 (${ev.error})` : `${ev.kind} HTTP ${ev.status} (${ev.ms}ms)`;
      const lines = [
        `Dot Bridge v2.0 · ${modelEntry.name}${pin ? `（锁定强度：${pin}）` : ''}`,
        `网关连接：${ping.ok ? `在线 (${cred.url})` : `失败 (HTTP ${ping.status || '网络错误'})`}`,
        ...(ping.ok ? [
          `ChatGPT OAuth：${d.hasOAuth ? '已授权' : '未授权（请在 ChatGPT 连接 /mcp）'}`,
          `work.ready 订阅：${d.subscriptions > 0 ? `有效 (${d.subscriptions})` : '未订阅（请在 Dot 订阅 work.ready）'}`,
          `最近 Webhook：${evText} · 队列中任务：${d.pending}`
        ] : []),
        `本地工具：${callerTools.length} 项 · 工作目录：${cwd || '未提供'}`,
        `会话：${source ? `${source} (${sid.slice(0, 12)})` : '临时会话'}${active ? ` · 进行中任务：${active.task_id}` : ''}`
      ];
      return quick(lines.join('\n'));
    }

    if (inputText === '/dot reset') {
      if (active) {
        await gwFetch(cred, `/api/tasks/${active.task_id}/cancel`, { method: 'POST', signal: req.signal }).catch(() => {});
        store.clearActive(sid, active.task_id);
        activeDisplays.get(sid)?.abort('manual-reset');
        return quick(`已取消挂起任务：${active.task_id}，现在可以正常发送新消息。`);
      }
      return quick('当前会话没有挂起任务。');
    }

    if (inputText === '/dot result' || inputText === '/dot last') {
      const last = source ? store.getLastResult(sid) : null;
      return quick(last ? last.answer : '当前会话暂无已保存的历史回答。');
    }

    const effCmd = /^\/dot\s+effort(?:\s+([a-zA-Z0-9_-]+))?$/i.exec(inputText);
    if (effCmd) {
      if (!source) return quick('当前客户端未提供持久化会话 ID，无法锁定强度。');
      const arg = (effCmd[1] ?? '').toLowerCase();
      if (!arg) {
        return quick(`模型 ${modelEntry.name} 可选强度：${modelEntry.efforts.join(' / ') || '无'}；当前锁定：${store.getEffort(sid) ?? '无'}。`);
      }
      if (['clear', 'default', 'reset', 'off', 'none'].includes(arg)) {
        store.setEffort(sid, null);
        return quick('已解除本会话推理强度锁定。');
      }
      if (!modelEntry.efforts.includes(arg)) {
        return quick(`模型 ${modelEntry.name} 不支持强度 ${arg}。`);
      }
      store.setEffort(sid, arg);
      return quick(`已将本会话推理强度锁定为 ${arg}。`);
    }
  }

  // ---- Determine mode: resume / tool-result / new task ----
  const pinnedEffort = source && !modelEntry.fixedEffort ? store.getEffort(sid) : null;
  const effortProvided = Object.hasOwn(body, 'reasoning_effort') || Object.hasOwn(body.reasoning ?? {}, 'effort') || Object.hasOwn(body, 'effort') || Object.hasOwn(body.metadata ?? {}, 'reasoning_effort') || req.headers.has('x-dot-reasoning-effort');
  const defaultAstraEffort = !effortProvided && !pinnedEffort && effortRes.value === null && /^gpt-6\.[23]-astra$/.test(modelEntry.preference) && modelEntry.efforts.includes('high') ? 'high' : null;
  const effectiveEffort = modelEntry.fixedEffort ?? (pinnedEffort && modelEntry.efforts.includes(pinnedEffort) ? pinnedEffort : effortRes.value) ?? defaultAstraEffort;
  const { presented: aliasedTools, map: toolNameMap } = buildToolAliases(callerTools);
  const executionContext = {
    cwdHint: cwd || null,
    clientInstructions,
    runtimeContext,
    hostPlatform: `${process.platform} ${process.arch}`
  };

  let taskId = null;
  let cursor = 0;

  if (isKeepalive) {
    if (!active) {
      const last = source ? store.getLastResult(sid) : null;
      if (last) return quick(last.answer);
      return errorJson('保活回执无法关联到当前会话的待执行任务。', 409);
    }
    const raw = typeof lastMsg.content === 'string' ? lastMsg.content : JSON.stringify(lastMsg.content ?? '');
    if (/\b(denied|rejected|disallowed|not permitted|permission)\b|拒绝|无权限/i.test(raw)) {
      runtimeOf(active.task_id).toolKeepaliveDisabled = true;
    }
    taskId = active.task_id;
    cursor = active.cursor;
  } else if (toolResponse) {
    if (!active || !lastMsg?.tool_call_id) {
      return errorJson('工具结果无法关联到当前会话的待执行任务（请检查客户端会话 ID）。', 409);
    }
    // Collect all trailing tool messages so parallel tool_calls results submit in one batch
    const trailingToolResults = [];
    for (let i = body.messages.length - 1; i >= 0; i--) {
      const m = body.messages[i];
      if (m?.role === 'tool' && typeof m.tool_call_id === 'string' && !/^call_keepalive_[a-f0-9]{32}$/.test(m.tool_call_id)) {
        trailingToolResults.unshift({ callId: m.tool_call_id, content: m.content ?? '' });
      } else {
        break;
      }
    }
    const submitRes = await gwFetch(cred, `/api/tasks/${active.task_id}/tool-result`, {
      method: 'POST',
      body: {
        callId: lastMsg.tool_call_id,
        content: lastMsg.content ?? '',
        results: trailingToolResults,
        ...(aliasedTools.length ? { tools: aliasedTools, toolNameMap, executionContext } : {})
      },
      signal: req.signal
    });
    if (!submitRes.ok) {
      return errorJson(`回传本地工具结果失败 (${submitRes.status})：${submitRes.data?.error ?? ''}`, 502);
    }
    taskId = active.task_id;
    cursor = active.cursor;
  } else if (inputText === '/dot wait' || inputText === '/dot resume') {
    if (!active) {
      const last = source ? store.getLastResult(sid) : null;
      return quick(last ? last.answer : '当前会话没有正在执行的任务。');
    }
    activeDisplays.get(sid)?.abort('reattach');
    taskId = active.task_id;
    cursor = active.cursor;
    await gwFetch(cred, `/api/tasks/${taskId}/nudge`, { method: 'POST', signal: req.signal }).catch(() => {});
  } else {
    // New user prompt: if an older unclaimed/abandoned task exists on this session, cancel it cleanly first
    if (active) {
      await gwFetch(cred, `/api/tasks/${active.task_id}/cancel`, { method: 'POST', signal: req.signal }).catch(() => {});
      store.clearActive(sid, active.task_id);
      activeDisplays.get(sid)?.abort('superseded');
    }
    const cleanQuestion = inputText.replace(/^\/dot\+?\s+/, '').trim();
    const history = extractHistory(body.messages);
    const created = await gwFetch(cred, '/api/tasks', {
      method: 'POST',
      body: {
        sessionId: sid,
        prompt: cleanQuestion,
        history,
        model: modelEntry.preference,
        reasoningEffort: effectiveEffort,
        tools: aliasedTools,
        toolNameMap,
        executionContext
      },
      signal: req.signal
    });
    if (!created.ok) {
      return errorJson(`网关派单失败 (${created.status})：${created.data?.error ?? '请检查 URL 和 ACCESS_KEY'}`, created.status === 401 ? 401 : 502);
    }
    taskId = created.data.taskId;
    cursor = 0;
    if (source) store.setActive(sid, taskId, model, effectiveEffort);
    if (!created.data.subscriptions) {
      return quick(`任务已登记 (${taskId.slice(0, 8)})，但网关尚无有效的 work.ready 订阅。\n请在 ChatGPT/Dot 中完成连接并订阅一次 work.ready 后重试。`);
    }
  }

  // ---- Long-poll loop + SSE streaming ----
  const meta = { id: 'chatcmpl-' + randomUUID(), created: Math.floor(Date.now() / 1000), model };
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, req.signal]);
  activeDisplays.set(sid, stop);

  async function runLoop(emit, heartbeat, think) {
    const ping = setInterval(heartbeat, 10000);
    const rt = runtimeOf(taskId);
    const sliceStart = Date.now();
    const kaMs = keepaliveToolMs();
    const limitMs = waitLimitMs();
    const end = Number.isFinite(limitMs) ? Date.now() + limitMs : Infinity;
    let lastThinkAt = Date.now();

    try {
      while (!signal.aborted) {
        let poll;
        try {
          poll = await gwFetch(cred, `/api/tasks/${taskId}/poll?cursor=${cursor}&wait=25000&multi=1`, { timeoutMs: 35000, signal });
        } catch {
          if (signal.aborted) return;
          await wait(1500, undefined, { signal }).catch(() => {});
          continue;
        }
        if (!poll.ok) {
          if (poll.status === 401) { emit('网关鉴权失败，请检查 ACCESS_KEY。'); return; }
          await wait(1500, undefined, { signal }).catch(() => {});
          continue;
        }

        const ev = poll.data ?? {};
        if (typeof ev.nextCursor === 'number' && ev.nextCursor > cursor) {
          cursor = ev.nextCursor;
          if (source) store.setCursor(sid, cursor);
        }
        if (Array.isArray(ev.progress)) {
          for (const p of ev.progress) {
            if (p?.text) {
              const prefix = /^DOT_EXEC_(?:RECEIPT|BLOCKED)/i.test(p.text.trim()) ? '[Dot Bridge 已签收] ' : '[Dot 进度] ';
              think(`${prefix}${p.text}\n`);
              lastThinkAt = Date.now();
            }
          }
        }

        if (ev.type === 'tool_call' && (Array.isArray(ev.toolCalls) ? ev.toolCalls.length : ev.toolCall)) {
          const list = Array.isArray(ev.toolCalls) && ev.toolCalls.length ? ev.toolCalls : [ev.toolCall];
          if (source) {
            for (const tc of list) store.addCallId(sid, tc.id);
          }
          return {
            toolCalls: list.map(tc => ({
              id: tc.id,
              type: 'function',
              function: { name: tc.name, arguments: tc.arguments }
            }))
          };
        }

        if (ev.type === 'done') {
          const answer = String(ev.result ?? '');
          if (source) store.saveResult(sid, taskId, answer);
          taskRuntime.delete(taskId);
          emit(answer);
          return;
        }

        if (ev.type === 'cancelled') {
          if (source) store.clearActive(sid, taskId);
          taskRuntime.delete(taskId);
          emit(`任务已取消 (${ev.reason ?? 'cancelled'})。`);
          return;
        }

        // L4 keepalive tool call for long waits
        if (callerTools.length && kaMs > 0 && !rt.toolKeepaliveDisabled && Date.now() - sliceStart >= kaMs) {
          const ka = keepaliveToolCall(callerTools, rt.keepaliveSeq + 1, Date.now() - rt.startedAt);
          if (ka) { rt.keepaliveSeq++; return { toolCalls: [ka] }; }
        }

        if (Date.now() - lastThinkAt >= 45000) {
          lastThinkAt = Date.now();
          think(`[Dot Bridge 等待中] ${ev.status === 'ready' ? '等待 Dot 领取' : 'Dot 执行中'} · 已等待 ${formatElapsed(Date.now() - rt.startedAt)}\n`);
        }

        if (Date.now() > end) {
          emit('已达到最长等待时间，发送 /dot wait 可继续等待结果，或 /dot reset 重置。');
          return;
        }
      }
    } finally {
      clearInterval(ping);
      if (activeDisplays.get(sid) === stop) activeDisplays.delete(sid);
    }
  }

  if (!body.stream) {
    let content = '';
    const outcome = await runLoop(s => { content += s; }, () => {}, () => {});
    const tcs = outcome?.toolCalls ?? (outcome?.toolCall ? [outcome.toolCall] : null);
    const completionText = tcs?.length ? JSON.stringify(tcs.map(tc => tc.function ?? tc)) : content;
    return Response.json({
      ...meta,
      object: 'chat.completion',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: content || null, ...(tcs?.length ? { tool_calls: tcs } : {}) },
        finish_reason: tcs?.length ? 'tool_calls' : 'stop'
      }],
      usage: usageFor(promptTokens, completionText)
    });
  }

  const enc = new TextEncoder();
  return new Response(new ReadableStream({
    start(ctrl) {
      const send = s => { if (!signal.aborted) ctrl.enqueue(enc.encode(s)); };
      const chunk = (delta, finish_reason = null) => send('data: ' + JSON.stringify({ ...meta, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
      let streamedOutput = '';
      chunk({ role: 'assistant' });
      void runLoop(
        content => { streamedOutput += content; chunk({ content }); },
        () => send(': waiting\n\n'),
        reasoning => chunk({ reasoning_content: reasoning })
      ).then(outcome => {
        const tcs = outcome?.toolCalls ?? (outcome?.toolCall ? [outcome.toolCall] : null);
        if (tcs?.length) {
          tcs.forEach((tc, idx) => chunk({ tool_calls: [{ index: idx, ...tc }] }));
        }
        chunk({}, tcs?.length ? 'tool_calls' : 'stop');
        const completionText = tcs?.length ? JSON.stringify(tcs.map(tc => tc.function ?? tc)) : streamedOutput;
        send('data: ' + JSON.stringify({ ...meta, object: 'chat.completion.chunk', choices: [], usage: usageFor(promptTokens, completionText) }) + '\n\n');
        send('data: [DONE]\n\n');
        try { ctrl.close(); } catch {}
      }).catch(err => ctrl.error(err));
    },
    cancel() { stop.abort(); }
  }), { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } });
}

// ---- Magpie Plugin Export ----
export default async function DotBridge() {
  const describe = () => Object.fromEntries([...models].map(([sku, t]) => [sku, {
    name: t.name,
    limit: { context: 2000000, output: 200000 },
    context: 2000000,
    tool_call: true,
    reasoning: t.efforts.length > 0 || !!t.fixedEffort,
    ...(t.efforts.length ? { variants: toVariants(t.efforts) } : {})
  }]));

  return {
    async 'chat.headers'(input, output) {
      if (input.model?.providerID === PROVIDER_ID && typeof input.sessionID === 'string' && input.sessionID.trim()) {
        output.headers['x-dot-session-id'] = input.sessionID;
      }
    },
    async config(cfg) {
      cfg.provider ??= {};
      cfg.provider[PROVIDER_ID] = { name: 'Dot Bridge', npm: NPM_ADAPTER, api: VIRTUAL_API, models: describe() };
    },
    auth: {
      provider: PROVIDER_ID,
      icon: ICON,
      single: true,
      maxConcurrency: 4,
      methods: [{
        type: 'api',
        label: '连接 Cloudflare 网关 · URL | ACCESS_KEY',
        placeholder: 'https://mcp.example.org | 你的ACCESS_KEY',
        prompts: [{
          type: 'password',
          key: 'connection',
          message: '输入网关地址与 ACCESS_KEY（格式：URL | ACCESS_KEY）',
          placeholder: 'https://mcp.example.org | 你的ACCESS_KEY'
        }],
        async authorize(input, { signal } = {}) {
          try {
            const cred = unpackConnection(input);
            const res = await gwFetch(cred, '/api/ping', { timeoutMs: 10000, signal });
            if (!res.ok) return { type: 'failed', error: res.status === 401 ? 'ACCESS_KEY 无效，请核对 Cloudflare Secret。' : `网关返回 HTTP ${res.status}` };
            return { type: 'success', key: JSON.stringify(cred), accountId: cred.url };
          } catch (err) {
            return { type: 'failed', error: err?.message || '连接失败，请核对 URL 与 ACCESS_KEY。' };
          }
        }
      }],
      async loader(getAuth) {
        return {
          baseURL: VIRTUAL_API,
          apiKey: 'dot-bridge-local',
          async fetch(input, init) {
            return handle(input, init, await getAuth());
          }
        };
      }
    },
    provider: {
      id: PROVIDER_ID,
      async models() {
        return Object.fromEntries([...models].map(([sku, t]) => [sku, {
          id: sku,
          providerID: PROVIDER_ID,
          name: t.name,
          api: { id: sku, url: VIRTUAL_API, npm: NPM_ADAPTER },
          status: 'active',
          headers: {},
          options: {},
          cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
          limit: { context: 2000000, output: 200000 },
          capabilities: { temperature: false, reasoning: t.efforts.length > 0 || !!t.fixedEffort, attachment: false, toolcall: true, input: { text: true, image: false }, output: { text: true } },
          variants: toVariants(t.efforts)
        }]));
      }
    }
  };
}
