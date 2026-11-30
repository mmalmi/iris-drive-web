<script lang="ts">
  import { onMount } from 'svelte';
  import { parseDeviceApprovalBootstrap } from '@iris/identity';
  import UserSettingsPanel from '@iris/svelte-ui/UserSettingsPanel.svelte';
  import type { UserSettingsKey } from '@iris/svelte-ui/userSettings';
  import {
    approveDriveDeviceApprovalBootstrap,
    getCurrentNostrIdentitySession,
    loadDriveDeviceLabels,
    removeDriveProfileAppKeyWithAdmin,
    restoreSession,
    setDriveProfileAppKeyAdmin,
  } from '../../nostr';
  import { projectNostrIdentityRoster, type NostrIdentitySession, type NostrIdentityRosterProjection } from '../../drive/protocol';
  import { appStore } from '../../store';
  import { currentBrowserDeviceLabel, distinctDeviceLabels } from '../../drive/deviceLabels';
  import QRScanner from '../QRScanner.svelte';

  let session = $state<NostrIdentitySession | null>(null);
  let projection = $state<NostrIdentityRosterProjection | null>(null);
  let deviceLabels = $state<Record<string, string>>({});
  let approvalInput = $state('');
  let showApprovalScanner = $state(false);
  let error = $state('');
  let actionBusyKey = $state('');
  let approvalBusy = $state(false);
  let restoring = $state(true);

  let parsedApproval = $derived.by(() => {
    const trimmed = approvalInput.trim();
    return trimmed ? parseDeviceApprovalBootstrap(trimmed) : null;
  });

  let canManage = $derived(Boolean(
    session
      && projection
      && session.status === 'active'
      && projection.active_facets[session.appKeyPubkey]?.capabilities?.can_admin_profile,
  ));

  // The last device that can add and remove others keeps that right: taking it
  // away would leave nobody able to manage the account.
  let adminCount = $derived(projection
    ? Object.values(projection.active_facets).filter((facet) => facet.capabilities?.can_admin_profile).length
    : 0);

  let connectedDevicePubkeys = $derived(new Set(
    $appStore.peers
      .filter((peer) => peer.state === 'connected')
      .map((peer) => peer.pubkey),
  ));

  // Two devices of one kind are told apart: "Chrome on macOS" and "Chrome on macOS (2)".
  // A recovery phrase is not a device: it has its own section.
  let keys = $derived.by((): UserSettingsKey[] => {
    if (!projection) return [];
    const devices = Object.values(projection.active_facets)
      .filter((facet) => !facet.purposes?.includes('recovery_phrase'))
      .map((facet) => ({
        pubkey: facet.pubkey,
        label: deviceLabelForKey(facet.pubkey),
        purposes: facet.purposes,
        capabilities: facet.capabilities,
        addedAt: facet.added_at,
        current: facet.pubkey === session?.appKeyPubkey,
        online: facet.pubkey === session?.appKeyPubkey || connectedDevicePubkeys.has(facet.pubkey),
      }));
    return distinctDeviceLabels(devices).map((key) => {
      if (!key.current || !key.label || key.label.toLowerCase() === 'this device') return key;
      return { ...key, label: `This device · ${key.label}` };
    });
  });

  onMount(() => {
    let cancelled = false;
    void restoreUserSession().finally(() => {
      if (!cancelled) restoring = false;
    });
    return () => {
      cancelled = true;
    };
  });

  function refreshSession(): void {
    session = getCurrentNostrIdentitySession();
    if (!session || session.status !== 'active') {
      projection = null;
      deviceLabels = {};
      return;
    }
    const nextProjection = projectNostrIdentityRoster(session.profileId, session.rosterOps);
    projection = nextProjection;
    void refreshDeviceLabels(session);
  }

  function deviceLabelForKey(pubkey: string): string | undefined {
    const privateLabel = deviceLabels[pubkey]?.trim();
    if (privateLabel) return privateLabel;
    if (pubkey !== session?.appKeyPubkey) return undefined;
    const sessionLabel = session.label?.trim();
    if (sessionLabel) return sessionLabel;
    return currentBrowserDeviceLabel();
  }

  async function refreshDeviceLabels(labelSession: NostrIdentitySession): Promise<void> {
    const profileId = labelSession.profileId;
    const appKeyPubkey = labelSession.appKeyPubkey;
    const isCurrent = () => session?.profileId === profileId && session.appKeyPubkey === appKeyPubkey;
    try {
      // Names this device already holds are shown at once; relays only add to them.
      const stored = await loadDriveDeviceLabels({ refresh: false });
      if (isCurrent()) deviceLabels = stored;
      const labels = await loadDriveDeviceLabels();
      if (isCurrent()) {
        deviceLabels = labels;
        const refreshed = getCurrentNostrIdentitySession();
        if (refreshed?.status === 'active' && refreshed.profileId === profileId) {
          session = refreshed;
          projection = projectNostrIdentityRoster(refreshed.profileId, refreshed.rosterOps);
        }
      }
    } catch (labelError) {
      console.warn('[UserSettings] Could not load encrypted Drive device labels:', labelError);
    }
  }

  async function restoreUserSession(): Promise<void> {
    error = '';
    try {
      if (!getCurrentNostrIdentitySession()) {
        await restoreSession({ autoCreate: false });
      }
    } catch (restoreError) {
      console.warn('[UserSettings] Could not restore Drive user session:', restoreError);
    } finally {
      refreshSession();
    }
  }

  async function runAction(key: string, action: () => Promise<void>): Promise<void> {
    if (actionBusyKey) return;
    actionBusyKey = key;
    error = '';
    try {
      await action();
      refreshSession();
    } catch (actionError) {
      error = actionError instanceof Error ? actionError.message : 'User action failed';
    } finally {
      actionBusyKey = '';
    }
  }

  async function approveApprovalInput(input = approvalInput): Promise<void> {
    if (approvalBusy) return;
    const bootstrap = parseDeviceApprovalBootstrap(input);
    if (!bootstrap) {
      error = 'Scan or paste the code from the new device';
      return;
    }
    approvalBusy = true;
    error = '';
    try {
      await approveDriveDeviceApprovalBootstrap(bootstrap);
      approvalInput = '';
      refreshSession();
    } catch (approvalError) {
      error = approvalError instanceof Error ? approvalError.message : 'Could not approve device';
    } finally {
      approvalBusy = false;
    }
  }

  function handleApprovalScan(result: string): void {
    showApprovalScanner = false;
    approvalInput = result;
    error = parseDeviceApprovalBootstrap(result)
      ? ''
      : 'Scan or paste the code from the new device';
  }

  async function grantAdmin(key: UserSettingsKey): Promise<void> {
    await runAction(`grant-admin:${key.pubkey}`, () => setDriveProfileAppKeyAdmin(key.pubkey, true).then(() => undefined));
  }

  async function revokeAdmin(key: UserSettingsKey): Promise<void> {
    await runAction(`revoke-admin:${key.pubkey}`, () => setDriveProfileAppKeyAdmin(key.pubkey, false).then(() => undefined));
  }

  async function removeKey(key: UserSettingsKey): Promise<void> {
    await runAction(`remove:${key.pubkey}`, () => removeDriveProfileAppKeyWithAdmin(key.pubkey).then(() => undefined));
  }

</script>

<div
  class="user-settings-page space-y-4"
  style="
    --user-settings-surface: rgb(var(--surface-2));
    --user-settings-row: rgb(var(--surface-1));
    --user-settings-border: rgb(var(--surface-3));
    --user-settings-text: rgb(var(--text-1));
    --user-settings-muted: rgb(var(--text-3));
    --user-settings-button: rgb(var(--surface-2));
    --user-settings-icon-bg: rgb(var(--surface-3));
    --user-settings-accent: #28a745;
    --user-settings-success: #28a745;
    --user-settings-danger: #ff4d4f;
  "
>
  {#if restoring}
    <div class="rounded-lg bg-surface-2 p-4" data-testid="user-settings-loading">
      <h3 class="mb-2 text-sm font-semibold text-text-1">Loading devices</h3>
    </div>
  {:else if session && projection}
    {#if canManage}
      <section class="rounded-lg bg-surface-2 p-4 space-y-3" data-testid="device-approval-section">
        <div class="flex items-center justify-between gap-3">
          <h3 class="text-sm font-semibold text-text-1">Add a device</h3>
          <button
            type="button"
            class="btn-ghost flex items-center gap-2 text-sm"
            onclick={() => (showApprovalScanner = true)}
            disabled={approvalBusy}
            data-testid="scan-device-approval"
          >
            <span class="i-lucide-scan-line"></span>
            <span>Scan</span>
          </button>
        </div>
        <p class="text-xs text-text-3">On the new device, open Drive and choose Sign in. Then scan its code or paste its link here.</p>
        <div class="flex flex-col gap-2 sm:flex-row">
          <input
            class="min-w-0 flex-1 rounded-lg border border-surface-3 bg-surface-1 px-3 py-2 text-sm text-text-1 outline-none focus:border-accent"
            type="text"
            value={approvalInput}
            placeholder="Link from the new device"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            disabled={approvalBusy}
            aria-label="Link from the new device"
            data-testid="device-approval-input"
            oninput={(event) => (approvalInput = (event.currentTarget as HTMLInputElement).value)}
          />
          <button
            type="button"
            class="btn-success flex items-center justify-center gap-2 text-sm"
            onclick={() => approveApprovalInput()}
            disabled={approvalBusy || !approvalInput.trim()}
            data-testid="approve-device-request"
          >
            {#if approvalBusy}
              <span class="i-lucide-loader-2 animate-spin"></span>
            {:else}
              <span class="i-lucide-check"></span>
            {/if}
            <span>Approve</span>
          </button>
        </div>
        {#if parsedApproval}
          <p class="text-xs text-text-2" data-testid="device-approval-preview">
            Ready to approve <span class="font-medium text-text-1">{parsedApproval.label?.trim() || 'new device'}</span>
            (<span class="font-mono">{parsedApproval.deviceAppKeyNpub.slice(0, 14)}…</span>). Click Approve to grant access.
          </p>
        {/if}
      </section>
    {/if}

    <UserSettingsPanel
      {keys}
      {canManage}
      showSummary={false}
      showDevicesHeading={false}
      keyBadgeMode="admin"
      {actionBusyKey}
      onGrantAdmin={grantAdmin}
      onRevokeAdmin={adminCount > 1 ? revokeAdmin : undefined}
      onRemoveKey={removeKey}
    />
  {:else}
    <div class="rounded-lg bg-surface-2 p-4" data-testid="user-no-session">
      <h3 class="mb-2 text-sm font-semibold text-text-1">Not signed in</h3>
      <p class="text-sm text-text-3">Sign in or create a profile to see its devices.</p>
    </div>
  {/if}

  {#if error}
    <p class="text-sm font-semibold text-danger" data-testid="user-settings-error">{error}</p>
  {/if}

  {#if showApprovalScanner}
    <QRScanner
      onScanSuccess={handleApprovalScan}
      onClose={() => (showApprovalScanner = false)}
    />
  {/if}
</div>
