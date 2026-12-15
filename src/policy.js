import {z} from 'zod';
import {jsonBody} from './http-body.js';
import {hash,tx} from './shared.js';

// Zero means no gateway expiry. Keep a finite SQLite timestamp for old readers.
export const indefinite=253402300799000;
export const until=(seconds,now=Date.now())=>seconds?now+seconds*1000:indefinite;
const seconds=z.number().int().min(0).max(3153600000);
const schema=z.strictObject({access:seconds,refresh:seconds,client:seconds,login:seconds,remember:seconds,events:seconds,binding:seconds});
const initial={access:0,refresh:0,client:0,login:0,remember:0,events:0,binding:0};
export function initPolicy(db){db.exec('CREATE TABLE IF NOT EXISTS gateway_policy(id INTEGER PRIMARY KEY,settings TEXT NOT NULL)')}
export function policy(db){
  const row=db.prepare('SELECT settings FROM gateway_policy WHERE id=1').get();
  return row?schema.parse({...initial,...JSON.parse(row.settings)}):initial;
}
function grants(db,auth){
  const groups=new Map();
  for(const row of db.prepare("SELECT id,kind,payload,expires FROM oauth WHERE kind IN ('access','refresh') AND expires>?").all(Date.now())){
    const g=JSON.parse(row.payload),resource=g.resource??auth.resource,key=hash(JSON.stringify([g.client,resource]));
    if(!groups.has(key))groups.set(key,{id:key,resource:resource===auth.resource?'正式入口':'极简入口',access:0,refresh:0,rows:[]});
    const item=groups.get(key);item[row.kind]=Math.max(item[row.kind],row.expires);item.rows.push({id:row.id,kind:row.kind});
  }
  return [...groups.values()];
}
export function policyAdmin(app,env,requireAdmin){
  const {db,cfg}=env;initPolicy(db);
  app.use('/admin/policy',requireAdmin);
  app.get('/admin/policy',(_,res)=>res.json({settings:policy(db),grants:grants(db,cfg.auth).map(({rows,...g})=>g)}));
  app.put('/admin/policy',jsonBody({limit:'2kb'}),(req,res)=>{
    const input=z.strictObject({settings:schema,applyExisting:z.boolean()}).safeParse(req.body);
    if(!input.success)return res.status(400).json({error:'请填写有效的非负整数时长，最长 100 年。'});
    const {settings,applyExisting}=input.data,now=Date.now();
    tx(db,()=>{
      db.prepare('INSERT OR REPLACE INTO gateway_policy VALUES(1,?)').run(JSON.stringify(settings));
      if(applyExisting)for(const kind of ['access','refresh','client'])db.prepare('UPDATE oauth SET expires=? WHERE kind=? AND expires>?').run(until(settings[kind],now),kind,now);
    });
    res.sendStatus(204);
  });
  app.delete('/admin/policy/grants/:id',(req,res)=>{
    const group=grants(db,cfg.auth).find(g=>g.id===req.params.id);
    if(!group)return res.sendStatus(404);
    const remove=db.prepare("DELETE FROM oauth WHERE id=? AND kind IN ('access','refresh')");
    for(const row of group.rows)remove.run(row.id);
    res.sendStatus(204);
  });
}
