import modelList from '../magpie-dot-bridge/models.json' with { type: 'json' };

const ALLOWED_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);

export const MODELS = modelList.map(m => ({
  id: m.id,
  name: m.name,
  preference: m.preference ?? m.id,
  efforts: Array.isArray(m.efforts) ? m.efforts : [],
  fixedEffort: m.fixedEffort ?? null
}));

const MODEL_MAP = new Map(MODELS.map(m => [m.id.toLowerCase(), m]));

export function resolveModelAndEffort(rawModel, rawEffort, defaultModel = 'auto') {
  const requested = typeof rawModel === 'string' && rawModel.trim() ? rawModel.trim() : 'gpt-auto';
  let key = requested.toLowerCase();
  let inlineEffort = null;

  // Support shorthand like "gpt-6.3-astra:ultra" or "gpt-6.3-astra@max" for clients without an effort UI.
  const colonMatch = /^(.+?)[:@]([a-z]+)$/.exec(key);
  if (colonMatch && ALLOWED_EFFORTS.has(colonMatch[2])) {
    key = colonMatch[1];
    inlineEffort = colonMatch[2];
  }
  if (key === 'astra-6.3') key = 'gpt-6.3-astra';

  const entry = MODEL_MAP.get(key);
  const explicitEffort = typeof rawEffort === 'string' && rawEffort.trim()
    ? rawEffort.trim().toLowerCase()
    : inlineEffort;

  if (entry) {
    let effort = entry.fixedEffort ?? null;
    if (!effort && explicitEffort && entry.efforts.includes(explicitEffort)) {
      effort = explicitEffort;
    }
    if (!effort && !explicitEffort && /^gpt-6\.[23]-astra$/.test(entry.preference) && entry.efforts.includes('high')) {
      effort = 'high';
    }
    return {
      responseModel: requested,
      dotModel: entry.preference,
      reasoningEffort: effort
    };
  }

  // Gracefully accept arbitrary third-party client model IDs (e.g. Claude Code's claude-sonnet-* or OpenAI's gpt-4o)
  // by routing to defaultModel (default: 'auto') while echoing the requested model string back to the client.
  const fallbackEntry = MODEL_MAP.get(String(defaultModel || 'auto').toLowerCase());
  const dotModel = fallbackEntry ? fallbackEntry.preference : (defaultModel || 'auto');
  const effort = dotModel !== 'auto' && explicitEffort && ALLOWED_EFFORTS.has(explicitEffort) ? explicitEffort : null;
  return {
    responseModel: requested,
    dotModel,
    reasoningEffort: effort
  };
}

export function openAiModelsResponse() {
  const created = 1767225600;
  return {
    object: 'list',
    data: MODELS.map(m => ({
      id: m.id,
      object: 'model',
      created,
      owned_by: 'dot-bridge',
      display_name: m.name,
      context_window: 2000000,
      max_output_tokens: 200000
    }))
  };
}
