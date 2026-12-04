<script lang="ts">
  import { untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { sharedCommentSpace, postSharedComment, watchSharedComments } from '../../drive/sharedComments';
  import type { CommentAnchor, SharedComment } from '../../drive/guestCommentProtocol';

  let { getAnchor, goTo }: { getAnchor: () => CommentAnchor | undefined; goTo: (anchor: CommentAnchor) => void } = $props();
  let messages = $state.raw<SharedComment[]>([]);
  let draft = $state('');
  let replyTo = $state<string>();
  let posting = $state(false);
  let error = $state('');
  let textarea = $state<HTMLTextAreaElement>();

  let lastPlace: string | undefined;
  $effect(() => {
    const space = $sharedCommentSpace;
    messages = [];
    if (lastPlace !== space?.place) {
      replyTo = undefined;
      draft = '';
      error = '';
      lastPlace = space?.place;
    }
    posting = false;
    if (space) return watchSharedComments(space, accept);
  });
  function accept(message: SharedComment) {
    const current = untrack(() => messages);
    if (current.some(item => item.id === message.id)) return;
    messages = [...current, message].sort((a,b) => a.at - b.at || a.id.localeCompare(b.id));
  }
  async function send() {
    const space = $sharedCommentSpace;
    if (!space || !draft.trim() || posting) return;
    posting = true;
    error = '';
    try {
      const message = await postSharedComment(space, { text: draft.trim(), ...(replyTo ? { reply: replyTo } : { anchor: getAnchor() }) });
      if (space !== $sharedCommentSpace) {
        if (space.place === $sharedCommentSpace?.place) error = 'Sharing permissions changed. Check the thread before sending again.';
        return;
      }
      accept(message);
      draft = '';
      replyTo = undefined;
    } catch (reason) {
      if (space === $sharedCommentSpace) error = reason instanceof Error ? reason.message : 'Could not post this comment.';
    } finally { if (space === $sharedCommentSpace) posting = false; }
  }
  let replies = $derived.by(() => {
    const result = new SvelteMap<string, SharedComment[]>();
    for (const m of messages) if (m.reply) {
      const group = result.get(m.reply) ?? [];
      group.push(m);
      result.set(m.reply, group);
    }
    return result;
  });
</script>

{#snippet message(item: SharedComment)}
  <div class="py-1 min-w-0" data-testid="share-comment-message">
    <div class="text-xs text-text-3">{item.author === $sharedCommentSpace?.author ? 'You' : `Contributor ${item.author.slice(0, 6)}`} · <time datetime={new Date(item.at * 1000).toISOString()}>{new Date(item.at * 1000).toLocaleDateString()}</time></div>
    <p class="text-sm text-text-1 whitespace-pre-wrap break-words">{item.text}</p>
  </div>
{/snippet}

{#if $sharedCommentSpace}
  <div class="flex flex-col gap-3 p-2" data-testid="share-comments">
    {#each messages.filter(m => !m.reply) as item (item.id)}
      <article class="p-2 rounded border border-surface-3">
        {#if item.anchor}
          {@const anchor = item.anchor}
          <button onclick={() => goTo(anchor)} class="text-xs text-accent text-left break-words">{anchor.kind === 'document' ? anchor.quote : anchor.label}</button>
        {/if}
        {@render message(item)}
        {#each replies.get(item.id) ?? [] as answer (answer.id)}
          <div class="pl-3 border-l border-surface-3">{@render message(answer)}</div>
        {/each}
        {#if $sharedCommentSpace.canPost}
          <button class="text-xs text-accent" data-testid="share-comment-reply" onclick={() => { replyTo = item.id; textarea?.focus(); }}>Reply</button>
        {/if}
      </article>
    {/each}
    {#if $sharedCommentSpace.canPost}
      <form class="flex flex-col gap-2" onsubmit={e => { e.preventDefault(); void send(); }}>
        {#if replyTo}
          <div class="flex justify-between gap-2 text-xs text-text-3"><span class="truncate">Reply to “{messages.find(m => m.id === replyTo)?.text}”</span><button type="button" onclick={() => replyTo = undefined}>Cancel</button></div>
        {/if}
        <textarea bind:this={textarea} class="input w-full" rows="2" maxlength="8192" aria-label={replyTo ? 'Reply' : 'Comment'} placeholder={replyTo ? 'Write a reply…' : 'Add a comment…'} bind:value={draft} data-testid="share-comment-text"></textarea>
        <button class="btn-primary self-end" type="submit" disabled={posting || !draft.trim()} data-testid="share-comment-post">{posting ? 'Sending…' : replyTo ? 'Reply' : 'Comment'}</button>
        {#if error}<p class="text-sm text-danger" role="alert">{error}</p>{/if}
      </form>
    {:else if messages.length === 0}
      <p class="text-sm text-text-3">No comments yet.</p>
    {/if}
  </div>
{/if}
