import type {
  WorkerBlossomBandwidthServerStats,
  WorkerBlossomServerStatus,
} from '@hashtree/core';
import {
  normalizeBlossomServerUrl,
  type BlossomServerUsage,
} from '@iris/svelte-ui/blossomServersSettings';

export interface BlossomServerDiagnostics {
  url: string;
  uploaded: number;
  skipped: number;
  failed: number;
  lastError: string | null;
  updatedAt: number;
}

export type BlossomServerDiagnosticsMap = Record<string, BlossomServerDiagnostics>;

const MAX_ERROR_LENGTH = 160;
const LEADING_PREFIX = /^(?:Blossom\s+(?:upload|read)\s+failed:\s*|Error:\s*)+/i;
const SERVER_ERROR_PREFIX = /^(https?:\/\/[^\s:]+(?::\d+)?(?:\/[^\s:]*)?):\s+(.+)$/i;

export function normalizeBlossomDiagnosticUrl(url: string): string | null {
  const normalized = normalizeBlossomServerUrl(url);
  if (normalized) return normalized;
  const trimmed = url.trim().replace(/\/+$/, '');
  return trimmed || null;
}

export function cleanBlossomErrorMessage(error: string, serverUrl?: string): string {
  let cleaned = error.trim();
  while (LEADING_PREFIX.test(cleaned)) {
    cleaned = cleaned.replace(LEADING_PREFIX, '').trim();
  }
  if (serverUrl) {
    const normalized = normalizeBlossomDiagnosticUrl(serverUrl);
    for (const candidate of [serverUrl.trim(), normalized, normalized ? `${normalized}/` : null]) {
      if (!candidate) continue;
      if (cleaned.toLowerCase().startsWith(`${candidate.toLowerCase()}:`)) {
        cleaned = cleaned.slice(candidate.length + 1).trim();
      }
    }
  }
  return cleaned.slice(0, MAX_ERROR_LENGTH);
}

export function parseBlossomUploadError(error: string): { server: string | null; reason: string } {
  const stripped = cleanBlossomErrorMessage(error);
  const match = SERVER_ERROR_PREFIX.exec(stripped);
  if (match) {
    const server = normalizeBlossomDiagnosticUrl(match[1]);
    const reason = cleanBlossomErrorMessage(match[2], server ?? undefined);
    return { server, reason: reason || 'Upload failed' };
  }
  return { server: null, reason: stripped || 'Upload failed' };
}

export function applyBlossomReadError(
  current: BlossomServerDiagnosticsMap,
  server: string,
  error: string,
  now = Date.now(),
): BlossomServerDiagnosticsMap {
  const url = normalizeBlossomDiagnosticUrl(server);
  if (!url) return current;
  const reason = cleanBlossomErrorMessage(error, url) || 'Read failed';
  const existing = current[url];
  return {
    ...current,
    [url]: {
      url,
      uploaded: existing?.uploaded ?? 0,
      skipped: existing?.skipped ?? 0,
      failed: existing?.failed ?? 0,
      lastError: reason,
      updatedAt: now,
    },
  };
}

export function applyBlossomUploadError(
  current: BlossomServerDiagnosticsMap,
  error: string,
  now = Date.now(),
): { diagnostics: BlossomServerDiagnosticsMap; server: string | null; reason: string } {
  const { server, reason } = parseBlossomUploadError(error);
  if (!server) {
    return { diagnostics: current, server: null, reason };
  }
  const existing = current[server];
  return {
    server,
    reason,
    diagnostics: {
      ...current,
      [server]: {
        url: server,
        uploaded: existing?.uploaded ?? 0,
        skipped: existing?.skipped ?? 0,
        failed: (existing?.failed ?? 0) + 1,
        lastError: reason,
        updatedAt: now,
      },
    },
  };
}

export function applyBlossomPushComplete(
  current: BlossomServerDiagnosticsMap,
  servers: readonly WorkerBlossomServerStatus[] | undefined,
  now = Date.now(),
): BlossomServerDiagnosticsMap {
  if (!servers || servers.length === 0) return current;
  let next: BlossomServerDiagnosticsMap | null = null;
  for (const status of servers) {
    const url = normalizeBlossomDiagnosticUrl(status.url);
    if (!url) continue;
    const base = (next ?? current)[url];
    const succeeded = status.uploaded > 0 || status.skipped > 0;
    const failed = status.failed > 0
      ? (base?.failed ?? 0) + status.failed
      : succeeded
        ? 0
        : (base?.failed ?? 0);
    const lastError = status.failed > 0
      ? (base?.lastError ?? null)
      : succeeded
        ? null
        : (base?.lastError ?? null);
    if (!next) next = { ...current };
    next[url] = {
      url,
      uploaded: (base?.uploaded ?? 0) + status.uploaded,
      skipped: (base?.skipped ?? 0) + status.skipped,
      failed,
      lastError,
      updatedAt: now,
    };
  }
  return next ?? current;
}

export function clearRecoveredBlossomErrors(
  current: BlossomServerDiagnosticsMap,
  previousServers: readonly WorkerBlossomBandwidthServerStats[],
  nextServers: readonly WorkerBlossomBandwidthServerStats[],
  now = Date.now(),
): BlossomServerDiagnosticsMap {
  if (Object.keys(current).length === 0 || nextServers.length === 0) return current;
  const previousByUrl = new Map<string, WorkerBlossomBandwidthServerStats>();
  for (const server of previousServers) {
    const url = normalizeBlossomDiagnosticUrl(server.url);
    if (url) previousByUrl.set(url, server);
  }
  let next: BlossomServerDiagnosticsMap | null = null;
  for (const server of nextServers) {
    const url = normalizeBlossomDiagnosticUrl(server.url);
    if (!url) continue;
    const diag = (next ?? current)[url];
    if (!diag || diag.failed > 0 || !diag.lastError) continue;
    const prev = previousByUrl.get(url);
    const receivedGrew = server.bytesReceived > (prev?.bytesReceived ?? 0);
    const sentGrew = server.bytesSent > (prev?.bytesSent ?? 0);
    if (!receivedGrew && !sentGrew) continue;
    if (!next) next = { ...current };
    next[url] = { ...diag, lastError: null, updatedAt: now };
  }
  return next ?? current;
}

export function buildBlossomUsageMap(
  bandwidthServers: readonly WorkerBlossomBandwidthServerStats[],
  diagnostics: BlossomServerDiagnosticsMap,
): Map<string, BlossomServerUsage> {
  const usage = new Map<string, BlossomServerUsage>();
  for (const server of bandwidthServers) {
    const url = normalizeBlossomDiagnosticUrl(server.url);
    if (!url) continue;
    const existing = usage.get(url);
    usage.set(url, {
      ...existing,
      url,
      bytesSent: (existing?.bytesSent ?? 0) + server.bytesSent,
      bytesReceived: (existing?.bytesReceived ?? 0) + server.bytesReceived,
    });
  }
  for (const [key, diag] of Object.entries(diagnostics)) {
    const url = normalizeBlossomDiagnosticUrl(diag.url || key);
    if (!url) continue;
    const existing = usage.get(url);
    usage.set(url, {
      ...existing,
      url,
      uploaded: diag.uploaded,
      skipped: diag.skipped,
      failed: diag.failed,
      lastError: diag.lastError,
    });
  }
  return usage;
}
