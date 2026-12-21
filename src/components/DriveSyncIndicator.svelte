<script lang="ts">
  /**
   * Surfaces when this device's own Drive changes are stuck waiting or failed
   * to sync. Stays hidden when up to date or during brief normal saves.
   */
  import { OWN_SYNC_LABEL, ownDriveSyncStatus } from '../lib/driveSyncStatus';
  import { nostrStore } from '../nostr';

  const DELAY_BEFORE_PENDING_BADGE_MS = 5_000;

  let status = $derived($ownDriveSyncStatus);
  let showPending = $state(false);

  $effect(() => {
    const phase = status.phase;
    const since = status.pendingSince;
    if (phase === 'error') {
      showPending = true;
      return;
    }
    if (phase === 'up-to-date' || since === null) {
      showPending = false;
      return;
    }
    const remaining = Math.max(0, DELAY_BEFORE_PENDING_BADGE_MS - (Date.now() - since));
    if (remaining === 0) {
      showPending = true;
      return;
    }
    showPending = false;
    const timer = window.setTimeout(() => { showPending = true; }, remaining);
    return () => window.clearTimeout(timer);
  });

  let visible = $derived($nostrStore.isLoggedIn && status.profileId !== null && (status.phase === 'error' || showPending));
</script>

{#if visible}
  <a
    href="#/settings/account"
    class="flex min-h-9 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium no-underline hover:bg-surface-2 {status.phase === 'error' ? 'text-danger' : 'text-warning'}"
    data-testid="drive-sync-indicator"
    title={status.detail}
  >
    <span class={status.phase === 'error' ? 'i-lucide-cloud-alert text-base' : 'i-lucide-cloud-upload text-base'} aria-hidden="true"></span>
    <span class="hidden sm:inline">{OWN_SYNC_LABEL[status.phase]}</span>
  </a>
{/if}
