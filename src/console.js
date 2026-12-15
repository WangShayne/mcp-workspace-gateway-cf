import { randomBytes, timingSafeEqual, scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import {jsonBody} from './http-body.js';
import {policy,policyAdmin,until} from './policy.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { hash,tx,gatewayVersion } from './shared.js';
import {dotAdmin,activeDot,profileOf,selected} from './upstreams.js';

const scryptAsync=promisify(scrypt);
const enc=new TextEncoder();
async function derivePassword(password,salt){
  if(typeof salt==='string'&&salt.startsWith('pbkdf2$')){
    const [,iterStr,hexSalt]=salt.split('$');
    const iterations=Number(iterStr);
    if(!Number.isInteger(iterations)||iterations<10000||!hexSalt)throw Error('Invalid salt');
    const key=await globalThis.crypto.subtle.importKey('raw',enc.encode(password),'PBKDF2',false,['deriveBits']);
    const bits=await globalThis.crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:enc.encode(hexSalt),iterations},key,256);
    return Buffer.from(bits);
  }
  return scryptAsync(password,salt,64);
}
let embedded='';
let adminHtml='';
export function setTemplates({workspaceHtml,adminHtml:adminPage}){
  if(typeof workspaceHtml==='string'){
    embedded=workspaceHtml.replace('data-mode="admin"','data-mode="widget"').replace(/<!--private-->[\s\S]*?<!--end-->/,'').replace(/\/\*private\*\/[\s\S]*?\/\*end\*\//,'');
  }
  if(typeof adminPage==='string') adminHtml=adminPage;
}
const widget='ui://widget/workspace-v1.html';
const mimeType='text/html;profile=mcp-app';
const titles={call_local_tool:'调用客户端工具',get_local_tool_result:'取得客户端工具结果',matrix_wait:'独立并行长等待',matrix_wait_confirm:'确认并行等待',worker_wait_boundary:'长等待边界验证',complete_and_wait:'交付并等待下一条',worker_wait_probe:'有界等待实验',worker_wait_confirm:'确认等待结果',worker_probe_register:'登记子代理实验',worker_probe_reply:'回传实验挑战',list_workspaces:'查询设备和项目',bind_workspace:'绑定项目',current_workspace:'查看当前绑定',unbind_workspace:'解除绑定',list_files:'列出文件',read_file:'读取文件',propose_patch:'预览修改',apply_patch:'应用已审批修改',get_pending_tasks:'查询待办',claim_task:'领取任务',report_progress:'汇报进度',complete_task:'交付结果',open_workspace:'打开工作台',gateway_status:'查看网关状态',list_available_tools:'列出服务端工具',list_subscriptions:'查询事件订阅',get_connection_info:'查看连接权限'};
const history=[];
export function record(row){
  history.unshift({time:Date.now(),...row});
  if(history.length>100) history.pop();
}
export function toolName(name){return typeof name==='string'&&Object.hasOwn(titles,name)?name:'unknown';}

export class WorkspaceServer extends McpServer {
  catalog=[];
  constructor(){super({name:'workspace-gateway',version:gatewayVersion});}
  registerTool(name,config,handler){
    const readOnly=!!config.annotations?.readOnlyHint;
    const scopes=['workspace:read'];
    if(['propose_patch','apply_patch'].includes(name))scopes.push('workspace:write');
    const ui={visibility:['model','app'],...config._meta?.ui};
    // Do not let an embedded component initiate writes or file reads.
    if(!['open_workspace','gateway_status','list_workspaces','list_available_tools','list_subscriptions','get_connection_info','current_workspace'].includes(name))ui.visibility=['model'];
    const title=titles[name]??name;
    const annotations={openWorldHint:false,destructiveHint:false,idempotentHint:readOnly,...config.annotations};
    const meta={securitySchemes:[{type:'oauth2',scopes}],...config._meta,ui};
    this.catalog.push({name,title,description:config.description,readOnly,scopes});
    return super.registerTool(name,{...config,title,annotations,_meta:meta},handler);
  }
}
export function overview({db,cfg,online,jobs,pluginAccess},user,tools,admin=false){
  const routed=cfg.auth.mode==='owner',canView=admin||!routed||activeDot(db,user);
  const devices=(canView?[...cfg.devices,...(pluginAccess?.devices()??[])]:[]).filter(d=>d.owner===user.sub).map(d=>{
    const link=online.get(d.device);
    return {...(admin&&d.keyId?{dynamic:true,name:d.name,platform:d.platform,version:d.version,keyLabel:d.keyLabel,disabled:!!d.disabled,blocked:!!d.keyDisabled||!!d.revoked||d.expires<=Date.now()}:{}),device:d.device,online:!!link,projects:(link?.projects??[]).map(p=>({project:p.project,writable:user.write&&p.writable}))};
  });
  const subscriptions=jobs?(routed?db.prepare('SELECT s.id,s.expires,r.profile FROM subscriptions s JOIN dot_routes r ON r.sub=s.id WHERE s.owner=? AND s.expires>? ORDER BY s.expires').all(user.sub,Date.now()).filter(s=>admin||s.profile===profileOf(user)):db.prepare('SELECT expires FROM subscriptions WHERE owner=? AND expires>? ORDER BY expires').all(user.sub,Date.now())).map(s=>({name:'work.ready',expires:s.expires,...(routed?{profile:s.profile,dot:db.prepare('SELECT label FROM dot_profiles WHERE id=?').get(s.profile)?.label??'未知入口'}:{}),...(admin&&s.id?{id:s.id}:{})})):[];
  if(jobs){const probe=db.prepare('SELECT expires FROM worker_lab WHERE owner=? AND dest IS NOT NULL AND expires>?').get(user.sub,Date.now());if(probe)subscriptions.push({name:'worker.probe',expires:probe.expires})}
  const tasks={ready:0,running:0,done:0};
  if(jobs&&canView)for(const row of db.prepare('SELECT status,count(*) n FROM jobs WHERE owner=? AND expires>? GROUP BY status').all(user.sub,Date.now())) tasks[row.status]=row.n;
  const status={version:gatewayVersion,updated:Date.now(),online:devices.filter(d=>d.online).length,registered:devices.length,tools:tools.length,events:jobs?['work.ready','worker.probe']:[],subscriptions:subscriptions.length,workSubscriptions:subscriptions.filter(s=>s.name==='work.ready'&&(!routed||!admin||s.profile===selected(db))).length,tasks};
  return {status,devices,subscriptions,tools,...(routed&&admin?{activeDot:selected(db)}:{})};
}
export function diagnostics(server,env,user,binding){
  const data=()=>overview(env,user,server.catalog);
  const ui={resourceUri:widget,visibility:['model','app']};
  for(const [name,description,fn] of [
    ['open_workspace','Open Workspace Gateway dashboard. 打开工作台，查看在线设备、项目、任务、订阅与工具。',extra=>({...data(),binding:binding(extra)})],
    ['gateway_status','查询实时在线数量、任务统计及订阅状态。',()=>data().status],
    ['list_available_tools','列出该网关注册的工具，不代表客户端已加载。',()=>({tools:server.catalog})],
    ['list_subscriptions','列出当前用户有效的事件订阅及到期时间，不含回调地址。',()=>({subscriptions:data().subscriptions})],
    ['get_connection_info','查看此次调用的连接权限与会话标识可用性，不返回密钥。',extra=>({scopes:user.write?['workspace:read','workspace:write']:['workspace:read'],hasSession:!!extra._meta?.['openai/session'],...(env.cfg.auth.mode==='owner'?{dot:{profile:profileOf(user),label:env.db.prepare('SELECT label FROM dot_profiles WHERE id=?').get(profileOf(user))?.label??'未知入口',current:activeDot(env.db,user)}}:{}),binding:binding(extra)})]
  ]){
    server.registerTool(name,{description,inputSchema:{},annotations:{readOnlyHint:true},_meta:name==='open_workspace'?{ui,'openai/outputTemplate':widget,'openai/widgetAccessible':true}:{}},async (_,extra)=>{
      const value=fn(extra);
      return {structuredContent:value,content:[{type:'text',text:JSON.stringify(value)}]};
    });
  }
  server.registerResource('workspace',widget,{mimeType,description:'Workspace Gateway 工作台'},async uri=>({contents:[{uri:uri.href,mimeType,text:embedded,_meta:{ui:{prefersBorder:true,csp:{connectDomains:[],resourceDomains:[]}}}}]}));
}

export function dashboard(app,env,catalog){
  const {auth}=env.cfg;
  const {db}=env;
  db.exec(`CREATE TABLE IF NOT EXISTS admin_login(owner TEXT PRIMARY KEY,salt TEXT,digest TEXT);
    CREATE TABLE IF NOT EXISTS admin_sessions(id TEXT PRIMARY KEY,owner TEXT,expires INTEGER,created INTEGER);`);
  const cookie='__Host-workspace';
  const options={secure:true,httpOnly:true,sameSite:'strict',path:'/'};
  const sid=req=>hash(req.headers.cookie?.match(/(?:^|;\s*)__Host-workspace=([a-f0-9]{64})(?:;|$)/)?.[1]??'');
  const current=req=>db.prepare('SELECT expires FROM admin_sessions WHERE id=? AND owner=? AND expires>?').get(sid(req),auth.subject,Date.now());
  const valid=req=>!!current(req);
  const stored=()=>db.prepare('SELECT salt,digest FROM admin_login WHERE owner=?').get(auth.subject);
  const forget=req=>db.prepare('DELETE FROM admin_sessions WHERE id=?').run(sid(req));
  const forgetAll=()=>db.prepare('DELETE FROM admin_sessions WHERE owner=?').run(auth.subject);
  let checking=false;
  async function confirmPassword(req,res,next){
    if(checking)return res.sendStatus(429);
    checking=true;
    try{
      const password=req.body?.password,entry=stored();
      if(typeof password!=='string'||password.length>256)return res.sendStatus(403);
      let matched=false;
      if(entry){
        const derived=await derivePassword(password,entry.salt);
        const expected=Buffer.from(entry.digest,'hex');
        matched=derived.length===expected.length&&timingSafeEqual(derived,expected);
      }else{
        matched=timingSafeEqual(Buffer.from(hash(password.trim())),Buffer.from(auth.loginHash));
      }
      if(!matched||entry?.digest!==stored()?.digest)return res.sendStatus(403);
      next();
    }finally{checking=false}
  }
  const owner={sub:auth.subject,write:true};
  console.info('MCP catalog',catalog.length,catalog.map(t=>t.name).join(','),'events:',env.jobs?'work.ready':'off');
  app.use('/admin',(req,res,next)=>{
    res.set({'Cache-Control':'no-store','Referrer-Policy':'same-origin','Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});
    if(req.method!=='GET' && req.headers.origin!==auth.issuer)return res.sendStatus(403);
    next();
  });
  app.get('/admin',(_,res)=>res.type('html').send(adminHtml));
  env.pluginAccess?.admin(valid);
  app.post('/admin/login',jsonBody({limit:'2kb'}),confirmPassword,(req,res)=>{
    const remember=req.body.remember===true,now=Date.now();
    const expires=until(policy(db)[remember?'remember':'login'],now);
    db.prepare('DELETE FROM admin_sessions WHERE expires<=?').run(now);forget(req);
    db.prepare('DELETE FROM admin_sessions WHERE id IN (SELECT id FROM admin_sessions WHERE owner=? ORDER BY created DESC LIMIT -1 OFFSET 9)').run(auth.subject);
    const value=randomBytes(32).toString('hex');
    db.prepare('INSERT INTO admin_sessions VALUES(?,?,?,?)').run(hash(value),auth.subject,expires,now);
    res.cookie(cookie,value,{...options,...(remember?{expires:new Date(expires)}:{})}).sendStatus(204);
  });
  app.post('/admin/logout',(req,res)=>{forget(req);res.clearCookie(cookie,options).sendStatus(204)});
  const requireAdmin=(req,res,next)=>valid(req)?next():res.sendStatus(401);
  policyAdmin(app,env,requireAdmin);
  dotAdmin(app,env,requireAdmin);
  env.jobs?.execution?.admin({app,requireAdmin});
  env.jobs?.probe.admin(app,auth.subject,requireAdmin);
  env.jobs?.channel.admin(requireAdmin);
  app.post('/admin/logout-all',requireAdmin,(_,res)=>{forgetAll();res.clearCookie(cookie,options).sendStatus(204)});
  app.post('/admin/password',requireAdmin,jsonBody({limit:'4kb'}),confirmPassword,async(req,res)=>{
    const next=req.body.newPassword;
    if(typeof next!=='string'||next.length<12||next.length>128||next.trim()!==next||next===req.body.password.trim()||hash(next)===auth.loginHash)return res.status(400).json({error:'请使用新的独立密码，12–128 个字符，首尾不留空格。'});
    const salt='pbkdf2$100000$'+randomBytes(20).toString('hex'),digest=(await derivePassword(next,salt)).toString('hex');
    if(!valid(req))return res.sendStatus(401);
    tx(db,()=>{
      db.prepare('INSERT OR REPLACE INTO admin_login VALUES(?,?,?)').run(auth.subject,salt,digest);
      forgetAll();
    });
    res.clearCookie(cookie,options).sendStatus(204);
  });
  app.get('/admin/status',(req,res)=>{
    if(!valid(req))return res.sendStatus(401);
    const recent=env.jobs?env.db.prepare('SELECT device,project,status,expires FROM jobs WHERE owner=? AND expires>? ORDER BY expires DESC LIMIT 50').all(owner.sub,Date.now()):[];
    res.json({...overview(env,owner,catalog,true),history,recent,keysEnabled:!!env.pluginAccess,loginExpires:current(req).expires,customPassword:!!stored()});
  });
}
