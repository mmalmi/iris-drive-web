import { getPublicKey, type Event, type Filter } from 'nostr-tools';
import { getNostrRelayUrls } from '../nostr/client';
import { getWorkerAdapter } from '../workerAdapter';
import { publishConfirmedEvent } from '../lib/relayHolds';
import { documentKind } from '../lib/documentNames';
import { guestGrants } from './guestLinkProtocol';
import { openGuestRooms } from './guestRooms';
import { checkpointComment, commentRoom, openComment, type CommentPolicy, type SharedComment } from './guestCommentProtocol';
import { projectSharedFolderKeys } from './protocolShareSnapshot';
import { sharedFolderAppKeyCanAdmin, sharedFolderAuthorizedWriterPubkeys } from './protocolShareAccess';
import type { SharedFolder } from './protocolTypes';
import type { AcceptedShareRecord } from './shareLibrary';

export function commentPolicy(folder: SharedFolder): CommentPolicy {
  const projection = projectSharedFolderKeys(folder);
  const writers = sharedFolderAuthorizedWriterPubkeys(folder, projection);
  return { writers: new Set(writers), grants: guestGrants(folder), removed: new Set(Object.keys(folder.access?.tombstones ?? {})),
    admins: new Set(writers.filter(key => sharedFolderAppKeyCanAdmin(folder, projection, key))) };
}

export function hadLinkRoom(folder: SharedFolder): boolean {
  return Object.values(folder.access?.key_epochs ?? {}).some(epoch =>
    Object.keys(epoch.wrapped_secrets ?? {}).some(key => !folder.access?.devices?.[key]));
}

/** Each successfully changed epoch has its own admin-authenticated copy, including the
 * dormant epoch after removal of the final link. Never accept a post-revocation backdate. */
export async function checkpointSharedComments(previous: AcceptedShareRecord, next: SharedFolder, key: Uint8Array): Promise<void> {
  const item = previous.root_item ?? previous.folder.source_path.split('/').at(-1);
  if (!item || !['document', 'sheet', 'slides'].includes(documentKind(item) ?? '') || !hadLinkRoom(previous.folder)) return;
  const source = openGuestRooms(previous.folder, [key], true)[0];
  const target = openGuestRooms(next, [key], true)[0];
  const latest = (folder: SharedFolder) => Math.max(...Object.keys(folder.access?.key_epochs ?? {}).map(Number));
  if (!source || !target || source.epoch !== latest(previous.folder) || target.epoch !== latest(next)) {
    throw new Error('This device cannot open the current shared comments.');
  }
  const policy = commentPolicy(previous.folder);
  const nextPolicy = commentPolicy(next);
  const lostPosters = [...policy.writers].some(id => !nextPolicy.writers.has(id));
  const lostAdmin = [...(policy.admins ?? [])].some(id => !nextPolicy.admins?.has(id));
  if (source.epoch === target.epoch && !lostPosters && !lostAdmin) return;
  if (!nextPolicy.admins?.has(getPublicKey(key))) throw new Error('Only an admin can retain shared comments.');
  const oldRoom = commentRoom(next.share_id, [item], source);
  const newRoom = commentRoom(next.share_id, [item], target);
  const adapter = getWorkerAdapter();
  if (!adapter?.queryEvents) throw new Error('Waiting for the shared comments. Try again when connected.');
  const query = adapter.queryEvents.bind(adapter);
  const comments = new Map<string, SharedComment>();
  const seen = new Set<string>();
  const reports = await Promise.allSettled(getNostrRelayUrls().map(async relay => {
    let until: number | undefined;
    // NIP-01 sorts newest first. Include the boundary second when requesting the next page.
    // Increase the window if every result is in that second, so no same-time messages disappear.
    let limit = 256;
    while (true) {
      const filter: Filter = { kinds: [30078], '#d': [oldRoom.topic], limit, ...(until !== undefined && { until }) };
      const report = await query([filter], {
        relays: [relay], cache: 'network-only', localEcho: false, isolated: true, sources: [], deadline: Date.now() + 7000,
      });
      for (const item of report.events) {
        const event = item as Event;
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        const message = openComment(oldRoom, event, policy);
        if (message) comments.set(message.id, message);
      }
      if (!report.complete) return false;
      if (report.events.length < limit) return true;
      const oldest = report.events.reduce((at, event) => Math.min(at, event.created_at), Infinity);
      limit = oldest === until ? limit * 2 : 256;
      until = oldest;
    }
  }));
  if (!reports.some(report => report.status === 'fulfilled' && report.value)) {
    throw new Error('Waiting for the shared comments. Try again when connected.');
  }
  for (const message of comments.values()) await publishConfirmedEvent(checkpointComment(newRoom, key, message));
}
