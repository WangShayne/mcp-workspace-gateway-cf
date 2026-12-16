# Dot Bridge v2.0 · 极简单人 Magpie 插件

零外部依赖（仅用 Node / Bun 内置模块），通过纯 HTTPS 长轮询连接你的 Cloudflare Workers MCP 网关，将 ChatGPT Dot 转为 Magpie 模型供应商，供 Codex、DSH、OpenCode 等本地 Agent 使用。

## 安装与登录

```powershell
# 1. 构建便携插件（耗时 <1 秒，无需 Bun）
npm run plugin:build

# 2. 添加到 Magpie
magpie plugin add ./.local/portable/dot-bridge/index.mjs
```

在 Magpie 中选择 **Dot Bridge → 登录**，粘贴连接串：

```text
https://mcp.example.org | 你的ACCESS_KEY
```

## 内置诊断命令

| 命令 | 说明 |
| :--- | :--- |
| `/dot status` | 实时查看网关在线状态、OAuth 授权、work.ready 订阅、最近 Webhook 投递与本地工具数 |
| `/dot wait` | 客户端断线后重新接续等待运行中的任务 |
| `/dot result` | 读取当前会话最近一次已完成回答 |
| `/dot reset` | 同时取消本机与云端挂起的任务 |
| `/dot effort <档位\|clear>` | 锁定或解除本会话的推理强度 |
