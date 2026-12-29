import { Editor, mergeAttributes } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import Placeholder from '@tiptap/extension-placeholder';
import Image from '@tiptap/extension-image';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import { TableKit } from '@tiptap/extension-table';
import TextAlign from '@tiptap/extension-text-align';
import { Color, TextStyle } from '@tiptap/extension-text-style';
import Highlight from '@tiptap/extension-highlight';
import * as Y from 'yjs';
import { CommentMark, createCommentsStore, type CommentsStore } from '../comments';
import { ATTACHMENT_SCHEME, attachmentFilename } from './imageAttachments';
import { htmlForeignImageSources, htmlIsOnlyPictures, imageFiles, importForeignImages, rewriteCopiedHtml } from './pastedImages';
import type { CommentsState } from '../comments/types';
import type { LivePresence } from './presence.svelte';

const SAFE_LINK_HREF_RE = /^(?:https?:\/\/|mailto:|tel:)/i;

function isAllowedDocumentLinkUri(url: string): boolean {
  const trimmed = url.trim();
  return trimmed.length > 0 && !/[\u0000-\u001f\u007f]/.test(trimmed) && SAFE_LINK_HREF_RE.test(trimmed);
}

interface SafeDocumentImageOptions {
  inline: boolean;
  allowBase64: boolean;
  HTMLAttributes: Record<string, unknown>;
  resolveImageSrc?: (img: HTMLImageElement) => void;
  onImageMounted?: (img: HTMLImageElement) => void;
  onImageDestroyed?: (img: HTMLImageElement) => void;
}

/**
 * Only render `attachments:` images in the live DOM so collaborator-inserted
 * or pasted foreign URLs never trigger direct unproxied browser requests.
 * Resolves attachment URLs via a lightweight NodeView rather than observing
 * every DOM mutation in the document subtree.
 */
const SafeDocumentImage = Image.extend<SafeDocumentImageOptions>({
  addOptions() {
    return {
      ...this.parent?.(),
      inline: false,
      allowBase64: false,
      HTMLAttributes: {},
      resolveImageSrc: undefined,
      onImageMounted: undefined,
      onImageDestroyed: undefined,
    };
  },
  addInputRules() {
    return [];
  },
  renderHTML({ HTMLAttributes }) {
    const attrs = mergeAttributes(this.options.HTMLAttributes, HTMLAttributes);
    if (typeof attrs.src !== 'string' || !attrs.src.startsWith(ATTACHMENT_SCHEME)) {
      delete attrs.src;
    }
    return ['img', attrs];
  },
  addNodeView() {
    const { HTMLAttributes, resolveImageSrc, onImageMounted, onImageDestroyed } = this.options;
    return ({ node }) => {
      const img = document.createElement('img');
      const apply = (current: typeof node) => {
        const attrs = mergeAttributes(HTMLAttributes, current.attrs);
        const filename = attachmentFilename(typeof attrs.src === 'string' ? attrs.src : null);
        if (filename) {
          if (img.dataset.attachment !== filename) {
            img.dataset.attachment = filename;
            img.removeAttribute('src');
          }
          resolveImageSrc?.(img);
        } else {
          delete img.dataset.attachment;
          if (img.hasAttribute('src')) img.removeAttribute('src');
        }
        if (typeof attrs.alt === 'string') img.alt = attrs.alt;
        else img.removeAttribute('alt');
        if (typeof attrs.title === 'string') img.title = attrs.title;
        else img.removeAttribute('title');
      };
      apply(node);
      onImageMounted?.(img);
      return {
        dom: img,
        update(updatedNode) {
          if (updatedNode.type !== node.type) return false;
          apply(updatedNode);
          return true;
        },
        destroy() {
          onImageDestroyed?.(img);
        },
      };
    };
  },
});

/** Transaction origin of restoring an earlier version: the editor's undo takes it back in one step. */
export const VERSION_ORIGIN = 'version-restore';

/** The undo history of a document's text, which restoring a version is one step of. */
export function textUndoManager(editor: Editor): Y.UndoManager | null {
  for (const plugin of editor.state.plugins) {
    const state = plugin.getState(editor.state) as { undoManager?: unknown } | undefined;
    if (state?.undoManager instanceof Y.UndoManager) return state.undoManager;
  }
  return null;
}

interface CreateYjsTiptapEditorOptions {
  element: HTMLElement;
  ydoc: Y.Doc;
  canEdit: boolean;
  /** Adds a picture at a place in the document, or where the cursor is. */
  handleImageUpload: (file: File, at?: number) => void | Promise<void>;
  resolveImageSrc: (img: HTMLImageElement) => void;
  /** Where this browser loads an attachment from, for copying pictures out. */
  attachmentUrl: (filename: string) => string | undefined;
  /** Stores a pasted picture in the document and returns its attachment name. */
  storeImage: (file: File) => Promise<string>;
  /** Shows a short message to the person editing. */
  onNotice: (message: string) => void;
  onCommentsState: (state: CommentsState) => void;
  /** Ctrl+K or ⌘K: the person wants to add or change a link. */
  onLinkShortcut: () => void;
  /** Others who have the document open: their cursors and selections show, coloured and named. */
  presence?: LivePresence;
}

/**
 * Puts a picture in the document, at a place or where the cursor is, and the
 * cursor on the line below it, so that typing on does not replace it.
 */
export function insertPicture(editor: Editor, attrs: { src: string; alt: string }, at?: number): void {
  const chain = editor.chain().focus();
  if (at === undefined) chain.setImage(attrs).run();
  else chain.insertContentAt(Math.min(at, editor.state.doc.content.size), { type: 'image', attrs }).run();
  // Each picture is stored under a name of its own, so its address finds it.
  let end = -1;
  editor.state.doc.descendants((node, pos) => {
    if (end < 0 && node.type.name === 'image' && node.attrs.src === attrs.src) end = pos + node.nodeSize;
    return end < 0;
  });
  if (end < 0) return;
  const tr = editor.state.tr;
  if (!tr.doc.resolve(end).nodeAfter?.isTextblock) tr.insert(end, editor.schema.nodes.paragraph.create());
  editor.view.dispatch(tr.setSelection(TextSelection.create(tr.doc, end + 1)).scrollIntoView());
}

/**
 * Where someone else is writing: a line in their colour with their name on a
 * flag. It is one empty inline element and the flag is drawn by CSS, so
 * nothing of it is part of the document's text: not in what is copied, found
 * or read aloud, and no line break where it stands.
 */
function otherCaret(user: { name: string; color: string; key?: string }): HTMLElement {
  const caret = document.createElement('span');
  caret.className = 'collaboration-carets__caret';
  caret.setAttribute('aria-hidden', 'true');
  caret.dataset.name = user.name;
  // Going to someone from the header finds their caret by their device.
  if (user.key) caret.dataset.key = user.key;
  caret.style.borderColor = user.color;
  caret.style.setProperty('--caret-color', user.color);
  return caret;
}

interface YjsTiptapEditorSetup {
  editor: Editor;
  commentsStore: CommentsStore;
  /** Re-resolves only currently mounted image elements when new attachments arrive. */
  resolveImages: () => void;
}

export function createYjsTiptapEditor(options: CreateYjsTiptapEditorOptions): YjsTiptapEditorSetup {
  const commentsStore = createCommentsStore(options.ydoc);
  const unsubComments = commentsStore.subscribe(options.onCommentsState);
  const mountedImages = new Set<HTMLImageElement>();
  const editor = new Editor({
    element: options.element,
    extensions: [
      // A click on a link while writing puts the cursor in it; the link opens from the bubble that then shows.
      StarterKit.configure({
        undoRedo: false,
        link: {
          openOnClick: false,
          isAllowedUri: (url) => isAllowedDocumentLinkUri(url),
        },
      }),
      Placeholder.configure({ placeholder: options.canEdit ? 'Start writing…' : '' }),
      Collaboration.configure({ document: options.ydoc, yUndoOptions: { trackedOrigins: [VERSION_ORIGIN] } }),
      ...(options.presence ? [CollaborationCaret.configure({
        provider: { awareness: options.presence.awareness },
        user: { ...options.presence.user, name: options.presence.user.name || 'Someone' },
        render: otherCaret,
      })] : []),
      // data: pictures are accepted on paste only to be stored as attachments at once.
      SafeDocumentImage.configure({
        inline: false,
        allowBase64: true,
        resolveImageSrc: options.resolveImageSrc,
        onImageMounted: (img) => { mountedImages.add(img); },
        onImageDestroyed: (img) => { mountedImages.delete(img); },
      }),
      TableKit.configure({ table: { resizable: options.canEdit } }),
      TextAlign.configure({ types: ['heading', 'paragraph'] }),
      TextStyle,
      Color,
      Highlight.configure({ multicolor: true }),
      CommentMark.configure({
        HTMLAttributes: {
          class: 'comment-highlight',
        },
      }),
    ],
    editable: options.canEdit,
    editorProps: {
      attributes: {
        class: 'document-body focus:outline-none',
      },
      handleKeyDown: (_view, event) => {
        if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k') return false;
        event.preventDefault();
        options.onLinkShortcut();
        return true;
      },
      handlePaste: (_view, event) => {
        const files = imageFiles(event.clipboardData);
        const pastedHtml = event.clipboardData?.getData('text/html');
        if (files.length > 0 && htmlIsOnlyPictures(pastedHtml)) {
          event.preventDefault();
          void addFiles(files);
          return true;
        }
        // Text with pictures: let the editor paste it, then bring only the pasted pictures in.
        const pastedSources = htmlForeignImageSources(pastedHtml);
        if (pastedSources.size > 0) bringPicturesIn(pastedSources);
        return false;
      },
      handleDrop: (view, event, _slice, moved) => {
        if (moved) return false;
        const files = imageFiles(event.dataTransfer);
        if (files.length > 0) {
          event.preventDefault();
          void addFiles(files, view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos);
          return true;
        }
        if (event.dataTransfer?.files.length) {
          event.preventDefault();
          options.onNotice('Only pictures can be dropped into a document.');
          return true;
        }
        const droppedSources = htmlForeignImageSources(event.dataTransfer?.getData('text/html'));
        if (droppedSources.size > 0) bringPicturesIn(droppedSources);
        return false;
      },
    },
  });

  // The editor fills the clipboard as the copy event passes its own element;
  // this listener sits on the element around it and runs just after, to name
  // pictures by where they can be fetched from.
  const nameCopiedPictures = (event: ClipboardEvent): void => {
    const html = event.clipboardData?.getData('text/html');
    if (!html || !event.clipboardData) return;
    const rewritten = rewriteCopiedHtml(html, options.attachmentUrl, window.location.href);
    if (rewritten === html) return;
    event.clipboardData.setData('text/html', rewritten);
    writePictures(rewritten, event.clipboardData.getData('text/plain'));
  };

  /**
   * Other apps cannot load a picture from where this browser shows it, so a
   * copy with pictures is written again with the pictures themselves: inline
   * in the HTML, and as a PNG picture when there is one. The write is asked
   * for now, while the copy is the person's own act; what the copy event put
   * on the clipboard stays when the browser does not allow it.
   */
  function writePictures(html: string, text: string): void {
    if (typeof ClipboardItem === 'undefined' || typeof navigator.clipboard?.write !== 'function') return;
    const made = import('./copiedPictures');
    const pictures = (html.match(/data-iris-attachment="/g) ?? []).length;
    const items: Record<string, Blob | Promise<Blob>> = {
      'text/html': made.then(copied => copied.inlinePictures(html)).then(inline => new Blob([inline], { type: 'text/html' })),
    };
    if (text) items['text/plain'] = new Blob([text], { type: 'text/plain' });
    if (pictures === 1) items['image/png'] = made.then(copied => copied.firstPicturePng(html));
    navigator.clipboard.write([new ClipboardItem(items)]).catch((error: unknown) => {
      console.warn('[Document] Pictures were copied as links only:', error);
    });
  }
  options.element.addEventListener('copy', nameCopiedPictures);
  options.element.addEventListener('cut', nameCopiedPictures);

  /** The first picture goes where it was dropped, the others after it. */
  async function addFiles(files: File[], at?: number): Promise<void> {
    for (const [index, file] of files.entries()) await options.handleImageUpload(file, index === 0 ? at : undefined);
  }

  function bringPicturesIn(allowedSources: ReadonlySet<string>): void {
    // After the editor has put the pasted content in place.
    setTimeout(() => {
      void importForeignImages(editor, {
        store: options.storeImage,
        allowedSources,
        onMissing: (count) => options.onNotice(count === 1
          ? 'One picture could not be copied.'
          : `${count} pictures could not be copied.`),
      });
    }, 0);
  }

  const resolveImages = (): void => {
    for (const img of mountedImages) options.resolveImageSrc(img);
  };

  const editorOriginalDestroy = editor.destroy.bind(editor);
  editor.destroy = () => {
    mountedImages.clear();
    options.element.removeEventListener('copy', nameCopiedPictures);
    options.element.removeEventListener('cut', nameCopiedPictures);
    unsubComments();
    editorOriginalDestroy();
  };

  return { editor, commentsStore, resolveImages };
}
