/**
 * 极简 zip 解压（零依赖）
 * ======================
 *
 * 为什么不用 `tar`：Windows 自带的 bsdtar 能解 zip，但**在 Git Bash / MSYS 环境里
 * `PATH` 上的 `tar` 往往是 GNU tar**，它根本不认 zip（报 `This does not look like
 * a tar archive`）。而 bsdtar 又有另一个坑：它把 `C:\x.zip` 的冒号当远程主机
 * （报 `Cannot connect to C: resolve failed`）。同一段代码在「从 cmd 启动」和
 * 「从 Git Bash 启动」下行为不同，这类问题很难在用户机器上复现和解释。
 *
 * zip 的存储格式本身很简单：中央目录 + 每项的 deflate 数据，而 deflate 解压是
 * `zlib.inflateRawSync` 现成的。自己解一百行，换掉一整个外部进程依赖，值得。
 *
 * 只支持 zip 里最常见的两种压缩方式：0（存储）和 8（deflate）。GitHub / Gitee
 * 的归档包都是 deflate。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

/** 从尾部找 EOCD（注释最长 65535 字节） */
function findEocd (buf) {
  const min = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  }
  throw new Error('不是有效的 zip（找不到中央目录结尾）');
}

/**
 * 解压 zip。
 *
 * @param {string} zipFile
 * @param {string} destDir 解压目标目录（不存在会创建）
 * @param {object} [opts]
 * @param {number} [opts.strip] 去掉路径前几层（GitHub 归档的外层目录），默认 1
 * @returns {{files:number, bytes:number}}
 */
export function unzipTo (zipFile, destDir, { strip = 1 } = {}) {
  const buf = fs.readFileSync(zipFile);
  const eocd = findEocd(buf);
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16); // 中央目录偏移

  fs.mkdirSync(destDir, { recursive: true });
  let files = 0;
  let bytes = 0;

  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== SIG_CENTRAL) throw new Error(`zip 中央目录损坏（第 ${n} 项）`);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const rawName = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;

    /** 目录项跳过 */
    if (rawName.endsWith('/')) continue;

    /**
     * 去掉外层目录：`repo-main/apps/x.js` → `apps/x.js`。
     * zip 规范用 `/`，但恶意或历史归档可能混进 `\` —— 在 Windows 上它同样是
     * 路径分隔符，不归一的话 `foo\..\..\x` 能绕过 startsWith('..') 的检查。
     */
    const parts = rawName.replace(/\\/g, '/').split('/').filter((p) => p && p !== '.').slice(strip);
    if (!parts.length) continue;
    const rel = parts.join(path.sep);
    if (path.isAbsolute(rel)) continue;

    const destRoot = path.resolve(destDir);
    const out = path.resolve(destRoot, rel);
    /**
     * 防目录穿越：只看 `rel.startsWith('..')` 挡不住 `foo/../../../x.js`
     * —— 它开头不是 `..`，但 path.resolve 之后跑到解压目录外面去了。
     * 用 relative 复核最终落点，必须仍在 destDir 子树内。
     */
    const inside = path.relative(destRoot, out);
    if (!inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) continue;
    const dataStart = (() => {
      if (buf.readUInt32LE(localOff) !== SIG_LOCAL) throw new Error(`zip 本地头损坏：${rawName}`);
      return localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
    })();
    const comp = buf.subarray(dataStart, dataStart + compSize);

    let data;
    if (method === 0) data = comp;
    else if (method === 8) data = zlib.inflateRawSync(comp);
    else throw new Error(`不支持的压缩方式 ${method}：${rawName}`);

    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, data);
    files++;
    bytes += data.length;
  }

  return { files, bytes };
}

export default { unzipTo };
