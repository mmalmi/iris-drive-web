/**
 * Pictures copied out of a document, as other apps on the computer can use
 * them. A copied picture is named by where this browser loads it, which no
 * other app can reach; here the HTML gets each picture's bytes inline as a
 * `data:` URL, and a lone picture also goes as a PNG picture. Loaded the
 * first time a picture is copied.
 */
import { dataUrlOf, pngAt } from '../pictures';

/** Largest picture put inline, and the most all inline pictures may add up to. */
const MAX_INLINE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

function isAllowedOwnAttachmentUrl(url: string, requireWindowOrigin = true): boolean {
  if (/^blob:/i.test(url)) return true;
  try {
    const hasWindow = typeof window !== 'undefined' && Boolean(window.location?.origin);
    const base = hasWindow ? window.location.href : 'https://drive.iris.to/';
    const parsed = new URL(url, base);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.pathname.startsWith('/htree/')) return false;
    if (hasWindow) return parsed.origin === window.location.origin;
    return !requireWindowOrigin;
  } catch {
    return false;
  }
}

const IMG_TAG = /<img\b[^>]*>/gi;
const IMG_SRC = /\bsrc="([^"]+)"/i;
const IMG_ATTACHMENT = /\bdata-iris-attachment="[^"]+"/i;

/** The copied pictures' addresses, in order, read strictly from <img> elements. */
export function copiedPictureUrls(html: string): string[] {
  const urls: string[] = [];
  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    for (const img of doc.querySelectorAll('img[data-iris-attachment][src]')) {
      const src = img.getAttribute('src')?.trim();
      if (src && isAllowedOwnAttachmentUrl(src, false)) urls.push(src);
    }
    return urls;
  }
  for (const match of html.matchAll(IMG_TAG)) {
    const tag = match[0];
    if (!IMG_ATTACHMENT.test(tag)) continue;
    const raw = IMG_SRC.exec(tag)?.[1]?.replace(/&amp;/g, '&').trim();
    if (raw && isAllowedOwnAttachmentUrl(raw, false)) urls.push(raw);
  }
  return urls;
}

/** The HTML with every picture that is small enough carried inline; a picture that cannot be read keeps its address. */
export async function inlinePictures(html: string): Promise<string> {
  if (typeof DOMParser === 'undefined') return html;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const images = [...doc.querySelectorAll<HTMLImageElement>('img[data-iris-attachment][src]')];
  const inline = new Map<string, string>();
  let total = 0;
  const uniqueUrls = new Set(
    images
      .map(img => img.getAttribute('src')?.trim() ?? '')
      .filter(url => url && isAllowedOwnAttachmentUrl(url)),
  );
  for (const url of uniqueUrls) {
    try {
      const response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!response.ok) continue;
      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && (declared > MAX_INLINE_BYTES || total + declared > MAX_TOTAL_BYTES)) continue;
      const blob = await response.blob();
      if (!blob.type.startsWith('image/') || blob.size > MAX_INLINE_BYTES || total + blob.size > MAX_TOTAL_BYTES) continue;
      total += blob.size;
      inline.set(url, await dataUrlOf(blob));
    } catch {
      // Left as it is.
    }
  }
  let changed = false;
  for (const img of images) {
    const src = img.getAttribute('src')?.trim() ?? '';
    const data = inline.get(src);
    if (data) {
      img.setAttribute('src', data);
      changed = true;
    }
  }
  return changed ? doc.body.innerHTML : html;
}

/** The first copied picture as PNG. */
export function firstPicturePng(html: string): Promise<Blob> {
  const url = copiedPictureUrls(html).find((candidate) => isAllowedOwnAttachmentUrl(candidate, true));
  return url ? pngAt(url) : Promise.reject(new Error('No picture'));
}
