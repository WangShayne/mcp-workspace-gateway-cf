# Agent Note: Dot Bridge 本地估算并上报 OpenAI 用量

Status: implemented

## Problem

Magpie 通过 `@ai-sdk/openai-compatible` 读取 OpenAI Chat Completions 的 `usage`。Dot Bridge 的流式和非流式响应都没有该字段，Magpie 将输入与输出 token 记为 0，界面因此无法显示上下文占用、回复 token 数及会话用量。

ChatGPT Dot 的网关协议只通过 `complete_task(taskId, text)` 回传最终文本，不提供上游 tokenizer 或实际计费 token 数。插件无法获得精确用量。

## Decision

Dot Bridge 在 OpenAI Chat Completions 响应中上报本地估算用量：

- 请求进入插件时，基于所有消息的可见文本、工具调用和工具定义估算 `prompt_tokens`。
- 收到最终回答或工具调用后，基于输出内容估算 `completion_tokens`。
- `total_tokens` 为前两者之和；流式响应在 `finish_reason` 之后发送 `choices: []` 的标准 usage chunk，非流式响应在 JSON 顶层的 `usage` 返回。
- 快速本地回复使用相同契约。估算规则按 CJK 字符与非 CJK 字符分别计数，并计入消息和工具的协议开销。

该用量用于界面统计与上下文占用提示，不代表 ChatGPT 上游的实际计费 token 数。

## Alternatives considered

- 保持不上报 `usage`：协议最少，但 Magpie 继续显示 0，Codex 会话无法显示上下文占用，故不采用。
- 只上报输出 token：可以显示回复长度，但仍无法计算上下文使用比例，故不采用。
- 向上游请求精确用量：Dot 的 `complete_task` 协议不返回该数据，插件层无法补齐；除非改网关与 Dot 执行协议，否则不可用，故不采用。

## Consequences

Magpie、Codex 等客户端能够显示估算的输入、输出和总 token 用量，并恢复会话上下文占用提示。不同模型的真实 tokenizer 存在差异，估算值会与上游实际计费用量有偏差。

## Testing

- 模拟网关覆盖流式、非流式、工具调用和本地快速回复，均返回一致的非零 `usage`。
- 经本机 Magpie 的 Codex 风格 `/v1/responses` 真实调用 `dot-bridge/gpt-6.2-astra` 成功，Magpie 用量记录写入 `in=29`、`out=1`、`status=200`。
- 本地 `/dot status` 经 Magpie 返回的 `response.completed.response.usage` 为 `input_tokens=18`、`output_tokens=89`、`total_tokens=107`。
