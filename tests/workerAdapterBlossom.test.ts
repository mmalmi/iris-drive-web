import { describe, expect, test, vi } from 'vitest';
import { WorkerAdapter } from '../src/workerAdapter';

class FakeWorker {
  static latest: FakeWorker | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  readonly posted: Record<string, unknown>[] = [];

  constructor() {
    FakeWorker.latest = this;
  }

  postMessage(message: Record<string, unknown>): void {
    this.posted.push(message);
  }

  terminate(): void {}

  emit(message: Record<string, unknown>): void {
    this.onmessage?.({ data: message } as MessageEvent);
  }
}

describe('WorkerAdapter Blossom discovery and failure forwarding', () => {
  test('passes discoverOwnBlossomServers in init config and setBlossomServers', async () => {
    const adapter = new WorkerAdapter(FakeWorker as unknown as new () => Worker, {
      relays: ['wss://relay.example'],
      blossomServers: [{ url: 'https://upload.example.com', read: false, write: true }],
      discoverOwnBlossomServers: false,
      pubkey: '11'.repeat(32),
    });
    const init = adapter.init();
    const worker = FakeWorker.latest!;
    expect(worker.posted[0]).toMatchObject({
      type: 'init',
      config: expect.objectContaining({
        discoverOwnBlossomServers: false,
      }),
    });

    // Worker emits ownBlossomServers right before ready (matching relay-entry lifecycle).
    worker.emit({ type: 'ownBlossomServers', servers: ['https://discovered.example.com'] });
    worker.emit({ type: 'ready' });
    await init;

    // Late subscriber immediately receives cached ownBlossomServers list.
    const onOwn = vi.fn();
    const offOwn = adapter.onOwnBlossomServers(onOwn);
    expect(onOwn).toHaveBeenCalledWith(['https://discovered.example.com']);

    // Subsequent updates also flow through.
    worker.emit({ type: 'ownBlossomServers', servers: ['https://discovered.example.com', 'https://two.example.com'] });
    expect(onOwn).toHaveBeenLastCalledWith(['https://discovered.example.com', 'https://two.example.com']);

    // setBlossomServers forwards discoverOwnServers flag.
    const setPromise = adapter.setBlossomServers(
      [{ url: 'https://upload.example.com', read: true, write: true }],
      { discoverOwnServers: true },
    );
    const req = worker.posted.at(-1)!;
    expect(req).toMatchObject({
      type: 'setBlossomServers',
      servers: [{ url: 'https://upload.example.com', read: true, write: true }],
      discoverOwnServers: true,
    });
    worker.emit({ type: 'void', id: req.id });
    await setPromise;

    offOwn();
    adapter.close();
  });

  test('forwards blossomReadError, blossomUploadError, and blossomPushComplete with per-server status', async () => {
    const adapter = new WorkerAdapter(FakeWorker as unknown as new () => Worker, {
      relays: ['wss://relay.example'],
      pubkey: '11'.repeat(32),
    });
    const init = adapter.init();
    const worker = FakeWorker.latest!;
    worker.emit({ type: 'ready' });
    await init;

    const onReadError = vi.fn();
    const onUploadError = vi.fn();
    const onPushComplete = vi.fn();
    adapter.onBlossomReadError(onReadError);
    adapter.onBlossomUploadError(onUploadError);
    adapter.onBlossomPushComplete(onPushComplete);

    worker.emit({ type: 'blossomReadError', server: 'https://cdn.example.com', error: '502 Bad Gateway' });
    worker.emit({
      type: 'blossomUploadError',
      hash: 'abcd1234',
      error: 'Blossom upload failed: Error: https://upload.example.com: 403 Forbidden',
    });
    worker.emit({
      type: 'blossomPushComplete',
      treeName: 'main',
      pushed: 2,
      skipped: 1,
      failed: 1,
      servers: [
        { url: 'https://upload.example.com', uploaded: 2, skipped: 1, failed: 1 },
      ],
    });

    expect(onReadError).toHaveBeenCalledWith('https://cdn.example.com', '502 Bad Gateway');
    expect(onUploadError).toHaveBeenCalledWith(
      'abcd1234',
      'Blossom upload failed: Error: https://upload.example.com: 403 Forbidden',
    );
    expect(onPushComplete).toHaveBeenCalledWith(
      'main',
      2,
      1,
      1,
      [{ url: 'https://upload.example.com', uploaded: 2, skipped: 1, failed: 1 }],
    );

    adapter.close();
  });
});
