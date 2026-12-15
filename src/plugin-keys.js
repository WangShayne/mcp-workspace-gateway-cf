import {randomBytes,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {jsonBody} from './http-body.js';
import {hash} from './shared.js';
import {indefinite} from './policy.js';

// A legacy row has a fixed device; new keys authorize registration, never impersonation.
const label=z.string().trim().min(1).max(48).regex(/^[\p{L}\p{N} _.-]+$/u);
const details=z.strictObject({label,maxDevices:z.number().int().min(0).max(100000),note:z.string().trim().max(200).default('')});
const enrollment=z.strictObject({device:z.string().regex(/^dev_[a-f0-9]{32}$/),name:z.string().trim().min(1).max(100),platform:z.string().max(32),version:z.string().max(32)});
export function pluginKeys(db,cfg,online,app){
  const owner=cfg.auth.subject;
  db.exec(`CREATE TABLE IF NOT EXISTS plugin_keys(
    id TEXT PRIMARY KEY,digest TEXT UNIQUE NOT NULL,hint TEXT NOT NULL,label TEXT NOT NULL,
    owner TEXT NOT NULL,device TEXT NOT NULL,project TEXT NOT NULL,created INTEGER NOT NULL,
    expires INTEGER NOT NULL,revoked INTEGER,lastUsed INTEGER,uses INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS plugin_keys_owner ON plugin_keys(owner,created);
    CREATE TABLE IF NOT EXISTS plugin_devices(device TEXT PRIMARY KEY,keyId TEXT NOT NULL,proof TEXT NOT NULL,name TEXT,platform TEXT,version TEXT,created INTEGER,lastSeen INTEGER,disabled INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS devices_key ON plugin_devices(keyId);`);
  const cols=db.prepare('PRAGMA table_info(plugin_keys)').all();
  for(const [name,type] of [['maxDevices','INTEGER DEFAULT 0'],['note',"TEXT DEFAULT ''"],['disabled','INTEGER DEFAULT 0']])if(!cols.some(c=>c.name===name))db.exec(`ALTER TABLE plugin_keys ADD COLUMN ${name} ${type}`);
  const find=db.prepare('SELECT id,device,project,expires,maxDevices FROM plugin_keys WHERE digest=? AND owner=? AND revoked IS NULL AND disabled=0 AND expires>?');
  const lookup=value=>typeof value==='string'&&/^dbk_[A-Za-z0-9_-]{43}$/.test(value)?find.get(hash(value),owner,Date.now()):null;
  const active=db.prepare(`SELECT d.device,d.keyId,d.proof,k.owner FROM plugin_devices d JOIN plugin_keys k ON k.id=d.keyId WHERE d.device=? AND k.owner=? AND d.disabled=0 AND k.disabled=0 AND k.revoked IS NULL AND k.expires>?`);
  function device(name,authorization){
    if(!name||!/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization??''))return null;
    const d=active.get(name,owner,Date.now());
    return d&&d.proof===hash(authorization.slice(7))?{device:name,owner,keyId:d.keyId}:null;
  }
  function verify(value,name,project,authorization){
    const row=lookup(value);
    if(!row)return null;
    if(row.device==='*')return device(name,authorization)?.keyId===row.id?{...row,device:name}:null;
    if(row.device!==name||!cfg.devices.some(d=>d.device===name&&d.owner===owner))return null;
    if(project!=null&&row.project!=='*'&&row.project!==project)return null;
    return row;
  }
  const devices=()=>db.prepare(`SELECT d.device,d.name,d.platform,d.version,d.lastSeen,d.disabled,d.keyId,k.label AS keyLabel,k.owner,k.disabled AS keyDisabled,k.expires,k.revoked FROM plugin_devices d JOIN plugin_keys k ON d.keyId=k.id WHERE k.owner=?`).all(owner);
  function disconnect(){for(const [name,link] of online)if(link.keyId&&active.get(name,owner,Date.now())?.keyId!==link.keyId){online.delete(name);link.ws.terminate()}}
  if (cfg.manageTimers !== false) setInterval(disconnect,15000).unref();
  app.use('/bridge',(_,res,next)=>{res.set('Cache-Control','no-store');next()});
  app.post('/bridge/enroll',jsonBody({limit:'2kb'}),(req,res)=>{
    const k=lookup(req.get('x-bridge-key')),token=req.get('authorization')??'';
    if(!k||!/^Bearer [A-Za-z0-9_-]{43}$/.test(token))return res.sendStatus(401);
    if(k.device!=='*')return res.status(409).json({error:'legacy'});
    const parsed=enrollment.safeParse(req.body);if(!parsed.success)return res.sendStatus(400);
    const {device:name,name:display,platform,version}=parsed.data,now=Date.now(),proof=hash(token.slice(7));
    if(cfg.devices.some(d=>d.device===name))return res.sendStatus(403);
    const old=db.prepare('SELECT keyId,proof,disabled FROM plugin_devices WHERE device=?').get(name);
    if(old){
      if(old.disabled||old.keyId!==k.id||old.proof!==proof)return res.sendStatus(403);
      db.prepare('UPDATE plugin_devices SET name=?,platform=?,version=?,lastSeen=? WHERE device=?').run(display,platform,version,now,name);
    }else{
      if(k.maxDevices&&db.prepare('SELECT count(*) n FROM plugin_devices WHERE keyId=?').get(k.id).n>=k.maxDevices)return res.status(409).json({error:'limit'});
      db.prepare('INSERT INTO plugin_devices(device,keyId,proof,name,platform,version,created,lastSeen) VALUES(?,?,?,?,?,?,?,?)').run(name,k.id,proof,display,platform,version,now,now);
    }
    res.json({id:k.id,device:name,project:'*',expires:k.expires});
  });
  app.post('/bridge/verify',jsonBody({limit:'1kb'}),(req,res)=>{
    const row=verify(req.get('x-bridge-key'),req.body?.device,req.body?.project,req.get('authorization'));
    if(!row)return res.sendStatus(401);
    res.json({id:row.id,device:row.device,project:row.project,expires:row.expires,online:online.has(row.device)});
  });
  function admin(valid){
    app.use(['/admin/keys','/admin/devices'],(req,res,next)=>valid(req)?next():res.sendStatus(401));
    app.get('/admin/keys',(_,res)=>res.json(db.prepare(`SELECT id,label,hint,device,project,created,expires,revoked,lastUsed,uses,note,maxDevices,disabled,(SELECT count(*) FROM plugin_devices WHERE keyId=k.id) AS registered FROM plugin_keys k WHERE owner=? ORDER BY created DESC`).all(owner)));
    app.post('/admin/keys',jsonBody({limit:'2kb'}),(req,res)=>{
      const input=details.extend({days:z.number().int().min(0).max(36500)}).safeParse(req.body);
      if(!input.success)return res.status(400).json({error:'请检查名称、有效天数、设备数量和备注。'});
      const {label,days,note,maxDevices}=input.data,now=Date.now();
      const key='dbk_'+randomBytes(32).toString('base64url'),keyId=randomUUID();
      db.prepare("INSERT INTO plugin_keys(id,digest,hint,label,owner,device,project,created,expires,note,maxDevices) VALUES(?,?,?,?,?,'*','*',?,?,?,?)").run(keyId,hash(key),'dbk_…'+key.slice(-5),label,owner,now,days?now+days*86400000:indefinite,note,maxDevices);
      res.status(201).json({id:keyId,key});
    });
    const changed=(res,result)=>{disconnect();res.sendStatus(result.changes?204:404)};
    app.patch('/admin/keys/:keyId',jsonBody({limit:'2kb'}),(req,res)=>{
      const input=z.union([details,z.strictObject({disabled:z.boolean()})]).safeParse(req.body);
      if(!input.success)return res.sendStatus(400);
      const v=input.data,args=[req.params.keyId,owner];
      if('disabled' in v)return changed(res,db.prepare('UPDATE plugin_keys SET disabled=? WHERE id=? AND owner=? AND revoked IS NULL').run(+v.disabled,...args));
      if(v.maxDevices&&v.maxDevices<db.prepare('SELECT count(*) n FROM plugin_devices WHERE keyId=?').get(args[0]).n)return res.status(409).json({error:'请先解绑多余设备。'});
      changed(res,db.prepare("UPDATE plugin_keys SET label=?,note=?,maxDevices=? WHERE id=? AND owner=? AND device='*' AND revoked IS NULL").run(v.label,v.note,v.maxDevices,...args));
    });
    app.delete('/admin/keys/:keyId',(req,res)=>changed(res,db.prepare('UPDATE plugin_keys SET revoked=? WHERE id=? AND owner=? AND revoked IS NULL').run(Date.now(),req.params.keyId,owner)));
    const where=' WHERE device=? AND keyId IN (SELECT id FROM plugin_keys WHERE owner=?)';
    app.patch('/admin/devices/:device',jsonBody({limit:'1kb'}),(req,res)=>{
      if(typeof req.body?.disabled!=='boolean')return res.sendStatus(400);
      changed(res,db.prepare('UPDATE plugin_devices SET disabled=?'+where).run(+req.body.disabled,req.params.device,owner));
    });
    app.delete('/admin/devices/:device',(req,res)=>changed(res,db.prepare('DELETE FROM plugin_devices'+where).run(req.params.device,owner)));
  }
  return {admin,verify,device,devices,disconnect,enabled:(d,k)=>active.get(d,owner,Date.now())?.keyId===k,used:key=>db.prepare('UPDATE plugin_keys SET lastUsed=?,uses=uses+1 WHERE id=?').run(Date.now(),key.id)};
}
