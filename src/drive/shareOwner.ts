import { get } from 'svelte/store';
import { LinkType, type CID } from '@hashtree/core';
import { generateSecretKey, type Event } from 'nostr-tools';
import { bytesToHex } from '@noble/hashes/utils.js';
import { checkpointSharedComments } from './commentHistory';
import { guestGrants, linkMode, type GuestRole } from './guestLinkProtocol';
import {
  activeLinkContributors,
  contributorToResolved,
  type LinkContributor,
} from './guestContributors';
import { getCurrentNostrIdentitySession, getSecretKey } from '../nostr/auth';
import { saveOwnTreeRoot } from '../nostr/trees';
import { publishEvent } from '../lib/nostrPublish';
import { documentKind, isDocumentFolderName } from '../lib/documentNames';
import { getTree } from '../store';
import { getTreeRootSync, waitForTreeRoot } from '../stores/treeRoot';
import { ownDisplayName } from './ownDisplayName';
import {
  KIND_DRIVE_ROOT,
  projectNostrIdentityRoster,
  sharedFolderAppKeyCanAdmin,
  sharedFolderAuthorizedWriterPubkeys,
  shareRecipientsForResolvedRecipient,
  type NostrIdentityId,
  type ShareRecipient,
  type ShareRole,
} from './protocol';
import { projectSharedFolderKeys } from './protocolShareSnapshot';
import { mutateProfileDriveRoot } from './profileDriveMutation';
import {
  addShareRecipients,
  createSharedFolder,
  revokeShareMember,
  setShareMemberRole,
  signShareAccessSnapshot,
  setGuestLinkGrant,
} from './shareAdmin';
import {
  encodeShareJoinLink,
  buildShareAddedNotices,
  shareJoinLinkPubkey,
  type ShareJoinLink,
} from './shareJoinLink';
import { acceptedShares, refreshAcceptedShares, upsertAcceptedShare, type AcceptedShareRecord } from './shareLibrary';

/**
 * Sharing as the owner, in the browser: turn a folder or document of this
 * Drive into a shared folder, hand out v2 links, manage direct members, and
 * promote verified link contributors when removing an edit link.
 */

const DRIVE_ID = 'main';

function ownerContext() {
  const session = getCurrentNostrIdentitySession();
  const secretKey = getSecretKey();
  if (!session || session.status !== 'active' || !secretKey) throw new Error('Sign in to share');
  return { session, secretKey };
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function ownRecords(profileId: NostrIdentityId): AcceptedShareRecord[] {
  return get(acceptedShares).filter((record) => record.local_profile_id === profileId);
}

function ownRecord(shareId: NostrIdentityId): AcceptedShareRecord {
  const { session } = ownerContext();
  const record = ownRecords(session.profileId).find((item) => item.share_id === shareId);
  if (!record) throw new Error('Shared folder not found');
  return record;
}

function storeRecord(record: AcceptedShareRecord): AcceptedShareRecord {
  acceptedShares.update((records) => upsertAcceptedShare(records, record));
  return ownRecord(record.share_id);
}

/** Share a folder or document of this Drive. Its current contents become the shared folder's first version. */
export function shareFromDrive(path: string[], displayName: string): Promise<AcceptedShareRecord> {
  const account = ownerContext().session.appKeyPubkey;
  return serializeAccessChange(async () => {
    if (ownerContext().session.appKeyPubkey !== account) throw new Error('The active account changed');
    return makeShareFromDrive(path, displayName);
  });
}

async function makeShareFromDrive(path: string[], displayName: string): Promise<AcceptedShareRecord> {
  const { session, secretKey } = ownerContext();
  const sourcePath = path.join('/');
  if (!sourcePath) throw new Error('Choose a folder to share');
  const overlapping = ownRecords(session.profileId).find((record) => {
    const source = record.folder.source_path;
    return record.folder.owner_profile_id === session.profileId && source
      && (source === sourcePath || source.startsWith(`${sourcePath}/`) || sourcePath.startsWith(`${source}/`));
  });
  if (overlapping?.folder.source_path === sourcePath) return overlapping;
  if (overlapping) throw new Error('This is already part of a shared folder');

  const tree = getTree();
  const driveRoot = getTreeRootSync(session.profileId, DRIVE_ID)
    ?? await waitForTreeRoot(session.profileId, DRIVE_ID, 15_000);
  const entry = driveRoot ? await tree.resolvePath(driveRoot, path) : null;
  if (!entry) throw new Error('This item is no longer in Drive');

  const name = path[path.length - 1]!;
  let shareRoot: CID = entry.cid;
  const wrapped = entry.type !== LinkType.Dir || isDocumentFolderName(name);
  if (wrapped) {
    const parent = path.length === 1 ? driveRoot : (await tree.resolvePath(driveRoot!, path.slice(0, -1)))?.cid;
    const listed = parent && (await tree.listDirectory(parent)).find(item => item.name === name);
    if (!listed) throw new Error('This item is no longer in Drive');
    const { cid: empty } = await tree.putDirectory([]);
    shareRoot = await mutateProfileDriveRoot(tree, empty, {
      type: 'set-entry',
      path: name,
      entry: { cid: listed.cid, type: listed.type, size: listed.size, meta: listed.meta },
    }, { recordTombstones: false });
  }

  const roster = projectNostrIdentityRoster(session.profileId, session.rosterOps ?? []);
  const devices = Object.values(roster.active_facets)
    .filter((facet) => facet.purposes?.includes('app_key') && facet.capabilities?.can_receive_secret_wraps)
    .map((facet) => ({ pubkey: facet.pubkey, label: facet.label }));
  const folder = createSharedFolder({
    signerSecretKey: secretKey,
    ownerProfileId: session.profileId,
    ownerDevices: devices,
    sourcePath,
    displayName,
    ownerName: await ownDisplayName(session),
    createdAt: now(),
  });
  const record = storeRecord({
    share_id: folder.share_id,
    local_profile_id: session.profileId,
    accepted_at: now(),
    invite_payload: '',
    folder,
    shortcuts: [],
    join_links: [],
    ...(wrapped && { root_item: name }),
  });
  if (!saveOwnTreeRoot(folder.share_id, DRIVE_ID, shareRoot)) throw new Error('Could not save the shared folder');
  await publishEvent(signShareAccessSnapshot(secretKey, folder));
  return record;
}

/** Read an existing v2 link without changing access. */
export function joinLinkUrl(
  record: AcceptedShareRecord,
  role: GuestRole,
  options: { doc?: string; origin?: string } = {},
): string | null {
  const link = record.join_links?.find(item => item.v === 2 && linkMode(item) === role);
  if (!link || record.pending_link?.key === link.key) return null;
  if (guestGrants(record.folder).get(shareJoinLinkPubkey(link)) !== role) return null;
  const source = record.folder.source_path.split('/').at(-1);
  const doc = options.doc ?? record.root_item ?? (isDocumentFolderName(source) ? source : undefined);
  return encodeShareJoinLink({ ...link, ...(doc ? { doc } : {}) }, options.origin ?? 'https://drive.iris.to');
}

export function createJoinLink(shareId: NostrIdentityId, mode: GuestRole): Promise<void> {
  const { session } = ownerContext();
  return serializeAccessChange(async () => {
    const { session: active, secretKey } = ownerContext();
    if (session.appKeyPubkey !== active.appKeyPubkey) throw new Error('The active account changed');
    const record = await finishPendingLink(shareId, secretKey);
    if (!sharedFolderAppKeyCanAdmin(record.folder, projectSharedFolderKeys(record.folder), session.appKeyPubkey)) {
      throw new Error('Only an admin can create a sharing link');
    }
    const kind = documentKind(record.root_item ?? record.folder.source_path.split('/').at(-1));
    if (mode === 'commenter' && !['document', 'sheet', 'slides'].includes(kind ?? '')) {
      throw new Error('Comment links apply to documents, sheets and slides');
    }
    const existing = record.join_links?.find(item => item.v === 2 && linkMode(item) === mode
      && guestGrants(record.folder).get(shareJoinLinkPubkey(item)) === mode);
    if (existing) return;
    const link: ShareJoinLink = {
      v: 2, guest: true, share_id: shareId, owner_profile_id: record.folder.owner_profile_id,
      admin: session.appKeyPubkey, name: record.folder.display_name, role: mode === 'editor' ? 'editor' : 'reader',
      ...(mode === 'commenter' && { comment: true }), key: bytesToHex(generateSecretKey()),
    };
    await checkpointGuestRoots(record);
    const current = ownRecord(shareId);
    const folder = setGuestLinkGrant(current.folder, secretKey, shareJoinLinkPubkey(link), mode, now());
    await retainCommentsForChange(current, folder, secretKey);
    storeRecord({
      ...current,
      folder,
      join_links: [...(current.join_links ?? []).filter(old => old.v !== 2 || linkMode(old) !== mode), link],
      pending_link: { mode, key: link.key },
    });
    await finishPendingLink(shareId, secretKey);
  });
}

async function checkpointGuestRoots(record: AcceptedShareRecord): Promise<void> {
  if (![...guestGrants(record.folder).values()].includes('editor')) return;
  const { checkpointGuestDrive } = await import('./guestCheckpoint');
  await checkpointGuestDrive(record.share_id);
}

/** Fetch latest guest room heads so an admin sees verified link contributors immediately in Share UI. */
export async function refreshLinkContributors(shareId: NostrIdentityId): Promise<void> {
  const session = getCurrentNostrIdentitySession();
  const secretKey = getSecretKey();
  if (!session || session.status !== 'active' || !secretKey) return;
  const record = ownRecords(session.profileId).find((item) => item.share_id === shareId);
  if (!record || !sharedFolderAppKeyCanAdmin(record.folder, projectSharedFolderKeys(record.folder), session.appKeyPubkey)) {
    return;
  }
  if (![...guestGrants(record.folder).values()].includes('editor')) return;
  const [{ openGuestRooms, verifiedGuestHead }, { getWorkerAdapter }, { getNostrRelayUrls }] = await Promise.all([
    import('./guestRooms'),
    import('../workerAdapter'),
    import('../nostr/client'),
  ]);
  const rooms = openGuestRooms(record.folder, [secretKey]);
  const adapter = getWorkerAdapter();
  if (!rooms.length || !adapter?.queryEvents) return;
  const topics = rooms.map((room) => room.topic);
  const reports = await Promise.allSettled(
    getNostrRelayUrls().map((relay) => adapter.queryEvents!([{ kinds: [KIND_DRIVE_ROOT], '#d': topics }], {
      relays: [relay],
      cache: 'network-only',
      localEcho: false,
      isolated: true,
      sources: [],
      deadline: Date.now() + 5000,
    })),
  );
  for (const report of reports) {
    if (report.status !== 'fulfilled') continue;
    for (const event of report.value.events as Event[]) {
      const room = rooms.find((item) => event.tags[0]?.[0] === 'd' && event.tags[0]?.[1] === item.topic);
      if (room) verifiedGuestHead(room, record.folder, event);
    }
  }
}

async function publishLinkChange(shareId: string, key: Uint8Array) {
  const latest = ownRecord(shareId);
  const { publishConfirmedEvent } = await import('../lib/relayHolds');
  // Clients that see the new ACL must also have a root wrapped for its current keys.
  if (!await republishShareRoot(shareId, true)) throw new Error('Could not store the shared files. Try again when connected.');
  await publishConfirmedEvent(signShareAccessSnapshot(key, latest.folder));
}

/** Persist the intended change before publishing so reconnects reuse the same grant and epoch. */
async function finishPendingLink(shareId: string, key: Uint8Array): Promise<AcceptedShareRecord> {
  const pending = ownRecord(shareId).pending_link;
  if (!pending) return ownRecord(shareId);
  await publishLinkChange(shareId, key);
  const record = ownRecord(shareId);
  return storeRecord({
    ...record,
    ...(pending.removing && { join_links: record.join_links?.filter(link => link.key !== pending.key) }),
    pending_link: undefined,
  });
}

async function retainCommentsForChange(record: AcceptedShareRecord, next: AcceptedShareRecord['folder'], key: Uint8Array) {
  const identity = ownerContext().session.appKeyPubkey;
  await checkpointSharedComments(record, next, key);
  refreshAcceptedShares();
  if (ownerContext().session.appKeyPubkey !== identity || ownRecord(record.share_id).folder.access?.updated_at !== record.folder.access?.updated_at) {
    throw new Error('Sharing permissions changed. Try again.');
  }
}

async function saveAccessChange(record: AcceptedShareRecord, next: AcceptedShareRecord): Promise<void> {
  const { secretKey } = ownerContext();
  if (record === next) return;
  const { folder, share_id: shareId } = next;
  if (folder !== record.folder) {
    const remaining = new Set(sharedFolderAuthorizedWriterPubkeys(folder));
    if (sharedFolderAuthorizedWriterPubkeys(record.folder).some(writer => !remaining.has(writer))) {
      // Once the ACL changes, projections stop accepting the departing writer's root.
      // First retain the accepted contents under the owner's signature. If that cannot
      // be made durable, keep the current permission and let the owner retry.
      const { resolveDriveRootProjectionNow } = await import('../stores/treeRootResolver');
      const rebuilt = await resolveDriveRootProjectionNow(`${shareId}/${DRIVE_ID}`);
      const root = rebuilt ? getTreeRootSync(shareId, DRIVE_ID) : null;
      const { publishNostrIdentityDriveRootIfAvailable } = await import('./profileDriveRootPublish');
      if (!root?.key || !await publishNostrIdentityDriveRootIfAvailable(DRIVE_ID, root, { rootScopeId: shareId })) {
        throw new Error('Could not save the shared files before changing access. Try again.');
      }
      if (ownRecord(shareId).folder.access?.updated_at !== record.folder.access?.updated_at) {
        throw new Error('Sharing permissions changed. Try again.');
      }
    }
  }
  if (folder !== record.folder) await retainCommentsForChange(record, folder, secretKey);
  storeRecord(next);
  if (folder === record.folder) return;
  // Publishing resolves once the event is stored for sending; the publisher
  // keeps trying on its own and no relay's answer is waited for.
  await publishEvent(signShareAccessSnapshot(secretKey, folder));
  await republishShareRoot(shareId);
}

/**
 * A folder's files are readable by the devices its latest version was wrapped
 * for. After membership changes, publish this device's version again so it is
 * wrapped for exactly the current members, and holds everything written so far.
 */
async function republishShareRoot(shareId: NostrIdentityId, confirmStored = false): Promise<boolean> {
  const before = getTreeRootSync(shareId, DRIVE_ID);
  try {
    const { resolveDriveRootProjectionNow } = await import('../stores/treeRootResolver');
    await resolveDriveRootProjectionNow(`${shareId}/${DRIVE_ID}`);
  } catch {
    // Nothing to rebuild from: publish what this device had.
  }
  const root = getTreeRootSync(shareId, DRIVE_ID) ?? before;
  if (!root?.key) return false;
  const { publishNostrIdentityDriveRootIfAvailable } = await import('./profileDriveRootPublish');
  return publishNostrIdentityDriveRootIfAvailable(DRIVE_ID, root, { rootScopeId: shareId, confirmStored });
}

/** Serialize membership and link changes so concurrent updates build on the latest ACL. */
let accessChanges: Promise<void> = Promise.resolve();
function serializeAccessChange<T>(change: () => Promise<T>): Promise<T> {
  const run = () => {
    refreshAcceptedShares();
    return change();
  };
  const changed = accessChanges.then(async () => {
    if (navigator.locks) return navigator.locks.request('iris-drive/owner-access', run);
    return run();
  });
  accessChanges = changed.then(() => undefined, () => undefined);
  return changed;
}

function changeAccess(shareId: string, apply: (record: AcceptedShareRecord, key: Uint8Array) => AcceptedShareRecord): Promise<void> {
  const { session } = ownerContext();
  return serializeAccessChange(async () => {
    const current = ownerContext();
    if (current.session.appKeyPubkey !== session.appKeyPubkey) throw new Error('The active account changed');
    const record = await finishPendingLink(shareId, current.secretKey);
    return saveAccessChange(record, apply(record, current.secretKey));
  });
}

function pruneLinkContributors(
  contributors: Record<string, LinkContributor> | undefined,
  predicate: (contributor: LinkContributor) => boolean,
): Record<string, LinkContributor> | undefined {
  if (!contributors) return undefined;
  const remaining = Object.fromEntries(
    Object.entries(contributors).filter(([, contributor]) => predicate(contributor)),
  );
  return Object.keys(remaining).length > 0 ? remaining : undefined;
}

export function removeJoinLink(
  shareId: NostrIdentityId,
  mode: GuestRole,
  options: { keepContributors?: NostrIdentityId[] } = {},
): Promise<void> {
  const { session } = ownerContext();
  return serializeAccessChange(async () => {
    const { session: active, secretKey } = ownerContext();
    if (session.appKeyPubkey !== active.appKeyPubkey) throw new Error('The active account changed');
    const record = await finishPendingLink(shareId, secretKey);
    const link = record.join_links?.find(item => item.v === 2 && linkMode(item) === mode);
    if (!link) return;
    await checkpointGuestRoots(record);
    const current = ownRecord(shareId);
    const grantPubkey = shareJoinLinkPubkey(link);
    const keepSet = new Set(options.keepContributors ?? []);
    const promoted: LinkContributor[] = mode === 'editor' && keepSet.size > 0
      ? activeLinkContributors(current.folder, current.link_contributors).filter(
          (contributor) => contributor.grant_pubkey === grantPubkey && keepSet.has(contributor.profile_id),
        )
      : [];
    const alreadyIn = new Set(Object.keys(projectSharedFolderKeys(current.folder).active_facets));
    const promoteRecipients: ShareRecipient[] = promoted.flatMap((contributor) =>
      shareRecipientsForResolvedRecipient(contributorToResolved(contributor), 'editor'),
    );
    const notifyPubkeys = [...new Set(
      promoteRecipients.map((recipient) => recipient.app_pubkey).filter((pk) => !alreadyIn.has(pk)),
    )];
    const folder = setGuestLinkGrant(current.folder, secretKey, grantPubkey, null, now(), promoteRecipients);
    await retainCommentsForChange(current, folder, secretKey);
    const remainingContributors = pruneLinkContributors(
      current.link_contributors,
      (contributor) => contributor.grant_pubkey !== grantPubkey && !keepSet.has(contributor.profile_id),
    );
    storeRecord({
      ...current,
      folder,
      link_contributors: remainingContributors,
      pending_link: { mode, key: link.key, removing: true },
    });
    await finishPendingLink(shareId, secretKey);
    if (notifyPubkeys.length > 0) {
      const notices = buildShareAddedNotices(secretKey, {
        v: 1,
        share_id: shareId,
        owner_profile_id: folder.owner_profile_id,
        name: folder.display_name,
        role: 'editor',
      }, notifyPubkeys, now());
      await Promise.all(notices.map((event) => publishEvent(event)));
    }
  });
}

export async function promoteLinkContributor(
  shareId: NostrIdentityId,
  profileId: NostrIdentityId,
): Promise<void> {
  const { secretKey } = ownerContext();
  let notifyPubkeys: string[] = [];
  await changeAccess(shareId, (record, key) => {
    const contributor = activeLinkContributors(record.folder, record.link_contributors)
      .find((item) => item.profile_id === profileId);
    if (!contributor) throw new Error('Contributor not found for this share link');
    const alreadyIn = new Set(Object.keys(projectSharedFolderKeys(record.folder).active_facets));
    const recipients = shareRecipientsForResolvedRecipient(contributorToResolved(contributor), 'editor');
    notifyPubkeys = [...new Set(recipients.map((r) => r.app_pubkey).filter((pk) => !alreadyIn.has(pk)))];
    return {
      ...record,
      link_contributors: pruneLinkContributors(record.link_contributors, (item) => item.profile_id !== profileId),
      folder: addShareRecipients(record.folder, key, recipients, now()),
    };
  });
  if (notifyPubkeys.length > 0) {
    const { folder } = ownRecord(shareId);
    const notices = buildShareAddedNotices(secretKey, {
      v: 1,
      share_id: shareId,
      owner_profile_id: folder.owner_profile_id,
      name: folder.display_name,
      role: 'editor',
    }, notifyPubkeys, now());
    await Promise.all(notices.map((event) => publishEvent(event)));
  }
}

export function changeShareMemberRole(shareId: NostrIdentityId, profileId: NostrIdentityId, role: ShareRole): Promise<void> {
  return changeAccess(shareId, (record, key) => ({
    ...record,
    folder: setShareMemberRole(record.folder, key, profileId, role, now()),
  }));
}

export function removeShareMember(shareId: NostrIdentityId, profileId: NostrIdentityId): Promise<void> {
  return changeAccess(shareId, (record, key) => ({
    ...record,
    link_contributors: pruneLinkContributors(record.link_contributors, (item) => item.profile_id !== profileId),
    folder: revokeShareMember(record.folder, key, profileId, now()),
  }));
}

/** Thrown when relays know no devices for a person, so they cannot be added directly. */
export class NoDevicesFoundError extends Error {
  constructor() {
    super('Could not find their devices. Send them the invite link instead.');
  }
}

/**
 * Add a person by their key. Their devices are looked up on relays first,
 * the one wait in sharing; then they are added and their devices are told so
 * they find it in Shared with me.
 */
export async function addPersonToShare(
  shareId: NostrIdentityId,
  pubkey: string,
  role: Exclude<ShareRole, 'admin'>,
  displayName?: string,
): Promise<void> {
  const { secretKey } = ownerContext();
  const currentRecord = ownRecord(shareId);
  const { findShareRecipient } = await import('./sharePersonLookup');
  const resolved = await findShareRecipient(pubkey);
  if (!resolved) throw new NoDevicesFoundError();
  if (resolved.profile_id === currentRecord.folder.owner_profile_id) {
    throw new Error('This person already owns the folder');
  }
  const existingDevices = Object.values(currentRecord.folder.access?.devices ?? {})
    .filter((device) => device.profile_id === resolved.profile_id)
    .map((device) => device.pubkey);
  if (existingDevices.length > 0) {
    const known = new Set([...resolved.app_pubkeys, ...resolved.linked_social_pubkeys]);
    if (!existingDevices.some((devicePubkey) => known.has(devicePubkey))) {
      throw new Error('Could not verify this person matches the existing member');
    }
  }
  const recipient = { ...resolved, display_name: displayName?.trim() || resolved.display_name };
  await changeAccess(shareId, (record, key) => ({
    ...record,
    link_contributors: pruneLinkContributors(record.link_contributors, (item) => item.profile_id !== resolved.profile_id),
    folder: addShareRecipients(record.folder, key, shareRecipientsForResolvedRecipient(recipient, role), now()),
  }));
  const { folder } = ownRecord(shareId);
  const notices = buildShareAddedNotices(secretKey, {
    v: 1,
    share_id: shareId,
    owner_profile_id: folder.owner_profile_id,
    name: folder.display_name,
    role,
  }, resolved.app_pubkeys, now());
  await Promise.all(notices.map((event) => publishEvent(event)));
}
