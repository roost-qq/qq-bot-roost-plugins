/**
 * S24：下载器输出行解析工具（纯函数，无外部依赖）。
 * - createProgressParser：把 fetch_file.py 的 `progress <done> <total>` 行按块实时解析并去重。
 * - createLineSplitter：把原始 stdout 按行切分（给面板日志显示原始输出用）。
 * - safeCall：回调异常吞掉，不影响下载。
 */

export function safeCall(fn, a, b) {
  try {
    if (typeof fn === 'function') fn(a, b);
  } catch { /* 回调失败不影响下载 */ }
}

export function parseProgressLine(line) {
  const m = String(line || '').trim().match(/^progress\s+(\d+)\s+(\d+)/);
  if (!m || !Number(m[2])) return null;
  return [Number(m[1]), Number(m[2])];
}

export function createLineSplitter(onLine) {
  let buf = '';
  const emit = (line) => {
    const t = String(line || '').trim();
    if (t) safeCall(onLine, t);
  };
  return {
    feed(chunk) {
      buf += String(chunk || '');
      let at;
      while ((at = buf.indexOf('\n')) >= 0) {
        emit(buf.slice(0, at));
        buf = buf.slice(at + 1);
      }
    },
    end() {
      const rest = buf;
      buf = '';
      emit(rest);
    },
  };
}

export function createProgressParser(onProgress) {
  let lastKey = '';
  const emit = (pair) => {
    if (!pair) return;
    const key = pair[0] + '/' + pair[1];
    if (key === lastKey) return;
    lastKey = key;
    safeCall(onProgress, pair[0], pair[1]);
  };
  const splitter = createLineSplitter((line) => emit(parseProgressLine(line)));
  return {
    feed: (chunk) => splitter.feed(chunk),
    end: () => splitter.end(),
  };
}
