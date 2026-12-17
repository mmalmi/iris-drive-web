import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DEFAULT_PUBLIC_RELAYS } from '@iris/hashtree-app/defaultRelays';

const persistence = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));

vi.mock('../src/lib/keyValueStore', () => ({
  keyValueStore: () => ({ get: persistence.get, put: persistence.put, all: async () => [] }),
}));

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('VITE_TEST_MODE', '');
  vi.stubGlobal('window', {
    location: { protocol: 'https:', hostname: 'drive.example', origin: 'https://drive.example', search: '' },
  });
  persistence.get.mockReset().mockResolvedValue(undefined);
  persistence.put.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('persisted network settings on a public host', () => {
  test.each([
    { name: 'empty', relays: [] },
    { name: 'local only', relays: ['ws://127.0.0.1:7777'] },
    { name: 'a shipped relay subset', relays: [DEFAULT_PUBLIC_RELAYS[0]] },
    { name: 'custom only', relays: ['wss://relay.example'] },
    { name: 'the saved catalog before Ditto', relays: [
      'wss://relay.damus.io', 'wss://relay.primal.net', 'wss://relay.nostr.band',
      'wss://relay.snort.social', 'wss://temp.iris.to',
    ] },
  ])('preserves $name choices and an empty file-server list', async ({ relays }) => {
    const saved = { relays, blossomServers: [], negentropyEnabled: true };
    persistence.get.mockImplementation(async key => key === 'network' ? { key, value: saved } : undefined);
    const { settingsStore, waitForSettingsLoaded } = await import('../src/stores/settings');
    await waitForSettingsLoaded();
    expect(settingsStore.getState().network).toEqual(saved);
    expect(settingsStore.getState().networkLoaded).toBe(true);
  });

  test('uses shipped network defaults when no network row exists', async () => {
    const { settingsStore, waitForSettingsLoaded, DEFAULT_NETWORK_SETTINGS } = await import('../src/stores/settings');
    await waitForSettingsLoaded();
    expect(settingsStore.getState().network).toEqual(DEFAULT_NETWORK_SETTINGS);
  });

  test('does not add endpoint defaults to an existing partial row', async () => {
    persistence.get.mockImplementation(async key => key === 'network'
      ? { key, value: { negentropyEnabled: true } } : undefined);
    const { settingsStore, waitForSettingsLoaded } = await import('../src/stores/settings');
    await waitForSettingsLoaded();
    expect(settingsStore.getState().network).toEqual({ relays: [], blossomServers: [], negentropyEnabled: true });
  });

  test.each([{ value: null }, { value: undefined }, { value: [] }])(
    'rejects an invalid existing row instead of granting default endpoints: $value', async ({ value }) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      persistence.get.mockImplementation(async key => key === 'network' ? { key, value } : undefined);
      try {
        const { settingsStore, waitForSettingsLoaded } = await import('../src/stores/settings');
        await expect(waitForSettingsLoaded()).rejects.toThrow('Saved network settings are invalid');
        expect(settingsStore.getState().networkLoaded).toBe(false);
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  test('keeps legacy saved file servers while preserving an empty relay list', async () => {
    persistence.get.mockImplementation(async key => key === 'network' ? {
      key, value: { relays: [], blossomServers: ['https://files.example'] },
    } : undefined);
    const { settingsStore, waitForSettingsLoaded } = await import('../src/stores/settings');
    await waitForSettingsLoaded();
    expect(settingsStore.getState().network).toEqual({
      relays: [], blossomServers: [{ url: 'https://files.example', read: true, write: false }],
      negentropyEnabled: false,
    });
  });

  test('resolves explicit empty test relay to [] in test mode instead of public defaults', async () => {
    vi.stubEnv('VITE_TEST_MODE', 'true');
    vi.stubEnv('VITE_TEST_RELAY', '');
    vi.stubGlobal('window', {
      location: { protocol: 'http:', hostname: 'localhost', origin: 'http://localhost:5173', search: '' },
      __testRelayUrl: '',
    });
    const { DEFAULT_NETWORK_SETTINGS } = await import('../src/stores/settingsDefaults');
    expect(DEFAULT_NETWORK_SETTINGS.relays).toEqual([]);
  });

  test('preserves persisted discoverOwnBlossomServers opt-out while defaulting to true', async () => {
    const saved = {
      relays: ['wss://relay.example'],
      blossomServers: [],
      negentropyEnabled: false,
      discoverOwnBlossomServers: false,
    };
    persistence.get.mockImplementation(async key => key === 'network' ? { key, value: saved } : undefined);
    const { settingsStore, waitForSettingsLoaded, DEFAULT_NETWORK_SETTINGS } = await import('../src/stores/settings');
    expect(DEFAULT_NETWORK_SETTINGS.discoverOwnBlossomServers).toBe(true);
    await waitForSettingsLoaded();
    expect(settingsStore.getState().network).toEqual(saved);
  });

  test('reports a failed read instead of treating it as an absent network row', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    persistence.get.mockImplementation(async key => {
      if (key === 'network') throw new Error('saved settings unavailable');
      return undefined;
    });
    try {
      const { settingsStore, waitForSettingsLoaded } = await import('../src/stores/settings');
      await expect(waitForSettingsLoaded()).rejects.toThrow('saved settings unavailable');
      expect(settingsStore.getState().networkLoaded).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
