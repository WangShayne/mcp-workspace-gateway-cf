import {readFileSync,writeFileSync,mkdirSync,cpSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const src=fileURLToPath(new URL('./',import.meta.url)),root=fileURLToPath(new URL('../',import.meta.url));
const out=join(root,'.local','magpie-dot-bridge');

let runtimeBundle;
if(process.versions.bun){
  const built=await Bun.build({entrypoints:[join(src,'runtime.mjs')],target:'bun',format:'esm',minify:true});
  if(!built.success)throw new AggregateError(built.logs,'运行时打包失败');
  runtimeBundle=await built.outputs[0].text();
}else{
  let esbuild;
  try{esbuild=await import('esbuild');}
  catch{throw Error('请使用 bun magpie-dot-bridge/build.mjs，或先执行 npm install 安装 esbuild 后再运行 node magpie-dot-bridge/build.mjs');}
  const built=await esbuild.build({
    entryPoints:[join(src,'runtime.mjs')],
    bundle:true,
    platform:'node',
    target:'node22',
    format:'esm',
    minify:true,
    write:false,
    external:['bufferutil','utf-8-validate','bun:*'],
    banner:{js:"import { createRequire as __dotCreateRequire } from 'node:module'; const require = __dotCreateRequire(import.meta.url);"}
  });
  runtimeBundle=built.outputFiles[0].text;
}

const icon='data:image/svg+xml;base64,'+readFileSync(join(src,'icon.svg')).toString('base64');
const manifest=JSON.parse(readFileSync(join(src,'package.json'),'utf8'));
manifest.magpie.icon=icon;delete manifest.scripts;
const code=readFileSync(join(src,'index.mjs'),'utf8').replace("/* LOGO */'inline-at-build'",()=>JSON.stringify(icon)).replace("/* LOCAL_ROOT */fileURLToPath(new URL('../',import.meta.url))",()=>JSON.stringify(root));
mkdirSync(out,{recursive:true});
writeFileSync(join(out,'runtime.mjs'),runtimeBundle);
for(const item of ['device.mjs','icon.svg','icons','README.md','connection.mjs','sessions.mjs','execution.mjs','native-tools.mjs','models.json'])cpSync(join(src,item),join(out,item),{recursive:true});
writeFileSync(join(out,'package.json'),JSON.stringify(manifest,null,2)+'\n');
writeFileSync(join(out,'index.mjs'),code);
const portable=join(root,'.local','portable','dot-bridge');
mkdirSync(portable,{recursive:true});
for(const item of ['package.json','runtime.mjs','device.mjs','sessions.mjs','execution.mjs','native-tools.mjs','connection.mjs','models.json','README.md','icon.svg','icons'])cpSync(join(out,item),join(portable,item),{recursive:true});
writeFileSync(join(portable,'index.mjs'),readFileSync(join(src,'index.mjs'),'utf8').replace("/* LOGO */'inline-at-build'",()=>JSON.stringify(icon)));
console.log(out);
console.log(portable);
