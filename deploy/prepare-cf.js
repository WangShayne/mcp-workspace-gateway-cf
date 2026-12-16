import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';

const target = '.local/cf-secrets.txt';
if (existsSync(target)) {
  console.log(`已存在 ${target}，未覆盖。你可以直接复用里面原来的密钥，或先删掉它再重新生成。`);
  process.exit(0);
}

const accessKey = 'dot_' + randomBytes(32).toString('base64url');
mkdirSync('.local', { recursive: true, mode: 0o700 });
writeFileSync(target, [
  '# Dot Bridge 单人极简版密钥（仅保存在本机，切勿提交到 Git 或发给模型）',
  `ACCESS_KEY=${accessKey}`,
  ''
].join('\n'), { flag: 'wx', mode: 0o600 });

console.log(`已生成唯一访问密钥并保存至 ${target}：\n`);
console.log(`  ACCESS_KEY = ${accessKey}\n`);
console.log('部署只需 1 个 Secret：');
console.log('  在 Cloudflare Worker → Settings → Variables and Secrets 添加 Type=Secret：');
console.log('    名称：ACCESS_KEY');
console.log('    值：  上面生成的 ACCESS_KEY\n');
console.log('同一密钥同时用于：');
console.log('  1. ChatGPT/Dot 连接 /mcp 时的浏览器授权页');
console.log('  2. Magpie 登录连接串：https://<你的域名> | <ACCESS_KEY>');
console.log('  3. 网页状态台：https://<你的域名>/status');
