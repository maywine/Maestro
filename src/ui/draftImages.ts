import type { ImageData } from '../core/types.ts';
import { IMAGE_TYPES, MAX_IMAGES, MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES } from '../core/imageLimits.ts';

export interface DraftImage extends ImageData { key: string; size: number }

async function readImage(file: File): Promise<DraftImage> {
  const src = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error('无法读取图片。'));
    reader.readAsDataURL(file);
  });
  const decoded = new Image();
  decoded.src = src;
  try { await decoded.decode(); } catch { throw new Error('图片内容无效，请重新粘贴或选择文件。'); }
  return { key: crypto.randomUUID(), name: file.name || '粘贴的图片', mime: file.type, data: src.split(',')[1], size: file.size };
}

export async function readDraftImages(files: File[], existing: DraftImage[]) {
  const images: DraftImage[] = [], errors: string[] = [];
  let totalBytes = existing.reduce((sum, image) => sum + image.size, 0);
  for (const [index, file] of files.entries()) {
    if (existing.length + images.length >= MAX_IMAGES) {
      errors.push(`每条消息最多添加 ${MAX_IMAGES} 张图片，剩余 ${files.length - index} 张未添加。`);
      break;
    }
    try {
      if (!IMAGE_TYPES.includes(file.type)) throw new Error('请选择 PNG、JPEG、WebP 或 GIF 图片。');
      if (file.size > MAX_IMAGE_BYTES) throw new Error('单张图片不能超过 8 MB。');
      if (totalBytes + file.size > MAX_TOTAL_IMAGE_BYTES) throw new Error('加入这张图片后总大小会超过 16 MB。');
      images.push(await readImage(file));
      totalBytes += file.size;
    } catch (error) {
      errors.push(file.name + '：' + (error instanceof Error ? error.message : String(error)));
    }
  }
  return { images, errors };
}
