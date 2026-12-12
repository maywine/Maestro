import type { Agent, AgentProject, ProjectInput, MessageInput } from './types.ts';
import { localMac } from './types.ts';
import { posix } from 'node:path';
import { IMAGE_TYPES, MAX_IMAGES, MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES } from './imageLimits.ts';
export { MAX_IMAGES } from './imageLimits.ts';

export const AGENTS = { codex: 'Codex', agy: 'Antigravity' };
const allowedTypes = new Set(IMAGE_TYPES);

function field(value: unknown, label: string, max: number) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > max || /[\x00-\x1f\x7f]/u.test(text)) {
    throw new Error(`请检查${label}。`);
  }
  return text;
}

function executable(value: string | undefined, fallback: string) {
  const bin = field(value || fallback, 'CLI 路径', 2048);
  if (!bin.startsWith('/') && !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(bin)) {
    throw new Error('CLI 请填写程序名或绝对路径。');
  }
  return bin;
}

export function sshTarget(value: unknown) {
  const target = field(value, 'SSH 地址', 255);
  if (target === localMac && process.platform === 'darwin') return target;
  if (/^wsl:(?:[a-zA-Z_][a-zA-Z0-9_.-]{0,63}@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/u.test(target)) return target;
  if (!/^(?:[a-zA-Z0-9_][\w.-]*@)?(?:[a-zA-Z0-9_][\w.-]*|\[[a-fA-F0-9:.]+\])$/.test(target)) {
    throw new Error('SSH 地址请填写配置别名或 user@host。自定义端口可写入 SSH 配置。');
  }
  return target;
}

export function directoryPath(value: unknown) {
  const cwd = typeof value === 'string' ? value.trimStart() : '';
  if (!posix.isAbsolute(cwd) || cwd.length > 4096 || /[\x00-\x1f\x7f]/u.test(cwd)) {
    throw new Error('请选择有效的绝对路径，例如 /srv/projects/web。');
  }
  return posix.normalize(cwd);
}

export function projectInput(input: ProjectInput): AgentProject {
  const target = sshTarget(input?.target);
  return {
    name: field(input.name, '项目名称', 80), target, cwd: directoryPath(input.cwd),
    codexBin: executable(input.codexBin, 'codex'), agyBin: executable(input.agyBin, 'agy'),
  };
}

export function agentName(value: unknown): Agent {
  if (typeof value !== 'string' || !Object.hasOwn(AGENTS, value)) throw new Error('请选择 Codex 或 Antigravity。');
  return value as Agent;
}

export function messageInput(input: MessageInput) {
  const text = input?.text ?? '';
  if (typeof text !== 'string' || text.length > 200000) throw new Error('单条消息最多 20 万字符。');
  const images = input.images ?? [];
  if (images.length && /^(?:\/|\/\?|\/help|\/(?:model|clear|compact)(?:\s+[\s\S]*)?)$/u.test(text.trim()))
    throw new Error('请先移除图片，再使用会话管理命令。');
  if (!Array.isArray(images) || images.length > MAX_IMAGES) throw new Error(`每条消息最多添加 ${MAX_IMAGES} 张图片。`);
  let totalBytes = 0;
  const checked = images.map(image => {
    if (!allowedTypes.has(image?.mime) || typeof image.data !== 'string' || !image.data.length ||
      image.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) {
      throw new Error('请选择 8 MB 以内的 PNG、JPEG、WebP 或 GIF 图片。');
    }
    const bytes = Buffer.from(image.data, 'base64');
    const signatures: Record<string, boolean> = {
      'image/png': bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a',
      'image/jpeg': bytes.subarray(0,3).toString('hex') === 'ffd8ff',
      'image/webp': bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP',
      'image/gif': ['GIF87a','GIF89a'].includes(bytes.toString('ascii',0,6)),
    };
    if (!signatures[image.mime]) throw new Error('图片内容与文件类型不匹配。');
    totalBytes += bytes.length;
    if (bytes.length > MAX_IMAGE_BYTES || totalBytes > MAX_TOTAL_IMAGE_BYTES || bytes.toString('base64') !== image.data) {
      throw new Error('图片数据无效或图片总大小超过 16 MB。');
    }
    return { mime: image.mime, name: String(image.name || '图片').slice(0, 180), data: image.data };
  });
  if (!text.trim() && !checked.length) throw new Error('请输入消息或添加图片。');
  return { text: text.trim(), images: checked };
}
