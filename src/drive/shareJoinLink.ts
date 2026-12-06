import { getPublicKey, verifyEvent, type Event } from 'nostr-tools';
import type { AcceptedShareRecord } from './shareLibrary';
import type {
  NostrIdentityId,
  ShareAccessSnapshot,
  ShareRole,
  SharedFolder,
} from './protocolTypes';
import { guestGrants, linkMode } from './guestLinkProtocol';
import { base64UrlEncode } from './protocolJson';
import { buildDeviceNotes, deviceNoteDTag, readDeviceNote } from './deviceNotes';
import { projectSharedFolderKeys, snapshotMembers } from './protocolShareSnapshot';
import { validateShareAccessUpdate } from './protocolShareSnapshotValidation';

/** v2 links grant bearer access through the administrator's signed snapshot. */
export const SHARE_JOIN_ROUTE = '/share-join/';
/** Tells a person's devices that a folder was shared with them directly. */
export const SHARE_ADDED_LABEL = 'iris-drive/share-added';

/** What a device is told when it is added to a folder directly. */
export interface ShareAddedNotice {
  v: 1;
  share_id: NostrIdentityId;
  owner_profile_id: NostrIdentityId;
  name: string;
  role: Exclude<ShareRole, 'admin'>;
}

/** Anchor for adopting a directly-shared folder from an admin's signed snapshot. */
export interface ShareAnchor {
  share_id: NostrIdentityId;
  owner_profile_id: NostrIdentityId;
  admin: string;
  name: string;
  role: Exclude<ShareRole, 'admin'>;
}

/**
 * One notice per device, readable only by that device: relays and anyone
 * else see a label and the device it is for, not which folder, its name or
 * who shares it.
 */
export function buildShareAddedNotices(
  signerSecretKey: Uint8Array,
  notice: ShareAddedNotice,
  devicePubkeys: string[],
  createdAt: number,
): Event[] {
  return buildDeviceNotes(signerSecretKey, SHARE_ADDED_LABEL, [notice.share_id], notice, devicePubkeys, createdAt);
}

/** The notice, if the event is one for this device and reads as one; otherwise null. */
export function readShareAddedNotice(event: Event, deviceSecretKey: Uint8Array): ShareAddedNotice | null {
  if (event.content.length > 4096 || !verifyEvent(event)) return null;
  const note = readDeviceNote(event, SHARE_ADDED_LABEL, deviceSecretKey);
  const notice = (note?.payload ?? {}) as Partial<ShareAddedNotice>;
  if (notice.v !== 1 || !UUID.test(notice.share_id ?? '') || !UUID.test(notice.owner_profile_id ?? '')
    || notice.share_id === notice.owner_profile_id
    || (notice.role !== 'editor' && notice.role !== 'reader') || typeof notice.name !== 'string'
    || note?.dTag !== deviceNoteDTag(SHARE_ADDED_LABEL, [notice.share_id!], getPublicKey(deviceSecretKey))) {
    return null;
  }
  return { v: 1, share_id: notice.share_id!, owner_profile_id: notice.owner_profile_id!, name: notice.name.slice(0, 200), role: notice.role };
}

export interface ShareJoinLink {
  v: 2;
  share_id: NostrIdentityId;
  owner_profile_id: NostrIdentityId;
  /** The admin device whose signed access list the visitor trusts. */
  admin: string;
  name: string;
  role: Exclude<ShareRole, 'admin'>;
  /** Bearer capability marker (`true` for v2 links). */
  guest: true;
  comment?: true;
  /** The link's own secret key, hex. */
  key: string;
  /** A document to open inside the folder. */
  doc?: string;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const HEX32 = /^[0-9a-f]{64}$/;

const publicKeys = new WeakMap<object, { key: string; pubkey: string }>();
export function shareJoinLinkPubkey(link: Pick<ShareJoinLink, 'key'>): string {
  const cached = publicKeys.get(link);
  if (cached?.key === link.key) return cached.pubkey;
  const pubkey = getPublicKey(hexToBytes(link.key));
  publicKeys.set(link, { key: link.key, pubkey });
  return pubkey;
}

export function activeGuestLinks(record: AcceptedShareRecord, grants = guestGrants(record.folder)): ShareJoinLink[] {
  return (record.opened_links ?? []).filter(link => {
    if (link.v !== 2 || link.share_id !== record.share_id || link.owner_profile_id !== record.folder.owner_profile_id) return false;
    try {
      return grants.get(shareJoinLinkPubkey(link)) === linkMode(link);
    } catch {
      return false;
    }
  });
}

export function encodeShareJoinLink(link: ShareJoinLink, origin: string): string {
  const payload = base64UrlEncode(new TextEncoder().encode(JSON.stringify(link)));
  return `${origin.replace(/\/+$/, '')}/#${SHARE_JOIN_ROUTE}${payload}`;
}

export function parseShareJoinLink(input: string): ShareJoinLink {
  const payload = input.includes(SHARE_JOIN_ROUTE) ? input.split(SHARE_JOIN_ROUTE)[1]! : input.trim();
  let base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
  base64 += '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = JSON.parse(new TextDecoder().decode(
    Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)),
  )) as Record<string, unknown>;
  if (raw?.v === 1) {
    throw new Error('This older invite link is no longer supported. Ask for a new link.');
  }
  const link = raw as unknown as ShareJoinLink;
  if (link.v !== 2 || link.guest !== true || !UUID.test(link.share_id) || !UUID.test(link.owner_profile_id)
    || link.share_id === link.owner_profile_id
    || !HEX32.test(link.admin) || !HEX32.test(link.key) || typeof link.name !== 'string'
    || (link.comment !== undefined && !(link.role === 'reader' && link.comment === true))
    || (link.role !== 'editor' && link.role !== 'reader')
    || (link.doc !== undefined && (typeof link.doc !== 'string' || link.doc.includes('/')))) {
    throw new Error('This link is not valid');
  }
  try { shareJoinLinkPubkey(link); } catch { throw new Error('This link is not valid'); }
  return link;
}

/**
 * The visitor's side: turn the admin's signed access list into a folder this
 * device can open with a v2 link. Only a list signed by the admin named in
 * the link is accepted as the starting point.
 */
export function folderFromAccessEventForJoin(
  link: ShareJoinLink,
  event: Event,
  _appKeyPubkey?: string,
): SharedFolder | null {
  if (link.v !== 2 || link.guest !== true) return null;
  const folder = signedJoinFolder(link, event);
  if (!folder?.access) return null;
  if (guestGrants(folder).get(shareJoinLinkPubkey(link)) !== linkMode(link)) return null;
  return folder;
}

/** Adopt a directly-shared folder once its admin's signed access list includes this device. */
export function folderFromAccessEventForDirectMember(
  anchor: ShareAnchor,
  event: Event,
  appKeyPubkey: string,
): SharedFolder | null {
  const folder = signedAnchorFolder(anchor, event);
  if (!folder?.access) return null;
  const device = folder.access.devices?.[appKeyPubkey];
  if (!device?.profile_id || device.profile_id === anchor.share_id || !projectSharedFolderKeys(folder).active_facets[appKeyPubkey]) {
    return null;
  }
  const member = snapshotMembers(folder.access)[device.profile_id];
  if (!member || member.status !== 'active') return null;
  return { ...folder, local_role: member.role };
}

function signedAnchorFolder(anchor: ShareAnchor, event: Event): SharedFolder | null {
  if (event.pubkey !== anchor.admin || anchor.share_id === anchor.owner_profile_id) return null;
  let access: ShareAccessSnapshot;
  try {
    access = JSON.parse(event.content) as ShareAccessSnapshot;
  } catch {
    return null;
  }
  const folder: SharedFolder = {
    share_id: anchor.share_id,
    owner_profile_id: anchor.owner_profile_id,
    source_path: '',
    display_name: anchor.name,
    local_role: anchor.role,
    access,
    pending_invites: {},
    app_key_roots: {},
  };
  try {
    folder.access = validateShareAccessUpdate(folder, event);
  } catch {
    return null;
  }
  return folder;
}

/** The link pins the issuer. A room capability can never impersonate a folder administrator. */
export function signedJoinFolder(link: ShareJoinLink, event: Event): SharedFolder | null {
  const folder = signedAnchorFolder(link, event);
  if (!folder?.access) return null;
  const owner = snapshotMembers(folder.access)[link.owner_profile_id];
  if (owner?.role !== 'admin' || owner.status !== 'active') return null;
  return folder;
}

/** Bootstrap from the pinned issuer, then follow newer changes made by administrators
 * authorized by that ACL. Two devices of the owner have distinct relay slots. */
export function latestGuestAccess(link: ShareJoinLink, events: Event[]): { folder: SharedFolder; event: Event } | null {
  const sorted = [...new Map(events.map(event => [event.id, event])).values()]
    .sort((a, b) => a.created_at - b.created_at || b.id.localeCompare(a.id));
  let latest: { folder: SharedFolder; event: Event } | null = null;
  for (const event of sorted) {
    if (event.pubkey === link.admin) {
      const folder = signedJoinFolder(link, event);
      if (folder) latest = { folder, event };
    } else if (latest) {
      try {
        const previous: SharedFolder = latest.folder;
        const access = validateShareAccessUpdate(previous, event);
        if (access.updated_at > previous.access!.updated_at) latest = { folder: { ...previous, access }, event };
      } catch {
        // Untrusted signers and malformed snapshots cannot bootstrap a different ACL.
      }
    }
  }
  return latest;
}

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/.{2}/g) ?? [], (byte) => Number.parseInt(byte, 16));
}
