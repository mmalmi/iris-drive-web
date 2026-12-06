import { generateSecretKey, getEventHash, getPublicKey, nip44, type Event } from 'nostr-tools';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { get, writable } from 'svelte/store';
import type { ShareRecipientProfileEvidence, SharedFolder } from './protocolTypes';
import { guestGrants, guestRoom, makeGuestProof, readGuestHead, sealGuestHead, type GuestProof } from './guestLinkProtocol';
import {
  mergeLinkContributor,
  openGuestContributor,
  sealGuestContributor,
  shareAdminPubkeys,
} from './guestContributors';
import type { ShareJoinLink } from './shareJoinLink';
import { getCurrentNostrIdentitySession, getSecretKey } from '../nostr/auth';
import { acceptedShares } from './shareLibrary';

export type OpenGuestRoom = ReturnType<typeof guestRoom> & { epoch: number };
const roomCache = new WeakMap<object, Map<string, OpenGuestRoom | null>>();
const writers = new Map<string, Map<string, Set<string>>>();
export const guestWritersChanged = writable(0);

const accessRooms = new WeakMap<object, Map<string, OpenGuestRoom[]>>();
export function openGuestRooms(folder: SharedFolder, keys: Uint8Array[], includeDormant = false): OpenGuestRoom[] {
  const rooms: OpenGuestRoom[] = [];
  if (!folder.access || (!includeDormant && !guestGrants(folder).size)) return rooms;
  let cacheByKeys = accessRooms.get(folder.access);
  if (!cacheByKeys) {
    cacheByKeys = new Map();
    accessRooms.set(folder.access, cacheByKeys);
  }
  const keySet = keys.map(key => bytesToHex(key)).join('/');
  const cached = cacheByKeys.get(keySet);
  if (cached) return cached;
  const recipients = keys.map(key => ({ key, pubkey: getPublicKey(key) }));
  for (const epoch of Object.values(folder.access?.key_epochs ?? {}).sort((a,b) => b.epoch - a.epoch)) {
    let cache = roomCache.get(epoch);
    if (!cache) { cache = new Map(); roomCache.set(epoch, cache); }
    for (const {key, pubkey} of recipients) {
      const wrap = epoch.wrapped_secrets?.[pubkey];
      if (!wrap) continue;
      if (!cache.has(pubkey)) {
        try {
          const value = nip44.v2.decrypt(wrap, nip44.v2.utils.getConversationKey(key, epoch.signed_by_pubkey));
          cache.set(pubkey, { ...guestRoom(utf8ToBytes(value)), epoch: epoch.epoch });
        } catch { cache.set(pubkey, null); }
      }
      const room = cache.get(pubkey);
      if (room) { rooms.push(room); break; }
    }
  }
  cacheByKeys.set(keySet, rooms);
  return rooms;
}

const verifiedHeads = new WeakMap<SharedFolder, Map<string, { signature: string; proof: GuestProof }>>();

/** Polling sees the same signed heads repeatedly. Reuse an authenticated result only
 * for identical signed bytes under the same ACL and room. */
export function verifiedGuestHead(room: OpenGuestRoom, folder: SharedFolder, event: Event): GuestProof | null {
  let cache = verifiedHeads.get(folder);
  const known = cache?.get(event.id);
  if (known && known.signature === event.sig && event.tags[0]?.[1] === room.topic) {
    try { if (getEventHash(event) === event.id) return known.proof; } catch { return null; }
  }
  const proof = readGuestHead(room, folder, event);
  if (!proof) return null;
  recordGuestWriter(folder, proof);
  if (proof.root && proof.contributor) {
    recordVerifiedContributor(folder, proof, event.created_at);
  }
  if (!cache) { cache = new Map(); verifiedHeads.set(folder, cache); }
  if (cache.size >= 256) cache.delete(cache.keys().next().value!);
  cache.set(event.id, { signature: event.sig, proof });
  return proof;
}

function recordVerifiedContributor(folder: SharedFolder, proof: GuestProof, seenAt: number): void {
  if (!proof.contributor) return;
  const session = getCurrentNostrIdentitySession();
  const deviceKey = getSecretKey();
  if (!session || session.status !== 'active' || !deviceKey) return;
  const existingRecord = get(acceptedShares).find(
    (record) => record.share_id === folder.share_id && record.local_profile_id === session.profileId,
  );
  if (!existingRecord) return;
  const contributor = openGuestContributor(
    folder,
    deviceKey,
    proof.announcement.pubkey,
    proof.grant.pubkey,
    proof.contributor,
    seenAt,
    existingRecord.link_contributors,
  );
  if (!contributor) return;
  const nextContributors = mergeLinkContributor(existingRecord.link_contributors, contributor);
  if (!nextContributors) return;
  acceptedShares.update((records) => records.map((record) => {
    if (record.share_id !== folder.share_id || record.local_profile_id !== session.profileId) return record;
    const merged = mergeLinkContributor(record.link_contributors, contributor);
    return merged ? { ...record, link_contributors: merged } : record;
  }));
}

export function recordGuestWriter(folder: SharedFolder, proof: GuestProof): void {
  const byLink = writers.get(folder.share_id) ?? new Map<string, Set<string>>();
  const known = byLink.get(proof.grant.pubkey) ?? new Set<string>();
  if (known.has(proof.announcement.pubkey) || known.size >= 4096) return;
  known.add(proof.announcement.pubkey);
  byLink.set(proof.grant.pubkey, known);
  writers.set(folder.share_id, byLink);
  guestWritersChanged.update(n => n + 1);
}

export function guestWriterKeys(folder: SharedFolder): string[] {
  const known = writers.get(folder.share_id);
  if (!known) return [];
  return [...new Set([...guestGrants(folder)].flatMap(([pubkey, role]) =>
    role === 'editor' ? [...(known.get(pubkey) ?? [])] : []))].filter(key => !folder.access?.tombstones?.[key]).sort();
}

export interface PublishGuestHeadOptions {
  folder?: SharedFolder;
  contributorEvidence?: ShareRecipientProfileEvidence;
}

/** One opaque relay address per local device and share. An enrollment never replaces that device's root. */
export async function publishGuestHead(
  shareId: string,
  room: OpenGuestRoom,
  link: ShareJoinLink,
  device: Uint8Array,
  root?: Event,
  options?: PublishGuestHeadOptions,
) {
  const slot = 'iris-drive.guest-head.v2/' + shareId + '/' + getPublicKey(device);
  const send = async () => {
    const saved = JSON.parse(localStorage.getItem(slot) ?? '{}') as {
      key?: string;
      root?: Event;
      time?: number;
      topic?: string;
      grantKey?: string;
      adminsTag?: string;
      confirmed?: boolean;
    };
    const grantKey = getPublicKey(hexToBytes(link.key));
    const sameGrant = saved.topic === room.topic && saved.grantKey === grantKey;
    const adminsTag = options?.folder ? shareAdminPubkeys(options.folder).join(',') : '';
    if (!root && sameGrant && saved.confirmed && (!saved.root || saved.adminsTag === adminsTag)) return true;
    const outer = saved.key ? hexToBytes(saved.key) : generateSecretKey();
    const at = Math.max(Math.floor(Date.now()/1000), (saved.time ?? 0) + 1);
    const proof = makeGuestProof(shareId, hexToBytes(link.key), device, getPublicKey(outer));
    if (root) proof.root = root;
    else if (saved.root && sameGrant) proof.root = saved.root;
    if (proof.root && options?.folder && options.contributorEvidence) {
      const sealed = sealGuestContributor(options.folder, device, options.contributorEvidence);
      if (sealed) proof.contributor = sealed;
    }
    const envelope = sealGuestHead(room, outer, proof, at);
    // Reserve sequence and outer key across retries. The room remains pending until remote acceptance.
    const pending = {
      key: bytesToHex(outer),
      time: at,
      root: proof.root,
      topic: room.topic,
      grantKey,
      ...(proof.contributor ? { adminsTag } : {}),
    };
    localStorage.setItem(slot, JSON.stringify(pending));
    const { publishConfirmedEvent } = await import('../lib/relayHolds');
    await publishConfirmedEvent(envelope);
    localStorage.setItem(slot, JSON.stringify({ ...pending, confirmed: true }));
    return true;
  };
  return navigator.locks ? navigator.locks.request(slot, send) : send();
}
