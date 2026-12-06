import type { Event, Filter } from 'nostr-tools';
import { verifyEvent } from 'nostr-pubsub/verify';
import { nostr } from '../nostr';
import { getCurrentNostrIdentitySession, getSecretKey } from '../nostr/auth';
import { partitionRosterOpsByBootstrap } from '../nostr/driveRosterRefresh';
import { publishEvent } from '../lib/nostrPublish';
import {
  KIND_NOSTR_IDENTITY_FACET_ACCEPTANCE,
  KIND_NOSTR_IDENTITY_KEY_REVOCATION,
  KIND_NOSTR_IDENTITY_ROSTER_OP,
  isAcceptanceRevokedForPurpose,
  parseNostrIdentityFacetAcceptanceEvent,
  parseNostrIdentityKeyRevocationEvent,
  parseNostrIdentityRosterOpEvent,
  resolveShareRecipientFromProfileEvidence,
  signNostrIdentityFacetAcceptance,
  type NostrIdentityId,
  type ResolvedShareRecipient,
  type SignedNostrIdentityFacetAcceptance,
  type SignedNostrIdentityKeyRevocation,
  type SignedNostrIdentityRosterOp,
} from './protocol';

/**
 * Finding the devices of a person to add to a shared folder by their key.
 *
 * A folder key is given to devices, so adding someone means learning which
 * devices are theirs. Their Drive profile's device list is on relays; each
 * device also says there, once, that it belongs to that profile, which is
 * what lets someone else trust the list. This is the one place sharing waits
 * for relays, and only when a person is being added.
 */

const LOOKUP_MS = 8000;
const ACCEPTANCE_KEY = 'iris-drive.share-acceptance.v1';

/** Say once, for this device, that it belongs to its Drive profile, so others can add it to folders. */
export async function publishOwnShareAcceptance(): Promise<void> {
  const session = getCurrentNostrIdentitySession();
  const secretKey = getSecretKey();
  if (!session || session.status !== 'active' || !secretKey) return;
  const added = (session.rosterOps ?? [])
    .filter((op) => op.content.op.op === 'add_facet' && op.content.op.facet.pubkey === session.appKeyPubkey)
    .sort((a, b) => a.content.created_at - b.content.created_at || a.op_id.localeCompare(b.op_id))
    .at(-1);
  if (!added) return;
  const marker = `${session.profileId}:${session.appKeyPubkey}:${added.op_id}`;
  try {
    if (localStorage.getItem(ACCEPTANCE_KEY) === marker) return;
  } catch {
    // Without storage it is sent again next time, which is harmless.
  }
  // It repeats what the profile's public device list already says (this key
  // is an app key of this profile), signed by the key itself. Dated when the
  // device was added, so it does not tell when the device was last used.
  const acceptance = signNostrIdentityFacetAcceptance({
    signerSecretKey: secretKey,
    profileId: session.profileId,
    purposes: ['app_key'],
    rosterOpId: added.op_id,
    acceptedAt: added.content.created_at,
  });
  await publishEvent(JSON.parse(acceptance.event_json) as Event);
  try {
    localStorage.setItem(ACCEPTANCE_KEY, marker);
  } catch {
    // See above.
  }
}

/** Collect events until relays have sent what they hold, or the time is up. */
function collect(filter: Filter, timeoutMs: number): Promise<Event[]> {
  return new Promise((resolve) => {
    const events: Event[] = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sub.stop();
      resolve(events);
    };
    const sub = nostr.subscribe(filter, { closeAfterHistory: true });
    const timer = setTimeout(finish, timeoutMs);
    sub.on('event', (event: Event) => {
      try {
        if (verifyEvent(event)) events.push(event);
      } catch {
        // Ignore what does not verify.
      }
    });
    sub.on('history', finish);
  });
}

/**
 * Rank candidate `profile_id`s from events signed by `pubkey`, newest
 * non-revoked acceptance (or roster op) first so linking a newer Drive profile
 * supersedes an older one automatically.
 */
export function rankedCandidateProfileIdsForPubkey(
  pubkey: string,
  ownEvents: Event[],
): NostrIdentityId[] {
  const normalized = pubkey.trim().toLowerCase();
  const revocations: SignedNostrIdentityKeyRevocation[] = [];
  for (const event of ownEvents) {
    try {
      const rev = parseNostrIdentityKeyRevocationEvent(event);
      if (rev.signer_pubkey === normalized) revocations.push(rev);
    } catch {
      // Not a revocation.
    }
  }
  const latest = new Map<NostrIdentityId, { ts: number; id: string }>();
  const record = (profileId: NostrIdentityId, ts: number, id: string) => {
    const prev = latest.get(profileId);
    if (!prev || ts > prev.ts || (ts === prev.ts && id > prev.id)) {
      latest.set(profileId, { ts, id });
    }
  };
  for (const event of ownEvents) {
    try {
      const acc = parseNostrIdentityFacetAcceptanceEvent(event);
      if (acc.signer_pubkey === normalized) {
        const active = (['social_profile', 'app_key'] as const).some((purpose) => (
          acc.content.purposes.includes(purpose)
          && !isAcceptanceRevokedForPurpose(acc, purpose, revocations)
        ));
        if (active) record(acc.content.profile_id, acc.content.accepted_at, acc.acceptance_id);
      }
      continue;
    } catch {
      // Try as roster op.
    }
    try {
      const op = parseNostrIdentityRosterOpEvent(event);
      if (op.signer_pubkey === normalized) {
        record(op.content.profile_id, op.content.created_at, op.op_id);
      }
    } catch {
      // Ignore.
    }
  }
  return [...latest.entries()]
    .sort(([, a], [, b]) => b.ts - a.ts || b.id.localeCompare(a.id))
    .map(([profileId]) => profileId);
}

/** Active (non-revoked) `social_profile` acceptances signed by `pubkey`, newest first. */
export function activeSocialProfileAcceptancesFromEvents(
  pubkey: string,
  ownEvents: Event[],
): Array<{ profileId: NostrIdentityId; acceptanceIds: string[] }> {
  const normalized = pubkey.trim().toLowerCase();
  const revocations: SignedNostrIdentityKeyRevocation[] = [];
  for (const event of ownEvents) {
    try {
      const rev = parseNostrIdentityKeyRevocationEvent(event);
      if (rev.signer_pubkey === normalized) revocations.push(rev);
    } catch {
      // Ignore.
    }
  }
  const grouped = new Map<NostrIdentityId, { ts: number; acceptanceIds: string[] }>();
  for (const event of ownEvents) {
    let acc: SignedNostrIdentityFacetAcceptance;
    try {
      acc = parseNostrIdentityFacetAcceptanceEvent(event);
    } catch {
      continue;
    }
    if (
      acc.signer_pubkey !== normalized
      || !acc.content.purposes.includes('social_profile')
      || isAcceptanceRevokedForPurpose(acc, 'social_profile', revocations)
    ) {
      continue;
    }
    const existing = grouped.get(acc.content.profile_id) ?? { ts: acc.content.accepted_at, acceptanceIds: [] };
    if (acc.content.accepted_at > existing.ts) existing.ts = acc.content.accepted_at;
    if (!existing.acceptanceIds.includes(acc.acceptance_id)) existing.acceptanceIds.push(acc.acceptance_id);
    grouped.set(acc.content.profile_id, existing);
  }
  return [...grouped.entries()]
    .sort(([idA, a], [idB, b]) => b.ts - a.ts || idA.localeCompare(idB))
    .map(([profileId, { acceptanceIds }]) => ({ profileId, acceptanceIds }));
}

function resolveProfileCandidateFromEvents(
  profileId: NostrIdentityId,
  pubkey: string,
  ownEvents: Event[],
  profileEvents: Event[],
): ResolvedShareRecipient | null {
  const rosterOps: SignedNostrIdentityRosterOp[] = [];
  const acceptances: SignedNostrIdentityFacetAcceptance[] = [];
  const revocations: SignedNostrIdentityKeyRevocation[] = [];
  for (const event of [...ownEvents, ...profileEvents]) {
    try {
      rosterOps.push(parseNostrIdentityRosterOpEvent(event));
      continue;
    } catch {
      // Try acceptance.
    }
    try {
      acceptances.push(parseNostrIdentityFacetAcceptanceEvent(event));
      continue;
    } catch {
      // Try revocation.
    }
    try {
      revocations.push(parseNostrIdentityKeyRevocationEvent(event));
    } catch {
      // Ignore unrelated fact events.
    }
  }
  const unique = <T extends { event_json: string }>(items: T[]) =>
    [...new Map(items.map((item) => [item.event_json, item])).values()];
  const allProfileOps = unique(rosterOps)
    .filter((op) => op.content.profile_id === profileId)
    .sort((a, b) => a.content.created_at - b.content.created_at || a.op_id.localeCompare(b.op_id));
  const allAcceptances = unique(acceptances).filter((acc) => acc.content.profile_id === profileId);
  const allRevocations = unique(revocations).filter((rev) => rev.content.profile_id === profileId);
  const ownAnchorOpIds = new Set<string>();
  for (const event of ownEvents) {
    try {
      const op = parseNostrIdentityRosterOpEvent(event);
      if (op.content.profile_id === profileId) ownAnchorOpIds.add(op.op_id);
      continue;
    } catch {
      // Not a roster op.
    }
    try {
      const acceptance = parseNostrIdentityFacetAcceptanceEvent(event);
      if (acceptance.content.profile_id === profileId && acceptance.content.roster_op_id) {
        const relevantPurposes = (['social_profile', 'app_key'] as const)
          .filter((purpose) => acceptance.content.purposes.includes(purpose));
        const allRevoked = relevantPurposes.length > 0
          && relevantPurposes.every((purpose) => isAcceptanceRevokedForPurpose(acceptance, purpose, allRevocations));
        if (!allRevoked) ownAnchorOpIds.add(acceptance.content.roster_op_id);
      }
    } catch {
      // Ignore.
    }
  }
  const components = partitionRosterOpsByBootstrap(profileId, allProfileOps);
  const orderedComponents = ownAnchorOpIds.size > 0
    ? components.filter((component) => component.some((op) => ownAnchorOpIds.has(op.op_id)))
    : components;
  for (const component of orderedComponents) {
    try {
      return resolveShareRecipientFromProfileEvidence(
        profileId,
        pubkey,
        component,
        allAcceptances,
        undefined,
        allRevocations,
      );
    } catch {
      // Try the next bootstrap component.
    }
  }
  return null;
}

/** Pure recipient resolution over already-fetched kind `7368` events. */
export function resolveShareRecipientFromEvents(
  pubkey: string,
  ownEvents: Event[],
  profileEvents: Event[],
): ResolvedShareRecipient | null {
  const normalized = pubkey.trim().toLowerCase();
  for (const profileId of rankedCandidateProfileIdsForPubkey(normalized, ownEvents)) {
    const resolved = resolveProfileCandidateFromEvents(profileId, normalized, ownEvents, profileEvents);
    if (resolved) return resolved;
  }
  return null;
}

/**
 * The Drive user behind a key and the devices to add for them, or null when
 * relays know of none. Only a profile the key itself has signed for counts.
 */
export async function findShareRecipient(pubkey: string, timeoutMs = LOOKUP_MS): Promise<ResolvedShareRecipient | null> {
  const normalized = pubkey.trim().toLowerCase();
  const kinds = [...new Set([
    KIND_NOSTR_IDENTITY_ROSTER_OP,
    KIND_NOSTR_IDENTITY_FACET_ACCEPTANCE,
    KIND_NOSTR_IDENTITY_KEY_REVOCATION,
  ])];
  const own = await collect({ kinds, authors: [normalized], '#p': [normalized], limit: 200 }, timeoutMs);
  const profileIds = rankedCandidateProfileIdsForPubkey(normalized, own);
  for (const profileId of profileIds) {
    const events = await collect({ kinds, '#i': [profileId], limit: 1000 }, timeoutMs);
    const resolved = resolveProfileCandidateFromEvents(profileId, normalized, own, events);
    if (resolved) return resolved;
  }
  return null;
}

/** Look up active (non-revoked) `social_profile` links published by `pubkey`. */
export async function findActiveSocialProfileLinks(
  pubkey: string,
  timeoutMs = LOOKUP_MS,
): Promise<Array<{ profileId: NostrIdentityId; acceptanceIds: string[] }>> {
  const normalized = pubkey.trim().toLowerCase();
  const own = await collect({
    kinds: [KIND_NOSTR_IDENTITY_FACET_ACCEPTANCE],
    authors: [normalized],
    '#p': [normalized],
    limit: 200,
  }, timeoutMs);
  return activeSocialProfileAcceptancesFromEvents(normalized, own);
}
