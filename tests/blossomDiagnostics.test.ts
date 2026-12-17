import { describe, expect, test } from 'vitest';
import {
  applyBlossomPushComplete,
  applyBlossomReadError,
  applyBlossomUploadError,
  buildBlossomUsageMap,
  cleanBlossomErrorMessage,
  clearRecoveredBlossomErrors,
  parseBlossomUploadError,
} from '../src/lib/blossomDiagnostics';

describe('blossomDiagnostics', () => {
  test('parses server URL and clean reason from Blossom upload errors', () => {
    expect(
      parseBlossomUploadError('Blossom upload failed: Error: https://upload.example.com: 403 Payment required'),
    ).toEqual({
      server: 'https://upload.example.com',
      reason: '403 Payment required',
    });

    expect(
      parseBlossomUploadError('Error: http://127.0.0.1:18780/: 503 Service Unavailable'),
    ).toEqual({
      server: 'http://127.0.0.1:18780',
      reason: '503 Service Unavailable',
    });

    expect(
      parseBlossomUploadError('Blossom upload failed: All write servers are in backoff'),
    ).toEqual({
      server: null,
      reason: 'All write servers are in backoff',
    });

    expect(cleanBlossomErrorMessage('Blossom read failed: Error: Timeout')).toBe('Timeout');
  });

  test('tracks per-server read errors without inflating upload failure counts', () => {
    const next = applyBlossomReadError({}, 'https://cdn.example.com/', 'HTTP 502 Bad Gateway', 1000);
    expect(next['https://cdn.example.com']).toEqual({
      url: 'https://cdn.example.com',
      uploaded: 0,
      skipped: 0,
      failed: 0,
      lastError: 'HTTP 502 Bad Gateway',
      updatedAt: 1000,
    });
  });

  test('tracks per-server upload errors and push-complete recovery', () => {
    const first = applyBlossomUploadError(
      {},
      'Blossom upload failed: Error: https://upload.example.com: 401 Unauthorized',
      1000,
    );
    expect(first.server).toBe('https://upload.example.com');
    expect(first.diagnostics['https://upload.example.com']).toMatchObject({
      failed: 1,
      lastError: '401 Unauthorized',
    });

    const partial = applyBlossomPushComplete(
      first.diagnostics,
      [
        { url: 'https://upload.example.com', uploaded: 0, skipped: 0, failed: 2 },
        { url: 'https://mirror.example.com', uploaded: 3, skipped: 1, failed: 0 },
      ],
      2000,
    );
    expect(partial['https://upload.example.com']).toMatchObject({
      failed: 3,
      lastError: '401 Unauthorized',
    });
    expect(partial['https://mirror.example.com']).toMatchObject({
      uploaded: 3,
      skipped: 1,
      failed: 0,
      lastError: null,
    });

    const recovered = applyBlossomPushComplete(
      partial,
      [{ url: 'https://upload.example.com', uploaded: 2, skipped: 0, failed: 0 }],
      3000,
    );
    expect(recovered['https://upload.example.com']).toMatchObject({
      uploaded: 2,
      failed: 0,
      lastError: null,
    });
  });

  test('clears read errors when bandwidth grows while keeping active upload failures', () => {
    let diag = applyBlossomReadError({}, 'https://cdn.example.com', '500 Internal Error', 1000);
    diag = applyBlossomUploadError(
      diag,
      'Blossom upload failed: Error: https://upload.example.com: 403 Forbidden',
      1100,
    ).diagnostics;

    const cleared = clearRecoveredBlossomErrors(
      diag,
      [
        { url: 'https://cdn.example.com', bytesSent: 0, bytesReceived: 0 },
        { url: 'https://upload.example.com', bytesSent: 0, bytesReceived: 0 },
      ],
      [
        { url: 'https://cdn.example.com', bytesSent: 0, bytesReceived: 4096 },
        { url: 'https://upload.example.com', bytesSent: 512, bytesReceived: 0 },
      ],
      2000,
    );
    expect(cleared['https://cdn.example.com'].lastError).toBeNull();
    expect(cleared['https://upload.example.com'].failed).toBe(1);
    expect(cleared['https://upload.example.com'].lastError).toBe('403 Forbidden');
  });

  test('merges bandwidth and failure diagnostics into BlossomServerUsage map', () => {
    const diag = applyBlossomUploadError(
      {},
      'https://upload.example.com: 429 Too Many Requests',
      1000,
    ).diagnostics;
    const usage = buildBlossomUsageMap(
      [{ url: 'https://upload.example.com/', bytesSent: 2048, bytesReceived: 128 }],
      diag,
    );
    expect(usage.get('https://upload.example.com')).toEqual({
      url: 'https://upload.example.com',
      bytesSent: 2048,
      bytesReceived: 128,
      uploaded: 0,
      skipped: 0,
      failed: 1,
      lastError: '429 Too Many Requests',
    });
  });
});
