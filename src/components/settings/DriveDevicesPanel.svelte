<script lang="ts">
  /**
   * Account devices with live connection, sync, and offline-copy status,
   * matching native Iris Drive's Devices view while keeping management actions
   * (Make admin, Remove admin, Remove device) right on each row.
   */
  import { onMount } from 'svelte';
  import { userSettingsKeyLabel, type UserSettingsKey } from '@iris/svelte-ui/userSettings';
  import { appStore, formatBytes } from '../../store';
  import { deviceStorage, followDeviceStorage } from '../../lib/deviceStorage';
  import {
    OWN_SYNC_LABEL,
    ownDriveSyncStatus,
    retryOwnDriveSync,
    type OwnDriveSyncPhase,
  } from '../../lib/driveSyncStatus';
  import {
    ageLabel,
    appIcon,
    connectedDeviceSummary,
    CONNECTION_DETAIL,
    CONNECTION_LABEL,
    deviceConnection,
    driveSize,
    folderLines,
    holdingLabel,
    holdsAll,
    spaceLabel,
    syncState,
    SYNC_DETAIL,
    SYNC_LABEL,
    type DeviceConnectionKind,
    type DeviceRow,
    type SyncState,
  } from '../../lib/deviceStorageView';

  interface Props {
    keys?: UserSettingsKey[];
    canManage?: boolean;
    actionBusyKey?: string;
    onGrantAdmin?: (key: UserSettingsKey) => void | Promise<void>;
    onRevokeAdmin?: (key: UserSettingsKey) => void | Promise<void>;
    onRemoveKey?: (key: UserSettingsKey) => void | Promise<void>;
    class?: string;
  }

  let {
    keys = [],
    canManage = false,
    actionBusyKey = '',
    onGrantAdmin = undefined,
    onRevokeAdmin = undefined,
    onRemoveKey = undefined,
    class: className = '',
  }: Props = $props();

  let open = $state<Record<string, boolean>>({});
  let now = $state(Date.now());
  let retryingSync = $state(false);

  const SYNC_TONE: Record<SyncState, string> = {
    'in-sync': 'text-success',
    behind: 'text-warning',
    ahead: 'text-text-2',
    apart: 'text-warning',
  };
  const OWN_SYNC_TONE: Record<OwnDriveSyncPhase, string> = {
    'up-to-date': 'text-success',
    syncing: 'text-accent',
    pending: 'text-warning',
    error: 'text-danger',
  };

  let sortedKeys = $derived(
    [...keys].sort((left, right) => Number(Boolean(right.current)) - Number(Boolean(left.current))
      || userSettingsKeyLabel(left).localeCompare(userSettingsKeyLabel(right))
      || left.pubkey.localeCompare(right.pubkey)),
  );

  let held = $derived($deviceStorage);
  let ownSync = $derived($ownDriveSyncStatus.profileId === held.profile ? $ownDriveSyncStatus : null);
  let ownPhase = $derived<OwnDriveSyncPhase>(ownSync?.phase ?? 'up-to-date');
  let ownDetail = $derived(ownSync?.detail ?? 'All changes on this device have been sent');
  let pendingLocalWrite = $derived(ownPhase !== 'up-to-date');

  let deviceKeys = $derived(sortedKeys.map((key) => key.pubkey));
  let storageRows = $derived<DeviceRow[]>(sortedKeys.map((key) => ({
    pubkey: key.pubkey,
    name: userSettingsKeyLabel(key),
    current: Boolean(key.current),
    report: held.reports[key.pubkey] ?? null,
  })));
  let drive = $derived(driveSize(storageRows));
  let scale = $derived(Math.max(1, drive?.file_bytes ?? 0, ...storageRows.map((row) => row.report?.file_bytes ?? 0)));

  let connectionByKey = $derived(new Map<string, DeviceConnectionKind>(
    sortedKeys.map((key) => [key.pubkey, deviceConnection(key.pubkey, $appStore.peers)]),
  ));
  let summary = $derived(connectedDeviceSummary(sortedKeys.map((key) => ({
    current: Boolean(key.current),
    connected: connectionByKey.get(key.pubkey) !== 'offline',
  }))));

  const width = (bytes: number, of: number) => `${Math.min(100, (bytes / Math.max(1, of)) * 100)}%`;

  function keyBusy(key: UserSettingsKey, action?: string): boolean {
    if (!actionBusyKey) return false;
    if (actionBusyKey.endsWith(`:${key.pubkey}`)) return true;
    return action ? actionBusyKey === `${action}:${key.pubkey}` : false;
  }

  async function retrySync(): Promise<void> {
    if (retryingSync) return;
    retryingSync = true;
    try {
      await retryOwnDriveSync();
    } finally {
      retryingSync = false;
    }
  }

  onMount(() => {
    const stopFollowing = followDeviceStorage();
    const tick = setInterval(() => { now = Date.now(); }, 30_000);
    return () => {
      clearInterval(tick);
      stopFollowing();
    };
  });
</script>

<div class={`user-settings ${className}`.trim()} data-testid="user-settings-panel">
  <section class="rounded-lg bg-surface-2 p-3.5 space-y-3" data-testid="user-settings-devices">
    {#if summary}
      <div class="flex items-center justify-between gap-2 text-xs text-text-3" data-testid="user-devices-summary">
        <span>{summary}</span>
        <a href="#/settings/storage" class="rounded-md px-2 py-1 text-xs font-medium text-text-2 no-underline transition-colors hover:bg-surface-3/60 hover:text-text-1">Storage details</a>
      </div>
    {/if}

    <div class="space-y-2" data-testid="user-settings-keys">
      {#each sortedKeys as key (key.pubkey)}
        {@const isAdmin = Boolean(key.capabilities?.can_admin_profile)}
        {@const report = held.reports[key.pubkey] ?? null}
        {@const conn = key.current ? 'direct' : (connectionByKey.get(key.pubkey) ?? 'offline')}
        {@const isOnline = Boolean(key.current) || conn !== 'offline'}
        {@const sync = key.current ? null : syncState(key.pubkey, report, held.versions, deviceKeys, { pendingLocalWrite })}
        {@const isOpen = Boolean(open[key.pubkey])}
        <div class="rounded-lg border border-surface-3 bg-surface-1 overflow-hidden" data-testid="user-key-row">
          <div class="flex flex-col gap-2 p-2.5 sm:flex-row sm:items-center sm:gap-3">
            <div class="flex min-w-0 flex-1 items-start gap-2.5">
              <span
                class="mt-1.5 h-2 w-2 shrink-0 rounded-full {isOnline ? 'bg-success' : 'bg-text-3 opacity-50'}"
                aria-label={isOnline ? 'Connected' : 'Not connected'}
                title={key.current ? ownDetail : CONNECTION_DETAIL[conn]}
                data-device-status={isOnline ? 'online' : 'offline'}
                data-testid="user-key-status"
              ></span>
              <span
                class="{appIcon(report?.app ?? (key.current ? 'web' : ''))} mt-0.5 shrink-0 text-base text-text-3"
                aria-hidden="true"
              ></span>
              <div class="min-w-0 flex-1 space-y-0.5">
                <div class="flex min-w-0 flex-wrap items-center gap-1.5">
                  <strong class="min-w-0 truncate text-sm font-semibold text-text-1">{userSettingsKeyLabel(key)}</strong>
                  {#if isAdmin}
                    <span class="badge admin">Admin</span>
                  {/if}
                </div>
                <div class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-text-3">
                  {#if key.current}
                    <span
                      class={OWN_SYNC_TONE[ownPhase]}
                      data-testid="user-key-sync"
                      title={ownDetail}
                    >{OWN_SYNC_LABEL[ownPhase]}</span>
                  {:else}
                    <span
                      data-testid="user-key-connection"
                      title={CONNECTION_DETAIL[conn]}
                    >{CONNECTION_LABEL[conn]}</span>
                    {#if sync}
                      <span aria-hidden="true">·</span>
                      <span
                        class={SYNC_TONE[sync]}
                        data-testid="user-key-sync"
                        title={SYNC_DETAIL[sync]}
                      >{SYNC_LABEL[sync]}</span>
                    {/if}
                  {/if}
                  {#if report}
                    <span aria-hidden="true">·</span>
                    <span
                      class={holdsAll(report) && report.files > 0 ? 'text-success' : 'text-text-3'}
                      data-testid="user-key-holding"
                    >{holdingLabel(report)}</span>
                  {/if}
                </div>
              </div>
            </div>

            <div class="flex flex-wrap items-center gap-1.5 sm:shrink-0">
              {#if key.current && (ownPhase === 'pending' || ownPhase === 'error')}
                <button
                  type="button"
                  class="action-button"
                  onclick={retrySync}
                  disabled={retryingSync}
                  data-testid="user-retry-sync"
                >
                  <span>{retryingSync ? 'Retrying…' : 'Retry'}</span>
                </button>
              {/if}

              {#if canManage}
                {#if isAdmin && onRevokeAdmin}
                  <button
                    type="button"
                    class="action-button"
                    onclick={() => onRevokeAdmin?.(key)}
                    disabled={keyBusy(key, 'revoke-admin')}
                    data-testid="user-revoke-admin"
                  >
                    <span>Remove admin</span>
                  </button>
                {:else if !isAdmin && onGrantAdmin}
                  <button
                    type="button"
                    class="action-button"
                    onclick={() => onGrantAdmin?.(key)}
                    disabled={keyBusy(key, 'grant-admin')}
                    data-testid="user-grant-admin"
                  >
                    <span>Make admin</span>
                  </button>
                {/if}

                {#if !key.current && onRemoveKey}
                  <button
                    type="button"
                    class="action-button danger-button"
                    aria-label="Remove device"
                    title="Remove device"
                    onclick={() => onRemoveKey?.(key)}
                    disabled={keyBusy(key, 'remove')}
                    data-testid="user-remove-key"
                  >
                    <span class="i-lucide-trash-2" aria-hidden="true"></span>
                  </button>
                {/if}
              {/if}

              {#if report}
                <button
                  type="button"
                  class="expand-button"
                  aria-label={isOpen ? 'Hide device details' : 'Show device details'}
                  aria-expanded={isOpen}
                  onclick={() => { open = { ...open, [key.pubkey]: !isOpen }; }}
                  data-testid="user-key-expand"
                >
                  <span class="i-lucide-chevron-down text-base text-text-3 transition-transform {isOpen ? 'rotate-180' : ''}" aria-hidden="true"></span>
                </button>
              {/if}
            </div>
          </div>

          {#if report && isOpen}
            <div class="border-t border-surface-3/70 px-3 pb-3 pt-2.5 pl-10 space-y-2.5" data-testid="user-key-details">
              <div class="h-1.5 rounded-full bg-surface-3 overflow-hidden" aria-hidden="true">
                <div class="h-full bg-accent" style="width: {width(report.held_bytes, scale)}"></div>
              </div>
              <div class="flex flex-wrap gap-x-3 gap-y-1 text-xs text-text-3">
                <span>{formatBytes(report.held_bytes)} of {formatBytes(report.file_bytes)} offline</span>
                {#if !key.current}
                  <span title="Everything Drive keeps on that device, and the most it may keep">{spaceLabel(report, formatBytes)}</span>
                {/if}
                <span>{ageLabel(key.current ? report.measured_at : held.heard[key.pubkey] ?? report.measured_at, now)}</span>
              </div>
              <ul class="list-none space-y-2">
                {#each folderLines(report) as line, index (index)}
                  <li style="padding-left: {line.depth * 0.75}rem">
                    <div class="flex items-baseline justify-between gap-3 text-xs">
                      <span class="min-w-0 truncate text-text-1">{line.label}</span>
                      <span class="shrink-0 text-text-3">
                        {line.held >= line.bytes ? `All ${formatBytes(line.bytes)}` : `${formatBytes(line.held)} of ${formatBytes(line.bytes)}`}
                      </span>
                    </div>
                    <div class="mt-1 h-1 rounded-full bg-surface-3 overflow-hidden" role="presentation">
                      <div class="h-full bg-accent" style="width: {width(line.held, line.bytes)}"></div>
                    </div>
                  </li>
                {:else}
                  <li class="text-xs text-text-3">No files yet</li>
                {/each}
                {#if report.unread_folders}
                  <li class="text-xs text-text-3">Some folders could not be read when it measured.</li>
                {/if}
              </ul>
            </div>
          {/if}
        </div>
      {:else}
        <p class="text-xs text-text-3">No devices found.</p>
      {/each}
    </div>
  </section>
</div>

<style>
  .badge {
    display: inline-flex;
    min-height: 20px;
    align-items: center;
    border-radius: 999px;
    font-size: 0.7rem;
    font-weight: 700;
    padding: 0 8px;
  }

  .badge.admin {
    background: color-mix(in srgb, var(--user-settings-accent, #28a745) 16%, transparent);
    color: var(--user-settings-accent, #28a745);
  }

  .action-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 32px;
    border: 1px solid var(--user-settings-border, rgb(var(--surface-3)));
    border-radius: 8px;
    background: var(--user-settings-button, rgb(var(--surface-2)));
    color: var(--user-settings-text, rgb(var(--text-1)));
    font: inherit;
    font-size: 0.8rem;
    font-weight: 600;
    padding: 0 10px;
    cursor: pointer;
  }

  .danger-button {
    color: var(--user-settings-danger, #ff4d4f);
  }

  .expand-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border-radius: 8px;
    background: transparent;
    cursor: pointer;
  }

  .expand-button:hover {
    background: rgb(var(--surface-2));
  }

  button:disabled {
    cursor: default;
    opacity: 0.62;
  }
</style>
