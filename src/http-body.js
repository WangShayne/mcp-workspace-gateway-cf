const UNITS = { b: 1, kb: 1024, mb: 1024 * 1024 };

export function parseLimit(limit = '100kb') {
  if (typeof limit === 'number' && Number.isFinite(limit) && limit >= 0) return limit;
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|mb)?$/i.exec(String(limit).trim());
  if (!m) return 102400;
  return Math.floor(Number(m[1]) * (UNITS[(m[2] ?? 'b').toLowerCase()] ?? 1));
}

async function readBytes(req, maxBytes) {
  const lenHeader = Number(req.headers?.['content-length']);
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
    const err = Error('Payload Too Large');
    err.status = 413;
    throw err;
  }
  if (req._webRequest) {
    const body = req._webRequest.body;
    if (!body) return new Uint8Array(0);
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          const err = Error('Payload Too Large');
          err.status = 413;
          throw err;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.byteLength;
    if (total > maxBytes) {
      const err = Error('Payload Too Large');
      err.status = 413;
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

const decoder = new TextDecoder('utf-8');

export function jsonBody({ limit = '100kb' } = {}) {
  const maxBytes = parseLimit(limit);
  return async (req, res, next) => {
    if (req._bodyParsed) return next();
    const ct = String(req.headers?.['content-type'] ?? '').toLowerCase();
    if (!ct.includes('json')) {
      req.body ??= {};
      return next();
    }
    try {
      const bytes = await readBytes(req, maxBytes);
      req._bodyParsed = true;
      const text = decoder.decode(bytes).trim();
      req.body = text ? JSON.parse(text) : {};
      next();
    } catch (err) {
      if (err?.status === 413) return res.sendStatus(413);
      res.sendStatus(400);
    }
  };
}

export function formBody({ limit = '100kb' } = {}) {
  const maxBytes = parseLimit(limit);
  return async (req, res, next) => {
    if (req._bodyParsed) return next();
    const ct = String(req.headers?.['content-type'] ?? '').toLowerCase();
    if (!ct.includes('application/x-www-form-urlencoded')) {
      req.body ??= {};
      return next();
    }
    try {
      const bytes = await readBytes(req, maxBytes);
      req._bodyParsed = true;
      const params = new URLSearchParams(decoder.decode(bytes));
      const obj = {};
      for (const [k, v] of params.entries()) {
        if (!Object.hasOwn(obj, k)) obj[k] = v;
      }
      req.body = obj;
      next();
    } catch (err) {
      if (err?.status === 413) return res.sendStatus(413);
      res.sendStatus(400);
    }
  };
}
