<script lang="ts">
  import { acceptedShares } from '../../drive/shareLibrary';
  import { toHex, nhashEncode, LinkType } from '@hashtree/core';
  import { routeStore, treeRootStore, currentDirCidStore, directoryEntriesStore, currentHash, createTreesStore, addRecent, isViewingFileStore, resolvingPathStore, permalinkSnapshotStore } from '../../stores';
  import { nostrStore } from '../../nostr';
  import { getQueryParamsFromHash } from '../../lib/router.svelte';
  import DirectoryActions from './DirectoryActions.svelte';
  import ProtectedTreeNotice from '../ProtectedTreeNotice.svelte';
  import { documentKind, documentTitle, routeDocumentFolderName } from '../../lib/documentNames';
  import { buildSitesHref, isHtmlFilename } from '../../lib/siteHref';
  import {
    buildTreeEventPermalink,
    ensureTreeEventSnapshotForRoot,
    watchLatestTreeEventSnapshot,
    getCachedTreeEventSnapshot,
    isNewerTreeEventSnapshot,
    snapshotMatchesRootCid,
  } from '../../lib/treeEventSnapshots';
  import { isEditableDriveRouteScope } from '../../drive/profileRoute';
  import { isNostrIdentityId } from '../../utils/route';
  import { buildPathHref } from '../fileBrowserHrefs';
  import { COPY_NAME_PARAM } from '../../lib/shareUrls';

  let route = $derived($routeStore);
  let rootCid = $derived($treeRootStore);
  let currentDirCid = $derived($currentDirCidStore);
  let dirEntries = $derived($directoryEntriesStore);
  let entries = $derived(dirEntries.entries);
  let currentDirHashKey = $derived(currentDirCid?.hash ? toHex(currentDirCid.hash) : null);
  let entriesAreStale = $derived(
    currentDirHashKey !== null && dirEntries.loadedHashKey !== currentDirHashKey
  );
  let entriesLoading = $derived(dirEntries.loading || entriesAreStale);
  let hash = $derived($currentHash);
  let permalinkSnapshot = $derived($permalinkSnapshotStore);

  // Immutable links and anonymous sessions are read-only, even without an owner scope.
  let userNpub = $derived($nostrStore.npub);
  let isLoggedIn = $derived($nostrStore.isLoggedIn);
  let viewedNpub = $derived(route.npub ?? permalinkSnapshot.snapshot?.npub ?? null);
  let isOwnDriveProfile = $derived(isEditableDriveRouteScope(viewedNpub, $nostrStore, $acceptedShares));
  let canEdit = $derived(isLoggedIn && !route.isPermalink && (!viewedNpub || viewedNpub === userNpub || isOwnDriveProfile));

  // Get current tree for visibility info
  let targetNpub = $derived(viewedNpub || userNpub);
  let treesStore = $derived(createTreesStore(targetNpub));
  let trees = $derived($treesStore);
  let currentTreeName = $derived(route.treeName ?? permalinkSnapshot.snapshot?.treeName ?? null);
  let currentTree = $derived(currentTreeName ? trees.find(t => t.name === currentTreeName) : null);
  // Opened by a link that no longer opens it: a version read before the owner
  // turned it off, from a relay that still had it, is not shown.
  let isOwnTrees = $derived(!viewedNpub || viewedNpub === userNpub || isOwnDriveProfile);
  let lockedOut = $derived(
    !isOwnTrees && !route.isPermalink && !!rootCid && !rootCid.key
      && (currentTree?.visibility === 'link-visible' || currentTree?.visibility === 'private'),
  );

  // Get filename from URL path - uses actual isDirectory check from hashtree
  let urlPath = $derived(route.path);
  let lastSegment = $derived(urlPath.length > 0 ? urlPath[urlPath.length - 1] : null);
  let isViewingFile = $derived($isViewingFileStore);
  let resolvingPath = $derived($resolvingPathStore);
  let hasFile = $derived(isViewingFile && lastSegment);
  let urlFileName = $derived(hasFile ? lastSegment : null);

  // Parse query params from URL hash - use currentHash store for reactivity
  let searchParams = $derived.by(() => {
    return getQueryParamsFromHash(hash);
  });

  let isEditing = $derived(canEdit && searchParams.get('edit') === '1');

  // Find entry in current entries list, or create synthetic entry for file permalinks
  // Use $state for caching previous entry to avoid flicker during store updates
  let cachedEntry = $state<typeof entries[0] | null>(null);

  // Pure derived that finds entry from current state
  let currentEntry = $derived.by(() => {
    if (!urlFileName) return null;

    // First try to find the file in entries (works for files within directories)
    const fromEntries = entries.find(e => e.name === urlFileName && e.type !== LinkType.Dir);
    if (fromEntries) return fromEntries;

    // For direct file permalinks (no directory listing), the rootCid IS the file's CID
    // Create a synthetic entry since there's no directory listing
    if (route.isPermalink && route.params.get('snapshot') !== '1' && rootCid && entries.length === 0) {
      return {
        name: urlFileName,
        cid: rootCid,
        size: 0,
        type: LinkType.Blob,
        meta: { synthetic: true },
      };
    }

    return null;
  });

  // Update cache when we have a valid entry, clear when filename changes
  $effect(() => {
    if (currentEntry) {
      cachedEntry = currentEntry;
    } else if (cachedEntry && urlFileName !== cachedEntry.name) {
      // Clear cache when navigating to different file
      cachedEntry = null;
    }
  });

  // Use current entry, or fall back to cached entry during transitions
  let entryFromStore = $derived.by(() => {
    if (currentEntry) return currentEntry;
    // Keep cached entry if filename matches (prevents flicker during loading)
    if (cachedEntry && urlFileName && cachedEntry.name === urlFileName) {
      return cachedEntry;
    }
    return null;
  });

  // Get files only (no directories) for prev/next navigation
  let filesOnly = $derived(entries.filter(e => e.type !== LinkType.Dir));
  let currentFileIndex = $derived(urlFileName ? filesOnly.findIndex(e => e.name === urlFileName) : -1);
  // Wrap around at start/end
  let prevFile = $derived(
    filesOnly.length > 1 && currentFileIndex >= 0
      ? filesOnly[(currentFileIndex - 1 + filesOnly.length) % filesOnly.length]
      : null
  );
  let nextFile = $derived(
    filesOnly.length > 1 && currentFileIndex >= 0
      ? filesOnly[(currentFileIndex + 1) % filesOnly.length]
      : null
  );

  // Check if we have a tree context (for showing actions)
  let hasTreeContext = $derived(!!rootCid || !!route.treeName);

  // A folder named like a document opens in the editor instead of as a file list.
  let documentFolder = $derived(routeDocumentFolderName(route));
  let documentFolderKind = $derived(documentKind(documentFolder));

  // Start fetching the rich-text editor in parallel with YjsDocumentEditor so
  // the shell mounts and starts loading the document without a second hop.
  function loadDocumentEditor() {
    void import('../../lib/yjs/tiptapEditor');
    return import('./YjsDocumentEditor.svelte');
  }

  let yjsViewKey = $derived.by(() => {
    if (!route.npub || !route.treeName) return '';
    const pathKey = route.path.join('/');
    const linkKey = route.params.get('k') ?? '';
    const edit = route.params.get('e') ?? '';
    return JSON.stringify([route.npub, route.treeName, pathKey, linkKey, edit]);
  });

  // Track file visits in recents. While a new path resolves, "viewing a file"
  // still describes the previous one, so a folder opened from a file would be
  // taken for a file.
  $effect(() => {
    if (!urlFileName || resolvingPath || !route.npub || !route.treeName) return;

    // Build full path for the file
    const pathParts = route.path.join('/');
    const fullPath = `/${route.npub}/${route.treeName}${pathParts ? '/' + pathParts : ''}`;

    addRecent({
      type: 'file',
      label: documentFolder ? documentTitle(documentFolder) : urlFileName,
      path: fullPath,
      npub: route.npub,
      treeName: route.treeName,
    });
  });

  // Build permalink URL for the current file
  let permalinkUrl = $state<string | null>(null);
  let latestVersionUrl = $state<string | null>(null);
  let isHtml = $derived(urlFileName ? isHtmlFilename(urlFileName) : false);

  $effect(() => {
    const entry = entryFromStore;
    const npub = viewedNpub;
    const treeName = currentTreeName;
    const path = [...route.path];
    const linkKey = route.params.get('k');
    const snapshot = permalinkSnapshot.snapshot;
    const isSnapshotRoute = route.params.get('snapshot') === '1';
    const currentRootCid = rootCid;

    if (!entry?.cid?.hash) {
      permalinkUrl = null;
      return;
    }

    const fallbackHashHex = toHex(entry.cid.hash);
    const fallbackKeyHex = entry.cid.key ? toHex(entry.cid.key) : undefined;
    const fallbackNhash = nhashEncode({ hash: fallbackHashHex, decryptKey: fallbackKeyHex });
    const fallbackUrl = `#/${fallbackNhash}/${encodeURIComponent(entry.name)}`;

    // Profile UUID routes use the newer Drive-root protocol rather than
    // legacy npub tree events. Their file CID is already an immutable,
    // portable revision, so avoid a doomed 20-second legacy snapshot lookup.
    if (npub && isNostrIdentityId(npub)) {
      permalinkUrl = fallbackUrl;
      return;
    }

    if (isSnapshotRoute && snapshot) {
      permalinkUrl = buildTreeEventPermalink(snapshot, path, linkKey);
      return;
    }

    if (!npub || !treeName) {
      permalinkUrl = fallbackUrl;
      return;
    }

    if (!currentRootCid?.hash) {
      permalinkUrl = fallbackUrl;
      return;
    }

    const cached = getCachedTreeEventSnapshot(npub, treeName);
    if (cached && snapshotMatchesRootCid(cached, currentRootCid)) {
      permalinkUrl = buildTreeEventPermalink(cached, path, linkKey);
      return;
    }

    // The immutable link works at once; the signed snapshot replaces it when seen.
    permalinkUrl = fallbackUrl;
    let cancelled = false;
    ensureTreeEventSnapshotForRoot(npub, treeName, currentRootCid).then((resolved) => {
      if (!cancelled) {
        permalinkUrl = resolved
          ? buildTreeEventPermalink(resolved, path, linkKey)
          : fallbackUrl;
      }
    }).catch(() => {
      if (!cancelled) {
        permalinkUrl = fallbackUrl;
      }
    });
    return () => { cancelled = true; };
  });

  $effect(() => {
    const snapshot = permalinkSnapshot.snapshot;
    const path = [...route.path];
    const linkKey = route.params.get('k');
    const isSnapshotRoute = route.params.get('snapshot') === '1';

    if (!isSnapshotRoute || !snapshot) {
      latestVersionUrl = null;
      return;
    }

    const cached = getCachedTreeEventSnapshot(snapshot.npub, snapshot.treeName);
    if (cached && isNewerTreeEventSnapshot(cached, snapshot)) {
      latestVersionUrl = buildTreeEventPermalink(cached, path, linkKey);
      return;
    }

    latestVersionUrl = null;
    return watchLatestTreeEventSnapshot(snapshot.npub, snapshot.treeName, (latest) => {
      if (isNewerTreeEventSnapshot(latest, snapshot)) {
        latestVersionUrl = buildTreeEventPermalink(latest, path, linkKey);
      }
    });
  });

  let backUrl = $derived.by(() => {
    if (route.isPermalink && !entryFromStore?.meta?.synthetic) {
      return buildPathHref({
        path: route.path.slice(0, -1),
        currentNpub: null,
        currentTreeName: null,
        rootCid,
        linkKey: route.params.get('k'),
        snapshot: route.params.get('snapshot') === '1' ? permalinkSnapshot.snapshot : null,
        rootName: route.params.get(COPY_NAME_PARAM),
      });
    }
    const dirPath = route.path.slice(0, -1);
    const parts: string[] = [];
    if (route.npub && route.treeName) {
      parts.push(route.npub, route.treeName, ...dirPath);
    }
    const linkKeySuffix = route.params.get('k') ? `?k=${route.params.get('k')}` : '';
    return '#/' + parts.map(encodeURIComponent).join('/') + linkKeySuffix;
  });

  let openSiteHref = $derived.by(() => {
    if (!urlFileName || !isHtml) return '';
    return buildSitesHref({
      route,
      siteRootCid: currentDirCid ?? (route.isPermalink ? rootCid : null),
      siteRootPath: route.path.slice(0, -1),
      entryPath: urlFileName,
      autoReloadMutable: true,
    });
  });

</script>

{#if hasTreeContext && documentFolder}
  <!-- The editor and its libraries load only when a document is opened. -->
  {#key yjsViewKey}
    {#if documentFolderKind === 'sheet'}
      {#await import('../Sheets/SheetEditor.svelte') then { default: SheetEditor }}
        <SheetEditor dirName={documentFolder} />
      {/await}
    {:else if documentFolderKind === 'slides'}
      {#await import('../Slides/SlidesEditor.svelte') then { default: SlidesEditor }}
        <SlidesEditor dirName={documentFolder} />
      {/await}
    {:else if documentFolderKind === 'form'}
      {#await import('../Forms/FormDocument.svelte') then { default: FormDocument }}
        <FormDocument dirName={documentFolder} />
      {/await}
    {:else}
      {#await loadDocumentEditor() then { default: YjsDocumentEditor }}
        <YjsDocumentEditor dirName={documentFolder} />
      {:catch}
        <div class="flex-1 flex-center flex-col gap-3 text-text-2" role="status">
          <p>The document editor could not load. Check your connection.</p>
          <button class="btn-ghost" onclick={() => window.location.reload()}>Reload</button>
        </div>
      {/await}
    {/if}
  {/key}
{:else if urlFileName && lockedOut}
  <div class="flex-1 flex items-center justify-center bg-surface-0">
    <ProtectedTreeNotice visibility={currentTree?.visibility} linkKey={route.params.get('k')} />
  </div>
{:else if urlFileName && (isEditing || entryFromStore)}
  <!-- File views and their viewers (code, media, archives) load when a file is opened. -->
  {#await import('./ViewerFileView.svelte') then { default: ViewerFileView }}
    <ViewerFileView
      entry={entryFromStore}
      {urlFileName}
      {isEditing}
      routePath={route.path}
      routeNpub={route.npub}
      routeTreeName={route.treeName}
      routeIsPermalink={route.isPermalink}
      linkKey={route.params.get('k')}
      {backUrl}
      {viewedNpub}
      {targetNpub}
      currentTreeVisibility={currentTree?.visibility}
      {rootCid}
      {canEdit}
      {permalinkUrl}
      {latestVersionUrl}
      {openSiteHref}
      filesCount={filesOnly.length}
      {prevFile}
      {nextFile}
    />
  {/await}
{:else if urlFileName}
  <div class="flex-1 flex items-center justify-center bg-surface-0 text-muted">
    {#if resolvingPath || entriesLoading}
      <span class="i-lucide-loader-2 animate-spin text-text-3" aria-label="Loading file"></span>
    {:else}
      <span>File not found</span>
    {/if}
  </div>
{:else if hasTreeContext && !resolvingPath}
  <!-- Directory view - show DirectoryActions -->
  <div class="flex-1 flex flex-col min-h-0 bg-surface-0">
    <DirectoryActions />
  </div>
{:else if resolvingPath}
  <!-- Resolving path - show empty placeholder to avoid flash of wrong content -->
  <div class="flex-1 flex items-center justify-center bg-surface-0">
  </div>
{:else}
  <!-- No content view -->
  <div class="flex-1 flex items-center justify-center bg-surface-0 text-muted">
    <span>Select a file to view</span>
  </div>
{/if}
