import { derived, get } from 'svelte/store';
import { editRoomOf, folderRestrictedEditors, linkShareOf, linkShares, linkSubjectAt } from '../../drive/linkShares';
import { grantForVisitor } from '../../drive/documentEditLink';
import { activeNostrIdentityRootScope } from '../../drive/profileRoute';
import { acceptedShares } from '../../drive/shareLibrary';
import { nostrStore } from '../../nostr';
import type { RouteInfo } from '../../utils/route';
import { isTreeLinkKey } from '../treeLinkKey';
import { EditLinkChannel, type LinkContribution } from './editLinkChannel';

interface DocumentAccess {
  setChannel(channel?: EditLinkChannel): void;
  ownerCanWrite(): boolean;
  present(): boolean;
  onPermission(write: boolean): void;
  onSave(state: 'unsaved' | 'saving' | 'saved' | 'error'): void;
  contribute(change: LinkContribution, allowed: () => boolean): Promise<void>;
}

/** Follow a verified visitor grant or the owner's current grant while this document is open. */
export function watchDocumentEditLink(route: RouteInfo, original: boolean, doc: DocumentAccess): () => void {
  if (route.isPermalink || !route.npub || !route.treeName || !route.path.length) return () => {};
  const target = { scope: route.npub, path: [...route.path] };
  const visitor = !original && route.path.length === 1
    ? grantForVisitor({ npub: route.npub, tree: route.treeName, name: route.path[0]! }, route.params.get('e') ?? '') : null;
  if (!original && !visitor) return () => {};
  const accountAtOpen = nostrStore.getState().pubkey;
  let active = '';
  let channel: EditLinkChannel | undefined;
  const stop = derived([linkShares, acceptedShares, nostrStore], ([$links, $shares, $nostr]) => {
    const profile = activeNostrIdentityRootScope($nostr);
    const subject = original && linkSubjectAt(target, profile, $shares);
    const record = subject ? linkShareOf(subject.path, profile, $links, subject.share) : null;
    const room = visitor ?? (record?.edit ? editRoomOf(record) : null);
    return { room, record, readKey: visitor ? route.params.get('k') : record?.key, sameAccount: $nostr.pubkey === accountAtOpen };
  }).subscribe(({ room, record, readKey, sameAccount }) => {
    const id = room && isTreeLinkKey(readKey) && sameAccount ? room.topic : '';
    if (active === id) return;
    channel?.destroy();
    channel = undefined;
    doc.setChannel(undefined);
    active = id;
    if (!id || !room || !isTreeLinkKey(readKey)) return;
    channel = new EditLinkChannel({
      room, readKey, visitor: !!visitor,
      allows: editor => {
        if (!doc.present() || nostrStore.getState().pubkey !== accountAtOpen) return false;
        if (visitor) return true;
        const current = get(linkShares).find(item => item.profile === record?.profile && item.npub === record?.npub && item.tree === record?.tree);
        return !!current?.edit && current.access === 'link' && current.edit.secret === room.secret &&
          !current.blockedEditors?.includes(editor) && !folderRestrictedEditors(current, get(acceptedShares)).includes(editor) && doc.ownerCanWrite();
      },
      onPermission: write => doc.onPermission(!!visitor && write),
      onSave: state => { if (visitor) doc.onSave(state); },
      onContribution: change => doc.contribute(change, () => active === id && !!channel?.accepts(change.editor)),
    });
    doc.setChannel(channel);
  });
  return () => { stop(); channel?.destroy(); channel = undefined; doc.setChannel(undefined); };
}
