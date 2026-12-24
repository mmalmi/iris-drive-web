/**
 * One-off lookups sent straight to relays, next to the worker's own connections.
 *
 * The worker checks and stores every incoming event one at a time and hands
 * nothing over out of turn: while it works through a long run of events (a first
 * visit, a profile's follower lists) an answer the relay sent within a second
 * reaches the page many seconds later. What the screen is waiting for can
 * therefore also be asked for here, where each relay's answer is used the moment
 * it arrives. No relay is waited for: every relay is asked at once and whichever
 * answers first is shown first. The worker still receives the same events for
 * storage and live updates.
 *
 * Stored matches only: each request ends when the relay has sent what it has.
 * Lookups share one connection per relay, which closes when it is no longer used.
 */
import { get } from 'svelte/store';
import type { Event, Filter } from 'nostr-tools';
import { NostrRuntime, type RuntimeSubscription } from 'nostr-pubsub';
import { warmupVerifier } from 'nostr-pubsub/verify';
import { getEffectiveNostrRelays } from '../lib/runtimeNetwork';
import { settingsStore, waitForSettingsLoaded } from '../stores/settings';

void warmupVerifier();

/** Longer than any lookup, so on a slow network a lookup has all its time to connect. */
const CONNECT_MS = 10_000;

/**
 * Relays are not trusted: the runtime drops every event whose id, signature or
 * filter does not match before this code sees it.
 */
const runtime = new NostrRuntime({
  // Nothing is kept or read back here: that is the worker's job.
  store: {
    query: async () => [],
    put: async () => {},
    delete: async () => {},
    listPending: async () => [],
    putPending: async () => {},
    deletePending: async () => {},
  },
  batchWindowMs: 0, // requests are not merged, so there is nothing to wait for
  maxFiltersPerBatch: 1_000, // a question about hundreds of people goes out whole
  maxFilterBytesPerBatch: 1_000_000,
  historyTimeoutMs: CONNECT_MS,
  transientIdleTimeoutMs: CONNECT_MS, // not shorter, or a connection still being made is left open
  maxReconnectDelayMs: 1, // the next lookup tries again, also right after a failure
  onError: (error) => console.warn('Relay lookup:', error),
});

/** Returns a function that ends the lookup. `onDone` runs once every relay has answered or the time is up. */
export function queryRelaysDirectly(
  relays: readonly string[],
  filters: Filter[],
  onEvent: (event: Event) => void,
  listenMs: number,
  onDone?: () => void,
): () => void {
  const seen = new Set<string>();
  const waiting = new Set<RuntimeSubscription>();
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    for (const subscription of waiting) subscription.close();
    onDone?.();
  };
  const timer = setTimeout(stop, listenMs);

  // One request per relay, so that each ends when its own relay has answered:
  // relays allow few open requests, and a slow relay must not hold those of the others.
  for (const relay of filters.length > 0 ? new Set(relays) : []) {
    const subscription = runtime.subscribe(filters, {
      onEvent: (event) => {
        seen.add(event.id);
        onEvent({ ...event }); // the runtime's own copy is read-only
      },
      onEose: () => {
        subscription.close();
        waiting.delete(subscription);
        if (waiting.size === 0) stop();
      },
    }, {
      relays: [relay],
      isolated: true,
      cache: 'network-only',
      persist: 'background',
      beforeParse: ({ id }) => !seen.has(id),
    });
    waiting.add(subscription);
  }
  if (waiting.size === 0) stop();
  return stop;
}

/**
 * The same, to the viewer's own relays. Starts once their saved settings are
 * read (a local read), so somebody with their own relay list never has the
 * default relays contacted on their behalf.
 */
export function queryConfiguredRelaysDirectly(filters: Filter[], onEvent: (event: Event) => void, listenMs: number): () => void {
  let stop = () => {};
  let stopped = false;
  void waitForSettingsLoaded().then(() => {
    if (stopped) return;
    stop = queryRelaysDirectly(getEffectiveNostrRelays(get(settingsStore).network.relays), filters, onEvent, listenMs);
  });
  return () => {
    stopped = true;
    stop();
  };
}

/** A queued publication alone cannot confirm that a replacement device can discover a returned file. */
export async function confirmRelayEvent(id: string): Promise<boolean> {
  for (const timeout of [400, 1200, 3600]) {
    const found = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => { stop(); resolve(false); }, timeout);
      const stop = queryConfiguredRelaysDirectly([{ ids: [id] }], () => {
        clearTimeout(timer);
        stop();
        resolve(true);
      }, timeout);
    });
    if (found) return true;
  }
  return false;
}
