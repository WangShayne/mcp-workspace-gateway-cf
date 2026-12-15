import { createHash, randomBytes } from 'node:crypto';
import { jsonBody, formBody } from './http-body.js';
import { hash } from './shared.js';
import {initPolicy,policy,until} from './policy.js';
import {initUpstreams,findProfile,profileValid,profileRevision,profileUserValid} from './upstreams.js';

// Single-owner installation. Registration can only target the official ChatGPT redirect.
const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
const official = uri => typeof uri === 'string' && (uri === redirect ||
  /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,256}$/.test(uri));
function reject(res, status, error, reason=error) {
  res.locals.reason=reason;
  return res.status(status).json({error});
}
function callback(res, issuer, q, params) {
  const url=new URL(q.redirect ?? redirect);
  url.searchParams.set('iss',issuer);
  if (q.state!==undefined) url.searchParams.set('state',q.state);
  for (const [name,value] of Object.entries(params)) url.searchParams.set(name,value);
  res.locals.reason=params.error??'authorized';
  return res.redirect(303,url.href);
}
const scopes = ['workspace:read','workspace:write'];
const random = () => randomBytes(32).toString('base64url');
const supported = ['none','client_secret_post','client_secret_basic'];
export function ownerLogin(app, db, auth, { manageTimers = true } = {}) {
  initPolicy(db);initUpstreams(db);
  const issuer = auth.issuer;
  if (new URL(issuer).origin !== issuer || auth.resource !== `${issuer}/mcp`) throw Error('Invalid issuer');
  db.exec(`CREATE TABLE IF NOT EXISTS oauth(id TEXT PRIMARY KEY,kind TEXT,payload TEXT,expires INTEGER)`);
  const save = (kind,value,ttl) => {
    const raw = random();
    db.prepare('INSERT INTO oauth VALUES(?,?,?,?)').run(hash(raw),kind,JSON.stringify(value),until(ttl));
    return raw;
  };
  const get=(kind,key) => {
    if (typeof key!=='string') return null;
    const row=db.prepare('SELECT payload FROM oauth WHERE id=? AND kind=? AND expires>?').get(hash(key),kind,Date.now());
    return row ? JSON.parse(row.payload) : null;
  };
  const consume=key=>db.prepare('DELETE FROM oauth WHERE id=?').run(hash(key));
  const cleanup=()=>db.prepare('DELETE FROM oauth WHERE expires<=?').run(Date.now());
  if (manageTimers) setInterval(cleanup,600000).unref();
  app.get('/.well-known/oauth-authorization-server',(_,res)=>res.set('Cache-Control','no-store').json({issuer,authorization_response_iss_parameter_supported:true,authorization_endpoint:issuer+'/authorize',token_endpoint:issuer+'/token',registration_endpoint:issuer+'/register',response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],scopes_supported:scopes,token_endpoint_auth_methods_supported:supported,code_challenge_methods_supported:['S256']}));
  app.use(['/register','/authorize','/token'],(_,res,next)=>{res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'"});next();});
  app.post('/register',jsonBody({limit:'8kb'}),(req,res)=>{
    const b=req.body, method=b?.token_endpoint_auth_method??'client_secret_basic';
    const redirects=b?.redirect_uris;
    if (!Array.isArray(redirects)||redirects.length<1||redirects.length>8||!redirects.every(official)) return reject(res,400,'invalid_redirect_uri');
    if (!supported.includes(method)) return reject(res,400,'invalid_client_metadata','unsupported_auth_method');
    res.locals.reason=redirects.every(uri=>uri===redirect)?'fixed_callback':'dynamic_callback';
    if (db.prepare("SELECT count(*) n FROM oauth WHERE kind='client'").get().n>=500) return res.sendStatus(429);
    const secret=method==='none'?undefined:random();
    const {client:ttl}=policy(db);
    const client_id=save('client',{secret:secret?hash(secret):null,redirects},ttl);
    res.status(201).json({client_id,client_secret:secret,client_secret_expires_at:secret?(ttl?Math.floor(Date.now()/1000)+ttl:0):undefined,redirect_uris:redirects,grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:method});
  });
  app.get('/authorize',(req,res)=>{
    const q=req.query;
    const client=get('client',q.client_id);
    // No redirect until the destination matches this client's registration exactly.
    if (!client) return reject(res,400,'invalid_client');
    if (!official(q.redirect_uri)||!(client.redirects??[redirect]).includes(q.redirect_uri)) return reject(res,400,'invalid_request','redirect_mismatch');
    const request={client:q.client_id,redirect:q.redirect_uri};
    const fail=error=>callback(res,issuer,request,{error});
    if (typeof q.state!=='string'||q.state.length>2048) return fail('invalid_request');
    request.state=q.state;
    if (q.response_type!=='code') return fail('unsupported_response_type');
    if (q.code_challenge_method!=='S256'||typeof q.code_challenge!=='string'||!/^[-_a-zA-Z0-9]{43}$/.test(q.code_challenge)) return fail('invalid_request');
    const resource=q.resource??auth.resource;
    const minimal=resource===auth.resource+'-minimal';
    if (!minimal && resource!==auth.resource) return fail('invalid_target');
    request.resource=resource;
    const requested=String(q.scope||'workspace:read').split(' ');
    const scope=scopes.filter(s=>requested.includes(s)&&(!minimal||s==='workspace:read')).join(' ');
    if (!scope.includes('workspace:read')) return fail('invalid_scope');
    const nonce=save('consent',{...request,challenge:q.code_challenge,scope},300);
    // A no-referrer form can send Origin: null. Keep the origin on same-site POST only.
    res.set('Referrer-Policy','same-origin').type('html').send(`<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>项目网关授权</title><h1>连接 ChatGPT</h1><p>仅当你刚刚在 ChatGPT 发起连接时才继续。仅授权你自己的账号。</p><p>${minimal?'仅用于极简诊断，允许查询服务是否在线，无法访问设备或文件。':'允许列出设备、读取登记项目和领取任务、汇报进度与结果。'}${minimal?'':scope.includes('workspace:write')?'可提交修改，实际文件写入仍需本机审批；通用本地工具仍按各自权限与审批规则执行。':'本次不授予 workspace:write 文件写入权限；通用本地工具仍按各自权限与审批规则执行。'}</p><p>请输入在管理后台新建的此 Dot 独立 MCP 授权码（mcp_…）；不要输入 ChatGPT 密码。</p><form method="post" action="/authorize"><input type="hidden" name="nonce" value="${nonce}"><label>此 Dot 独立 MCP 授权码 <input type="password" name="password" autocomplete="off" required></label> <button>确认授权</button></form></html>`);
  });
  const form=formBody({limit:'8kb'});
  app.post('/authorize',form,(req,res)=>{
    const q=get('consent',req.body?.nonce);
    const deny=(reason,message)=>{
      res.locals.reason=reason;
      return res.status(403).type('text').send(message+' 请关闭此窗口，回到 ChatGPT 重新点击 Connect。');
    };
    if (req.headers.origin!==issuer) return deny('origin_mismatch','授权页面来源不匹配。');
    if (!q) return deny('consent_expired_or_invalid','本次授权请求已过期、已使用或无效。');
    const password=typeof req.body.password==='string'?req.body.password.trim():'';
    const profile=findProfile(db,password);
    if (!profile||!profileValid(db,profile)) return deny('invalid_password','授权码不正确或已失效。请使用此 Dot 独立 MCP 授权码（mcp_…），而非 ChatGPT 密码。');
    consume(req.body.nonce);
    return callback(res,issuer,q,{code:save('code',{...q,profile,profileVersion:profileRevision(db,profile)},90)});
  });
  app.post('/token',form,(req,res)=>{
    const b=req.body??{};
    let client=b.client_id, password=b.client_secret;
    if (req.headers.authorization?.startsWith('Basic ')) [client,password]=Buffer.from(req.headers.authorization.slice(6),'base64').toString().split(':');
    const c=get('client',client);
    if (!c || (c.secret && c.secret!==hash(String(password)))) return res.status(401).json({error:'invalid_client'});
    const refresh=b.grant_type==='refresh_token', raw=refresh?b.refresh_token:b.code;
    const q=get(refresh?'refresh':'code',raw),profile=q?.profile;
    if (!q||!profileValid(db,profile)||!profileUserValid(db,{profile,profileVersion:q.profileVersion})||q.client!==client||(b.resource&&b.resource!==(q.resource??auth.resource))||(!refresh&&(b.grant_type!=='authorization_code'||b.redirect_uri!==(q.redirect??redirect)||typeof b.code_verifier!=='string'||createHash('sha256').update(b.code_verifier).digest('base64url')!==q.challenge))) return res.status(400).json({error:'invalid_grant'});
    consume(raw);
    const grant={client,scope:q.scope,resource:q.resource??auth.resource,profile,profileVersion:q.profileVersion===undefined?1:q.profileVersion};
    const ttl=policy(db);
    const tokens={access_token:save('access',grant,ttl.access),token_type:'Bearer',...(ttl.access?{expires_in:ttl.access}:{}),refresh_token:save('refresh',grant,ttl.refresh),scope:q.scope};
    if (!refresh) db.prepare('UPDATE dot_profiles SET authorized=? WHERE id=? AND revoked IS NULL').run(Date.now(),grant.profile);
    res.json(tokens);
  });
  const verify=(token,resource)=>{
    const grant=get('access',token),profile=grant?.profile;
    if (!grant || !profileValid(db,profile) || !profileUserValid(db,{profile,profileVersion:grant.profileVersion}) || (grant.resource??auth.resource)!==resource) throw Error('Invalid token');
    return {sub:auth.subject,write:grant.scope.split(' ').includes('workspace:write'),profile,profileVersion:grant.profileVersion===undefined?1:grant.profileVersion};
  };
  verify.cleanup=cleanup;
  return verify;
}
