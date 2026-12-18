import { createHash, randomUUID } from 'node:crypto';
import { openAiModelsResponse, resolveModelAndEffort } from './models.js';

const TOOL_PREFIX = 'local_agent__';
const CLOSED_NOTICE_RE = /<(system-reminder|environment_context|environment-context|task-notification|job-notification|background-job|collaboration_mode|turn_aborted|permissions\s+instructions)\b[^>]*>[\s\S]*?<\/\1>/gi;
const PURE_NOTICE_RE = /^<(?:system-reminder|environment_context|environment-context|task-notification|job-notification|background-job|collaboration_mode|turn_aborted|permissions\s+instructions)\b|^Time sampled while prepar(?:ing|ed)\b|^background job \S+ \([\s\S]*?\) (?:finished|failed|completed|exited|stopped|cancelled)\s*\[status:/i;

const sha256 = v => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');

export const PROXY_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, x-api-key, api-key, anthropic-version, anthropic-beta, x-session-id, session_id, x-codex-session-id, x-conversation-id, x-opencode-session, x-dot-reasoning-effort',
  'Access-Control-Max-Age': '86400'
};

function proxyJson(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...PROXY_CORS_HEADERS, ...extra }
  });
}

function openAiErr(message, status = 400, type = 'invalid_request_error') {
  return proxyJson({ error: { message, type, code: null } }, status);
}

function claudeErr(message, status = 400, type = 'invalid_request_error') {
  return proxyJson({ type: 'error', error: { type, message } }, status);
}

function extractApiKey(request) {
  const auth = request.headers.get('authorization') ?? '';
  const bearer = /^Bearer\s+([^\s]+)$/i.exec(auth)?.[1];
  if (bearer) return bearer.trim();
  const xApiKey = request.headers.get('x-api-key')?.trim();
  if (xApiKey) return xApiKey;
  const apiKey = request.headers.get('api-key')?.trim();
  if (apiKey) return apiKey;
  return '';
}

// ---- Tool Aliasing (OpenAI Chat / OpenAI Responses / Claude) ----
function normalizeOpenAiTools(rawTools, toolChoice) {
  if (toolChoice === 'none' || !Array.isArray(rawTools)) return { tools: [], map: {} };
  const forced = toolChoice?.function?.name ?? (toolChoice?.type === 'function' ? toolChoice.name : null);
  const map = {};
  const tools = [];
  for (const t of rawTools) {
    if (t?.type !== 'function') continue;
    const fn = t.function ?? t;
    const actual = fn?.name;
    if (typeof actual !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(actual)) continue;
    if (forced && actual !== forced) continue;
    const alias = makeAlias(actual, map);
    map[alias] = actual;
    tools.push({
      type: 'function',
      function: {
        name: alias,
        description: `[LOCAL AGENT TOOL — runs on client] ${fn.description ?? ''}`.trim(),
        parameters: fn.parameters ?? { type: 'object', properties: {} }
      }
    });
  }
  return { tools, map };
}

function normalizeClaudeTools(rawTools, toolChoice) {
  if (toolChoice?.type === 'none' || !Array.isArray(rawTools)) return { tools: [], map: {} };
  const forced = toolChoice?.type === 'tool' ? toolChoice.name : null;
  const map = {};
  const tools = [];
  for (const t of rawTools) {
    const actual = t?.name;
    if (typeof actual !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(actual)) continue;
    if (forced && actual !== forced) continue;
    const alias = makeAlias(actual, map);
    map[alias] = actual;
    tools.push({
      type: 'function',
      function: {
        name: alias,
        description: `[LOCAL AGENT TOOL — runs on client] ${t.description ?? ''}`.trim(),
        parameters: t.input_schema ?? { type: 'object', properties: {} }
      }
    });
  }
  return { tools, map };
}

function makeAlias(actual, existingMap) {
  const clean = actual.replace(/[^a-zA-Z0-9_-]/g, '_');
  let alias = TOOL_PREFIX + clean;
  let nonce = 0;
  while (alias.length > 64 || Object.hasOwn(existingMap, alias) || (clean !== actual && nonce === 0)) {
    const suffix = sha256({ actual, nonce: nonce++ }).slice(0, 16);
    alias = TOOL_PREFIX + clean.slice(0, 64 - TOOL_PREFIX.length - 17) + '_' + suffix;
  }
  return alias;
}

// ---- Text / Notice / Title helpers ----
function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(p => {
    if (typeof p === 'string') return p;
    if (['text', 'input_text', 'output_text'].includes(p?.type) && typeof p.text === 'string') return p.text;
    return '';
  }).filter(Boolean).join('\n');
}

function stripNotices(raw, noticesOut) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(CLOSED_NOTICE_RE, m => { noticesOut.push(m.trim()); return ''; }).trim();
  if (!stripped) return '';
  if (PURE_NOTICE_RE.test(stripped)) { noticesOut.push(stripped); return ''; }
  return stripped;
}

function extractCwdFromText(text) {
  const envCwd = /<environment[_-]context\b[^>]*>[\s\S]*?<cwd>\s*([^\r\n<]+?)\s*<\/cwd>[\s\S]*?<\/environment[_-]context>/i.exec(text);
  if (envCwd) return envCwd[1].trim();
  const dshCwd = /^Current working directory:\s*"([^"]+)"/m.exec(text);
  if (dshCwd) return dshCwd[1].trim();
  return null;
}

function maybeLocalTitleReply(promptText, responseFormat, systemText = '') {
  const combinedSys = String(systemText ?? '');
  const dshTitle = /^Generate the session title from this JSON array of human messages:\s*(\[[\s\S]*\])$/.exec(promptText);
  if (dshTitle) {
    let title = '新对话';
    try {
      const first = JSON.parse(dshTitle[1]).find(v => typeof v === 'string' && v.trim() && !v.startsWith('<system-reminder>'));
      if (first) title = Array.from(first.replace(/\s+/g, ' ').trim()).slice(0, 28).join('');
    } catch {}
    return title;
  }
  const codexTitle = promptText.startsWith('You are a helpful assistant. You will be presented with a user prompt, and your job is to provide a short title for a task') && /\nUser prompt:\s*([\s\S]+)$/.exec(promptText);
  if (codexTitle) {
    const cleanQ = codexTitle[1].replace(/\s+/g, ' ').trim();
    const title = Array.from(cleanQ || '新对话').slice(0, 32).join('') || '新对话';
    const description = Array.from(cleanQ || title).slice(0, 96).join('') || title;
    const wantJson = responseFormat?.type === 'json_schema' || responseFormat?.type === 'json_object' || promptText.includes('Fill the structured title field');
    return wantJson ? JSON.stringify({ title, description }) : title;
  }
  // Claude Code / Anthropic client background new-topic & title classifier
  if (/Analyze if this message indicates a new conversation topic/i.test(combinedSys + '\n' + promptText)) {
    const cleanQ = promptText.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const title = Array.from(cleanQ || 'New Topic').slice(0, 24).join('') || 'New Topic';
    return JSON.stringify({ isNewTopic: true, title });
  }
  // Claude Code / Cherry Studio / OpenCode generic background title generation
  const genericTitle =
    /^Please write a (?:5-10|short|brief|concise)[\s\S]{0,40}title for the following conversation[:：]\s*([\s\S]+)$/i.exec(promptText) ||
    /^使用四到五个字直接返回这句话的简要主题[\s\S]*?[:：]\s*([\s\S]+)$/.exec(promptText) ||
    (/^(?:Generate|Create|Write) a (?:short|brief|concise) title/i.test(combinedSys) && promptText.length <= 2000 ? [null, promptText] : null);
  if (genericTitle) {
    const cleanQ = String(genericTitle[1] ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return Array.from(cleanQ || '新对话').slice(0, 28).join('') || '新对话';
  }
  return null;
}

function linkAbortSignal(reqSignal) {
  const stop = new AbortController();
  const signal = reqSignal ? AbortSignal.any([stop.signal, reqSignal]) : stop.signal;
  return { stop, signal };
}

function resolveSessionId(request, body, firstUserText, protocol) {
  const hdrs = ['x-session-id', 'session_id', 'x-codex-session-id', 'x-conversation-id', 'x-opencode-session', 'x-dot-session-id'];
  for (const h of hdrs) {
    const v = request.headers.get(h)?.trim();
    if (v) return sha256([protocol, h, v]);
  }
  const metaId = body?.metadata?.session_id ?? body?.metadata?.conversation_id ?? body?.metadata?.user_id ?? body?.prompt_cache_key;
  if (typeof metaId === 'string' && metaId.trim()) return sha256([protocol, 'meta', metaId.trim()]);
  if (firstUserText) return sha256([protocol, 'seed', firstUserText.slice(0, 512)]);
  return randomUUID();
}

function approxTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 3.5));
}

// ---- Core DO Task Execution / Tool Resume Bridge ----
function resumeOrCreateTask(gateway, {
  toolOutputs,
  sessionId,
  prompt,
  history,
  dotModel,
  reasoningEffort,
  tools,
  toolNameMap,
  executionContext
}) {
  const db = gateway.db;

  // 1) If client returned tool results, match by globally-unique callId in v2_calls!
  if (toolOutputs.length > 0) {
    let matchedTaskId = null;
    for (const out of toolOutputs) {
      const callRow = db.prepare('SELECT id, task_id FROM v2_calls WHERE id=?').get(out.callId);
      if (!callRow) continue;
      matchedTaskId = callRow.task_id;
      const raw = typeof out.content === 'string' ? out.content : JSON.stringify(out.content ?? '');
      const data = { text: raw };
      let catalogChanged = false;
      if (tools.length) {
        const t = db.prepare('SELECT payload FROM v2_tasks WHERE id=?').get(matchedTaskId);
        if (t) {
          const p = JSON.parse(t.payload);
          if (sha256(p.tools ?? []) !== sha256(tools)) {
            catalogChanged = true;
            p.tools = tools;
            p.toolNameMap = toolNameMap;
            p.executionContext = executionContext;
            db.prepare('UPDATE v2_tasks SET payload=?, updated=? WHERE id=?').run(JSON.stringify(p), Date.now(), matchedTaskId);
          }
        }
      }
      db.prepare("UPDATE v2_calls SET state='completed', result=?, updated=? WHERE id=?").run(JSON.stringify({ data, catalogChanged }), Date.now(), callRow.id);
      gateway.wakeTool(callRow.id);
    }
    if (!matchedTaskId) return { error: '未找到对应的进行中工具调用（callId 已过期或不存在），请重新发起对话。', status: 409 };
    const lastSeq = db.prepare('SELECT max(seq) AS s FROM v2_progress WHERE task_id=?').get(matchedTaskId)?.s ?? 0;
    return { taskId: matchedTaskId, cursor: lastSeq, resumed: true };
  }

  // 2) Otherwise create a brand-new task and push work.ready
  const taskId = randomUUID();
  const now = Date.now();
  const payload = JSON.stringify({ prompt, history, tools, toolNameMap, executionContext });
  db.prepare("INSERT INTO v2_tasks(id, session_id, status, claimant, model, effort, payload, result, error, created, updated, expires) VALUES(?,?,'ready',NULL,?,?,?,NULL,NULL,?,?,?)")
    .run(taskId, sessionId, dotModel, reasoningEffort, payload, now, now, now + 86400000);
  const subscriptions = gateway.enqueueTaskEvent(taskId);
  if (!subscriptions) {
    db.prepare("UPDATE v2_tasks SET status='cancelled', error='no_subscription', updated=? WHERE id=?").run(Date.now(), taskId);
    return { error: '网关尚未建立 work.ready 事件订阅。请先在 ChatGPT / Dot 中连接 /mcp 并订阅一次 work.ready。', status: 503 };
  }
  return { taskId, cursor: 0, resumed: false };
}

async function waitForNextTurn(gateway, taskId, initialCursor, signal, { maxWaitMs, onProgress, onPing }) {
  const db = gateway.db;
  let cursor = initialCursor;
  const deadline = Number.isFinite(maxWaitMs) ? Date.now() + maxWaitMs : Infinity;
  let lastPing = Date.now();

  for (;;) {
    if (signal?.aborted) return { type: 'aborted' };

    const t = db.prepare('SELECT status, result, error FROM v2_tasks WHERE id=? AND expires>?').get(taskId, Date.now());
    if (!t) return { type: 'cancelled', reason: 'not_found' };

    const progress = db.prepare('SELECT seq, text FROM v2_progress WHERE task_id=? AND seq>? ORDER BY seq ASC LIMIT 50').all(taskId, cursor);
    if (progress.length) {
      cursor = progress.at(-1).seq;
      for (const p of progress) onProgress?.(p.text);
      lastPing = Date.now();
    }

    const hasQueued = db.prepare("SELECT id FROM v2_calls WHERE task_id=? AND state='queued' LIMIT 1").get(taskId);
    if (hasQueued) {
      // Brief coalesce window so parallel call_local_tool requests from the same Dot turn batch together
      const coalesceMs = Number.isFinite(deadline) ? Math.min(120, Math.max(0, deadline - Date.now())) : 120;
      if (coalesceMs > 0 && !signal?.aborted) {
        await new Promise(resolve => {
          const onAbort = () => { clearTimeout(t); resolve(); };
          const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, coalesceMs);
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      const queuedList = db.prepare("SELECT id, actual_name, args FROM v2_calls WHERE task_id=? AND state='queued' ORDER BY created ASC LIMIT 16").all(taskId);
      const now = Date.now();
      const toolCalls = [];
      for (const q of queuedList) {
        const upd = db.prepare("UPDATE v2_calls SET state='issued', updated=? WHERE id=? AND state='queued'").run(now, q.id);
        if (upd.changes > 0) toolCalls.push({ id: q.id, name: q.actual_name, arguments: q.args });
      }
      if (toolCalls.length) return { type: 'tool_calls', toolCalls };
    }

    if (t.status === 'done') return { type: 'done', result: t.result ?? '' };
    if (t.status === 'cancelled') return { type: 'cancelled', reason: t.error ?? 'cancelled' };

    if (Date.now() >= deadline) return { type: 'timeout' };

    if (Date.now() - lastPing >= 10000) {
      lastPing = Date.now();
      onPing?.();
    }

    const slice = Math.min(5000, Number.isFinite(deadline) ? Math.max(50, deadline - Date.now()) : 5000);
    await gateway.waitTask(taskId, slice, signal);
  }
}

// =========================================================================
// 1. OpenAI-Compatible Chat Completions (/v1/chat/completions)
// =========================================================================
async function handleOpenAiChat(request, gateway, defaultModel) {
  const body = await request.json().catch(() => null);
  if (!body || !Array.isArray(body.messages)) return openAiErr('Invalid request: messages array is required.');

  const rawEffort = body.reasoning_effort ?? body.reasoning?.effort ?? body.effort ?? request.headers.get('x-dot-reasoning-effort');
  const { responseModel, dotModel, reasoningEffort } = resolveModelAndEffort(body.model, rawEffort, defaultModel);
  const stream = body.stream === true;

  const clientInstructions = [];
  const notices = [];
  const cleaned = [];
  let cwdHint = null;

  for (const m of body.messages) {
    const raw = contentToText(m.content);
    if (!cwdHint) cwdHint = extractCwdFromText(raw);
    if (m.role === 'system' || m.role === 'developer') {
      if (raw.trim()) clientInstructions.push({ role: m.role, text: raw });
      continue;
    }
    if (m.role === 'user') {
      const text = stripNotices(raw, notices);
      if (text) cleaned.push({ ...m, content: text });
      continue;
    }
    cleaned.push(m);
  }

  // Collect trailing tool results (supports 1 or multiple consecutive tool messages)
  const toolOutputs = [];
  for (let i = cleaned.length - 1; i >= 0; i--) {
    if (cleaned[i].role === 'tool' && typeof cleaned[i].tool_call_id === 'string') {
      toolOutputs.unshift({ callId: cleaned[i].tool_call_id, content: cleaned[i].content ?? '' });
    } else {
      break;
    }
  }

  const lastMsg = cleaned.at(-1);
  const prompt = toolOutputs.length ? '' : contentToText(lastMsg?.content).trim();
  if (!toolOutputs.length && (lastMsg?.role !== 'user' || !prompt)) {
    return openAiErr('No user text message detected in messages.');
  }

  // Local title fast-path
  if (!toolOutputs.length) {
    const sysText = clientInstructions.map(x => x.text).join('\n');
    const title = maybeLocalTitleReply(prompt, body.response_format, sysText);
    if (title !== null) return openAiQuickResponse(responseModel, stream, title, prompt);
  }

  const history = [];
  if (!toolOutputs.length) {
    for (let i = 0; i < cleaned.length - 1; i++) {
      const m = cleaned[i];
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      const t = contentToText(m.content).trim();
      if (t) history.push({ role: m.role, content: t });
    }
  }

  const firstUser = history.find(m => m.role === 'user')?.content ?? prompt;
  const sessionId = resolveSessionId(request, body, firstUser, 'openai-chat');
  const { tools, map: toolNameMap } = normalizeOpenAiTools(body.tools, body.tool_choice);
  const executionContext = { cwdHint, clientInstructions, runtimeContext: [...new Set(notices)], protocol: 'openai-chat' };

  const started = resumeOrCreateTask(gateway, {
    toolOutputs, sessionId, prompt, history, dotModel, reasoningEffort, tools, toolNameMap, executionContext
  });
  if (started.error) return openAiErr(started.error, started.status);

  const completionId = 'chatcmpl-' + randomUUID();
  const created = Math.floor(Date.now() / 1000);
  const promptTokens = approxTokens(prompt + JSON.stringify(history));

  if (!stream) {
    const outcome = await waitForNextTurn(gateway, started.taskId, started.cursor, request.signal, { maxWaitMs: 90000 });
    if (outcome.type === 'tool_calls') {
      return proxyJson({
        id: completionId, object: 'chat.completion', created, model: responseModel,
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: outcome.toolCalls.map(tc => ({
              id: tc.id,
              type: 'function',
              function: { name: tc.name, arguments: tc.arguments }
            }))
          },
          finish_reason: 'tool_calls'
        }],
        usage: { prompt_tokens: promptTokens, completion_tokens: 32 * outcome.toolCalls.length, total_tokens: promptTokens + 32 * outcome.toolCalls.length }
      });
    }
    if (outcome.type === 'done') {
      const compTokens = approxTokens(outcome.result);
      return proxyJson({
        id: completionId, object: 'chat.completion', created, model: responseModel,
        choices: [{ index: 0, message: { role: 'assistant', content: outcome.result }, finish_reason: 'stop' }],
        usage: { prompt_tokens: promptTokens, completion_tokens: compTokens, total_tokens: promptTokens + compTokens }
      });
    }
    return openAiErr(outcome.type === 'timeout' ? 'Task timed out in non-streaming mode; enable stream: true for long tasks.' : `Task ended (${outcome.type})`, 504, 'timeout_error');
  }

  const enc = new TextEncoder();
  const { stop, signal } = linkAbortSignal(request.signal);
  const sse = new ReadableStream({
    start(ctrl) {
      const push = s => { try { ctrl.enqueue(enc.encode(s)); } catch {} };
      const chunk = (delta, finish_reason = null) => push('data: ' + JSON.stringify({
        id: completionId, object: 'chat.completion.chunk', created, model: responseModel,
        choices: [{ index: 0, delta, finish_reason }]
      }) + '\n\n');

      chunk({ role: 'assistant' });
      void waitForNextTurn(gateway, started.taskId, started.cursor, signal, {
        maxWaitMs: Infinity,
        onProgress: txt => chunk({ reasoning_content: `[Dot] ${txt}\n` }),
        onPing: () => push(': ping\n\n')
      }).then(outcome => {
        if (outcome.type === 'tool_calls') {
          outcome.toolCalls.forEach((tc, idx) => {
            chunk({
              tool_calls: [{
                index: idx,
                id: tc.id,
                type: 'function',
                function: { name: tc.name, arguments: tc.arguments }
              }]
            });
          });
          chunk({}, 'tool_calls');
        } else if (outcome.type === 'done') {
          chunk({ content: outcome.result });
          chunk({}, 'stop');
        } else if (outcome.type !== 'aborted') {
          chunk({ content: `[Dot Bridge] 任务终止：${outcome.reason ?? outcome.type}` });
          chunk({}, 'stop');
        }
        push('data: [DONE]\n\n');
        try { ctrl.close(); } catch {}
      }).catch(err => { try { ctrl.error(err); } catch {} });
    },
    cancel() { stop.abort(); }
  });
  return new Response(sse, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', ...PROXY_CORS_HEADERS } });
}

function openAiQuickResponse(model, stream, text, prompt) {
  const id = 'chatcmpl-' + randomUUID();
  const created = Math.floor(Date.now() / 1000);
  const pt = approxTokens(prompt), ct = approxTokens(text);
  if (!stream) {
    return proxyJson({
      id, object: 'chat.completion', created, model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: pt, completion_tokens: ct, total_tokens: pt + ct }
    });
  }
  const c = (delta, finish_reason = null) => 'data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
  return new Response(c({ role: 'assistant', content: text }) + c({}, 'stop') + 'data: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', ...PROXY_CORS_HEADERS }
  });
}

// =========================================================================
// 2. OpenAI Official Responses API (/v1/responses, /openai/v1/responses)
// =========================================================================
async function handleOpenAiResponses(request, gateway, defaultModel) {
  const body = await request.json().catch(() => null);
  if (!body || body.input === undefined) return openAiErr('Invalid request: input is required.');

  const rawEffort = body.reasoning?.effort ?? body.reasoning_effort ?? request.headers.get('x-dot-reasoning-effort');
  const { responseModel, dotModel, reasoningEffort } = resolveModelAndEffort(body.model, rawEffort, defaultModel);
  const stream = body.stream === true;

  const clientInstructions = [];
  if (typeof body.instructions === 'string' && body.instructions.trim()) {
    clientInstructions.push({ role: 'system', text: body.instructions.trim() });
  }

  const notices = [];
  const toolOutputs = [];
  const convo = [];
  let cwdHint = null;

  // Support stateful chaining via previous_response_id
  let prevSessionId = null;
  if (typeof body.previous_response_id === 'string' && body.previous_response_id.startsWith('resp_')) {
    const prevTaskId = body.previous_response_id.slice(5);
    const prevRow = gateway.db.prepare('SELECT session_id, payload, result FROM v2_tasks WHERE id=?').get(prevTaskId);
    if (prevRow) {
      prevSessionId = prevRow.session_id;
      try {
        const pp = JSON.parse(prevRow.payload);
        if (Array.isArray(pp.history)) convo.push(...pp.history);
        if (pp.prompt) convo.push({ role: 'user', content: pp.prompt });
        if (prevRow.result) convo.push({ role: 'assistant', content: prevRow.result });
      } catch {}
    }
  }

  const items = typeof body.input === 'string'
    ? [{ role: 'user', content: body.input }]
    : Array.isArray(body.input) ? body.input : [];

  for (const item of items) {
    if (item?.type === 'function_call_output' && typeof item.call_id === 'string') {
      toolOutputs.push({ callId: item.call_id, content: item.output ?? '' });
      continue;
    }
    if (item?.type === 'function_call') continue;
    const role = item?.role ?? 'user';
    const raw = contentToText(item?.content ?? item?.text ?? '');
    if (!cwdHint) cwdHint = extractCwdFromText(raw);
    if (role === 'system' || role === 'developer') {
      if (raw.trim()) clientInstructions.push({ role, text: raw });
      continue;
    }
    if (role === 'user') {
      const text = stripNotices(raw, notices);
      if (text) {
        toolOutputs.length = 0;
        convo.push({ role: 'user', content: text });
      }
    } else if (role === 'assistant' && raw.trim()) {
      toolOutputs.length = 0;
      convo.push({ role: 'assistant', content: raw.trim() });
    }
  }

  const lastTurn = convo.at(-1);
  const prompt = toolOutputs.length ? '' : (lastTurn?.role === 'user' ? lastTurn.content : '');
  if (!toolOutputs.length && !prompt) return openAiErr('No user input text detected.');

  if (!toolOutputs.length) {
    const sysText = clientInstructions.map(x => x.text).join('\n');
    const title = maybeLocalTitleReply(prompt, body.text?.format, sysText);
    if (title !== null) return responsesQuickReply(responseModel, stream, title, prompt);
  }

  const history = toolOutputs.length ? [] : convo.slice(0, -1);
  const firstUser = history.find(m => m.role === 'user')?.content ?? prompt;
  const sessionId = prevSessionId || resolveSessionId(request, body, firstUser, 'openai-responses');
  const { tools, map: toolNameMap } = normalizeOpenAiTools(body.tools, body.tool_choice);
  const executionContext = { cwdHint, clientInstructions, runtimeContext: [...new Set(notices)], protocol: 'openai-responses' };

  const started = resumeOrCreateTask(gateway, {
    toolOutputs, sessionId, prompt, history, dotModel, reasoningEffort, tools, toolNameMap, executionContext
  });
  if (started.error) return openAiErr(started.error, started.status);

  const responseId = 'resp_' + started.taskId;
  const createdAt = Math.floor(Date.now() / 1000);
  const inputTokens = approxTokens(prompt + JSON.stringify(history));

  const buildResponseObj = (status, output, outputText = '') => ({
    id: responseId,
    object: 'response',
    created_at: createdAt,
    status,
    model: responseModel,
    output,
    output_text: outputText,
    usage: {
      input_tokens: inputTokens,
      output_tokens: approxTokens(outputText || JSON.stringify(output)),
      total_tokens: inputTokens + approxTokens(outputText || JSON.stringify(output))
    }
  });

  if (!stream) {
    const outcome = await waitForNextTurn(gateway, started.taskId, started.cursor, request.signal, { maxWaitMs: 90000 });
    if (outcome.type === 'tool_calls') {
      const fcItems = outcome.toolCalls.map(tc => ({
        id: 'fc_' + randomUUID().replaceAll('-', '').slice(0, 24),
        type: 'function_call',
        status: 'completed',
        call_id: tc.id,
        name: tc.name,
        arguments: tc.arguments
      }));
      return proxyJson(buildResponseObj('completed', fcItems, ''));
    }
    if (outcome.type === 'done') {
      const item = {
        id: 'msg_' + randomUUID().replaceAll('-', '').slice(0, 24),
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: outcome.result, annotations: [] }]
      };
      return proxyJson(buildResponseObj('completed', [item], outcome.result));
    }
    return openAiErr(outcome.type === 'timeout' ? 'Task timed out; enable stream: true for long tasks.' : `Task ended (${outcome.type})`, 504, 'timeout_error');
  }

  const enc = new TextEncoder();
  const { stop, signal } = linkAbortSignal(request.signal);
  const sse = new ReadableStream({
    start(ctrl) {
      const push = s => { try { ctrl.enqueue(enc.encode(s)); } catch {} };
      const ev = (type, data) => push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);

      const base = buildResponseObj('in_progress', [], '');
      ev('response.created', { response: base });
      ev('response.in_progress', { response: base });

      void waitForNextTurn(gateway, started.taskId, started.cursor, signal, {
        maxWaitMs: Infinity,
        onProgress: () => push(': ping\n\n'),
        onPing: () => push(': ping\n\n')
      }).then(outcome => {
        if (outcome.type === 'tool_calls') {
          const doneItems = [];
          outcome.toolCalls.forEach((tc, idx) => {
            const itemId = 'fc_' + randomUUID().replaceAll('-', '').slice(0, 24);
            const item = {
              id: itemId,
              type: 'function_call',
              status: 'in_progress',
              call_id: tc.id,
              name: tc.name,
              arguments: ''
            };
            ev('response.output_item.added', { output_index: idx, item });
            ev('response.function_call_arguments.delta', { item_id: itemId, output_index: idx, delta: tc.arguments });
            ev('response.function_call_arguments.done', { item_id: itemId, output_index: idx, arguments: tc.arguments });
            const doneItem = { ...item, status: 'completed', arguments: tc.arguments };
            ev('response.output_item.done', { output_index: idx, item: doneItem });
            doneItems.push(doneItem);
          });
          ev('response.completed', { response: buildResponseObj('completed', doneItems, '') });
        } else if (outcome.type === 'done') {
          const itemId = 'msg_' + randomUUID().replaceAll('-', '').slice(0, 24);
          const msgItem = { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] };
          ev('response.output_item.added', { output_index: 0, item: msgItem });
          ev('response.content_part.added', { item_id: itemId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
          ev('response.output_text.delta', { item_id: itemId, output_index: 0, content_index: 0, delta: outcome.result });
          ev('response.output_text.done', { item_id: itemId, output_index: 0, content_index: 0, text: outcome.result });
          ev('response.content_part.done', { item_id: itemId, output_index: 0, content_index: 0, part: { type: 'output_text', text: outcome.result, annotations: [] } });
          const doneItem = { ...msgItem, status: 'completed', content: [{ type: 'output_text', text: outcome.result, annotations: [] }] };
          ev('response.output_item.done', { output_index: 0, item: doneItem });
          ev('response.completed', { response: buildResponseObj('completed', [doneItem], outcome.result) });
        } else if (outcome.type !== 'aborted') {
          ev('response.failed', { response: buildResponseObj('failed', [], '') });
        }
        try { ctrl.close(); } catch {}
      }).catch(err => { try { ctrl.error(err); } catch {} });
    },
    cancel() { stop.abort(); }
  });
  return new Response(sse, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', ...PROXY_CORS_HEADERS } });
}

function responsesQuickReply(model, stream, text, prompt) {
  const responseId = 'resp_' + randomUUID();
  const itemId = 'msg_' + randomUUID().replaceAll('-', '').slice(0, 24);
  const item = { id: itemId, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] };
  const resp = {
    id: responseId, object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'completed', model,
    output: [item], output_text: text,
    usage: { input_tokens: approxTokens(prompt), output_tokens: approxTokens(text), total_tokens: approxTokens(prompt) + approxTokens(text) }
  };
  if (!stream) return proxyJson(resp);
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const body =
    ev('response.created', { response: { ...resp, status: 'in_progress', output: [], output_text: '' } }) +
    ev('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [] } }) +
    ev('response.content_part.added', { item_id: itemId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }) +
    ev('response.output_text.delta', { item_id: itemId, output_index: 0, content_index: 0, delta: text }) +
    ev('response.output_text.done', { item_id: itemId, output_index: 0, content_index: 0, text }) +
    ev('response.output_item.done', { output_index: 0, item }) +
    ev('response.completed', { response: resp });
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', ...PROXY_CORS_HEADERS } });
}

// =========================================================================
// 3. Claude Anthropic Messages API (/v1/messages, /claude/v1/messages)
// =========================================================================
async function handleClaudeMessages(request, gateway, defaultModel) {
  const body = await request.json().catch(() => null);
  if (!body || !Array.isArray(body.messages)) return claudeErr('Invalid request: messages array is required.');

  const rawEffort = body.reasoning_effort ?? body.thinking?.effort ?? request.headers.get('x-dot-reasoning-effort');
  const { responseModel, dotModel, reasoningEffort } = resolveModelAndEffort(body.model, rawEffort, defaultModel);
  const stream = body.stream === true;

  const clientInstructions = [];
  if (typeof body.system === 'string' && body.system.trim()) {
    clientInstructions.push({ role: 'system', text: body.system.trim() });
  } else if (Array.isArray(body.system)) {
    const sysText = contentToText(body.system).trim();
    if (sysText) clientInstructions.push({ role: 'system', text: sysText });
  }

  const notices = [];
  const toolOutputs = [];
  const convo = [];
  let cwdHint = null;

  for (let i = 0; i < body.messages.length; i++) {
    const m = body.messages[i];
    const isLast = i === body.messages.length - 1;
    if (Array.isArray(m.content)) {
      const texts = [];
      for (const block of m.content) {
        if (block?.type === 'tool_result' && isLast && m.role === 'user' && typeof block.tool_use_id === 'string') {
          const outText = typeof block.content === 'string' ? block.content : contentToText(block.content);
          toolOutputs.push({ callId: block.tool_use_id, content: outText });
        } else if (block?.type === 'text' && typeof block.text === 'string') {
          texts.push(block.text);
        }
      }
      const joined = texts.join('\n');
      if (!cwdHint) cwdHint = extractCwdFromText(joined);
      if (m.role === 'user') {
        const clean = stripNotices(joined, notices);
        if (clean) convo.push({ role: 'user', content: clean });
      } else if (m.role === 'assistant' && joined.trim()) {
        convo.push({ role: 'assistant', content: joined.trim() });
      }
    } else if (typeof m.content === 'string') {
      if (!cwdHint) cwdHint = extractCwdFromText(m.content);
      if (m.role === 'user') {
        const clean = stripNotices(m.content, notices);
        if (clean) convo.push({ role: 'user', content: clean });
      } else if (m.role === 'assistant' && m.content.trim()) {
        convo.push({ role: 'assistant', content: m.content.trim() });
      }
    }
  }

  const lastTurn = convo.at(-1);
  const prompt = toolOutputs.length ? '' : (lastTurn?.role === 'user' ? lastTurn.content : '');
  if (!toolOutputs.length && !prompt) return claudeErr('No user text content detected in messages.');

  // Local title / new-topic classifier fast-path for Claude clients
  if (!toolOutputs.length) {
    const sysText = clientInstructions.map(x => x.text).join('\n');
    const title = maybeLocalTitleReply(prompt, null, sysText);
    if (title !== null) return claudeQuickResponse(responseModel, stream, title, prompt);
  }

  const history = toolOutputs.length ? [] : convo.slice(0, -1);
  const firstUser = history.find(m => m.role === 'user')?.content ?? prompt;
  const sessionId = resolveSessionId(request, body, firstUser, 'claude');
  const { tools, map: toolNameMap } = normalizeClaudeTools(body.tools, body.tool_choice);
  const executionContext = { cwdHint, clientInstructions, runtimeContext: [...new Set(notices)], protocol: 'claude' };

  const started = resumeOrCreateTask(gateway, {
    toolOutputs, sessionId, prompt, history, dotModel, reasoningEffort, tools, toolNameMap, executionContext
  });
  if (started.error) return claudeErr(started.error, started.status, started.status === 503 ? 'overloaded_error' : 'invalid_request_error');

  const msgId = 'msg_' + randomUUID().replaceAll('-', '').slice(0, 24);
  const inputTokens = approxTokens(prompt + JSON.stringify(history));

  if (!stream) {
    const outcome = await waitForNextTurn(gateway, started.taskId, started.cursor, request.signal, { maxWaitMs: 90000 });
    if (outcome.type === 'tool_calls') {
      const content = outcome.toolCalls.map(tc => {
        let parsedInput = {};
        try { parsedInput = JSON.parse(tc.arguments || '{}'); } catch {}
        return { type: 'tool_use', id: tc.id, name: tc.name, input: parsedInput };
      });
      return proxyJson({
        id: msgId, type: 'message', role: 'assistant', model: responseModel,
        content,
        stop_reason: 'tool_use', stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: 32 * content.length }
      });
    }
    if (outcome.type === 'done') {
      return proxyJson({
        id: msgId, type: 'message', role: 'assistant', model: responseModel,
        content: [{ type: 'text', text: outcome.result }],
        stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: approxTokens(outcome.result) }
      });
    }
    return claudeErr(outcome.type === 'timeout' ? 'Task timed out in non-streaming mode; enable stream: true.' : `Task ended (${outcome.type})`, 504, 'api_error');
  }

  const enc = new TextEncoder();
  const { stop, signal } = linkAbortSignal(request.signal);
  const sse = new ReadableStream({
    start(ctrl) {
      const push = s => { try { ctrl.enqueue(enc.encode(s)); } catch {} };
      const ev = (type, data) => push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);

      ev('message_start', {
        message: {
          id: msgId, type: 'message', role: 'assistant', model: responseModel,
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: inputTokens, output_tokens: 0 }
        }
      });

      let blockIndex = 0;
      let thinkingOpen = false;
      const closeThinking = () => {
        if (!thinkingOpen) return;
        thinkingOpen = false;
        ev('content_block_stop', { index: blockIndex });
        blockIndex++;
      };

      void waitForNextTurn(gateway, started.taskId, started.cursor, signal, {
        maxWaitMs: Infinity,
        onProgress: txt => {
          if (!thinkingOpen) {
            thinkingOpen = true;
            ev('content_block_start', { index: blockIndex, content_block: { type: 'thinking', thinking: '' } });
          }
          ev('content_block_delta', { index: blockIndex, delta: { type: 'thinking_delta', thinking: `[Dot] ${txt}\n` } });
        },
        onPing: () => ev('ping', {})
      }).then(outcome => {
        closeThinking();
        if (outcome.type === 'tool_calls') {
          for (const tc of outcome.toolCalls) {
            ev('content_block_start', {
              index: blockIndex,
              content_block: { type: 'tool_use', id: tc.id, name: tc.name, input: {} }
            });
            ev('content_block_delta', {
              index: blockIndex,
              delta: { type: 'input_json_delta', partial_json: tc.arguments || '{}' }
            });
            ev('content_block_stop', { index: blockIndex });
            blockIndex++;
          }
          ev('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 32 * outcome.toolCalls.length } });
        } else if (outcome.type === 'done') {
          ev('content_block_start', { index: blockIndex, content_block: { type: 'text', text: '' } });
          ev('content_block_delta', { index: blockIndex, delta: { type: 'text_delta', text: outcome.result } });
          ev('content_block_stop', { index: blockIndex });
          ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: approxTokens(outcome.result) } });
        } else if (outcome.type !== 'aborted') {
          const msg = `[Dot Bridge] 任务终止：${outcome.reason ?? outcome.type}`;
          ev('content_block_start', { index: blockIndex, content_block: { type: 'text', text: '' } });
          ev('content_block_delta', { index: blockIndex, delta: { type: 'text_delta', text: msg } });
          ev('content_block_stop', { index: blockIndex });
          ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: approxTokens(msg) } });
        }
        ev('message_stop', {});
        try { ctrl.close(); } catch {}
      }).catch(err => { try { ctrl.error(err); } catch {} });
    },
    cancel() { stop.abort(); }
  });
  return new Response(sse, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', ...PROXY_CORS_HEADERS } });
}

function claudeQuickResponse(model, stream, text, prompt) {
  const msgId = 'msg_' + randomUUID().replaceAll('-', '').slice(0, 24);
  const inputTokens = approxTokens(prompt);
  const outputTokens = approxTokens(text);
  if (!stream) {
    return proxyJson({
      id: msgId, type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: outputTokens }
    });
  }
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const body =
    ev('message_start', {
      message: {
        id: msgId, type: 'message', role: 'assistant', model,
        content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: 0 }
      }
    }) +
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }) +
    ev('content_block_stop', { index: 0 }) +
    ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: outputTokens } }) +
    ev('message_stop', {});
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', ...PROXY_CORS_HEADERS } });
}

// =========================================================================
// Main Proxy Router
// =========================================================================
export function isProxyPath(path) {
  return (
    path === '/v1' || path.startsWith('/v1/') ||
    path === '/openai' || path.startsWith('/openai/') ||
    path === '/openai-compatible' || path.startsWith('/openai-compatible/') ||
    path === '/claude' || path.startsWith('/claude/')
  );
}

export async function handleProxyRequest(request, path, gateway, verifyProxyKey, defaultModel = 'auto') {
  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: PROXY_CORS_HEADERS });
  }

  // Normalize optional protocol prefixes so all of these work seamlessly:
  //   /v1/chat/completions, /openai-compatible/v1/chat/completions, /openai/v1/chat/completions
  //   /v1/responses,        /openai/v1/responses
  //   /v1/messages,         /claude/v1/messages, /claude/messages
  //   /v1/models,           /openai/v1/models, /openai-compatible/v1/models, /claude/v1/models
  let sub = path;
  let isClaudeRoute = false;
  if (sub.startsWith('/claude')) {
    isClaudeRoute = true;
    sub = sub.slice('/claude'.length) || '/';
  } else if (sub.startsWith('/openai-compatible')) {
    sub = sub.slice('/openai-compatible'.length) || '/';
  } else if (sub.startsWith('/openai')) {
    sub = sub.slice('/openai'.length) || '/';
  }
  if (!sub.startsWith('/v1/') && sub !== '/v1') sub = '/v1' + (sub.startsWith('/') ? sub : '/' + sub);

  const apiKey = extractApiKey(request);
  if (!apiKey || !verifyProxyKey(apiKey)) {
    return isClaudeRoute || sub.startsWith('/v1/messages')
      ? claudeErr('Invalid API key. Provide your ACCESS_KEY or generated Proxy API Key via x-api-key or Authorization: Bearer.', 401, 'authentication_error')
      : openAiErr('Invalid API key. Provide your ACCESS_KEY or generated Proxy API Key via Authorization: Bearer.', 401, 'authentication_error');
  }

  if (sub === '/v1/models' && method === 'GET') {
    return proxyJson(openAiModelsResponse());
  }
  if (sub === '/v1/chat/completions' && method === 'POST') {
    return handleOpenAiChat(request, gateway, defaultModel);
  }
  if (sub === '/v1/responses' && method === 'POST') {
    return handleOpenAiResponses(request, gateway, defaultModel);
  }
  if (sub === '/v1/messages' && method === 'POST') {
    return handleClaudeMessages(request, gateway, defaultModel);
  }
  if (sub === '/v1/messages/count_tokens' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    return proxyJson({ input_tokens: approxTokens(JSON.stringify(b.messages ?? '') + JSON.stringify(b.system ?? '')) });
  }

  return isClaudeRoute
    ? claudeErr(`Unsupported endpoint: ${method} ${path}`, 404, 'not_found_error')
    : openAiErr(`Unsupported endpoint: ${method} ${path}`, 404, 'invalid_request_error');
}
