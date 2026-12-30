/**
 * 断点续传下载（S03 实现）
 * ========================
 * fetchFile(dest, urls, { sha256, onProgress }) -> Promise<void>
 * 照 aurabot 的 fetch_file.py（MIT）迁成 Node 包装：spawn Python 脚本走系统代理，
 * 支持 .download 断点续传、6 轮多源轮换、卡住/太慢换源、sha256 校验不符换源。
 * 超时由调用方包，这里不写死。
 */
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createProgressParser, createLineSplitter, safeCall } from './dl-progress.mjs';

const FETCH_SCRIPT = fileURLToPath(new URL('../vendor/fetch_file.py', import.meta.url));

function pythonCandidates(preferred) {
  const first = preferred || process.env.SONG_COVER_PYTHON || process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  return [...new Set([first, 'python3', 'python'])];
}

/** 依次尝试可用解释器；只有 ENOENT 才换下一个，脚本自身的失败照常返回退出码。 */
function runPython(args, { python, timeoutMs, onSpawn, onStdout } = {}) {
  const candidates = pythonCandidates(python);
  const attempt = (i) => new Promise((resolve, reject) => {
    const c = spawn(candidates[i], [FETCH_SCRIPT, ...args], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    try { onSpawn?.(c); } catch { /* 回调失败不影响下载 */ }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    const finish = (fn, value) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); fn(value); };
    if (Number(timeoutMs) > 0) {
      timer = setTimeout(() => {
        try { c.kill(); } catch { /* 已退出 */ }
        finish(reject, new Error('下载超时（处理时间太长）'));
      }, Number(timeoutMs));
      timer.unref?.();
    }
    c.stdout.setEncoding('utf8');
    c.stderr.setEncoding('utf8');
    c.stdout.on('data', (s) => { stdout += s; safeCall(onStdout, s); });
    c.stderr.on('data', (s) => { stderr = (stderr + s).slice(-4000); });
    c.on('error', (error) => {
      if (error?.code === 'ENOENT' && i + 1 < candidates.length) { finish(resolve, attempt(i + 1)); return; }
      finish(reject, error);
    });
    c.on('close', (code) => finish(resolve, { code, stdout, stderr }));
  });
  return attempt(0);
}

export async function fetchFile(dest, urls, opts) {
  const { sha256, onProgress, onRawLine, python, timeoutMs, onSpawn, isCancelled } = opts || {};
  const cancelled = () => typeof isCancelled === 'function' && Boolean(isCancelled());
  if (!dest) throw new Error('下载目标路径不能为空');
  if (!Array.isArray(urls) || !urls.length) throw new Error('没有可用的下载地址');
  // 取消补丁：已取消时直接失败，不 spawn 下载子进程
  if (cancelled()) throw new Error('已取消安装');
  // 已有文件直接跳过；断点续传交给 Python 脚本的 .download 临时文件
  if (existsSync(dest) && statSync(dest).size > 0) return;

  const args = [...(sha256 ? ['--sha256', String(sha256)] : []), dest, ...urls.map(String)];
  const parser = createProgressParser(onProgress);
  const raw = createLineSplitter(onRawLine);
  const { code, stderr } = await runPython(args, {
    python, timeoutMs, onSpawn,
    onStdout: (chunk) => { parser.feed(chunk); raw.feed(chunk); },
  });
  parser.end();
  raw.end();
  if (cancelled()) throw new Error('已取消安装');
  if (code !== 0) {
    const detail = String(stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
    throw new Error(`下载失败（已尝试所有地址）${detail ? '：' + detail : ''}`);
  }
}
