/**
 * S38：MCP 侧最小就绪视图（对齐 aurabot）
 * ======================================
 * AI 只看「现在能不能唱」：ready / enabled / engine / missing / message。
 * 不返回任务进度、队列、历史、音色列表、会话内容或本地路径——这些只给面板。
 */

export function aiStatus(st) {
  const s = st && typeof st === 'object' ? st : {};
  return {
    ready: Boolean(s.ready),
    enabled: s.enabled !== false,
    engine: String(s.engine || ''),
    missing: Array.isArray(s.missing) ? s.missing.map((x) => String(x)) : [],
    message: String(s.message || ''),
  };
}

export function statusTool(pipeline) {
  const st = pipeline && typeof pipeline.status === 'function' ? pipeline.status() : null;
  return aiStatus(st);
}
