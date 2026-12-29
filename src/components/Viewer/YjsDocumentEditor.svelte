<script lang="ts">
  import { onMount, onDestroy, tick, untrack } from 'svelte';
  import * as Y from 'yjs';
  import type { Editor } from '@tiptap/core';
  import { nostrStore } from '../../nostr';
  import type { CommentsStore } from '../../lib/comments';
  import type { CommentsState } from '../../lib/comments/types';
  import YjsDocumentShell from './YjsDocumentShell.svelte';
  import {
    ATTACHMENT_SCHEME,
    DriveDocument,
    attachmentFilename,
  } from '../../lib/yjs';
  import { flashPresence } from '../../lib/yjs/presence.svelte';

  type TiptapModule = typeof import('../../lib/yjs/tiptapEditor');
  type ToolbarComponent = typeof import('./EditorToolbar.svelte').default;
  type LinkMenuComponent = typeof import('./DocumentLinkMenu.svelte').default;

  const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

  interface Props {
    dirName: string;
  }
  let { dirName }: Props = $props();

  let userNpub = $derived($nostrStore.npub);

  let editorElement: HTMLElement | undefined = $state();
  /** Where an earlier version is shown, read-only, in place of the document. */
  let versionElement: HTMLElement | undefined = $state();
  let editor: Editor | undefined = $state();
  let commentsStore: CommentsStore | undefined = $state();
  let commentsState = $state<CommentsState>({ threads: new Map(), activeThreadId: null, panelOpen: false });
  let hasTextSelection = $state(false);
  let showAddCommentModal = $state(false);
  let pendingCommentSelection = $state<{ from: number; to: number; text: string } | null>(null);
  let notice = $state('');
  let linkEditing = $state(false);
  let tiptapModule = $state.raw<TiptapModule | undefined>(undefined);
  let toolbarComponent = $state.raw<ToolbarComponent | undefined>(undefined);
  let linkMenuComponent = $state.raw<LinkMenuComponent | undefined>(undefined);

  let resolveMountedImages: (() => void) | undefined;
  let resolveVersionImages: (() => void) | undefined;

  // svelte-ignore state_referenced_locally
  const drive = new DriveDocument(dirName, {
    onStored: () => {
      resolveMountedImages?.();
      resolveVersionImages?.();
    },
  });
  let canEdit = $derived(drive.canEdit);

  $effect(() => {
    if (editor && editor.isEditable !== canEdit) editor.setEditable(canEdit);
  });

  $effect(() => {
    if (!canEdit) return;
    if (!toolbarComponent) {
      void import('./EditorToolbar.svelte').then(module => { toolbarComponent = module.default; });
    }
    if (!linkMenuComponent) {
      void import('./DocumentLinkMenu.svelte').then(module => { linkMenuComponent = module.default; });
    }
  });

  /** Shows an attachment once this browser knows where it is; until then the image stays empty. */
  function resolveImageSrc(img: HTMLImageElement): void {
    const filename = attachmentFilename(img.getAttribute('src')) ?? img.dataset.attachment ?? null;
    if (!filename) {
      if (img.hasAttribute('src')) img.removeAttribute('src');
      return;
    }
    img.dataset.attachment = filename;
    const url = drive.attachmentUrls.get(filename);
    if (url && img.getAttribute('src') !== url) img.src = url;
  }

  async function handleImageUpload(file: File, at?: number): Promise<void> {
    if (!canEdit || !editor || !file.type.startsWith('image/')) return;
    if (file.size > MAX_IMAGE_BYTES) {
      notice = 'Images can be up to 20 MB.';
      return;
    }
    notice = '';
    try {
      const filename = await drive.addAttachment(file);
      tiptapModule?.insertPicture(editor, { src: `${ATTACHMENT_SCHEME}${filename}`, alt: file.name }, at);
    } catch (error) {
      console.error('[Document] Could not add image:', error);
      notice = 'Could not add the image.';
    }
  }

  onMount(() => {
    void (async () => {
      // Load the stored document in parallel with the rich-text editor bundle so
      // storage/network fetches begin immediately instead of waiting on Tiptap.
      const tiptapPromise = import('../../lib/yjs/tiptapEditor');
      const toolbarPromise = drive.canEdit ? import('./EditorToolbar.svelte').then(module => module.default) : Promise.resolve(undefined);
      const linkMenuPromise = drive.canEdit ? import('./DocumentLinkMenu.svelte').then(module => module.default) : Promise.resolve(undefined);
      const [opened, tiptap, loadedToolbar, loadedLinkMenu] = await Promise.all([
        drive.open(),
        tiptapPromise,
        toolbarPromise,
        linkMenuPromise,
      ]);
      if (!opened) return;
      tiptapModule = tiptap;
      if (loadedToolbar) toolbarComponent = loadedToolbar;
      if (loadedLinkMenu) linkMenuComponent = loadedLinkMenu;
      await tick();
      if (!editorElement) return;
      const setup = tiptap.createYjsTiptapEditor({
        element: editorElement,
        ydoc: drive.ydoc,
        canEdit,
        handleImageUpload,
        resolveImageSrc,
        attachmentUrl: (filename) => drive.attachmentUrls.get(filename),
        storeImage: (file) => {
          if (file.size > MAX_IMAGE_BYTES) return Promise.reject(new Error('Too large'));
          return drive.addAttachment(file);
        },
        onNotice: (message) => {
          notice = message;
        },
        onCommentsState: (state) => {
          commentsState = state;
        },
        onLinkShortcut: () => {
          linkEditing = true;
        },
        presence: drive.presence,
      });
      editor = setup.editor;
      commentsStore = setup.commentsStore;
      resolveMountedImages = setup.resolveImages;
      // Going to someone from the header: their caret, and so their selection, comes into view.
      drive.presence.finder = {
        can: state => !!state.cursor,
        go: (state) => {
          const caret = editorElement?.querySelector(`.collaboration-carets__caret[data-key="${CSS.escape(state.user.key)}"]`);
          caret?.scrollIntoView({ block: 'center', behavior: 'smooth' });
          flashPresence(caret, state.user.color);
        },
      };
      if (canEdit && drive.ydoc.getXmlFragment('default').length === 0) editor.commands.focus();
    })();
  });

  // An earlier version gets an editor of its own that only shows it.
  $effect(() => {
    const shown = drive.preview;
    const element = versionElement;
    const tiptap = tiptapModule;
    if (!shown || !element || !tiptap) return;
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, shown.update);
    const setup = untrack(() => tiptap.createYjsTiptapEditor({
      element,
      ydoc,
      canEdit: false,
      handleImageUpload: () => {},
      resolveImageSrc,
      attachmentUrl: (filename) => drive.attachmentUrls.get(filename),
      storeImage: () => Promise.reject(new Error('An earlier version cannot be changed')),
      onNotice: () => {},
      onCommentsState: () => {},
      onLinkShortcut: () => {},
    }));
    resolveVersionImages = setup.resolveImages;
    return () => {
      resolveVersionImages = undefined;
      setup.commentsStore.destroy();
      setup.editor.destroy();
      ydoc.destroy();
      element.replaceChildren();
    };
  });

  /** Makes the text what an earlier version holds, as one step undo takes back. Comments stay as they are. */
  async function restoreVersion(update: Uint8Array): Promise<void> {
    if (!editor || !tiptapModule) throw new Error('The document is not open');
    const { restoreVersion: restore } = await import('../../lib/yjs/versionHistory');
    const undo = tiptapModule.textUndoManager(editor);
    undo?.stopCapturing();
    restore(drive.ydoc, update, tiptapModule.VERSION_ORIGIN, doc => [doc.getXmlFragment('default')]);
    undo?.stopCapturing();
  }

  onDestroy(() => {
    resolveMountedImages = undefined;
    resolveVersionImages = undefined;
    drive.destroy();
    commentsStore?.destroy();
    editor?.destroy();
  });

  function addComment() {
    if (!editor || !commentsStore || !userNpub) return;
    const { from, to } = editor.state.selection;
    if (from === to) return;
    const selectedText = editor.state.doc.textBetween(from, to, ' ');
    if (!selectedText.trim()) return;
    pendingCommentSelection = { from, to, text: selectedText };
    showAddCommentModal = true;
  }

  function handleAddCommentSubmit(commentText: string) {
    if (!editor || !commentsStore || !userNpub || !pendingCommentSelection) return;
    const { from, to, text } = pendingCommentSelection;
    const threadId = commentsStore.createThread(text, commentText, userNpub);
    editor.chain().focus().setTextSelection({ from, to }).setComment(threadId).run();
    commentsStore.setPanelOpen(true);
    commentsStore.setActiveThread(threadId);
    showAddCommentModal = false;
    pendingCommentSelection = null;
  }

  function handleAddCommentCancel() {
    showAddCommentModal = false;
    pendingCommentSelection = null;
    editor?.chain().focus().run();
  }

  function handleCommentThreadClick(threadId: string) {
    if (!editor) return;
    let found = false;
    editor.state.doc.descendants((node, pos) => {
      if (found) return false;
      const marked = node.marks.some(mark => mark.type.name === 'comment' && mark.attrs.commentId === threadId);
      if (!marked) return undefined;
      editor?.chain().focus().setTextSelection({ from: pos, to: pos + node.nodeSize }).scrollIntoView().run();
      found = true;
      return false;
    });
  }

  function handleDeleteThread(threadId: string) {
    editor?.chain().removeCommentById(threadId).run();
  }

  function handleEditorClick(event: MouseEvent) {
    const highlight = (event.target as HTMLElement).closest('.comment-highlight');
    const commentId = highlight?.getAttribute('data-comment-id');
    if (commentId && commentsStore) {
      commentsStore.setPanelOpen(true);
      commentsStore.setActiveThread(commentId);
    }
  }

  $effect(() => {
    const current = editor;
    if (!current) return;
    const updateSelection = () => {
      const { from, to } = current.state.selection;
      hasTextSelection = from !== to;
    };
    current.on('selectionUpdate', updateSelection);
    return () => {
      current.off('selectionUpdate', updateSelection);
    };
  });
</script>

<YjsDocumentShell
  bind:editorElement
  bind:versionElement
  bind:linkEditing
  {drive}
  {notice}
  {editor}
  {toolbarComponent}
  {linkMenuComponent}
  {hasTextSelection}
  {userNpub}
  {commentsState}
  {commentsStore}
  {showAddCommentModal}
  pendingCommentText={pendingCommentSelection?.text || ''}
  onAddComment={addComment}
  onToggleCommentsPanel={() => commentsStore?.togglePanel()}
  onEditorClick={handleEditorClick}
  onClickThread={handleCommentThreadClick}
  onDeleteThread={handleDeleteThread}
  onImageFile={handleImageUpload}
  onAddCommentSubmit={handleAddCommentSubmit}
  onAddCommentCancel={handleAddCommentCancel}
  onRestoreVersion={restoreVersion}
/>
