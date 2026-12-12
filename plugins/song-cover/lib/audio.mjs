/**
 * 音频处理（S03 实现）
 * ====================
 * 签名见 lib/CONTRACT.md §(b)：
 *   probeDuration(file) -> Promise<number>
 *   readPcm(file, rate) -> Promise<Buffer|null>
 *   meanVolume(file) -> Promise<number>
 *   medianF0(pcm, rate) -> number|null
 *   mixArgs({ vocals, inst, vol, iv, out }) -> string[]
 *   fadeArgs(length) -> string
 *   encodeSilk(wavBuffer) -> Promise<{ silk, durationSec, rms }>
 * 本文件是桩：函数体一律 throw「S03 实现中」。
 */

export async function probeDuration(file) { throw new Error('S03 实现中'); }
export async function readPcm(file, rate) { throw new Error('S03 实现中'); }
export async function meanVolume(file) { throw new Error('S03 实现中'); }
export function medianF0(pcm, rate) { throw new Error('S03 实现中'); }
export function mixArgs(opts) { throw new Error('S03 实现中'); }
export function fadeArgs(length) { throw new Error('S03 实现中'); }
export async function encodeSilk(wavBuffer) { throw new Error('S03 实现中'); }
