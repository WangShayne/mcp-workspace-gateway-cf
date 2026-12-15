import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {jsonBody} from './http-body.js';
import {hash,result} from './shared.js';
const durations={A:120,B:360,C:600,D:1800,E:3600};
const laneSchema=z.enum(['A','B','C','D','E']);
export function waitMatrix(db){
  db.exec(`CREATE TABLE IF NOT EXISTS matrix_runs(owner TEXT PRIMARY KEY,run TEXT UNIQUE,tokenHash TEXT,created INTEGER,expires INTEGER);
    CREATE TABLE IF NOT EXISTS matrix_samples(id TEXT PRIMARY KEY,run TEXT,kind TEXT,lane TEXT,seconds INTEGER,created INTEGER,ended INTEGER,status TEXT,proof TEXT,acked INTEGER,context TEXT,UNIQUE(run,kind,lane));
    UPDATE matrix_samples SET status='interrupted',ended=unixepoch()*1000 WHERE status='waiting';`);
  const pending=new Map();
  const active=owner=>db.prepare('SELECT * FROM matrix_runs WHERE owner=? AND expires>?').get(owner,Date.now());
  const ctx=extra=>typeof extra._meta?.['openai/session']==='string'?hash(extra._meta['openai/session']):null;
  async function wait(owner,kind,lane,context,signal){
    const run=active(owner);if(!run)throw Error('并行等待实验未开启或已过期');
    if(pending.size>=15)throw Error('等待名额已满');
    const seconds=durations[lane];if(!seconds)throw Error('无效档位');
    if(db.prepare('SELECT 1 FROM matrix_samples WHERE run=? AND kind=? AND lane=?').get(run.run,kind,lane))throw Error('此来源的此档位已执行，不允许重试');
    const id=randomUUID(),created=Date.now();
    db.prepare("INSERT INTO matrix_samples(id,run,kind,lane,seconds,created,status,context) VALUES(?,?,?,?,?,?,'waiting',?)").run(id,run.run,kind,lane,seconds,created,context);
    let status;
    if(signal?.aborted)status='aborted';
    else status=await new Promise(resolve=>{
      const finish=s=>{if(!pending.has(id))return;pending.delete(id);clearTimeout(timer);clearInterval(control);signal?.removeEventListener('abort',abort);resolve(s)};
      const abort=()=>finish('aborted');
      const timer=setTimeout(()=>finish('returned'),seconds*1000);
      const control=setInterval(()=>{try{if(active(owner)?.run!==run.run)finish('cancelled')}catch{finish('cancelled')}},1000);
      pending.set(id,finish);signal?.addEventListener('abort',abort,{once:true});
    });
    const receipt=randomUUID(),ended=Date.now();db.prepare('UPDATE matrix_samples SET ended=?,status=?,proof=? WHERE id=?').run(ended,status,hash(receipt),id);
    return {id,lane,seconds,status,elapsedMs:ended-created,receipt,instruction:'只用 matrix_wait_confirm 确认本次回执。不重试本档，不传给其他执行线程。'};
  }
  function confirm(owner,kind,args,context){
    const run=active(owner);if(!run)throw Error('实验未开启或已过期');
    const row=db.prepare('SELECT * FROM matrix_samples WHERE id=? AND run=? AND kind=?').get(args.id,run.run,kind);
    if(!row||!row.ended||row.acked||row.proof!==hash(args.receipt))throw Error('回执无效或已确认');
    if(kind==='dot'&&row.context&&row.context!==context)throw Error('必须由发起本次等待的执行线程确认');
    db.prepare('UPDATE matrix_samples SET acked=? WHERE id=?').run(Date.now(),row.id);return {confirmed:true};
  }
  const receiptSchema=z.strictObject({id:z.string().uuid(),receipt:z.string().uuid()});
  function tools(server,user){
    server.registerTool('matrix_wait',{description:'管理员开启的独立并行等待实验：A=120、B=360、C=600、D=1800、E=3600秒。每个档位只执行一次，相互独立，一档失败不影响其他档。不得重试或操作生产任务。最长一小时，返回后由同一执行线程调用 matrix_wait_confirm。',inputSchema:z.strictObject({lane:laneSchema}),annotations:{readOnlyHint:false,destructiveHint:false}},async({lane},extra)=>result(await wait(user.sub,'dot',lane,ctx(extra),extra.signal)));
    server.registerTool('matrix_wait_confirm',{description:'确认本线程确实收到 matrix_wait 返回的回执。不重试、不确认其他线程的调用。',inputSchema:receiptSchema,annotations:{readOnlyHint:false,destructiveHint:false}},async(args,extra)=>result(confirm(user.sub,'dot',args,ctx(extra))));
  }
  function admin(app,owner,guard){
    app.get('/admin/wait-matrix',guard,(_,res)=>{
      const run=db.prepare('SELECT run,created,expires FROM matrix_runs WHERE owner=?').get(owner);
      const samples=run?db.prepare('SELECT id,kind,lane,seconds,created,ended,status,acked,substr(context,1,12) context FROM matrix_samples WHERE run=? ORDER BY kind,lane').all(run.run):[];
      res.json({run,enabled:!!active(owner),samples});
    });
    app.delete('/admin/wait-matrix',guard,(_,res)=>{db.prepare('UPDATE matrix_runs SET expires=0 WHERE owner=?').run(owner);for(const [id,finish] of pending){const row=db.prepare('SELECT run FROM matrix_samples WHERE id=?').get(id);if(row&&db.prepare('SELECT 1 FROM matrix_runs WHERE run=? AND owner=?').get(row.run,owner))finish('cancelled')}res.sendStatus(204)});
    const authenticate=(req,res,next)=>{
      const token=/^Bearer ([a-f0-9]{64})$/.exec(req.get('authorization')??'')?.[1],run=active(owner);
      if(!token||!run||run.tokenHash!==hash(token))return res.sendStatus(401);next();
    };
    // Separate restricted credential; this endpoint cannot access tasks, files or admin state.
    app.use('/wait-matrix-control',jsonBody({limit:'1kb'}),authenticate);
    app.post('/wait-matrix-control/wait',async(req,res)=>{
      const args=z.strictObject({kind:z.enum(['origin','public']),lane:laneSchema}).safeParse(req.body);if(!args.success)return res.sendStatus(400);
      const abort=new AbortController();res.once('close',()=>{if(!res.writableFinished)abort.abort()});
      try{const data=await wait(owner,args.data.kind,args.data.lane,null,abort.signal);if(!res.destroyed)res.json(data)}catch(e){if(!res.destroyed)res.status(409).json({error:e.message})}
    });
    app.post('/wait-matrix-control/confirm',(req,res)=>{
      const args=receiptSchema.extend({kind:z.enum(['origin','public'])}).safeParse(req.body);if(!args.success)return res.sendStatus(400);
      try{res.json(confirm(owner,args.data.kind,args.data,null))}catch(e){res.status(409).json({error:e.message})}
    });
  }
  return {tools,admin};
}
