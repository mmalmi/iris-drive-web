/**
 * Bounded ZIP decompression and archive path sanitization.
 *
 * Defends against:
 * - Path traversal (Zip Slip): `../`, leading `/`, Windows drive letters, NUL/control characters.
 * - Zip bombs: total decompressed size cap, per-entry size cap, entry count cap,
 *   spoofed header detection, and overlapping-entry archive amplification.
 * - Prototype pollution via `__proto__` / `constructor` entry names.
 */
import { unzipSync, type UnzipFileInfo, type Unzipped } from 'fflate';

export interface BoundedUnzipOptions {
  /** Maximum accepted compressed input size in bytes. Default: 100 MB. */
  maxArchiveBytes?: number;
  /** Maximum total uncompressed bytes across selected entries. Default: 64 MB. */
  maxTotalBytes?: number;
  /** Maximum uncompressed bytes for a single entry. Default: 50 MB. */
  maxEntryBytes?: number;
  /** Maximum number of entries in the central directory. Default: 2,000. */
  maxEntries?: number;
  /** Optional caller filter (evaluated after safety checks). */
  filter?: (file: UnzipFileInfo) => boolean;
}

const DEFAULT_MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 2_000;

/**
 * Validates and normalizes a ZIP entry path for extraction into a directory tree.
 * Returns null if the path is unsafe (traversal, absolute, Windows drive, control chars).
 */
export function sanitizeArchivePath(rawName: string): string | null {
  if (typeof rawName !== 'string' || rawName.length === 0) return null;
  if (/[\u0000-\u001f\u007f]/.test(rawName)) return null;

  const normalized = rawName.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return null;

  const trimmed = normalized.replace(/\/+$/, '');
  if (!trimmed) return null;

  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return null;
  }

  return segments.join('/');
}

/**
 * Synchronously unzips a ZIP archive with strict entry count, size, ratio, and
 * prototype-pollution guards. Returns a null-prototype map of entry name -> bytes.
 */
export function boundedUnzipSync(data: Uint8Array, options: BoundedUnzipOptions = {}): Unzipped {
  const maxArchiveBytes = options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;

  if (data.byteLength > maxArchiveBytes) {
    throw new Error('Archive exceeds maximum allowed size');
  }

  const maxTotalCompressed = Math.max(data.byteLength * 2, 1024 * 1024);
  let seenEntries = 0;
  let totalOriginalBytes = 0;
  let totalCompressedBytes = 0;

  const raw = unzipSync(data, {
    filter: (file) => {
      seenEntries += 1;
      if (seenEntries > maxEntries) {
        throw new Error('Archive contains too many entries');
      }
      if (file.name === '__proto__' || file.name === 'constructor' || file.name === 'prototype') {
        return false;
      }

      const originalSize = Number.isFinite(file.originalSize) ? Math.max(0, file.originalSize) : 0;
      const compressedSize = Number.isFinite(file.size) ? Math.max(0, file.size) : 0;

      if (options.filter && !options.filter(file)) {
        return false;
      }

      if (originalSize > maxEntryBytes) {
        throw new Error('Archive entry exceeds maximum allowed size');
      }
      // Reject headers where deflate compressed size greatly exceeds claimed uncompressed size
      // (defeats spoofed tiny originalSize CPU-spin attacks).
      if (file.compression === 8 && compressedSize > originalSize + 65_536 && compressedSize > originalSize * 2) {
        throw new Error('Archive entry has invalid compression metadata');
      }

      totalOriginalBytes += originalSize;
      if (totalOriginalBytes > maxTotalBytes) {
        throw new Error('Archive uncompressed size exceeds maximum allowed limit');
      }

      totalCompressedBytes += compressedSize;
      if (totalCompressedBytes > maxTotalCompressed) {
        throw new Error('Archive compressed streams exceed archive bounds');
      }

      return true;
    },
  });

  const safe: Unzipped = Object.create(null);
  for (const key of Object.keys(raw)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    safe[key] = raw[key];
  }
  return safe;
}
