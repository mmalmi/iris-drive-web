<script lang="ts">
  /**
   * Where the Drive is kept besides this device, and how each place stands at
   * a glance, below this device's own space on the Storage page. Backups go
   * on in the background while the page is left.
   */
  import FileServerActivity from './FileServerActivity.svelte';
  import { appStore, formatBytes } from '../../store';
  import {
    DEFAULT_NETWORK_SETTINGS,
    isTestMode,
    settingsStore,
    type BlossomServerConfig,
  } from '../../stores/settings';
  import {
    formatBlossomFailureSummary,
    formatBlossomHostLabel,
    getBlossomServerHealth,
    getPublishableWriteBlossomUrls,
    normalizeBlossomServerUrl,
    partitionDiscoveredBlossomServers,
    type BlossomServerUsage,
  } from '@iris/svelte-ui/blossomServersSettings';
  import { buildBlossomUsageMap } from '../../lib/blossomDiagnostics';
  import { publishWriteBlossomServers, removeDiscoveredBlossomServer } from '../../lib/blossomList';
  import {
    addFolder,
    addServer,
    backUpNow,
    backupPlaces,
    backups,
    backupsRunHere,
    canBackUpToFolder,
    checkNow,
    removePlace,
    startBackups,
    type BackupPlace,
  } from '../../lib/backup/backups';
  import { backupStatus, normalizeServerUrl, serverName, type BackupTone } from '../../lib/backup/backupStatus';
  import { getEmbeddedDaemonBlossomServer } from '../../lib/runtimeNetwork';
  import { getCurrentNostrIdentitySession, nostrStore } from '../../nostr';
  import { projectNostrIdentityRoster } from '../../drive/protocol';
  import { activeRecoveryPhraseFacets } from '../../drive/recoveryPhrase';
  import { DRIVE_APP_DOWNLOAD_URL } from '../../lib/appBrand';

  const runsHere = backupsRunHere();
  const folders = canBackUpToFolder();
  const deviceServer = getEmbeddedDaemonBlossomServer();
  const TONE: Record<BackupTone, string> = {
    ok: 'text-success',
    busy: 'text-accent',
    idle: 'text-text-2',
    problem: 'text-danger',
  };

  let view = $derived($backups);
  let configuredServers = $derived($settingsStore.network.blossomServers);
  let discoverOwnServers = $derived($settingsStore.network.discoverOwnBlossomServers !== false);
  let ownBlossomServers = $derived($appStore.ownBlossomServers);
  let places = $derived(backupPlaces(configuredServers, view.records));
  let serverBackups = $derived(new Map(places.filter((place) => place.url).map((place) => [place.url, place])));
  let folderBackups = $derived(places.filter((place) => place.kind === 'folder'));
  let usageByUrl = $derived(
    buildBlossomUsageMap($appStore.blossomBandwidth.servers, $appStore.blossomServerDiagnostics),
  );
  let editingServers = $state(false);
  let saveNewServer = $state(false);
  let publishingServerList = $state(false);
  let removingDiscoveredUrl = $state<string | null>(null);
  let publishStatus = $state<{ ok: boolean; message: string } | null>(null);
  let serverConfigs = $derived.by(() => {
    const byUrl = new Map<string, BlossomServerConfig>();
    for (const server of configuredServers) {
      const url = settingsUrl(server.url);
      if (url === deviceServer?.url) continue;
      const existing = byUrl.get(url);
      byUrl.set(url, { url, read: server.read || !!existing?.read, write: server.write || !!existing?.write });
    }
    return [...byUrl.values()];
  });
  let discoveredPartition = $derived(
    partitionDiscoveredBlossomServers(serverConfigs, ownBlossomServers, {
      allowLoopbackHttp: isTestMode,
    }),
  );
  let publishableUrls = $derived(
    getPublishableWriteBlossomUrls(serverConfigs, { allowLoopbackHttp: isTestMode }),
  );
  let canPublishServerList = $derived(Boolean($nostrStore.isLoggedIn && $nostrStore.pubkey));
  let shownServers = $derived(editingServers ? serverConfigs : serverConfigs.filter((server) => serverBackups.has(server.url)));
  let now = $state(Date.now());
  let draft = $state('');
  let draftError = $state('');
  // True with a recovery phrase, null without one, undefined when signed out.
  let recoveryPhrase = $derived.by((): true | null | undefined => {
    void $nostrStore;
    const session = getCurrentNostrIdentitySession();
    if (!session || session.status !== 'active') return undefined;
    const projection = projectNostrIdentityRoster(session.profileId, session.rosterOps);
    return activeRecoveryPhraseFacets(projection).length > 0 ? true : null;
  });

  $effect(() => {
    startBackups();
    const tick = setInterval(() => { now = Date.now(); }, 30_000);
    return () => clearInterval(tick);
  });

  $effect(() => {
    void $nostrStore.pubkey;
    publishStatus = null;
  });

  function settingsUrl(url: string): string {
    return normalizeServerUrl(url) ?? url;
  }

  function lookupUsage(url: string): BlossomServerUsage | undefined {
    const norm = normalizeBlossomServerUrl(url) ?? settingsUrl(url);
    return usageByUrl.get(norm);
  }

  function isMatchedInProfile(url: string): boolean {
    const norm = normalizeBlossomServerUrl(url) ?? settingsUrl(url);
    return discoveredPartition.matchedConfiguredUrls.has(norm);
  }

  function usageSummary(usage: BlossomServerUsage | undefined): string {
    if (!usage) return '';
    const sent = usage.bytesSent ?? 0;
    const recv = usage.bytesReceived ?? 0;
    if (sent <= 0 && recv <= 0) return '';
    return `↑ ${formatBytes(sent)} · ↓ ${formatBytes(recv)}`;
  }

  function setDiscoverOwnServers(enabled: boolean): void {
    settingsStore.setNetworkSettings({ discoverOwnBlossomServers: enabled });
  }

  async function handlePublishServerList(): Promise<void> {
    const pubkey = $nostrStore.pubkey;
    if (!pubkey || publishingServerList || publishableUrls.length === 0) return;
    publishingServerList = true;
    publishStatus = null;
    try {
      const result = await publishWriteBlossomServers({
        pubkey,
        writeUrls: publishableUrls,
        cachedOwnServers: ownBlossomServers,
        allowLoopbackHttp: isTestMode,
      });
      const count = result.servers.length;
      const kept = result.preservedExistingCount ?? 0;
      const suffix = kept > 0 ? ` (kept ${kept} existing)` : '';
      publishStatus = {
        ok: true,
        message: `Published ${count} file ${count === 1 ? 'server' : 'servers'} to your profile${suffix}.`,
      };
    } catch (err) {
      publishStatus = {
        ok: false,
        message: err instanceof Error ? err.message : 'Failed to publish file server list.',
      };
    } finally {
      publishingServerList = false;
    }
  }

  async function handleRemoveDiscovered(url: string): Promise<void> {
    const pubkey = $nostrStore.pubkey;
    if (!pubkey || removingDiscoveredUrl) return;
    removingDiscoveredUrl = url;
    publishStatus = null;
    try {
      await removeDiscoveredBlossomServer({
        pubkey,
        urlToRemove: url,
        cachedOwnServers: ownBlossomServers,
        allowLoopbackHttp: isTestMode,
      });
      publishStatus = {
        ok: true,
        message: `Removed ${formatBlossomHostLabel(url)} from your profile's file server list.`,
      };
    } catch (err) {
      publishStatus = {
        ok: false,
        message: err instanceof Error ? err.message : 'Failed to update your profile file server list.',
      };
    } finally {
      removingDiscoveredUrl = null;
    }
  }

  function add(event: SubmitEvent): void {
    event.preventDefault();
    draftError = addServer(draft, !editingServers || saveNewServer) ?? '';
    if (!draftError) {
      draft = '';
      saveNewServer = false;
    }
  }

  function setServerPermission(url: string, key: 'read' | 'write', enabled: boolean) {
    settingsStore.setNetworkSettings({
      blossomServers: configuredServers.map((server) => settingsUrl(server.url) === url ? { ...server, [key]: enabled } : server),
    });
    if (key === 'write' && enabled && runsHere) {
      const place = serverBackups.get(url);
      if (place) void backUpNow(place.id);
    }
  }

  function removeServer(url: string, place: BackupPlace | undefined) {
    if (place) {
      void removePlace(place.id, { removeServer: true });
      return;
    }
    settingsStore.setNetworkSettings({
      blossomServers: configuredServers.filter((server) => settingsUrl(server.url) !== url),
    });
  }

  function resetServers() {
    settingsStore.setNetworkSettings({ blossomServers: DEFAULT_NETWORK_SETTINGS.blossomServers });
    editingServers = false;
  }
</script>

{#snippet backupDetails(place: BackupPlace)}
  {@const record = view.records[place.id]}
  {@const live = view.live[place.id]}
  {@const status = backupStatus(record, view.root, live, now, place.kind)}
  <div class="text-sm {TONE[status.tone]}" data-testid="backup-status">{status.label}</div>
  <div class="min-h-4 text-xs text-text-3" data-testid="backup-detail">{status.detail}</div>
  <div class="min-h-4 text-xs text-text-3">
    {#if record?.backedUp}
      Last backup sent {record.backedUp.sent} new {record.backedUp.sent === 1 ? 'part' : 'parts'} ({formatBytes(record.backedUp.bytesSent)})
    {/if}
  </div>
{/snippet}

{#snippet backupActions(place: BackupPlace, lastServer = false)}
  <button class="btn-ghost text-sm" disabled={!!view.live[place.id]} onclick={() => backUpNow(place.id)}>Back up now</button>
  <button class="btn-ghost text-sm" disabled={!!view.live[place.id]} onclick={() => checkNow(place.id)}>Check</button>
  <button
    class="btn-ghost text-sm text-danger"
    disabled={lastServer}
    title={lastServer ? 'Your Drive needs one file server to reach your other devices' : undefined}
    onclick={() => removePlace(place.id)}
  >Remove</button>
{/snippet}

<div class="space-y-6" data-testid="backup-settings">
  <section>
    <div class="mb-1 flex items-center justify-between gap-2">
      <h3 class="text-xs font-medium text-muted uppercase tracking-wide">Backups</h3>
      <button
        class="btn-ghost text-xs"
        aria-expanded={editingServers}
        onclick={() => { editingServers = !editingServers; saveNewServer = false; }}
      >
        {editingServers ? 'Done' : 'Manage file servers'}
      </button>
    </div>
    <p class="text-sm text-text-2 mb-3">
      {#if editingServers}
        <strong>Read files</strong> lets Drive open your files and files shared with you. <strong>Save backups</strong> keeps an encrypted copy of your Drive on the server.
      {:else}
        Sign in with this profile to open these encrypted copies of your Drive.
      {/if}
    </p>
    {#if !runsHere}
      <p class="mb-3 rounded bg-surface-2 p-3 text-sm text-text-2">Backups for this app are set up in its Backups tab.</p>
    {/if}

    <ul class="list-none divide-y divide-surface-3 rounded bg-surface-2" aria-label="Backups">
      {#if editingServers && deviceServer}
        {@const usage = lookupUsage(deviceServer.url)}
        {@const failureText = formatBlossomFailureSummary(usage)}
        <li class="flex items-start gap-3 p-3" aria-label={serverName(deviceServer.url)}>
          <span class="i-lucide-server mt-0.5 shrink-0 text-lg text-text-3"></span>
          <div class="min-w-0 flex-1">
            <div class="truncate text-sm font-medium text-text-1">{serverName(deviceServer.url)}</div>
            <div class="text-xs text-text-3">File server in the Iris app on this device</div>
            <div class="text-xs text-text-3">↑ {formatBytes(usage?.bytesSent ?? 0)} · ↓ {formatBytes(usage?.bytesReceived ?? 0)}</div>
            {#if failureText}
              <div class="mt-0.5 text-xs text-danger" role="status" data-testid="settings-blossom-server-error">{failureText}</div>
            {/if}
          </div>
        </li>
      {/if}
      {#each shownServers as server (server.url)}
        {@const place = serverBackups.get(server.url)}
        {@const name = serverName(server.url)}
        {@const usage = lookupUsage(server.url)}
        {@const failureText = formatBlossomFailureSummary(usage)}
        {@const inProfile = isMatchedInProfile(server.url)}
        {@const lastServer = !!place && serverBackups.size === 1 && runsHere}
        <li class="p-3" data-testid={place ? 'backup-place' : undefined} aria-label={name}>
          <div class="flex items-start gap-3">
            <span class="i-lucide-server mt-0.5 shrink-0 text-lg text-text-3"></span>
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-baseline gap-x-2">
                <span class="min-w-0 truncate text-sm font-medium text-text-1">{name}</span>
                <span class="text-xs text-text-3">File server</span>
                {#if inProfile}
                  <span
                    class="rounded-full bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium text-accent"
                    data-testid="settings-blossom-nostr-badge"
                    title="Listed in your profile's public file server list"
                  >Profile</span>
                {/if}
              </div>
              {#if place}
                {@render backupDetails(place)}
              {/if}
              {#if editingServers}
                <div class="text-xs text-text-3">↑ {formatBytes(usage?.bytesSent ?? 0)} · ↓ {formatBytes(usage?.bytesReceived ?? 0)}</div>
              {/if}
              {#if failureText}
                <div class="mt-0.5 text-xs text-danger" role="status" data-testid="settings-blossom-server-error">{failureText}</div>
              {/if}
            </div>
          </div>
          {#if editingServers || (place && runsHere)}
            <div class="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 pl-8">
              {#if editingServers}
                <label class="flex items-center gap-1 text-sm text-text-2">
                  <input type="checkbox" class="accent-accent" checked={server.read} onchange={(event) => setServerPermission(server.url, 'read', event.currentTarget.checked)} />
                  Read files
                </label>
                <label class="flex items-center gap-1 text-sm text-text-2">
                  <input
                    type="checkbox"
                    class="accent-accent"
                    checked={server.write}
                    disabled={!!(place && view.live[place.id])}
                    onchange={(event) => setServerPermission(server.url, 'write', event.currentTarget.checked)}
                  />
                  Save backups
                </label>
                <button
                  class="btn-ghost text-sm text-danger"
                  disabled={lastServer}
                  title={lastServer ? 'Your Drive needs one file server to reach your other devices' : undefined}
                  onclick={() => removeServer(server.url, place)}
                >Remove</button>
              {:else if place}
                {@render backupActions(place, lastServer)}
              {/if}
            </div>
          {/if}
        </li>
      {/each}
      {#each folderBackups as place (place.id)}
        <li class="p-3" data-testid="backup-place" aria-label={place.name}>
          <div class="flex items-start gap-3">
            <span class="i-lucide-folder mt-0.5 shrink-0 text-lg text-text-3"></span>
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-baseline gap-x-2">
                <span class="min-w-0 truncate text-sm font-medium text-text-1">{place.name}</span>
                <span class="text-xs text-text-3">Folder on this computer</span>
              </div>
              {@render backupDetails(place)}
            </div>
          </div>
          {#if runsHere}
            <div class="mt-2 flex flex-wrap gap-1 pl-8">
              {@render backupActions(place)}
            </div>
          {/if}
        </li>
      {/each}
      {#if !shownServers.length && !folderBackups.length && !(editingServers && deviceServer)}
        <li class="p-3 text-sm text-text-3">{editingServers ? 'No file servers configured' : 'No backups yet'}</li>
      {/if}
    </ul>

    {#if runsHere || editingServers}
      <form class="mt-3 space-y-2" novalidate onsubmit={add}>
        <div class="flex gap-2">
          <input
            class="input min-w-0 flex-1 text-sm"
            type="url"
            inputmode="url"
            placeholder="https://files.example.com"
            aria-label="File server address"
            bind:value={draft}
            oninput={() => (draftError = '')}
          />
          <button class="btn-primary shrink-0 text-sm" type="submit" disabled={!draft.trim()}>
            {editingServers ? 'Add file server' : 'Add backup server'}
          </button>
        </div>
        {#if editingServers}
          <label class="flex items-center gap-2 text-sm text-text-2">
            <input type="checkbox" class="accent-accent" bind:checked={saveNewServer} />
            Save a backup on this server
          </label>
        {/if}
      </form>
      {#if draftError}
        <p class="mt-1 text-xs text-danger" role="alert">{draftError}</p>
      {/if}
    {/if}
    {#if folders}
      <button class="btn-ghost mt-2 flex items-center gap-2 text-sm" onclick={addFolder}>
        <span class="i-lucide-folder-plus"></span>
        Back up to a folder on this computer
      </button>
    {/if}
    {#if editingServers || discoveredPartition.uniqueDiscovered.length > 0}
      <div class="mt-3 rounded bg-surface-2 p-3 space-y-2.5" data-testid="settings-blossom-discovered-section">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-1.5">
            <span class="text-xs font-medium uppercase tracking-wide text-text-3">Discovered from your profile</span>
            {#if discoveredPartition.uniqueDiscovered.length > 0}
              <span
                class="rounded-full bg-surface-3 px-1.5 py-0.5 text-[11px] font-medium text-text-2"
                data-testid="settings-blossom-discovered-count"
              >
                {discoveredPartition.uniqueDiscovered.length}
              </span>
            {/if}
          </div>
          <label class="flex cursor-pointer select-none items-center gap-1.5 text-xs text-text-2">
            <input
              type="checkbox"
              class="accent-accent"
              data-testid="settings-blossom-discover-toggle"
              checked={discoverOwnServers}
              onchange={(event) => setDiscoverOwnServers(event.currentTarget.checked)}
            />
            <span>Use for writes</span>
          </label>
        </div>

        {#if discoveredPartition.uniqueDiscovered.length > 0}
          <ul
            class="list-none divide-y divide-surface-3 -mx-3 border-t border-surface-3"
            class:opacity-60={!discoverOwnServers}
            aria-label="Discovered file servers"
          >
            {#each discoveredPartition.uniqueDiscovered as url (url)}
              {@const usage = lookupUsage(url)}
              {@const health = discoverOwnServers ? getBlossomServerHealth(usage) : 'idle'}
              {@const failureText = formatBlossomFailureSummary(usage)}
              {@const bytesText = usageSummary(usage)}
              <li
                class="flex items-start gap-2.5 px-3 py-2.5"
                data-testid="settings-blossom-discovered-row"
                data-server-url={url}
                aria-label={formatBlossomHostLabel(url)}
              >
                <span
                  class="mt-1.5 h-2 w-2 shrink-0 rounded-full {health === 'ok' ? 'bg-success' : health === 'error' ? 'bg-danger' : 'bg-text-3/50'}"
                  aria-hidden="true"
                ></span>
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-baseline gap-x-2">
                    <span class="min-w-0 truncate text-sm font-medium text-text-1" title={url}>{formatBlossomHostLabel(url)}</span>
                    <span class="text-xs text-text-3">Discovered</span>
                  </div>
                  <div class="flex flex-wrap items-center gap-x-2 text-xs text-text-3">
                    <span>{discoverOwnServers ? 'Read · Write' : 'Paused'}</span>
                    {#if bytesText}
                      <span class="font-mono">{bytesText}</span>
                    {/if}
                  </div>
                  {#if failureText}
                    <p class="mt-0.5 text-xs text-danger" role="status" data-testid="settings-blossom-server-error">{failureText}</p>
                  {/if}
                </div>
                {#if canPublishServerList}
                  <button
                    type="button"
                    class="btn-ghost shrink-0 text-xs text-danger"
                    data-testid="settings-blossom-discovered-remove"
                    disabled={removingDiscoveredUrl !== null}
                    aria-label={`Remove ${formatBlossomHostLabel(url)} from your profile file server list`}
                    title="Remove from your profile's published file server list"
                    onclick={() => void handleRemoveDiscovered(url)}
                  >
                    {removingDiscoveredUrl === url ? 'Removing…' : 'Remove'}
                  </button>
                {/if}
              </li>
            {/each}
          </ul>
        {:else}
          <p class="text-xs text-text-3" data-testid="settings-blossom-discovered-empty">
            {#if !discoverOwnServers}
              Automatic discovery from your profile is off. Uploads use only the servers listed above.
            {:else if discoveredPartition.matchedConfiguredUrls.size > 0}
              All file servers from your profile are already listed above.
            {:else}
              No extra file servers found on your profile yet.
            {/if}
          </p>
        {/if}

        {#if editingServers && canPublishServerList}
          <div class="flex flex-wrap items-center gap-2 border-t border-surface-3 pt-2.5">
            <button
              type="button"
              class="btn-ghost text-xs"
              data-testid="publish-blossom-list-button"
              disabled={publishingServerList || publishableUrls.length === 0}
              title="Publish your public HTTPS write servers to your profile, preserving existing servers"
              onclick={() => void handlePublishServerList()}
            >
              {publishingServerList ? 'Publishing…' : 'Publish write servers to profile'}
            </button>
          </div>
        {/if}
        {#if publishStatus}
          <p
            class="text-xs {publishStatus.ok ? 'text-success' : 'text-danger'}"
            role="status"
            data-testid="publish-blossom-list-status"
          >
            {publishStatus.message}
          </p>
        {/if}
      </div>
    {/if}

    {#if editingServers}
      <button class="btn-ghost mt-2 text-xs text-text-3" onclick={resetServers} disabled={Object.keys(view.live).length > 0}>
        Reset file servers to defaults
      </button>
      <FileServerActivity />
    {/if}
  </section>

  <section>
    <h3 class="text-xs font-medium text-muted uppercase tracking-wide mb-1">Friends</h3>
    <p class="text-sm text-text-2">
      {#if runsHere}
        You and a friend can keep backups for each other with the
        <a class="text-accent underline" href={DRIVE_APP_DOWNLOAD_URL} target="_blank" rel="noreferrer">Iris Drive app</a>.
      {:else}
        Open the Backups tab to set up backups with a friend.
      {/if}
    </p>
  </section>

  <section>
    <h3 class="text-xs font-medium text-muted uppercase tracking-wide mb-1">If you lose all your devices</h3>
    <div class="space-y-2 rounded bg-surface-2 p-3 text-sm text-text-2" data-testid="backup-restore">
      {#if recoveryPhrase}
        <p class="flex items-start gap-2 text-text-1" data-testid="backup-recovery-phrase">
          <span class="i-lucide-circle-check mt-0.5 shrink-0 text-success"></span>
          <span>Your recovery phrase is set up.</span>
        </p>
      {:else if recoveryPhrase === null}
        <p class="flex items-start gap-2 text-text-1" data-testid="backup-recovery-phrase">
          <span class="i-lucide-circle-alert mt-0.5 shrink-0 text-danger"></span>
          <span>You have no recovery phrase yet. <a href="#/settings/account/recovery" class="text-accent">Create recovery phrase</a></span>
        </p>
      {/if}
      <p>Use your recovery phrase on a new device to restore files backed up to your file servers. Add any custom servers there too.</p>
      {#if folderBackups.length}
        <p>A copy in a folder is encrypted as well; Drive cannot read one back yet.</p>
      {/if}
      <a href="#/users/existing" class="inline-block text-accent">Sign in on another device</a>
    </div>
  </section>
</div>
