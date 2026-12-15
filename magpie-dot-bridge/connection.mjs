import {enroll} from './device.mjs';
const format=/^dbk_[A-Za-z0-9_-]{43}$/;
function normalize(value){
  const url=new URL(String(value).trim());
  if(url.protocol!=='https:'||url.username||url.password||!['/','/mcp','/mcp/'].includes(url.pathname)||url.search||url.hash)throw Error('请填写 HTTPS 网关根地址或 /mcp 地址');
  return url.origin;
}
export function binding(cfg,credential){
  const origin=normalize(credential.url),endpoint=new URL(cfg.gateway);
  if(endpoint.protocol!=='wss:'||endpoint.username||endpoint.password||'https://'+endpoint.host!==origin)throw Error('地址必须与本机设备连接器登记的网关一致');
  if(!format.test(credential.key))throw Error('请填写管理台签发的插件 Key');
  return {origin,key:credential.key};
}
export async function verify(cfg,credential,project,signal){
  const {origin,key}=binding(cfg,credential);
  const timeout=AbortSignal.timeout(10000);
  const r=await fetch(origin+'/bridge/verify',{method:'POST',headers:{'Content-Type':'application/json','X-Bridge-Key':key,...(cfg.dynamic?{Authorization:'Bearer '+cfg.token}:{})},body:JSON.stringify({device:cfg.device,project}),signal:signal?AbortSignal.any([signal,timeout]):timeout,redirect:'error',cache:'no-store'});
  if(!r.ok)throw Error(r.status===401||r.status===403?'Key 无效、过期、已撤销或不匹配该设备/项目。':'网关暂不可用，请核对服务 URL 与版本。');
  const result=await r.json();
  if(!result.id||result.device!==cfg.device||!(result.expires>Date.now()))throw Error('网关响应不完整');
  return result;
}
export function loginMethod(config){return {
  type:'api',label:'连接自托管网关 · URL + 插件 Key',
  placeholder:'https://gateway.example.org | dbk_…',
  prompts:[{type:'password',key:'connection',message:'粘贴管理台的 Magpie 连接串（URL | Key）',placeholder:'https://gateway.example.org | dbk_…'}],
  async authorize(input,{signal}={}){
    try{
      const credentials=unpack(input);
      if(!format.test(credentials.key))throw Error('请填写有效插件 Key');
      const registration=await enroll(credentials,signal);
      if(registration)return {type:'success',key:JSON.stringify({...credentials,device:registration.device}),accountId:registration.id};
      const cfg=config();
      const row=await verify(cfg,credentials,undefined,signal);
      if(!cfg.projects.some(p=>p.writable===false&&(row.project==='*'||p.project===row.project)))throw Error('Key 范围内没有本机只读项目');
      return {type:'success',key:JSON.stringify(credentials),accountId:row.id};
    }catch(e){return {type:'failed',error:/^(请填写|设备名额|地址必须|Key |网关)/.test(e.message)?e.message:'连接失败，请核对本机配置、URL 和插件 Key。'}}
  }
}}
function unpack(input){
  const raw=typeof input==='string'?input:input?.connection??input?.key??input?.apiKey??input?.bridgeKey??input?.url??'';
  const parts=String(raw).trim().split(/\s*\|\s*|\s+/);
  if(parts.length===2)return {url:normalize(parts[0]),key:parts[1]};
  if(input?.url&&input?.bridgeKey)return {url:normalize(input.url),key:input.bridgeKey.trim()};
  throw Error('请填写连接串：HTTPS 服务地址 | 插件 Key');
}
export function credentials(auth){
  try{const value=auth?.key?.trim().startsWith('{')?JSON.parse(auth.key):unpack(auth);if(format.test(value.key)&&normalize(value.url))return value}catch{}
  return null;
}
