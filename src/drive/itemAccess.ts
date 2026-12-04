/**
 * Who can open a file, folder or document, as far as this device knows.
 * Kept free of UI so lists and headers answer the question the same way.
 */
import type { TreeVisibility } from '@hashtree/core';
import { isDocumentFolderName } from '../lib/documentNames';
import { projectSharedFolderKeys } from './protocolShareSnapshot';
import { guestGrants, isGuestGrant, type GuestRole } from './guestLinkProtocol';
import { shareMembers, sharedFolderAppKeyWriteAuthorization } from './protocolShareAccess';
import { activeGuestLinks } from './shareJoinLink';
import type { NostrIdentityId } from './protocolTypes';
import type { AcceptedShareRecord } from './shareLibrary';
import { ownDrivePathInShare, ownedShareAtPath } from './sharePeople';
import { linkShareCovering, type LinkShare } from './linkShares';

/**
 * People who were added or joined. `people` counts the others; `invite` when
 * an invite link lets more people join.
 */
interface SharedWithPeople {
  people: number;
  invite?: boolean;
  inherited?: boolean;
  unknownRecipients?: boolean;
}

export type ItemAccess =
  /** Only this person's own devices. */
  | { kind: 'private' }
  /** People who were added or joined, and nobody else. */
  | ({ kind: 'people' } & SharedWithPeople)
  /** Anyone who has the link can open it; `shared` when people were also added, who may edit it. */
  | { kind: 'link'; editable?: boolean; roles?: GuestRole[]; permission?: GuestRole; shared?: SharedWithPeople }
  /** Anyone can find and open it; `shared` as for a link. */
  | { kind: 'public'; permission?: GuestRole; shared?: SharedWithPeople };

export interface ItemAccessOptions {
  /** The Drive, shared folder or account the route is in. */
  scope: string | null | undefined;
  treeName: string | null | undefined;
  /** Path of the item below the Drive root. */
  path: string[];
  /** The signed-in person's Drive. */
  profileId: NostrIdentityId | null | undefined;
  appKeyPubkey?: string | null;
  records: AcceptedShareRecord[];
  /** Items of My Drive that open by their link. */
  linkShares?: LinkShare[];
  /** How the tree is published, for places that are not a Drive. */
  treeVisibility?: TreeVisibility;
}

type PeopleAccess = { kind: 'people' } & SharedWithPeople;

function sharedAccess(record: AcceptedShareRecord): PeopleAccess {
  const profiles = new Set<string>();
  let unknownRecipients = false;
  try {
    const members = shareMembers(record.folder, projectSharedFolderKeys(record.folder));
    for (const member of Object.values(members)) {
      if (member.status === 'active') profiles.add(member.profile_id);
    }
    const access = record.folder.access;
    for (const grant of access?.grants ?? []) {
      if (grant.status !== 'active' || grant.target.type !== 'pubkey' || isGuestGrant(grant)) continue;
      const key = grant.target.pubkey;
      if (access?.tombstones?.[key]) continue;
      const profile = access?.devices?.[key]?.profile_id;
      if (profile) profiles.add(profile);
      else unknownRecipients = true;
    }
  } catch {
    unknownRecipients = true;
  }
  profiles.delete(record.local_profile_id);
  return { kind: 'people', people: profiles.size, ...(unknownRecipients ? { unknownRecipients } : {}), ...(record.join_links?.some(link => !link.guest) ? { invite: true } : {}) };
}

/** Shared with people and open to anyone with the link: the link is the wider access, so it leads. */
function withLink(access: PeopleAccess, link: LinkShare | null, guestRole?: 'editor' | 'reader'): ItemAccess {
  if (!link && !guestRole) return access;
  const shared: SharedWithPeople = { people: access.people, ...(access.invite && { invite: true }), ...(access.inherited && { inherited: true }), ...(access.unknownRecipients && { unknownRecipients: true }) };
  return { kind: link?.access === 'public' ? 'public' : 'link', ...((link?.editableByLink || guestRole === 'editor') && { editable: true }), shared };
}

/** The link in force over an item of a shared folder: one its owner made in My Drive, or one made in the folder. */
function shareLinkCovering(record: AcceptedShareRecord, inner: string[], profileId: NostrIdentityId, links: LinkShare[]): LinkShare | null {
  const own = ownDrivePathInShare(record, inner);
  return (own ? linkShareCovering(own, profileId, links) : null) ?? linkShareCovering(inner, profileId, links, record.share_id);
}

/**
 * Reusable lookup for one folder/view render so each shared folder's access is
 * resolved once across all rows instead of once per row.
 */
export function createItemAccessLookup(
  base: Omit<ItemAccessOptions, 'path'>,
): (path: string[]) => ItemAccess | null {
  const { scope, treeName, profileId, records } = base;
  const links = base.linkShares ?? [];
  const shareDetails = (record: AcceptedShareRecord) => {
    const guestLinks = record.join_links?.filter(link => link.v === 1 && link.guest);
    const roles = [...new Set(guestGrants(record.folder).values())];
    const role = roles.includes('editor') || guestLinks?.some(link => link.role === 'editor') ? 'editor' as const
      : roles.length || guestLinks?.length ? 'reader' as const : undefined;
    const held = profileId === record.folder.owner_profile_id ? [] : activeGuestLinks(record);
    let permission: GuestRole | undefined;
    if (held.length) {
      const canEdit = held.some(link => link.role === 'editor') || (base.appKeyPubkey
        && sharedFolderAppKeyWriteAuthorization(record.folder, base.appKeyPubkey) === 'authorized');
      permission = canEdit ? 'editor' : held.some(link => link.comment) ? 'commenter' : 'reader';
    }
    return { people: sharedAccess(record), roles, role, permission };
  };
  const cache = new Map<AcceptedShareRecord, ReturnType<typeof shareDetails>>();
  const atPath = (record: AcceptedShareRecord, inner: string[], profile: string) => {
    let details = cache.get(record);
    if (!details) {
      details = shareDetails(record);
      cache.set(record, details);
    }
    const { people, roles, role, permission } = details;
    const directDocument = inner.length === 1 && (record.root_item === inner[0] || (isDocumentFolderName(inner[0]) && record.folder.source_path?.split('/').at(-1) === inner[0]));
    const access = inner.length && !directDocument ? { ...people, inherited: true } : people;
    const visible = withLink(access, shareLinkCovering(record, inner, profile, links), role);
    if (visible.kind !== 'link' && visible.kind !== 'public') return visible;
    return { ...visible, ...(visible.kind === 'link' && roles.length ? { roles } : {}), ...(permission && { permission }) };
  };
  const joined = profileId && treeName === 'main' && scope && scope !== profileId
    ? records.find((record) => record.share_id === scope && record.local_profile_id === profileId)
    : undefined;

  return (path: string[]): ItemAccess | null => {
    if (!scope) return null;
    if (profileId && treeName === 'main') {
      if (scope === profileId) {
        const owned = ownedShareAtPath(path, profileId, records);
        if (owned) return atPath(owned.record, owned.rest, profileId);
        const link = linkShareCovering(path, profileId, links);
        if (link) return { kind: link.access === 'public' ? 'public' : 'link', ...(link.editableByLink && { editable: true }) };
        return { kind: 'private' };
      }
      if (joined) return atPath(joined, path, profileId);
    }
    switch (base.treeVisibility) {
      case 'public': return { kind: 'public' };
      case 'link-visible': return { kind: 'link' };
      case 'private': return { kind: 'private' };
      default: return null;
    }
  };
}

/** Null when it is not known, such as a snapshot opened from a link. */
export function itemAccess(options: ItemAccessOptions): ItemAccess | null {
  return createItemAccessLookup(options)(options.path);
}

/** A word or two for a badge, and a sentence for its tooltip. */
export function describeItemAccess(access: ItemAccess): { label: string; detail: string; icon: string } {
  const people = (count: number) => (count === 1 ? '1 person' : `${count} people`);
  const invite = (shared: SharedWithPeople) => (shared.invite ? ['People with the invite link can join'] : []);
  const sharedDetails = (shared: SharedWithPeople, besideLink = false) => [
    shared.unknownRecipients ? 'Shared access includes recipients whose account count is unknown'
      : shared.people > 0 ? `Shared with ${people(shared.people)}` : besideLink ? 'Shared with people, nobody has joined yet' : 'Shared, nobody has joined yet',
    ...(shared.inherited ? ['Access comes from the shared folder'] : []),
    ...invite(shared),
  ];
  const alsoShared = (shared?: SharedWithPeople) => shared ? sharedDetails(shared, true) : [];
  const permission = (role?: GuestRole) => role ? [{ reader: 'You can view', commenter: 'You can comment', editor: 'You can edit' }[role]] : [];
  switch (access.kind) {
    case 'private':
      return { label: 'Private', detail: 'Only you can open this', icon: 'i-lucide-lock' };
    case 'people':
      return {
        label: access.people > 0 && !access.unknownRecipients ? `Shared with ${people(access.people)}` : 'Shared',
        detail: sharedDetails(access).join('. '),
        icon: 'i-lucide-users',
      };
    case 'link':
      return {
        label: 'Anyone with the link',
        detail: access.roles?.length
          ? [...(['reader', 'commenter', 'editor'] as const).filter(role => access.roles!.includes(role)).map(role =>
            ({ reader: 'View link active', commenter: 'Comment link active', editor: 'Edit link active' })[role]),
            ...(access.shared?.people || access.shared?.unknownRecipients || access.shared?.inherited ? alsoShared(access.shared) : []), ...permission(access.permission)].join('. ')
          : [access.editable ? 'Anyone with the link can edit this' : 'Anyone with the link can view this', ...alsoShared(access.shared)].join('. '),
        icon: 'i-lucide-link',
      };
    case 'public':
      return { label: 'Public', detail: ['Anyone can find and open this', ...alsoShared(access.shared), ...permission(access.permission)].join('. '), icon: 'i-lucide-globe' };
  }
}
