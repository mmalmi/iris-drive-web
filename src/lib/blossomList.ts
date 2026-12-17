import type { Event, EventTemplate } from 'nostr-tools';
import type { WorkerSignedEvent } from '@hashtree/core';
import {
  BLOSSOM_SERVER_LIST_KIND,
  buildBlossomServerListTemplate,
  mergeBlossomServersForPublish,
  normalizeBlossomServerUrl,
  sanitizePublishableBlossomUrl,
  type BlossomPublishResult,
} from '@iris/svelte-ui/blossomServersSettings';
import { getWorkerAdapter } from './workerInit';
import { publishEvent } from './nostrPublish';
import { setOwnBlossomServers } from '../store';

export interface BlossomServerListSnapshot {
  servers: string[];
  latestCreatedAt?: number;
}

export interface BlossomListEventLike {
  id: string;
  pubkey: string;
  kind: number;
  created_at: number;
  tags: string[][];
}

export interface BlossomListDependencies {
  queryEvents?: (pubkey: string) => Promise<readonly BlossomListEventLike[]>;
  publishTemplate?: (template: EventTemplate) => Promise<Event>;
  ingestSignedEvent?: (event: Event) => Promise<void>;
  updateOwnServers?: (servers: string[]) => void;
}

const QUERY_TIMEOUT_MS = 2500;

export function selectLatestBlossomServerList(
  events: readonly BlossomListEventLike[],
  pubkey: string,
  options: { allowLoopbackHttp?: boolean } = {},
): BlossomServerListSnapshot {
  const normalizedPubkey = pubkey.trim().toLowerCase();
  let latest: BlossomListEventLike | null = null;
  for (const event of events) {
    if (event.kind !== BLOSSOM_SERVER_LIST_KIND) continue;
    if (event.pubkey.trim().toLowerCase() !== normalizedPubkey) continue;
    if (
      !latest
      || event.created_at > latest.created_at
      || (event.created_at === latest.created_at && event.id < latest.id)
    ) {
      latest = event;
    }
  }
  if (!latest) return { servers: [] };

  const servers: string[] = [];
  const seen = new Set<string>();
  for (const tag of latest.tags) {
    if (tag[0] !== 'server' || typeof tag[1] !== 'string') continue;
    const sanitized = sanitizePublishableBlossomUrl(tag[1], options);
    if (sanitized && !seen.has(sanitized)) {
      seen.add(sanitized);
      servers.push(sanitized);
    }
  }
  return { servers, latestCreatedAt: latest.created_at };
}

async function defaultQueryOwnBlossomListEvents(pubkey: string): Promise<readonly BlossomListEventLike[]> {
  const adapter = getWorkerAdapter();
  if (!adapter?.queryEvents) return [];
  try {
    const result = await adapter.queryEvents(
      [{ kinds: [BLOSSOM_SERVER_LIST_KIND], authors: [pubkey], limit: 5 }],
      { deadline: Date.now() + QUERY_TIMEOUT_MS },
    );
    return result.events ?? [];
  } catch {
    return [];
  }
}

async function defaultIngestSignedEvent(event: Event): Promise<void> {
  const adapter = getWorkerAdapter();
  if (!adapter?.ingestEvents) return;
  try {
    await adapter.ingestEvents([event as unknown as WorkerSignedEvent]);
  } catch {
    // Non-fatal: the event is already published to relays.
  }
}

export async function publishWriteBlossomServers(params: {
  pubkey: string;
  writeUrls: readonly string[];
  cachedOwnServers: readonly string[];
  allowLoopbackHttp?: boolean;
  deps?: BlossomListDependencies;
}): Promise<BlossomPublishResult> {
  const { pubkey, writeUrls, cachedOwnServers, allowLoopbackHttp = false, deps } = params;
  const queryEvents = deps?.queryEvents ?? defaultQueryOwnBlossomListEvents;
  const publishTemplate = deps?.publishTemplate ?? publishEvent;
  const ingestSignedEvent = deps?.ingestSignedEvent ?? defaultIngestSignedEvent;
  const updateOwnServers = deps?.updateOwnServers ?? setOwnBlossomServers;

  const events = await queryEvents(pubkey);
  const snapshot = selectLatestBlossomServerList(events, pubkey, { allowLoopbackHttp });
  const existingBase = snapshot.latestCreatedAt !== undefined ? snapshot.servers : cachedOwnServers;

  const sanitizedAdditions = mergeBlossomServersForPublish([], writeUrls, {
    replace: true,
    allowLoopbackHttp,
  });
  if (sanitizedAdditions.length === 0) {
    throw new Error('No public HTTPS write servers to publish.');
  }

  const additionSet = new Set(sanitizedAdditions);
  const merged = mergeBlossomServersForPublish(existingBase, sanitizedAdditions, {
    allowLoopbackHttp,
  });
  const preservedExistingCount = merged.filter((url) => !additionSet.has(url)).length;

  const template = buildBlossomServerListTemplate(merged, {
    latestExistingCreatedAt: snapshot.latestCreatedAt,
    allowLoopbackHttp,
  });
  const signed = await publishTemplate(template);
  await ingestSignedEvent(signed);
  updateOwnServers(merged);

  return {
    servers: merged,
    preservedExistingCount,
  };
}

export async function removeDiscoveredBlossomServer(params: {
  pubkey: string;
  urlToRemove: string;
  cachedOwnServers: readonly string[];
  allowLoopbackHttp?: boolean;
  deps?: BlossomListDependencies;
}): Promise<BlossomPublishResult> {
  const { pubkey, urlToRemove, cachedOwnServers, allowLoopbackHttp = false, deps } = params;
  const queryEvents = deps?.queryEvents ?? defaultQueryOwnBlossomListEvents;
  const publishTemplate = deps?.publishTemplate ?? publishEvent;
  const ingestSignedEvent = deps?.ingestSignedEvent ?? defaultIngestSignedEvent;
  const updateOwnServers = deps?.updateOwnServers ?? setOwnBlossomServers;

  const events = await queryEvents(pubkey);
  const snapshot = selectLatestBlossomServerList(events, pubkey, { allowLoopbackHttp });
  const existingBase = snapshot.latestCreatedAt !== undefined ? snapshot.servers : cachedOwnServers;

  const targetUrl = sanitizePublishableBlossomUrl(urlToRemove, { allowLoopbackHttp })
    ?? normalizeBlossomServerUrl(urlToRemove)
    ?? urlToRemove.trim().replace(/\/+$/, '');

  const nextServers = mergeBlossomServersForPublish([], existingBase, {
    replace: true,
    allowLoopbackHttp,
  }).filter((url) => url !== targetUrl);

  const template = buildBlossomServerListTemplate(nextServers, {
    latestExistingCreatedAt: snapshot.latestCreatedAt,
    allowLoopbackHttp,
  });
  const signed = await publishTemplate(template);
  await ingestSignedEvent(signed);
  updateOwnServers(nextServers);

  return {
    servers: nextServers,
  };
}
