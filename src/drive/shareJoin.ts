import { get } from 'svelte/store';
import type { Event } from 'nostr-tools';
import { nostr, nostrStore } from '../nostr';
import { getCurrentNostrIdentitySession, getSecretKey } from '../nostr/auth';
import { publishEvent } from '../lib/nostrPublish';
import { ownDisplayName } from './ownDisplayName';
import { KIND_DRIVE_ROOT, projectNostrIdentityRoster, sharedFolderAppKeyCanAdmin } from './protocol';
import { projectSharedFolderKeys, snapshotMembers } from './protocolShareSnapshot';
import { recipientEvidenceForAppKey, SHARE_ACCESS_LABEL } from './shareAdmin';
import {
  buildShareJoinRequest,
  folderFromAccessEventForJoin,
  readShareAddedNotice,
  SHARE_ADDED_LABEL,
  shareJoinLinkPubkey,
  latestGuestAccess,
  type ShareJoinLink,
} from './shareJoinLink';
import { applyShareAccessEvent } from './shareUpdates';
import { guestGrants, linkMode } from './guestLinkProtocol';
import { acceptedShares, upsertAcceptedShare, type AcceptedShareRecord } from './shareLibrary';

/** Joining a shared folder from a link: ask, then wait for an admin's device to add this one. */

const ACCESS_CHECK_MS = 4000;

function visitorContext() {
  const session = getCurrentNostrIdentitySession();
  const secretKey = getSecretKey();
  if (!session || session.status !== 'active' || !secretKey) return null;
  return { session, secretKey };
}

/** Send the request. Sending it again is harmless: it replaces the earlier one. */
export async function requestToJoin(link: ShareJoinLink): Promise<void> {
  const context = visitorContext();
  if (!context) throw new Error('Sign in to join this folder');
  const { session, secretKey } = context;
  if (link.v === 2) return; // A v2 link is an already issued grant. Never send profile evidence.
  const requestedAt = Math.floor(Date.now() / 1000);
  await publishEvent(buildShareJoinRequest(link, recipientEvidenceForAppKey({
    appKeySecretKey: secretKey,
    profileId: session.profileId,
    rosterOps: session.rosterOps ?? [],
    displayName: await ownDisplayName(session),
    acceptedAt: requestedAt,
  }), requestedAt));
}

/**
 * Watch for the admin's signed access list that includes this device, then
 * keep the folder like any other accepted share. Returns a function that stops
 * watching.
 */
export function waitUntilJoined(link: ShareJoinLink, onJoined: (record: AcceptedShareRecord) => void, onUnavailable?: () => void): () => void {
  let stopped = false;
  let subscription: { stop: () => void } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const filter = { kinds: [KIND_DRIVE_ROOT], '#d': [link.share_id], '#l': [SHARE_ACCESS_LABEL] };

  function stop() {
    stopped = true;
    subscription?.stop();
    if (timer) clearTimeout(timer);
  }
  const consider = (event: Event, latest?: NonNullable<ReturnType<typeof latestGuestAccess>>) => {
    const context = visitorContext();
    if (stopped || !context) return;
    const folder = latest?.folder ?? folderFromAccessEventForJoin(link, event, context.session.appKeyPubkey);
    if (!folder) return;
    const owner = latest && snapshotMembers(folder.access!)[link.owner_profile_id];
    if (latest && (owner?.status !== 'active' || owner.role !== 'admin' || guestGrants(folder).get(shareJoinLinkPubkey(link)) !== linkMode(link)
      || !sharedFolderAppKeyCanAdmin(folder, projectSharedFolderKeys(folder), link.admin))) {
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
      ...(link.v === 2 && { opened_links: [link] }),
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
  if (link.v === 2) {
    // A cached grant may predate removal. Make the first admission from the latest
    // issuer-signed ACL observed across the available configured relays.
    const controller = new AbortController();
    const check = async () => {
      try {
        const [{ getWorkerAdapter }, { getNostrRelayUrls }] = await Promise.all([import('../workerAdapter'), import('../nostr/client')]);
        const adapter = getWorkerAdapter();
        if (!adapter?.queryEvents || stopped) return;
        const reports = await Promise.allSettled(getNostrRelayUrls().map(relay => adapter.queryEvents!([{ ...filter, authors: [link.admin], limit: 1 }, filter], {
          relays: [relay], cache: 'network-only', localEcho: false, isolated: true, sources: [],
          signal: controller.signal, deadline: Date.now() + 5000,
        })));
        if (stopped || !reports.some(report => report.status === 'fulfilled' && report.value.complete)) return;
        const events = reports.flatMap(report => report.status === 'fulfilled' ? report.value.events as Event[] : []);
        const latest = latestGuestAccess(link, events);
        if (latest) consider(latest.event, latest);
      } finally {
        if (!stopped) timer = setTimeout(() => void check(), ACCESS_CHECK_MS);
      }
    };
    void check();
    return () => { controller.abort(); stop(); };
  }
  // A relay that was slow to store the list is asked again until the list arrives.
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

/** The folder, if this device has already joined it. */
export function joinedShare(link: ShareJoinLink, records: AcceptedShareRecord[]): AcceptedShareRecord | null {
  const context = visitorContext();
  if (!context || link.share_id === context.session.profileId) return null;
  return records.find((record) => record.share_id === link.share_id
    && record.local_profile_id === context.session.profileId
    && record.folder.owner_profile_id === link.owner_profile_id
    && (link.v === 2
      ? record.opened_links?.some(opened => opened.key === link.key) && guestGrants(record.folder).get(shareJoinLinkPubkey(link)) === linkMode(link)
      : projectSharedFolderKeys(record.folder).active_facets[context.session.appKeyPubkey])
    && sharedFolderAppKeyCanAdmin(record.folder, projectSharedFolderKeys(record.folder), link.admin)) ?? null;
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
    const link: ShareJoinLink = {
      v: 1,
      share_id: shareId,
      owner_profile_id: notice.owner_profile_id,
      admin: event.pubkey,
      name: notice.name || 'Shared folder',
      role: notice.role,
      key: '',
    };
    if (joinedShare(link, get(acceptedShares))) return;
    const stopWaiting = waitUntilJoined(link, () => done());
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
