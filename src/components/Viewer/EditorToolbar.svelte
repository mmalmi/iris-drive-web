<script lang="ts">
  /** Formatting controls for the document editor. */
  import type { Editor } from '@tiptap/core';
  import type { Transaction } from '@tiptap/pm/state';
  import { yUndoPluginKey } from '@tiptap/y-tiptap';
  import type { MenuItem } from '../Sheets/PopupMenu.svelte';

  interface Props {
    editor: Editor;
    hasTextSelection: boolean;
    userNpub: string | null;
    commentsCount: number;
    commentsPanelOpen: boolean;
    onAddComment: () => void;
    onToggleCommentsPanel: () => void;
    onImageUpload: () => void;
    onLink: () => void;
  }

  let {
    editor,
    hasTextSelection,
    userNpub,
    commentsCount,
    commentsPanelOpen,
    onAddComment,
    onToggleCommentsPanel,
    onImageUpload,
    onLink,
  }: Props = $props();

  type Alignment = 'left' | 'center' | 'right' | 'justify';
  const ALIGNMENTS: Array<{ value: Alignment; label: string; icon: string }> = [
    { value: 'left', label: 'Left', icon: 'i-lucide-align-left' },
    { value: 'center', label: 'Centre', icon: 'i-lucide-align-center' },
    { value: 'right', label: 'Right', icon: 'i-lucide-align-right' },
    { value: 'justify', label: 'Justify', icon: 'i-lucide-align-justify' },
  ];

  // Snapshot formatting state in one pass per relevant transaction so typing
  // normal text does not run ~30 ProseMirror scans or trigger toolbar redraws.
  let blockStyle = $state('p');
  let canUndo = $state(false);
  let canRedo = $state(false);
  let bold = $state(false);
  let italic = $state(false);
  let underline = $state(false);
  let strike = $state(false);
  let code = $state(false);
  let link = $state(false);
  let bulletList = $state(false);
  let orderedList = $state(false);
  let blockquote = $state(false);
  let codeBlock = $state(false);
  let table = $state(false);
  let alignment = $state<Alignment>('left');
  let textColor = $state<string | undefined>(undefined);
  let highlight = $state<string | undefined>(undefined);

  function readUndoState(current: Editor): { undo: boolean; redo: boolean } {
    const undoState = yUndoPluginKey.getState(current.state) as { undoManager?: { undoStack: unknown[]; redoStack: unknown[] } } | undefined;
    if (undoState?.undoManager) {
      return {
        undo: undoState.undoManager.undoStack.length > 0,
        redo: undoState.undoManager.redoStack.length > 0,
      };
    }
    return { undo: current.can().undo(), redo: current.can().redo() };
  }

  function syncToolbar(current: Editor): void {
    if (current.isDestroyed) return;
    const state = current.state;
    const { selection } = state;
    const history = readUndoState(current);
    canUndo = history.undo;
    canRedo = history.redo;

    if (selection.empty) {
      const activeMarks = state.storedMarks || selection.$from.marks();
      let nextBold = false;
      let nextItalic = false;
      let nextUnderline = false;
      let nextStrike = false;
      let nextCode = false;
      let nextLink = false;
      for (const mark of activeMarks) {
        switch (mark.type.name) {
          case 'bold': nextBold = true; break;
          case 'italic': nextItalic = true; break;
          case 'underline': nextUnderline = true; break;
          case 'strike': nextStrike = true; break;
          case 'code': nextCode = true; break;
          case 'link': nextLink = true; break;
        }
      }
      bold = nextBold;
      italic = nextItalic;
      underline = nextUnderline;
      strike = nextStrike;
      code = nextCode;
      link = nextLink;

      // Match Tiptap's getMarkAttributes: check storedMarks first, then $head.marks().
      let nextTextColor: string | undefined;
      let nextHighlight: string | undefined;
      const readColorMarks = (marks: readonly { type: { name: string }; attrs: Record<string, unknown> }[]) => {
        for (const mark of marks) {
          if (nextTextColor === undefined && mark.type.name === 'textStyle') {
            nextTextColor = (mark.attrs.color as string | undefined) || '';
          } else if (nextHighlight === undefined && mark.type.name === 'highlight') {
            nextHighlight = (mark.attrs.color as string | undefined) || '';
          }
        }
      };
      if (state.storedMarks) readColorMarks(state.storedMarks);
      if (nextTextColor === undefined || nextHighlight === undefined) readColorMarks(selection.$head.marks());
      textColor = nextTextColor || undefined;
      highlight = nextHighlight || undefined;

      let nextBlockStyle = 'p';
      let nextAlignment: Alignment = 'left';
      let nextBulletList = false;
      let nextOrderedList = false;
      let nextBlockquote = false;
      let nextCodeBlock = false;
      let nextTable = false;
      const fromPos = selection.$from;
      for (let depth = fromPos.depth; depth > 0; depth -= 1) {
        const node = fromPos.node(depth);
        switch (node.type.name) {
          case 'heading': {
            const level = node.attrs.level;
            if (nextBlockStyle === 'p' && (level === 1 || level === 2 || level === 3)) nextBlockStyle = `h${level}`;
            const align = node.attrs.textAlign;
            if (nextAlignment === 'left' && (align === 'center' || align === 'right' || align === 'justify')) nextAlignment = align;
            break;
          }
          case 'paragraph': {
            const align = node.attrs.textAlign;
            if (nextAlignment === 'left' && (align === 'center' || align === 'right' || align === 'justify')) nextAlignment = align;
            break;
          }
          case 'bulletList': nextBulletList = true; break;
          case 'orderedList': nextOrderedList = true; break;
          case 'blockquote': nextBlockquote = true; break;
          case 'codeBlock': nextCodeBlock = true; break;
          case 'table': nextTable = true; break;
        }
      }
      blockStyle = nextBlockStyle;
      alignment = nextAlignment;
      bulletList = nextBulletList;
      orderedList = nextOrderedList;
      blockquote = nextBlockquote;
      codeBlock = nextCodeBlock;
      table = nextTable;
      return;
    }

    // Non-empty range selection: compute each state once.
    bold = current.isActive('bold');
    italic = current.isActive('italic');
    underline = current.isActive('underline');
    strike = current.isActive('strike');
    code = current.isActive('code');
    link = current.isActive('link');
    bulletList = current.isActive('bulletList');
    orderedList = current.isActive('orderedList');
    blockquote = current.isActive('blockquote');
    codeBlock = current.isActive('codeBlock');
    table = current.isActive('table');
    let nextBlockStyle = 'p';
    for (const level of [1, 2, 3]) {
      if (current.isActive('heading', { level })) {
        nextBlockStyle = `h${level}`;
        break;
      }
    }
    blockStyle = nextBlockStyle;
    alignment = ALIGNMENTS.find(item => item.value !== 'left' && current.isActive({ textAlign: item.value }))?.value ?? 'left';
    textColor = (current.getAttributes('textStyle').color as string | undefined) || undefined;
    highlight = (current.getAttributes('highlight').color as string | undefined) || undefined;
  }

  $effect(() => {
    const current = editor;
    let listening = true;
    let scheduled = false;
    syncToolbar(current);
    // A transaction can arrive while the page is being redrawn or taken down
    // (the editor loses focus as it is removed), so state refreshes after it.
    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged && !transaction.selectionSet && !transaction.storedMarksSet) {
        const history = readUndoState(current);
        if (history.undo === canUndo && history.redo === canRedo) return;
      }
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (listening) syncToolbar(current);
      });
    };
    current.on('transaction', onTransaction);
    return () => {
      listening = false;
      current.off('transaction', onTransaction);
    };
  });

  const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';

  function keepEditorFocus(event: MouseEvent): void {
    if (!(event.target as HTMLElement).closest('select')) event.preventDefault();
  }

  // Outside a table the button adds one; inside, it offers what changes it.
  let menu = $state<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const tableItems: MenuItem[] = [
    { label: 'Insert row above', icon: 'i-lucide-between-horizontal-start', action: () => editor.chain().focus().addRowBefore().run() },
    { label: 'Insert row below', icon: 'i-lucide-between-horizontal-end', action: () => editor.chain().focus().addRowAfter().run() },
    { label: 'Insert column left', icon: 'i-lucide-between-vertical-start', action: () => editor.chain().focus().addColumnBefore().run() },
    { label: 'Insert column right', icon: 'i-lucide-between-vertical-end', action: () => editor.chain().focus().addColumnAfter().run() },
    { label: 'Delete row', icon: 'i-lucide-trash-2', divider: true, action: () => editor.chain().focus().deleteRow().run() },
    { label: 'Delete column', icon: 'i-lucide-trash-2', action: () => editor.chain().focus().deleteColumn().run() },
    { label: 'Delete table', icon: 'i-lucide-trash-2', danger: true, action: () => editor.chain().focus().deleteTable().run() },
  ];

  function onTable(event: MouseEvent): void {
    if (!table) {
      editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: false }).run();
      return;
    }
    menu = { ...below(event), items: tableItems };
  }

  function closeMenu(): void {
    menu = null;
    // At once, so that the next key goes into the text.
    editor.view.focus();
  }

  let alignmentIcon = $derived(ALIGNMENTS.find(item => item.value === alignment)?.icon ?? 'i-lucide-align-left');

  function alignmentItems(): MenuItem[] {
    return ALIGNMENTS.map(item => ({
      label: item.label,
      icon: item.icon,
      checked: alignment === item.value,
      action: () => {
        const chain = editor.chain().focus();
        if (item.value === 'left') chain.unsetTextAlign().run();
        else chain.setTextAlign(item.value).run();
      },
    }));
  }

  /** The palette for the text's colour or its highlight. */
  let palette = $state<{ x: number; y: number; kind: 'text' | 'highlight' } | null>(null);

  function pickColor(color: string | null): void {
    const kind = palette?.kind;
    const chain = editor.chain().focus();
    if (kind === 'text') (color ? chain.setColor(color) : chain.unsetColor()).run();
    else if (kind === 'highlight') (color ? chain.setHighlight({ color }) : chain.unsetHighlight()).run();
  }

  function closePalette(): void {
    palette = null;
    // At once, so that the next key goes into the text.
    editor.view.focus();
  }

  function below(event: MouseEvent): { x: number; y: number } {
    const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
    return { x: bounds.left, y: bounds.bottom + 4 };
  }

  /** On a phone, alignment and colours share one menu at the end of the row. */
  function openMoreFormatting(event: MouseEvent): void {
    const at = below(event);
    menu = {
      ...at,
      items: [
        ...alignmentItems(),
        { label: 'Text colour', icon: 'i-lucide-baseline', divider: true, action: () => queueMicrotask(() => { palette = { ...at, kind: 'text' }; }) },
        { label: 'Highlight', icon: 'i-lucide-highlighter', action: () => queueMicrotask(() => { palette = { ...at, kind: 'highlight' }; }) },
      ],
    };
  }

  function setBlockStyle(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    const chain = editor.chain().focus();
    if (value === 'p') chain.setParagraph().run();
    else chain.setHeading({ level: Number(value.slice(1)) as 1 | 2 | 3 }).run();
  }
</script>

<!-- Pressing a button must not take the cursor out of the text. -->
<div
  class="toolbar shrink-0 border-b border-surface-2 bg-surface-1"
  role="toolbar"
  tabindex="-1"
  aria-label="Formatting"
  data-testid="document-toolbar"
  onmousedown={keepEditorFocus}
>
  <button onclick={() => editor.chain().focus().undo().run()} disabled={!canUndo} class="tool" title="Undo" aria-label="Undo">
    <span class="i-lucide-undo-2"></span>
  </button>
  <button onclick={() => editor.chain().focus().redo().run()} disabled={!canRedo} class="tool" title="Redo" aria-label="Redo">
    <span class="i-lucide-redo-2"></span>
  </button>
  <button onclick={() => window.print()} class="tool wide-only" title="Print or save as PDF" aria-label="Print">
    <span class="i-lucide-printer"></span>
  </button>

  <span class="divider"></span>

  <select class="style-select" value={blockStyle} onchange={setBlockStyle} aria-label="Text style" data-testid="document-text-style">
    <option value="p">Text</option>
    <option value="h1">Heading 1</option>
    <option value="h2">Heading 2</option>
    <option value="h3">Heading 3</option>
  </select>

  <span class="divider"></span>

  <button onclick={() => editor.chain().focus().toggleBold().run()} class="tool" class:on={bold} title="Bold" aria-label="Bold" aria-pressed={bold}>
    <span class="i-lucide-bold"></span>
  </button>
  <button onclick={() => editor.chain().focus().toggleItalic().run()} class="tool" class:on={italic} title="Italic" aria-label="Italic" aria-pressed={italic}>
    <span class="i-lucide-italic"></span>
  </button>
  <button onclick={() => editor.chain().focus().toggleUnderline().run()} class="tool" class:on={underline} title="Underline" aria-label="Underline" aria-pressed={underline}>
    <span class="i-lucide-underline"></span>
  </button>
  <button onclick={() => editor.chain().focus().toggleStrike().run()} class="tool" class:on={strike} title="Strikethrough" aria-label="Strikethrough" aria-pressed={strike}>
    <span class="i-lucide-strikethrough"></span>
  </button>
  <button onclick={event => { palette = palette?.kind === 'text' ? null : { ...below(event), kind: 'text' }; }} class="tool color wide-only" title="Text colour" aria-label="Text colour">
    <span class="i-lucide-baseline"></span>
    <span class="chip" style:background-color={textColor || 'rgb(var(--text-1))'}></span>
  </button>
  <button onclick={event => { palette = palette?.kind === 'highlight' ? null : { ...below(event), kind: 'highlight' }; }} class="tool color wide-only" title="Highlight" aria-label="Highlight">
    <span class="i-lucide-highlighter"></span>
    <span class="chip" class:empty={!highlight} style:background-color={highlight || 'transparent'}></span>
  </button>
  <button onclick={() => editor.chain().focus().toggleCode().run()} class="tool" class:on={code} title="Code" aria-label="Code" aria-pressed={code}>
    <span class="i-lucide-code"></span>
  </button>
  <button onclick={onLink} class="tool" class:on={link} title="Link ({MOD}K)" aria-label="Link" aria-pressed={link}>
    <span class="i-lucide-link"></span>
  </button>

  <span class="divider"></span>

  <button onclick={event => { menu = { ...below(event), items: alignmentItems() }; }} class="tool wide-only" title="Alignment" aria-label="Alignment" aria-haspopup="menu">
    <span class={alignmentIcon}></span>
  </button>
  <button onclick={openMoreFormatting} class="tool narrow-only" title="More formatting" aria-label="More formatting" aria-haspopup="menu">
    <span class="i-lucide-ellipsis"></span>
  </button>
  <button onclick={() => editor.chain().focus().toggleBulletList().run()} class="tool" class:on={bulletList} title="Bulleted list" aria-label="Bulleted list" aria-pressed={bulletList}>
    <span class="i-lucide-list"></span>
  </button>
  <button onclick={() => editor.chain().focus().toggleOrderedList().run()} class="tool" class:on={orderedList} title="Numbered list" aria-label="Numbered list" aria-pressed={orderedList}>
    <span class="i-lucide-list-ordered"></span>
  </button>
  <button onclick={() => editor.chain().focus().toggleBlockquote().run()} class="tool" class:on={blockquote} title="Quote" aria-label="Quote" aria-pressed={blockquote}>
    <span class="i-lucide-quote"></span>
  </button>
  <button onclick={() => editor.chain().focus().toggleCodeBlock().run()} class="tool" class:on={codeBlock} title="Code block" aria-label="Code block" aria-pressed={codeBlock}>
    <span class="i-lucide-square-code"></span>
  </button>
  <button onclick={onImageUpload} class="tool" title="Add image" aria-label="Add image">
    <span class="i-lucide-image"></span>
  </button>
  <button onclick={onTable} class="tool" class:on={table} title="Table" aria-label="Table" aria-haspopup={table ? 'menu' : undefined}>
    <span class="i-lucide-table"></span>
  </button>

  <span class="divider"></span>

  <button
    onclick={onAddComment}
    disabled={!hasTextSelection || !userNpub}
    class="tool"
    title={hasTextSelection ? 'Comment on selection' : 'Select text to comment'}
    aria-label="Comment on selection"
    data-testid="document-add-comment"
  >
    <span class="i-lucide-message-square-plus"></span>
  </button>
  <button
    onclick={onToggleCommentsPanel}
    class="tool"
    class:on={commentsPanelOpen}
    title="Comments"
    aria-label="Comments"
    aria-pressed={commentsPanelOpen}
    data-testid="document-comments-toggle"
  >
    <span class="i-lucide-message-square"></span>
    {#if commentsCount > 0}
      <span class="text-xs ml-1" data-testid="document-comments-count">{commentsCount}</span>
    {/if}
  </button>
</div>

{#if menu}
  {#await import('../Sheets/PopupMenu.svelte') then { default: PopupMenu }}
    <PopupMenu x={menu.x} y={menu.y} items={menu.items} onclose={closeMenu} />
  {/await}
{/if}

{#if palette}
  {#await import('../Sheets/ColorMenu.svelte') then { default: ColorMenu }}
    <ColorMenu
      x={palette.x}
      y={palette.y}
      value={palette.kind === 'text' ? textColor : highlight}
      noneLabel={palette.kind === 'text' ? 'Default' : 'None'}
      onpick={pickColor}
      onclose={closePalette}
    />
  {/await}
{/if}

<style>
  .toolbar {
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 4px 8px;
    overflow-x: auto;
    scrollbar-width: none;
  }

  /* Centred while it fits; margins, unlike centring, leave both ends reachable when it scrolls. */
  .toolbar > :global(:first-child) {
    margin-left: auto;
  }

  .toolbar > :global(:last-child) {
    margin-right: auto;
  }

  .tool {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    min-width: 32px;
    height: 32px;
    padding: 0 7px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: rgb(var(--text-1));
    font-size: 1rem;
    cursor: pointer;
  }

  .tool:hover:not(:disabled) {
    background: rgb(var(--surface-2));
  }

  .tool.on {
    background: rgb(145 109 254 / 0.18);
    color: #916dfe;
  }

  /* Phones print seldom, and keep alignment and colours in one menu: the row there keeps to writing. */
  @media (max-width: 640px) {
    .tool.wide-only {
      display: none;
    }
  }

  @media (min-width: 641px) {
    .tool.narrow-only {
      display: none;
    }
  }

  .tool.color {
    flex-direction: column;
    gap: 1px;
    font-size: 0.9rem;
  }

  .chip {
    width: 16px;
    height: 3px;
    border-radius: 1px;
  }

  .chip.empty {
    box-shadow: inset 0 0 0 1px rgb(var(--surface-3));
  }

  .tool:disabled {
    opacity: 0.35;
    cursor: default;
  }

  .divider {
    flex: none;
    width: 1px;
    height: 20px;
    margin: 0 4px;
    background: rgb(var(--surface-3));
  }

  .style-select {
    flex: none;
    height: 32px;
    padding: 0 6px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: rgb(var(--text-1));
    font-size: 0.85rem;
    cursor: pointer;
  }

  .style-select:hover {
    background: rgb(var(--surface-2));
  }
</style>
