import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { bytesToHex } from '@noble/hashes/utils.js';
import { createEditGrant, grantForVisitor, grantToken, policyEvent } from '../src/drive/documentEditLink';
import { publishDocumentEditEvent, readDocumentEditPermissions } from '../src/drive/documentEditRelay';

const io = vi.hoisted(() => ({ publish: vi.fn(), query: vi.fn() }));
vi.mock('../src/workerAdapter', () => ({ getWorkerAdapter: () => ({ publish: io.publish, queryEvents: io.query }) }));
vi.mock('../src/nostr/client', () => ({ getNostrRelayUrls: () => ['wss://one.example', 'wss://two.example'] }));

describe('document edit relay evidence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    vi.stubGlobal('navigator', { onLine: true });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('requires the exact event to be read from a relay when publishing only confirms queueing', async () => {
    const event = finalizeEvent({ kind: 1, content: '', tags: [], created_at: 1 }, generateSecretKey());
    io.publish.mockResolvedValue({ queued: true, remoteAccepted: false });
    io.query.mockResolvedValueOnce({ events: [] }).mockResolvedValueOnce({ events: [event] });
    const done = vi.fn();
    const sent = publishDocumentEditEvent(event).then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4000);
    await sent;
    expect(io.query).toHaveBeenCalledWith([{ ids: [event.id] }], expect.objectContaining({ cache: 'network-only', localEcho: false, sources: [] }));
    expect(done).toHaveBeenCalledOnce();
  });

  it('requires a complete policy history with a valid grant from one configured relay', async () => {
    const owner = generateSecretKey();
    const target = { npub: nip19.npubEncode(getPublicKey(owner)), tree: 'garden', name: 'Notes.irisdoc' };
    const grant = createEditGrant(owner, target);
    const room = grantForVisitor(target, grantToken(grant))!;
    const key = bytesToHex(generateSecretKey());
    const enable = policyEvent(room, key, grant.managerSecret, { enabled: true, denied: [] }, 1);
    const close = policyEvent(room, key, grant.managerSecret, { enabled: false, denied: [] }, 2);
    io.query.mockResolvedValueOnce({ complete: false, events: [enable] }).mockResolvedValueOnce({ complete: true, events: [] })
      .mockResolvedValueOnce({ complete: true, events: [enable, close] }).mockRejectedValueOnce(new Error('offline'));
    const receive = vi.fn();
    const stop = readDocumentEditPermissions(room, key, receive);
    await vi.advanceTimersByTimeAsync(0);
    expect(receive).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4000);
    expect(receive).toHaveBeenCalledExactlyOnceWith([enable, close]);
    expect(io.query.mock.calls.every(([, options]) => options.relays.length === 1 && options.sources.length === 0)).toBe(true);
    stop();
  });
});
