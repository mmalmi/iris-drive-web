import { nostrStore } from './store';
import { settingsStore } from '../stores/settings';
import { getWorkerAdapter } from '../lib/workerInit';
import { getEffectiveNostrRelays } from '../lib/runtimeNetwork';
import { setVisibleInterval } from '../lib/visibleInterval';
import {
  buildRelayStatusSnapshot,
  relayInfoListsEqual,
  relayStatusMapsEqual,
} from '@iris/hashtree-app/relayStatusSnapshot';

let relayTrackingInitialized = false;
let lastRelayReconnectAt = 0;
const RELAY_RECONNECT_THROTTLE_MS = 2000;

/**
 * Update relay status by polling the current adapter. In native mode this is
 * the pubsub connection to the native daemon; in web mode it is the worker relay pool.
 */
export async function updateConnectedRelayCount(): Promise<boolean> {
  const adapter = getWorkerAdapter();
  if (!adapter) {
    const state = nostrStore.getState();
    if (state.connectedRelays !== 0) {
      nostrStore.setConnectedRelays(0);
    }
    if (state.transportRelays.length !== 0) {
      nostrStore.setTransportRelays([]);
    }
    return false;
  }

  try {
    const stats = await adapter.getRelayStats();

    const settings = settingsStore.getState();
    const configuredRelays = settings.network.relays;

    const snapshot = buildRelayStatusSnapshot(configuredRelays, stats);

    const state = nostrStore.getState();
    if (state.connectedRelays !== snapshot.connectedRelays) {
      nostrStore.setConnectedRelays(snapshot.connectedRelays);
    }
    if (!relayStatusMapsEqual(state.relayStatuses, snapshot.relayStatuses)) {
      nostrStore.setRelayStatuses(snapshot.relayStatuses);
    }
    if (!relayInfoListsEqual(state.transportRelays, snapshot.transportRelays)) {
      nostrStore.setTransportRelays(snapshot.transportRelays);
    }
    if (!relayInfoListsEqual(state.discoveredRelays, snapshot.discoveredRelays)) {
      nostrStore.setDiscoveredRelays(snapshot.discoveredRelays);
    }
    return true;
  } catch (err) {
    console.error('[Relays] Failed to get relay stats:', err);
    return false;
  }
}

/**
 * Recover worker/relay connectivity immediately after returning online or
 * waking a tab with disconnected relays.
 */
export async function recoverRelayConnectivity(options: { forceReconnect?: boolean } = {}): Promise<void> {
  const adapter = getWorkerAdapter();
  if (!adapter) return;

  adapter.recover?.();

  const relays = getEffectiveNostrRelays(settingsStore.getState().network.relays);
  let shouldReconnect = options.forceReconnect === true;

  if (!shouldReconnect) {
    const polled = await updateConnectedRelayCount();
    shouldReconnect = relays.length > 0 && (!polled || nostrStore.getState().connectedRelays === 0);
  }

  if (shouldReconnect && relays.length > 0 && 'setRelays' in adapter && typeof adapter.setRelays === 'function') {
    const now = Date.now();
    if (now - lastRelayReconnectAt >= RELAY_RECONNECT_THROTTLE_MS) {
      lastRelayReconnectAt = now;
      try {
        await adapter.setRelays(relays);
      } catch (err) {
        console.error('[Relays] Failed to reconnect relays:', err);
      }
    }
  }

  await updateConnectedRelayCount();
}

/**
 * Initialize relay tracking
 * Polls worker periodically for relay status updates, only while the page is shown.
 */
export function initRelayTracking(): void {
  if (relayTrackingInitialized) return;
  relayTrackingInitialized = true;

  // Poll immediately
  void updateConnectedRelayCount();

  // Poll frequently for first 5 seconds (every 200ms), then slow down
  let pollCount = 0;
  const fastPollInterval = setInterval(() => {
    pollCount++;
    void updateConnectedRelayCount();
    if (pollCount >= 25) {
      // 25 * 200ms = 5 seconds
      clearInterval(fastPollInterval);
    }
  }, 200);

  // Regular polling after initial burst
  setVisibleInterval(() => void updateConnectedRelayCount(), 2000);

  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
      void recoverRelayConnectivity({ forceReconnect: true });
    });
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void recoverRelayConnectivity();
      }
    });
  }
}
