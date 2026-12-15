import {randomBytes,randomUUID} from 'node:crypto';
import {jsonBody} from './http-body.js';
import {hash,tx} from './shared.js';

const exists=(db,t)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
export const profileOf=user=>typeof user?.profile==='string'&&user.profile?user.profile:null;
export function initUpstreams(db){
  db.exec(`CREATE TABLE IF NOT EXISTS dot_profiles(id TEXT PRIMARY KEY,label TEXT NOT NULL,digest TEXT UNIQUE,hint TEXT,created INTEGER,authorized INTEGER,revoked INTEGER,generation INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS dot_routes(sub TEXT PRIMARY KEY,profile TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS dot_current(slot INTEGER PRIMARY KEY,profile TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS dot_times(task TEXT PRIMARY KEY,profile TEXT,created INTEGER,delivered INTEGER,claimed INTEGER,progress INTEGER,done INTEGER);
    CREATE TABLE IF NOT EXISTS dot_activity(profile TEXT PRIMARY KEY,seen INTEGER);`);
  if(!db.prepare('PRAGMA table_info(dot_profiles)').all().some(c=>c.name==='generation'))db.exec('ALTER TABLE dot_profiles ADD COLUMN generation INTEGER NOT NULL DEFAULT 1');
  db.exec("DELETE FROM dot_current WHERE profile='legacy'; DELETE FROM dot_routes WHERE profile='legacy';");
}
export const selected=db=>{const id=db.prepare('SELECT profile FROM dot_current WHERE slot=1').get()?.profile??null;return profileValid(db,id)?id:null};
export function profileValid(db,id){return typeof id==='string'&&/^[a-f0-9-]{36}$/i.test(id)&&!!db.prepare('SELECT 1 FROM dot_profiles WHERE id=? AND revoked IS NULL').get(id)}
export const profileRevision=(db,id)=>typeof id==='string'&&/^[a-f0-9-]{36}$/i.test(id)?db.prepare('SELECT generation FROM dot_profiles WHERE id=? AND revoked IS NULL').get(id)?.generation:undefined;
export const profileUserValid=(db,user)=>{const id=profileOf(user);return profileValid(db,id)&&(user.profileVersion===undefined?1:user.profileVersion)===profileRevision(db,id)};
export const activeDot=(db,user)=>profileUserValid(db,user)&&selected(db)===profileOf(user);
export function findProfile(db,pass){return typeof pass==='string'&&/^mcp_[a-zA-Z0-9_-]{43}$/.test(pass)?db.prepare('SELECT id FROM dot_profiles WHERE digest=? AND revoked IS NULL').get(hash(pass))?.id:null}
export function noteConnection(db,user){const id=profileOf(user);if(id)db.prepare('INSERT OR REPLACE INTO dot_activity VALUES(?,?)').run(id,Date.now())}
export function dotSnapshot(env){
  const {db,cfg}=env,now=Date.now(),current=selected(db),owner=cfg.auth.subject;
  const entries=db.prepare('SELECT id,label,hint,created,authorized,revoked FROM dot_profiles ORDER BY created DESC').all();
  const grants=exists(db,'oauth')?db.prepare("SELECT kind,payload,expires FROM oauth WHERE kind IN ('access','refresh') AND expires>?").all(now):[];
  const subs=exists(db,'subscriptions')?db.prepare('SELECT s.id,s.expires,r.profile FROM subscriptions s JOIN dot_routes r ON r.sub=s.id WHERE s.owner=? AND s.expires>?').all(owner,now):[];
  const profiles=entries.map(p=>{
    const valid=grants.flatMap(g=>{try{const v=JSON.parse(g.payload);return typeof v.profile==='string'&&v.profile===p.id&&profileUserValid(db,{profile:p.id,profileVersion:v.profileVersion})&&(v.resource??cfg.auth.resource)===cfg.auth.resource?[{...g,value:v}]:[]}catch{return []}});
    const access=valid.filter(g=>g.kind==='access'),refresh=valid.filter(g=>g.kind==='refresh');
    const usable=access.length||refresh.some(g=>db.prepare("SELECT 1 FROM oauth WHERE id=? AND kind='client' AND expires>?").get(hash(g.value.client),now));
    const subscriptions=subs.filter(s=>s.profile===p.id).map(({id,expires})=>({id,expires}));
    const ready=!p.revoked&&!!usable&&subscriptions.length>0;
    const metrics=db.prepare('SELECT max(created) dispatched,max(delivered) delivered,max(claimed) claimed,max(progress) progress,max(done) done FROM dot_times WHERE profile=?').get(p.id);
    return {...p,active:current===p.id,ready,status:p.revoked?'revoked':!usable?'unauthorized':!subscriptions.length?'unsubscribed':'ready',grants:{access:access.length,refresh:refresh.length},subscriptions,lastSeen:db.prepare('SELECT seen FROM dot_activity WHERE profile=?').get(p.id)?.seen??null,metrics};
  });
  return {url:cfg.auth.resource,active:current,profiles,running:exists(db,'jobs')?db.prepare("SELECT count(*) n FROM jobs WHERE owner=? AND status='running'").get(owner).n:0,routeBusy:!!env.routingBusy?.()||!!env.jobs?.switchBusy?.(),pilotActive:exists(db,'active_pilot')&&!!db.prepare('SELECT 1 FROM active_pilot WHERE owner=? AND expires>?').get(owner,now),eventsEnabled:!!env.jobs};
}
export function dotAdmin(app,env,requireAdmin){
  const {db,cfg}=env,owner=cfg.auth.subject;
  initUpstreams(db);
  const transact=fn=>tx(db,fn);
  const fail=(status,message)=>{const e=Error(message);e.status=status;throw e};
  const record=id=>db.prepare('SELECT * FROM dot_profiles WHERE id=?').get(id);
  const label=value=>{
    const text=typeof value==='string'?value.trim():'';
    if(!text||text.length>60)fail(400,'请输入1–60字的入口名称。');return text;
  };
  const issue=()=> 'mcp_'+randomBytes(32).toString('base64url');
  function clearConnections(id){
    if(exists(db,'subscriptions')){
      db.prepare('DELETE FROM outbox WHERE sub IN (SELECT sub FROM dot_routes WHERE profile=?)').run(id);
      db.prepare('DELETE FROM subscriptions WHERE id IN (SELECT sub FROM dot_routes WHERE profile=?)').run(id);
    }
    db.prepare('DELETE FROM dot_routes WHERE profile=?').run(id);
    db.prepare("DELETE FROM oauth WHERE kind IN ('code','access','refresh') AND json_extract(payload,'$.profile')=?").run(id);
  }
  const route=fn=>(req,res)=>{try{fn(req,res)}catch(e){res.status(e.status??500).json({error:e.status?e.message:'操作失败，未更改当前入口，请刷新后核实。'})}};
  app.use('/admin/dots',requireAdmin);
  app.get('/admin/dots',route((_,res)=>res.json(dotSnapshot(env))));
  app.post('/admin/dots',jsonBody({limit:'1kb'}),route((req,res)=>{
    const name=label(req.body?.label);
    if(db.prepare('SELECT count(*) n FROM dot_profiles').get().n>=100)fail(409,'入口数量已达上限。');
    if(db.prepare('SELECT 1 FROM dot_profiles WHERE label=?').get(name))fail(400,'此名称已使用，请换一个名称。');
    const id=randomUUID(),key=issue();
    db.prepare('INSERT INTO dot_profiles(id,label,digest,hint,created) VALUES(?,?,?,?,?)').run(id,name,hash(key),'mcp_…'+key.slice(-5),Date.now());
    res.status(201).json({id,key});
  }));
  app.patch('/admin/dots/:id',jsonBody({limit:'1kb'}),route((req,res)=>{
    const p=record(req.params.id);if(!p||p.revoked)fail(404,'入口不存在或已撤销。');
    const name=label(req.body?.label);
    if(db.prepare('SELECT 1 FROM dot_profiles WHERE label=? AND id<>?').get(name,p.id))fail(400,'此名称已使用，请换一个名称。');
    db.prepare('UPDATE dot_profiles SET label=? WHERE id=?').run(name,p.id);res.sendStatus(204);
  }));
  app.post('/admin/dots/:id/activate',route((req,res)=>{
    const id=req.params.id;
    transact(()=>{
      if(!env.jobs)fail(409,'尚未启用任务事件服务。');
      const target=dotSnapshot(env).profiles.find(p=>p.id===id);
      if(!target||target.revoked)fail(404,'入口不存在或已撤销。');
      if(selected(db)===id)return;
      if(!target.ready)fail(409,'目标入口尚未就绪：请使用它的独立授权码连接 Dot，并订阅 work.ready。');
      if(db.prepare("SELECT 1 FROM jobs WHERE owner=? AND status='running' LIMIT 1").get(owner)||env.routingBusy?.()||env.jobs.switchBusy())fail(409,'仍有在途任务、设备操作或通知等待，请结束后再切换。');
      if(exists(db,'active_pilot')&&db.prepare('SELECT 1 FROM active_pilot WHERE owner=? AND expires>?').get(owner,Date.now()))fail(409,'请先停用活跃会话试运行，再切换 Dot。');
      db.prepare('INSERT OR REPLACE INTO dot_current(slot,profile) VALUES(1,?)').run(id);
      db.prepare('DELETE FROM outbox WHERE sub IN (SELECT id FROM subscriptions WHERE owner=?)').run(owner);
      for(const job of db.prepare("SELECT id FROM jobs WHERE owner=? AND status='ready' AND expires>?").all(owner,Date.now())){
        db.prepare('INSERT INTO dot_times(task,profile,created) VALUES(?,?,?) ON CONFLICT(task) DO UPDATE SET profile=excluded.profile,delivered=NULL').run(job.id,id,Date.now());
        env.jobs.hooks.enqueue(owner,job.id);
      }
    });
    res.sendStatus(204);
  }));
  app.post('/admin/dots/:id/rotate-code',route((req,res)=>{
    const id=req.params.id,key=issue();
    transact(()=>{
      const p=record(id);if(!p||p.revoked)fail(404,'入口不存在或已撤销。');
      if(selected(db)===id)fail(409,'请先切换到其他就绪入口，再重置此入口。');
      clearConnections(id);
      db.prepare('UPDATE dot_profiles SET digest=?,hint=?,authorized=NULL,generation=generation+1 WHERE id=?').run(hash(key),'mcp_…'+key.slice(-5),id);
    });
    res.json({id,key});
  }));
  app.delete('/admin/dots/:id',route((req,res)=>{
    const id=req.params.id;
    transact(()=>{
      const p=record(id);if(!p)fail(404,'入口不存在。');if(p.revoked)return;
      if(selected(db)===id){
        if(exists(db,'jobs')&&db.prepare("SELECT 1 FROM jobs WHERE owner=? AND status='running' LIMIT 1").get(owner)||env.routingBusy?.()||env.jobs?.switchBusy?.())fail(409,'仍有在途任务、设备操作或通知等待，请结束后再撤销当前入口。');
        if(exists(db,'active_pilot')&&db.prepare('SELECT 1 FROM active_pilot WHERE owner=? AND expires>?').get(owner,Date.now()))fail(409,'请先停用活跃会话试运行，再撤销当前入口。');
        db.prepare('DELETE FROM dot_current WHERE slot=1').run();
      }
      db.prepare('UPDATE dot_profiles SET revoked=? WHERE id=?').run(Date.now(),id);clearConnections(id);
    });
    res.sendStatus(204);
  }));
  app.delete('/admin/dots/:id/subscriptions/:sub',route((req,res)=>{
    transact(()=>{
      const s=db.prepare('SELECT s.id FROM subscriptions s JOIN dot_routes r ON r.sub=s.id WHERE s.id=? AND s.owner=? AND r.profile=?').get(req.params.sub,owner,req.params.id);
      if(!s)fail(404,'此入口没有该订阅。');
      db.prepare('DELETE FROM outbox WHERE sub=?').run(s.id);db.prepare('DELETE FROM subscriptions WHERE id=?').run(s.id);db.prepare('DELETE FROM dot_routes WHERE sub=?').run(s.id);
    });
    res.sendStatus(204);
  }));
}
