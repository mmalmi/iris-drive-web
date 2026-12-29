<script lang="ts">
  /**
   * Links in the document being written. With the cursor in a link, a bubble
   * below it shows where the link goes, to open in a new tab, and buttons to
   * change or remove it. `editing` opens the field where an address is typed:
   * for the words selected, or, with none, to add the address itself.
   */
  import { untrack } from 'svelte';
  import type { Editor } from '@tiptap/core';
  import type { Transaction } from '@tiptap/pm/state';

  interface Props {
    editor: Editor;
    /** The element the menu is placed in; it scrolls with the text. */
    page: HTMLElement;
    editing: boolean;
  }

  let { editor, page, editing = $bindable() }: Props = $props();

  let field: HTMLInputElement | undefined = $state();
  let address = $state('');

  const SAFE_HREF_RE = /^(?:https?:\/\/|mailto:|tel:)/i;

  function safeHrefOf(value: string): string | null {
    const trimmed = value.trim();
    if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
    return SAFE_HREF_RE.test(trimmed) ? trimmed : null;
  }

  function activeLinkHref(current: Editor): string {
    if (current.isDestroyed) return '';
    const { state } = current;
    if (state.selection.empty) {
      const marks = state.storedMarks || state.selection.$from.marks();
      const linkMark = marks.find((mark) => mark.type.name === 'link');
      return linkMark ? String(linkMark.attrs.href ?? '') : '';
    }
    if (!current.isActive('link')) return '';
    return String(current.getAttributes('link').href ?? '');
  }

  let href = $state('');
  let safeHref = $derived(safeHrefOf(href));
  let place = $state.raw<{ left: number; top: number } | null>(null);

  function computePlace(current: Editor): { left: number; top: number } | null {
    if (current.isDestroyed) return null;
    const at = current.view.coordsAtPos(current.state.selection.from);
    const box = page.getBoundingClientRect();
    const left = Math.max(8, Math.min(at.left - box.left, box.width - 328));
    return { left, top: at.bottom - box.top + 6 };
  }

  function syncLinkMenu(current: Editor, forcePosition = false): void {
    const nextHref = activeLinkHref(current);
    const wasVisible = !!href || editing;
    const isVisible = !!nextHref || editing;
    if (nextHref !== href) href = nextHref;
    if (!isVisible) {
      if (place !== null) place = null;
      return;
    }
    if (forcePosition || !wasVisible || nextHref || editing) {
      const nextPlace = computePlace(current);
      if (!place || !nextPlace || place.left !== nextPlace.left || place.top !== nextPlace.top) {
        place = nextPlace;
      }
    }
  }

  $effect(() => {
    const current = editor;
    let listening = true;
    let scheduled = false;
    syncLinkMenu(current, true);
    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged && !transaction.selectionSet && !transaction.storedMarksSet) return;
      if (scheduled) return;
      // Fast exit while writing plain text outside any link: zero microtask or layout work.
      if (!editing && !href && !activeLinkHref(current)) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (listening) syncLinkMenu(current, true);
      });
    };
    current.on('transaction', onTransaction);
    return () => {
      listening = false;
      current.off('transaction', onTransaction);
    };
  });

  // Reposition on window resize only while the bubble or editor is shown.
  $effect(() => {
    const visible = Boolean(href || editing);
    if (!visible) return;
    syncLinkMenu(editor, true);
    const onResize = () => syncLinkMenu(editor, true);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  });

  $effect(() => {
    if (!editing) return;
    address = untrack(() => href);
    queueMicrotask(() => {
      field?.focus();
      field?.select();
    });
  });

  function withScheme(text: string): string | null {
    if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return safeHrefOf(text);
    const candidate = /^[^\s/@]+@[^\s/@]+$/.test(text) ? `mailto:${text}` : `https://${text}`;
    return safeHrefOf(candidate);
  }

  function apply(event: SubmitEvent): void {
    event.preventDefault();
    const text = address.trim();
    editing = false;
    // At once, so that what is typed next goes into the text.
    editor.view.focus();
    const chain = editor.chain().focus();
    if (!text) {
      chain.extendMarkRange('link').unsetLink().run();
      return;
    }
    const link = withScheme(text);
    if (!link) return;
    if (editor.state.selection.empty && !editor.isActive('link')) {
      // Nothing selected: the address itself becomes the link, and typing goes on after it.
      chain.insertContent({ type: 'text', text, marks: [{ type: 'link', attrs: { href: link } }] }).unsetMark('link').run();
    } else {
      // The cursor goes after the link, as in other editors, so what comes next
      // follows it rather than replacing the linked words.
      chain
        .extendMarkRange('link')
        .setLink({ href: link })
        .command(({ tr, commands }) => commands.setTextSelection(tr.selection.to))
        .unsetMark('link')
        .run();
    }
  }

  function cancel(): void {
    editing = false;
    editor.view.focus();
  }

  function onFieldKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }
  }

  function remove(): void {
    editor.chain().focus().extendMarkRange('link').unsetLink().run();
  }

  /** Pressing a button must not take the cursor out of the text. */
  function keepEditorFocus(event: MouseEvent): void {
    if (!(event.target as HTMLElement).closest('input, a')) event.preventDefault();
  }
</script>

{#if place}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="link-menu"
    style:left="{place.left}px"
    style:top="{place.top}px"
    onmousedown={keepEditorFocus}
    data-testid={editing ? 'document-link-editor' : 'document-link-bubble'}
  >
    {#if editing}
      <form class="flex items-center gap-1" onsubmit={apply}>
        <input
          bind:this={field}
          bind:value={address}
          onkeydown={onFieldKeyDown}
          onblur={() => { editing = false; }}
          type="text"
          inputmode="url"
          autocomplete="off"
          spellcheck="false"
          placeholder="Paste or type a link"
          aria-label="Link address"
          class="link-field"
          data-testid="document-link-input"
        />
        <button type="submit" class="link-tool" title="Apply" aria-label="Apply">
          <span class="i-lucide-check"></span>
        </button>
      </form>
    {:else}
      <span class="i-lucide-globe shrink-0 text-text-3"></span>
      {#if safeHref}
        <a href={safeHref} target="_blank" rel="noopener noreferrer" class="link-address" title={safeHref}>{safeHref}</a>
      {:else}
        <span class="link-address text-text-3" title={href}>{href}</span>
      {/if}
      <button type="button" class="link-tool" onclick={() => { editing = true; }} title="Change link" aria-label="Change link">
        <span class="i-lucide-pencil"></span>
      </button>
      <button type="button" class="link-tool" onclick={remove} title="Remove link" aria-label="Remove link">
        <span class="i-lucide-unlink"></span>
      </button>
    {/if}
  </div>
{/if}

<style>
  .link-menu {
    position: absolute;
    z-index: 20;
    display: flex;
    align-items: center;
    gap: 6px;
    max-width: min(320px, calc(100% - 16px));
    padding: 4px 4px 4px 10px;
    border-radius: 10px;
    background: rgb(var(--surface-1));
    box-shadow: 0 4px 16px rgb(0 0 0 / 0.18), 0 0 0 1px rgb(var(--surface-3) / 0.6);
    font-size: 0.85rem;
  }

  .link-address {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: #916dfe;
    text-decoration: underline;
  }

  .link-field {
    width: 240px;
    max-width: 60vw;
    height: 32px;
    padding: 0 8px;
    border: 1px solid rgb(var(--surface-3));
    border-radius: 6px;
    background: rgb(var(--surface-0));
    color: rgb(var(--text-1));
    font-size: 16px;
    outline: none;
  }

  .link-field:focus {
    border-color: #916dfe;
  }

  .link-tool {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: 32px;
    height: 32px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: rgb(var(--text-1));
    cursor: pointer;
  }

  .link-tool:hover {
    background: rgb(var(--surface-2));
  }
</style>
