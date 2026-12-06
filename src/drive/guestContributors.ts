import { utf8ToBytes } from '@noble/hashes/utils.js';
import { getPublicKey, nip44 } from 'nostr-tools';
import type {
  NostrIdentityId,
  ResolvedShareRecipient,
  ShareRecipientProfileEvidence,
  SharedFolder,
} from './protocolTypes';
import {
  parseNostrIdentityFacetAcceptanceEvent,
  parseNostrIdentityRosterOpEvent,
} from './protocolProfileEvents';
import { projectNostrIdentityRoster } from './protocolProfileProjection';
import { resolveShareRecipientFromEvidence } from './protocolShareRecipients';
import { projectSharedFolderKeys, snapshotMembers } from './protocolShareSnapshot';
import { sharedFolderAppKeyCanAdmin } from './protocolShareAccess';
import { guestGrants, type SealedContributor } from './guestLinkProtocol';

const MAX_CONTRIBUTOR_PLAINTEXT = 32_768;
const MAX_CONTRIBUTOR_CIPHERTEXT = 60_000;
const MAX_CONTRIBUTOR_WRAPS = 128;
const MAX_CONTRIBUTORS = 4096;
const CONTENT_KEY_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const HEX32 = /^[0-9a-f]{64}$/;

/** Verified profile of a guest who published edits through an active v2 edit link. */
export interface LinkContributor {
  profile_id: NostrIdentityId;
  grant_pubkey: string;
  writer_pubkey: string;
  display_name?: string;
  representative_pubkey: string;
  representative_npub: string;
  app_pubkeys: string[];
  linked_social_pubkeys: string[];
  genesis_id?: string;
  seen_at: number;
}

export function contributorToResolved(contributor: LinkContributor): ResolvedShareRecipient {
  return {
    profile_id: contributor.profile_id,
    representative_pubkey: contributor.representative_pubkey,
    representative_npub: contributor.representative_npub,
    ...(contributor.display_name ? { display_name: contributor.display_name } : {}),
    app_pubkeys: [...contributor.app_pubkeys],
    linked_social_pubkeys: [...contributor.linked_social_pubkeys],
  };
}

/** Active admin app-key pubkeys of `folder`, sorted deterministically. */
export function shareAdminPubkeys(folder: SharedFolder): string[] {
  const projection = projectSharedFolderKeys(folder);
  return Object.keys(projection.active_facets)
    .filter((pubkey) => sharedFolderAppKeyCanAdmin(folder, projection, pubkey))
    .sort();
}

function generateContentKey(): string {
  const random = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(random, (byte) => CONTENT_KEY_ALPHABET[byte & 63]).join('');
}

/** Encrypt profile evidence strictly to active folder admin app keys. */
export function sealGuestContributor(
  folder: SharedFolder,
  deviceSecretKey: Uint8Array,
  evidence: ShareRecipientProfileEvidence,
): SealedContributor | undefined {
  const admins = shareAdminPubkeys(folder);
  if (admins.length === 0 || admins.length > MAX_CONTRIBUTOR_WRAPS) return undefined;
  const payload = JSON.stringify(evidence);
  if (utf8ToBytes(payload).length > MAX_CONTRIBUTOR_PLAINTEXT) return undefined;
  const contentKey = generateContentKey();
  const ciphertext = nip44.v2.encrypt(payload, utf8ToBytes(contentKey));
  if (ciphertext.length > MAX_CONTRIBUTOR_CIPHERTEXT) return undefined;
  const wraps: Record<string, string> = {};
  for (const admin of admins) {
    if (!HEX32.test(admin)) continue;
    wraps[admin] = nip44.v2.encrypt(
      contentKey,
      nip44.v2.utils.getConversationKey(deviceSecretKey, admin),
    );
  }
  return Object.keys(wraps).length > 0 ? { ciphertext, wraps } : undefined;
}

/** Decrypt and strictly verify contributor evidence if this device is an active folder admin. */
export function openGuestContributor(
  folder: SharedFolder,
  deviceSecretKey: Uint8Array,
  writerPubkey: string,
  grantPubkey: string,
  sealed: SealedContributor,
  seenAt: number,
  existing?: Record<string, LinkContributor>,
): LinkContributor | null {
  try {
    const devicePubkey = getPublicKey(deviceSecretKey);
    const projection = projectSharedFolderKeys(folder);
    if (!sharedFolderAppKeyCanAdmin(folder, projection, devicePubkey)) return null;
    if (
      typeof sealed.ciphertext !== 'string'
      || sealed.ciphertext.length === 0
      || sealed.ciphertext.length > MAX_CONTRIBUTOR_CIPHERTEXT
      || !sealed.wraps
      || typeof sealed.wraps !== 'object'
      || Object.keys(sealed.wraps).length > MAX_CONTRIBUTOR_WRAPS
    ) {
      return null;
    }
    const wrap = sealed.wraps[devicePubkey];
    if (typeof wrap !== 'string') return null;
    const keyText = nip44.v2.decrypt(
      wrap,
      nip44.v2.utils.getConversationKey(deviceSecretKey, writerPubkey),
    );
    const keyBytes = utf8ToBytes(keyText);
    if (keyBytes.length !== 32) return null;
    const plain = nip44.v2.decrypt(sealed.ciphertext, keyBytes);
    if (utf8ToBytes(plain).length > MAX_CONTRIBUTOR_PLAINTEXT) return null;
    const claimed = JSON.parse(plain) as ShareRecipientProfileEvidence;
    return verifyContributorEvidence(folder, claimed, writerPubkey, grantPubkey, seenAt, existing);
  } catch {
    return null;
  }
}

function verifyContributorEvidence(
  folder: SharedFolder,
  claimed: ShareRecipientProfileEvidence,
  writerPubkey: string,
  grantPubkey: string,
  seenAt: number,
  existing?: Record<string, LinkContributor>,
): LinkContributor | null {
  const requester = (claimed.representative_pubkey ?? '').toLowerCase();
  if (!HEX32.test(requester) || requester !== writerPubkey) return null;
  const rawName = typeof claimed.display_name === 'string' ? claimed.display_name.trim().slice(0, 80) : '';
  const evidence: ShareRecipientProfileEvidence = {
    profile_id: claimed.profile_id,
    representative_pubkey: requester,
    ...(rawName ? { display_name: rawName } : {}),
    roster_ops: (claimed.roster_ops ?? []).map((op) => parseNostrIdentityRosterOpEvent(JSON.parse(op.event_json))),
    acceptances: (claimed.acceptances ?? claimed.facet_acceptances ?? [])
      .map((acceptance) => parseNostrIdentityFacetAcceptanceEvent(JSON.parse(acceptance.event_json))),
  };
  const resolved = resolveShareRecipientFromEvidence(evidence);
  if (!resolved.app_pubkeys.includes(requester)) return null;
  if (resolved.profile_id === folder.owner_profile_id || resolved.profile_id === folder.share_id) return null;
  const roster = projectNostrIdentityRoster(resolved.profile_id, evidence.roster_ops ?? []);
  const genesis = evidence.roster_ops?.find((op) => op.op_id === roster.accepted_op_ids[0]);
  if (!genesis) return null;

  const access = folder.access;
  if (!access) return null;
  const members = snapshotMembers(access);
  if (members[resolved.profile_id]?.status === 'revoked') return null;
  const devices = access.devices ?? {};
  if (resolved.app_pubkeys.some((key) =>
    access.tombstones?.[key] || (devices[key] && devices[key]!.profile_id !== resolved.profile_id),
  )) {
    return null;
  }
  const pinned = existing?.[resolved.profile_id]?.genesis_id;
  if (pinned && pinned !== genesis.op_id) return null;

  const bound = Object.values(devices)
    .filter((device) => device.profile_id === resolved.profile_id)
    .map((device) => device.pubkey);
  if (
    bound.length > 0
    && !bound.includes(genesis.signer_pubkey)
    && !resolved.app_pubkeys.some((key) => bound.includes(key))
  ) {
    return null;
  }
  return {
    profile_id: resolved.profile_id,
    grant_pubkey: grantPubkey,
    writer_pubkey: writerPubkey,
    ...(resolved.display_name ? { display_name: resolved.display_name } : {}),
    representative_pubkey: resolved.representative_pubkey,
    representative_npub: resolved.representative_npub,
    app_pubkeys: [...resolved.app_pubkeys],
    linked_social_pubkeys: [...resolved.linked_social_pubkeys],
    genesis_id: genesis.op_id,
    seen_at: seenAt,
  };
}

export function mergeLinkContributor(
  existing: Record<string, LinkContributor> | undefined,
  incoming: LinkContributor,
): Record<string, LinkContributor> | null {
  const current = existing ?? {};
  const prior = current[incoming.profile_id];
  if (!prior && Object.keys(current).length >= MAX_CONTRIBUTORS) return null;
  if (prior?.genesis_id && incoming.genesis_id && prior.genesis_id !== incoming.genesis_id) return null;
  const merged: LinkContributor = prior
    ? {
        ...prior,
        grant_pubkey: incoming.grant_pubkey,
        writer_pubkey: incoming.writer_pubkey,
        ...(incoming.display_name
          ? { display_name: incoming.display_name }
          : prior.display_name
            ? { display_name: prior.display_name }
            : {}),
        representative_pubkey: incoming.representative_pubkey,
        representative_npub: incoming.representative_npub,
        app_pubkeys: incoming.app_pubkeys,
        linked_social_pubkeys: incoming.linked_social_pubkeys,
        genesis_id: prior.genesis_id ?? incoming.genesis_id,
        seen_at: Math.max(prior.seen_at, incoming.seen_at),
      }
    : incoming;
  if (prior && JSON.stringify(prior) === JSON.stringify(merged)) return null;
  return { ...current, [incoming.profile_id]: merged };
}

/** Active contributors who edited via an active v2 edit link and do not yet hold direct edit/admin access. */
export function activeLinkContributors(
  folder: SharedFolder,
  contributors: Record<string, LinkContributor> | undefined,
): LinkContributor[] {
  if (!contributors || !folder.access) return [];
  const grants = guestGrants(folder);
  const members = snapshotMembers(folder.access);
  const tombstones = folder.access.tombstones ?? {};
  return Object.values(contributors)
    .filter((contributor) => {
      if (grants.get(contributor.grant_pubkey) !== 'editor') return false;
      if (contributor.profile_id === folder.owner_profile_id || contributor.profile_id === folder.share_id) return false;
      const member = members[contributor.profile_id];
      if (member?.status === 'revoked') return false;
      if (member?.status === 'active' && member.role !== 'reader') return false;
      if (contributor.app_pubkeys.some((key) => tombstones[key])) return false;
      return true;
    })
    .sort((a, b) => b.seen_at - a.seen_at || a.profile_id.localeCompare(b.profile_id));
}

export function isLinkContributor(value: unknown): value is LinkContributor {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<LinkContributor>;
  return typeof item.profile_id === 'string'
    && typeof item.grant_pubkey === 'string' && HEX32.test(item.grant_pubkey)
    && typeof item.writer_pubkey === 'string' && HEX32.test(item.writer_pubkey)
    && typeof item.representative_pubkey === 'string' && HEX32.test(item.representative_pubkey)
    && typeof item.representative_npub === 'string'
    && Array.isArray(item.app_pubkeys) && item.app_pubkeys.every((k) => typeof k === 'string' && HEX32.test(k))
    && Array.isArray(item.linked_social_pubkeys)
    && typeof item.seen_at === 'number' && Number.isFinite(item.seen_at);
}
