import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash,result} from './shared.js';
const stages=['delay0','delay5','delay15','message'];
const boundaryStages=['delay30','delay60','delay120','delay300'];
export function waitLab(db){
  db.exec(`CREATE TABLE IF NOT EXISTS wait_lab(owner TEXT PRIMARY KEY,run TEXT,expires INTEGER);
    CREATE TABLE IF NOT EXISTS wait_samples(id TEXT PRIMARY KEY,run TEXT,stage TEXT,created INTEGER,ended INTEGER,sent INTEGER,acked INTEGER,status TEXT,proof TEXT,UNIQUE(run,stage));
    UPDATE wait_samples SET status='interrupted',ended=unixepoch()*1000 WHERE status='waiting';`);
  const columns=db.prepare('PRAGMA table_info(wait_lab)').all().map(x=>x.name);
  if(!columns.includes('mode'))db.exec("ALTER TABLE wait_lab ADD COLUMN mode TEXT NOT NULL DEFAULT 'sequence'");
  if(!columns.includes('parentEnded'))db.exec('ALTER TABLE wait_lab ADD COLUMN parentEnded INTEGER');
  db.exec('CREATE TABLE IF NOT EXISTS wait_archive(owner TEXT,run TEXT PRIMARY KEY,mode TEXT)');
  const pending=new Map();
  const current=owner=>db.prepare('SELECT * FROM wait_lab WHERE owner=? AND expires>?').get(owner,Date.now());
  const fail=s=>{throw Error(s)};
  function tools(server,user){
    const execute=async({stage},extra)=>{
      const lab=current(user.sub);if(!lab)fail('实验未开启或已过期');
      const boundary=boundaryStages.includes(stage);
      if(boundary!==(lab.mode==='boundary'))fail('等待档位与管理员开启的实验模式不匹配');
      const plan=boundary?boundaryStages:stages;
      const waitMs=stage==='message'?15000:Number(stage.slice(5))*1000;
      const rows=db.prepare('SELECT stage,acked,status FROM wait_samples WHERE run=?').all(lab.run),i=lab.mode==='detached'?(stage==='message'?0:-1):plan.indexOf(stage);
      if(rows.some(x=>x.stage===stage)||rows.length!==i||rows.some(x=>!x.acked||!['returned','released'].includes(x.status)))fail('请按顺序确认前一步；每步只允许一次，失败后停止。');
      const id=randomUUID(),created=Date.now();
      db.prepare('INSERT INTO wait_samples(id,run,stage,created,status) VALUES(?,?,?,?,?)').run(id,lab.run,stage,created,'waiting');
      if(extra.signal?.aborted){db.prepare("UPDATE wait_samples SET status='aborted',ended=? WHERE id=?").run(Date.now(),id);fail('调用已取消')}
      const status=await new Promise(resolve=>{
        const finish=state=>{if(pending.get(user.sub)?.id!==id)return;clearTimeout(timer);clearInterval(control);extra.signal?.removeEventListener('abort',abort);pending.delete(user.sub);resolve(state)};
        const abort=()=>finish('aborted');
        const timer=setTimeout(()=>finish(stage==='message'?'timeout':'returned'),waitMs);
        // Privileged SSH may signal only this bounded experiment through its SQLite metadata.
        // Only this bounded request is observed (15 seconds normally, up to 300 for boundary mode).
        const control=setInterval(()=>{
          try{
            const active=current(user.sub);
            if(!active||active.run!==lab.run){finish('cancelled');return}
            if(stage==='message'&&db.prepare('SELECT sent FROM wait_samples WHERE id=?').get(id)?.sent&&
              (active.mode!=='detached'||active.parentEnded))finish('released');
          }catch{finish('cancelled')}
        },200);
        pending.set(user.sub,{id,stage,finish});extra.signal?.addEventListener('abort',abort,{once:true});
      });
      const receipt=randomUUID(),ended=Date.now();
      db.prepare('UPDATE wait_samples SET ended=?,status=?,proof=? WHERE id=?').run(ended,status,hash(receipt),id);
      return result({id,stage,status,configuredWaitMs:waitMs,elapsedMs:ended-created,receipt,instruction:'仅调用 worker_wait_confirm 回传 id 和 receipt。若 status 不是 returned 或 released，确认后停止，不继续。'});
    };
    server.registerTool('worker_wait_probe',{description:'管理员开启的有界等待实验。按 delay0、delay5、delay15、message 顺序各调用一次，每次返回后先用 worker_wait_confirm 确认再进入下一步。最后一步最多等15秒，无生产任务，不得循环或重试。',inputSchema:z.strictObject({stage:z.enum(stages)}),annotations:{readOnlyHint:false,destructiveHint:false}},execute);
    server.registerTool('worker_wait_boundary',{description:'仅在管理员开启 boundary 模式时，按30、60、120、300秒依次进行一次普通MCP延迟返回验证。每档返回后先用 worker_wait_confirm 确认。前档失败、超时、未确认则停止，不重试、不循环、不操作生产任务。',inputSchema:z.strictObject({seconds:z.union([z.literal(30),z.literal(60),z.literal(120),z.literal(300)])}),annotations:{readOnlyHint:false,destructiveHint:false}},({seconds},extra)=>execute({stage:'delay'+seconds},extra));
    server.registerTool('worker_wait_confirm',{description:'确认已收到 worker_wait_probe 的结果。只回传该次结果中的 id、receipt，不重试、不访问文件。',inputSchema:z.strictObject({id:z.string().uuid(),receipt:z.string().uuid()}),annotations:{readOnlyHint:false,destructiveHint:false}},async({id,receipt})=>{
      const lab=current(user.sub);if(!lab)fail('实验未开启或已过期');
      const r=db.prepare('UPDATE wait_samples SET acked=? WHERE id=? AND run=? AND proof=? AND ended IS NOT NULL AND acked IS NULL').run(Date.now(),id,lab.run,hash(receipt));
      if(!r.changes)fail('回执不匹配或已确认');return result({confirmed:true});
    });
  }
  function admin(app,owner,guard){
    app.use('/admin/wait-lab',guard);
    app.get('/admin/wait-lab',(_,res)=>{
      const lab=db.prepare('SELECT * FROM wait_lab WHERE owner=?').get(owner);
      const rows=lab?db.prepare('SELECT id,stage,created,ended,sent,acked,status FROM wait_samples WHERE run=? ORDER BY created').all(lab.run):[];
      const previous=db.prepare('SELECT s.stage,s.status,s.created,s.ended,s.sent,s.acked FROM wait_samples s JOIN wait_archive a ON a.run=s.run WHERE a.owner=? ORDER BY s.created DESC LIMIT 12').all(owner);
      res.json({enabled:!!current(owner),expires:lab?.expires,mode:lab?.mode,parentEnded:lab?.parentEnded,rows,previous});
    });
    app.post('/admin/wait-lab/start',(_,res)=>{
      if(current(owner))return res.status(409).json({error:'实验已开启，请勿重复启动。'});
      pending.get(owner)?.finish('cancelled');
      db.prepare('DELETE FROM wait_samples WHERE run IN (SELECT run FROM wait_lab WHERE owner=?)').run(owner);
      db.prepare("INSERT OR REPLACE INTO wait_lab(owner,run,expires,mode) VALUES(?,?,?,'sequence')").run(owner,randomUUID(),Date.now()+20*60000);res.sendStatus(204);
    });
    app.post('/admin/wait-lab/start-detached',(_,res)=>{
      if(pending.has(owner))return res.status(409).json({error:'仍有等待中的调用，请先停止。'});
      const old=db.prepare('SELECT * FROM wait_lab WHERE owner=?').get(owner);
      if(old&&db.prepare('SELECT 1 FROM wait_samples WHERE run=? AND acked IS NULL').get(old.run)&&old.expires>Date.now())return res.status(409).json({error:'上一轮尚未确认，请先停止或等待完成。'});
      if(old)db.prepare('INSERT OR IGNORE INTO wait_archive VALUES(?,?,?)').run(owner,old.run,old.mode);
      db.prepare("INSERT OR REPLACE INTO wait_lab(owner,run,expires,mode) VALUES(?,?,?,'detached')").run(owner,randomUUID(),Date.now()+20*60000);res.sendStatus(204);
    });
    app.post('/admin/wait-lab/start-boundary',(_,res)=>{
      if(pending.has(owner))return res.status(409).json({error:'仍有等待中的调用，请先停止。'});
      const old=db.prepare('SELECT * FROM wait_lab WHERE owner=?').get(owner);
      if(old)db.prepare('INSERT OR IGNORE INTO wait_archive VALUES(?,?,?)').run(owner,old.run,old.mode);
      db.prepare("INSERT OR REPLACE INTO wait_lab(owner,run,expires,mode) VALUES(?,?,?,'boundary')").run(owner,randomUUID(),Date.now()+30*60000);res.sendStatus(204);
    });
    app.post('/admin/wait-lab/parent-ended',(_,res)=>{
      const lab=current(owner);if(lab?.mode!=='detached')return res.status(409).json({error:'请先开启单次脱离主轮次实验。'});
      db.prepare('UPDATE wait_lab SET parentEnded=coalesce(parentEnded,?) WHERE owner=?').run(Date.now(),owner);res.sendStatus(204);
    });
    app.post('/admin/wait-lab/send',(_,res)=>{
      const lab=current(owner);
      if(lab?.mode==='detached'&&!lab.parentEnded)return res.status(409).json({error:'请先人工确认主 Dot 已最终回复、结束本轮。'});
      const p=pending.get(owner);if(!current(owner)||p?.stage!=='message')return res.status(409).json({error:'没有正在等待外部消息的调用；请等 message 阶段出现后发送。'});
      db.prepare('UPDATE wait_samples SET sent=? WHERE id=?').run(Date.now(),p.id);p.finish('released');res.sendStatus(204);
    });
    app.delete('/admin/wait-lab',(_,res)=>{pending.get(owner)?.finish('cancelled');db.prepare('UPDATE wait_lab SET expires=0 WHERE owner=?').run(owner);res.sendStatus(204)});
  }
  return {tools,admin};
}
