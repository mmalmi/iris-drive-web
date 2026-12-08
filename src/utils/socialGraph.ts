/**
 * The social graph is kept by the worker (or NativeSocialGraph), which answers
 * follow distances. When the Drive profile has a linked public `social_profile`
 * key, we root the graph at that key instead of the random per-device AppKey so
 * people search ranks friends from the user's real Nostr follow graph.
 */
import { writable } from 'svelte/store';
import { getWorkerAdapter, type BackendAdapter } from '../workerAdapter';
import { nostrStore } from '../nostr/store';
import { getCurrentNostrIdentitySession } from '../nostr/auth';
import {
  activeSocialProfileFacets,
  projectNostrIdentityRoster,
  type NostrIdentitySession,
} from '../drive/protocol';

const HEX_64_RE = /^[0-9a-f]{64}$/i;
const version = writable({ version: 0 });

export const socialGraphStore = {
  subscribe: version.subscribe,
  getState: () => {
    let current = { version: 0 };
    version.subscribe((value) => { current = value; })();
    return current;
  },
};

let lastSyncedAdapter: BackendAdapter | null = null;
let lastSyncedRoot: string | null = null;
let stopRootSyncListeners: Array<() => void> = [];

/**
 * Effective social-graph root: newest active linked `social_profile` pubkey
 * when present, falling back to the active Drive pubkey.
 */
export function resolveSocialGraphRootPubkey(
  ownPubkey: string | null | undefined,
  session: NostrIdentitySession | null | undefined,
): string | null {
  if (session?.status === 'active' && session.rosterOps?.length) {
    try {
      const projection = projectNostrIdentityRoster(session.profileId, session.rosterOps);
      const linked = activeSocialProfileFacets(projection)
        .filter((facet) => HEX_64_RE.test(facet.pubkey))
        .sort((a, b) => b.added_at - a.added_at || a.pubkey.localeCompare(b.pubkey));
      if (linked.length > 0) {
        return linked[0]!.pubkey.toLowerCase();
      }
    } catch {
      // Fall back to ownPubkey if projection fails.
    }
  }
  const normalized = ownPubkey?.trim().toLowerCase() ?? '';
  return HEX_64_RE.test(normalized) ? normalized : null;
}

/**
 * Sync the active backend's social-graph root to the user's linked
 * `social_profile` (or Drive pubkey if none is linked).
 */
export async function syncSocialGraphRoot(options: {
  adapter?: BackendAdapter | null;
  force?: boolean;
} = {}): Promise<string | null> {
  const adapter = options.adapter === undefined ? getWorkerAdapter() : options.adapter;
  if (!adapter) return null;
  const ownPubkey = nostrStore.getState().pubkey;
  const session = getCurrentNostrIdentitySession();
  const root = resolveSocialGraphRootPubkey(ownPubkey, session);
  if (!root) return null;
  if (!options.force && adapter === lastSyncedAdapter && root === lastSyncedRoot) {
    return root;
  }
  lastSyncedAdapter = adapter;
  lastSyncedRoot = root;
  try {
    await adapter.setSocialGraphRoot(root);
    if (root !== ownPubkey?.trim().toLowerCase()) {
      adapter.refreshSocialGraph?.();
    }
  } catch {
    if (lastSyncedAdapter === adapter && lastSyncedRoot === root) {
      lastSyncedRoot = null;
    }
  }
  return root;
}

/** For tests. */
export function resetSocialGraphRootSync(): void {
  lastSyncedAdapter = null;
  lastSyncedRoot = null;
}

/** Called once the worker/native backend is ready. */
export function setupVersionCallback(): void {
  for (const stop of stopRootSyncListeners) stop();
  stopRootSyncListeners = [];
  const adapter = getWorkerAdapter();
  adapter?.onSocialGraphVersion(() => {
    if (adapter !== getWorkerAdapter()) return;
    version.update((state) => ({ version: state.version + 1 }));
  });
  const unsubStore = nostrStore.subscribe(() => {
    void syncSocialGraphRoot();
  });
  stopRootSyncListeners.push(unsubStore);
  if (adapter?.onIdentityChange) {
    const unsubIdentity = adapter.onIdentityChange(() => {
      lastSyncedRoot = null;
      void syncSocialGraphRoot({ adapter, force: true });
    });
    stopRootSyncListeners.push(unsubIdentity);
  }
  void syncSocialGraphRoot({ adapter, force: true });
}

/** The people an account follows, as far as the worker knows now. */
export async function getFollows(pubkey: string | null | undefined): Promise<string[]> {
  const adapter = getWorkerAdapter();
  if (!adapter || !pubkey) return [];
  try {
    return await adapter.getFollows(pubkey);
  } catch {
    return [];
  }
}
