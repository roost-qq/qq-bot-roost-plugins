/**
 * 音频处理（S03 实现）
 * ====================
 *   probeDuration(file) -> Promise<number>
 *   readPcm(file, rate) -> Promise<Buffer|null>
 *   meanVolume(file) -> Promise<number>
 *   medianF0(pcm, rate) -> number|null
 *   mixArgs({ vocals, inst, vol, iv, out }) -> string[]
 *   fadeArgs(length) -> string
 *   encodeSilk(wavBuffer) -> Promise<{ silk, durationSec, rms }>
 * ffmpeg 调用、混音参数迁移自 aurabot（MIT）；SILK 规范化照 voice-reply/lib/audio.mjs。
 * 版权声明见 THIRD-PARTY.md。
 */
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { medianF0 as pitchMedianF0 } from './pitch.mjs';
import { clipFade } from './segment.mjs';
import { resolveFfmpeg } from './envcheck.mjs';

const MAX_PCM_BYTES = 64 * 1024 * 1024;
const SILK_RATES = new Set([8000, 12000, 16000, 24000, 32000, 44100, 48000]);
const SILK_VENDOR = fileURLToPath(new URL('../vendor/silk-wasm/index.mjs', import.meta.url));

function ffmpegBin(env = process.env) {
  return resolveFfmpeg(env).path || 'ffmpeg';
}

/** ffmpeg -i 把时长打在 stderr 上，退出码通常是 1；这里自己接输出。 */
export async function probeDuration(file, ffmpeg) {
  const bin = ffmpeg || ffmpegBin();
  return new Promise((resolve) => {
    const c = spawn(bin, ['-hide_banner', '-i', file], { windowsHide: true });
    let s = '';
    c.stderr.on('data', (b) => { s += b; });
    c.on('error', () => resolve(0));
    c.on('exit', () => {
      const m = s.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      resolve(m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0);
    });
  });
}

/** 用 ffmpeg 离线读单声道 PCM；失败/30 秒卡住返回 null。必须消费 stderr 防管道塞死。 */
export async function readPcm(file, rate, ffmpeg) {
  const sampleRate = Number(rate) > 0 ? Number(rate) : 8000;
  const bin = ffmpeg || ffmpegBin();
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let stderr = '';
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const c = spawn(bin, ['-hide_banner', '-loglevel', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', '-'], { windowsHide: true });
    const timer = setTimeout(() => { try { c.kill(); } catch { /* 已退出 */ } finish(null); }, 30000);
    c.stdout.on('data', (buf) => {
      // 正常一首歌几分钟也就几 MB；超过 64 MB 不收了，避免异常文件把内存吃满
      if (total < MAX_PCM_BYTES) { chunks.push(buf); total += buf.length; }
    });
    c.stderr.on('data', (buf) => { stderr = (stderr + buf.toString()).slice(-2000); });
    c.on('error', () => { clearTimeout(timer); finish(null); });
    c.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0 && stderr) {
        // 分析只是锦上添花，失败原因留给调用方日志，不影响主流程
        process.stderr.write('副歌定位读 PCM 失败：' + stderr.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ') + '\n');
      }
      finish(code === 0 && total ? Buffer.concat(chunks) : null);
    });
  });
}

/** volumedetect 的 mean_volume；-inf 记 -200。 */
export async function meanVolume(file, ffmpeg) {
  const bin = ffmpeg || ffmpegBin();
  return new Promise((resolve) => {
    const c = spawn(bin, ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { windowsHide: true });
    let s = '';
    c.stderr.on('data', (b) => { s += b; });
    c.on('error', () => resolve(0));
    c.on('exit', () => {
      const m = s.match(/mean_volume:\s*(-?[\d.]+|-inf)/);
      resolve(m ? (m[1] === '-inf' ? -200 : Number(m[1])) : 0);
    });
  });
}

/** 与 pitch.mjs 的同名纯算法共用实现：这里只负责把 s16le PCM 转成浮点采样。 */
export function medianF0(pcm, rate) {
  if (pcm instanceof Float32Array) return pitchMedianF0(pcm, rate);
  const b = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm || []);
  const n = Math.floor(b.length / 2);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = b.readInt16LE(i * 2) / 32768;
  return pitchMedianF0(samples, rate);
}

/** 混音：有伴奏走 amix，清唱只留人声；两者都过 alimiter 防削顶。 */
export function mixArgs(opts) {
  const { vocals, inst, vol, iv, out, clean } = opts || {};
  const head = ['-y', '-hide_banner', '-loglevel', 'error', '-i', vocals];
  const tail = ['-ac', '2', '-ar', '44100', '-b:a', '192k', out];
  /** S41 实验：混音前给人声加 60 Hz 高通，去掉低频隆隆声（默认由 mixClean 开启）。 */
  const vocalChain = clean ? `highpass=f=60,volume=${vol}` : `volume=${vol}`;
  if (!inst) return [...head, '-af', `${vocalChain},alimiter=limit=0.95`, ...tail];
  return [
    ...head, '-i', inst, '-filter_complex',
    `[0:a]${vocalChain}[v];[1:a]volume=${iv}[i];[v][i]amix=inputs=2:duration=longest,volume=2,alimiter=limit=0.95`,
    ...tail,
  ];
}

export function fadeArgs(length) {
  return clipFade(length);
}

/** 解析 WAV 并归一成单声道 16-bit；保留原采样率与增益。 */
function normalizeWav(input) {
  const b = Buffer.from(input);
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('音轨不是有效 WAV');
  }
  let fmt;
  let data;
  for (let off = 12; off + 8 <= b.length;) {
    const size = b.readUInt32LE(off + 4);
    const end = off + 8 + size;
    if (end > b.length) throw new Error('WAV 数据截断；请关闭服务端流式输出');
    const id = b.toString('ascii', off, off + 4);
    if (id === 'fmt ') {
      if (size < 16) throw new Error('WAV 格式头过短');
      fmt = {
        format: b.readUInt16LE(off + 8), channels: b.readUInt16LE(off + 10),
        rate: b.readUInt32LE(off + 12), align: b.readUInt16LE(off + 20), bits: b.readUInt16LE(off + 22),
      };
    }
    if (id === 'data') data = b.subarray(off + 8, end);
    off = end + size % 2;
  }
  if (!fmt || !data?.length || !SILK_RATES.has(fmt.rate) || ![1, 2].includes(fmt.channels)) {
    if (fmt && [11025, 22050].includes(fmt.rate)) {
      throw new Error(`SILK 不支持 ${fmt.rate} Hz（编出来是静音），请先转成 8/12/16/24/32/44.1/48 kHz`);
    }
    throw new Error('WAV 缺少有效音轨，或采样率/声道不受支持');
  }
  if (!(fmt.format === 1 && [8, 16, 24, 32].includes(fmt.bits)) && !(fmt.format === 3 && [32, 64].includes(fmt.bits))) {
    throw new Error('WAV 需要 PCM 或浮点音频');
  }
  if (fmt.align !== fmt.channels * fmt.bits / 8 || data.length % fmt.align) {
    throw new Error('WAV 音轨长度与采样格式不一致');
  }
  const samples = data.length / fmt.align;
  const durationSec = samples / fmt.rate;
  if (!(durationSec > 0)) throw new Error('WAV 音轨时长无效');

  const pcm = Buffer.alloc(samples * 2);
  let sum = 0;
  const step = fmt.bits / 8;
  function sample(off) {
    if (fmt.format === 3) return fmt.bits === 32 ? data.readFloatLE(off) : data.readDoubleLE(off);
    if (fmt.bits === 8) return (data[off] - 128) / 128;
    if (fmt.bits === 16) return data.readInt16LE(off) / 32768;
    if (fmt.bits === 24) return data.readIntLE(off, 3) / 8388608;
    return data.readInt32LE(off) / 2147483648;
  }
  for (let i = 0; i < samples; i++) {
    let v = 0;
    for (let ch = 0; ch < fmt.channels; ch++) v += sample(i * fmt.align + ch * step) / fmt.channels;
    if (!Number.isFinite(v)) throw new Error('WAV 包含无效采样值');
    const s = Math.round(Math.max(-1, Math.min(32767 / 32768, v)) * 32768);
    sum += s * s;
    pcm.writeInt16LE(s, i * 2);
  }
  const rms = Math.sqrt(sum / samples);
  if (rms < 1) throw new Error('音轨是静音，未生成语音条');
  const header = Buffer.alloc(44);
  header.write('RIFF'); header.writeUInt32LE(pcm.length + 36, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(fmt.rate, 24); header.writeUInt32LE(fmt.rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return { wav: Buffer.concat([header, pcm]), durationSec, rms, sampleRate: fmt.rate };
}

/** WAV → SILK：编码后自解码查 RMS，<1 直接抛错，宁可失败也不出静音条。 */
export async function encodeSilk(wavBuffer) {
  const { wav, durationSec, rms } = normalizeWav(wavBuffer);
  const silk = await import(pathToFileURL(SILK_VENDOR).href);
  const encoded = await silk.encode(wav, 0);
  const bytes = Buffer.from(encoded?.data || []);
  if (!bytes.length || !silk.isSilk(bytes) || silk.getDuration(bytes) <= 0) throw new Error('SILK 编码结果无效');
  const decoded = await silk.decode(bytes, 24000);
  const pcm = Buffer.from(decoded?.data || []);
  let sum = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) { const n = pcm.readInt16LE(i); sum += n * n; }
  const outRms = Math.sqrt(sum / Math.max(1, pcm.length / 2));
  if (!pcm.length || outRms < 1) throw new Error('SILK 编码后音轨为静音，未生成语音条');
  return { silk: bytes, durationSec, rms };
}
