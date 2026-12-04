import { finalizeEvent, getPublicKey, verifyEvent, type Event } from 'nostr-tools';
import type { AcceptedShareRecord } from './shareLibrary';
import type {
  NostrIdentityId,
  ShareAccessSnapshot,
  ShareRecipient,
  ShareRecipientProfileEvidence,
  ShareRole,
  SharedFolder,
} from './protocolTypes';
import { KIND_DRIVE_ROOT } from './protocolTypes';
import { guestGrants, linkMode } from './guestLinkProtocol';
import { base64UrlEncode } from './protocolJson';
import { buildDeviceNotes, deviceNoteDTag, readDeviceNote } from './deviceNotes';
import {
  parseNostrIdentityFacetAcceptanceEvent,
  parseNostrIdentityRosterOpEvent,
} from './protocolProfileEvents';
import { projectNostrIdentityRoster } from './protocolProfileProjection';
import { shareRoleRank } from './protocolShareBase';
import { projectSharedFolderKeys, snapshotMembers } from './protocolShareSnapshot';
import { validateShareAccessUpdate } from './protocolShareSnapshotValidation';
import {
  resolveShareRecipientFromEvidence,
  shareRecipientsForResolvedRecipient,
} from './protocolShareRecipients';

/** Legacy invitations enroll a named member; v2 links grant access to the bearer. */
export const SHARE_JOIN_LABEL = 'iris-drive/share-join';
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
  v: 1 | 2;
  share_id: NostrIdentityId;
  owner_profile_id: NostrIdentityId;
  /** The admin device whose signed access list the visitor trusts. */
  admin: string;
  name: string;
  role: Exclude<ShareRole, 'admin'>;
  /** New guest grants end when the owner removes this link. */
  guest?: true;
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
  const link = JSON.parse(new TextDecoder().decode(
    Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)),
  )) as ShareJoinLink;
  if ((link.v !== 1 && !(link.v === 2 && link.guest === true)) || !UUID.test(link.share_id) || !UUID.test(link.owner_profile_id)
    || link.share_id === link.owner_profile_id
    || !HEX32.test(link.admin) || !HEX32.test(link.key) || typeof link.name !== 'string'
    || (link.comment !== undefined && !(link.v === 2 && link.role === 'reader' && link.comment === true))
    || (link.guest !== undefined && link.guest !== true)
    || (link.role !== 'editor' && link.role !== 'reader')
    || (link.doc !== undefined && (typeof link.doc !== 'string' || link.doc.includes('/')))) {
    throw new Error('This link is not valid');
  }
  try { shareJoinLinkPubkey(link); } catch { throw new Error('This link is not valid'); }
  return link;
}

function joinRequestDTag(shareId: string, requesterPubkey: string): string {
  return `iris-drive/share-join/${shareId}/${requesterPubkey}`;
}

/** One request per requesting device; sending it again replaces the earlier one. */
export function buildShareJoinRequest(
  link: ShareJoinLink,
  evidence: ShareRecipientProfileEvidence,
  requestedAt: number,
): Event {
  if (link.v !== 1) throw new Error('This link opens privately');
  const requester = evidence.representative_pubkey ?? '';
  if (!HEX32.test(requester)) throw new Error('Missing device key');
  return finalizeEvent({
    kind: KIND_DRIVE_ROOT,
    created_at: requestedAt,
    content: JSON.stringify(evidence),
    tags: [
      ['d', joinRequestDTag(link.share_id, requester)],
      ['l', SHARE_JOIN_LABEL],
      ['i', link.share_id],
    ],
  }, hexToBytes(link.key));
}

export function shareJoinRequestFilter(linkPubkeys: string[]) {
  return { kinds: [KIND_DRIVE_ROOT], authors: linkPubkeys, '#l': [SHARE_JOIN_LABEL] };
}

/**
 * Check a request against the link it claims to come from and return the
 * devices to add. Every signature inside the request is checked again here:
 * nothing in it is taken on trust.
 */
export function shareRecipientsFromJoinRequest(
  link: ShareJoinLink,
  event: Event,
): { recipients: ShareRecipient[]; profileId: NostrIdentityId; requester: string; genesisId: string; genesisSigner: string } {
  if (event.kind !== KIND_DRIVE_ROOT || event.pubkey !== shareJoinLinkPubkey(link) || !verifyEvent(event)
    || !event.tags.some(([name, value]) => name === 'l' && value === SHARE_JOIN_LABEL)) {
    throw new Error('Request was not made with this link');
  }
  const claimed = JSON.parse(event.content) as ShareRecipientProfileEvidence;
  const requester = (claimed.representative_pubkey ?? '').toLowerCase();
  const dTag = event.tags.find(([name]) => name === 'd')?.[1];
  if (!HEX32.test(requester) || dTag !== joinRequestDTag(link.share_id, requester)) {
    throw new Error('Request does not match this folder');
  }
  const evidence: ShareRecipientProfileEvidence = {
    profile_id: claimed.profile_id,
    representative_pubkey: requester,
    display_name: typeof claimed.display_name === 'string' ? claimed.display_name.slice(0, 80) : undefined,
    roster_ops: (claimed.roster_ops ?? []).map((op) => parseNostrIdentityRosterOpEvent(JSON.parse(op.event_json))),
    acceptances: (claimed.acceptances ?? [])
      .map((acceptance) => parseNostrIdentityFacetAcceptanceEvent(JSON.parse(acceptance.event_json))),
  };
  const resolved = resolveShareRecipientFromEvidence(evidence);
  if (resolved.profile_id === link.owner_profile_id) {
    throw new Error('Request cannot claim the folder owner profile');
  }
  if (!resolved.app_pubkeys.includes(requester)) throw new Error('Requesting device is not part of the profile');
  const projection = projectNostrIdentityRoster(resolved.profile_id, evidence.roster_ops ?? []);
  const origin = evidence.roster_ops?.find(op => op.op_id === projection.accepted_op_ids[0]);
  if (!origin) throw new Error('The profile has no signed initial roster');
  return {
    recipients: shareRecipientsForResolvedRecipient(resolved, link.role),
    profileId: resolved.profile_id,
    requester,
    genesisId: origin.op_id,
    genesisSigner: origin.signer_pubkey,
  };
}

/** Bind a verified join request to the original signed roster, even if each device accepts only its own key. */
export function bindJoinRoster(record: AcceptedShareRecord, request: ReturnType<typeof shareRecipientsFromJoinRequest>): AcceptedShareRecord | null {
  const { profileId, recipients, genesisId, genesisSigner } = request;
  const access = record.folder.access;
  if (!access || profileId === record.folder.owner_profile_id || profileId === record.share_id) return null;
  const devices = access.devices ?? {};
  if (recipients.some(({ app_pubkey }) => access.tombstones?.[app_pubkey]
    || (devices[app_pubkey] && devices[app_pubkey]!.profile_id !== profileId))) return null;
  const pinned = record.join_roster_origins?.[profileId];
  if (pinned) return pinned === genesisId ? record : null;

  const bound = Object.values(devices).filter(device => device.profile_id === profileId);
  if (bound.length && !bound.some(device => device.pubkey === genesisSigner)) {
    // Older records lack an origin. A previously bound device can use its existing rights;
    // only an origin signed by a bound device can establish continuity for a new sibling.
    return recipients.every(({ app_pubkey }) => devices[app_pubkey]?.profile_id === profileId) ? record : null;
  }
  return { ...record, join_roster_origins: { ...record.join_roster_origins, [profileId]: genesisId } };
}

/** Whether a request still needs an admin to act on it. */
export function joinRequestNeedsApproval(
  folder: SharedFolder,
  profileId: NostrIdentityId,
  requester: string,
  options: { linkRole?: Exclude<ShareRole, 'admin'> } = {},
): boolean {
  if (!folder.access) return false;
  if (profileId === folder.owner_profile_id) return false;
  const existing = snapshotMembers(folder.access)[profileId];
  if (existing?.status === 'revoked') return false;
  if (existing && options.linkRole && shareRoleRank(existing.role) > shareRoleRank(options.linkRole)) {
    return false;
  }
  return !projectSharedFolderKeys(folder).active_facets[requester];
}

/**
 * The visitor's side: turn the admin's signed access list into a folder this
 * device can open, once the list includes this device. Only a list signed by
 * the admin named in the link is accepted as the starting point.
 */
export function folderFromAccessEventForJoin(
  link: ShareJoinLink,
  event: Event,
  appKeyPubkey: string,
): SharedFolder | null {
  const folder = signedJoinFolder(link, event);
  if (!folder?.access) return null;
  if (link.v === 2) {
    if (guestGrants(folder).get(shareJoinLinkPubkey(link)) !== linkMode(link)) return null;
    return folder;
  }
  const device = folder.access.devices?.[appKeyPubkey];
  if (!device?.profile_id || device.profile_id === link.share_id || !projectSharedFolderKeys(folder).active_facets[appKeyPubkey]) return null;
  const member = snapshotMembers(folder.access)[device.profile_id];
  if (!member || member.status !== 'active') return null;
  return { ...folder, local_role: member.role };
}

/** The link pins the issuer. A room capability can never impersonate a folder administrator. */
export function signedJoinFolder(link: ShareJoinLink, event: Event): SharedFolder | null {
  if (event.pubkey !== link.admin || link.share_id === link.owner_profile_id) return null;
  let access: ShareAccessSnapshot;
  try {
    access = JSON.parse(event.content) as ShareAccessSnapshot;
  } catch {
    return null;
  }
  const folder: SharedFolder = {
    share_id: link.share_id,
    owner_profile_id: link.owner_profile_id,
    source_path: '',
    display_name: link.name,
    local_role: link.role,
    access,
    pending_invites: {},
    app_key_roots: {},
  };
  try {
    folder.access = validateShareAccessUpdate(folder, event);
  } catch {
    return null;
  }
  const owner = snapshotMembers(folder.access!)[link.owner_profile_id];
  if (link.v === 2 && (owner?.role !== 'admin' || owner.status !== 'active')) return null;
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
