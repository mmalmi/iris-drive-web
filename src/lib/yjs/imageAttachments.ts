/** Images of a document are files in its `attachments` folder, each written once. */
export const ATTACHMENTS_DIRECTORY = 'attachments';
/** Image sources in the document name the attachment, not where the Drive serves it. */
export const ATTACHMENT_SCHEME = 'attachments:';

const IMAGE_MIME_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'image/svg+xml': 'svg',
};

const SAFE_IMAGE_EXTENSIONS = new Set(Object.values(IMAGE_MIME_EXTENSIONS));

export function imageExtensionForFile(file: Pick<File, 'name' | 'type'>): string {
  const normalizedType = (file.type || '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (normalizedType && Object.hasOwn(IMAGE_MIME_EXTENSIONS, normalizedType)) {
    return IMAGE_MIME_EXTENSIONS[normalizedType]!;
  }
  const fromName = file.name.includes('.') ? file.name.split('.').pop()!.toLowerCase().replace(/[^a-z0-9]/g, '') : '';
  return SAFE_IMAGE_EXTENSIONS.has(fromName) ? fromName : 'png';
}

/** A name no other device or tab will pick for a different image. */
export function generateImageFilename(file: File): string {
  const extension = imageExtensionForFile(file);
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 8);
  return `${timestamp}-${random}.${extension}`;
}

/** The attachment a stored image source names, without any folder parts. */
export function attachmentFilename(source: string | null): string | null {
  if (!source?.startsWith(ATTACHMENT_SCHEME)) return null;
  const filename = source.slice(ATTACHMENT_SCHEME.length).split('/').pop() ?? '';
  return filename && filename !== '.' && filename !== '..' ? filename : null;
}
