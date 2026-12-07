import { beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  network: { relays: [] as string[], blossomServers: [{ url: 'https://storage.example', read: true, write: false }] },
  stats: [] as { url: string; connected: boolean }[],
  recover: vi.fn(),
  setRelays: vi.fn(async () => {}),
}));
vi.mock('../src/stores/settings', () => ({
  settingsStore: {
    getState: () => ({ network: fixture.network }),
    subscribe: (run: (value: { network: typeof fixture.network }) => void) => {
      run({ network: fixture.network });
      return () => {};
    },
  },
  DEFAULT_NETWORK_SETTINGS: { relays: ['wss://catalog.example'] },
}));
vi.mock('../src/lib/workerInit', () => ({
  getWorkerAdapter: () => ({
    getRelayStats: async () => fixture.stats,
    recover: fixture.recover,
    setRelays: fixture.setRelays,
  }),
}));
import { nostrStore } from '../src/nostr/store';
import { recoverRelayConnectivity, updateConnectedRelayCount } from '../src/nostr/relays';

describe('configured relay status', () => {
  beforeEach(() => {
    fixture.network.relays = [];
    fixture.stats = [];
    fixture.recover.mockClear();
    fixture.setRelays.mockClear();
  });

  it('preserves an explicit empty relay list and independent Blossom settings', async () => {
    const blossom = structuredClone(fixture.network.blossomServers);
    await updateConnectedRelayCount();
    expect([...nostrStore.getState().relayStatuses]).toEqual([]);
    expect(nostrStore.getState().transportRelays).toEqual([]);
    expect(fixture.network.blossomServers).toEqual(blossom);
  });

  it('reports the chosen local relay without adding catalog entries', async () => {
    fixture.network.relays = ['ws://127.0.0.1:18239'];
    fixture.stats = [{ url: fixture.network.relays[0], connected: true }];
    await updateConnectedRelayCount();
    expect([...nostrStore.getState().relayStatuses]).toEqual([['ws://127.0.0.1:18239', 'connected']]);
    expect(nostrStore.getState().connectedRelays).toBe(1);
  });

  it('recovers worker and reconnects relays when offline on wake or forced online', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      fixture.network.relays = ['wss://relay.example'];
      fixture.stats = [{ url: 'wss://relay.example', connected: true }];
      await recoverRelayConnectivity();
      expect(fixture.recover).toHaveBeenCalledTimes(1);
      // Already connected: visibility wake should not churn setRelays.
      expect(fixture.setRelays).not.toHaveBeenCalled();

      // Disconnected after sleep: visibility wake clears backoff via setRelays.
      fixture.stats = [{ url: 'wss://relay.example', connected: false }];
      await recoverRelayConnectivity();
      expect(fixture.setRelays).toHaveBeenCalledWith(['wss://relay.example']);

      // Forced online signal reconnects after throttle window.
      vi.advanceTimersByTime(2_500);
      fixture.setRelays.mockClear();
      fixture.stats = [{ url: 'wss://relay.example', connected: true }];
      await recoverRelayConnectivity({ forceReconnect: true });
      expect(fixture.setRelays).toHaveBeenCalledWith(['wss://relay.example']);
    } finally {
      vi.useRealTimers();
    }
  });
});
