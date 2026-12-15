import { JSONRPCNotificationSchema, JSONRPCRequestSchema, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { record,toolName } from './console.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {gatewayVersion} from './shared.js';
const modern='2026-07-28';
export function minimalServer(){
  const server=new McpServer({name:'workspace-minimal',version:gatewayVersion});
  server.registerTool('gateway_status',{
    description:'Check whether the diagnostic gateway is reachable. Returns no workspace data.',
    inputSchema:{},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false,idempotentHint:true}
  },async()=>({content:[{type:'text',text:'Workspace Minimal: online'}]}));
  return server;
}

// Normalize only the wire description. Execution still uses the original Zod schemas.
function describe(tool,minimal){
  const {name,title,description,annotations,inputSchema}=tool;
  const properties={...inputSchema.properties};
  if(properties.project?.pattern?.includes('\\p{')) properties.project={type:'string',minLength:1,maxLength:64,description:'项目别名，使用设备清单中的原名'};
  const schema={type:'object',properties,additionalProperties:false};
  if(inputSchema.required?.length)schema.required=inputSchema.required;
  const descriptor={name,description,inputSchema:schema,annotations};
  if(minimal)return descriptor;
  descriptor.title=title;
  const meta={...tool._meta};
  if(!meta.ui?.resourceUri && meta.ui?.visibility?.includes('app'))delete meta.ui;
  if(meta.securitySchemes)descriptor.securitySchemes=meta.securitySchemes;
  descriptor._meta=meta;
  return descriptor;
}
const versions=[modern,...SUPPORTED_PROTOCOL_VERSIONS];
const methods=new Set(['server/discover','initialize','notifications/initialized','ping','tools/list','tools/call','events/list','events/subscribe','events/unsubscribe','resources/list','resources/read','prompts/list']);
const safeVersion=v=>v===undefined?'-':typeof v==='string' && /^\d{4}-\d{2}-\d{2}$/.test(v)?v:'invalid';

// Pass new HTTP requests to the very same authenticated tool/event handlers as v1.
// Never alter a client's protocol header to trick the legacy HTTP validator.
export async function handleMcp(req,res,server) {
  const body=req.body;
  const method=body?.method;
  const meta=body?.params?._meta?.['io.modelcontextprotocol/protocolVersion'];
  const header=req.get('mcp-protocol-version');
  const version=meta??header;
  const modernRequest=method!=='initialize' && (method==='server/discover'||meta!==undefined||header===modern);
  const trace={method:methods.has(method)?method:'other',header:safeVersion(header),meta:safeVersion(meta),mode:modernRequest?'modern':'legacy'};
  const minimal=req.route.path==='/mcp-minimal';
  trace.endpoint=minimal?'minimal':'main';
  const start=Date.now();
  if(method==='tools/call')trace.tool=toolName(body.params?.name);
  function observe(message){
    if(message.error)trace.error=Number.isInteger(message.error.code)?message.error.code:'rpc_error';
    if(message.result?.isError)trace.error='tool_error';
    if(method==='tools/list'&&Array.isArray(message.result?.tools)){
      message.result.tools=message.result.tools.map(tool=>describe(tool,minimal));
      trace.count=message.result.tools.length;
      trace.names=message.result.tools.map(t=>toolName(t.name));
    }
    if(method==='events/list')trace.count=message.result?.events?.length;
  }
  res.once('finish',()=>{
    trace.status=res.statusCode;trace.ms=Date.now()-start;
    record(trace);
    console.info(new Date().toISOString(),'mcp',JSON.stringify(trace));
  });
  res.once('close',()=>{
    if(!res.writableFinished&&method==='tools/call'&&['worker_wait_boundary','matrix_wait'].includes(body.params?.name)){
      const closed={...trace,closedEarly:true,ms:Date.now()-start};record(closed);
      console.info(new Date().toISOString(),'mcp',JSON.stringify(closed));
    }
    void server.close();
  });
  if (!modernRequest) {
    server.server.onerror=error=>{
      const msg=String(error?.message??'');
      trace.error=msg.includes('Unsupported protocol version')?'unsupported_version':msg.includes('JSON')?'json_parse':'sdk_error';
    };
    const failLegacy=(status,code,message,data)=>{
      if(!trace.error)trace.error=code;
      return res.set('Cache-Control','no-store').status(status).json({jsonrpc:'2.0',id:typeof body?.id==='string'||typeof body?.id==='number'?body.id:null,error:{code,message,data}});
    };
    if(header && !versions.includes(header)) {
      trace.error='unsupported_version';
      return failLegacy(400,-32000,'Unsupported protocol version',{supported:versions,requested:safeVersion(header)});
    }
    if(Array.isArray(body)) {
      trace.shape='batch';
      return failLegacy(400,-32600,'Batch requests are not supported');
    }
    if(!body || body.jsonrpc!=='2.0' || typeof method!=='string') {
      trace.shape='invalid_envelope';
      return failLegacy(400,-32600,'Invalid Request');
    }
    if(body.id===null) {
      trace.shape='null_id';
      return failLegacy(400,-32600,'Invalid Request');
    }
    if(body.id===undefined) {
      const parsedNotif=JSONRPCNotificationSchema.safeParse(body);
      if(!parsedNotif.success) return failLegacy(400,-32600,'Invalid Request');
      const channel={async start(){},async close(){this.onclose?.();},async send(){}};
      await server.connect(channel);
      channel.onmessage(parsedNotif.data);
      return res.set('Cache-Control','no-store').status(202).send('');
    }
    const parsedLegacy=JSONRPCRequestSchema.safeParse(body);
    if(!parsedLegacy.success) return failLegacy(400,-32600,'Invalid Request');
    const sendLegacy=async message=>{
      if(res.destroyed || res.writableEnded || message.id!==body.id) return;
      observe(message);
      res.set('Cache-Control','no-store').json(message);
    };
    const channel={async start(){},async close(){this.onclose?.();},send:sendLegacy};
    await server.connect(channel);
    channel.onmessage(parsedLegacy.data);
    return;
  }
  const fail=(code,message,data)=>{
    trace.error=code;
    return res.status(400).json({jsonrpc:'2.0',id:typeof body?.id==='string'||typeof body?.id==='number'?body.id:null,error:{code,message,data}});
  };
  const parsed=JSONRPCRequestSchema.safeParse(body);
  if (!parsed.success) return fail(-32600,'Invalid Request');
  const mirror=req.get('mcp-method'), name=req.get('mcp-name');
  if ((header!==undefined && meta!==undefined && header!==meta) ||
      (mirror!==undefined && mirror!==method) ||
      (name!==undefined && name!==(body.params?.name??body.params?.uri))) return fail(-32020,'Header mismatch');
  if (version!==undefined && version!==modern) return fail(-32022,'Unsupported protocol version',{supported:versions,requested:safeVersion(version)});
  const send=async message=>{
    if(res.destroyed || res.writableEnded || message.id!==body.id) return;
    observe(message);
    if(message.result) message.result={...message.result,resultType:'complete'};
    res.set('Cache-Control','no-store').json(message);
  };
  if(method==='server/discover') {
    const caps=server.server.getCapabilities();
    return send({jsonrpc:'2.0',id:body.id,result:{supportedVersions:[modern],capabilities:{tools:{},...(caps.resources?{resources:{}}:{}),...(caps.events?{events:{}}:{})},_meta:{'io.modelcontextprotocol/serverInfo':{name:minimal?'workspace-minimal':'workspace-gateway',version:gatewayVersion}}}});
  }
  const channel={async start(){},async close(){this.onclose?.();},send};
  await server.connect(channel);
  channel.onmessage(parsed.data);
}
