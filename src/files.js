import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { hash } from './shared.js';

const limit = 96 * 1024;
const types = new Set('txt md mdx css html js jsx ts tsx vue svelte json yaml yml toml xml sql go py rs java cs cpp c h scss'.split(' '));
export class Refused extends Error {}
function check(ok, message = '路径或文件不允许访问') { if (!ok) throw new Refused(message); }
function safe(part) {
  return !/^[. ]|[. ]$|[<>:"/\\|?*\x00-\x1f\x7f]|^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)|~\d/i.test(part)
    && !/^(node_modules|vendor|dist|build|target|coverage)$|secret|credential|password|private[-_]?key|(^|[._-])(auth|token|key|env)([._-]|$)/i.test(part);
}
function textFile(name) { return types.has(path.extname(name).slice(1).toLowerCase()); }
export function rootOf(dir) {
  check(path.isAbsolute(dir), '项目根目录必须是绝对路径');
  const root = fs.realpathSync.native(dir);
  check(root !== path.parse(root).root && fs.statSync(root).isDirectory(), '禁止将整个磁盘注册为项目');
  return root;
}
function resolve(root, relative, folder = false) {
  const parts = folder && relative === '.' ? [] : relative.split('/');
  check(parts.every(p => p && safe(p)));
  let target = root;
  check(fs.realpathSync.native(root) === root);
  for (const part of parts) {
    target = path.join(target, part);
    check(!fs.lstatSync(target).isSymbolicLink() && fs.realpathSync.native(target) === target);
  }
  const st = fs.lstatSync(target);
  check(folder ? st.isDirectory() : st.isFile() && textFile(target) && st.nlink === 1);
  return target;
}
export function list(root, relative) {
  const dir = fs.opendirSync(resolve(root, relative, true));
  const entries = [];
  try {
    for (let e; (e = dir.readSync());) {
      if (!safe(e.name) || !(e.isDirectory() || e.isFile() && textFile(e.name))) continue;
      if (entries.length === 200) return { entries, truncated: true };
      entries.push({ name: e.name, directory: e.isDirectory() });
    }
    return { entries, truncated: false };
  } finally { dir.closeSync(); }
}
export function read(root, relative) {
  const target = resolve(root, relative);
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd);
    check(st.isFile() && st.nlink === 1 && st.size <= limit, '只允许不超过 96 KiB 的普通文本文件');
    const bytes = Buffer.alloc(st.size);
    check(fs.readSync(fd, bytes) === st.size && !bytes.includes(0));
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { text, sha256: hash(bytes) };
  } finally { fs.closeSync(fd); }
}
export function preview(root, args) {
  const { text, sha256 } = read(root, args.path);
  check(sha256 === args.sha256, '文件已变化，请重新读取');
  const pos = text.indexOf(args.before);
  check(pos >= 0 && text.indexOf(args.before, pos + 1) < 0, 'before 必须精确且唯一匹配');
  const next = text.slice(0, pos) + args.after + text.slice(pos + args.before.length);
  check(next !== text && !next.includes('\0') && next.isWellFormed() && Buffer.byteLength(next) <= limit, '修改无效或超过大小限制');
  return { next, line: text.slice(0, pos).split('\n').length, sha256: hash(next) };
}
export function apply(root, args) {
  const target = resolve(root, args.path);
  const { next, sha256 } = preview(root, args);
  fs.accessSync(target, fs.constants.W_OK);
  const tmp = path.join(path.dirname(target), `.mcp-${randomUUID()}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, next);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    check(read(root, args.path).sha256 === args.sha256, '文件已变化，修改已取消');
    if (process.platform !== 'win32') fs.chmodSync(tmp, fs.statSync(target).mode & 0o777);
    fs.renameSync(tmp, target);
  } catch (err) { fs.rmSync(tmp, { force: true }); throw err; }
  return { path: args.path, sha256 };
}
