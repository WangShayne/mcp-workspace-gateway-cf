# Cloudflare Workers 手动部署指南（零服务器方案）

本指南用于在 **Cloudflare Workers + Durable Objects（内置 SQLite + WebSocket Hibernation）** 上部署 `mcp-workspace-gateway`，无需 VPS、Docker、Nginx、TLS 证书维护或国内代理。

改造后保留全部功能：
- 原有 **27 项公共 MCP 工具与 Schema 零变化**（无需 Dot 刷新 MCP）；
- 内置单所有者 OAuth 2.1 + PKCE S256、多 Dot 独立 `mcp_...` 入口与切换、`/admin` 管理台；
- 插件 `dbk_...` Key 自动注册、反向 WSS 设备通道（边缘自动回心跳，DO 零唤醒休眠）、原生工具调用与结果账本；
- MCP Events `work.ready` Webhook（Cloudflare 全球边缘直连 `chatgpt.com` / `openai.com`，重试由 DO Alarm 持久驱动）；
- 16 KB 全局分段落盘拦截、Execution Protocol v1 严格协商与活跃会话试运行。

> 注：`worker_wait_boundary`（最长 300 秒）与 `matrix_wait`（最长 3600 秒）这两项隔离长等待实验超过 Cloudflare 边缘 100 秒 HTTP 响应超时，在 Workers 上仅保留工具注册（保持 27 项目录不变）；日常业务的 `get_local_tool_result`（40 秒）和 `complete_and_wait`（60 秒）均在安全范围内。

---

## 前提条件

1. 一个 **Cloudflare 账号**（Free 免费计划已支持 SQLite Durable Objects；配合本版插件边缘心跳休眠，个人日常流量可运行在 Free 计划；重度使用可选 Workers Paid \$5/月）。
2. 本机已安装 **Node.js `>= 22.13`**（或 Node 24+）与 `npm`（构建插件可选 Bun，也可直接用本仓库的 Node + `esbuild` 构建）。
3. **强烈建议**在 Cloudflare 托管一个自己的域名（DNS 与 SSL 免费）；国内访问默认 `*.workers.dev` 易断流或被阻断。

---

## 第 1 步：安装依赖并生成初始凭据

在项目根目录执行：

```bash
npm install
npm run cf:prepare
```

该命令会在本机生成 `.local/cf-secrets.txt`（权限 `0600`，已在 `.gitignore` 中忽略，**切勿提交或发给模型**），其中包含：
- `EVENT_KEY`：用于 AES-256-GCM 加密 Webhook 订阅凭据；
- `OWNER_LOGIN_HASH`：初始管理授权码的 SHA-256 摘要（写入 Cloudflare Secret）；
- `OWNER_LOGIN_CODE`：首次打开 `/admin` 时输入的初始授权码明文（**不要**提交到代码库）。

---

## 第 2 步：登录 Cloudflare 并配置域名（推荐）

```bash
npx wrangler login
```

打开 [wrangler.toml](../wrangler.toml)：
- **方式 A（推荐，使用自定义域名，例如 `mcp.example.org`）**：
  1. 取消 `routes` 注释并填入域名：
     ```toml
     routes = [
       { pattern = "mcp.example.org", custom_domain = true }
     ]
     ```
  2. 在 `[vars]` 中锁定 `GATEWAY_ORIGIN`：
     ```toml
     GATEWAY_ORIGIN = "https://mcp.example.org"
     ```
- **方式 B（仅先用 `*.workers.dev` 测试）**：
  保持 `routes` 注释、`GATEWAY_ORIGIN = ""` 即可，首次访问时网关会自动记住你的 `https://<name>.<subdomain>.workers.dev` 地址。后续绑定自定义域名后，务必把 `GATEWAY_ORIGIN` 改为自定义域名并重新部署。

可选环境变量（在 `wrangler.toml` 的 `[vars]` 中调整）：
- `STAGED_WRITE_ENABLED = "1"`（设为 `"0"` 可关闭单次整文件写入分段拦截）
- `STAGED_WRITE_MAX_BYTES = "16384"`（默认 16 KB）

---

## 第 3 步：部署 Worker 并写入两个 Secret

先执行部署，创建 Worker 与 SQLite Durable Object：

```bash
npm run cf:deploy
```

然后分别写入两个加密 Secret（按提示粘贴 `.local/cf-secrets.txt` 中对应等号右侧的值）：

```bash
npx wrangler secret put EVENT_KEY
npx wrangler secret put OWNER_LOGIN_HASH
```

> 写入 Secret 会自动触发新版本生效，无需重新修改代码。

---

## 第 4 步：验证服务与初始化管理台

1. **检查健康接口**：浏览器访问或 `curl`：
   ```bash
   curl https://mcp.example.org/health
   ```
   预期返回：
   ```json
   {"ok":true,"version":"0.7.0","runtime":"cloudflare-workers","features":{"executionControl":1}}
   ```

2. **首次登录管理后台**：
   打开 `https://mcp.example.org/admin`，用 `.local/cf-secrets.txt` 中的 `OWNER_LOGIN_CODE` 登录。
   登录成功后建议先进入 **安全与策略**（`/admin#settings`）设置 12 位以上的独立管理密码（基于 Web Crypto PBKDF2-SHA256，兼容 Workers 免费计划 CPU 限额）。

3. **创建并启用 Dot 入口**：
   - 进入 **Dot 接入**（`/admin#dots`）→ **新建 Dot 入口** → 保存一次性显示的 `mcp_...` 独立授权码。
   - 在 ChatGPT / Dot 中添加自定义 MCP：`https://mcp.example.org/mcp` → 在弹出的网关 OAuth 页输入 `mcp_...` 授权码。
   - 在 Dot 中确认已加载 `call_local_tool`、`get_local_tool_result`，并只订阅一次 `work.ready`（可复制管理台内置接入说明）。
   - 返回 `/admin#dots` 刷新，状态变为 **已就绪** 后点击 **设为当前执行**。

4. **签发 Magpie 插件 Key**：
   - 进入 **设备与 Key**（`/admin#devices`）→ **创建 Key** → 复制一次性连接串：
     ```text
     https://mcp.example.org | dbk_...
     ```

---

## 第 5 步：重新构建并安装本机 Magpie 插件

本版已更新插件反向 WSS 心跳（每 20 秒发送 MCP JSON-RPC `ping`，由 Cloudflare 边缘自动回复 `pong`，**不唤醒 Durable Object**，可稳定跑在 Free 免费计划，同时兼容旧版 Node 网关）。

在项目根目录执行构建（支持 Bun 或 Node.js 任一方式）：

```bash
# 使用 Node.js（无需额外安装 Bun）：
npm run plugin:build

# 或者使用 Bun：
bun magpie-dot-bridge/build.mjs
```

构建产物位于 `.local/portable/dot-bridge/`，将其添加到 Magpie：

```bash
magpie plugin add ./.local/portable/dot-bridge/index.mjs
```

在 Magpie 中选择 **Dot Bridge → 登录**，粘贴第 4 步复制的连接串 `https://mcp.example.org | dbk_...`。
发送 `/dot status` 确认设备在线与本地工具目录，再发送一条自然语言需求验证真实工具闭环。

---

## 日常维护与排障

- **本地模拟运行 Workers**：
  ```bash
  # 在 .dev.vars（仅本地有效，已被 .gitignore 忽略）写入 EVENT_KEY 与 OWNER_LOGIN_HASH
  npm run cf:dev
  ```
- **实时查看线上日志**：
  ```bash
  npx wrangler tail
  ```
- **更新代码**：
  修改后直接运行 `npm run cf:deploy`。Durable Object SQLite 内的 OAuth 授权、Dot 入口、插件 Key 与订阅会自动保留，**不要**更改 `wrangler.toml` 中 `[[migrations]]` 的 `class_name`。
- **切忌把 `.local/cf-secrets.txt` 或 `.dev.vars` 提交到 Git**。
