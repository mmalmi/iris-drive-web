import { get, writable } from 'svelte/store';
import {
  SHARE_INVITE_PREFIX,
  parseShareInvite,
  projectSharedFolderView,
  shareInviteBundleIncludesProfile,
  sharedFolderAppKeysForProfile,
  type NostrIdentityId,
  type ShareInviteBundle,
  type ShareShortcut,
  type SharedFolder,
  type SharedFolderView,
} from './protocol';
import { isLinkContributor, type LinkContributor } from './guestContributors';
import { activeGuestLinks, shareJoinLinkPubkey, type ShareJoinLink } from './shareJoinLink';
import { shareKeyStatusLabel, shareRoleLabel, shareRootWriteAuthorizationLabel } from './protocolShareBase';

const STORAGE_KEY = 'iris-drive.accepted-shares.v1';

export interface AcceptedShareRecord {
  share_id: NostrIdentityId;
  local_profile_id: NostrIdentityId;
  accepted_at: number;
  invite_payload: string;
  folder: SharedFolder;
  shortcuts: ShareShortcut[];
  /** Links this device has handed out that let their holders join the folder. */
  join_links?: ShareJoinLink[];
  /** Private bearer credentials opened by this local profile. */
  opened_links?: ShareJoinLink[];
  pending_link?: { mode: string; key: string; removing?: true };
  root_item?: string;
  /** Admin-verified profiles that published edits through an active v2 edit link. */
  link_contributors?: Record<string, LinkContributor>;
}

/** A folder this profile shared itself: it stays in My Drive, not in Shared with me. */
export function isOwnShare(record: Pick<AcceptedShareRecord, 'folder' | 'local_profile_id'>): boolean {
  return record.folder.owner_profile_id === record.local_profile_id;
}

export interface AcceptedShareView extends AcceptedShareRecord {
  local_app_key_pubkey: string;
  view: SharedFolderView;
}

let savedShares = canUseLocalStorage() ? localStorage.getItem(STORAGE_KEY) : null;
const shares = writable<AcceptedShareRecord[]>(loadAcceptedShares(savedShares));

/** Re-read while holding the owner mutation lock and whenever another tab saves a change. */
export function refreshAcceptedShares(): void {
  if (!canUseLocalStorage()) return;
  const current = localStorage.getItem(STORAGE_KEY);
  if (current === savedShares) return;
  savedShares = current;
  shares.set(loadAcceptedShares(current));
}

function saveAcceptedShares(records: AcceptedShareRecord[]) {
  if (canUseLocalStorage()) {
    const serialized = JSON.stringify(records);
    localStorage.setItem(STORAGE_KEY, serialized);
    savedShares = serialized;
  }
  shares.set(records);
}

export const acceptedShares = {
  subscribe: shares.subscribe,
  set: saveAcceptedShares,
  update(change: (records: AcceptedShareRecord[]) => AcceptedShareRecord[]) {
    refreshAcceptedShares();
    const records = get(shares);
    const next = change(records);
    if (next !== records) saveAcceptedShares(next);
  },
};

if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    if (event.key === STORAGE_KEY || event.key === null) refreshAcceptedShares();
  });
}

export function acceptShareInvite(input: string, acceptedAt = currentUnixSeconds()): AcceptedShareRecord {
  return acceptParsedShareInvite(input, undefined, acceptedAt);
}

export function acceptShareInviteForProfile(
  input: string,
  localProfileId: NostrIdentityId,
  acceptedAt = currentUnixSeconds(),
): AcceptedShareRecord {
  return acceptParsedShareInvite(input, localProfileId, acceptedAt);
}

function acceptParsedShareInvite(
  input: string,
  localProfileId: NostrIdentityId | undefined,
  acceptedAt: number,
): AcceptedShareRecord {
  const bundle = parseShareInvite(input);
  const record = acceptedShareRecordFromBundle(bundle, shareInvitePayload(input), acceptedAt, localProfileId);
  acceptedShares.update((records) => upsertAcceptedShare(records, record));
  return record;
}

export function addShareShortcut(shareId: NostrIdentityId, path?: string): ShareShortcut | null {
  let shortcut: ShareShortcut | null = null;
  acceptedShares.update((records) => {
    const updated = addShortcutToAcceptedShares(records, shareId, path);
    shortcut = updated.shortcut;
    return updated.records;
  });
  return shortcut;
}

export function projectAcceptedShareViews(records: AcceptedShareRecord[], appKeyPubkey?: string): AcceptedShareView[] {
  return records
    .map((record) => {
      const localAppKey = appKeyPubkey ?? localAppKeyForShare(record.folder, record.local_profile_id) ?? '';
      const view = projectSharedFolderView(record.folder, record.shortcuts, localAppKey);
      if (record.opened_links?.length && !view.can_admin) {
        const links = activeGuestLinks(record);
        const epoch = record.folder.access?.key_epochs?.[String(view.current_key_epoch)];
        if (links.some(link => epoch?.wrapped_secrets?.[shareJoinLinkPubkey(link)])) {
          view.key_status = 'available';
          view.has_current_key_wrap = true;
          view.key_unavailable = false;
          view.can_write ||= links.some(link => link.role === 'editor');
          view.local_role = view.can_write ? 'editor' : 'reader';
          view.can_comment = links.some(link => link.comment);
          view.local_role_label = !view.can_write && view.can_comment ? 'Commenter' : shareRoleLabel(view.local_role);
          view.write_authorization = view.can_write ? 'authorized' : 'insufficient_share_role';
          view.write_authorization_label = shareRootWriteAuthorizationLabel(view.write_authorization);
        } else if (!links.length && view.key_status === 'not_a_recipient') {
          view.key_status = 'revoked';
        }
        view.key_status_label = shareKeyStatusLabel(view.key_status);
      }
      return {
        ...record,
        local_app_key_pubkey: localAppKey,
        view,
      };
    })
    .sort((a, b) => (
      a.view.display_name.localeCompare(b.view.display_name)
      || a.share_id.localeCompare(b.share_id)
    ));
}

export function acceptedShareRecordFromBundle(
  bundle: ShareInviteBundle,
  invitePayload: string,
  acceptedAt: number,
  localProfileId?: NostrIdentityId,
): AcceptedShareRecord {
  const folder = { ...bundle.shared_folder, app_key_roots: {} };
  const resolvedLocalProfileId = localProfileId ?? bundle.recipient_profile_id;
  if (folder.share_id === resolvedLocalProfileId) {
    throw new Error('Share ID cannot match local profile ID');
  }
  if (!shareInviteBundleIncludesProfile(bundle, resolvedLocalProfileId)) {
    throw new Error(`share invite is not for NostrIdentity ${resolvedLocalProfileId}`);
  }
  return {
    share_id: folder.share_id,
    local_profile_id: resolvedLocalProfileId,
    accepted_at: acceptedAt,
    invite_payload: invitePayload,
    folder,
    shortcuts: [],
  };
}

export function upsertAcceptedShare(
  records: AcceptedShareRecord[],
  incoming: AcceptedShareRecord,
  options: { replaceForeignOwner?: boolean } = {},
): AcceptedShareRecord[] {
  if (incoming.share_id === incoming.local_profile_id) {
    throw new Error('Share ID cannot match local profile ID');
  }
  const matches = (record: AcceptedShareRecord) => record.share_id === incoming.share_id
    && record.local_profile_id === incoming.local_profile_id;
  const existing = records.find(matches);
  const ownerChanged = Boolean(existing && existing.folder.owner_profile_id !== incoming.folder.owner_profile_id);
  if (ownerChanged && (!options.replaceForeignOwner || isOwnShare(existing!))) {
    throw new Error('Share owner changed');
  }
  const keepExistingFolder = !ownerChanged
    && existing?.folder.access
    && (existing.folder.access.updated_at >= (incoming.folder.access?.updated_at ?? 0));
  const next = {
    ...incoming,
    folder: keepExistingFolder ? existing.folder : incoming.folder,
    shortcuts: ownerChanged ? incoming.shortcuts : (existing?.shortcuts ?? incoming.shortcuts),
    pending_link: Object.hasOwn(incoming, 'pending_link') || ownerChanged ? incoming.pending_link : existing?.pending_link,
    root_item: incoming.root_item ?? (ownerChanged ? undefined : existing?.root_item),
    opened_links: incoming.opened_links || existing?.opened_links
      ? [...new Map([...(ownerChanged ? [] : existing?.opened_links ?? []), ...(incoming.opened_links ?? [])]
          .filter(link => link.v === 2)
          .map(link => [link.key, link])).values()] : undefined,
    link_contributors: Object.hasOwn(incoming, 'link_contributors') || ownerChanged
      ? incoming.link_contributors
      : existing?.link_contributors,
    ...((incoming.join_links ?? (ownerChanged ? undefined : existing?.join_links))
      ? { join_links: (incoming.join_links ?? (ownerChanged ? undefined : existing?.join_links))?.filter(link => link.v === 2) }
      : {}),
  };
  return [
    ...records.filter((record) => !matches(record)),
    next,
  ].sort((a, b) => a.folder.display_name.localeCompare(b.folder.display_name) || a.share_id.localeCompare(b.share_id));
}

export function removeAcceptedSharesForProfile(profileId: NostrIdentityId): void {
  acceptedShares.update((records) => records.filter((record) => record.local_profile_id !== profileId));
}

export function addShortcutToAcceptedShares(
  records: AcceptedShareRecord[],
  shareId: NostrIdentityId,
  path?: string,
): { records: AcceptedShareRecord[]; shortcut: ShareShortcut | null } {
  let shortcut: ShareShortcut | null = null;
  const next = records.map((record) => {
    if (record.share_id !== shareId) return record;
    const shortcutPath = path?.trim() || defaultShareShortcutPath(record.folder);
    const existing = record.shortcuts.find((item) => item.path === shortcutPath);
    if (existing) {
      shortcut = existing;
      return record;
    }
    const localAppKey = localAppKeyForShare(record.folder, record.local_profile_id) ?? '';
    const view = projectSharedFolderView(record.folder, record.shortcuts, localAppKey);
    shortcut = {
      share_id: record.share_id,
      path: shortcutPath,
      target_path: view.shared_with_me_path,
    };
    return {
      ...record,
      shortcuts: [...record.shortcuts, shortcut].sort((a, b) => a.path.localeCompare(b.path)),
    };
  });
  return { records: next, shortcut };
}

export function defaultShareShortcutPath(folder: SharedFolder): string {
  return `My Drive/${sanitizeShortcutName(folder.display_name)}`;
}

function localAppKeyForShare(folder: SharedFolder, localProfileId: NostrIdentityId): string | null {
  return sharedFolderAppKeysForProfile(folder, localProfileId)[0] ?? null;
}

function shareInvitePayload(input: string): string {
  const trimmed = input.trim();
  return trimmed.startsWith(SHARE_INVITE_PREFIX) ? trimmed.slice(SHARE_INVITE_PREFIX.length) : trimmed;
}

function loadAcceptedShares(stored: string | null): AcceptedShareRecord[] {
  try {
    const parsed = JSON.parse(stored ?? '[]') as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.map(normalizeAcceptedShareRecord).filter((record): record is AcceptedShareRecord => record !== null);
  } catch {
    return [];
  }
}

function normalizeAcceptedShareRecord(value: unknown): AcceptedShareRecord | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Partial<AcceptedShareRecord>;
  if (
    typeof record.share_id !== 'string'
    || typeof record.local_profile_id !== 'string'
    || record.share_id === record.local_profile_id
    || typeof record.accepted_at !== 'number'
    || typeof record.invite_payload !== 'string'
    || !record.folder
    || typeof record.folder !== 'object'
  ) {
    return null;
  }
  return {
    share_id: record.share_id,
    local_profile_id: record.local_profile_id,
    accepted_at: record.accepted_at,
    invite_payload: record.invite_payload,
    folder: record.folder,
    shortcuts: Array.isArray(record.shortcuts) ? record.shortcuts.filter(isShareShortcut) : [],
    ...(record.link_contributors && typeof record.link_contributors === 'object'
      ? (() => {
          const valid = Object.fromEntries(
            Object.entries(record.link_contributors).filter(([, entry]) => isLinkContributor(entry)),
          );
          return Object.keys(valid).length > 0 ? { link_contributors: valid } : {};
        })()
      : {}),
    ...(typeof record.root_item === 'string' && { root_item: record.root_item }),
    ...(record.pending_link && { pending_link: record.pending_link }),
    ...(Array.isArray(record.opened_links) ? { opened_links: record.opened_links.filter((l) => l?.v === 2) } : {}),
    ...(Array.isArray(record.join_links) ? { join_links: record.join_links.filter((l) => l?.v === 2) } : {}),
  };
}

function isShareShortcut(value: unknown): value is ShareShortcut {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof (value as ShareShortcut).share_id === 'string'
    && typeof (value as ShareShortcut).path === 'string'
    && typeof (value as ShareShortcut).target_path === 'string',
  );
}

function sanitizeShortcutName(value: string): string {
  const sanitized = value.trim().replace(/[\\/]/g, '_').replace(/^\.+$/, 'Shared folder');
  return sanitized || 'Shared folder';
}

function currentUnixSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function canUseLocalStorage(): boolean {
  try {
    return typeof localStorage !== 'undefined'
      && typeof localStorage.getItem === 'function'
      && typeof localStorage.setItem === 'function';
  } catch {
    // An opaque document can throw when reading the storage property itself.
    return false;
  }
}
