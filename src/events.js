import { randomUUID, createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { Webhook } from 'standardwebhooks';
import { z } from 'zod';
import { hash, tx } from './shared.js';
import {probes,probeName,probeDefinition} from './probe.js';
import {initPolicy,policy,until,indefinite} from './policy.js';
import {initUpstreams,selected,profileOf,profileValid,profileUserValid} from './upstreams.js';

const platformDomain=host=>['chatgpt.com','openai.com'].find(domain=>host===domain||host.endsWith('.'+domain));
const blockedHost=host=>host==='localhost'||host.endsWith('.local')||host.endsWith('.internal')||/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)||host.includes(':');
async function post(sub,body,eventId){
  const trace={kind:body.type==='verification'?'verify':'deliver',phase:'validate',route:'fetch'};
  const start=Date.now();
  try {
    const response=await deliver(sub,body,eventId,trace);
    trace.status=response.status;
    return response;
  } catch(err){
    trace.error=/^[A-Z0-9_]{1,48}$/.test(err?.code??'')?err.code:'failed';
    throw err;
  } finally {
    console.info(new Date().toISOString(),'event',JSON.stringify({...trace,ms:Date.now()-start}));
  }
}
async function deliver(sub, body, eventId, trace) {
  const url = new URL(sub.url);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || !/^[a-z0-9.-]+$/.test(url.hostname) || blockedHost(url.hostname)) throw Error('destination');
  const domain=platformDomain(url.hostname);
  trace.domain=domain??'other';
  const now = new Date();
  const text = JSON.stringify(body);
  const headers = { 'Content-Type': 'application/json', 'webhook-id': eventId,
    'webhook-timestamp': String(Math.floor(now.getTime()/1000)), 'X-MCP-Subscription-Id': sub.id,
    'webhook-signature': new Webhook(sub.secret).sign(eventId, now, text) };
  trace.phase='connect';
  const res = await fetch(url.href, { method: 'POST', headers, body: text, redirect: 'manual', signal: AbortSignal.timeout(8000) });
  trace.phase='response';
  if (res.status >= 300 && res.status < 400) throw Error('redirect');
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
          throw Error('size');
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
const name = 'work.ready';
const definition = { name, description:'本人设备有新任务待领取。使用 claim_task 获取任务；按 taskId 路由文件请求，完成后 complete_task。', delivery:['webhook'],
  inputSchema:{ type:'object', properties:{}, additionalProperties:false },
  payloadSchema:{ type:'object', properties:{taskId:{type:'string'}}, required:['taskId'], additionalProperties:false } };
const delivery = z.object({ mode:z.literal('webhook'), url:z.url().max(2048) });
export function events(db, keyText,{dotRouting=false,post:send=post,scheduler=null,manageTimers=true}={}) {
  initPolicy(db);
  const key = Buffer.from(hash(keyText),'hex');
  db.exec(`CREATE TABLE IF NOT EXISTS subscriptions(id TEXT PRIMARY KEY, owner TEXT, dest TEXT, expires INTEGER);
    CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY, sub TEXT, task TEXT, created INTEGER, due INTEGER, attempts INTEGER DEFAULT 0, UNIQUE(sub,task));`);
  function seal(data,id) {
    const iv = randomBytes(12), c = createCipheriv('aes-256-gcm',key,iv);
    c.setAAD(Buffer.from(id,'utf8'));
    return Buffer.concat([iv,c.update(Buffer.from(JSON.stringify(data),'utf8')),c.final(),c.getAuthTag()]).toString('base64');
  }
  function open(row) {
    const b = Buffer.from(row.dest,'base64'), c = createDecipheriv('aes-256-gcm',key,b.subarray(0,12));
    c.setAAD(Buffer.from(row.sub,'utf8')); c.setAuthTag(b.subarray(-16));
    return JSON.parse(Buffer.concat([c.update(b.subarray(12,-16)),c.final()]).toString('utf8'));
  }
  if(dotRouting)initUpstreams(db);
  let validating=0;
  const probe=probes(db,{post:send,seal,open});
  const remove = id => { db.prepare('DELETE FROM subscriptions WHERE id=?').run(id); db.prepare('DELETE FROM outbox WHERE sub=?').run(id);if(dotRouting)db.prepare('DELETE FROM dot_routes WHERE sub=?').run(id); };
  function enqueue(owner, task) {
    const current=dotRouting?selected(db):null;
    if(dotRouting&&!profileValid(db,current))return 0;
    const subs = dotRouting?db.prepare('SELECT s.id FROM subscriptions s JOIN dot_routes r ON r.sub=s.id WHERE s.owner=? AND s.expires>? AND r.profile=?').all(owner,Date.now(),current):db.prepare('SELECT id FROM subscriptions WHERE owner=? AND expires>?').all(owner,Date.now());
    for (const s of subs) db.prepare('INSERT OR IGNORE INTO outbox(id,sub,task,created,due) VALUES(?,?,?,?,?)').run(randomUUID(),s.id,task,Date.now(),Date.now());
    if (subs.length) {
      if (scheduler?.kick) scheduler.kick(flush);
      else void flush();
    }
    return subs.length;
  }
  function attach(server, user) {
    server.registerCapabilities({events:{}});
    function method(op, shape, fn) {
      server.setRequestHandler(z.object({method:z.literal('events/'+op),params:shape}),fn);
    }
    method('list',z.object({}).optional(), async () => ({events:[definition,probeDefinition]}));
    const common = z.object({name:z.enum([name,probeName]),arguments:z.strictObject({}).optional(),delivery});
    const identity = params => hash(JSON.stringify([user.sub,params.delivery.url,params.name,...(dotRouting&&params.name===name?[profileOf(user),user.profileVersion??1]:[])]));
    method('unsubscribe', common, async ({params}) => { if(params.name===probeName)probe.unsubscribe(user.sub,identity(params));else remove(identity(params)); return {}; });
    method('subscribe',common.extend({ ttlMs:z.number().int().positive().nullish(), delivery:delivery.extend({secret:z.string().regex(/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/)}) }),async ({params}) => {
      const id = identity(params), sub = { id, url:params.delivery.url, secret:params.delivery.secret };
      const n = Buffer.from(sub.secret.slice(6),'base64').length;
      if (n < 24 || n > 64) throw Error('Invalid signing secret');
      const run=params.name===probeName?probe.preflight(user.sub,id):null;
      const check=()=>{
        if(run)return;
        if(dotRouting&&!profileUserValid(db,user))throw Error('Dot入口已撤销，请重新授权。');
        if(db.prepare('SELECT count(*) n FROM subscriptions WHERE owner=? AND id<>? AND expires>?').get(user.sub,id,Date.now()).n >= (dotRouting?32:4))throw Error('Subscription limit');
        if(dotRouting){const count=db.prepare('SELECT count(*) n FROM subscriptions s JOIN dot_routes r ON r.sub=s.id WHERE s.owner=? AND s.id<>? AND s.expires>? AND r.profile=?').get(user.sub,id,Date.now(),profileOf(user)).n;if(count>=1)throw Error('此Dot入口已有监听，请先取消旧的work.ready订阅。');}
      };
      check();if(dotRouting&&!run)validating++;
      try{
        const challenge = randomUUID();
        try {
          const r = await send(sub,{ type:'verification',challenge },randomUUID());
          const echoed = JSON.parse(r.content)?.challenge;
          if (r.status < 200 || r.status >= 300 || typeof echoed !== 'string') throw Error();
          const a = Buffer.from(challenge,'utf8'), b = Buffer.from(echoed,'utf8');
          if (a.length !== b.length || !timingSafeEqual(a,b)) throw Error();
        } catch { const e = Error('Callback verification failed'); e.code = -32015; e.data = { reason:'challenge_failed' }; throw e; }
        const expires=Math.min(until(policy(db).events),params.ttlMs?Date.now()+params.ttlMs:indefinite);
        if(run)probe.subscribe(user.sub,sub,expires,run);
        else{
          tx(db,()=>{
            check();
            db.prepare('INSERT OR REPLACE INTO subscriptions VALUES(?,?,?,?)').run(id,user.sub,seal(sub,id),expires);
            if(dotRouting)db.prepare('INSERT OR REPLACE INTO dot_routes VALUES(?,?)').run(id,profileOf(user));
          });
        }
        return {id,refreshBefore:new Date(expires).toISOString(),cursor:null,truncated:false};
      }finally{if(dotRouting&&!run)validating--;}
    });
  }
  let running = false;
  async function flush() {
    if (running) return;
    running = true;
    try {
      for (;;) {
        const current=dotRouting?selected(db):null;
        if(dotRouting&&!profileValid(db,current)) break;
        const now = Date.now();
        const row = db.prepare(`SELECT o.*,s.dest FROM outbox o JOIN subscriptions s ON o.sub=s.id JOIN jobs j ON j.id=o.task AND j.owner=s.owner
          WHERE j.status='ready' AND j.expires>? AND s.expires>? AND o.due<=? ${dotRouting?'AND EXISTS(SELECT 1 FROM dot_routes r WHERE r.sub=s.id AND r.profile=?)':''} ORDER BY due LIMIT 1`).get(now,now,now,...(dotRouting?[current]:[]));
        if (!row) break;
        try {
          const event = { eventId:row.id,name,timestamp:new Date(row.created).toISOString(),data:{taskId:row.task},cursor:null };
          const r = await send(open(row),event,row.id);
          if(dotRouting&&r.status>=200&&r.status<300)db.prepare('UPDATE dot_times SET delivered=? WHERE task=?').run(Date.now(),row.task);
          if (r.status === 410) remove(row.sub);
          else if (r.status === 413 || (r.status >= 200 && r.status < 300)) db.prepare('DELETE FROM outbox WHERE id=?').run(row.id);
          else throw Error();
        } catch {
          if (row.attempts >= 5) db.prepare('DELETE FROM outbox WHERE id=?').run(row.id);
          else db.prepare('UPDATE outbox SET attempts=attempts+1,due=? WHERE id=?').run(Date.now()+3000*2**row.attempts,row.id);
          console.warn('事件未送达',row.id,row.attempts+1);
        }
      }
      cleanup();
      const nextCurrent = dotRouting ? selected(db) : null;
      if (!dotRouting || profileValid(db, nextCurrent)) {
        const now2 = Date.now();
        const next = db.prepare(`SELECT min(o.due) AS due FROM outbox o JOIN subscriptions s ON o.sub=s.id JOIN jobs j ON j.id=o.task AND j.owner=s.owner
          WHERE j.status='ready' AND j.expires>? AND s.expires>? ${dotRouting ? 'AND EXISTS(SELECT 1 FROM dot_routes r WHERE r.sub=s.id AND r.profile=?)' : ''}`).get(now2, now2, ...(dotRouting ? [nextCurrent] : []));
        if (next?.due) scheduler?.scheduleAt?.(next.due);
      }
    } finally {
      running = false;
    }
  }
  function cleanup() {
    db.exec(`DELETE FROM subscriptions WHERE expires<unixepoch()*1000; DELETE FROM outbox WHERE sub NOT IN (SELECT id FROM subscriptions) OR task NOT IN (SELECT id FROM jobs WHERE status='ready')`);
  }
  if (manageTimers) {
    setInterval(() => { void flush(); }, 1000).unref();
    setInterval(cleanup, 60000).unref();
  }
  return { attach, enqueue, probe, flush, cleanup, busy:()=>running||validating>0 };
}
