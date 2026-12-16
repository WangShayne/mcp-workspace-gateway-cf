import { JSONRPCNotificationSchema, JSONRPCRequestSchema, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';

const MODERN_VERSION = '2026-07-28';
const SUPPORTED_VERSIONS = [MODERN_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS];
const KNOWN_METHODS = new Set([
  'server/discover', 'initialize', 'notifications/initialized', 'ping',
  'tools/list', 'tools/call', 'events/list', 'events/subscribe', 'events/unsubscribe',
  'resources/list', 'prompts/list'
]);

const safeVersion = v => (v === undefined ? '-' : typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : 'invalid');

function normalizeTool(tool) {
  const { name, title, description, annotations, inputSchema } = tool;
  const schema = {
    type: 'object',
    properties: { ...(inputSchema?.properties ?? {}) },
    additionalProperties: false
  };
  if (inputSchema?.required?.length) schema.required = inputSchema.required;
  const out = { name, title: title ?? name, description, inputSchema: schema, annotations };
  if (tool._meta?.securitySchemes) out.securitySchemes = tool._meta.securitySchemes;
  if (tool._meta) out._meta = tool._meta;
  return out;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

export async function handleMcpRequest(request, server, { version: serverVersion = '2.0.0', onTrace } = {}) {
  const start = Date.now();
  let body;
  try {
    const raw = await request.text();
    if (raw.length > 1024 * 1024) return new Response('Payload Too Large', { status: 413 });
    body = raw ? JSON.parse(raw) : null;
  } catch {
    onTrace?.({ method: 'parse_error', status: 400, error: 'json_parse', ms: Date.now() - start });
    return jsonResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  }

  const method = body?.method;
  const metaVersion = body?.params?._meta?.['io.modelcontextprotocol/protocolVersion'];
  const headerVersion = request.headers.get('mcp-protocol-version') ?? undefined;
  const requestedVersion = metaVersion ?? headerVersion;
  const modern = method !== 'initialize' && (method === 'server/discover' || metaVersion !== undefined || headerVersion === MODERN_VERSION);

  const trace = {
    method: KNOWN_METHODS.has(method) ? method : 'other',
    tool: method === 'tools/call' ? String(body?.params?.name ?? 'unknown').slice(0, 64) : undefined,
    mode: modern ? 'modern' : 'legacy',
    version: safeVersion(requestedVersion)
  };

  const finish = (response, errorCode) => {
    if (errorCode && !trace.error) trace.error = errorCode;
    trace.status = response.status;
    trace.ms = Date.now() - start;
    onTrace?.(trace);
    return response;
  };

  const rpcError = (status, code, message, data) => {
    const id = typeof body?.id === 'string' || typeof body?.id === 'number' ? body.id : null;
    return finish(jsonResponse({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } }, status), code);
  };

  const observe = msg => {
    if (msg.error) trace.error = Number.isInteger(msg.error.code) ? msg.error.code : 'rpc_error';
    if (msg.result?.isError) trace.error = 'tool_error';
    if (method === 'tools/list' && Array.isArray(msg.result?.tools)) {
      msg.result.tools = msg.result.tools.map(normalizeTool);
      trace.count = msg.result.tools.length;
    }
    if (method === 'events/list' && Array.isArray(msg.result?.events)) {
      trace.count = msg.result.events.length;
    }
  };

  if (Array.isArray(body)) return rpcError(400, -32600, 'Batch requests are not supported');
  if (!body || body.jsonrpc !== '2.0' || typeof method !== 'string') return rpcError(400, -32600, 'Invalid Request');
  if (body.id === null) return rpcError(400, -32600, 'Invalid Request');

  if (modern) {
    const mirror = request.headers.get('mcp-method') ?? undefined;
    const mcpName = request.headers.get('mcp-name') ?? undefined;
    if (
      (headerVersion !== undefined && metaVersion !== undefined && headerVersion !== metaVersion) ||
      (mirror !== undefined && mirror !== method) ||
      (mcpName !== undefined && mcpName !== (body.params?.name ?? body.params?.uri))
    ) {
      return rpcError(400, -32020, 'Header mismatch');
    }
    if (requestedVersion !== undefined && requestedVersion !== MODERN_VERSION) {
      return rpcError(400, -32022, 'Unsupported protocol version', { supported: SUPPORTED_VERSIONS, requested: safeVersion(requestedVersion) });
    }
    const parsed = JSONRPCRequestSchema.safeParse(body);
    if (!parsed.success) return rpcError(400, -32600, 'Invalid Request');

    if (method === 'server/discover') {
      const caps = server.server.getCapabilities();
      const msg = {
        jsonrpc: '2.0',
        id: body.id,
        result: {
          supportedVersions: [MODERN_VERSION],
          capabilities: { tools: {}, ...(caps.events ? { events: {} } : {}) },
          _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'dot-bridge-gateway', version: serverVersion } },
          resultType: 'complete'
        }
      };
      return finish(jsonResponse(msg, 200));
    }

    return dispatchThroughMcp(server, parsed.data, request.signal, msg => {
      observe(msg);
      if (msg.result) msg.result = { ...msg.result, resultType: 'complete' };
      return finish(jsonResponse(msg, 200));
    });
  }

  // Legacy MCP Streamable HTTP (JSON response mode)
  if (headerVersion && !SUPPORTED_VERSIONS.includes(headerVersion)) {
    return rpcError(400, -32000, 'Unsupported protocol version', { supported: SUPPORTED_VERSIONS, requested: safeVersion(headerVersion) });
  }
  if (body.id === undefined) {
    const notif = JSONRPCNotificationSchema.safeParse(body);
    if (!notif.success) return rpcError(400, -32600, 'Invalid Request');
    const channel = { async start() {}, async close() { this.onclose?.(); }, async send() {} };
    await server.connect(channel);
    channel.onmessage(notif.data);
    void server.close();
    return finish(new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store' } }));
  }

  const parsed = JSONRPCRequestSchema.safeParse(body);
  if (!parsed.success) return rpcError(400, -32600, 'Invalid Request');

  return dispatchThroughMcp(server, parsed.data, request.signal, msg => {
    observe(msg);
    return finish(jsonResponse(msg, 200));
  });
}

function dispatchThroughMcp(server, rpcMessage, signal, buildResponse) {
  return new Promise(async resolve => {
    let settled = false;
    const done = response => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      void server.close();
      resolve(response);
    };
    const onAbort = () => done(new Response(null, { status: 499 }));
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });

    const channel = {
      async start() {},
      async close() { this.onclose?.(); },
      async send(message) {
        if (message.id !== rpcMessage.id) return;
        done(buildResponse(message));
      }
    };
    try {
      await server.connect(channel);
      channel.onmessage(rpcMessage);
    } catch (err) {
      done(jsonResponse({ jsonrpc: '2.0', id: rpcMessage.id, error: { code: -32603, message: err?.message || 'Internal error' } }, 500));
    }
  });
}
