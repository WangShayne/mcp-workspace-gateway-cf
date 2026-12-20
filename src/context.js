import { createHash } from 'node:crypto';

const sha256 = v => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');

const normText = s => String(s ?? '').replace(/\r\n/g, '\n').trim();
const normPrompt = s => normText(s).replace(/^\/dot\+?\s+/i, '').trim();

function clip(text, maxLen) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? s.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…' : s;
}

export function formatSchemaType(schema, depth = 0) {
  if (!schema || typeof schema !== 'object') return 'any';
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length) {
    const shown = schema.enum.slice(0, 14).map(v => JSON.stringify(v)).join('|');
    return schema.enum.length > 14 ? `${shown}|...` : shown;
  }
  const union = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null;
  if (union && union.length) {
    const parts = [...new Set(union.map(v => formatSchemaType(v, depth + 1)))];
    return parts.join('|');
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length) {
    const mergedProps = {};
    const mergedReq = new Set();
    let allObj = true;
    for (const part of schema.allOf) {
      if (part && typeof part === 'object' && part.properties) {
        Object.assign(mergedProps, part.properties);
        for (const r of part.required ?? []) mergedReq.add(r);
      } else {
        allObj = false;
      }
    }
    if (allObj && Object.keys(mergedProps).length) {
      return formatSchemaType({ type: 'object', properties: mergedProps, required: [...mergedReq] }, depth);
    }
    return [...new Set(schema.allOf.map(v => formatSchemaType(v, depth + 1)))].join('&');
  }

  const rawType = Array.isArray(schema.type) ? schema.type.join('|') : schema.type;
  if (rawType === 'array' || schema.items) {
    const itemType = schema.items ? formatSchemaType(schema.items, depth + 1) : 'any';
    return itemType.includes('|') || itemType.includes('&') ? `(${itemType})[]` : `${itemType}[]`;
  }
  if (rawType === 'object' || schema.properties) {
    const props = schema.properties;
    if (depth >= 3 || !props || typeof props !== 'object' || !Object.keys(props).length) {
      if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        return `Record<string, ${formatSchemaType(schema.additionalProperties, depth + 1)}>`;
      }
      return 'object';
    }
    const req = new Set(Array.isArray(schema.required) ? schema.required : []);
    const entries = Object.entries(props).map(([k, v]) => {
      const opt = req.has(k) ? '' : '?';
      return `${k}${opt}: ${formatSchemaType(v, depth + 1)}`;
    });
    return `{${entries.join(', ')}}`;
  }
  return rawType || 'any';
}

/**
 * Losslessly compacts OpenAI-format tool definitions into concise TypeScript-style signatures
 * while preserving exact tool alias names, parameter keys, requiredness, enums, and nested shapes.
 */
export function compactToolsForDot(tools) {
  if (!Array.isArray(tools) || !tools.length) return [];
  const count = tools.length;
  const maxToolDesc = count <= 6 ? 260 : count <= 15 ? 160 : 120;
  const maxParamDesc = count <= 6 ? 90 : count <= 15 ? 55 : 36;

  const out = [];
  for (const t of tools) {
    const fn = t?.function ?? t;
    const name = fn?.name;
    if (typeof name !== 'string' || !name) continue;

    const params = fn.parameters ?? fn.input_schema;
    let sig = '()';
    if (params?.properties && typeof params.properties === 'object' && Object.keys(params.properties).length) {
      const req = new Set(Array.isArray(params.required) ? params.required : []);
      const parts = [];
      for (const [k, v] of Object.entries(params.properties)) {
        const opt = req.has(k) ? '' : '?';
        const ty = formatSchemaType(v, 0);
        const rawNote = typeof v?.description === 'string' ? clip(v.description, maxParamDesc) : '';
        const redundant = rawNote && rawNote.toLowerCase().replace(/[^a-z0-9]/g, '') === k.toLowerCase().replace(/[^a-z0-9]/g, '');
        const note = rawNote && !redundant ? ` /* ${rawNote} */` : '';
        parts.push(`${k}${opt}: ${ty}${note}`);
      }
      sig = `(${parts.join(', ')})`;
    } else if (params && (params.oneOf || params.anyOf || params.allOf)) {
      sig = `(${formatSchemaType(params, 0)})`;
    }

    const rawDesc = String(fn.description ?? '').replace(/^\[LOCAL AGENT TOOL[^\]]*\]\s*/i, '');
    const desc = clip(rawDesc, maxToolDesc);
    out.push(desc ? `${name}${sig} — ${desc}` : `${name}${sig}`);
  }
  return out;
}

/**
 * Deduplicates identical clientInstructions entries and trims blank-line bloat without truncating instructions.
 */
export function compactInstructions(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const role = typeof item?.role === 'string' ? item.role : 'system';
    const text = normText(item?.text).replace(/\n{3,}/g, '\n\n');
    if (!text) continue;
    const key = `${role}\0${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ role, text });
  }
  return out;
}

function normalizeHistory(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const m of list) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const content = normText(m.content);
    if (!content) continue;
    out.push({ role: m.role, content });
  }
  return out;
}

function matchHistoryContinuation(curHistoryRaw, prevPayload, prevResultRaw) {
  const prevResult = normText(prevResultRaw);
  const prevPrompt = normPrompt(prevPayload?.prompt);
  if (!prevPrompt || !prevResult) return { matched: false, deltaHistory: curHistoryRaw ?? [] };

  const prevHist = normalizeHistory(prevPayload?.history);
  const curHist = normalizeHistory(curHistoryRaw);
  const L = prevHist.length;
  if (curHist.length < L + 2) return { matched: false, deltaHistory: curHistoryRaw ?? [] };

  for (let i = 0; i < L; i++) {
    if (curHist[i].role !== prevHist[i].role) return { matched: false, deltaHistory: curHistoryRaw ?? [] };
    const a = curHist[i].role === 'user' ? normPrompt(curHist[i].content) : curHist[i].content;
    const b = prevHist[i].role === 'user' ? normPrompt(prevHist[i].content) : prevHist[i].content;
    if (a !== b) return { matched: false, deltaHistory: curHistoryRaw ?? [] };
  }

  if (curHist[L].role !== 'user' || normPrompt(curHist[L].content) !== prevPrompt) {
    return { matched: false, deltaHistory: curHistoryRaw ?? [] };
  }
  if (curHist[L + 1].role !== 'assistant' || curHist[L + 1].content !== prevResult) {
    return { matched: false, deltaHistory: curHistoryRaw ?? [] };
  }

  return { matched: true, deltaHistory: curHist.slice(L + 2) };
}

/**
 * Decides routing mode (main / reuse / fresh) and computes minimal context payload for claim_task.
 */
export function buildClaimDelivery({ task, payload, prevTask, forceFullContext = false }) {
  const model = task.model || 'auto';
  const effort = task.effort || null;
  const configChanged = !!prevTask && ((prevTask.model || 'auto') !== model || (prevTask.effort || null) !== effort);
  const effortSpec = effort ? `reasoning_effort="${effort}"` : '默认推理强度';

  const curHistory = Array.isArray(payload.history) ? payload.history : [];
  const curCwd = payload.executionContext?.cwdHint ?? null;
  const curInstructions = compactInstructions(payload.executionContext?.clientInstructions ?? []);
  const curRuntime = Array.isArray(payload.executionContext?.runtimeContext) ? payload.executionContext.runtimeContext : [];
  const curTools = Array.isArray(payload.tools) ? payload.tools : [];
  const compactTools = compactToolsForDot(curTools);

  if (model === 'auto') {
    const claimRule =
      '目标模型为 auto：由当前主线程直接处理并调用 complete_task(taskId, text) 交付，无需创建子代理，无需调用 report_progress；交付后主线程自身对话仅简短回复“已交付”（≤10字），禁止重复输出正文。';
    const executionConfig = {
      model,
      reasoningEffort: effort,
      configChanged,
      ...(configChanged ? { previousModel: prevTask.model || 'auto', previousReasoningEffort: prevTask.effort || null } : {}),
      strategy: 'main_thread',
      mode: 'main',
      reuseSubagent: false
    };
    return {
      mode: 'main',
      executionConfig,
      claimRule,
      contextFields: {
        ...(curHistory.length ? { history: curHistory } : {}),
        ...(curCwd ? { cwdHint: curCwd } : {}),
        ...(curInstructions.length ? { clientInstructions: curInstructions } : {}),
        ...(curRuntime.length ? { runtimeContext: curRuntime } : {}),
        ...(compactTools.length ? { localTools: compactTools } : {})
      },
      hasTools: curTools.length > 0
    };
  }

  // Check whether the previous session subagent can be safely reused with delta-only context
  const sameClaimant =
    (prevTask?.claimant && task.claimant && prevTask.claimant === task.claimant) ||
    (!prevTask?.claimant && !task.claimant);
  const prevCleanDone =
    !!prevTask &&
    prevTask.status === 'done' &&
    typeof prevTask.result === 'string' &&
    prevTask.result.trim().length > 0 &&
    !prevTask.result.trim().startsWith('DOT_EXEC_BLOCKED|');

  let reuse = false;
  let prevPayload = null;
  let deltaHistory = curHistory;

  if (!forceFullContext && task.session_id && prevCleanDone && !configChanged && sameClaimant) {
    try {
      prevPayload = JSON.parse(prevTask.payload);
      const cont = matchHistoryContinuation(curHistory, prevPayload, prevTask.result);
      if (cont.matched) {
        reuse = true;
        deltaHistory = cont.deltaHistory;
      }
    } catch {
      reuse = false;
    }
  }

  if (reuse) {
    const prevInstructions = compactInstructions(prevPayload.executionContext?.clientInstructions ?? []);
    const prevTools = Array.isArray(prevPayload.tools) ? prevPayload.tools : [];
    const prevCwd = prevPayload.executionContext?.cwdHint ?? null;
    const prevRuntimeSet = new Set(Array.isArray(prevPayload.executionContext?.runtimeContext) ? prevPayload.executionContext.runtimeContext : []);

    const instructionsChanged = sha256(curInstructions) !== sha256(prevInstructions);
    const toolsChanged = sha256(curTools) !== sha256(prevTools);
    const cwdChanged = curCwd !== prevCwd;
    const deltaRuntime = curRuntime.filter(x => !prevRuntimeSet.has(x));

    const changedParts = [];
    if (deltaHistory.length) changedParts.push('新增 deltaHistory');
    if (instructionsChanged) changedParts.push('更新后的 clientInstructions');
    if (cwdChanged && curCwd) changedParts.push('更新后的 cwdHint');
    if (deltaRuntime.length) changedParts.push('新增 runtimeContext');
    if (toolsChanged) changedParts.push('更新后的 localTools');
    const changedHint = changedParts.length ? `及本次变更字段（${changedParts.join('、')}）` : '';

    const claimRule = `【复用会话子代理 · 增量模式】目标：model="${model}"，${effortSpec}（与本会话上一任务 ${prevTask.id} 配置一致）。
1. 主线程仅作零开销 MCP 代理（负责 call_local_tool / get_local_tool_result / complete_task；不做额外分析、润色或改写，不调用 report_progress）。
2. 直接向本会话上一任务（${prevTask.id}）已创建的子代理续发本轮新增 prompt${changedHint}，严禁重复抄写历史对话、系统指令或未变更的工具列表。
3. 若该子代理句柄已失效无法续聊，请立即再次调用 claim_task("${task.id}") 获取完整上下文后新建 1 个全新零历史子代理执行。
4. 如需操作本机，主线程通过 call_local_tool（支持并发）执行后仅将真实工具结果原样回传给子代理，勿重贴 prompt/历史/工具列表。
5. 子代理完成后，主线程立即调用 complete_task("${task.id}", text) 原样交付；交付后主线程自身对话仅简短回复“已交付”（≤10字），禁止在主线程重复输出任务正文。`;

    const executionConfig = {
      model,
      reasoningEffort: effort,
      configChanged: false,
      strategy: 'reuse_session_subagent_with_mcp_proxy',
      mode: 'reuse',
      reuseSubagent: true,
      previousTaskId: prevTask.id,
      contextOmitted: {
        history: deltaHistory.length === 0,
        clientInstructions: !instructionsChanged,
        localTools: !toolsChanged
      }
    };

    return {
      mode: 'reuse',
      executionConfig,
      claimRule,
      contextFields: {
        ...(deltaHistory.length ? { deltaHistory } : {}),
        ...(cwdChanged && curCwd ? { cwdHint: curCwd } : {}),
        ...(instructionsChanged ? { clientInstructions: curInstructions } : {}),
        ...(deltaRuntime.length ? { runtimeContext: deltaRuntime } : {}),
        ...(toolsChanged ? { localTools: compactTools } : {})
      },
      hasTools: curTools.length > 0
    };
  }

  // Fresh single zero-history subagent mode
  const claimRule = `【单子代理路由 · 新建零历史】目标：model="${model}"，${effortSpec}。${configChanged ? `（配置已从 ${prevTask.model || 'auto'}/${prevTask.effort || '默认'} 切换，严禁复用旧子代理，须新建零历史子代理并交接完整上下文。）` : ''}
1. 主线程仅作零开销 MCP 代理（负责 call_local_tool / get_local_tool_result / complete_task；不做额外分析、润色或改写，不调用 report_progress）。
2. 仅创建 1 个全新零历史子代理，原生指定 model="${model}"${effort ? `、reasoning_effort="${effort}"` : ''}，直接透传本轮提供的 prompt 及非空上下文，并记住该子代理句柄以便本会话后续轮次直接复用。若账号不支持该模型/强度导致创建失败，请如实通过 complete_task 返回 "DOT_EXEC_BLOCKED|<原始错误>"，勿静默降级。
3. 如需操作本机，子代理可一次给出一个或多个精确的 local_agent__* 工具名和参数，主线程通过 call_local_tool 并发执行后仅把真实工具结果原样回传给子代理。
4. 子代理完成后，主线程立即调用 complete_task("${task.id}", text) 原样交付；交付后主线程自身对话仅简短回复“已交付”（≤10字），禁止在主线程重复输出任务正文。`;

  const executionConfig = {
    model,
    reasoningEffort: effort,
    configChanged,
    ...(configChanged ? { previousModel: prevTask.model || 'auto', previousReasoningEffort: prevTask.effort || null } : {}),
    strategy: 'single_zero_history_subagent_with_mcp_proxy',
    mode: 'fresh',
    reuseSubagent: false
  };

  return {
    mode: 'fresh',
    executionConfig,
    claimRule,
    contextFields: {
      ...(curHistory.length ? { history: curHistory } : {}),
      ...(curCwd ? { cwdHint: curCwd } : {}),
      ...(curInstructions.length ? { clientInstructions: curInstructions } : {}),
      ...(curRuntime.length ? { runtimeContext: curRuntime } : {}),
      ...(compactTools.length ? { localTools: compactTools } : {})
    },
    hasTools: curTools.length > 0
  };
}
