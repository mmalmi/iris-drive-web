import { describe, expect, it, vi } from 'vitest';
import { HashTree, LinkType, MemoryStore, toHex, type CID } from '@hashtree/core';
import { mutateProfileDriveRoot } from '../src/drive/profileDriveMutation';
import { effectiveWriteBlossomServers, pushLocalTree, type LocalTreeParts } from '../src/workers/localBlossomPush';

describe('local-only Blossom push for sparse Drives', () => {
  it('uploads newly written directory and tombstone blocks on folder delete without fetching untouched remote files', async () => {
    const remoteStore = new MemoryStore();
    const remoteTree = new HashTree({ store: remoteStore });

    // Simulate a large remote Drive created on another device (e.g. macOS).
    const bigVideo = await remoteTree.putFile(new Uint8Array(2 * 1024 * 1024 + 512).map((_, i) => i % 251));
    const untouchedFile = await remoteTree.putFile(new TextEncoder().encode('untouched remote notes'));
    const untouchedDir = await remoteTree.putDirectory([
      { name: 'huge-video.mp4', cid: bigVideo.cid, size: bigVideo.size, type: LinkType.Blob },
      { name: 'notes.txt', cid: untouchedFile.cid, size: untouchedFile.size, type: LinkType.Blob },
    ]);
    const deletedChild = await remoteTree.putFile(new TextEncoder().encode('delete me'));
    const deletedDir = await remoteTree.putDirectory([
      { name: 'old.txt', cid: deletedChild.cid, size: deletedChild.size, type: LinkType.Blob },
    ]);
    const initialRoot = (await remoteTree.putDirectory([
      { name: 'Keep', cid: untouchedDir.cid, size: 0, type: LinkType.Dir },
      { name: 'Iris Games - Multiplayer', cid: deletedDir.cid, size: 0, type: LinkType.Dir },
    ])).cid;

    // Browser only cached the top-level root + deleted folder listing (not `Keep/` or its video).
    const localStore = new MemoryStore();
    for (const hash of [initialRoot.hash, deletedDir.cid.hash]) {
      const bytes = await remoteStore.get(hash);
      if (bytes) await localStore.put(hash, bytes);
    }

    const browserTree = new HashTree({ store: localStore });
    const afterDelete = await mutateProfileDriveRoot(browserTree, initialRoot, {
      type: 'delete',
      path: 'Iris Games - Multiplayer',
    }, { tombstonedAt: 1_700_000_000 });

    const getCalls: string[] = [];
    const parts: LocalTreeParts = {
      has: (hash) => localStore.has(hash),
      async get(hash) {
        getCalls.push(toHex(hash));
        return localStore.get(hash);
      },
    };

    const uploadedOrder: string[] = [];
    const target = {
      put: vi.fn(async (hash: Uint8Array) => {
        uploadedOrder.push(toHex(hash));
        return true;
      }),
    };

    const result = await pushLocalTree(afterDelete, parts, target);
    expect(result.failed).toBe(0);
    expect(result.pushed).toBeGreaterThan(0);
    // Untouched remote folder and its 2MB video were never fetched or uploaded.
    expect(getCalls).not.toContain(toHex(untouchedDir.cid.hash));
    expect(getCalls).not.toContain(toHex(bigVideo.cid.hash));
    expect(uploadedOrder).not.toContain(toHex(untouchedDir.cid.hash));
    expect(uploadedOrder).not.toContain(toHex(bigVideo.cid.hash));
    // Root uploads last (post-order), after its newly created `.hashtree` tombstone blocks.
    expect(uploadedOrder.at(-1)).toBe(toHex(afterDelete.hash));
    expect(uploadedOrder.length).toBeGreaterThanOrEqual(4);
  });

  it('uploads all local chunks of a newly written multi-chunk file and fails if any chunk upload fails', async () => {
    const store = new MemoryStore();
    const tree = new HashTree({ store });
    const file = await tree.putFile(new Uint8Array(2 * 1024 * 1024 + 2048).map((_, i) => (i * 7) % 256));
    const root = (await tree.putDirectory([
      { name: 'video.bin', cid: file.cid, size: file.size, type: LinkType.Blob },
    ])).cid;

    const allKeys = new Set((await store.keys()).map(toHex));
    const parts: LocalTreeParts = {
      has: (hash) => store.has(hash),
      get: (hash) => store.get(hash),
    };

    const uploaded = new Set<string>();
    const ok = await pushLocalTree(root, parts, {
      async put(hash) {
        uploaded.add(toHex(hash));
        return true;
      },
    });
    expect(ok.failed).toBe(0);
    expect(uploaded).toEqual(allKeys);

    // If one chunk fails to upload, pushLocalTree reports failure so root publish aborts.
    const fileNode = await tree.getTreeNode(file.cid);
    const failingChunkHex = toHex(fileNode!.links[0]!.hash);
    const failed = await pushLocalTree(root, parts, {
      async put(hash) {
        if (toHex(hash) === failingChunkHex) throw new Error('503 server busy');
        return true;
      },
    });
    expect(failed.failed).toBe(1);
    expect(failed.errors[0]?.error.message).toContain('503');
  });

  it('skips blocks already confirmed on all write servers without reading leaf bytes from local storage', async () => {
    const store = new MemoryStore();
    const tree = new HashTree({ store });
    const file = await tree.putFile(new Uint8Array(2 * 1024 * 1024 + 1000).map((_, i) => i % 251));
    const root = (await tree.putDirectory([
      { name: 'cached.bin', cid: file.cid, size: file.size, type: LinkType.Blob },
    ])).cid;

    const fileNode = await tree.getTreeNode(file.cid);
    const chunkHashes = new Set(fileNode!.links.map((link) => toHex(link.hash)));
    const readHashes: string[] = [];
    const parts: LocalTreeParts = {
      has: (hash) => store.has(hash),
      async get(hash) {
        readHashes.push(toHex(hash));
        return store.get(hash);
      },
    };
    const put = vi.fn(async () => true);

    const result = await pushLocalTree(root, parts, { put }, {
      isConfirmed: (hex) => chunkHashes.has(hex),
    });

    expect(result.failed).toBe(0);
    expect(result.skipped).toBe(chunkHashes.size);
    for (const chunkHex of chunkHashes) {
      expect(readHashes).not.toContain(chunkHex);
    }
    expect(put).toHaveBeenCalledTimes(2); // root dir + file node only
  });

  it('handles a cold root via getRoot without pulling uncached children, and fails if root is missing everywhere', async () => {
    const remoteStore = new MemoryStore();
    const remoteTree = new HashTree({ store: remoteStore });
    const file = await remoteTree.putFile(new TextEncoder().encode('remote only'));
    const root: CID = (await remoteTree.putDirectory([
      { name: 'remote.txt', cid: file.cid, size: file.size, type: LinkType.Blob },
    ])).cid;

    const localStore = new MemoryStore();
    const put = vi.fn(async () => false);
    const cold = await pushLocalTree(root, {
      has: (hash) => localStore.has(hash),
      get: (hash) => localStore.get(hash),
      getRoot: (hash) => remoteStore.get(hash),
    }, { put });

    expect(cold.failed).toBe(0);
    expect(cold.skipped).toBe(1);
    expect(put).toHaveBeenCalledTimes(1);

    const missing = await pushLocalTree(root, {
      has: async () => false,
      get: async () => null,
      getRoot: async () => null,
    }, { put });
    expect(missing.failed).toBe(1);
  });

  it('computes effective write servers from configured servers and own BUD-03 discovery', () => {
    const configured = [
      { url: 'https://cdn.example', read: true, write: false },
      { url: 'https://upload.example', read: true, write: true },
    ];
    const discovered = ['https://own.example', 'https://upload.example'];

    expect(effectiveWriteBlossomServers(configured, discovered, true).map((s) => s.url)).toEqual([
      'https://upload.example',
      'https://own.example',
    ]);
    expect(effectiveWriteBlossomServers(configured, discovered, false).map((s) => s.url)).toEqual([
      'https://upload.example',
    ]);
  });
});
