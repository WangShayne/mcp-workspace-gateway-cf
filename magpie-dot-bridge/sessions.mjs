import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const sha256 = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const stores = new Map();

export function dataDir() {
  return process.env.DOT_BRIDGE_HOME || join(homedir(), '.dot-bridge');
}

export async function sessionStore(dir = dataDir()) {
  if (!stores.has(dir)) {
    stores.set(dir, openStore(dir).catch(err => { stores.delete(dir); throw err; }));
  }
  return stores.get(dir);
}

async function openStore(dir) {
  const Database = process.versions.bun
    ? (await import('bun:sqlite')).Database
    : (await import('node:sqlite')).DatabaseSync;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new Database(join(dir, 'sessions-v2.sqlite'));
  db.exec(`
    PRAGMA busy_timeout=3000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS active_tasks(
      sid TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      call_ids TEXT NOT NULL DEFAULT '[]',
      cursor INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS last_results(
      sid TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      answer TEXT NOT NULL,
      updated INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS effort_overrides(
      sid TEXT PRIMARY KEY,
      effort TEXT NOT NULL,
      updated INTEGER NOT NULL
    );
  `);

  const getActive = sid => {
    const row = db.prepare('SELECT * FROM active_tasks WHERE sid=?').get(sid);
    if (!row) return null;
    if (Date.now() - row.created > 86400000) {
      db.prepare('DELETE FROM active_tasks WHERE sid=?').run(sid);
      return null;
    }
    return { ...row, callIds: JSON.parse(row.call_ids || '[]') };
  };

  return {
    getActive,
    setActive(sid, taskId, model, effort) {
      db.prepare("INSERT OR REPLACE INTO active_tasks(sid, task_id, model, effort, call_ids, cursor, created) VALUES(?,?,?,?,'[]',0,?)")
        .run(sid, taskId, model ?? null, effort ?? null, Date.now());
    },
    addCallId(sid, callId) {
      const cur = getActive(sid);
      if (!cur) return;
      if (!cur.callIds.includes(callId)) {
        cur.callIds.push(callId);
        db.prepare('UPDATE active_tasks SET call_ids=? WHERE sid=?').run(JSON.stringify(cur.callIds.slice(-64)), sid);
      }
    },
    setCursor(sid, cursor) {
      db.prepare('UPDATE active_tasks SET cursor=? WHERE sid=?').run(cursor, sid);
    },
    clearActive(sid, taskId) {
      if (taskId) db.prepare('DELETE FROM active_tasks WHERE sid=? AND task_id=?').run(sid, taskId);
      else db.prepare('DELETE FROM active_tasks WHERE sid=?').run(sid);
    },
    saveResult(sid, taskId, answer) {
      db.prepare('INSERT OR REPLACE INTO last_results(sid, task_id, answer, updated) VALUES(?,?,?,?)').run(sid, taskId, answer, Date.now());
      db.prepare('DELETE FROM active_tasks WHERE sid=? AND task_id=?').run(sid, taskId);
    },
    getLastResult(sid) {
      return db.prepare('SELECT task_id AS taskId, answer, updated FROM last_results WHERE sid=?').get(sid) ?? null;
    },
    getEffort(sid) {
      return db.prepare('SELECT effort FROM effort_overrides WHERE sid=?').get(sid)?.effort ?? null;
    },
    setEffort(sid, effort) {
      if (effort) db.prepare('INSERT OR REPLACE INTO effort_overrides VALUES(?,?,?)').run(sid, effort, Date.now());
      else db.prepare('DELETE FROM effort_overrides WHERE sid=?').run(sid);
    }
  };
}

export function identifySession(req, body, namespace) {
  const headerKeys = [
    'x-opencode-session', 'x-session-id', 'x-session-affinity',
    'session_id', 'session-id', 'x-session-key', 'x-conversation-id',
    'conversation_id', 'x-codex-session-id', 'x-client-request-id', 'x-dot-session-id'
  ];
  const pairs = headerKeys.map(k => [k, req.headers.get(k)]);
  pairs.push(
    ['metadata.session_id', body.metadata?.session_id],
    ['metadata.conversation_id', body.metadata?.conversation_id],
    ['prompt_cache_key', body.prompt_cache_key]
  );
  const hit = pairs.find(([, v]) => typeof v === 'string' && v.trim() && v.length <= 512);
  const client = req.headers.get('x-dot-client') || req.headers.get('x-client-name') || req.headers.get('user-agent') || 'unknown';
  return hit
    ? { sid: sha256([namespace, client, hit[0], hit[1].trim()]), source: hit[0] }
    : { sid: randomUUID(), source: null };
}
