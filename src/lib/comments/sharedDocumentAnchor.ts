import type { Editor } from '@tiptap/core';
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from '@tiptap/y-tiptap';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { encodeRelativePosition, decodeRelativePosition } from 'yjs';
import type { CommentAnchor } from '../../drive/guestCommentProtocol';

export function documentCommentAnchor(editor: Editor): CommentAnchor | undefined {
  const { state, view } = editor;
  const native = view.dom.ownerDocument.getSelection();
  let { from, to } = state.selection;
  if (native?.anchorNode && native.focusNode && view.dom.contains(native.anchorNode) && view.dom.contains(native.focusNode)) {
    const a = view.posAtDOM(native.anchorNode, native.anchorOffset);
    const b = view.posAtDOM(native.focusNode, native.focusOffset);
    from = Math.min(a,b);
    to = Math.max(a,b);
  }
  const quote = state.doc.textBetween(from, to, ' ').trim().slice(0, 512);
  const sync = ySyncPluginKey.getState(state);
  if (!quote || !sync?.binding) return;
  const encode = (pos: number) => bytesToHex(encodeRelativePosition(absolutePositionToRelativePosition(pos, sync.type, sync.binding.mapping)));
  return { kind: 'document', quote, from: encode(from), to: encode(to) };
}

export function goToDocumentComment(editor: Editor, anchor: CommentAnchor): void {
  if (anchor.kind !== 'document') return;
  const sync = ySyncPluginKey.getState(editor.state);
  if (!sync?.binding) return;
  try {
    const at = (encoded: string) => relativePositionToAbsolutePosition(sync.doc, sync.type, decodeRelativePosition(hexToBytes(encoded)), sync.binding.mapping);
    const from = at(anchor.from), to = at(anchor.to);
    if (from !== null && to !== null && to > from) editor.chain().focus().setTextSelection({ from, to }).scrollIntoView().run();
  } catch { /* An unsupported anchor still retains its quoted text. */ }
}
