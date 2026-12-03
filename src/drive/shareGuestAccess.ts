import type { NostrIdentityId, ShareRole } from './protocolTypes';
import { projectSharedFolderKeys, snapshotMembers } from './protocolShareSnapshot';
import { shareRoleRank } from './protocolShareBase';
import { addShareRecipients, updateShareGuestRoles } from './shareAdmin';
import { shareJoinLinkPubkey, type ShareJoinLink, type shareRecipientsFromJoinRequest } from './shareJoinLink';
import type { AcceptedShareRecord } from './shareLibrary';

type LinkRole = ShareJoinLink['role'];
type Request = ReturnType<typeof shareRecipientsFromJoinRequest>;
export interface GuestAccess {
  direct?: ShareRole;
  links: Record<string, LinkRole>;
  /** Existing links overridden by the owner's explicit role choice. */
  ignored?: string[];
}

function highest(roles: ShareRole[]): ShareRole | undefined {
  return roles.sort((a, b) => shareRoleRank(b) - shareRoleRank(a))[0];
}

function effective(access: GuestAccess): ShareRole | undefined {
  return highest([...Object.values(access.links), ...(access.direct ? [access.direct] : [])]);
}

function memberRole(record: AcceptedShareRecord, id: string) {
  const member = record.folder.access && snapshotMembers(record.folder.access)[id];
  return member?.status === 'active' ? member.role : undefined;
}

export function hasLinkOnlyAccess(record: AcceptedShareRecord, id: string): boolean {
  const access = record.guest_access?.[id];
  return !!access && !access.direct && !!effective(access) && effective(access) === memberRole(record, id);
}

/** The request evidence has already been verified against the link kept by the issuer. */
export function admitGuest(record: AcceptedShareRecord, link: ShareJoinLink, request: Request, key: Uint8Array, at: number): AcceptedShareRecord {
  const { profileId, requester, knownPubkeys, recipients } = request;
  const snapshot = record.folder.access;
  if (!record.join_links?.some(active => active.guest && active.role === link.role && active.key === link.key)) return record;
  if (!snapshot || profileId === record.folder.owner_profile_id || profileId === record.share_id) return record;
  const member = snapshotMembers(snapshot)[profileId];
  if (member?.status === 'revoked' || snapshot.tombstones?.[requester]) return record;
  const devices = snapshot.devices ?? {};
  const known = Object.values(devices).filter(device => device.profile_id === profileId);
  if (known.length && !known.some(device => knownPubkeys.has(device.pubkey))) return record;
  if (recipients.some(person => devices[person.app_pubkey] && devices[person.app_pubkey]!.profile_id !== profileId)) return record;

  const pubkey = shareJoinLinkPubkey(link);
  const saved = record.guest_access?.[profileId];
  const before = memberRole(record, profileId);
  // Another admin's newer role takes precedence over this device's recorded sources.
  if (saved && (saved.ignored?.includes(pubkey) || effective(saved) !== before)) return record;
  const access = saved ?? { links: {}, direct: before };
  // An invite cannot give an unverified new device the higher rights of a named member.
  const active = projectSharedFolderKeys(record.folder).active_facets;
  if (before && shareRoleRank(before) > shareRoleRank(link.role) && !active[requester]) return record;
  const next: GuestAccess = { ...access, links: { ...access.links, [pubkey]: link.role } };
  const role = effective(next)!;
  const needsDevices = recipients.some(person => !active[person.app_pubkey] && !snapshot.tombstones?.[person.app_pubkey]);
  if (role === before && !needsDevices && (access.links[pubkey] || (access.direct && shareRoleRank(access.direct) >= shareRoleRank(link.role)))) return record;
  const folder = needsDevices || role !== before
    ? addShareRecipients(record.folder, key, recipients.map(person => ({ ...person, role })), at)
    : record.folder;
  return { ...record, folder, guest_access: { ...record.guest_access, [profileId]: next } };
}

/** Choosing a member's role explicitly overrides the guest links issued so far. */
export function keepDirectRole(record: AcceptedShareRecord, id: NostrIdentityId, role: ShareRole): AcceptedShareRecord {
  const ignored = (record.join_links ?? []).filter(link => link.guest).map(shareJoinLinkPubkey);
  return { ...record, guest_access: { ...record.guest_access, [id]: { direct: role, links: {}, ignored } } };
}

/** A direct addition survives every link that also grants this member access. */
export function addDirectRole(record: AcceptedShareRecord, id: string, role: ShareRole): AcceptedShareRecord {
  const access = record.guest_access?.[id];
  if (!access) return record;
  const direct = highest([role, ...(access.direct ? [access.direct] : [])]);
  return { ...record, guest_access: { ...record.guest_access, [id]: { ...access, direct } } };
}

export function withdrawJoinLink(record: AcceptedShareRecord, role: LinkRole, key: Uint8Array, at: number): AcceptedShareRecord {
  const links = record.join_links ?? [];
  const link = links.find(item => item.role === role);
  if (!link) return record;
  const pubkey = shareJoinLinkPubkey(link);
  const guests = { ...record.guest_access };
  const changes = new Map<string, ShareRole | undefined>();
  const members = record.folder.access ? snapshotMembers(record.folder.access) : {};
  for (const [id, access] of Object.entries(guests)) {
    const remaining = { ...access.links };
    delete remaining[pubkey];
    const next = { ...access, links: remaining, ignored: access.ignored?.filter(k => k !== pubkey) };
    if (Object.keys(remaining).length || next.ignored?.length) guests[id] = next;
    else delete guests[id];
    if (!access.links[pubkey]) continue;
    const before = effective(access);
    const member = members[id];
    if (member?.status !== 'active' || member.role !== before) continue;
    const after = effective(next);
    if (after !== before) changes.set(id, after);
  }
  return {
    ...record, folder: updateShareGuestRoles(record.folder, key, changes, at),
    guest_access: guests, join_links: links.filter(item => item !== link),
  };
}
