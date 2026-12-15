import {randomBytes,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash,result} from './shared.js';
import {waitLab} from './wait-lab.js';
import {waitMatrix} from './wait-matrix.js';
export const probeName='worker.probe';
export const probeDefinition={name:probeName,description:'仅用于子代理独立唤醒实验。收到事件后使用 worker_probe_reply 回传 probeId、challenge 和此前记住的实验短语，不查询或领取生产任务。',delivery:['webhook'],inputSchema:{type:'object',properties:{},additionalProperties:false},payloadSchema:{type:'object',properties:{probeId:{type:'string'},challenge:{type:'string'}},required:['probeId','challenge'],additionalProperties:false}};
export function probes(db,{post,seal,open}){
  db.exec(`CREATE TABLE IF NOT EXISTS worker_lab(owner TEXT PRIMARY KEY,run TEXT UNIQUE,created INTEGER,proof TEXT,starter TEXT,sub TEXT,dest TEXT,expires INTEGER);
    CREATE TABLE IF NOT EXISTS worker_samples(id TEXT PRIMARY KEY,run TEXT,created INTEGER,challenge TEXT,received INTEGER,accepted INTEGER,http INTEGER,matched INTEGER,sameContext INTEGER);
    CREATE INDEX IF NOT EXISTS sample_run ON worker_samples(run,created)`);
  const waiting=waitLab(db),matrix=waitMatrix(db);
  const lab=owner=>db.prepare('SELECT * FROM worker_lab WHERE owner=?').get(owner);
  const context=extra=>{const v=extra._meta?.['openai/session'];return typeof v==='string'&&v?hash(v):null};
  const fail=msg=>{throw Error(msg)};
  function tools(server,user){
    waiting.tools(server,user);
    matrix.tools(server,user);
    const owner=user.sub;
    server.registerTool('worker_probe_register',{description:'仅限管理员已开启的隔离实验。由原子代理在订阅 worker.probe 前调用一次。记住返回的实验短语，不要转述给主对话。',inputSchema:{},annotations:{readOnlyHint:false,destructiveHint:false}},async(_,extra)=>{
      const phrase=randomBytes(16).toString('hex');
      const updated=db.prepare('UPDATE worker_lab SET proof=?,starter=? WHERE owner=? AND proof IS NULL').run(hash(phrase),context(extra),owner);
      if(!updated.changes)fail('实验未开启或已登记，勿重复注册。');
      return result({phrase,instruction:'仅在当前子代理中记住此短语。订阅 worker.probe；每次收到挑战用 worker_probe_reply 回复。不得把短语写进订阅指令。'});
    });
    server.registerTool('worker_probe_reply',{description:'只回复 worker.probe 实验事件。传入事件中的 probeId、challenge 和本子代理注册时记住的 phrase。不操作生产任务。',inputSchema:z.strictObject({probeId:z.string().uuid(),challenge:z.string().uuid(),phrase:z.string().min(1).max(128)}),annotations:{readOnlyHint:false,destructiveHint:false}},async({probeId,challenge,phrase},extra)=>{
      const row=lab(owner),session=context(extra);if(!row?.proof)fail('实验未开启');
      const matched=row.proof===hash(phrase),same=row.starter&&session?Number(row.starter===session):null;
      const r=db.prepare('UPDATE worker_samples SET received=?,matched=?,sameContext=? WHERE id=? AND run=? AND challenge=? AND received IS NULL').run(Date.now(),+matched,same,probeId,row.run,hash(challenge));
      if(!r.changes)fail('实验已失效、挑战不匹配或已回复。');
      return result({received:true,matched});
    });
  }
  function preflight(owner,id){
    const row=lab(owner);
    if(!row?.proof)fail('请先开启实验，由子代理调用 worker_probe_register 一次。');
    if(row.sub&&row.sub!==id)fail('已存在另一条实验订阅，请先在管理台停止实验。');
    return row.run;
  }
  function subscribe(owner,sub,expires,run){
    if(preflight(owner,sub.id)!==run)fail('实验已改变');
    db.prepare('UPDATE worker_lab SET sub=?,dest=?,expires=? WHERE owner=? AND run=?').run(sub.id,seal(sub,sub.id),expires,owner,run);
  }
  function unsubscribe(owner,id){db.prepare('UPDATE worker_lab SET sub=NULL,dest=NULL,expires=NULL WHERE owner=? AND sub=?').run(owner,id)}
  function admin(app,owner,guard){
    waiting.admin(app,owner,guard);
    matrix.admin(app,owner,guard);
    app.use('/admin/probe',guard);
    app.get('/admin/probe',(_,res)=>{
      const row=lab(owner);if(!row)return res.json({enabled:false});
      const samples=db.prepare('SELECT id,created,accepted,http,received,matched,sameContext FROM worker_samples WHERE run=? ORDER BY created DESC').all(row.run);
      let distinct=null;
      if(row.dest){
        const ids=db.prepare('SELECT id FROM subscriptions WHERE owner=? AND expires>?').all(owner,Date.now());
        if(ids.length){const prod=hash(JSON.stringify([owner,open(row).url,'work.ready']));distinct=!ids.some(x=>x.id===prod)}
      }
      res.json({enabled:true,run:row.run,registered:!!row.proof,subscribed:!!row.dest&&row.expires>Date.now(),expires:row.expires,distinct,samples});
    });
    app.post('/admin/probe/start',(_,res)=>{
      const r=db.prepare('INSERT OR IGNORE INTO worker_lab(owner,run,created) VALUES(?,?,?)').run(owner,randomUUID(),Date.now());
      res.sendStatus(r.changes?204:409);
    });
    app.post('/admin/probe/send',async(req,res)=>{
      const row=lab(owner);
      if(!row?.dest||row.expires<=Date.now())return res.status(409).json({error:'没有有效的实验订阅'});
      if(db.prepare('SELECT 1 FROM worker_samples WHERE run=? AND received IS NULL AND (http IS NULL OR http BETWEEN 200 AND 299)').get(row.run))return res.status(409).json({error:'上次挑战仍在等待。请先检查 Dot 运行记录；若无响应可停止实验。'});
      const id=randomUUID(),challenge=randomUUID(),now=Date.now();
      db.prepare('INSERT INTO worker_samples(id,run,created,challenge) VALUES(?,?,?,?)').run(id,row.run,now,hash(challenge));
      let status=0;
      try{const r=await post(open(row),{eventId:id,name:probeName,timestamp:new Date(now).toISOString(),data:{probeId:id,challenge},cursor:null},id);status=r.status}catch{}
      db.prepare('UPDATE worker_samples SET http=?,accepted=? WHERE id=?').run(status,Date.now(),id);
      if(status===410)unsubscribe(owner,row.sub);
      res.json({status});
    });
    app.delete('/admin/probe',(_,res)=>{
      db.prepare('DELETE FROM worker_samples WHERE run IN (SELECT run FROM worker_lab WHERE owner=?)').run(owner);
      db.prepare('DELETE FROM worker_lab WHERE owner=?').run(owner);res.sendStatus(204);
    });
  }
  return {tools,admin,subscribe,unsubscribe,preflight};
}
