// Lightweight Express-compatible adapter over Cloudflare Workers Web Request/Response.

const STATUS_TEXT = {
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  302: 'Found',
  303: 'See Other',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  413: 'Payload Too Large',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable'
};

const NULL_BODY_STATUS = new Set([204, 205, 304]);

const MIME_MAP = {
  html: 'text/html; charset=utf-8',
  text: 'text/plain; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8'
};

function normalizePath(p) {
  if (!p || p === '/') return '/';
  return p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p;
}

function compileRoute(pattern) {
  const norm = normalizePath(pattern);
  const names = [];
  const regexStr = norm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_, name) => {
    names.push(name);
    return '([^/]+)';
  });
  return { pattern: norm, regex: new RegExp(`^${regexStr}$`), names };
}

function matchPrefix(pathname, prefix) {
  const p = normalizePath(pathname);
  const base = normalizePath(prefix);
  if (base === '/') return true;
  return p === base || p.startsWith(base + '/');
}

function formatCookie(name, value, opts = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(opts.maxAge / 1000)}`);
  if (opts.path) parts.push(`Path=${opts.path}`);
  if (opts.expires instanceof Date) parts.push(`Expires=${opts.expires.toUTCString()}`);
  if (opts.httpOnly) parts.push('HttpOnly');
  if (opts.secure) parts.push('Secure');
  if (opts.sameSite) {
    const s = String(opts.sameSite);
    parts.push(`SameSite=${s[0].toUpperCase() + s.slice(1).toLowerCase()}`);
  }
  return parts.join('; ');
}

export function createWebRouter({ defaultHeaders = {} } = {}) {
  const layers = [];

  function add(method, pathArg, handlers) {
    const flat = handlers.flat(Infinity).filter(Boolean);
    const paths = pathArg === null ? [null] : Array.isArray(pathArg) ? pathArg : [pathArg];
    for (const p of paths) {
      const compiled = method === 'USE' ? null : compileRoute(p);
      for (const fn of flat) {
        layers.push({ method, prefix: method === 'USE' ? p : null, compiled, fn, isError: fn.length === 4 });
      }
    }
  }

  const app = {
    disable() { return app; },
    use(first, ...rest) {
      if (typeof first === 'string' || Array.isArray(first)) add('USE', first, rest);
      else add('USE', null, [first, ...rest]);
      return app;
    },
    get(path, ...handlers) { add('GET', path, handlers); return app; },
    post(path, ...handlers) { add('POST', path, handlers); return app; },
    put(path, ...handlers) { add('PUT', path, handlers); return app; },
    patch(path, ...handlers) { add('PATCH', path, handlers); return app; },
    delete(path, ...handlers) { add('DELETE', path, handlers); return app; },
    all(path, ...handlers) { add('ALL', path, handlers); return app; },

    async fetch(webRequest) {
      const url = new URL(webRequest.url);
      const headersObj = {};
      webRequest.headers.forEach((v, k) => { headersObj[k.toLowerCase()] = v; });

      const query = {};
      for (const [k, v] of url.searchParams.entries()) {
        if (!Object.hasOwn(query, k)) query[k] = v;
      }

      const req = {
        _webRequest: webRequest,
        method: webRequest.method.toUpperCase(),
        path: url.pathname,
        url: url.pathname + url.search,
        hostname: url.hostname,
        headers: headersObj,
        query,
        params: {},
        body: undefined,
        route: { path: url.pathname },
        signal: webRequest.signal,
        get(name) { return headersObj[String(name).toLowerCase()]; }
      };

      const respHeaders = new Headers(defaultHeaders);
      const finishListeners = [];
      const closeListeners = [];
      let resolveResponse;
      const responsePromise = new Promise(resolve => { resolveResponse = resolve; });
      let finalized = false;
      let closed = false;

      function emitClose() {
        if (closed) return;
        closed = true;
        res.destroyed = !res.writableFinished;
        for (const fn of closeListeners.splice(0)) {
          try { fn(); } catch {}
        }
      }

      function finalize(body) {
        if (finalized) return res;
        finalized = true;
        res.headersSent = true;
        res.writableEnded = true;
        res.writableFinished = true;
        const status = res.statusCode;
        const payload = NULL_BODY_STATUS.has(status) || req.method === 'HEAD' ? null : body;
        const response = new Response(payload, { status, headers: respHeaders });
        for (const fn of finishListeners.splice(0)) {
          try { fn(); } catch {}
        }
        resolveResponse(response);
        queueMicrotask(emitClose);
        return res;
      }

      const onAbort = () => {
        if (!finalized) {
          emitClose();
          finalized = true;
          resolveResponse(new Response(null, { status: 499 }));
        }
      };
      webRequest.signal?.addEventListener('abort', onAbort, { once: true });

      const res = {
        statusCode: 200,
        locals: {},
        headersSent: false,
        writableEnded: false,
        writableFinished: false,
        destroyed: false,
        status(code) { res.statusCode = code; return res; },
        set(name, value) {
          if (typeof name === 'object' && name !== null) {
            for (const [k, v] of Object.entries(name)) {
              if (v !== undefined) respHeaders.set(k, String(v));
            }
          } else if (value !== undefined) {
            respHeaders.set(name, String(value));
          }
          return res;
        },
        header(name, value) { return res.set(name, value); },
        type(t) {
          respHeaders.set('Content-Type', MIME_MAP[t] ?? t);
          return res;
        },
        cookie(name, value, opts = {}) {
          respHeaders.append('Set-Cookie', formatCookie(name, value, opts));
          return res;
        },
        clearCookie(name, opts = {}) {
          respHeaders.append('Set-Cookie', formatCookie(name, '', {
            ...opts,
            expires: new Date(0),
            maxAge: 0
          }));
          return res;
        },
        redirect(a, b) {
          const code = typeof a === 'number' ? a : 302;
          const location = typeof a === 'number' ? b : a;
          res.statusCode = code;
          respHeaders.set('Location', location);
          return finalize(null);
        },
        json(data) {
          if (!respHeaders.has('Content-Type')) respHeaders.set('Content-Type', 'application/json; charset=utf-8');
          return finalize(JSON.stringify(data));
        },
        send(body = '') {
          if (body === null || body === undefined) return finalize('');
          if (typeof body === 'object' && !(body instanceof Uint8Array) && !(body instanceof ArrayBuffer)) {
            return res.json(body);
          }
          if (!respHeaders.has('Content-Type')) {
            respHeaders.set('Content-Type', typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/octet-stream');
          }
          return finalize(body);
        },
        sendStatus(code) {
          res.statusCode = code;
          if (NULL_BODY_STATUS.has(code)) return finalize(null);
          respHeaders.set('Content-Type', 'text/plain; charset=utf-8');
          return finalize(STATUS_TEXT[code] ?? String(code));
        },
        once(event, fn) {
          if (event === 'finish') {
            if (res.writableFinished) fn();
            else finishListeners.push(fn);
          } else if (event === 'close') {
            if (closed) fn();
            else closeListeners.push(fn);
          }
          return res;
        }
      };

      const normPath = normalizePath(req.path);
      let idx = 0;
      let currentErr = null;
      let claimed = false;

      async function run() {
        while (idx < layers.length && !finalized) {
          const layer = layers[idx++];
          if (currentErr) {
            if (!layer.isError) continue;
          } else {
            if (layer.isError) continue;
          }

          let params = null;
          let routePath = null;
          if (layer.method === 'USE') {
            if (layer.prefix !== null && !matchPrefix(req.path, layer.prefix)) continue;
          } else {
            const methodMatch =
              layer.method === 'ALL' ||
              layer.method === req.method ||
              (layer.method === 'GET' && req.method === 'HEAD');
            if (!methodMatch) continue;
            const m = layer.compiled.regex.exec(normPath);
            if (!m) continue;
            params = {};
            for (let i = 0; i < layer.compiled.names.length; i++) {
              try { params[layer.compiled.names[i]] = decodeURIComponent(m[i + 1]); }
              catch { params[layer.compiled.names[i]] = m[i + 1]; }
            }
            routePath = layer.compiled.pattern;
          }

          if (params !== null) req.params = params;
          if (routePath !== null) req.route = { path: routePath };

          let nextCalled = false;
          let nextErr = null;
          const next = err => {
            nextCalled = true;
            if (err !== undefined && err !== null) nextErr = err;
          };

          try {
            const errToPass = currentErr;
            if (layer.isError) currentErr = null;
            const out = layer.isError
              ? layer.fn(errToPass, req, res, next)
              : layer.fn(req, res, next);
            if (out && typeof out.then === 'function') await out;
          } catch (err) {
            currentErr = err;
            continue;
          }

          if (finalized) break;
          if (nextCalled) {
            currentErr = nextErr;
            continue;
          }
          // Handler returned without calling next() or finishing response (e.g. async MCP channel send).
          claimed = true;
          break;
        }

        if (!finalized && !claimed) {
          if (currentErr) {
            res.sendStatus(currentErr.status ?? 500);
          } else {
            res.sendStatus(404);
          }
        }
      }

      void run().catch(err => {
        if (!finalized) res.sendStatus(err?.status ?? 500);
      });

      const response = await responsePromise;
      webRequest.signal?.removeEventListener('abort', onAbort);
      return response;
    }
  };

  return app;
}
