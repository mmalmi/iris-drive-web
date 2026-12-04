import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { LinkType } from '@hashtree/core';
import { linkShares } from '../src/drive/linkShares';
import { setLinkAccess } from '../src/drive/linkShareSync';

const io = vi.hoisted(() => ({
  transfer: vi.fn(), publish: vi.fn(), shareRoot: vi.fn(), confirmRoot: vi.fn(), session: vi.fn(), identity: vi.fn(), getKey: vi.fn(),
}));
const signer = generateSecretKey();
const pubkey = getPublicKey(signer);
const profileId = '11111111-1111-4111-8111-111111111111';
const root = { hash: new Uint8Array(32).fill(1), key: new Uint8Array(33).fill(1) };
vi.mock('../src/workerAdapter', () => ({ getWorkerAdapter: () => ({ pushToBlossom: io.transfer, publish: io.publish }) }));
vi.mock('../src/refResolver', () => ({ getRefResolver: () => ({ publish: io.shareRoot }) }));
vi.mock('../src/drive/publishedLinkReceipt', () => ({ confirmPublishedLink: io.confirmRoot }));
vi.mock('../src/nostr', () => ({ nostr: {}, nostrStore: { getState: io.identity } }));
vi.mock('../src/nostr/auth', () => ({ getSecretKey: io.getKey, getCurrentNostrIdentitySession: io.session }));
vi.mock('../src/stores/treeRoot', () => ({ getTreeRootSync: () => root }));
vi.mock('../src/drive/shareLibrary', async () => ({ acceptedShares: (await import('svelte/store')).writable([]) }));
vi.mock('../src/store', () => ({ getTree: () => ({
  resolvePath: async () => ({ cid: root, type: LinkType.Dir }), putDirectory: async () => ({ cid: root }),
}) }));

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  const data = Object.create(null) as Record<string, string>;
  vi.stubGlobal('localStorage', {
    setItem: (key: string, value: string) => { data[key] = value; }, getItem: (key: string) => data[key] ?? null,
    removeItem: (key: string) => { delete data[key]; },
  });
  linkShares.set([]);
  io.getKey.mockReturnValue(signer);
  io.identity.mockReturnValue({ pubkey, npub: nip19.npubEncode(pubkey) });
  io.session.mockReturnValue({ status: 'active', profileId, appKeyPubkey: pubkey, rosterOps: [] });
  io.shareRoot.mockResolvedValue({ success: true, linkKey: new Uint8Array(33).fill(2) });
  io.confirmRoot.mockResolvedValue(undefined);
});

it('keeps a folder view link private until both the files and the link are remotely available', async () => {
  const subject = { path: ['Garden'] };
  io.transfer.mockResolvedValueOnce({ pushed: 0, skipped: 0, failed: 1 });
  await expect(setLinkAccess(subject, 'link')).rejects.toThrow('uploading');
  expect(io.shareRoot).not.toHaveBeenCalled();

  io.transfer.mockResolvedValue({ pushed: 0, skipped: 3, failed: 0 });
  io.confirmRoot.mockRejectedValueOnce(new Error('Relay unavailable'));
  await expect(setLinkAccess(subject, 'link')).rejects.toThrow('Relay unavailable');
  expect(get(linkShares)).toEqual([]);
  await setLinkAccess(subject, 'link');
  expect(get(linkShares)[0]?.access).toBe('link');
});

describe('publishing a document edit link', () => {
  const subject = { path: ['Garden.irisdoc'] };
  it('only exposes the link once the shared copy and the signed permission are available remotely', async () => {
    const copy = pending<{pushed: number; skipped: number; failed: number}>();
    const policy = pending<{remoteAccepted: boolean}>();
    io.transfer.mockReturnValue(copy.promise);
    io.publish.mockReturnValue(policy.promise);
    const setting = setLinkAccess(subject, 'edit');
    await vi.waitFor(() => expect(io.transfer).toHaveBeenCalledOnce());
    expect(io.publish).not.toHaveBeenCalled();
    expect(io.shareRoot).not.toHaveBeenCalled();
    expect(get(linkShares)).toEqual([]);
    copy.resolve({pushed: 3, skipped: 0, failed: 0});
    await vi.waitFor(() => expect(io.publish).toHaveBeenCalledOnce());
    expect(get(linkShares)).toEqual([]);
    policy.resolve({remoteAccepted: true});
    expect((await setting)?.editableByLink).toBe(true);
    expect(get(linkShares)).toHaveLength(1);
  });

  it('keeps a document restricted after a failed transfer or a profile switch during the upload', async () => {
    io.transfer.mockResolvedValue({pushed: 0, skipped: 0, failed: 1});
    await expect(setLinkAccess(subject,'edit')).rejects.toThrow('uploading');
    const copy = pending<{pushed: number; skipped: number; failed: number}>();
    io.transfer.mockReturnValue(copy.promise);
    const setting = setLinkAccess(subject,'edit');
    await vi.waitFor(() => expect(io.transfer).toHaveBeenCalledTimes(2));
    io.session.mockReturnValue(null);
    copy.resolve({pushed: 2, skipped: 0, failed: 0});
    await expect(setting).rejects.toThrow('Access changed');
    expect(get(linkShares)).toEqual([]);
    expect(io.publish).not.toHaveBeenCalled();
  });
});
