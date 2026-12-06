import { get } from 'svelte/store';
import type { Event } from 'nostr-tools';
import { nostr, nostrStore } from '../nostr';
import { getCurrentNostrIdentitySession, getSecretKey } from '../nostr/auth';
import { KIND_DRIVE_ROOT, projectNostrIdentityRoster, sharedFolderAppKeyCanAdmin } from './protocol';
import { projectSharedFolderKeys, snapshotMembers } from './protocolShareSnapshot';
import { SHARE_ACCESS_LABEL } from './shareAdmin';
import {
  folderFromAccessEventForDirectMember,
  latestGuestAccess,
  readShareAddedNotice,
  SHARE_ADDED_LABEL,
  shareJoinLinkPubkey,
  type ShareAnchor,
  type ShareJoinLink,
} from './shareJoinLink';
import { applyShareAccessEvent } from './shareUpdates';
import { guestGrants, linkMode } from './guestLinkProtocol';
import { acceptedShares, upsertAcceptedShare, type AcceptedShareRecord } from './shareLibrary';

/** Opening a v2 shared link and noticing folders shared with this account directly. */

const ACCESS_CHECK_MS = 4000;

function visitorContext() {
  const session = getCurrentNostrIdentitySession();
  const secretKey = getSecretKey();
  if (!session || session.status !== 'active' || !secretKey) return null;
  return { session, secretKey };
}

/**
 * Watch for the admin's signed access list authorizing this v2 link, then
 * keep the folder like any other accepted share. Returns a function that stops
 * watching.
 */
export function waitUntilJoined(
  link: ShareJoinLink,
  onJoined: (record: AcceptedShareRecord) => void,
  onUnavailable?: () => void,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const controller = new AbortController();
  const filter = { kinds: [KIND_DRIVE_ROOT], '#d': [link.share_id], '#l': [SHARE_ACCESS_LABEL] };

  function stop() {
    stopped = true;
    controller.abort();
    if (timer) clearTimeout(timer);
  }

  const consider = (latest: NonNullable<ReturnType<typeof latestGuestAccess>>) => {
    const context = visitorContext();
    if (stopped || !context) return;
    const { folder, event } = latest;
    const owner = snapshotMembers(folder.access!)[link.owner_profile_id];
    if (
      owner?.status !== 'active'
      || owner.role !== 'admin'
      || guestGrants(folder).get(shareJoinLinkPubkey(link)) !== linkMode(link)
      || !sharedFolderAppKeyCanAdmin(folder, projectSharedFolderKeys(folder), link.admin)
    ) {
      applyShareAccessEvent(link.share_id, event);
      stop();
      onUnavailable?.();
      return;
    }
    if (folder.share_id === context.session.profileId) return;
    if (folder.owner_profile_id === context.session.profileId) {
      const own = projectNostrIdentityRoster(context.session.profileId, context.session.rosterOps ?? []);
      if (!own.active_facets[event.pubkey]?.capabilities?.can_admin_profile) return;
    }
    const record: AcceptedShareRecord = {
      share_id: folder.share_id,
      local_profile_id: context.session.profileId,
      accepted_at: Math.floor(Date.now() / 1000),
      invite_payload: '',
      folder,
      shortcuts: [],
      opened_links: [link],
    };
    try {
      acceptedShares.update((records) => upsertAcceptedShare(records, record, {
        replaceForeignOwner: Boolean(link.key),
      }));
    } catch {
      return;
    }
    const current = joinedShare(link, get(acceptedShares));
    if (!current) return;
    stop();
    onJoined(current);
  };

  // A cached grant may predate removal. Make the first admission from the latest
  // issuer-signed ACL observed across the available configured relays.
  const check = async () => {
    try {
      const [{ getWorkerAdapter }, { getNostrRelayUrls }] = await Promise.all([
        import('../workerAdapter'),
        import('../nostr/client'),
      ]);
      const adapter = getWorkerAdapter();
      if (!adapter?.queryEvents || stopped) return;
      const reports = await Promise.allSettled(
        getNostrRelayUrls().map((relay) => adapter.queryEvents!([{ ...filter, authors: [link.admin], limit: 1 }, filter], {
          relays: [relay],
          cache: 'network-only',
          localEcho: false,
          isolated: true,
          sources: [],
          signal: controller.signal,
          deadline: Date.now() + 5000,
        })),
      );
      if (stopped || !reports.some((report) => report.status === 'fulfilled' && report.value.complete)) return;
      const events = reports.flatMap((report) => (report.status === 'fulfilled' ? report.value.events as Event[] : []));
      const latest = latestGuestAccess(link, events);
      if (latest) consider(latest);
    } finally {
      if (!stopped) timer = setTimeout(() => void check(), ACCESS_CHECK_MS);
    }
  };
  void check();
  return stop;
}

/** The folder, if this device has already opened it with this v2 link. */
export function joinedShare(link: ShareJoinLink, records: AcceptedShareRecord[]): AcceptedShareRecord | null {
  const context = visitorContext();
  if (!context || link.share_id === context.session.profileId) return null;
  return records.find((record) => record.share_id === link.share_id
    && record.local_profile_id === context.session.profileId
    && record.folder.owner_profile_id === link.owner_profile_id
    && record.opened_links?.some(opened => opened.key === link.key)
    && guestGrants(record.folder).get(shareJoinLinkPubkey(link)) === linkMode(link)
    && sharedFolderAppKeyCanAdmin(record.folder, projectSharedFolderKeys(record.folder), link.admin)) ?? null;
}

function directMemberShare(anchor: ShareAnchor, records: AcceptedShareRecord[]): AcceptedShareRecord | null {
  const context = visitorContext();
  if (!context || anchor.share_id === context.session.profileId) return null;
  return records.find((record) => record.share_id === anchor.share_id
    && record.local_profile_id === context.session.profileId
    && record.folder.owner_profile_id === anchor.owner_profile_id
    && projectSharedFolderKeys(record.folder).active_facets[context.session.appKeyPubkey]
    && sharedFolderAppKeyCanAdmin(record.folder, projectSharedFolderKeys(record.folder), anchor.admin)) ?? null;
}

function waitUntilDirectlyAdded(anchor: ShareAnchor, onAdded: (record: AcceptedShareRecord) => void): () => void {
  let stopped = false;
  let subscription: { stop: () => void } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const filter = { kinds: [KIND_DRIVE_ROOT], '#d': [anchor.share_id], '#l': [SHARE_ACCESS_LABEL] };

  function stop() {
    stopped = true;
    subscription?.stop();
    if (timer) clearTimeout(timer);
  }

  const consider = (event: Event) => {
    const context = visitorContext();
    if (stopped || !context) return;
    const folder = folderFromAccessEventForDirectMember(anchor, event, context.session.appKeyPubkey);
    if (!folder || folder.share_id === context.session.profileId) return;
    if (folder.owner_profile_id === context.session.profileId) {
      const own = projectNostrIdentityRoster(context.session.profileId, context.session.rosterOps ?? []);
      if (!own.active_facets[event.pubkey]?.capabilities?.can_admin_profile) return;
    }
    const record: AcceptedShareRecord = {
      share_id: folder.share_id,
      local_profile_id: context.session.profileId,
      accepted_at: Math.floor(Date.now() / 1000),
      invite_payload: '',
      folder,
      shortcuts: [],
    };
    try {
      acceptedShares.update((records) => upsertAcceptedShare(records, record));
    } catch {
      return;
    }
    const current = directMemberShare(anchor, get(acceptedShares));
    if (!current) return;
    stop();
    onAdded(current);
  };

  const check = () => {
    if (stopped) return;
    subscription?.stop();
    const sub = nostr.subscribe(filter, { closeAfterHistory: false });
    sub.on('event', consider);
    subscription = sub;
    timer = setTimeout(check, ACCESS_CHECK_MS);
  };
  check();
  return stop;
}

/** How long a folder someone shared is looked for before it is left until Drive opens again. */
const ADDED_WAIT_MS = 120_000;

/**
 * While Drive is open, notice folders that people share with this account
 * directly, and keep them like any other: the admin's signed access list,
 * once it includes this device, is the only thing trusted.
 */
export function watchSharesAddedToMe(): () => void {
  const waiting = new Map<string, () => void>();
  let subscription: { stop: () => void } | null = null;
  let watched = '';
  const consider = (event: Event) => {
    const context = visitorContext();
    if (!context) return;
    // Only this device can read it; anything else is ignored.
    const notice = readShareAddedNotice(event, context.secretKey);
    if (!notice || waiting.has(notice.share_id)) return;
    if (notice.share_id === context.session.profileId) return;
    if (notice.owner_profile_id === context.session.profileId) {
      try {
        const ownProjection = projectNostrIdentityRoster(context.session.profileId, context.session.rosterOps ?? []);
        if (!ownProjection.active_facets[event.pubkey]?.purposes?.includes('app_key')) return;
      } catch {
        return;
      }
    }
    const shareId = notice.share_id;
    const anchor: ShareAnchor = {
      share_id: shareId,
      owner_profile_id: notice.owner_profile_id,
      admin: event.pubkey,
      name: notice.name || 'Shared folder',
      role: notice.role,
    };
    if (directMemberShare(anchor, get(acceptedShares))) return;
    const stopWaiting = waitUntilDirectlyAdded(anchor, () => done());
    const timer = setTimeout(() => done(), ADDED_WAIT_MS);
    function done() {
      clearTimeout(timer);
      stopWaiting();
      waiting.delete(shareId);
    }
    waiting.set(shareId, done);
  };
  const refresh = () => {
    const context = visitorContext();
    const key = context && nostrStore.getState().pubkey === context.session.appKeyPubkey ? context.session.appKeyPubkey : '';
    if (key === watched) return;
    watched = key;
    subscription?.stop();
    subscription = null;
    for (const stop of [...waiting.values()]) stop();
    if (!key) return;
    const sub = nostr.subscribe({ kinds: [KIND_DRIVE_ROOT], '#l': [SHARE_ADDED_LABEL], '#p': [key] }, { closeAfterHistory: false });
    sub.on('event', consider);
    subscription = sub;
  };
  const stopSession = nostrStore.subscribe(refresh);
  return () => {
    stopSession();
    subscription?.stop();
    for (const stop of [...waiting.values()]) stop();
  };
}
