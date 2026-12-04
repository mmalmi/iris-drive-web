import { get } from 'svelte/store';
import { getCurrentNostrIdentitySession, getSecretKey } from '../nostr/auth';
import { acceptedShares, isOwnShare, type AcceptedShareRecord } from './shareLibrary';
import { projectSharedFolderKeys } from './protocolShareSnapshot';
import { activeShareKeyRecipients, shareMembers, sharedFolderAuthorizedWriterPubkeys } from './protocol';
import { hexToBytes } from '@noble/hashes/utils.js';
import { guestGrants, linkMode } from './guestLinkProtocol';
import { openGuestRooms, guestWriterKeys } from './guestRooms';
import { activeGuestLinks } from './shareJoinLink';
import { driveRootPath } from './setup';

/**
 * Where a shared folder is reached from, outermost first: My Drive and the
 * folders above it for one this profile shared, Shared with me for others'.
 */
export function shareLocation(record: Pick<AcceptedShareRecord, 'folder' | 'local_profile_id'>): { name: string; href: string }[] {
  if (!isOwnShare(record)) return [{ name: 'Shared with me', href: '#/shared-with-me' }];
  const root = `#${driveRootPath(record.local_profile_id)}`;
  const above = (record.folder.source_path ?? '').split('/').filter(Boolean).slice(0, -1);
  return [
    { name: 'My Drive', href: root },
    ...above.map((name, depth) => ({
      name,
      href: `${root}/${above.slice(0, depth + 1).map(encodeURIComponent).join('/')}`,
    })),
  ];
}

export function activeShareScope(
  scope: string | null | undefined,
  state?: { isLoggedIn: boolean; pubkey: string | null },
  records: AcceptedShareRecord[] = get(acceptedShares),
) {
  const session = getCurrentNostrIdentitySession();
  if (!scope || !session || session.status !== 'active'
    || scope === session.profileId
    || (state && (!state.isLoggedIn || state.pubkey !== session.appKeyPubkey))) return null;
  const record = records.find((item) => item.share_id === scope && item.local_profile_id === session.profileId);
  if (!record) return null;
  const projection = projectSharedFolderKeys(record.folder);
  const facet = projection.active_facets[session.appKeyPubkey];
  const grants = guestGrants(record.folder);
  const links = activeGuestLinks(record, grants);
  if (!facet?.capabilities?.can_decrypt_secret_epochs && !links.length) return null;
  const members = shareMembers(record.folder, projection);
  const directWriters = sharedFolderAuthorizedWriterPubkeys(record.folder, projection, members);
  const editorLink = links.find(link => linkMode(link) === 'editor');
  const commenterLink = links.find(link => linkMode(link) === 'commenter');
  const linkKeys = links.map(link => hexToBytes(link.key));
  const ownKey = grants.size ? getSecretKey() : null;
  const rooms = ownKey ? openGuestRooms(record.folder, [ownKey, ...linkKeys]) : [];
  const guestWriters = guestWriterKeys(record.folder);
  if (editorLink && !guestWriters.includes(session.appKeyPubkey)) guestWriters.push(session.appKeyPubkey);
  return {
    record, editorLink, commenterLink, linkKeys, rooms, directWriters, guestWriters,
    canWrite: Boolean(facet?.capabilities?.can_write_roots || editorLink),
    writers: [...new Set([...directWriters, ...guestWriters])].sort(),
    recipients: [...new Set([...activeShareKeyRecipients(record.folder, projection, members), ...grants.keys()])].sort(),
    epoch: Math.max(0, ...Object.keys(projection.secret_epochs).map(Number)),
  };
}
