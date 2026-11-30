/**
 * Tree operations - create and fork trees
 */
import { navigate } from '../utils/navigate';
import { documentFolderName, type DocumentKind } from '../lib/documentNames';
import { parseRoute } from '../utils/route';
import { toHex, LinkType } from '@hashtree/core';
import type { CID } from '@hashtree/core';
import { saveHashtree, saveOwnTreeRoot, useNostrStore } from '../nostr';
import { nip19 } from 'nostr-tools';
import { getTree } from '../store';
import { autosaveIfOwn } from '../nostr';
import { getCurrentRootCid, getCurrentPathFromUrl } from './route';
import { getLocalRootCache, updateLocalRootCache } from '../treeRootCache';
import { activeNostrIdentityRootScope, isEditableDriveRouteScope } from '../drive/profileRoute';
import { setEntryForDriveRoute } from '../drive/profileDriveRouteEntry';
import { activeShareScope } from '../drive/shareScope';
import { captureRouteWriteGuard } from '../lib/routeWriteGuard';
import { get } from 'svelte/store';
import { withDriveRootLock } from '../lib/driveRootTabs';
import { sameCid } from '../drive/profileDrivePathKindMetadata';
import { acceptedShares } from '../drive/shareLibrary';
import { linkShares } from '../drive/linkShares';
import { inTurn } from '../lib/driveWrites';
import { freeName } from '../lib/driveClipboard';
import { withModifiedAt } from '../lib/modifiedAt';
import { toast } from '../stores/toast';
export { forkTree } from './treeFork';

type DirectoryEntryInput = { name: string; cid: CID; size: number; type?: LinkType };

// Helper to initialize a virtual tree (when rootCid is null but we're in a tree route)
export async function initVirtualTree(entries: DirectoryEntryInput[]): Promise<CID | null> {
  const isCurrent = captureRouteWriteGuard();
  const route = parseRoute();
  if (!route.npub || !route.treeName) return null;

  const tree = getTree();
  const nostrStore = useNostrStore.getState();

  // A shared folder that has not loaded yet is not an empty one: a new tree would stand in for it.
  if (activeShareScope(route.npub, nostrStore)) {
    toast.error('This shared folder is still loading. Try again in a moment.');
    return null;
  }

  const isProfileDriveRoute = isEditableDriveRouteScope(route.npub, nostrStore);
  let routePubkey: string;
  if (isProfileDriveRoute) {
    if (!nostrStore.pubkey) return null;
    routePubkey = nostrStore.pubkey;
  } else {
    try {
      const decoded = nip19.decode(route.npub);
      if (decoded.type !== 'npub') return null;
      routePubkey = decoded.data as string;
    } catch {
      return null;
    }
  }

  const isOwnTree = isProfileDriveRoute || routePubkey === nostrStore.pubkey;
  if (!isOwnTree) return null; // Can only create in own trees

  // Create new encrypted tree with the entries (using DirEntry format)
  const dirEntries = entries.map(e => ({
    name: e.name,
    cid: e.cid,
    size: e.size,
    type: e.type ?? LinkType.Blob,
    meta: withModifiedAt(undefined),
  }));
  const { cid: newRootCid } = await tree.putDirectory(dirEntries);

  // Preserve current tree's visibility when updating
  const currentVisibility = nostrStore.selectedTree?.visibility ?? (isProfileDriveRoute ? 'private' : 'public');

  // Update UI state immediately (uses hex for storage)
  if (!isCurrent()) return null;
  useNostrStore.setSelectedTree({
    id: '',
    name: route.treeName,
    pubkey: routePubkey,
    labels: nostrStore.selectedTree?.labels,
    rootHash: toHex(newRootCid.hash),
    rootKey: newRootCid.key ? toHex(newRootCid.key) : undefined,
    visibility: currentVisibility,
    created_at: Math.floor(Date.now() / 1000),
  });

  if (isProfileDriveRoute) {
    updateLocalRootCache(route.npub, route.treeName, newRootCid.hash, newRootCid.key, currentVisibility);
  } else {
    // Save to Nostr (fire-and-forget, also updates local cache)
    void saveHashtree(route.treeName, newRootCid, { visibility: currentVisibility });
  }

  return newRootCid;
}

// Create new folder
export async function createFolder(name: string) {
  const isCurrent = captureRouteWriteGuard();
  if (!name) return;

  const tree = getTree();
  const currentPath = getCurrentPathFromUrl();

  // putDirectory returns CID (encrypted by default)
  const { cid: emptyDirCid } = await tree.putDirectory([]);

  // In turn with uploads, from the root as the last of them saved it.
  const added = await inTurn(async () => {
    const rootCid = getCurrentRootCid();
    if (!rootCid) return false;
    if (!isCurrent()) return true;
    const newRootCid = await setEntryForDriveRoute(
      tree,
      rootCid,
      currentPath,
      name,
      { cid: emptyDirCid, size: 0, type: LinkType.Dir },
      parseRoute(),
      useNostrStore.getState(),
    );
    // Publish to nostr - resolver will pick up the update
    if (isCurrent()) autosaveIfOwn(newRootCid);
    return true;
  });
  if (!added) {
    // Initialize virtual tree with this folder
    if (!isCurrent()) return;
    await initVirtualTree([{ name, cid: emptyDirCid, size: 0, type: LinkType.Dir }]);
  }
}

/**
 * Make a copy: the file or folder at `path` (the open folder unless given)
 * again beside it, as "Copy of <name>", and say so. Content is addressed by
 * its hash, so the copy stores nothing twice and the two change apart from
 * then on.
 */
export async function makeCopy(path: string[] = getCurrentPathFromUrl()): Promise<void> {
  const name = await copyBeside(path).catch(() => null);
  if (name) toast.success(`Made “${name}”`);
  else toast.error('Could not make a copy.');
}

/** The copy's name, or null when there is nothing to copy here. */
async function copyBeside(path: string[]): Promise<string | null> {
  const isCurrent = captureRouteWriteGuard();
  const rootCid = getCurrentRootCid();
  const name = path.at(-1);
  if (!rootCid || !name) return null;
  const tree = getTree();
  const parentPath = path.slice(0, -1);
  const parentCid = parentPath.length ? (await tree.resolvePath(rootCid, parentPath.join('/')))?.cid : rootCid;
  if (!parentCid) return null;
  const siblings = await tree.listDirectory(parentCid);
  const original = siblings.find((entry) => entry.name === name);
  if (!original) return null;
  const copyName = freeName(`Copy of ${name}`, new Set(siblings.map((entry) => entry.name)));
  if (!isCurrent()) return null;
  const newRootCid = await setEntryForDriveRoute(
    tree,
    rootCid,
    parentPath,
    copyName,
    { cid: original.cid, size: original.size, type: original.type, meta: original.meta },
    parseRoute(),
    useNostrStore.getState(),
  );
  if (!isCurrent()) return null;
  autosaveIfOwn(newRootCid);
  return copyName;
}

/** New documents get their own name, including when an older share still uses its path. */
export async function createDocument(title: string, kind: DocumentKind = 'document', parentPath = getCurrentPathFromUrl()): Promise<string | null> {
  if (!title.trim()) return null;
  if (title.includes('/')) throw new Error('A name cannot have / in it.');
  const { npub: scope, treeName } = parseRoute();
  const isCurrent = captureRouteWriteGuard();
  if (!scope || !treeName) return null;
  const tree = getTree();
  const requested = documentFolderName(title, kind);
  // A new profile creates its main root during setup. A returning device may still be loading an existing one.
  if (!getCurrentRootCid()) {
    const { waitForTreeRoot } = await import('../stores/treeRoot');
    if (!await waitForTreeRoot(scope, treeName, 5000)) throw new Error('The folder is not available yet. Open it before creating a document.');
  }
  return inTurn(() => withDriveRootLock(scope, treeName, async () => {
    if (!isCurrent()) return null;
    const state = useNostrStore.getState();
    const profile = activeNostrIdentityRootScope(state);
    const prefix = parentPath.length ? parentPath.join('/') + '/' : '';
    const taken = new Set<string>();
    const reservePath = (path?: string) => {
      if (path?.startsWith(prefix)) taken.add(path.slice(prefix.length).split('/')[0]);
    };
    if (treeName === 'main' && profile) {
      if (scope === profile) {
        for (const share of get(acceptedShares)) {
          if (share.local_profile_id === profile && share.folder.owner_profile_id === profile) reservePath(share.folder.source_path);
        }
      }
      for (const link of get(linkShares)) {
        const inThisDrive = link.share ? link.share === scope : link.profile === profile && scope === profile;
        if (inThisDrive && link.access !== 'off') reservePath(link.path);
      }
    }

    const { cid: empty } = await tree.putDirectory([]);
    for (let attempt = 0; attempt < 4; attempt++) {
      if (!isCurrent()) return null;
      const root = getCurrentRootCid();
      if (!root) throw new Error('The folder is not available yet.');
      const signal = AbortSignal.timeout(navigator.onLine ? 30_000 : 4000);
      const parent = parentPath.length ? await tree.resolvePath(root, parentPath, signal) : { type: LinkType.Dir, cid: root };
      if (parent?.type !== LinkType.Dir) throw new Error('The folder could not be opened.');
      const entries = await tree.listDirectory(parent.cid, signal);
      const name = freeName(requested, new Set([...taken, ...entries.map(entry => entry.name)]));
      const next = await setEntryForDriveRoute(tree, root, parentPath, name, { cid: empty, size: 0, type: LinkType.Dir }, { npub: scope, treeName }, state);
      if (!isCurrent()) return null;
      if (!sameCid(getCurrentRootCid() ?? undefined, root ?? undefined)) continue;
      if (!saveOwnTreeRoot(scope, treeName, next)) throw new Error('You cannot create a document in this folder.');
      return name;
    }
    throw new Error('The folder changed. Try creating the document again.');
  }));
}

// Create a new tree (top-level folder on nostr or local)
// Creates encrypted trees by default
// Set skipNavigation=true to create without navigating (for batch creation)
export async function createTree(name: string, visibility: import('@hashtree/core').TreeVisibility = 'public', skipNavigation = false): Promise<{ success: boolean; linkKey?: string }> {
  if (!name) return { success: false };

  const { saveHashtree } = await import('../nostr');
  const { storeLinkKey } = await import('../stores/trees');

  const tree = getTree();
  // Create encrypted empty directory (default)
  const { cid: rootCid } = await tree.putDirectory([]);

  const nostrState = useNostrStore.getState();

  // If logged in, publish to nostr
  if (nostrState.isLoggedIn && nostrState.npub && nostrState.pubkey) {
    const rootScope = activeNostrIdentityRootScope(nostrState) ?? nostrState.npub;
    // Background default-tree creation races with immediate user uploads after
    // login. Re-check after the async putDirectory call so an empty initializer
    // never replaces a real root that appeared while it was being prepared.
    if (skipNavigation && getLocalRootCache(rootScope, name)) {
      return { success: true };
    }
    // Set selectedTree BEFORE saving so updates work (only if we're navigating)
    if (!skipNavigation) {
      useNostrStore.setSelectedTree({
        id: '', // Will be set by actual nostr event
        name,
        pubkey: nostrState.pubkey,
        rootHash: toHex(rootCid.hash),
        rootKey: rootCid.key ? toHex(rootCid.key) : undefined,
        visibility,
        created_at: Math.floor(Date.now() / 1000),
      });
    }

    // Save to Nostr (also updates local cache immediately for subsequent operations)
    const result = await saveHashtree(name, rootCid, { visibility });

    // For link-visible trees, store link key locally and append to URL
    if (result.linkKey) {
      storeLinkKey(rootScope, name, result.linkKey);
    }

    if (!skipNavigation) {
      const linkKeyParam = result.linkKey ? `?k=${result.linkKey}` : '';
      navigate(`/${encodeURIComponent(rootScope)}/${encodeURIComponent(name)}${linkKeyParam}`);
    }
    return result;
  }

  // Not logged in - can't create trees without nostr
  return { success: false };
}

