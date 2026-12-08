<script lang="ts">
  /**
   * Link an existing Nostr key as a zero-authority `social_profile` facet so
   * friends can invite this Drive profile by its well-known npub. The Nostr key
   * never gets Drive read, write, admin, or recovery capabilities, and its
   * secret is never saved.
   */
  import { onDestroy, onMount } from 'svelte';
  import { nip19 } from 'nostr-tools';
  import CopyText from '@iris/svelte-ui/CopyText.svelte';
  import { hasNostrExtension } from '../../accounts';
  import { whenRelaysHold } from '../../lib/relayHolds';
  import {
    getCurrentNostrIdentitySession,
    linkDriveSocialProfile,
    nostrStore,
    revokeDriveSocialProfileWithSigner,
    unlinkDriveSocialProfile,
    waitForNostrExtension,
    type DriveRecoveryMethod,
    type DriveRecoveryRequest,
  } from '../../nostr';
  import {
    activeSocialProfileFacets,
    KIND_NOSTR_IDENTITY_FACET_ACCEPTANCE,
    projectNostrIdentityRoster,
  } from '../../drive/protocol';
  import { Avatar, Name } from '../User';

  type SignerMode = 'nip07' | 'nip46' | 'nsec';

  let hasExtension = $state(hasNostrExtension());
  let mode = $state<SignerMode>(hasNostrExtension() ? 'nip07' : 'nip46');
  let showLinkForm = $state(false);
  let showRevokeForm = $state(false);
  let bunkerInput = $state('');
  let nsecInput = $state('');
  let busy = $state(false);
  let error = $state('');
  let statusMessage = $state('');
  let saving = $state<'saving' | 'saved' | null>(null);
  let stopWatching: Array<() => void> = [];

  let account = $derived.by(() => {
    void $nostrStore;
    const session = getCurrentNostrIdentitySession();
    if (!session || session.status !== 'active') return null;
    const projection = projectNostrIdentityRoster(session.profileId, session.rosterOps);
    return {
      profileId: session.profileId,
      linked: activeSocialProfileFacets(projection),
      canManage: Boolean(projection.active_facets[session.appKeyPubkey]?.capabilities?.can_admin_profile),
    };
  });
  let linked = $derived(account?.linked ?? []);

  onMount(() => {
    if (hasExtension) return;
    let cancelled = false;
    void waitForNostrExtension(3000).then((available) => {
      if (!cancelled && available) {
        hasExtension = true;
        if (!bunkerInput.trim() && !nsecInput.trim()) mode = 'nip07';
      }
    });
    return () => { cancelled = true; };
  });

  onDestroy(() => {
    nsecInput = '';
    for (const stop of stopWatching) stop();
  });

  function clearWatchers(): void {
    for (const stop of stopWatching) stop();
    stopWatching = [];
  }

  function watchHeld(socialPubkey: string): void {
    clearWatchers();
    saving = 'saving';
    stopWatching = [
      whenRelaysHold(
        { kinds: [KIND_NOSTR_IDENTITY_FACET_ACCEPTANCE], authors: [socialPubkey] },
        () => true,
        () => { saving = 'saved'; },
      ),
    ];
  }

  async function buildSignerRequest(): Promise<DriveRecoveryRequest | null> {
    const method: DriveRecoveryMethod = mode;
    if (method === 'nip07') {
      return { method: 'nip07' };
    }
    if (method === 'nsec') {
      const value = nsecInput.trim();
      if (!value) throw new Error('Enter your Nostr secret key (nsec1...)');
      return { method: 'nsec', nsec: value };
    }
    const connection = bunkerInput.trim();
    if (connection) {
      return { method: 'nip46', nip46Connection: connection };
    }
    const { requestBrowserSigner } = await import('@iris/identity/browserSigner');
    const signerSession = await requestBrowserSigner({
      name: 'Iris Drive',
      permissions: 'sign_event',
    });
    if (!signerSession) return null;
    return { method: 'nip46', signerSession };
  }

  async function handleLink(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    busy = true;
    error = '';
    statusMessage = '';
    try {
      const request = await buildSignerRequest();
      if (!request) return;
      const result = await linkDriveSocialProfile(request);
      nsecInput = '';
      bunkerInput = '';
      showLinkForm = false;
      statusMessage = `Linked ${result.socialNpub.slice(0, 16)}…`;
      watchHeld(result.socialPubkey);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Could not link Nostr identity';
    } finally {
      busy = false;
    }
  }

  async function handleUnlink(pubkey: string): Promise<void> {
    if (busy) return;
    busy = true;
    error = '';
    statusMessage = '';
    try {
      await unlinkDriveSocialProfile(pubkey);
      clearWatchers();
      saving = null;
      statusMessage = 'Nostr identity unlinked from this Drive.';
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Could not unlink Nostr identity';
    } finally {
      busy = false;
    }
  }

  async function handleRevoke(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    busy = true;
    error = '';
    statusMessage = '';
    try {
      const request = await buildSignerRequest();
      if (!request) return;
      const result = await revokeDriveSocialProfileWithSigner(request);
      nsecInput = '';
      bunkerInput = '';
      showRevokeForm = false;
      clearWatchers();
      saving = null;
      statusMessage = `Published revocation for ${result.revokedProfileIds.length} Drive ${result.revokedProfileIds.length === 1 ? 'link' : 'links'}.`;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Could not publish revocation';
    } finally {
      busy = false;
    }
  }
</script>

{#snippet signerInputs(submitLabel: string, onSubmit: (event: SubmitEvent) => Promise<void>, testPrefix: string)}
  <form class="space-y-3 rounded border border-surface-3 bg-surface-1 p-3" onsubmit={onSubmit} data-testid={`${testPrefix}-form`}>
    <div class="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Nostr signer method">
      {#if hasExtension}
        <button
          type="button"
          class={mode === 'nip07' ? 'btn-primary text-xs' : 'btn-ghost text-xs'}
          onclick={() => { mode = 'nip07'; error = ''; }}
          data-testid={`${testPrefix}-method-nip07`}
        >
          Browser extension
        </button>
      {/if}
      <button
        type="button"
        class={mode === 'nip46' ? 'btn-primary text-xs' : 'btn-ghost text-xs'}
        onclick={() => { mode = 'nip46'; error = ''; }}
        data-testid={`${testPrefix}-method-nip46`}
      >
        Remote signer
      </button>
      <button
        type="button"
        class={mode === 'nsec' ? 'btn-primary text-xs' : 'btn-ghost text-xs'}
        onclick={() => { mode = 'nsec'; error = ''; }}
        data-testid={`${testPrefix}-method-nsec`}
      >
        Secret key (nsec)
      </button>
    </div>

    {#if mode === 'nip07'}
      <p class="text-xs text-text-3">Your browser extension will sign a single kind 7368 fact event.</p>
    {:else if mode === 'nip46'}
      <div class="space-y-1">
        <input
          class="input w-full text-sm font-mono"
          type="text"
          autocomplete="off"
          placeholder="bunker://... (or leave blank to open signer)"
          bind:value={bunkerInput}
          data-testid={`${testPrefix}-bunker-input`}
        />
        <p class="text-xs text-text-3">Paste a NIP-46 bunker link, or leave blank to use a browser signer.</p>
      </div>
    {:else}
      <div class="space-y-1">
        <input
          class="input w-full text-sm font-mono"
          type="password"
          autocomplete="off"
          placeholder="nsec1..."
          bind:value={nsecInput}
          data-testid={`${testPrefix}-nsec-input`}
        />
        <p class="text-xs text-text-3">Used once to sign the kind 7368 event and immediately discarded. Never stored.</p>
      </div>
    {/if}

    <div class="flex items-center gap-2">
      <button type="submit" class="btn-primary text-sm" disabled={busy} data-testid={`${testPrefix}-submit`}>
        {busy ? 'Signing…' : submitLabel}
      </button>
      <button
        type="button"
        class="btn-ghost text-sm"
        disabled={busy}
        onclick={() => { showLinkForm = false; showRevokeForm = false; nsecInput = ''; error = ''; }}
      >
        Cancel
      </button>
    </div>
  </form>
{/snippet}

<div class="rounded bg-surface-2 p-3 space-y-3" data-testid="social-profile-settings">
  <p class="text-sm text-text-2">
    Link your existing Nostr key so friends can find your Drive devices and share folders with you by npub.
    It has zero access to your files and cannot add or edit devices.
  </p>

  {#if linked.length > 0}
    <div class="space-y-2" data-testid="social-profile-list">
      {#each linked as facet (facet.pubkey)}
        {@const npub = nip19.npubEncode(facet.pubkey)}
        <div class="rounded bg-surface-1 p-2.5 space-y-2" data-testid="social-profile-row">
          <div class="flex items-center gap-2.5">
            <Avatar pubkey={facet.pubkey} size={28} class="shrink-0" />
            <div class="min-w-0 flex-1">
              <div class="text-sm font-medium text-text-1 truncate">
                <Name pubkey={facet.pubkey} />
              </div>
              <div class="text-xs text-text-3">Discovery &amp; invites only · no Drive access</div>
            </div>
            {#if account?.canManage}
              <button
                type="button"
                class="btn-ghost text-xs text-danger shrink-0"
                disabled={busy}
                onclick={() => void handleUnlink(facet.pubkey)}
                data-testid="social-profile-unlink"
              >
                Unlink
              </button>
            {/if}
          </div>
          <CopyText text={npub} class="text-xs" testId="social-profile-npub" />
        </div>
      {/each}
    </div>
  {:else}
    <p class="text-sm text-text-1" data-testid="social-profile-empty">No Nostr identity linked yet.</p>
  {/if}

  {#if saving === 'saving'}
    <p class="flex items-center gap-2 text-xs text-text-3" data-testid="social-profile-saving">
      <span class="i-lucide-loader-2 animate-spin"></span>Publishing link to relays…
    </p>
  {:else if saving === 'saved'}
    <p class="flex items-center gap-2 text-xs text-success" data-testid="social-profile-saved">
      <span class="i-lucide-check"></span>Published to relays
    </p>
  {/if}

  {#if statusMessage}
    <p class="text-xs text-text-2" role="status" data-testid="social-profile-status">{statusMessage}</p>
  {/if}
  {#if error}
    <p class="text-xs text-danger" role="alert" data-testid="social-profile-error">{error}</p>
  {/if}

  {#if showLinkForm}
    {@render signerInputs('Link Nostr identity', handleLink, 'social-profile-link')}
  {:else if showRevokeForm}
    {@render signerInputs('Revoke Drive links', handleRevoke, 'social-profile-revoke')}
  {:else}
    <div class="flex flex-wrap items-center gap-2">
      {#if account?.canManage}
        <button
          type="button"
          class="btn-primary text-sm"
          disabled={busy}
          onclick={() => { showLinkForm = true; showRevokeForm = false; error = ''; statusMessage = ''; }}
          data-testid="social-profile-start-link"
        >
          {linked.length > 0 ? 'Link another Nostr key' : 'Link Nostr identity'}
        </button>
      {:else}
        <p class="text-xs text-text-3">Use an admin device to link a Nostr identity.</p>
      {/if}
      <button
        type="button"
        class="btn-ghost text-xs text-text-2"
        disabled={busy}
        onclick={() => { showRevokeForm = true; showLinkForm = false; error = ''; statusMessage = ''; }}
        data-testid="social-profile-start-revoke"
      >
        Revoke from Nostr key
      </button>
    </div>
  {/if}
</div>
