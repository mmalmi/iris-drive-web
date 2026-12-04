<script lang="ts">
  import DriveSetup from '../components/DriveSetup.svelte';
  import { createDriveProfile, nostrStore } from '../nostr';
  import { sessionRestored } from '../nostr/store';
  import { activeNostrIdentityRootScope } from '../drive/profileRoute';
  import { acceptedShares } from '../drive/shareLibrary';
  import { parseShareJoinLink, type ShareJoinLink } from '../drive/shareJoinLink';
  import { joinedShare, requestToJoin, waitUntilJoined } from '../drive/shareJoin';
  import { PENDING_JOIN_KEY } from '../drive/sharePeople';
  import { documentKind, documentTitle } from '../lib/documentNames';

  interface Props {
    payload: string;
  }

  let { payload }: Props = $props();

  let link = $derived.by((): ShareJoinLink | null => {
    try {
      return parseShareJoinLink(payload);
    } catch {
      return null;
    }
  });
  let profileId = $derived(activeNostrIdentityRootScope($nostrStore));
  let name = $derived(link ? (link.doc ? documentTitle(link.doc) : link.name) : '');
  let action = $derived(link?.comment ? 'comment' : link?.role === 'editor' ? 'edit'
    : documentKind(link?.doc) === 'form' ? 'respond' : 'view');
  let waitingLong = $state(false);
  let error = $state('');
  let startingGuest = $state(false);
  let signIn = $state(false);
  const nativeUrl = $derived(`iris-drive://share-join/${payload}`);

  async function openAsGuest() {
    if (startingGuest || !$sessionRestored || profileId || !link?.guest) return;
    startingGuest = true;
    error = '';
    try {
      await createDriveProfile({ guest: true, name: 'Guest' });
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Could not open as a guest';
    } finally {
      startingGuest = false;
    }
  }

  function openFolder(target: ShareJoinLink) {
    const parts = [target.share_id, 'main', ...(target.doc ? [target.doc] : [])];
    window.location.replace(`#/${parts.map(encodeURIComponent).join('/')}`);
  }

  // Without an account yet: remember the link so creating one comes back here.
  $effect(() => {
    if (!link || profileId) return;
    try {
      sessionStorage.setItem(PENDING_JOIN_KEY, payload);
    } catch {
      // The visitor can still open the link again after signing in.
    }
  });

  $effect(() => {
    const target = link;
    if (!target || !profileId) return;
    if (target.v === 1 && joinedShare(target, $acceptedShares)) {
      // Opening a second guest link also registers that source of access with the issuer.
      if (target.guest) void requestToJoin(target).catch(() => {});
      openFolder(target);
      return;
    }
    error = '';
    waitingLong = false;
    const slow = setTimeout(() => { waitingLong = true; }, 12_000);
    const stop = waitUntilJoined(target, () => openFolder(target), () => {
      error = 'This link is no longer available.';
    });
    if (target.v === 1) {
      void requestToJoin(target).catch((cause) => {
        error = cause instanceof Error ? cause.message : 'Could not ask to join';
      });
    }
    return () => {
      clearTimeout(slow);
      stop();
    };
  });
</script>

{#snippet openNative()}
  <a class="text-sm text-accent hover:underline" href={nativeUrl}>Open in Iris Drive</a>
{/snippet}

{#if !link}
  <div class="flex-1 flex-center p-6" data-testid="share-join-invalid">
    <div class="flex items-center gap-3">
      <span class="i-lucide-circle-alert text-3xl text-warning"></span>
      <h1 class="text-xl font-semibold text-text-1">This link is not valid</h1>
    </div>
  </div>
{:else if !profileId && link.guest && !signIn && !$nostrStore.isLoggedIn}
  <div class="flex-1 flex-center p-6">
    <div class="w-full max-w-sm text-center space-y-4">
      <h1 class="text-xl font-semibold">“{name}” was shared with you</h1>
      <p class="text-sm text-text-2">This link lets you {action} as a guest.</p>
      <button class="btn-primary" data-testid="share-join-guest" disabled={startingGuest || !$sessionRestored} onclick={openAsGuest}>
        {startingGuest ? 'Opening…' : action === 'respond' ? 'Open form' : 'Open as guest'}
      </button>
      {#if error}<p role="alert" class="text-sm text-danger">{error}</p>{/if}
      <div class="flex justify-center gap-4">
        <button class="text-sm text-accent" disabled={startingGuest} onclick={() => { signIn = true; }}>Sign in</button>
        {@render openNative()}
      </div>
    </div>
  </div>
{:else if !profileId}
  <div class="flex-1 flex flex-col overflow-auto">
    <DriveSetup>
      <div class="flex flex-col items-center gap-2 text-center">
        <span class="i-lucide-users text-3xl text-accent"></span>
        <h1 class="text-xl font-semibold text-text-1">“{name}” was shared with you</h1>
        <p class="text-sm text-text-2" data-testid="share-join-signin">
          Create a profile or sign in to open “{name}”.
        </p>
        {@render openNative()}
      </div>
    </DriveSetup>
  </div>
{:else}
  <div class="flex-1 flex-center p-6" data-testid="share-join-waiting">
    <div class="max-w-sm text-center space-y-3">
      {#if !error}<span class="i-lucide-loader-2 animate-spin text-3xl text-text-3 inline-block"></span>{/if}
      <h1 class="text-xl font-semibold text-text-1">{error ? name : `Opening “${name}”`}</h1>
      {#if error}
        <p class="text-sm text-danger" data-testid="share-join-error">{error}</p>
      {:else if waitingLong}
        <p class="text-sm text-text-3" data-testid="share-join-slow">
          {link.v === 1 ? 'This older invitation needs the owner’s Drive online to add you.' : 'Waiting for a relay to deliver the shared item. You can reopen this link later.'}
        </p>
      {/if}
      {@render openNative()}
    </div>
  </div>
{/if}
