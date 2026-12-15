import {homedir,hostname} from 'node:os';
import {join,basename,isAbsolute,relative,sep} from 'node:path';
import {mkdirSync,readFileSync,writeFileSync,renameSync,existsSync,realpathSync} from 'node:fs';
import {randomBytes,randomUUID,createHmac,createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {rootOf,startDevice,closeDevice} from './runtime.mjs';
import {setTimeout as wait} from 'node:timers/promises';
const home=process.env.DOT_BRIDGE_HOME||join(homedir(),'.dot-bridge');
const exec=promisify(execFile);
const load=p=>JSON.parse(readFileSync(p,'utf8'));
const privateFile=(file,data)=>writeFileSync(file,JSON.stringify(data,null,2),{mode:0o600,flag:'wx'});
function identity(credential,create){
  const path=join(home,'identity.json');
  if(create){mkdirSync(home,{recursive:true,mode:0o700});if(!existsSync(path))try{privateFile(path,{seed:randomBytes(32).toString('hex')})}catch(e){if(e.code!=='EEXIST')throw e}}
  const {seed}=load(path);if(!/^[a-f0-9]{64}$/.test(seed))throw Error('本机身份无效');
  const derive=purpose=>createHmac('sha256',seed).update(JSON.stringify([purpose,credential.url,credential.key])).digest();
  const device='dev_'+derive('device').toString('hex').slice(0,32);
  const dir=join(home,device),file=join(dir,'projects.json');
  return {dynamic:true,device,token:derive('proof').toString('base64url'),gateway:'wss://'+new URL(credential.url).host,home:dir,file,projects:existsSync(file)?load(file):[]};
}
export function localDevice(credential){const cfg=identity(credential,false);if(credential.device!==cfg.device)throw Error('本机身份已变化，请重新登录');return cfg}
export async function enroll(credential,signal){
  const cfg=identity(credential,true);
  const response=await fetch(credential.url+'/bridge/enroll',{method:'POST',redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(12000)]):AbortSignal.timeout(12000),headers:{'X-Bridge-Key':credential.key,Authorization:'Bearer '+cfg.token,'Content-Type':'application/json'},body:JSON.stringify({device:cfg.device,name:hostname().slice(0,100)||cfg.device,platform:process.platform+' '+process.arch,version:'0.4.1'})});
  if(response.status===409){const reason=(await response.json()).error;if(reason==='legacy')return null;throw Error('设备名额已满，请联系管理员调整上限或解绑旧设备。')}
  if(!response.ok)throw Error('Key 无效、设备已禁用或网关不支持自动注册。');
  const row=await response.json();if(!row.id||row.device!==cfg.device)throw Error('网关响应不完整');
  mkdirSync(cfg.home,{recursive:true,mode:0o700});
  return row;
}
export async function connect(cfg,check,signal){
  startDevice(cfg,async()=>{try{return !!await check()}catch(e){if(e.message.startsWith('Key '))return false;throw e}});
  for(let i=0;i<18;i++){
    await wait(200+i*25,undefined,{signal});
    const row=await check();if(row.online)return row;
  }
  throw Error('设备反向连接未建立，请检查 WSS 和网关在线状态。');
}
let selecting=false;
async function pick(hint,origin){
  const options={encoding:'utf8',windowsHide:true,env:{...process.env,DOT_BRIDGE_HINT:hint||'',DOT_BRIDGE_ORIGIN:origin}};
  // Only the local native dialog can choose a new root. No prompt text is executed.
  if(process.platform==='win32'){
    const script=`[Console]::OutputEncoding=[Text.Encoding]::UTF8;Add-Type -AssemblyName System.Windows.Forms;$f=New-Object System.Windows.Forms.FolderBrowserDialog;$f.Description='Dot Bridge - '+$env:DOT_BRIDGE_ORIGIN+' - 选择允许 Dot 只读访问的项目，不要选择用户主目录。';$f.ShowNewFolderButton=$false;if($env:DOT_BRIDGE_HINT){$f.SelectedPath=$env:DOT_BRIDGE_HINT};if($f.ShowDialog() -eq 'OK'){[Console]::Write($f.SelectedPath)}`;
    return (await exec('powershell.exe',['-NoProfile','-STA','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],options)).stdout;
  }
  if(process.platform==='darwin')return (await exec('/usr/bin/osascript',['-e','POSIX path of (choose folder with prompt ("Dot Bridge • " & (system attribute "DOT_BRIDGE_ORIGIN") & " • 允许只读访问该项目"))'],options)).stdout.trimEnd();
  return (await exec('zenity',['--file-selection','--directory','--title=Dot Bridge · '+origin+' · 选择允许只读访问的项目'],options)).stdout.trimEnd();
}
export async function selectProject(cfg,req,body,origin,signal){
  if(selecting)throw Error('本机已有目录授权窗口');selecting=true;
  try{
    const raw=req.headers.get('x-opencode-directory')??req.headers.get('x-dot-workspace');
    const hint=raw?decodeURIComponent(raw):body.metadata?.cwd??body.cwd;
    const safeHint=typeof hint==='string'&&isAbsolute(hint)&&!/^[/\\]{2}/.test(hint)&&!hint.includes('\0')?hint:'';
    let path;try{path=await pick(safeHint,origin)}catch{throw Error('未获得本机授权。请在设备桌面选择目录，Linux 需安装 zenity。')}
    if(!path||signal.aborted)throw Error('本机已取消授权。');
    const root=rootOf(path),rel=relative(root,realpathSync(home));
    if(root===realpathSync(homedir())||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep))||root.startsWith(realpathSync(home)+sep))throw Error('不能授权用户主目录、插件私有目录或其上层目录。');
    const old=cfg.projects.find(p=>p.root===root);if(old)return old.project;
    if(cfg.projects.length>=100)throw Error('项目目录数量已达到网关容量。');
    const stem=basename(root).replace(/[^\p{L}\p{N}_-]/gu,'_').slice(0,38)||'project';
    const project=stem+'_'+createHash('sha256').update(cfg.device+root).digest('hex').slice(0,10);
    cfg.projects.push({project,root,writable:false,revision:randomUUID()});
    const temp=cfg.file+'.'+randomUUID();privateFile(temp,cfg.projects);renameSync(temp,cfg.file);closeDevice();return project;
  }finally{selecting=false}
}
