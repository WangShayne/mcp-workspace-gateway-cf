import { DurableObject } from 'cloudflare:workers';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Webhook } from 'standardwebhooks';
import { z } from 'zod';
import statusHtml from './status.html';
import { wrapDurableSqlite } from './cf-sqlite.js';
import { handleMcpRequest } from './protocol.js';
import { handleProxyRequest, isProxyPath } from './proxy.js';

const VERSION = '2.0.0';
const INDEFINITE = 253402300799000;
const TASK_TTL_MS = 24 * 60 * 60 * 1000;
const DONE_RETENTION_MS = 30 * 60 * 1000;
const OFFICIAL_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const COOKIE_NAME = '__Host-dotbridge';
const SCOPES = ['workspace:read', 'workspace:write'];

const EVENT_NAME = 'work.ready';
const EVENT_DEF = {
  name: EVENT_NAME,
  description: 'New local Agent task ready. Immediately call claim_task(taskId) using payload.taskId (no need to call get_pending_tasks first).',
  delivery: ['webhook'],
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  payloadSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false }
};

const sha256 = v => createHash('sha256').update(String(v)).digest('hex');
const randomToken = () => randomBytes(32).toString('base64url');
const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
const safeEqual = (a, b) => {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
};
const officialRedirect = uri => typeof uri === 'string' && (
  uri === OFFICIAL_REDIRECT ||
  /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,256}$/.test(uri)
);
const blockedHost = host => host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':');
const mcpResult = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

function parseOrigin(raw) {
  const u = new URL(String(raw).trim());
  const localDev = u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname);
  if (u.protocol !== 'https:' && !localDev) throw Error('GATEWAY_ORIGIN 必须是 https:// 根地址');
  return u.origin;
}

function jsonResp(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders }
  });
}

function textResp(text, status = 200, extraHeaders = {}) {
  return new Response(text, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders }
  });
}

function resolveSecrets(env) {
  const accessKey = env.ACCESS_KEY?.trim() || '';
  if (accessKey.length < 8) {
    throw Error('缺少 ACCESS_KEY Secret（至少 8 位）。请在 Cloudflare Worker 的 Settings → Variables and Secrets 中添加一个 Secret 类型的 ACCESS_KEY。');
  }
  const loginHash = sha256(accessKey);
  const eventKey = Buffer.from(sha256(`dot-bridge-event:${loginHash}`), 'hex');
  const envProxyKey = env.PROXY_API_KEY?.trim() || '';
  const envProxyHash = envProxyKey ? sha256(envProxyKey) : null;
  return { loginHash, eventKey, envProxyHash };
}

async function deliverWebhook(sub, body, eventId) {
  const url = new URL(sub.url);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || !/^[a-z0-9.-]+$/.test(url.hostname) || blockedHost(url.hostname)) {
    throw Error('invalid_destination');
  }
  const now = new Date();
  const text = JSON.stringify(body);
  const headers = {
    'Content-Type': 'application/json',
    'webhook-id': eventId,
    'webhook-timestamp': String(Math.floor(now.getTime() / 1000)),
    'X-MCP-Subscription-Id': sub.id,
    'webhook-signature': new Webhook(sub.secret).sign(eventId, now, text)
  };
  const res = await fetch(url.href, {
    method: 'POST',
    headers,
    body: text,
    redirect: 'manual',
    signal: AbortSignal.timeout(8000)
  });
  if (res.status >= 300 && res.status < 400) throw Error('redirect_blocked');
  let content = '';
  if (res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > 8192) {
          await reader.cancel().catch(() => {});
          throw Error('response_too_large');
        }
        content += decoder.decode(value, { stream: true });
      }
      content += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  }
  return { status: res.status, content };
}

export class WorkspaceGatewayDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.db = wrapDurableSqlite(ctx.storage);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS v2_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_oauth(id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_subs(id TEXT PRIMARY KEY, dest TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_outbox(id TEXT PRIMARY KEY, sub TEXT NOT NULL, task TEXT NOT NULL, created INTEGER NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, UNIQUE(sub, task));
      CREATE TABLE IF NOT EXISTS v2_tasks(id TEXT PRIMARY KEY, session_id TEXT, status TEXT NOT NULL, claimant TEXT, model TEXT, effort TEXT, payload TEXT NOT NULL, result TEXT, error TEXT, created INTEGER NOT NULL, claimed_at INTEGER, done_at INTEGER, updated INTEGER NOT NULL, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS v2_tasks_status ON v2_tasks(status, created);
      CREATE TABLE IF NOT EXISTS v2_calls(id TEXT PRIMARY KEY, task_id TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, alias TEXT NOT NULL, actual_name TEXT NOT NULL, args TEXT NOT NULL, state TEXT NOT NULL, result TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL, UNIQUE(task_id, request_id));
      CREATE INDEX IF NOT EXISTS v2_calls_task ON v2_calls(task_id, created);
      CREATE TABLE IF NOT EXISTS v2_progress(seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS v2_progress_task ON v2_progress(task_id, seq);
    `);
    for (const col of ['claimed_at INTEGER', 'done_at INTEGER']) {
      try { this.db.exec(`ALTER TABLE v2_tasks ADD COLUMN ${col}`); } catch {}
    }
    this.taskWaiters = new Map();
    this.toolWaiters = new Map();
    this.recentCalls = [];
    this.flushing = false;
    this.lastCleanup = 0;
  }

  // ---- Meta & Crypto helpers ----
  getMeta(key) {
    const row = this.db.prepare('SELECT value FROM v2_meta WHERE key=?').get(key);
    if (!row) return null;
    try { return JSON.parse(row.value); } catch { return row.value; }
  }

  setMeta(key, value) {
    this.db.prepare('INSERT OR REPLACE INTO v2_meta VALUES(?,?)').run(key, JSON.stringify(value));
  }

  resolveOrigin(requestUrl) {
    const explicit = this.env.GATEWAY_ORIGIN?.trim();
    if (explicit) return parseOrigin(explicit);
    const saved = this.getMeta('origin');
    if (saved) return parseOrigin(saved);
    if (!requestUrl) return null;
    const detected = parseOrigin(new URL(requestUrl).origin);
    this.setMeta('origin', detected);
    return detected;
  }

  seal(key, data, aad) {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(Buffer.from(aad, 'utf8'));
    return Buffer.concat([iv, c.update(Buffer.from(JSON.stringify(data), 'utf8')), c.final(), c.getAuthTag()]).toString('base64');
  }

  open(key, encoded, aad) {
    const b = Buffer.from(encoded, 'base64');
    const c = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
    c.setAAD(Buffer.from(aad, 'utf8'));
    c.setAuthTag(b.subarray(-16));
    return JSON.parse(Buffer.concat([c.update(b.subarray(12, -16)), c.final()]).toString('utf8'));
  }

  recordCall(trace) {
    this.recentCalls.unshift({ at: Date.now(), ...trace });
    if (this.recentCalls.length > 60) this.recentCalls.pop();
  }

  // ---- Event-driven waiters inside DO ----
  wakeTask(taskId) {
    const set = this.taskWaiters.get(taskId);
    if (!set) return;
    this.taskWaiters.delete(taskId);
    for (const fn of set) { try { fn(); } catch {} }
  }

  waitTask(taskId, ms, signal) {
    if (ms <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise(resolve => {
      let set = this.taskWaiters.get(taskId);
      if (!set) { set = new Set(); this.taskWaiters.set(taskId, set); }
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        set.delete(done);
        if (!set.size) this.taskWaiters.delete(taskId);
        resolve();
      };
      const timer = setTimeout(done, ms);
      set.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  wakeTool(callId) {
    const set = this.toolWaiters.get(callId);
    if (!set) return;
    this.toolWaiters.delete(callId);
    for (const fn of set) { try { fn(); } catch {} }
  }

  waitTool(callId, ms, signal) {
    if (ms <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise(resolve => {
      let set = this.toolWaiters.get(callId);
      if (!set) { set = new Set(); this.toolWaiters.set(callId, set); }
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        set.delete(done);
        if (!set.size) this.toolWaiters.delete(callId);
        resolve();
      };
      const timer = setTimeout(done, ms);
      set.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  async ensureAlarm(at) {
    try {
      const target = Math.max(Date.now() + 500, at);
      const cur = await this.ctx.storage.getAlarm();
      if (!cur || cur > target) await this.ctx.storage.setAlarm(target);
    } catch {}
  }

  // ---- OAuth Storage ----
  saveOAuth(kind, value, ttlSec = 0) {
    const raw = randomToken();
    const expires = ttlSec ? Date.now() + ttlSec * 1000 : INDEFINITE;
    this.db.prepare('INSERT INTO v2_oauth VALUES(?,?,?,?)').run(sha256(raw), kind, JSON.stringify(value), expires);
    return raw;
  }

  getOAuth(kind, raw) {
    if (typeof raw !== 'string' || !raw) return null;
    const row = this.db.prepare('SELECT payload FROM v2_oauth WHERE id=? AND kind=? AND expires>?').get(sha256(raw), kind, Date.now());
    return row ? JSON.parse(row.payload) : null;
  }

  consumeOAuth(raw) {
    if (typeof raw === 'string' && raw) this.db.prepare('DELETE FROM v2_oauth WHERE id=?').run(sha256(raw));
  }

  // ---- Cleanup & Webhook Outbox ----
  cleanup(force = false) {
    const now = Date.now();
    if (!force && now - this.lastCleanup < 60000) return;
    this.lastCleanup = now;
    this.db.prepare('DELETE FROM v2_oauth WHERE expires<=?').run(now);
    this.db.prepare('DELETE FROM v2_subs WHERE expires<=?').run(now);
    this.db.prepare("DELETE FROM v2_tasks WHERE expires<=? OR (status IN ('done','cancelled') AND updated<=?)").run(now, now - DONE_RETENTION_MS);
    this.db.exec("DELETE FROM v2_calls WHERE task_id NOT IN (SELECT id FROM v2_tasks); DELETE FROM v2_progress WHERE task_id NOT IN (SELECT id FROM v2_tasks); DELETE FROM v2_outbox WHERE sub NOT IN (SELECT id FROM v2_subs) OR task NOT IN (SELECT id FROM v2_tasks WHERE status='ready');");
  }

  enqueueTaskEvent(taskId) {
    const now = Date.now();
    const subs = this.db.prepare('SELECT id FROM v2_subs WHERE expires>?').all(now);
    for (const s of subs) {
      this.db.prepare('INSERT OR IGNORE INTO v2_outbox(id, sub, task, created, due, attempts) VALUES(?,?,?,?,?,0)').run(randomUUID(), s.id, taskId, now, now);
    }
    if (subs.length) {
      this.ctx.waitUntil(this.flushOutbox().catch(() => this.ensureAlarm(Date.now() + 3000)));
    }
    return subs.length;
  }

  async flushOutbox() {
    if (this.flushing) return;
    this.flushing = true;
    try {
      const { eventKey } = resolveSecrets(this.env);
      for (;;) {
        const now = Date.now();
        const row = this.db.prepare(`
          SELECT o.*, s.dest FROM v2_outbox o
          JOIN v2_subs s ON o.sub = s.id
          JOIN v2_tasks t ON t.id = o.task
          WHERE t.status = 'ready' AND t.expires > ? AND s.expires > ? AND o.due <= ?
          ORDER BY o.due LIMIT 1
        `).get(now, now, now);
        if (!row) break;

        const start = Date.now();
        const trace = { at: start, kind: 'deliver', taskId: row.task, attempt: row.attempts + 1 };
        try {
          const sub = this.open(eventKey, row.dest, row.sub);
          const payload = {
            eventId: row.id,
            name: EVENT_NAME,
            timestamp: new Date(row.created).toISOString(),
            data: { taskId: row.task },
            cursor: null
          };
          const res = await deliverWebhook(sub, payload, row.id);
          trace.status = res.status;
          trace.ms = Date.now() - start;
          this.setMeta('last_event', trace);
          if (res.status === 410) {
            this.db.prepare('DELETE FROM v2_subs WHERE id=?').run(row.sub);
            this.db.prepare('DELETE FROM v2_outbox WHERE sub=?').run(row.sub);
          } else if (res.status === 413 || (res.status >= 200 && res.status < 300)) {
            this.db.prepare('DELETE FROM v2_outbox WHERE id=?').run(row.id);
          } else {
            throw Error(`http_${res.status}`);
          }
        } catch (err) {
          trace.error = String(err?.message || 'failed').slice(0, 80);
          trace.ms = Date.now() - start;
          this.setMeta('last_event', trace);
          if (row.attempts >= 5) {
            this.db.prepare('DELETE FROM v2_outbox WHERE id=?').run(row.id);
          } else {
            this.db.prepare('UPDATE v2_outbox SET attempts=attempts+1, due=? WHERE id=?').run(Date.now() + 3000 * (2 ** row.attempts), row.id);
          }
        }
      }
      this.cleanup(false);
      const next = this.db.prepare(`
        SELECT min(o.due) AS due FROM v2_outbox o
        JOIN v2_subs s ON o.sub = s.id
        JOIN v2_tasks t ON t.id = o.task
        WHERE t.status = 'ready' AND t.expires > ? AND s.expires > ?
      `).get(Date.now(), Date.now());
      if (next?.due) await this.ensureAlarm(next.due);
    } finally {
      this.flushing = false;
    }
  }

  // ---- Build MCP Server (7 clean tools + work.ready event) ----
  buildMcpServer(secrets) {
    const server = new McpServer({ name: 'dot-bridge-gateway', version: VERSION });
    const db = this.db;
    const self = this;

    // 1) Events capability: work.ready
    server.server.registerCapabilities({ events: {} });
    server.server.setRequestHandler(z.object({ method: z.literal('events/list'), params: z.object({}).optional() }), async () => ({
      events: [EVENT_DEF]
    }));

    const deliverySchema = z.object({ mode: z.literal('webhook'), url: z.url().max(2048) });
    server.server.setRequestHandler(z.object({
      method: z.literal('events/unsubscribe'),
      params: z.object({ name: z.literal(EVENT_NAME), arguments: z.strictObject({}).optional(), delivery: deliverySchema })
    }), async ({ params }) => {
      const id = sha256(JSON.stringify([params.delivery.url, EVENT_NAME]));
      db.prepare('DELETE FROM v2_subs WHERE id=?').run(id);
      db.prepare('DELETE FROM v2_outbox WHERE sub=?').run(id);
      return {};
    });

    server.server.setRequestHandler(z.object({
      method: z.literal('events/subscribe'),
      params: z.object({
        name: z.literal(EVENT_NAME),
        arguments: z.strictObject({}).optional(),
        ttlMs: z.number().int().positive().nullish(),
        delivery: deliverySchema.extend({ secret: z.string().regex(/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/) })
      })
    }), async ({ params }) => {
      const id = sha256(JSON.stringify([params.delivery.url, EVENT_NAME]));
      const sub = { id, url: params.delivery.url, secret: params.delivery.secret };
      const rawLen = Buffer.from(sub.secret.slice(6), 'base64').length;
      if (rawLen < 24 || rawLen > 64) throw Error('Invalid signing secret');

      const challenge = randomUUID();
      const start = Date.now();
      try {
        const res = await deliverWebhook(sub, { type: 'verification', challenge }, randomUUID());
        const echoed = JSON.parse(res.content)?.challenge;
        self.setMeta('last_event', { at: start, kind: 'verify', status: res.status, ms: Date.now() - start });
        if (res.status < 200 || res.status >= 300 || typeof echoed !== 'string' || !safeEqual(challenge, echoed)) {
          throw Error(`verify_http_${res.status}`);
        }
      } catch (err) {
        self.setMeta('last_event', { at: start, kind: 'verify', error: String(err?.message || 'challenge_failed').slice(0, 80), ms: Date.now() - start });
        const e = Error('Callback verification failed');
        e.code = -32015;
        e.data = { reason: 'challenge_failed' };
        throw e;
      }

      const expires = params.ttlMs ? Date.now() + params.ttlMs : INDEFINITE;
      const sealed = self.seal(secrets.eventKey, sub, id);
      db.transaction(() => {
        // Single-user gateway: replace any older subscription cleanly so re-subscribing never fails.
        db.exec('DELETE FROM v2_subs; DELETE FROM v2_outbox;');
        db.prepare('INSERT INTO v2_subs VALUES(?,?,?,?)').run(id, sealed, Date.now(), expires);
      });
      return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: false };
    });

    const secMeta = { securitySchemes: [{ type: 'oauth2', scopes: ['workspace:read'] }] };
    const threadId = extra => {
      const s = extra?._meta?.['openai/session'];
      return typeof s === 'string' && s.trim() ? sha256(s.trim()) : null;
    };
    const getTask = id => db.prepare('SELECT * FROM v2_tasks WHERE id=? AND expires>?').get(id, Date.now());
    const assertClaimed = (taskId, extra) => {
      const t = getTask(taskId);
      if (!t || t.status !== 'running') throw Error('任务不存在、尚未领取或已结束');
      const tid = threadId(extra);
      if (t.claimant && tid && t.claimant !== tid) throw Error('请在领取该任务的同一对话线程中继续操作');
      return t;
    };
    const formatCall = (c, taskPayload) => {
      const out = { callId: c.id, requestId: c.request_id, toolName: c.alias, state: c.state };
      if (c.state === 'completed' && c.result) {
        const res = JSON.parse(c.result);
        out.result = res.data;
        if (res.catalogChanged) {
          out.catalogChanged = true;
          out.localTools = taskPayload.tools ?? [];
        }
      }
      return out;
    };

    // Tool 1: gateway_status
    server.registerTool('gateway_status', {
      title: 'Gateway Status',
      description: 'Check gateway readiness, active work.ready subscription, and pending/running task counts.',
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: secMeta
    }, async () => {
      const now = Date.now();
      const subs = db.prepare('SELECT count(*) AS n FROM v2_subs WHERE expires>?').get(now).n;
      const ready = db.prepare("SELECT count(*) AS n FROM v2_tasks WHERE status='ready' AND expires>?").get(now).n;
      const running = db.prepare("SELECT count(*) AS n FROM v2_tasks WHERE status='running' AND expires>?").get(now).n;
      return mcpResult({ ok: true, version: VERSION, subscriptions: subs, readyTasks: ready, runningTasks: running, lastEvent: self.getMeta('last_event') });
    });

    const buildExecutionConfig = t => {
      const model = t.model || 'auto';
      const effort = t.effort || null;
      const prev = t.session_id
        ? db.prepare("SELECT model, effort FROM v2_tasks WHERE session_id=? AND id<>? AND status IN ('running','done') AND created<=? ORDER BY created DESC LIMIT 1").get(t.session_id, t.id, t.created)
        : null;
      const configChanged = !!prev && ((prev.model || 'auto') !== model || (prev.effort || null) !== effort);
      const effortSpec = effort ? `reasoning_effort="${effort}"` : '默认推理强度';
      const claimRule = model === 'auto'
        ? '目标模型为 auto：由当前主线程直接处理并调用 complete_task 交付，无需创建子代理，无需额外调用 report_progress。'
        : `【单子代理路由】目标：model="${model}"，${effortSpec}。${configChanged ? `（配置已从 ${prev.model || 'auto'}/${prev.effort || '默认'} 切换，严禁复用旧子代理，须新建零历史子代理并交接 history。）` : ''}
1. 主线程仅作 MCP 代理（负责 claim_task、call_local_tool / get_local_tool_result 与 complete_task），不要用默认模型代答，也无需调用 report_progress 发送回执。
2. 仅创建 1 个全新零历史子代理，原生指定 model="${model}"${effort ? `、reasoning_effort="${effort}"` : ''}，完整传入 prompt、history、clientInstructions、cwdHint 与 localTools；如需操作本机，子代理可一次给出一个或多个精确的 local_agent__* 工具名和参数，主线程通过 call_local_tool 并发执行后将真实结果回传。若账号不支持该模型/强度导致创建失败，请如实通过 complete_task 返回 "DOT_EXEC_BLOCKED|<原始错误>"，勿静默降级。
3. 完成后主线程立即调用 complete_task(taskId, text) 原样交付子代理的最终回答。`;
      return {
        model,
        reasoningEffort: effort,
        configChanged,
        ...(configChanged ? { previousModel: prev.model || 'auto', previousReasoningEffort: prev.effort || null } : {}),
        strategy: model === 'auto' ? 'main_thread' : 'single_zero_history_subagent_with_mcp_proxy',
        claimRule
      };
    };

    // Tool 2: get_pending_tasks
    server.registerTool('get_pending_tasks', {
      title: 'Get Pending Tasks',
      description: 'Fallback only: list unclaimed tasks when taskId is unknown. When work.ready already provides taskId, call claim_task(taskId) directly.',
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: secMeta
    }, async () => {
      const rows = db.prepare("SELECT id, session_id, model, effort, payload, created FROM v2_tasks WHERE status='ready' AND expires>? ORDER BY created ASC LIMIT 20").all(Date.now());
      const tasks = rows.map(r => {
        const p = JSON.parse(r.payload);
        return {
          taskId: r.id,
          sessionId: r.session_id,
          preferredModel: r.model || 'auto',
          reasoningEffort: r.effort || null,
          executionConfig: buildExecutionConfig(r),
          hasLocalTools: Array.isArray(p.tools) && p.tools.length > 0,
          localToolCount: Array.isArray(p.tools) ? p.tools.length : 0,
          createdAt: new Date(r.created).toISOString()
        };
      });
      return mcpResult({
        tasks,
        instruction: 'Call claim_task(taskId) directly (skip get_pending_tasks whenever work.ready already gives taskId).'
      });
    });

    // Tool 3: claim_task
    server.registerTool('claim_task', {
      title: 'Claim Task',
      description: 'Claim a pending task directly using taskId from work.ready and retrieve prompt, history, executionConfig, client instructions, and localTools.',
      inputSchema: z.strictObject({ taskId: z.string().uuid() }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: secMeta
    }, async ({ taskId }, extra) => {
      const tid = threadId(extra);
      const t = db.transaction(() => {
        const row = getTask(taskId);
        if (!row) throw Error('任务不存在或已过期');
        if (row.status === 'done' || row.status === 'cancelled') throw Error(`任务已结束 (${row.status})`);
        if (row.status === 'running') {
          if (row.claimant && tid && row.claimant !== tid) throw Error('该任务已被另一线程领取');
          return row;
        }
        const now = Date.now();
        db.prepare("UPDATE v2_tasks SET status='running', claimant=?, claimed_at=COALESCE(claimed_at, ?), updated=? WHERE id=?").run(tid, now, now, taskId);
        db.prepare('DELETE FROM v2_outbox WHERE task=?').run(taskId);
        return getTask(taskId);
      });
      self.wakeTask(taskId);

      const p = JSON.parse(t.payload);
      const hasTools = Array.isArray(p.tools) && p.tools.length > 0;
      const executionConfig = buildExecutionConfig(t);
      const history = Array.isArray(p.history) ? p.history : [];
      const cwdHint = p.executionContext?.cwdHint ?? null;
      const clientInstructions = Array.isArray(p.executionContext?.clientInstructions) ? p.executionContext.clientInstructions : [];
      const runtimeContext = Array.isArray(p.executionContext?.runtimeContext) ? p.executionContext.runtimeContext : [];
      const { claimRule, ...execConfigCompact } = executionConfig;
      return mcpResult({
        taskId: t.id,
        ...(t.session_id ? { sessionId: t.session_id } : {}),
        preferredModel: t.model || 'auto',
        ...(t.effort ? { reasoningEffort: t.effort } : {}),
        executionConfig: execConfigCompact,
        prompt: p.prompt,
        ...(history.length ? { history } : {}),
        ...(cwdHint ? { cwdHint } : {}),
        ...(clientInstructions.length ? { clientInstructions } : {}),
        ...(runtimeContext.length ? { runtimeContext } : {}),
        ...(hasTools ? { localTools: p.tools } : {}),
        instruction: claimRule + (hasTools
          ? '\n本地工具：由主线程调 call_local_tool（原样 local_agent__* 名称与参数，支持一次并行发起多个调用，勿用云端沙箱替代本机）；默认等待 30s 直接返回，未完再调 get_local_tool_result。最终用 complete_task(taskId, text) 交付。'
          : '\n纯对话：直接结合上下文回答后用 complete_task(taskId, text) 交付。')
      });
    });

    // Tool 4: call_local_tool (built-in 30s wait, supports concurrent calls per task)
    server.registerTool('call_local_tool', {
      title: 'Call Local Tool',
      description: 'Execute a local Agent tool from localTools on the user PC (using its exact local_agent__* name). Supports concurrent calls with distinct requestIds; waits up to 30s and returns the completed result directly, or returns callId for get_local_tool_result.',
      inputSchema: z.strictObject({
        taskId: z.string().uuid(),
        requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
        name: z.string().min(1).max(128),
        args: z.record(z.string(), z.unknown()),
        waitSeconds: z.number().int().min(0).max(35).optional()
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      _meta: secMeta
    }, async ({ taskId, requestId, name, args, waitSeconds }, extra) => {
      const t = assertClaimed(taskId, extra);
      const p = JSON.parse(t.payload);
      const map = p.toolNameMap ?? {};
      const actualName = Object.hasOwn(map, name) ? map[name] : Object.values(map).includes(name) ? name : null;
      if (!actualName) throw Error(`工具 "${name}" 不在本轮 localTools 目录中，请使用 local_agent__ 前缀原样名称`);
      const argsJson = JSON.stringify(args);

      const digest = sha256(JSON.stringify(canonical({ actualName, args })));
      let callRow = db.prepare('SELECT * FROM v2_calls WHERE task_id=? AND request_id=?').get(taskId, requestId);
      if (callRow) {
        if (callRow.digest !== digest) throw Error('同一 requestId 不得更换工具或参数，请使用新的 requestId');
      } else {
        const callId = 'call_' + randomUUID().replaceAll('-', '');
        const now = Date.now();
        db.prepare("INSERT INTO v2_calls(id, task_id, request_id, digest, alias, actual_name, args, state, result, created, updated) VALUES(?,?,?,?,?,?,?,'queued',NULL,?,?)")
          .run(callId, taskId, requestId, digest, name, actualName, argsJson, now, now);
        callRow = db.prepare('SELECT * FROM v2_calls WHERE id=?').get(callId);
        self.wakeTask(taskId);
      }

      const waitMs = Math.min(35, Math.max(0, waitSeconds ?? 30)) * 1000;
      const deadline = Date.now() + waitMs;
      while (callRow.state !== 'completed' && Date.now() < deadline && !extra?.signal?.aborted) {
        await self.waitTool(callRow.id, Math.min(5000, deadline - Date.now()), extra?.signal);
        callRow = db.prepare('SELECT * FROM v2_calls WHERE id=?').get(callRow.id);
        if (!callRow) break;
      }

      const latestTask = getTask(taskId);
      const latestPayload = latestTask ? JSON.parse(latestTask.payload) : p;
      const formatted = formatCall(callRow, latestPayload);
      if (formatted.state !== 'completed') {
        formatted.message = 'Local tool is still running. Call get_local_tool_result(taskId, callId) to continue waiting; do not resubmit the same operation.';
      }
      return mcpResult(formatted);
    });

    // Tool 5: get_local_tool_result
    server.registerTool('get_local_tool_result', {
      title: 'Get Local Tool Result',
      description: 'Wait up to 35s for a previously submitted local tool call (callId) and return its output.',
      inputSchema: z.strictObject({
        taskId: z.string().uuid(),
        callId: z.string().regex(/^call_[a-f0-9]{32}$/),
        waitSeconds: z.number().int().min(0).max(35).optional()
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: secMeta
    }, async ({ taskId, callId, waitSeconds }, extra) => {
      const t = assertClaimed(taskId, extra);
      let callRow = db.prepare('SELECT * FROM v2_calls WHERE id=? AND task_id=?').get(callId, taskId);
      if (!callRow) throw Error('找不到该 callId');

      const waitMs = Math.min(35, Math.max(0, waitSeconds ?? 30)) * 1000;
      const deadline = Date.now() + waitMs;
      while (callRow.state !== 'completed' && Date.now() < deadline && !extra?.signal?.aborted) {
        await self.waitTool(callRow.id, Math.min(5000, deadline - Date.now()), extra?.signal);
        callRow = db.prepare('SELECT * FROM v2_calls WHERE id=? AND task_id=?').get(callId, taskId);
        if (!callRow) break;
      }

      const latestTask = getTask(taskId);
      return mcpResult(formatCall(callRow, JSON.parse((latestTask ?? t).payload)));
    });

    // Tool 6: report_progress
    server.registerTool('report_progress', {
      title: 'Report Progress',
      description: 'Stream a brief public progress update back to the local client while working on a long task.',
      inputSchema: z.strictObject({
        taskId: z.string().uuid(),
        text: z.string().min(1)
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: secMeta
    }, async ({ taskId, text }, extra) => {
      assertClaimed(taskId, extra);
      db.prepare('INSERT INTO v2_progress(task_id, text, created) VALUES(?,?,?)').run(taskId, text, Date.now());
      self.wakeTask(taskId);
      return mcpResult({ received: true });
    });

    // Tool 7: complete_task
    server.registerTool('complete_task', {
      title: 'Complete Task',
      description: 'Deliver the final response for a claimed task back to the local client.',
      inputSchema: z.strictObject({
        taskId: z.string().uuid(),
        text: z.string().min(1)
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: secMeta
    }, async ({ taskId, text }, extra) => {
      const t = getTask(taskId);
      if (!t) throw Error('任务不存在或已过期');
      const tid = threadId(extra);
      if (t.claimant && tid && t.claimant !== tid) throw Error('请在领取该任务的线程中交付');
      if (t.status === 'done') {
        if (t.result === text) return mcpResult({ delivered: true });
        throw Error('该任务已完成并交付');
      }
      if (t.status !== 'running') throw Error('请先调用 claim_task 领取任务');
      const pending = db.prepare("SELECT id FROM v2_calls WHERE task_id=? AND state<>'completed' LIMIT 1").get(taskId);
      if (pending) throw Error(`本地工具调用 (${pending.id}) 尚未回传结果，请先取得结果再交付`);

      const doneAt = Date.now();
      db.prepare("UPDATE v2_tasks SET status='done', result=?, done_at=?, updated=? WHERE id=?").run(text, doneAt, doneAt, taskId);
      self.wakeTask(taskId);
      return mcpResult({ delivered: true });
    });

    return server;
  }

  // ---- HTTP Request Handler ----
  async fetch(request) {
    let secrets;
    try {
      secrets = resolveSecrets(this.env);
    } catch (err) {
      return textResp(err.message, 503);
    }

    const url = new URL(request.url);
    const origin = this.resolveOrigin(request.url);
    const path = url.pathname.length > 1 && url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
    const method = request.method.toUpperCase();
    const reqOrigin = request.headers.get('origin');

    this.cleanup(false);

    // 0) Third-party Reverse Proxy APIs (OpenAI Compatible / OpenAI Responses / Claude Messages) — CORS enabled
    if (isProxyPath(path)) {
      const storedProxy = this.getMeta('proxy_key');
      const verifyProxyKey = raw => {
        const digest = sha256(raw);
        if (safeEqual(digest, secrets.loginHash)) return true;
        if (secrets.envProxyHash && safeEqual(digest, secrets.envProxyHash)) return true;
        if (storedProxy?.hash && safeEqual(digest, storedProxy.hash)) return true;
        return false;
      };
      const defaultModel = this.getMeta('proxy_default_model') || this.env.DEFAULT_MODEL?.trim() || 'auto';
      return handleProxyRequest(request, path, this, verifyProxyKey, defaultModel);
    }

    // Origin guard for OAuth & status console (allow self + official ChatGPT web origins)
    if (reqOrigin && !['https://chatgpt.com', 'https://chat.openai.com', origin].includes(reqOrigin)) {
      return new Response(null, { status: 403 });
    }

    // 1) Health check
    if (path === '/health' && method === 'GET') {
      return jsonResp({ ok: true, version: VERSION, mode: 'single-user-cf-worker' });
    }

    // 2) OAuth 2.1 Discovery
    if (path === '/.well-known/oauth-authorization-server' && method === 'GET') {
      return jsonResp({
        issuer: origin,
        authorization_response_iss_parameter_supported: true,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        scopes_supported: SCOPES,
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        code_challenge_methods_supported: ['S256']
      });
    }
    if ((path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp') && method === 'GET') {
      return jsonResp({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        scopes_supported: SCOPES
      });
    }

    // 3) OAuth Dynamic Client Registration
    if (path === '/register' && method === 'POST') {
      const b = await request.json().catch(() => null);
      const authMethod = b?.token_endpoint_auth_method ?? 'client_secret_basic';
      const redirects = b?.redirect_uris;
      if (!Array.isArray(redirects) || redirects.length < 1 || redirects.length > 8 || !redirects.every(officialRedirect)) {
        return jsonResp({ error: 'invalid_redirect_uri' }, 400);
      }
      if (!['none', 'client_secret_post', 'client_secret_basic'].includes(authMethod)) {
        return jsonResp({ error: 'invalid_client_metadata' }, 400);
      }
      const secret = authMethod === 'none' ? undefined : randomToken();
      const client_id = this.saveOAuth('client', { secret: secret ? sha256(secret) : null, redirects }, 0);
      return jsonResp({
        client_id,
        client_secret: secret,
        client_secret_expires_at: secret ? 0 : undefined,
        redirect_uris: redirects,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: authMethod
      }, 201);
    }

    // 4) OAuth Authorize (GET form + POST verify single ACCESS_KEY)
    if (path === '/authorize' && method === 'GET') {
      const q = Object.fromEntries(url.searchParams.entries());
      const client = this.getOAuth('client', q.client_id);
      if (!client) return jsonResp({ error: 'invalid_client' }, 400);
      if (!officialRedirect(q.redirect_uri) || !(client.redirects ?? [OFFICIAL_REDIRECT]).includes(q.redirect_uri)) {
        return jsonResp({ error: 'invalid_request' }, 400);
      }
      const failRedirect = err => {
        const u = new URL(q.redirect_uri);
        u.searchParams.set('iss', origin);
        if (q.state !== undefined) u.searchParams.set('state', q.state);
        u.searchParams.set('error', err);
        return Response.redirect(u.href, 303);
      };
      if (typeof q.state !== 'string' || q.state.length > 2048) return failRedirect('invalid_request');
      if (q.response_type !== 'code') return failRedirect('unsupported_response_type');
      if (q.code_challenge_method !== 'S256' || !/^[-_a-zA-Z0-9]{43}$/.test(q.code_challenge ?? '')) return failRedirect('invalid_request');
      const resource = q.resource ?? `${origin}/mcp`;
      if (resource !== `${origin}/mcp`) return failRedirect('invalid_target');
      const requested = String(q.scope || 'workspace:read').split(' ');
      const scope = SCOPES.filter(s => requested.includes(s)).join(' ') || 'workspace:read';
      const nonce = this.saveOAuth('consent', {
        client: q.client_id,
        redirect: q.redirect_uri,
        state: q.state,
        challenge: q.code_challenge,
        resource,
        scope
      }, 300);
      const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Dot Bridge 授权</title><style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;margin:0;padding:20px}form{background:#1e293b;border:1px solid #334155;border-radius:14px;padding:28px;max-width:380px;width:100%}h1{margin:0 0 8px;font-size:20px}p{margin:0 0 18px;color:#94a3b8;font-size:13.5px;line-height:1.5}input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:9px;border:1px solid #475569;background:#0f172a;color:#f8fafc;font-size:14px;margin-bottom:14px}button{width:100%;padding:10px;border-radius:9px;border:0;background:#4f46e5;color:#fff;font-size:14px;font-weight:600;cursor:pointer}</style></head><body><form method="post" action="/authorize"><h1>连接 ChatGPT Dot</h1><p>请输入你在 Cloudflare 设置的访问密钥（ACCESS_KEY），授权后即可直接使用，无需额外后台启用步骤。</p><input type="hidden" name="nonce" value="${nonce}"><input type="password" name="password" placeholder="输入 ACCESS_KEY" autocomplete="off" required autofocus><button>确认授权</button></form></body></html>`;
      return new Response(html, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'same-origin',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"
        }
      });
    }

    if (path === '/authorize' && method === 'POST') {
      if (reqOrigin !== origin) return textResp('授权页面来源不匹配，请关闭后从 ChatGPT 重新点击 Connect。', 403);
      const bodyText = await request.text();
      const params = new URLSearchParams(bodyText);
      const nonce = params.get('nonce') ?? '';
      const pass = (params.get('password') ?? '').trim();
      const q = this.getOAuth('consent', nonce);
      if (!q) return textResp('本次授权已过期或已使用，请回到 ChatGPT 重新点击 Connect。', 403);
      if (!pass || !safeEqual(sha256(pass), secrets.loginHash)) {
        return textResp('ACCESS_KEY 不正确，请关闭此窗口重试。', 403);
      }
      this.consumeOAuth(nonce);
      const code = this.saveOAuth('code', q, 90);
      const u = new URL(q.redirect);
      u.searchParams.set('iss', origin);
      u.searchParams.set('state', q.state);
      u.searchParams.set('code', code);
      return Response.redirect(u.href, 303);
    }

    // 5) OAuth Token Exchange & Refresh
    if (path === '/token' && method === 'POST') {
      const form = new URLSearchParams(await request.text());
      let client = form.get('client_id') ?? '';
      let clientSecret = form.get('client_secret') ?? '';
      const authHdr = request.headers.get('authorization') ?? '';
      if (authHdr.startsWith('Basic ')) {
        const decoded = Buffer.from(authHdr.slice(6), 'base64').toString('utf8');
        const sepIdx = decoded.indexOf(':');
        if (sepIdx >= 0) { client = decoded.slice(0, sepIdx); clientSecret = decoded.slice(sepIdx + 1); }
      }
      const c = this.getOAuth('client', client);
      if (!c || (c.secret && !safeEqual(c.secret, sha256(clientSecret)))) {
        return jsonResp({ error: 'invalid_client' }, 401);
      }
      const grantType = form.get('grant_type');
      const isRefresh = grantType === 'refresh_token';
      const rawToken = isRefresh ? (form.get('refresh_token') ?? '') : (form.get('code') ?? '');
      const q = this.getOAuth(isRefresh ? 'refresh' : 'code', rawToken);
      const reqResource = form.get('resource');
      if (
        !q ||
        q.client !== client ||
        (reqResource && reqResource !== q.resource) ||
        (!isRefresh && (
          grantType !== 'authorization_code' ||
          form.get('redirect_uri') !== q.redirect ||
          !form.get('code_verifier') ||
          createHash('sha256').update(form.get('code_verifier')).digest('base64url') !== q.challenge
        ))
      ) {
        return jsonResp({ error: 'invalid_grant' }, 400);
      }
      this.consumeOAuth(rawToken);
      const grant = { client, scope: q.scope, resource: q.resource };
      return jsonResp({
        access_token: this.saveOAuth('access', grant, 0),
        token_type: 'Bearer',
        refresh_token: this.saveOAuth('refresh', grant, 0),
        scope: q.scope
      });
    }

    // 6) MCP Endpoint (/mcp) — OAuth Bearer protected
    if (path === '/mcp') {
      if (method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
      const bearer = /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
      const grant = bearer ? this.getOAuth('access', bearer) : null;
      if (!grant || grant.resource !== `${origin}/mcp`) {
        const challenge = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="workspace:read workspace:write"`;
        return new Response(null, { status: 401, headers: { 'WWW-Authenticate': challenge } });
      }
      return handleMcpRequest(request, this.buildMcpServer(secrets), {
        version: VERSION,
        onTrace: t => this.recordCall(t)
      });
    }

    // 7) Local Magpie Bridge HTTP API (/api/*) — Single ACCESS_KEY Bearer protected
    if (path.startsWith('/api/')) {
      const bearer = /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
      if (!bearer || !safeEqual(sha256(bearer), secrets.loginHash)) {
        return jsonResp({ error: 'ACCESS_KEY 无效' }, 401);
      }

      // GET /api/ping
      if (path === '/api/ping' && method === 'GET') {
        const now = Date.now();
        const subscriptions = this.db.prepare('SELECT count(*) AS n FROM v2_subs WHERE expires>?').get(now).n;
        const oauthGrants = this.db.prepare("SELECT count(*) AS n FROM v2_oauth WHERE kind='access' AND expires>?").get(now).n;
        const pending = this.db.prepare("SELECT count(*) AS n FROM v2_tasks WHERE status IN ('ready','running') AND expires>?").get(now).n;
        return jsonResp({ ok: true, version: VERSION, subscriptions, hasOAuth: oauthGrants > 0, pending, lastEvent: this.getMeta('last_event') });
      }

      // POST /api/tasks — create task and push work.ready (no artificial prompt/history length limits)
      if (path === '/api/tasks' && method === 'POST') {
        const body = await request.json().catch(() => null);
        if (!body || typeof body.prompt !== 'string' || !body.prompt.trim()) {
          return jsonResp({ error: 'prompt 不能为空' }, 400);
        }
        const taskId = typeof body.taskId === 'string' && /^[a-f0-9-]{36}$/i.test(body.taskId) ? body.taskId : randomUUID();
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.slice(0, 128) : null;
        const model = typeof body.model === 'string' ? body.model.slice(0, 64) : 'auto';
        const effort = typeof body.reasoningEffort === 'string' ? body.reasoningEffort.slice(0, 32) : null;
        const payload = JSON.stringify({
          prompt: body.prompt,
          history: Array.isArray(body.history) ? body.history : [],
          tools: Array.isArray(body.tools) ? body.tools : [],
          toolNameMap: body.toolNameMap && typeof body.toolNameMap === 'object' ? body.toolNameMap : {},
          executionContext: body.executionContext && typeof body.executionContext === 'object' ? body.executionContext : {}
        });

        const now = Date.now();
        this.db.prepare("INSERT OR REPLACE INTO v2_tasks(id, session_id, status, claimant, model, effort, payload, result, error, created, updated, expires) VALUES(?,?,'ready',NULL,?,?,?,NULL,NULL,?,?,?)")
          .run(taskId, sessionId, model, effort, payload, now, now, now + TASK_TTL_MS);
        const subscriptions = this.enqueueTaskEvent(taskId);
        return jsonResp({ taskId, status: 'ready', subscriptions }, 201);
      }

      // GET /api/tasks/:id/poll?cursor=0&wait=25000
      const pollMatch = /^\/api\/tasks\/([a-f0-9-]{36})\/poll$/i.exec(path);
      if (pollMatch && method === 'GET') {
        const taskId = pollMatch[1];
        const cursor = Math.max(0, Number(url.searchParams.get('cursor') ?? 0) || 0);
        const waitMs = Math.min(25000, Math.max(0, Number(url.searchParams.get('wait') ?? 25000) || 0));
        const multi = url.searchParams.get('multi') === '1';
        const deadline = Date.now() + waitMs;

        const inspect = (claimQueued = true) => {
          const t = this.db.prepare('SELECT status, result, error FROM v2_tasks WHERE id=? AND expires>?').get(taskId, Date.now());
          if (!t) return { type: 'cancelled', reason: 'not_found' };

          const progress = this.db.prepare('SELECT seq, text, created FROM v2_progress WHERE task_id=? AND seq>? ORDER BY seq ASC LIMIT 50').all(taskId, cursor);
          const nextCursor = progress.length ? progress.at(-1).seq : cursor;

          const limit = multi ? 16 : 1;
          const queuedList = this.db.prepare(`SELECT id, actual_name, args FROM v2_calls WHERE task_id=? AND state='queued' ORDER BY created ASC LIMIT ${limit}`).all(taskId);
          if (queuedList.length) {
            if (!claimQueued) return { type: 'queued_pending' };
            const now = Date.now();
            const toolCalls = [];
            for (const q of queuedList) {
              const upd = this.db.prepare("UPDATE v2_calls SET state='issued', updated=? WHERE id=? AND state='queued'").run(now, q.id);
              if (upd.changes > 0) toolCalls.push({ id: q.id, name: q.actual_name, arguments: q.args });
            }
            if (toolCalls.length) {
              return {
                type: 'tool_call',
                status: t.status,
                nextCursor,
                progress,
                toolCall: toolCalls[0],
                ...(multi ? { toolCalls } : {})
              };
            }
          }
          if (progress.length) return { type: 'progress', status: t.status, nextCursor, progress };
          if (t.status === 'done') return { type: 'done', status: 'done', nextCursor, result: t.result ?? '' };
          if (t.status === 'cancelled') return { type: 'cancelled', status: 'cancelled', nextCursor, reason: t.error ?? 'cancelled' };
          return null;
        };

        let event = inspect(!multi);
        while (!event && Date.now() < deadline && !request.signal?.aborted) {
          await this.waitTask(taskId, Math.min(5000, deadline - Date.now()), request.signal);
          event = inspect(!multi);
        }
        if (event?.type === 'queued_pending') {
          const coalesceMs = Math.min(120, Math.max(0, deadline - Date.now()));
          if (coalesceMs > 0 && !request.signal?.aborted) {
            await new Promise(r => setTimeout(r, coalesceMs));
          }
          event = inspect(true);
        }
        if (event) return jsonResp(event);
        const cur = this.db.prepare('SELECT status FROM v2_tasks WHERE id=?').get(taskId);
        return jsonResp({ type: 'wait', status: cur?.status ?? 'cancelled', nextCursor: cursor });
      }

      // POST /api/tasks/:id/tool-result (supports single callId or batch results[])
      const resMatch = /^\/api\/tasks\/([a-f0-9-]{36})\/tool-result$/i.exec(path);
      if (resMatch && method === 'POST') {
        const taskId = resMatch[1];
        const body = await request.json().catch(() => null);
        const items = Array.isArray(body?.results)
          ? body.results.filter(r => r && typeof r.callId === 'string')
          : (body && typeof body.callId === 'string' ? [{ callId: body.callId, content: body.content }] : []);
        if (!items.length) return jsonResp({ error: '缺少 callId' }, 400);
        const t = this.db.prepare('SELECT * FROM v2_tasks WHERE id=? AND expires>?').get(taskId, Date.now());
        if (!t) return jsonResp({ error: '任务不存在' }, 404);

        let catalogChanged = false;
        if (Array.isArray(body.tools) && body.toolNameMap) {
          const p = JSON.parse(t.payload);
          const oldSig = sha256(JSON.stringify(p.tools ?? []));
          const newSig = sha256(JSON.stringify(body.tools));
          if (oldSig !== newSig) {
            catalogChanged = true;
            p.tools = body.tools;
            p.toolNameMap = body.toolNameMap;
            if (body.executionContext) p.executionContext = body.executionContext;
            this.db.prepare('UPDATE v2_tasks SET payload=?, updated=? WHERE id=?').run(JSON.stringify(p), Date.now(), taskId);
          }
        }

        let matched = 0;
        const now = Date.now();
        for (const item of items) {
          const call = this.db.prepare('SELECT id FROM v2_calls WHERE id=? AND task_id=?').get(item.callId, taskId);
          if (!call) continue;
          const raw = typeof item.content === 'string' ? item.content : JSON.stringify(item.content ?? '');
          const data = { text: raw };
          this.db.prepare("UPDATE v2_calls SET state='completed', result=?, updated=? WHERE id=?").run(JSON.stringify({ data, catalogChanged }), now, call.id);
          this.wakeTool(call.id);
          matched++;
        }
        if (!matched) return jsonResp({ error: 'callId 不属于此任务' }, 404);
        return jsonResp({ ok: true, count: matched });
      }

      // POST /api/tasks/:id/cancel
      const cancelMatch = /^\/api\/tasks\/([a-f0-9-]{36})\/cancel$/i.exec(path);
      if (cancelMatch && method === 'POST') {
        const taskId = cancelMatch[1];
        this.db.prepare("UPDATE v2_tasks SET status='cancelled', error='client_cancelled', updated=? WHERE id=? AND status IN ('ready','running')").run(Date.now(), taskId);
        this.db.prepare('DELETE FROM v2_outbox WHERE task=?').run(taskId);
        this.wakeTask(taskId);
        return jsonResp({ ok: true });
      }

      // POST /api/tasks/:id/nudge
      const nudgeMatch = /^\/api\/tasks\/([a-f0-9-]{36})\/nudge$/i.exec(path);
      if (nudgeMatch && method === 'POST') {
        const taskId = nudgeMatch[1];
        const t = this.db.prepare("SELECT status FROM v2_tasks WHERE id=? AND expires>?").get(taskId, Date.now());
        if (!t) return jsonResp({ error: '任务不存在' }, 404);
        const subscriptions = t.status === 'ready' ? this.enqueueTaskEvent(taskId) : 0;
        return jsonResp({ ok: true, status: t.status, subscriptions });
      }

      return jsonResp({ error: 'Not found' }, 404);
    }

    // 8) Minimal Single-User Status Console (/, /admin, /status, /console/*)
    if ((path === '/' || path === '/admin' || path === '/status') && method === 'GET') {
      return new Response(statusHtml, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"
        }
      });
    }

    if (path.startsWith('/console/')) {
      const cookieName = origin.startsWith('https://') ? COOKIE_NAME : 'dotbridge';
      const cookieRe = new RegExp(`(?:^|;\\s*)${cookieName}=([A-Za-z0-9_-]{32,128})(?:;|$)`);
      const cookieVal = request.headers.get('cookie')?.match(cookieRe)?.[1] ?? '';
      const authed = () => !!this.getOAuth('admin_session', cookieVal);

      if (path === '/console/login' && method === 'POST') {
        if (reqOrigin !== origin) return new Response(null, { status: 403 });
        const b = await request.json().catch(() => null);
        const pass = typeof b?.password === 'string' ? b.password.trim() : '';
        if (!pass || !safeEqual(sha256(pass), secrets.loginHash)) return jsonResp({ error: 'ACCESS_KEY 不正确' }, 403);
        const sid = this.saveOAuth('admin_session', { ok: true }, 7 * 86400);
        const secureFlag = origin.startsWith('https://') ? '; Secure' : '';
        return new Response(null, {
          status: 204,
          headers: { 'Set-Cookie': `${cookieName}=${sid}; Path=/; HttpOnly; SameSite=Strict${secureFlag}; Max-Age=${7 * 86400}` }
        });
      }

      if (path === '/console/logout' && method === 'POST') {
        this.consumeOAuth(cookieVal);
        const secureFlag = origin.startsWith('https://') ? '; Secure' : '';
        return new Response(null, {
          status: 204,
          headers: { 'Set-Cookie': `${cookieName}=; Path=/; HttpOnly; SameSite=Strict${secureFlag}; Max-Age=0` }
        });
      }

      if (!authed()) return new Response(null, { status: 401 });
      if (method !== 'GET' && reqOrigin !== origin) return new Response(null, { status: 403 });

      if (path === '/console/status' && method === 'GET') {
        const now = Date.now();
        const oauthAccess = this.db.prepare("SELECT count(*) AS n FROM v2_oauth WHERE kind='access' AND expires>?").get(now).n;
        const subs = this.db.prepare('SELECT id, created, expires FROM v2_subs WHERE expires>?').all(now);
        const tasks = this.db.prepare('SELECT id, session_id, status, model, effort, created, claimed_at, done_at, updated FROM v2_tasks WHERE expires>? ORDER BY created DESC LIMIT 30').all(now);
        const storedProxy = this.getMeta('proxy_key');
        return jsonResp({
          version: VERSION,
          origin,
          mcpUrl: `${origin}/mcp`,
          oauthAccess,
          subscriptions: subs,
          tasks,
          lastEvent: this.getMeta('last_event'),
          recentCalls: this.recentCalls,
          proxyKeyHint: storedProxy?.hint ?? (secrets.envProxyHash ? '已通过环境变量配置' : null),
          proxyDefaultModel: this.getMeta('proxy_default_model') || this.env.DEFAULT_MODEL?.trim() || 'auto'
        });
      }

      if (path === '/console/proxy-key' && method === 'POST') {
        const b = await request.json().catch(() => ({}));
        const custom = typeof b?.key === 'string' ? b.key.trim() : '';
        if (custom && (custom.length < 8 || custom.length > 128 || /\s/.test(custom))) {
          return jsonResp({ error: '自定义密钥长度需为 8–128 位且不含空格' }, 400);
        }
        const key = custom || ('sk-dot-' + randomBytes(24).toString('base64url'));
        const hint = key.slice(0, 7) + '…' + key.slice(-4);
        this.setMeta('proxy_key', { hash: sha256(key), hint, created: Date.now() });
        return jsonResp({ key, hint }, 201);
      }

      if (path === '/console/proxy-key' && method === 'DELETE') {
        this.db.prepare("DELETE FROM v2_meta WHERE key='proxy_key'").run();
        return new Response(null, { status: 204 });
      }

      if (path === '/console/proxy-model' && method === 'POST') {
        const b = await request.json().catch(() => ({}));
        const model = typeof b?.model === 'string' ? b.model.trim().slice(0, 64) : 'auto';
        this.setMeta('proxy_default_model', model || 'auto');
        return new Response(null, { status: 204 });
      }

      if (path === '/console/clear-tasks' && method === 'POST') {
        const rows = this.db.prepare("SELECT id FROM v2_tasks WHERE status IN ('ready','running')").all();
        this.db.exec("UPDATE v2_tasks SET status='cancelled', error='cleared_by_owner', updated=unixepoch()*1000 WHERE status IN ('ready','running'); DELETE FROM v2_outbox;");
        for (const r of rows) this.wakeTask(r.id);
        return new Response(null, { status: 204 });
      }

      if (path === '/console/reset-dot' && method === 'POST') {
        this.db.exec("DELETE FROM v2_subs; DELETE FROM v2_outbox; DELETE FROM v2_oauth WHERE kind IN ('code','access','refresh');");
        return new Response(null, { status: 204 });
      }

      return new Response(null, { status: 404 });
    }

    return new Response('Not Found', { status: 404 });
  }

  async alarm() {
    this.cleanup(true);
    await this.flushOutbox();
  }
}

export default {
  async fetch(request, env) {
    const stub = env.GATEWAY.get(env.GATEWAY.idFromName('singleton'));
    return stub.fetch(request);
  }
};
