export interface OptimizeImageOptions {
  maxDimension?: number;
  quality?: number;
}

export type ImageFrameContext = 'avatar' | 'chat' | 'gallery';

const CONTEXT_PRESETS: Record<ImageFrameContext, OptimizeImageOptions> = {
  avatar: { maxDimension: 512, quality: 0.8 },
  chat: { maxDimension: 1200, quality: 0.8 },
  gallery: { maxDimension: 1440, quality: 0.82 },
};

const OPTIMIZABLE_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);

/**
 * Resize overly large images and convert to compact WebP via <canvas>.
 * Preserves animated GIFs and skips non-image documents untouched.
 */
export async function optimizeImageFile(
  file: File,
  options: OptimizeImageOptions = {}
): Promise<File> {
  const maxDimension = options.maxDimension ?? 1440;
  const quality = options.quality ?? 0.82;

  if (!OPTIMIZABLE_TYPES.has(file.type.toLowerCase())) {
    return file;
  }

  if (typeof document === 'undefined' || typeof createImageBitmap !== 'function') {
    return file;
  }

  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file);
    const { width, height } = bitmap;
    if (width <= 0 || height <= 0) {
      return file;
    }

    const largestSide = Math.max(width, height);
    const scale = largestSide > maxDimension ? maxDimension / largestSide : 1;
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));

    if (scale === 1 && file.type.toLowerCase() === 'image/webp' && file.size <= 350 * 1024) {
      return file;
    }

    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return file;
    }
    ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);

    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((result) => resolve(result), 'image/webp', quality);
    });

    if (!blob || (scale === 1 && blob.size >= file.size)) {
      return file;
    }

    const baseName = file.name.replace(/\.[^.]+$/, '') || 'image';
    return new File([blob], `${baseName}.webp`, {
      type: 'image/webp',
      lastModified: Date.now(),
    });
  } catch {
    return file;
  } finally {
    bitmap?.close();
  }
}

export function optimizeImageForContext(file: File, context: ImageFrameContext): Promise<File> {
  return optimizeImageFile(file, CONTEXT_PRESETS[context]);
}

/**
 * Capture a lightweight WebP poster frame from a selected video file so chat bubbles
 * render an instant preview without pre-downloading the full video stream.
 */
export async function extractVideoPoster(file: File): Promise<{
  posterFile?: File;
  durationSec?: number;
  width?: number;
  height?: number;
}> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return {};
  }
  const objectUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'metadata';

  try {
    const result = await new Promise<{
      posterFile?: File;
      durationSec?: number;
      width?: number;
      height?: number;
    }>((resolve) => {
      let settled = false;
      const finish = (val: {
        posterFile?: File;
        durationSec?: number;
        width?: number;
        height?: number;
      }) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };

      const timeoutId = window.setTimeout(() => finish({}), 3500);

      video.onloadedmetadata = () => {
        const targetSeek = Number.isFinite(video.duration) && video.duration > 0.3 ? 0.15 : 0;
        try {
          video.currentTime = targetSeek;
        } catch {
          window.clearTimeout(timeoutId);
          finish({
            durationSec: Number.isFinite(video.duration) ? video.duration : undefined,
            width: video.videoWidth || undefined,
            height: video.videoHeight || undefined,
          });
        }
      };

      video.onseeked = () => {
        window.clearTimeout(timeoutId);
        const w = video.videoWidth;
        const h = video.videoHeight;
        if (!w || !h) {
          finish({ durationSec: Number.isFinite(video.duration) ? video.duration : undefined });
          return;
        }
        const maxSide = 640;
        const scale = Math.max(w, h) > maxSide ? maxSide / Math.max(w, h) : 1;
        const cw = Math.max(1, Math.round(w * scale));
        const ch = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finish({ durationSec: video.duration, width: w, height: h });
          return;
        }
        try {
          ctx.drawImage(video, 0, 0, cw, ch);
          canvas.toBlob(
            (blob) => {
              if (!blob) {
                finish({ durationSec: video.duration, width: w, height: h });
                return;
              }
              const baseName = file.name.replace(/\.[^.]+$/, '') || 'video-poster';
              const posterFile = new File([blob], `${baseName}-poster.webp`, {
                type: 'image/webp',
                lastModified: Date.now(),
              });
              finish({
                posterFile,
                durationSec: Number.isFinite(video.duration) ? video.duration : undefined,
                width: w,
                height: h,
              });
            },
            'image/webp',
            0.75
          );
        } catch {
          finish({ durationSec: video.duration, width: w, height: h });
        }
      };

      video.onerror = () => {
        window.clearTimeout(timeoutId);
        finish({});
      };

      video.src = objectUrl;
    });
    return result;
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(objectUrl);
  }
}
