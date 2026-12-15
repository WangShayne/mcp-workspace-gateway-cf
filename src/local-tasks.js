import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { projectId, result } from './shared.js';
import {nativeTools} from '../magpie-dot-bridge/native-tools.mjs';
import {executionStore} from '../magpie-dot-bridge/execution.mjs';
const native=nativeTools();
const executions=executionStore();

const dir='.local/tasks';
export function parseExecReceipt(raw){
  if(typeof raw!=='string')return null;
  const s=raw.trim();
  if(/^DOT_EXEC_BLOCKED(?:\s*\||\s*:|\s+)/i.test(s))return {kind:'blocked',reason:s.replace(/^DOT_EXEC_BLOCKED(?:\s*\||\s*:|\s+)/i,'').trim()||'native_blocked',raw:s};
  if(!/^DOT_EXEC_RECEIPT(?:\s*\||\s+)/i.test(s))return null;
  const fields={};
  for(const part of s.replace(/^DOT_EXEC_RECEIPT(?:\s*\||\s+)/i,'').split(/[|,\n;]+/)){
    const m=/^\s*([a-zA-Z_]+)\s*[:=]\s*["']?([^"'\s|;,]+)["']?\s*$/.exec(part);
    if(m)fields[m[1].toLowerCase()]=m[2].trim().toLowerCase();
  }
  const model=fields.model??null,effort=fields.effort??fields.reasoning_effort??null;
  return model?{kind:'receipt',model,effort,subagent:fields.subagent??null,raw:s}:null;
}
function readLatestReceipt(jsonlPath){
  if(!fs.existsSync(jsonlPath))return null;
  let latest=null;
  for(const line of fs.readFileSync(jsonlPath,'utf8').split('\n')){
    if(!line.trim())continue;
    try{const rec=parseExecReceipt(JSON.parse(line).text);if(rec)latest=rec}catch{}
  }
  return latest;
}
export async function submit(cfg,project,prompt,session=randomUUID(),model='auto',taskDir=dir,{key=process.env.DOT_BRIDGE_KEY,taskId=randomUUID(),sessionId,executionConfig,execution}={}) {
  if (!cfg.projects.some(p=>p.project===project)||!prompt?.trim()||prompt.length>24000) throw Error('项目未配置或任务为空、过长');
  z.string().uuid().parse(taskId);
  fs.mkdirSync(taskDir,{recursive:true,mode:0o700});
  if(execution){const s=executions.assertActive(taskDir,taskId);if(execution.protocol!==1||execution.rootTaskId!==taskId||execution.revision!==s.revision||execution.controlToken!==s.controlToken||JSON.stringify(executions.normalizeSpec(execution.spec))!==JSON.stringify(s.spec))throw Error('Execution dispatch state mismatch')}
  const storedConfig=executionConfig??{modelId:model,model,reasoningEffort:null,configChanged:false,runtimeSwitchStrategy:'modify_in_place_if_supported_else_spawn_new_subagent'};
  fs.writeFileSync(`${taskDir}/${taskId}.json`,JSON.stringify({project,prompt,session,model,executionConfig:storedConfig,...(execution?{execution,rootTaskId:taskId}:{}),device:cfg.device,revision:cfg.projects.find(p=>p.project===project)?.revision}),{flag:'wx',mode:0o600});
  const url=new URL(cfg.gateway);
  if (!(url.protocol==='wss:' || (url.protocol==='ws:' && url.hostname==='127.0.0.1'))) throw Error('需要安全连接');
  url.protocol=url.protocol==='wss:'?'https:':'http:';
  url.pathname=`/dispatch/${cfg.device}`;url.search='';url.hash='';
  const baseBody={taskId,project,...(sessionId?{sessionId}:{})};
  const extraBody=executionConfig?{
    model:executionConfig.model,
    modelId:executionConfig.modelId,
    ...(executionConfig.reasoningEffort!=null?{reasoningEffort:executionConfig.reasoningEffort}:{}),
    ...(executionConfig.configChanged?{
      configChanged:true,
      ...(executionConfig.previousModel?{previousModel:executionConfig.previousModel}:{}),
      ...(executionConfig.previousModelId?{previousModelId:executionConfig.previousModelId}:{}),
      ...(executionConfig.previousReasoningEffort!=null?{previousReasoningEffort:executionConfig.previousReasoningEffort}:{})
    }:{})
  }:{};
  const post=body=>fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json',Authorization:`Bearer ${cfg.token}`,...(key?{'X-Bridge-Key':key}:{})},body:JSON.stringify(body)});
  let res=await post({...baseBody,...(execution?{execution}:extraBody)});
  let legacyFallback=false;
  if (!execution && res.status===400 && Object.keys(extraBody).length) {
    res=await post(baseBody);
    legacyFallback=res.ok;
  }
  if (!res.ok) throw Error(`提交失败 ${res.status}，请检查设备是否在线、服务端是否启用任务中继`);
  const data=await res.json();
  return legacyFallback?{...data,gatewayExecutionConfigSupported:false}:data;
}
export function attachLocal(server,cfg,projects,taskDir=dir) {
  const last=new Map();
  server.registerTool('task_exchange',{inputSchema:z.strictObject({taskId:z.string().uuid(),project:projectId,action:z.enum(['claim_task','report_progress','complete_task','execution_control']),text:z.string().min(1).max(24000).optional()})},({taskId,project,action,text})=>{
    const base=`${taskDir}/${taskId}`;
    const t=JSON.parse(fs.readFileSync(base+'.json','utf8'));
    if (t.device!==cfg.device || t.project!==project || !projects.has(project)) throw Error('Unknown task');
    const state=executions.read(taskDir,taskId);
    const rootTaskId=state?.rootTaskId??taskId;
    const rootBase=`${taskDir}/${rootTaskId}`;
    const done=fs.existsSync(rootBase+'.result');
    if(action!=='claim_task'&&!text)throw Error('Missing text');
    let frame;try{frame=JSON.parse(text)}catch{}
    if(state?.protocol===1&&action!=='execution_control')frame=executions.parseControlText(taskDir,taskId,text)??frame;
    const outstanding=root=>native.exists(taskDir,root)&&native.outstanding(taskDir,root);
    if(action==='execution_control'){
      if(!state||!frame||frame.protocol!==1)throw Error('Invalid execution control');
      if(['directive','authorize'].includes(frame.op)&&(frame.revision!==state.revision||(frame.controlToken??frame.token)!==state.controlToken||(frame.rootTaskId&&frame.rootTaskId!==rootTaskId)))throw Error('Execution revision/nonce mismatch');
      if(frame.op==='directive')return result({execution:executions.directive(taskDir,taskId)});
      if(frame.op==='authorize'){const s=executions.assertActive(taskDir,taskId);return result({rootTaskId:s.rootTaskId,activeTaskId:s.activeTaskId})}
      if(frame.op&&frame.op!=='switch')throw Error('Unknown execution control operation');
      const update=executions.requestControl(taskDir,taskId,frame);
      return result(update.executionEvent?update:{execution:update});
    }
    // Ordinary JSON is still ordinary progress/final text. Only explicit protocol controls are special.
    const control=state&&frame&&typeof frame==='object'&&!Array.isArray(frame)&&frame.protocol===1&&['controlToken','token','nonce'].some(k=>typeof frame[k]==='string')&&['execution-started','execution-handoff','execution-blocked'].includes(frame.dotBridgeControl);
    if(control){
      if(frame.dotBridgeControl==='execution-started'&&action==='report_progress')return result(executions.started(taskDir,taskId,frame));
      if(frame.dotBridgeControl==='execution-handoff'&&action==='complete_task')return result(executions.prepareHandoff(taskDir,taskId,frame,{outstanding}));
      if(frame.dotBridgeControl==='execution-blocked'&&['report_progress','complete_task'].includes(action))return result(executions.blocked(taskDir,taskId,frame,{outstanding}));
      throw Error('Execution control used with wrong action');
    }
    if(state&&action==='complete_task')return result(executions.finalize(taskDir,taskId,text,{outstanding}));
    if(state)executions.assertActive(taskDir,taskId);
    if(action==='claim_task'&&!done){
      const {localTools,executionContext,...summary}=native.exists(taskDir,rootTaskId)?native.catalog(taskDir,rootTaskId):{};
      const exec=t.executionConfig??{modelId:t.model,model:t.model,reasoningEffort:null,configChanged:false,runtimeSwitchStrategy:'modify_in_place_if_supported_else_spawn_new_subagent'};
      // Put routing and capability facts before large prompts/schemas so delegated workers see them first.
      return result({taskId,project,...(state?{rootTaskId,execution:executions.directive(taskDir,taskId),nativeTaskId:rootTaskId}:{}),preferredModel:t.model,executionConfig:exec,...(t.session?{sessionId:t.session}:{}),...summary,prompt:t.prompt,...(localTools?{executionContext,localTools}:{})});
    }
    if (!text) throw Error('Missing text');
    if (action==='complete_task') {
      if(!done&&native.exists(taskDir,taskId)&&native.outstanding(taskDir,taskId))throw Error('本地工具调用尚未回传结果，不能提前完成任务');
      if(!done&&t.executionConfig?.enforceReceipt===true&&t.executionConfig?.model&&t.executionConfig.model!=='auto'){
        const directBlock=parseExecReceipt(text)?.kind==='blocked';
        if(!directBlock){
          const reqModel=String(t.executionConfig.model).toLowerCase();
          const reqEffort=(t.executionConfig.effectiveEffort??t.executionConfig.reasoningEffort??null)?.toLowerCase()??null;
          const rec=readLatestReceipt(base+'.jsonl');
          const ok=rec&&(rec.kind==='blocked'||(rec.kind==='receipt'&&rec.model===reqModel&&(!reqEffort||rec.effort===reqEffort)));
          if(!ok){
            const effLabel=reqEffort??'default';
            throw Error(`EXEC_RECEIPT_REQUIRED: 拒绝交付（缺少匹配的原生子代理执行回执）。本任务要求严格按 model="${reqModel}"${reqEffort?`、reasoning_effort="${reqEffort}"`:''} 创建零历史独立子代理执行；请先确认原生创建参数无误并调用 report_progress(taskId, "DOT_EXEC_RECEIPT|model=${reqModel}|effort=${effLabel}|subagent=fresh_zero_history") 登记回执，再原样提交 complete_task；若原生创建失败或账号不支持，请提交 DOT_EXEC_BLOCKED|<原始错误>，严禁降级冒充。`);
          }
        }
      }
      if (!done) {
        const temp=base+'.'+randomUUID();
        fs.writeFileSync(temp,text,{flag:'wx',mode:0o600});
        fs.renameSync(temp,base+'.result');
      } else if (fs.readFileSync(base+'.result','utf8')!==text) throw Error('Already delivered');
      last.delete(taskId);
      if(!cfg.dynamic)console.log('任务已交付',taskId,base+'.result');
      return result({delivered:true});
    }
    if (done || text.length>1000) throw Error('Invalid progress');
    const receipt=parseExecReceipt(text);
    if (!receipt && Date.now()-(last.get(taskId)??0)<1000) return result({throttled:true});
    last.set(taskId,Date.now());
    if (last.size>1000) last.delete(last.keys().next().value);
    if (!fs.existsSync(base+'.jsonl') || fs.statSync(base+'.jsonl').size<262144) fs.appendFileSync(base+'.jsonl',JSON.stringify({time:Date.now(),text})+'\n',{mode:0o600});
    if(!cfg.dynamic)console.log('进度',taskId,JSON.stringify(text).replace(/[\p{Cf}\u007f-\u009f]/gu,''));
    if(receipt&&t.executionConfig?.enforceReceipt===true){
      const reqModel=String(t.executionConfig.model??'').toLowerCase();
      const reqEffort=(t.executionConfig.effectiveEffort??t.executionConfig.reasoningEffort??null)?.toLowerCase()??null;
      const matched=receipt.kind==='blocked'||(receipt.kind==='receipt'&&receipt.model===reqModel&&(!reqEffort||receipt.effort===reqEffort));
      return result({received:true,receiptKind:receipt.kind,receiptMatched:matched,...(!matched?{expected:{model:reqModel,effort:reqEffort??'default'}}:{})});
    }
    return result({received:true});
  });
}
