/**
 * 引擎适配器 · 云端（自定义 HTTP 接口，S14）
 * =========================================
 * 形状同 lib/CONTRACT.md §(a) 的四引擎 + 额外字段：
 *   { id:'cloud', engine:'cloud', voices, importVoice, probe, convert, explainError, installSteps, install }
 *
 * 契约（README / CONTRACT S14 逐字一致）：
 *   - 请求：POST <cloudApiUrl>，头 Content-Type: application/json、Accept: application/json, audio/*、
 *     有 key 时 Authorization: Bearer <cloudApiKey>、X-Song-Cover-Task: cover|convert；
 *     body JSON { task, model, voice, pitch, format:'wav', filename, audioBase64 }。
 *   - 响应（HTTP 2xx 任一即成功）：JSON { audio: base64, format? } / { audioBase64: base64 }，
 *     或非 JSON 二进制（Content-Type audio/* 或 application/octet-stream）。
 *   - 音频校验：非空且魔数像音频（RIFF / ID3 / OggS / fLaC / FF F? / ftyp），否则「云端返回的内容不是有效音频」。
 *   - 错误：非 2xx 映射中文；网络「云端接口连不上」；超时「云端接口超时」；任何消息不含 cloudApiKey 原文。
 *
 * 不依赖 root、不读本地环境；convert 用注入的 fetchImpl（缺省全局 fetch），供离线测试 mock。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';

const MAX_PITCH = 24;
const MIN_PITCH = -24;

function clampPitch(pitch) {
  const n = Number(pitch);
  if (!Number.isFinite(n)) return 0;
  return Math.max(MIN_PITCH, Math.min(MAX_PITCH, Math.round(n)));
}

/** 按文件头魔数判音频格式；不是音频返回 ''。 */
function audioExtOf(buf) {
  if (!buf || buf.length < 4) return '';
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.toString('ascii', 0, 4) === 'RIFF') return 'wav';
  if (b.length >= 3 && b.toString('ascii', 0, 3) === 'ID3') return 'mp3';
  if (b.toString('ascii', 0, 4) === 'OggS') return 'ogg';
  if (b.toString('ascii', 0, 4) === 'fLaC') return 'flac';
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return 'mp3';
  if (b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp') return 'm4a';
  return '';
}

/**
 * 构造请求：{ json, headers }。
 * headers 含 Content-Type / Accept / X-Song-Cover-Task；Authorization 仅在传入 key 非空时出现。
 */
export function buildCloudPayload({ task, model, voice, pitch, audioBuf, filename, apiKey, key } = {}) {
  const t = task === 'convert' ? 'convert' : 'cover';
  const buf = Buffer.isBuffer(audioBuf) ? audioBuf : Buffer.from(audioBuf || '');
  const secret = String(apiKey !== undefined ? apiKey : (key !== undefined ? key : '')).trim();
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, audio/*',
    'X-Song-Cover-Task': t,
  };
  if (secret) headers.Authorization = `Bearer ${secret}`;
  const body = {
    task: t,
    model: String(model ?? ''),
    voice: voice === null || voice === undefined ? '' : String(voice),
    pitch: clampPitch(pitch),
    format: 'wav',
    filename: String(filename || 'song.wav'),
    audioBase64: buf.toString('base64'),
  };
  return { json: JSON.stringify(body), headers };
}

/**
 * 解析响应：{ ok, audio: Buffer|null, ext, message }。
 * 支持 JSON { audio } / { audioBase64 }（允许 data:audio/...;base64, 前缀）与 raw binary。
 */
export function parseCloudResponse({ status = 200, contentType = '', buf } = {}) {
  const code = Number(status) || 0;
  if (code && !(code >= 200 && code < 300)) {
    return { ok: false, audio: null, ext: '', message: '云端接口返回 HTTP ' + code };
  }
  const body = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  const ct = String(contentType || '').toLowerCase();
  const text = body.toString('utf8').trim();
  const looksJson = ct.includes('json') || text.startsWith('{');
  if (looksJson) {
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, audio: null, ext: '', message: '云端返回的内容不是有效音频' };
    }
    let raw = data.audio;
    if (raw === undefined || raw === null || raw === '') raw = data.audioBase64;
    if (typeof raw !== 'string' || !raw.trim()) {
      return { ok: false, audio: null, ext: '', message: '云端返回的内容不是有效音频' };
    }
    let b64 = raw.trim();
    const dataUrl = b64.match(/^data:[^;,]+;base64,(.*)$/is);
    if (dataUrl) b64 = dataUrl[1];
    b64 = b64.replace(/\s+/g, '');
    if (!b64 || b64.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
      return { ok: false, audio: null, ext: '', message: '云端返回的内容不是有效音频' };
    }
    const audio = Buffer.from(b64, 'base64');
    const ext = audioExtOf(audio);
    if (!audio.length || !ext) {
      return { ok: false, audio: null, ext: '', message: '云端返回的内容不是有效音频' };
    }
    return { ok: true, audio, ext, message: '云端返回音频（' + ext + '）' };
  }
  const ext = audioExtOf(body);
  if (!body.length || !ext) {
    return { ok: false, audio: null, ext: '', message: '云端返回的内容不是有效音频' };
  }
  return { ok: true, audio: body, ext, message: '云端返回音频（' + ext + '）' };
}

function scrubDetail(bodyText, secret) {
  let s = String(bodyText || '');
  if (!s) return '';
  if (secret) s = s.split(secret).join('[已隐藏]');
  try {
    const j = JSON.parse(s);
    if (j && typeof j === 'object' && !Array.isArray(j)) {
      const m = j.error !== undefined ? j.error : (j.message !== undefined ? j.message : (j.msg !== undefined ? j.msg : j.detail));
      if (typeof m === 'string' && m.trim()) s = m.trim();
      else if (m && typeof m === 'object') s = JSON.stringify(m);
    }
  } catch { /* 非 JSON 原样清洗 */ }
  s = s.replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s"']*/gi, '$1[已隐藏]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, (u) => u.replace(/([?&](?:key|api_key|token|access_token)=)[^&]*/gi, '$1[已隐藏]'))
    .replace(/[A-Za-z]:[\\/][^\s"'<>]+/g, '[路径]')
    .replace(/(^|[\s"'(])\/(?:[^\s"'<>/]+\/)+[^\s"'<>]*/g, '$1[路径]')
    .replace(/\s+/g, ' ')
    .trim();
  return s.slice(0, 200);
}

/** 把云端错误翻成中文人话；bodyText 里出现的 key / URL query key 一律抹掉。 */
export function explainCloudError({ status = 0, bodyText = '', network = false, timeout = false, hasKey = false, key = '', apiKey = '' } = {}) {
  const secret = String(key || apiKey || '');
  if (timeout) return '云端接口超时：请检查网络或缩短片段后重试（可调大超时分钟）';
  if (network) return '云端接口连不上：请检查接口地址、网络或代理设置';
  const code = Number(status) || 0;
  const detail = scrubDetail(bodyText, secret);
  let head;
  if (code === 400) head = '云端接口返回 400：请求参数不对，请检查接口地址与模型/音色名';
  else if (code === 401 || code === 403) {
    head = hasKey === false
      ? `云端接口返回 ${code}：密钥无效或无权限（还没填 API Key？请检查「云端 API Key」）`
      : `云端接口返回 ${code}：API Key 无效或无权限，请检查「云端 API Key」`;
  } else if (code === 404) head = '云端接口返回 404：地址不对，请检查接口地址';
  else if (code === 413) head = '云端接口返回 413：音频太大，请缩短片段后重试';
  else if (code === 429) head = '云端接口返回 429：调用太频繁或额度不足，请稍后再试';
  else if (code >= 500) head = `云端接口返回 ${code}：云端服务异常，请稍后再试或联系服务提供方`;
  else if (code >= 400) head = `云端接口返回 ${code}：请求没成功，请检查接口设置`;
  else head = '云端接口调用失败：请检查接口地址与网络';
  return detail ? `${head}（${detail}）` : head;
}

function headerOf(res, name) {
  const h = res && res.headers;
  if (!h) return '';
  try {
    if (typeof h.get === 'function') return String(h.get(name) || '');
  } catch { /* 忽略 */ }
  const key = name.toLowerCase();
  if (typeof h === 'object') {
    for (const k of Object.keys(h)) {
      if (k.toLowerCase() === key) return String(h[k] || '');
    }
  }
  return '';
}

const INSTALL_STEPS = ['填写云端接口地址', '测试连接', '保存设置'];

export default {
  id: 'cloud',
  engine: 'cloud',

  voices() { return []; },

  importVoice() {
    return { ok: false, added: [], message: '云端引擎不需要导入本地音色；请在「云端接口」里填写模型/音色名' };
  },

  probe() { return { ready: true, parts: {}, message: '' }; },

  installSteps: INSTALL_STEPS,

  async install() {
    return { ok: false, message: '云端引擎不需要本地安装，请在面板填好云端接口后点「测试连接」' };
  },

  explainError(msg) {
    const s = String(msg || '').trim();
    return s || '云端接口调用失败';
  },

  async convert({ input, output, voice, pitch, cfg, log, timeoutMin, fetchImpl }) {
    const c = cfg || {};
    const url = String(c.cloudApiUrl || '').trim();
    const key = String(c.cloudApiKey || '').trim();
    const model = String(c.cloudModel || '').trim();
    const task = c.cloudMode === 'convert' ? 'convert' : 'cover';
    if (!url) throw new Error('云端接口还没配置：请在面板「环境与安装 → 云端接口」填好地址并保存');
    if (!/^https?:\/\//i.test(url)) throw new Error('接口地址要以 http:// 或 https:// 开头');
    let audioBuf;
    try { audioBuf = readFileSync(input); } catch { throw new Error('要上传的音频读不到，请检查输入文件'); }
    if (!audioBuf || !audioBuf.length) throw new Error('要上传的音频是空的');
    const voiceId = voice && typeof voice === 'object' ? String(voice.id ?? '') : String(voice ?? '');
    const { json, headers } = buildCloudPayload({
      task, model, voice: voiceId, pitch, audioBuf,
      filename: basename(String(input || '')) || 'song.wav', apiKey: key,
    });
    const mins = Number(timeoutMin) > 0 ? Number(timeoutMin) : 20;
    const timeoutMs = Math.max(1, Math.round(mins * 60_000));
    const f = fetchImpl || fetch;
    let res;
    try {
      res = await f(url, { method: 'POST', headers, body: json, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const isTimeout = Boolean(e && (e.name === 'TimeoutError' || e.name === 'AbortError'
        || /timeout|timed? out|aborted|超时/i.test(String(e.message || e))));
      const msg = explainCloudError({ status: 0, bodyText: '', network: !isTimeout, timeout: isTimeout, hasKey: Boolean(key), key });
      try { log?.(`云端接口调用失败：${msg}`); } catch { /* 日志失败不影响 */ }
      throw new Error(msg);
    }
    const status = Number(res && res.status) || 0;
    let buf = Buffer.alloc(0);
    if (res && typeof res.arrayBuffer === 'function') {
      try { buf = Buffer.from(await res.arrayBuffer()); } catch { buf = Buffer.alloc(0); }
    }
    if (!(status >= 200 && status < 300)) {
      let bodyText = buf.length ? buf.toString('utf8') : '';
      if (!bodyText && res && typeof res.text === 'function') {
        try { bodyText = String(await res.text()); } catch { bodyText = ''; }
      }
      const msg = explainCloudError({ status, bodyText, network: false, timeout: false, hasKey: Boolean(key), key });
      try { log?.(`云端接口返回错误：${msg}`); } catch { /* 忽略 */ }
      throw new Error(msg);
    }
    const parsed = parseCloudResponse({ status, contentType: headerOf(res, 'content-type'), buf });
    if (!parsed.ok) {
      const msg = parsed.message || '云端返回的内容不是有效音频';
      try { log?.(`云端返回无法使用：${msg}`); } catch { /* 忽略 */ }
      throw new Error(msg);
    }
    const ext = parsed.ext || 'wav';
    const out = /[\\/][^\\/]+$/.test(String(output || ''))
      ? String(output).replace(/\.[^./\\]+$/, '') + '.' + ext
      : String(output || 'cloud') + '.' + ext;
    try { mkdirSync(dirname(out), { recursive: true }); } catch { /* 目录已存在 */ }
    writeFileSync(out, parsed.audio);
    return out;
  },
};
