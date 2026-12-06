<script lang="ts">
  /**
   * Invite people to a folder or document: v2 offline links, a search to add
   * someone directly, verified link contributors, the list of people with
   * access, and General access.
   */
  import CopyButton from '@iris/svelte-ui/CopyButton.svelte';
  import { documentKind } from '../lib/documentNames';
  import { nostrStore } from '../nostr';
  import { activeNostrIdentityRootScope } from '../drive/profileRoute';
  import { projectSharedFolderView, type ShareRole } from '../drive/protocol';
  import { activeGuestLinks } from '../drive/shareJoinLink';
  import { activeLinkContributors } from '../drive/guestContributors';
  import { acceptedShares } from '../drive/shareLibrary';
  import type { SharePeopleTarget } from '../drive/sharePeople';
  import { memberNpub, npubPubkey, personHref } from '../drive/people';
  import type { RankedShareContact } from '../drive/shareContactSearch';
  import { getProfileName, getProfileSync } from '../stores/profile';
  import { refreshSocialGraph } from '../lib/socialGraphRefresh';
  import { close as closeShareDialog } from './Modals/ShareModal.svelte';
  import { Avatar } from './User';
  import PersonName from './User/PersonName.svelte';
  import FollowBadge from './User/FollowBadge.svelte';
  import type { LinkTarget } from '../drive/linkShares';
  import GeneralAccess from './GeneralAccess.svelte';
  import {
    addPersonToShare,
    changeShareMemberRole,
    NoDevicesFoundError,
    createJoinLink,
    promoteLinkContributor,
    refreshLinkContributors,
    removeJoinLink,
    joinLinkUrl,
    removeShareMember,
    shareFromDrive,
  } from '../drive/shareOwner';

  interface Props {
    target: SharePeopleTarget;
  }

  let { target }: Props = $props();

  let createdShareId = $state('');
  type LinkMode = 'reader' | 'commenter' | 'editor';
  let busy = $state(false);
  let error = $state('');
  let confirmingRemoveEditLink = $state(false);

  let profileId = $derived(activeNostrIdentityRootScope($nostrStore));
  let shareId = $derived(target.kind === 'share' ? target.shareId : createdShareId);
  let record = $derived($acceptedShares.find((item) => item.share_id === shareId && item.local_profile_id === profileId) ?? null);
  let view = $derived(record ? projectSharedFolderView(record.folder, [], $nostrStore.pubkey ?? '') : null);
  let people = $derived((view?.members ?? []).filter((member) => member.status !== 'revoked'));
  let contributors = $derived(record && view?.can_admin ? activeLinkContributors(record.folder, record.link_contributors) : []);
  let sourceName = $derived(target.kind === 'drive' ? target.path.at(-1) : record?.folder.source_path.split('/').at(-1));
  let kind = $derived(documentKind(sourceName));
  let inner = $derived(target.kind === 'share' ? target.docPath ?? target.inside ?? [] : []);
  let sharedItem = $derived(record?.root_item ?? (kind ? sourceName : undefined));
  let inherited = $derived(inner.length > 0 && !(inner.length === 1 && inner[0] === sharedItem));
  let linkRoles = $derived<LinkMode[]>(kind === 'form' ? ['reader'] : kind ? ['reader', 'commenter', 'editor'] : ['reader', 'editor']);
  let guestPermission = $derived.by(() => {
    const links = record ? activeGuestLinks(record) : [];
    if (!links.length) return null;
    if (links.some(link => link.role === 'editor') || view?.can_write) return 'You can edit.';
    if (links.some(link => link.comment)) return 'You can comment.';
    return kind === 'form' ? 'You can respond.' : 'You can view.';
  });

  // General access: who can open it by its link, without being added; also once it is shared with people.
  let general = $derived<LinkTarget | null>(target.kind === 'share'
    ? { scope: target.shareId, path: target.docPath ?? target.inside ?? (target.doc ? [target.doc] : []) }
    : profileId ? { scope: profileId, path: target.path } : null);

  let refreshedShare = '';
  $effect(() => {
    const id = record && view?.can_admin && joinLinkUrl(record, 'editor') ? record.share_id : '';
    if (!id || id === refreshedShare) return;
    refreshedShare = id;
    void refreshLinkContributors(id).catch(() => {});
  });

  $effect(() => {
    if (contributors.length === 0) confirmingRemoveEditLink = false;
  });

  async function run(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = '';
    try {
      await action();
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Something went wrong';
    } finally {
      busy = false;
    }
  }

  let sharing: Promise<string> | null = null;
  /** The shared folder's id, sharing the folder or document first if it is not shared yet. */
  function shared(): Promise<string> {
    if (shareId) return Promise.resolve(shareId);
    if (target.kind !== 'drive') return Promise.reject(new Error('Could not share this'));
    const { path, name } = target;
    sharing ??= shareFromDrive(path, name).then((record) => (createdShareId = record.share_id), (cause) => {
      sharing = null;
      throw cause;
    });
    return sharing;
  }

  function create(role: LinkMode) {
    void run(async () => {
      await createJoinLink(await shared(), role);
    });
  }

  function requestRemoveLink(role: LinkMode) {
    if (role === 'editor' && contributors.length > 0) {
      confirmingRemoveEditLink = true;
      return;
    }
    void run(() => removeJoinLink(shareId, role));
  }

  function removeEditLink(keep: boolean) {
    const keepContributors = keep ? contributors.map((c) => c.profile_id) : [];
    confirmingRemoveEditLink = false;
    void run(() => removeJoinLink(shareId, 'editor', { keepContributors }));
  }

  function changeRole(memberProfileId: string, event: Event) {
    const role = (event.currentTarget as HTMLSelectElement).value as ShareRole;
    void run(() => changeShareMemberRole(shareId, memberProfileId, role));
  }

  function memberPubkey(memberProfileId: string): string | null {
    const npub = record ? memberNpub(record.folder, memberProfileId) : null;
    return npub ? npubPubkey(npub) : null;
  }

  // Adding a person directly, found by name or key.
  let query = $state('');
  let addRole = $state<'editor' | 'reader'>('editor');
  let found = $state<RankedShareContact[]>([]);
  let searching = $state(false);
  let adding = $state<Array<{ pubkey: string; name: string; error: string }>>([]);
  let searchCode: Promise<typeof import('../drive/sharePeopleSearch')> | null = null;
  let inFolder = $derived(new Set([
    ...Object.values(record?.folder.access?.devices ?? {})
      .filter((device) => device.profile_id && people.some((member) => member.profile_id === device.profile_id))
      .map((device) => device.pubkey),
    ...people.map((member) => member.representative_npub_hint && npubPubkey(member.representative_npub_hint)).filter(Boolean),
  ]));
  let choices = $derived(found.filter((contact) => !inFolder.has(contact.pubkey)));

  $effect(() => {
    const text = query.trim();
    if (!text) {
      found = [];
      searching = false;
      return;
    }
    searching = true;
    let stop = () => {};
    const timer = setTimeout(() => {
      searchCode ??= import('../drive/sharePeopleSearch');
      void searchCode.then(({ searchPeopleToShare }) => {
        stop = searchPeopleToShare(text, (contacts, done) => {
          found = contacts;
          searching = !done;
        });
      });
    }, 150);
    return () => {
      clearTimeout(timer);
      stop();
    };
  });

  function add(contact: RankedShareContact) {
    if (adding.some((item) => item.pubkey === contact.pubkey && !item.error)) return;
    const name = getProfileName(getProfileSync(contact.pubkey)) || contact.display_name;
    adding = [...adding.filter((item) => item.pubkey !== contact.pubkey), { pubkey: contact.pubkey, name, error: '' }];
    query = '';
    void shared().then((id) => addPersonToShare(id, contact.pubkey, addRole, name)).then(() => {
      adding = adding.filter((item) => item.pubkey !== contact.pubkey);
    }, (cause) => {
      const message = cause instanceof NoDevicesFoundError
        ? `Could not find ${name}'s devices. Send them the invite link instead.`
        : cause instanceof Error ? cause.message : 'Could not add them';
      adding = adding.map((item) => item.pubkey === contact.pubkey ? { ...item, error: message } : item);
    });
  }
</script>

{#snippet linkRow(role: LinkMode)}
  {@const label = role === 'commenter' ? 'Can comment' : role === 'editor' ? (kind === 'form' ? 'Can edit form' : 'Can edit') : (kind === 'form' ? 'Can respond' : 'Can view')}
  {@const suffix = role === 'editor' ? '' : '-' + role}
  {@const url = record && joinLinkUrl(record, role, { doc: !inherited && target.kind === 'share' ? target.doc : undefined })}
  <div role="group" aria-label={label} class="px-3 py-2">
    <div class="flex flex-wrap items-center gap-2">
      <span class="flex-1 whitespace-nowrap text-sm font-medium">{label}</span>
      {#if record?.pending_link?.mode === role && record.pending_link.removing}
        <button class="btn-ghost text-danger text-sm" disabled={busy}
          onclick={() => void run(() => removeJoinLink(shareId, role))}>Retry removal</button>
      {:else if url}
        <CopyButton text={url} label="Copy link" copiedLabel="Copied" class="btn-ghost text-sm"
          testId={'share-people-link' + suffix} />
        <button class="btn-ghost text-danger text-sm" disabled={busy}
          onclick={() => requestRemoveLink(role)}>Remove link</button>
      {:else}
        <button class="btn-ghost text-accent text-sm" disabled={busy}
          onclick={() => create(role)} data-testid={'share-people-create' + suffix}>Create link</button>
      {/if}
    </div>
    {#if role === 'editor' && confirmingRemoveEditLink && contributors.length > 0}
      {@const names = contributors.map((c) => c.display_name || 'Someone').join(', ')}
      <div class="mt-2 pt-2 border-t border-surface-2 space-y-2" data-testid="share-remove-edit-link-confirm">
        <p class="text-xs text-text-2">
          Keep {names} as permanent editor{contributors.length === 1 ? '' : 's'} after removing this link?
        </p>
        <div class="flex flex-wrap gap-2">
          <button class="btn-primary text-xs px-2.5 py-1" disabled={busy}
            data-testid="share-remove-edit-link-keep"
            onclick={() => removeEditLink(true)}>
            Remove link &amp; keep as editor{contributors.length === 1 ? '' : 's'}
          </button>
          <button class="btn-ghost text-danger text-xs" disabled={busy}
            data-testid="share-remove-edit-link-only"
            onclick={() => removeEditLink(false)}>
            Remove link only
          </button>
          <button class="btn-ghost text-xs" disabled={busy}
            onclick={() => { confirmingRemoveEditLink = false; }}>
            Cancel
          </button>
        </div>
      </div>
    {/if}
  </div>
{/snippet}

{#snippet addPeople()}
  <div class="space-y-2">
    <div class="flex gap-2">
      <div class="relative min-w-0 flex-1">
        <span class="i-lucide-search absolute left-3 top-1/2 -translate-y-1/2 text-sm text-text-3"></span>
        <input
          class="input w-full pl-9"
          bind:value={query}
          placeholder="Add people by name or public key"
          aria-label="Add people"
          autocomplete="off"
          onfocus={() => refreshSocialGraph()}
          data-testid="share-people-search"
        />
      </div>
      <select class="pick h-auto!" bind:value={addRole} aria-label="Access for people you add" data-testid="share-people-add-role">
        <option value="editor">Editor</option>
        <option value="reader">Reader</option>
      </select>
    </div>
    {#if choices.length > 0}
      <div class="rounded border border-surface-2 divide-y divide-surface-2" data-testid="share-people-results">
        {#each choices as contact (contact.pubkey)}
          <button
            class="w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-surface-2"
            onclick={() => add(contact)}
            data-testid="share-people-result"
          >
            <Avatar pubkey={contact.pubkey} size={28} />
            <span class="min-w-0 flex-1">
              <span class="flex items-center gap-1 text-sm text-text-1 min-w-0"><span class="truncate"><PersonName pubkey={contact.pubkey} known={contact.display_name} /></span><FollowBadge pubkey={contact.pubkey} /></span>
              <span class="block text-xs text-text-3 truncate">{contact.follow_distance === 1 ? 'You follow them' : contact.representative_npub.slice(0, 20) + '…'}</span>
            </span>
            <span class="i-lucide-user-plus text-text-3 shrink-0"></span>
          </button>
        {/each}
      </div>
    {:else if query.trim()}
      <p class="text-xs text-text-3">{searching ? 'Searching…' : 'Nobody found. Paste their public key, or send the invite link.'}</p>
    {/if}
  </div>
{/snippet}

{#snippet peopleSection()}
  <section aria-labelledby="share-people-heading" class="space-y-2 border-t border-surface-3 pt-4">
    <h3 id="share-people-heading" class="text-sm font-semibold text-text-1">People with access</h3>
    {#if (!record && target.kind === 'drive') || view?.can_admin}
      <p class="text-xs text-text-3">People you add here keep access when a link is removed.</p>
      {@render addPeople()}
    {:else}
      {#if guestPermission}<p class="text-sm text-text-2" data-testid="share-guest-permission">{guestPermission}</p>{/if}
    {/if}

    {#if record && view?.can_admin && contributors.length > 0}
      <div class="space-y-1 pt-1" data-testid="share-link-contributors">
        <div class="text-xs font-medium text-text-3">Edited via link</div>
        <div class="divide-y divide-surface-2">
          {#each contributors as contributor (contributor.profile_id)}
            <div class="py-2 flex items-center gap-3" data-testid="share-link-contributor">
              <Avatar pubkey={contributor.representative_pubkey} size={20} />
              <span class="min-w-0 flex-1">
                <span class="block text-sm text-text-1 truncate">{contributor.display_name || 'Someone'}</span>
                <span class="block text-xs text-text-3 truncate">Edited via link</span>
              </span>
              <FollowBadge pubkey={contributor.representative_pubkey} />
              <button
                class="btn-ghost text-xs text-accent"
                disabled={busy}
                data-testid="share-contributor-promote"
                onclick={() => void run(() => promoteLinkContributor(shareId, contributor.profile_id))}
              >
                Make editor
              </button>
            </div>
          {/each}
        </div>
      </div>
    {/if}

    {#if record}
      <div class="divide-y divide-surface-2" data-testid="share-people-list">
        {#each adding as item (item.pubkey)}
          <div class="py-2 flex items-center gap-3" data-testid="share-people-adding">
            <Avatar pubkey={item.pubkey} size={20} />
            <span class="min-w-0 flex-1">
              <span class="block text-sm text-text-1 truncate">{item.name}</span>
              {#if item.error}
                <span class="block text-xs text-danger" data-testid="share-people-adding-error">{item.error}</span>
              {/if}
            </span>
            {#if item.error}
              <button
                class="btn-ghost h-8 w-8 min-h-8 min-w-8 p-0"
                aria-label="Dismiss"
                onclick={() => { adding = adding.filter((other) => other.pubkey !== item.pubkey); }}
              >
                <span class="i-lucide-x text-base"></span>
              </button>
            {:else}
              <span class="text-xs text-text-3">Adding…</span>
            {/if}
          </div>
        {/each}
        {#each people as member (member.profile_id)}
          {@const pubkey = memberPubkey(member.profile_id)}
          <div class="py-2 flex items-center gap-3" data-testid="share-people-member">
            {#if pubkey}
              <Avatar {pubkey} size={20} />
            {:else}
              <span class="i-lucide-user-round text-text-3"></span>
            {/if}
            {#if member.profile_id === profileId}
              <span class="min-w-0 flex-1 text-sm text-text-1 truncate">{member.display_name} (you)</span>
            {:else}
              <a
                class="min-w-0 flex-1 text-sm text-text-1 truncate no-underline hover:underline"
                href={personHref(record.folder, member.profile_id)}
                onclick={closeShareDialog}
                data-testid="share-people-member-link"
              >
                <span class="block truncate">{member.display_name}</span>
              </a>
            {/if}
            <FollowBadge {pubkey} />
            {#if member.can_change_role}
              <select
                class="pick"
                value={member.role}
                disabled={busy}
                aria-label={`Access for ${member.display_name}`}
                data-testid="share-people-member-role"
                onchange={(event) => changeRole(member.profile_id, event)}
              >
                <option value="reader">Reader</option>
                <option value="editor">Editor</option>
              </select>
            {:else}
              <span class="text-xs text-text-3">{member.role_label}</span>
            {/if}
            {#if member.can_revoke}
              <button
                class="btn-ghost h-8 w-8 min-h-8 min-w-8 p-0 text-danger"
                title="Remove"
                aria-label={`Remove ${member.display_name}`}
                disabled={busy}
                data-testid="share-people-remove"
                onclick={() => void run(() => removeShareMember(shareId, member.profile_id))}
              >
                <span class="i-lucide-user-minus text-base"></span>
              </button>
            {/if}
          </div>
        {/each}
      </div>
    {/if}

  </section>
{/snippet}

<div class="p-4 space-y-5" data-testid="share-people">
  {#if (!record && target.kind === 'drive') || view?.can_admin}
    <section aria-labelledby="share-links-heading" class="space-y-2">
      <h3 id="share-links-heading" class="text-sm font-semibold text-text-1">{inherited ? 'Folder links' : 'Share by link'}</h3>
      {#if inherited && record}
        <p class="text-xs text-text-2">These links give access to the whole “{record.folder.display_name}” folder.</p>
      {/if}
      <div class="divide-y divide-surface-3 rounded-lg border border-surface-3">
        {#each linkRoles as role (role)}
          {@render linkRow(role)}
        {/each}
      </div>
    </section>
  {/if}

  {#if kind === 'form'}
    <details class="space-y-3" data-testid="form-collaborators">
      <summary class="cursor-pointer text-sm text-text-2">Form collaborators</summary>
      {#if (!record && target.kind === 'drive') || view?.can_admin}
        <div class="mt-2 rounded-lg border border-surface-3">{@render linkRow('editor')}</div>
      {/if}
      {@render peopleSection()}
    </details>
  {:else}
    {@render peopleSection()}
  {/if}

  {#if general}
    <details class="border-t border-surface-3 pt-3" data-testid="web-publishing">
      <summary class="cursor-pointer text-sm text-text-2">Web publishing</summary>
      <GeneralAccess target={general} name={record?.folder.display_name} />
    </details>
  {/if}
  {#if error}
    <div class="text-xs text-danger" data-testid="share-people-error">{error}</div>
  {/if}
</div>

<style>
  .pick {
    height: 32px;
    padding: 0 8px;
    border: 1px solid rgb(var(--surface-3));
    border-radius: 6px;
    background: rgb(var(--surface-0));
    color: rgb(var(--text-1));
    font-size: 0.85rem;
    cursor: pointer;
  }
</style>
