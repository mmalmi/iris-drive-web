/**
 * Pictures in the browser: their size, their bytes as a data URL, and PNG
 * copies for the system clipboard. Browsers put only PNG pictures on it, so
 * any other kind is redrawn as PNG first.
 */

const LOOPBACK_HOST = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)$/i;

/** Whether a URL points to local app-managed media (blob: or same-origin /htree/). */
export function isLocalAppMediaUrl(src: string): boolean {
  if (/^blob:/i.test(src)) return true;
  try {
    const base = typeof window !== 'undefined' && window.location?.href ? window.location.href : 'https://drive.iris.to/';
    const parsed = new URL(src, base);
    const ownOrigin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
    return Boolean(ownOrigin) && parsed.origin === ownOrigin && parsed.pathname.startsWith('/htree/');
  } catch {
    return false;
  }
}

/** Whether a URL may be fetched as a pasted image (data:image/, blob:, same-origin /htree/, or external http/https). */
export function isPermittedPictureFetchUrl(src: string): boolean {
  if (/^data:image\//i.test(src) || /^blob:/i.test(src)) return true;
  try {
    const base = typeof window !== 'undefined' && window.location?.href ? window.location.href : 'https://drive.iris.to/';
    const parsed = new URL(src, base);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const ownOrigin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
    if (ownOrigin && parsed.origin === ownOrigin) {
      return parsed.pathname.startsWith('/htree/');
    }
    if (LOOPBACK_HOST.test(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

/** Reads a Response body up to maxBytes, aborting early if Content-Length or stream exceeds the cap. */
export async function readBoundedBlob(response: Response, maxBytes: number, fallbackType = ''): Promise<Blob | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || fallbackType;
  if (!response.body) {
    const blob = await response.blob();
    if (blob.size === 0 || blob.size > maxBytes) return null;
    return !blob.type && type ? new Blob([blob], { type }) : blob;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return null;
  return new Blob(chunks as BlobPart[], { type });
}

/** Fetches a bounded image Blob from a permitted URL without credentials or referrer. */
export async function fetchBoundedImageBlob(
  src: string,
  maxBytes: number,
  options: { localOnly?: boolean; signal?: AbortSignal } = {},
): Promise<Blob | null> {
  const isDataImage = /^data:(image\/[a-z0-9.+-]+)/i.exec(src);
  const allowed = options.localOnly
    ? Boolean(isDataImage) || isLocalAppMediaUrl(src)
    : isPermittedPictureFetchUrl(src);
  if (!allowed) return null;
  try {
    const response = await fetch(src, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: options.signal,
    });
    if (!response.ok) return null;
    const blob = await readBoundedBlob(response, maxBytes, isDataImage?.[1]?.toLowerCase() ?? '');
    if (!blob || !blob.type.startsWith('image/') || blob.size === 0 || blob.size > maxBytes) return null;
    return blob;
  } catch {
    return null;
  }
}

/** A picture's own size in pixels (0 where it has none), or null when the data is not a picture a browser can show. */
export async function pictureSize(blob: Blob): Promise<{ width: number; height: number } | null> {
  if (typeof createImageBitmap === 'function' && blob.type !== 'image/svg+xml') {
    // Some pictures a page shows are refused here; those are measured as an <img> below.
    const bitmap = await createImageBitmap(blob).catch(() => null);
    if (bitmap) {
      const size = { width: bitmap.width, height: bitmap.height };
      bitmap.close();
      return size;
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return { width: image.naturalWidth, height: image.naturalHeight };
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** The bytes as a `data:` URL, as HTML for other apps carries pictures. */
export function dataUrlOf(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/**
 * A picture redrawn as PNG. A PNG is redrawn too: Chrome turns away a PNG
 * file it can show but whose bytes it finds slightly off, and a fresh one is
 * always taken.
 */
export async function pngOf(blob: Blob): Promise<Blob> {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.decoding = 'async';
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth || 1;
    canvas.height = image.naturalHeight || 1;
    canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(png => (png ? resolve(png) : reject(new Error('The picture could not be drawn'))), 'image/png'));
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** The picture at `url` (where this page shows it) as PNG. */
export async function pngAt(url: string): Promise<Blob> {
  const response = await fetch(url);
  if (!response.ok) throw new Error('The picture could not be read');
  return pngOf(await response.blob());
}

/**
 * Puts one picture on the system clipboard as PNG. Asked for at once, while
 * it is still the person's own act; the picture is made as it is needed.
 */
export function writePng(png: Promise<Blob>): Promise<void> {
  if (typeof ClipboardItem === 'undefined' || typeof navigator.clipboard?.write !== 'function') {
    return Promise.reject(new Error('This browser cannot copy pictures'));
  }
  return navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
}
