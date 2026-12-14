import { describe, expect, test, vi } from 'vitest';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import { DEFAULT_PUBLIC_RELAYS } from '@iris/hashtree-app/defaultRelays';
import { WorkerAdapter } from '../src/workerAdapter';
import {
  isValidSignedNostrEvent,
} from '../src/workerAdapterNostr';

type PostedMessage = {
  message: Record<string, unknown>;
  transfer?: Transferable[];
};

class FakeWorker {
  static latest: FakeWorker | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  readonly posted: PostedMessage[] = [];

  constructor() {
    FakeWorker.latest = this;
  }

  postMessage(message: Record<string, unknown>, transfer?: Transferable[]): void {
    this.posted.push({ message, transfer });
  }

  terminate(): void {}

  emit(message: Record<string, unknown>): void {
    this.onmessage?.({ data: message } as MessageEvent);
  }
}

async function initializedAdapter(): Promise<{ adapter: WorkerAdapter; worker: FakeWorker }> {
  const adapter = new WorkerAdapter(FakeWorker as unknown as new () => Worker, {
    relays: ['wss://relay.example'],
    pubkey: '11'.repeat(32),
  });
  const init = adapter.init();
  const worker = FakeWorker.latest;
  if (!worker) throw new Error('fake worker was not constructed');
  worker.emit({ type: 'ready' });
  await init;
  return { adapter, worker };
}

describe('WorkerAdapter external P2P bridge', () => {
  test('keeps partial history distinct from completion while later signed events remain live', async () => {
    const { adapter, worker } = await initializedAdapter();
    const history = vi.fn();
    const acceptedEvents: Array<{ id: string }> = [];
    const subId = adapter.subscribe([{ kinds: [7368] }], event => {
      if (isValidSignedNostrEvent(event)) acceptedEvents.push(event);
    }, history);
    const signed = finalizeEvent({ kind: 7368, created_at: 1_787_000_000, tags: [], content: '' }, generateSecretKey());
    worker.emit({ type: 'event', subId, event: { ...signed, sig: '' } });
    worker.emit({ type: 'nostrStatus', subId, status: { complete: false, reason: 'timeout' } });
    expect(acceptedEvents).toEqual([]);
    expect(history).toHaveBeenCalledWith({ complete: false, reason: 'timeout' });
    worker.emit({ type: 'event', subId, event: signed });
    expect(acceptedEvents).toEqual([signed]);
    adapter.unsubscribe(subId); adapter.close();
  });

  test('cancels remote history work and reports worker query failures', async () => {
    const { adapter, worker } = await initializedAdapter();
    const controller = new AbortController();
    const pending = adapter.queryEvents([{ kinds: [1] }], { signal: controller.signal });
    const request = worker.posted.at(-1)!.message;
    controller.abort();
    expect(worker.posted.at(-1)!.message).toMatchObject({ type: 'cancelNostrQuery', requestId: request.id });
    worker.emit({ type: 'nostrQuery', id: request.id, error: 'Nostr operation cancelled' });
    await expect(pending).rejects.toThrow('Query cancelled');
    const failed = adapter.queryEvents([{ kinds: [1] }]);
    worker.emit({ type: 'nostrQuery', id: worker.posted.at(-1)!.message.id, error: 'Index unavailable' });
    await expect(failed).rejects.toThrow('Index unavailable');
    adapter.close();
  });

  test('forwards the complete signed Nostr event to the relay-facing worker unchanged', async () => {
    const { adapter, worker } = await initializedAdapter();
    const event = finalizeEvent({
      kind: 7368,
      created_at: 1_787_000_000,
      tags: [['i', '89f3d04f-41fb-437b-9339-75df537bf291']],
      content: '{"schema":1}',
    }, generateSecretKey());

    const publishing = adapter.publish(event);
    const request = worker.posted.find(({ message }) => message.type === 'publish')?.message;
    expect(request?.event).toEqual(event);
    expect((request?.event as typeof event).sig).toBe(event.sig);
    worker.emit({ type: 'void', id: request?.id });
    await expect(publishing).resolves.toBeUndefined();
    adapter.close();
  });

  test('does not send an event without a valid signature to the relay-facing worker', async () => {
    const { adapter, worker } = await initializedAdapter();
    const event = finalizeEvent({
      kind: 7368,
      created_at: 1_787_000_000,
      tags: [],
      content: '',
    }, generateSecretKey());
    const postedBefore = worker.posted.length;

    const publishing = adapter.publish({ ...event, sig: '' });
    const request = worker.posted.slice(postedBefore)
      .find(({ message }) => message.type === 'publish')?.message;
    if (request) worker.emit({ type: 'void', id: request.id });

    await expect(publishing).rejects.toThrow('valid signed Nostr event');
    expect(request).toBeUndefined();
    adapter.close();
  });

  test('keeps worker provider state aligned across install and removal', async () => {
    const { adapter, worker } = await initializedAdapter();
    expect(worker.posted[0]?.message.p2pProviderEnabled).toBe(false);

    adapter.setP2PProvider({ fetch: async () => null, listPeerIds: () => [] });
    expect(worker.posted.at(-1)?.message).toMatchObject({
      type: 'setP2PProviderState',
      enabled: true,
      peerListSupported: true,
      aggregateRouting: false,
    });

    adapter.setP2PProvider({ fetch: async () => null, listPeerIds: () => [], aggregateRouting: true });
    expect(worker.posted.at(-1)?.message).toMatchObject({
      type: 'setP2PProviderState',
      enabled: true,
      peerListSupported: true,
      aggregateRouting: true,
    });

    adapter.setP2PProvider({ fetch: async () => null });
    expect(worker.posted.at(-1)?.message).toMatchObject({
      type: 'setP2PProviderState',
      enabled: true,
      peerListSupported: false,
      aggregateRouting: true,
    });

    adapter.setP2PProvider(null);
    expect(worker.posted.at(-1)?.message).toMatchObject({
      type: 'setP2PProviderState',
      enabled: false,
      peerListSupported: false,
      aggregateRouting: false,
    });
    adapter.close();
  });

  test('restores provider state when a crashed worker is replaced', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, worker } = await initializedAdapter();
      adapter.setP2PProvider({ fetch: async () => null, listPeerIds: () => [], aggregateRouting: true });

      worker.onerror?.({} as ErrorEvent);
      await vi.advanceTimersByTimeAsync(1_000);

      const replacement = FakeWorker.latest;
      expect(replacement).not.toBe(worker);
      expect(replacement?.posted[0]?.message).toMatchObject({
        type: 'init',
        p2pProviderEnabled: true,
        p2pPeerListSupported: true,
        p2pAggregateRouting: true,
      });
      replacement?.emit({ type: 'ready' });
      adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test('queues provider state while a replacement worker is starting', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, worker } = await initializedAdapter();
      worker.onerror?.({} as ErrorEvent);
      await vi.advanceTimersByTimeAsync(1_000);

      const replacement = FakeWorker.latest;
      expect(replacement).not.toBe(worker);
      expect(replacement?.posted[0]?.message).toMatchObject({
        type: 'init',
        p2pProviderEnabled: false,
      });

      adapter.setP2PProvider({ fetch: async () => null, listPeerIds: () => [] });
      replacement?.emit({ type: 'ready' });
      expect(replacement?.posted.at(-1)?.message).toMatchObject({
        type: 'setP2PProviderState',
        enabled: true,
      });
      adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test('retries an idempotent identity update after worker replacement', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, worker } = await initializedAdapter();
      const update = adapter.setIdentity('22'.repeat(32), '33'.repeat(32));
      expect(worker.posted.at(-1)?.message.type).toBe('setIdentity');

      worker.onerror?.({} as ErrorEvent);
      await vi.advanceTimersByTimeAsync(1_000);

      const replacement = FakeWorker.latest;
      replacement?.emit({ type: 'ready' });
      const request = replacement?.posted.find(({ message }) => message.type === 'setIdentity');
      expect(request?.message).toMatchObject({
        type: 'setIdentity',
        pubkey: '22'.repeat(32),
        nsec: '33'.repeat(32),
      });
      replacement?.emit({ type: 'void', id: request?.message.id });
      await expect(update).resolves.toBeUndefined();
      adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test('reports successful identity changes to runtime integrations', async () => {
    const { adapter, worker } = await initializedAdapter();
    const changes: Array<{ pubkey: string; nsec?: string }> = [];
    adapter.onIdentityChange((identity) => changes.push(identity));

    const update = adapter.setIdentity('22'.repeat(32), '33'.repeat(32));
    const request = worker.posted.at(-1)?.message;
    worker.emit({ type: 'void', id: request?.id });
    await update;

    expect(changes).toEqual([{ pubkey: '22'.repeat(32), nsec: '33'.repeat(32) }]);
    adapter.close();
  });

  test('returns provider bytes to a worker P2P request without transferring cached buffer directly', async () => {
    const { adapter, worker } = await initializedAdapter();
    const cachedBytes = new Uint8Array([1, 2, 3]);
    const fetch = vi.fn(async () => cachedBytes);
    adapter.setP2PProvider({ fetch, listPeerIds: () => ['peer-a'], aggregateRouting: true });

    worker.emit({
      type: 'p2pFetch',
      requestId: 'fetch-1',
      hashHex: 'ab'.repeat(32),
      htl: 10,
      peerId: 'peer-a',
    });
    await vi.waitFor(() => {
      expect(worker.posted.some(({ message }) => (
        message.type === 'p2pFetchResult' && message.requestId === 'fetch-1'
      ))).toBe(true);
    });

    expect(fetch).toHaveBeenCalledWith('ab'.repeat(32), 'peer-a', 10, expect.any(AbortSignal));
    const response = worker.posted.find(({ message }) => message.type === 'p2pFetchResult');
    const returned = response?.message.data as Uint8Array;
    expect(Array.from(returned)).toEqual([1, 2, 3]);
    expect(returned.buffer).not.toBe(cachedBytes.buffer);
    expect(response?.transfer).toEqual([returned.buffer]);
    adapter.close();
  });

  test('cancels in-flight P2P fetches on p2pFetchCancel and skips stale results', async () => {
    const { adapter, worker } = await initializedAdapter();
    let capturedSignal: AbortSignal | undefined;
    let resolveFetch!: (value: Uint8Array | null) => void;
    const fetch = vi.fn((_hash: string, _peer?: string, _htl?: number, signal?: AbortSignal) => {
      capturedSignal = signal;
      return new Promise<Uint8Array | null>((resolve) => {
        resolveFetch = resolve;
      });
    });
    adapter.setP2PProvider({ fetch, aggregateRouting: true });

    worker.emit({
      type: 'p2pFetch',
      requestId: 'fetch-cancel-1',
      hashHex: 'ef'.repeat(32),
      htl: 4,
    });
    await vi.waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    expect(capturedSignal?.aborted).toBe(false);

    worker.emit({ type: 'p2pFetchCancel', requestId: 'fetch-cancel-1' });
    expect(capturedSignal?.aborted).toBe(true);

    resolveFetch(new Uint8Array([9, 8, 7]));
    await Promise.resolve();
    await Promise.resolve();
    expect(worker.posted.some(({ message }) => (
      message.type === 'p2pFetchResult' && message.requestId === 'fetch-cancel-1'
    ))).toBe(false);
    adapter.close();
  });

  test('returns an error when a worker fetch has no configured route', async () => {
    const { adapter, worker } = await initializedAdapter();

    worker.emit({
      type: 'p2pFetch',
      requestId: 'fetch-without-route',
      hashHex: 'cd'.repeat(32),
      htl: 10,
    });
    await vi.waitFor(() => {
      expect(worker.posted.some(({ message }) => (
        message.type === 'p2pFetchResult' && message.requestId === 'fetch-without-route'
      ))).toBe(true);
    });

    expect(worker.posted.find(({ message }) => (
      message.type === 'p2pFetchResult' && message.requestId === 'fetch-without-route'
    ))?.message).toMatchObject({
      error: 'No P2P blob route configured',
    });
    adapter.close();
  });

  test('returns the provider peer list without starting the legacy proxy', async () => {
    const { adapter, worker } = await initializedAdapter();
    adapter.setP2PProvider({ fetch: async () => null, listPeerIds: async () => ['peer-b', 'peer-a'] });

    worker.emit({ type: 'p2pPeerList', requestId: 'peers-1' });
    await vi.waitFor(() => {
      expect(worker.posted.some(({ message }) => (
        message.type === 'p2pPeerListResult' && message.requestId === 'peers-1'
      ))).toBe(true);
    });

    const response = worker.posted.find(({ message }) => message.type === 'p2pPeerListResult');
    expect(response?.message.peerIds).toEqual(['peer-b', 'peer-a']);
    expect(worker.posted.some(({ message }) => String(message.type).startsWith('rtc:'))).toBe(false);
    adapter.close();
  });
});

describe('WorkerAdapter startup recovery', () => {
  test('resolves all startup callers when the first worker crashes before ready', async () => {
    vi.useFakeTimers();
    const adapter = new WorkerAdapter(FakeWorker as unknown as new () => Worker, { relays: [] });
    try {
      const firstReady = vi.fn();
      const secondReady = vi.fn();
      void adapter.init().then(firstReady);
      const failedWorker = FakeWorker.latest!;
      failedWorker.onerror?.({ message: 'startup failed' } as ErrorEvent);
      void adapter.init().then(secondReady);
      await vi.advanceTimersByTimeAsync(1000);
      const recoveredWorker = FakeWorker.latest!;
      expect(recoveredWorker).not.toBe(failedWorker);
      expect(firstReady).not.toHaveBeenCalled();
      expect(secondReady).not.toHaveBeenCalled();
      recoveredWorker.emit({ type: 'ready' });
      await vi.advanceTimersByTimeAsync(0);
      expect(firstReady).toHaveBeenCalledOnce();
      expect(secondReady).toHaveBeenCalledOnce();
    } finally {
      adapter.close();
      vi.useRealTimers();
    }
  });

  test('new callers wait through recovery after an initialized worker crashes', async () => {
    vi.useFakeTimers();
    const { adapter, worker } = await initializedAdapter();
    try {
      worker.onerror?.({ message: 'worker failed' } as ErrorEvent);
      const readyAgain = vi.fn();
      void adapter.init().then(readyAgain);
      await vi.advanceTimersByTimeAsync(999);
      expect(readyAgain).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeWorker.latest).not.toBe(worker);
      FakeWorker.latest!.emit({ type: 'ready' });
      await vi.advanceTimersByTimeAsync(0);
      expect(readyAgain).toHaveBeenCalledOnce();
    } finally {
      adapter.close();
      vi.useRealTimers();
    }
  });
});


describe('WorkerAdapter public graph bootstrap policy', () => {
  test.each([
    [DEFAULT_PUBLIC_RELAYS, true],
    [[DEFAULT_PUBLIC_RELAYS[0]], false],
    [['wss://relay.example'], false],
    [[], false],
  ] as const)('sends an explicit init allowance for %j', async (relays, allowed) => {
    const adapter = new WorkerAdapter(FakeWorker as unknown as new () => Worker, {
      relays: [...relays],
      pubkey: '11'.repeat(32),
    });
    try {
      const initializing = adapter.init();
      const worker = FakeWorker.latest!;
      expect(worker.posted[0].message.config).toMatchObject({ relays, graphBootstrap: allowed });
      worker.emit({ type: 'ready' });
      await initializing;
    } finally {
      adapter.close();
    }
  });

  test('updates settings and recovery config without disabling graph reconciliation', async () => {
    vi.useFakeTimers();
    const { adapter, worker } = await initializedAdapter();
    try {
      for (const relays of [DEFAULT_PUBLIC_RELAYS, [DEFAULT_PUBLIC_RELAYS[0]], ['wss://relay.example'], []]) {
        const updating = adapter.setRelays(relays);
        const request = worker.posted.at(-1)!.message;
        expect(request).toMatchObject({
          type: 'setRelays', relays, graphBootstrap: relays === DEFAULT_PUBLIC_RELAYS,
        });
        expect(request).not.toHaveProperty('graphReconciliation');
        worker.emit({ type: 'void', id: request.id });
        await updating;
      }
      worker.onerror?.({} as ErrorEvent);
      await vi.advanceTimersByTimeAsync(1_000);
      const replacement = FakeWorker.latest!;
      expect(replacement).not.toBe(worker);
      expect(replacement.posted[0].message.config).toMatchObject({ relays: [], graphBootstrap: false });
      replacement.emit({ type: 'ready' });
    } finally {
      adapter.close();
      vi.useRealTimers();
    }
  });

  test('restarts worker when init replies with an error or times out, and recovers after max restarts on online', async () => {
    vi.useFakeTimers();
    const adapter = new WorkerAdapter(FakeWorker as unknown as new () => Worker, {
      relays: ['wss://relay.example'],
      pubkey: '11'.repeat(32),
    });
    try {
      const initializing = adapter.init();
      const first = FakeWorker.latest!;
      const firstInitId = first.posted[0].message.id as string;
      expect(first.posted[0].message.type).toBe('init');

      // 1) Worker replies with an init error: must trigger crash recovery instead of hanging forever.
      first.emit({ type: 'error', id: firstInitId, error: 'IndexedDB blocked' });
      await vi.advanceTimersByTimeAsync(1_000);
      const second = FakeWorker.latest!;
      expect(second).not.toBe(first);

      // 2) Worker hangs during init: init timeout must trigger restart.
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(2_000);
      const third = FakeWorker.latest!;
      expect(third).not.toBe(second);

      // 3) Exhaust remaining restart attempts; worker stays stopped until network returns online.
      let current = third;
      for (let i = 3; i <= 10; i++) {
        current.emit({ type: 'error', id: current.posted[0].message.id as string, error: 'offline' });
        await vi.advanceTimersByTimeAsync(30_000);
        current = FakeWorker.latest!;
      }
      // One more failure hits maxRestartAttempts (10) — no automatic respawn after backoff.
      const beforeExhausted = current;
      beforeExhausted.emit({ type: 'error', id: beforeExhausted.posted[0].message.id as string, error: 'still offline' });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(FakeWorker.latest).toBe(beforeExhausted);

      // Returning online immediately resets restartAttempts and spawns a fresh worker that resolves init().
      adapter.recover();
      const recovered = FakeWorker.latest!;
      expect(recovered).not.toBe(beforeExhausted);
      recovered.emit({ type: 'ready' });
      await initializing;
    } finally {
      adapter.close();
      vi.useRealTimers();
    }
  });
});
