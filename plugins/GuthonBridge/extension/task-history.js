(function initializeTaskHistory(root) {
  const operations = new Set(['refresh-api-source']);
  const fields = ['sourceType','sourceId','pageId','procedureId','alias','funId','dataSourceId','systemId','scriptType'];
  const validStates = new Set(['COMPLETED', 'FAILED', 'UNKNOWN']);
  const DEFAULT_MAX_PER_SCOPE = 20;
  const DEFAULT_MAX_TOTAL = 100;

  function sanitizeText(value, maxLength = 240) {
    if (typeof value !== 'string') return '';
    return value
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/(?:password|secret|token|authorization|bearer|credential)\s*[:=]\s*\S+/gi, '[redacted]')
      .trim()
      .slice(0, maxLength);
  }

  function normalizeState(entry) {
    return validStates.has(entry?.state) ? entry.state : 'COMPLETED';
  }

  function resolveCreateState(result) {
    if (validStates.has(result?.state)) return result.state;
    if (result?.ok === true) return 'COMPLETED';
    return null;
  }

  function create(record, result, pageOrigin) {
    const state = resolveCreateState(result);
    if (!state || !operations.has(record?.operation)
        || !/^\d{13}_[a-f0-9-]{36}$/.test(record?.requestId || '')
        || (typeof record.workspaceKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$(?![\s\S])/.test(record.workspaceKey))) return null;
    const payload = { workspaceKey: record.workspaceKey };
    for (const key of fields) {
      const value = record.payload?.[key];
      if (value !== undefined) {
        if (typeof value !== 'string' || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) return null;
        payload[key] = value;
      }
    }
    const errorCode = typeof result?.errorCode === 'string' && /^[A-Z0-9_:-]{2,64}$/.test(result.errorCode)
      ? result.errorCode : '';
    const message = state === 'COMPLETED' ? '' : sanitizeText(result?.message || record?.message || '');
    return {
      requestId: record.requestId,
      workspaceKey: record.workspaceKey,
      pageOrigin,
      operation: record.operation,
      state,
      payload,
      completedAt: Date.now(),
      outputDir: state === 'COMPLETED' && typeof result?.outputDir === 'string' ? result.outputDir.slice(0, 2000) : '',
      ...(errorCode ? { errorCode } : {}),
      ...(message ? { message } : {}),
    };
  }

  function replay(entry, pageOrigin) {
    if (!entry || entry.pageOrigin !== pageOrigin) throw new Error('请在原谷神平台来源下重拉此对象');
    if (normalizeState(entry) === 'UNKNOWN') throw new Error('结果未知的历史任务禁止直接重拉，请先核对工作区状态');
    const sanitized = create(entry, { ok: true, state: 'COMPLETED', outputDir: entry.outputDir }, pageOrigin);
    if (!sanitized) throw new Error('历史对象身份无效或超出可重拉范围');
    return { type: sanitized.operation, payload: { ...sanitized.payload, pageOrigin } };
  }

  function retain(records, entry, options = {}) {
    const maxPerScope = Number.isInteger(options.limit) && options.limit > 0
      ? options.limit
      : (Number.isInteger(options.maxPerScope) && options.maxPerScope > 0 ? options.maxPerScope : DEFAULT_MAX_PER_SCOPE);
    const maxTotal = Number.isInteger(options.limit) && options.limit > 0
      ? options.limit
      : (Number.isInteger(options.maxTotal) && options.maxTotal > 0 ? options.maxTotal : DEFAULT_MAX_TOTAL);
    const sorted = [entry, ...(Array.isArray(records) ? records : [])
      .filter(item => item && Number.isFinite(item.completedAt) && item.requestId !== entry.requestId)]
      .sort((a, b) => b.completedAt - a.completedAt);
    const scopeCounts = new Map();
    const kept = [];
    for (const item of sorted) {
      if (kept.length >= maxTotal) break;
      const scope = `${item.pageOrigin || ''}::${item.workspaceKey || ''}`;
      const count = scopeCounts.get(scope) || 0;
      if (count >= maxPerScope) continue;
      scopeCounts.set(scope, count + 1);
      kept.push(item);
    }
    return kept;
  }

  function filter(records, { pageOrigin, workspaceKey, states, limit = DEFAULT_MAX_TOTAL } = {}) {
    const stateSet = Array.isArray(states) && states.length
      ? new Set(states.filter(item => validStates.has(item)))
      : null;
    const cap = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_MAX_TOTAL;
    return (Array.isArray(records) ? records : [])
      .filter(item => item && Number.isFinite(item.completedAt) && operations.has(item.operation))
      .filter(item => !pageOrigin || item.pageOrigin === pageOrigin)
      .filter(item => !workspaceKey || item.workspaceKey === workspaceKey)
      .filter(item => !stateSet || stateSet.has(normalizeState(item)))
      .map(item => ({ ...item, state: normalizeState(item) }))
      .sort((a, b) => b.completedAt - a.completedAt)
      .slice(0, cap);
  }

  function clear(records, { pageOrigin, workspaceKey, states } = {}) {
    const stateSet = Array.isArray(states) && states.length
      ? new Set(states.filter(item => validStates.has(item)))
      : null;
    const kept = [];
    let removed = 0;
    for (const item of (Array.isArray(records) ? records : [])) {
      if (!item || !Number.isFinite(item.completedAt)) continue;
      const matchesOrigin = !pageOrigin || item.pageOrigin === pageOrigin;
      const matchesWorkspace = !workspaceKey || item.workspaceKey === workspaceKey;
      const matchesState = !stateSet || stateSet.has(normalizeState(item));
      if (matchesOrigin && matchesWorkspace && matchesState) {
        removed += 1;
      } else {
        kept.push(item);
      }
    }
    return { kept, removed };
  }

  function countsByState(records, { pageOrigin, workspaceKey } = {}) {
    const counts = { COMPLETED: 0, FAILED: 0, UNKNOWN: 0 };
    for (const item of filter(records, { pageOrigin, workspaceKey, limit: 1000 })) {
      counts[normalizeState(item)] += 1;
    }
    return counts;
  }

  function workspaces(records, pageOrigin) {
    const set = new Set();
    for (const item of filter(records, { pageOrigin, limit: 1000 })) {
      if (item.workspaceKey) set.add(item.workspaceKey);
    }
    return [...set].sort();
  }

  const api = { create, replay, retain, filter, clear, countsByState, workspaces, normalizeState };
  root.GuthonBridgeTaskHistory = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
