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

const FETCH_SCRIPT = fileURLToPath(new URL('../vendor/fetch_file.py', import.meta.url));

function pythonCandidates() {
  const preferred = process.env.SONG_COVER_PYTHON || process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  return [...new Set([preferred, 'python3', 'python'])];
}

/** 依次尝试可用解释器；只有 ENOENT 才换下一个，脚本自身的失败照常返回退出码。 */
function runPython(args) {
  const candidates = pythonCandidates();
  const attempt = (i) => new Promise((resolve, reject) => {
    const c = spawn(candidates[i], [FETCH_SCRIPT, ...args], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    let stdout = '';
    let stderr = '';
    c.stdout.setEncoding('utf8');
    c.stderr.setEncoding('utf8');
    c.stdout.on('data', (s) => { stdout += s; });
    c.stderr.on('data', (s) => { stderr = (stderr + s).slice(-4000); });
    c.on('error', (error) => {
      if (error?.code === 'ENOENT' && i + 1 < candidates.length) { resolve(attempt(i + 1)); return; }
      reject(error);
    });
    c.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  return attempt(0);
}

export async function fetchFile(dest, urls, opts) {
  const { sha256, onProgress } = opts || {};
  if (!dest) throw new Error('下载目标路径不能为空');
  if (!Array.isArray(urls) || !urls.length) throw new Error('没有可用的下载地址');
  // 已有文件直接跳过；断点续传交给 Python 脚本的 .download 临时文件
  if (existsSync(dest) && statSync(dest).size > 0) return;

  const args = [...(sha256 ? ['--sha256', String(sha256)] : []), dest, ...urls.map(String)];
  const { code, stdout, stderr } = await runPython(args);
  for (const line of String(stdout).split(/\r?\n/)) {
    const m = line.match(/^progress\s+(\d+)\s+(\d+)/);
    if (m && Number(m[2])) { onProgress?.(Number(m[1]), Number(m[2])); continue; }
    // retry / done 行留作诊断锚点：成功由退出码判定，换源由脚本内部处理
  }
  if (code !== 0) {
    const detail = String(stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
    throw new Error(`下载失败（已尝试所有地址）${detail ? '：' + detail : ''}`);
  }
}
