// Session associations and turn references never leave this computer.
import {readFileSync,existsSync,mkdirSync} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import {join} from 'node:path';
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const day=86400000;
const stores=new Map();
export async function sessionStore(root){
  if(!stores.has(root))stores.set(root,open(root).catch(e=>{stores.delete(root);throw e}));
  return stores.get(root);
}
async function open(root){
  const Database=process.versions.bun?(await import('bun:sqlite')).Database:(await import('node:sqlite')).DatabaseSync;
  const dir=join(root,'.local'),tasks=join(dir,'tasks');mkdirSync(dir,{recursive:true,mode:0o700});
  const db=new Database(join(dir,'dot-sessions.sqlite'));
  db.exec(`PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS sessions(sid TEXT PRIMARY KEY,device TEXT,project TEXT,dir TEXT,updated INTEGER);
    CREATE TABLE IF NOT EXISTS turns(task TEXT PRIMARY KEY,sid TEXT,model TEXT,question TEXT,state TEXT,created INTEGER);
    CREATE INDEX IF NOT EXISTS turn_order ON turns(sid,created DESC);
    CREATE TABLE IF NOT EXISTS workspaces(device TEXT,dir TEXT,project TEXT,updated INTEGER,PRIMARY KEY(device,dir));
    CREATE TABLE IF NOT EXISTS answers(task TEXT PRIMARY KEY,digest TEXT);
    CREATE INDEX IF NOT EXISTS answer_match ON answers(digest);
    CREATE TABLE IF NOT EXISTS session_overrides(sid TEXT PRIMARY KEY,effort TEXT,updated INTEGER);`);
  const sql=t=>db.prepare(t);
  const turnCols=sql('PRAGMA table_info(turns)').all().map(c=>c.name);
  if(!turnCols.includes('effort'))db.exec('ALTER TABLE turns ADD COLUMN effort TEXT');
  if(!turnCols.includes('preference'))db.exec('ALTER TABLE turns ADD COLUMN preference TEXT');
  const binding=sid=>sql('SELECT device,project,dir FROM sessions WHERE sid=?').get(sid);
  const transaction=fn=>{db.exec('BEGIN IMMEDIATE');try{const v=fn();db.exec('COMMIT');return v}catch(e){db.exec('ROLLBACK');throw e}};
  const resultPath=t=>join(tasks,t+'.result');
  function reconcile(sid){
    const row=sql("SELECT task,created FROM turns WHERE sid=? AND state='pending'").get(sid);
    if(!row)return;
    if(existsSync(resultPath(row.task)))finish(row.task);
    else if(Date.now()-row.created>=day)finish(row.task,'expired');
    else return row.task;
  }
  function finish(task,state='done',answer){
    if(state==='done')sql('INSERT OR REPLACE INTO answers VALUES(?,?)').run(task,hash((answer??readFileSync(resultPath(task),'utf8')).trim()));
    sql('UPDATE turns SET state=? WHERE task=?').run(state,task);
  }
  function associate(device,dir,project){sql('INSERT OR REPLACE INTO workspaces VALUES(?,?,?,?)').run(device,dir,project,Date.now())}
  function confirmed(target,q,a){return !!sql('SELECT 1 FROM answers a JOIN turns t ON t.task=a.task JOIN sessions s ON t.sid=s.sid WHERE a.digest=? AND t.question=? AND s.device=? AND s.dir=? AND s.project=? LIMIT 1').get(hash(a.trim()),q.slice(0,3000),target.device,target.dir,target.project)}
  function lastConfig(sid){
    const row=sql("SELECT task,model,preference,effort FROM turns WHERE sid=? AND state='done' ORDER BY created DESC LIMIT 1").get(sid);
    return row?{taskId:row.task,model:row.model,preference:row.preference??row.model,reasoningEffort:row.effort??null}:null;
  }
  function start(sid,target,question,model,{preference=model,reasoningEffort=null}={}){return transaction(()=>{
    const {device,project,dir}=target,old=binding(sid);
    if(old&&(old.device!==device||old.project!==project||old.dir!==dir))throw Error('binding_conflict');
    if(reconcile(sid))throw Error('still_running');
    const task=randomUUID(),now=Date.now();
    sql('INSERT OR REPLACE INTO sessions VALUES(?,?,?,?,?)').run(sid,device,project,dir,now);
    sql("INSERT INTO turns(task,sid,model,question,state,created,effort,preference) VALUES(?,?,?,?,'pending',?,?,?)").run(task,sid,model,question.slice(0,3000),now,reasoningEffort,preference);
    return task;
  })}
  function history(sid,limit=4){
    const items=[];
    for(const row of sql("SELECT task,question FROM turns WHERE sid=? AND state='done' ORDER BY created DESC LIMIT ?").all(sid,Math.max(1,Math.min(12,limit)))){
      if(!existsSync(resultPath(row.task)))continue;
      items.unshift({question:row.question,answer:readFileSync(resultPath(row.task),'utf8').slice(0,4000)});
    }
    return items;
  }
  const pendingInfo=sid=>sql("SELECT task,model,preference,effort,question,created FROM turns WHERE sid=? AND state='pending' ORDER BY created DESC LIMIT 1").get(sid);
  const lastDone=sid=>sql("SELECT task,model,preference,effort,question,created FROM turns WHERE sid=? AND state='done' ORDER BY created DESC LIMIT 1").get(sid);
  const getEffortOverride=sid=>sql('SELECT effort FROM session_overrides WHERE sid=?').get(sid)?.effort??null;
  function setEffortOverride(sid,effort){
    if(effort)sql('INSERT OR REPLACE INTO session_overrides VALUES(?,?,?)').run(sid,effort,Date.now());
    else sql('DELETE FROM session_overrides WHERE sid=?').run(sid);
  }
  function cancelPending(sid){
    const row=sql("SELECT task FROM turns WHERE sid=? AND state='pending' ORDER BY created DESC LIMIT 1").get(sid);
    if(!row)return null;
    sql("UPDATE turns SET state='cancelled' WHERE task=?").run(row.task);
    return row.task;
  }
  return {binding,start,finish,reconcile,history,associate,confirmed,lastConfig,pendingInfo,lastDone,getEffortOverride,setEffortOverride,cancelPending};
}
export function identify(req,body,namespace){
  const pairs=['x-opencode-session','x-session-id','x-session-affinity','session_id','session-id','x-session-key','x-conversation-id','conversation_id','x-codex-session-id','x-client-request-id','x-dot-session-id'].map(k=>[k,req.headers.get(k)]);
  pairs.push(['metadata.session_id',body.metadata?.session_id],['metadata.conversation_id',body.metadata?.conversation_id],['prompt_cache_key',body.prompt_cache_key]);
  const entry=pairs.find(([,v])=>typeof v==='string'&&v.trim()&&v.length<=512);
  const client=req.headers.get('x-dot-client')||req.headers.get('x-client-name')||req.headers.get('user-agent')||'unknown';
  return entry?{sid:hash([namespace,client,...entry]),source:entry[0]}:{sid:randomUUID(),source:null};
}
