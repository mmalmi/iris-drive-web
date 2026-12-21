/**
 * Uploads only the blocks of a tree that this device actually stores locally.
 *
 * A browser typically holds only a small slice of a large Drive (what it
 * created or opened). Publishing an edit — such as deleting a folder — must
 * upload every newly written directory, tombstone, and file block before
 * announcing the new root, without pulling gigabytes of untouched remote files
 * into the browser's cache or failing when an unrelated remote file is
 * unavailable.
 */
import { HashTree, LinkType, toHex, type CID, type TreeNode } from '@hashtree/core';
import { mergeBlossomServersWithOwnServers } from '@hashtree/nostr';
import type { WorkerBlossomServerConfig as BlossomServerConfig } from '@hashtree/core';

export interface LocalTreeParts {
  /** Whether this device stores `hash` locally. Must never fetch remotely. */
  has(hash: Uint8Array): Promise<boolean>;
  /** Raw bytes of a block stored locally. */
  get(hash: Uint8Array): Promise<Uint8Array | null>;
  /**
   * Optional single-block fallback for the root itself (e.g. approving a device
   * from a cold settings-only tab that resolved the root hash from relays).
   */
  getRoot?(hash: Uint8Array): Promise<Uint8Array | null>;
}

export interface LocalBlossomTarget {
  put(hash: Uint8Array, data: Uint8Array): Promise<boolean>;
}

export interface LocalBlossomPushOptions {
  concurrency?: number;
  /** Shared immutable node decode cache across publishes. */
  nodes?: Map<string, TreeNode | null>;
  maxRememberedNodes?: number;
  /** True when every configured write server already confirmed this block. */
  isConfirmed?: (hashHex: string) => boolean;
  onBlock?: (hash: Uint8Array, status: 'success' | 'skipped' | 'error', error?: Error) => void;
  onProgress?: (current: number, total: number) => void;
}

export interface LocalBlossomPushResult {
  pushed: number;
  skipped: number;
  failed: number;
  bytes: number;
  errors: Array<{ hash: Uint8Array; error: Error }>;
}

const DEFAULT_CONCURRENCY = 4;
const WALK_CONCURRENCY = 8;
const DEFAULT_MAX_REMEMBERED_NODES = 200_000;

function limiter(max: number): <T>(run: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (run) => {
    while (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await run();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

export function normalizeBlossomUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/**
 * Computes the effective Blossom server list matching `@hashtree/worker`'s
 * `AuthorBlossomServerTracker` for configured + own BUD-03 servers.
 */
export function effectiveWriteBlossomServers(
  configured: readonly BlossomServerConfig[],
  discoveredOwn: readonly string[],
  discoverOwn: boolean,
): BlossomServerConfig[] {
  const base = configured.map((server) => ({ ...server }));
  const merged = discoverOwn && discoveredOwn.length > 0
    ? mergeBlossomServersWithOwnServers(base, [...discoveredOwn])
    : base;
  return merged.filter((server) => server.write);
}

/**
 * Walks only blocks held locally under `root` and uploads them to `target`,
 * children before parents, skipping any block already confirmed on all write
 * servers without re-reading its bytes from IndexedDB.
 */
export async function pushLocalTree(
  root: CID,
  parts: LocalTreeParts,
  target: LocalBlossomTarget,
  options: LocalBlossomPushOptions = {},
): Promise<LocalBlossomPushResult> {
  const rootHex = toHex(root.hash);
  let fallbackRootBytes: Uint8Array | null = null;
  const hasRoot = await parts.has(root.hash);
  if (!hasRoot) {
    fallbackRootBytes = parts.getRoot ? await parts.getRoot(root.hash) : null;
    if (!fallbackRootBytes) {
      const error = new Error(`Missing local root block: ${rootHex}`);
      return { pushed: 0, skipped: 0, failed: 1, bytes: 0, errors: [{ hash: root.hash, error }] };
    }
  }

  const hasLocal = async (hash: Uint8Array): Promise<boolean> => (
    (fallbackRootBytes !== null && toHex(hash) === rootHex) || parts.has(hash)
  );
  const getLocal = async (hash: Uint8Array): Promise<Uint8Array | null> => {
    if (fallbackRootBytes !== null && toHex(hash) === rootHex) return fallbackRootBytes;
    if (!await parts.has(hash)) return null;
    return parts.get(hash);
  };

  const localTree = new HashTree({
    store: {
      get: getLocal,
      async put() { return false; },
      has: hasLocal,
      async delete() { return false; },
    },
  });

  const nodes = options.nodes ?? new Map<string, TreeNode | null>();
  const maxNodes = options.maxRememberedNodes ?? DEFAULT_MAX_REMEMBERED_NODES;
  const walkLimit = limiter(WALK_CONCURRENCY);
  const seen = new Set<string>();
  const ordered: Array<{ hash: Uint8Array; hex: string }> = [];

  const decodeNode = async (cid: CID, hex: string): Promise<TreeNode | null> => {
    if (nodes.has(hex)) return nodes.get(hex)!;
    const decoded = await walkLimit(() => localTree.getTreeNode(cid));
    if (nodes.size >= maxNodes) nodes.clear();
    nodes.set(hex, decoded);
    return decoded;
  };

  const visit = async (cid: CID, knownLeaf: boolean, isRoot: boolean): Promise<void> => {
    const hex = toHex(cid.hash);
    if (seen.has(hex)) return;
    seen.add(hex);

    if (!isRoot && !await walkLimit(() => parts.has(cid.hash))) {
      return;
    }

    if (!knownLeaf) {
      const node = await decodeNode(cid, hex);
      if (node && node.links.length > 0) {
        const isFile = node.type === LinkType.File;
        await Promise.all(node.links.map((link) => (
          visit(
            link.key ? { hash: link.hash, key: link.key } : { hash: link.hash },
            isFile && link.type === LinkType.Blob,
            false,
          )
        )));
      }
    }

    // Post-order: push children before their parent directory/root.
    ordered.push({ hash: cid.hash, hex });
  };

  await visit(root, false, true);

  let pushed = 0;
  let skipped = 0;
  let failed = 0;
  let bytes = 0;
  let completed = 0;
  const total = ordered.length;
  const errors: Array<{ hash: Uint8Array; error: Error }> = [];
  const uploadLimit = limiter(Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY));

  await Promise.all(ordered.map(({ hash, hex }) => uploadLimit(async () => {
    try {
      if (options.isConfirmed?.(hex)) {
        skipped += 1;
        options.onBlock?.(hash, 'skipped');
      } else {
        const data = await getLocal(hash);
        if (!data) {
          throw new Error(`Missing local block: ${hex}`);
        }
        const isNew = await target.put(hash, data);
        if (isNew === false) {
          skipped += 1;
          options.onBlock?.(hash, 'skipped');
        } else {
          pushed += 1;
          bytes += data.length;
          options.onBlock?.(hash, 'success');
        }
      }
    } catch (caught) {
      failed += 1;
      const error = caught instanceof Error ? caught : new Error(String(caught));
      errors.push({ hash, error });
      options.onBlock?.(hash, 'error', error);
    }
    completed += 1;
    options.onProgress?.(completed, total);
  })));

  return { pushed, skipped, failed, bytes, errors };
}
