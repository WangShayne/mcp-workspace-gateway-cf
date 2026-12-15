import { randomBytes, createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';

const secret = () => randomBytes(32).toString('base64url');
const sha256 = v => createHash('sha256').update(v).digest('hex');

const target = '.local/cf-secrets.txt';
if (existsSync(target)) {
  throw Error(`${target} 已存在，拒绝覆盖。如需查看请直接打开该文件，或手动备份移除后重试。`);
}

const eventKey = secret();
const loginCode = secret();
const loginHash = sha256(loginCode);

mkdirSync('.local', { recursive: true, mode: 0o700 });
const text = [
  '# Cloudflare Workers 首次部署凭据（仅保存在本机，严禁提交到 Git 或发给模型）',
  `EVENT_KEY=${eventKey}`,
  `OWNER_LOGIN_HASH=${loginHash}`,
  '',
  '# 首次登录 https://<你的域名>/admin 时使用的初始授权码（登录后请立即在管理台修改为独立管理密码）：',
  `OWNER_LOGIN_CODE=${loginCode}`,
  ''
].join('\n');

writeFileSync(target, text, { flag: 'wx', mode: 0o600 });

console.log(`已生成凭据文件：${target}（权限 0600，切勿提交到仓库）\n`);
console.log('接下来按顺序执行手动部署：\n');
console.log('1. 登录 Cloudflare（浏览器授权）：');
console.log('   npx wrangler login\n');
console.log('2. （可选但强烈推荐）编辑 wrangler.toml，填入你的自定义域名 routes 与 GATEWAY_ORIGIN\n');
console.log('3. 先部署一次 Worker 创建应用与 Durable Object：');
console.log('   npx wrangler deploy\n');
console.log('4. 写入两个必填 Secret（粘贴 .local/cf-secrets.txt 中对应的值）：');
console.log('   npx wrangler secret put EVENT_KEY');
console.log('   npx wrangler secret put OWNER_LOGIN_HASH\n');
console.log('5. 验证健康接口与管理后台：');
console.log('   GET https://<你的域名>/health');
console.log('   打开 https://<你的域名>/admin 用 .local/cf-secrets.txt 里的 OWNER_LOGIN_CODE 首次登录。\n');
