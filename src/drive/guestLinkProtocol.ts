import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { finalizeEvent, getPublicKey, nip44, verifyEvent, type Event } from 'nostr-tools';
import { KIND_DRIVE_ROOT, type SharedFolder, type ShareAccessGrant } from './protocolTypes';
import { driveRootDTag } from './protocolRoots';

export const GUEST_LINK_LABEL = 'iris-drive/guest-link/v2';
export const COMMENT_LINK_LABEL = 'iris-drive/comment-link/v2';
export type GuestRole = 'reader' | 'editor' | 'commenter';
export const linkMode = (link: { comment?: true; role: 'reader' | 'editor' }): GuestRole => link.comment ? 'commenter' : link.role;
const GRANT = 'iris-drive/guest-grant/v2/';
const WRITER = 'iris-drive/guest-writer/v2/';
const ROOM = utf8ToBytes('iris-drive/guest-room/v2\0');
const MAX_ENVELOPE = 100_000;

export function guestGrants(folder: SharedFolder): Map<string, GuestRole> {
  const links = new Map<string, GuestRole>();
  for (const grant of folder.access?.grants ?? []) {
    if (isGuestGrant(grant) && grant.target.type === 'pubkey'
      && !folder.access?.devices?.[grant.target.pubkey] && !folder.access?.tombstones?.[grant.target.pubkey]) {
      links.set(grant.target.pubkey, grant.display_name === COMMENT_LINK_LABEL ? 'commenter' : grant.role as GuestRole);
    }
  }
  return links;
}

export function isGuestGrant(grant: ShareAccessGrant): boolean {
  return grant.target.type === 'pubkey' && (grant.display_name === GUEST_LINK_LABEL || (grant.display_name === COMMENT_LINK_LABEL && grant.role === 'reader'))
    && grant.status === 'active' && (grant.role === 'reader' || grant.role === 'editor');
}

export function guestRoom(epoch: Uint8Array) {
  if (epoch.length !== 32) throw new Error('Invalid shared folder epoch');
  const secret = sha256(concatBytes(ROOM, epoch));
  return { secret, topic: bytesToHex(sha256(secret)) };
}
export type GuestRoom = ReturnType<typeof guestRoom>;
export type GuestProof = { grant: Event; announcement: Event; root?: Event };

export function makeGuestProof(shareId: string, link: Uint8Array, device: Uint8Array, outer: string): GuestProof {
  const deviceKey = getPublicKey(device);
  const proof = (d: string, key: Uint8Array) => finalizeEvent({
    kind: KIND_DRIVE_ROOT, created_at: 0, tags: [['d', d]], content: '',
  }, key);
  return {
    grant: proof(GRANT + shareId + '/' + deviceKey, link),
    announcement: proof(WRITER + shareId + '/' + outer, device),
  };
}

export function sealGuestHead(room: GuestRoom, outer: Uint8Array, proof: GuestProof, at: number): Event {
  const content = nip44.v2.encrypt(JSON.stringify(proof), room.secret);
  if (content.length > MAX_ENVELOPE) throw new Error('Too many recipients for this room head');
  return finalizeEvent({
    kind: KIND_DRIVE_ROOT, created_at: at, tags: [['d', room.topic]], content,
  }, outer);
}

function authentic(event: Event): boolean {
  const { id, kind, tags, pubkey, created_at, content, sig } = event;
  return verifyEvent({ id, kind, tags, pubkey, created_at, content, sig });
}

function hasAddress(event: Event, address: string): boolean {
  return event.kind === KIND_DRIVE_ROOT && event.tags.length === 1 && event.tags[0]?.length === 2
    && event.tags[0][0] === 'd' && event.tags[0][1] === address;
}

/** All role checks use the latest admin ACL. The shared room alone can only read. */
export function readGuestHead(room: GuestRoom, folder: SharedFolder, event: Event): GuestProof | null {
  try {
    if (!hasAddress(event, room.topic) || !event.content || event.content.length > MAX_ENVELOPE || !authentic(event)) return null;
    const { grant, announcement, root } = JSON.parse(nip44.v2.decrypt(event.content, room.secret)) as GuestProof;
    const links = guestGrants(folder);
    const writer = announcement.pubkey;
    if (links.get(grant.pubkey) !== 'editor' || links.has(writer) || folder.access?.tombstones?.[writer]
      || !hasAddress(grant, GRANT + folder.share_id + '/' + writer) || grant.created_at !== 0 || grant.content !== '' || !authentic(grant)
      || !hasAddress(announcement, WRITER + folder.share_id + '/' + event.pubkey) || announcement.created_at !== 0
      || announcement.content !== '' || !authentic(announcement)) return null;
    if (root !== undefined && (root.kind !== KIND_DRIVE_ROOT || root.pubkey !== writer
      || root.tags.filter(tag => tag[0] === 'd').length !== 1
      || root.tags.find(tag => tag[0] === 'd')?.[1] !== driveRootDTag(folder.share_id, 'main') || !authentic(root))) return null;
    return { grant, announcement, ...(root && { root }) };
  } catch {
    return null;
  }
}
