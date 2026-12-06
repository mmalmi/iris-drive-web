/**
 * Zero-authority Nostr identity (`social_profile`) linking and kind `7368`
 * acceptance/revocation fact events, matching `iris-drive-core/src/social_profile.rs`.
 *
 * A linked Nostr `npub` carries zero Drive capabilities (cannot edit roots,
 * cannot manage devices, cannot recover keys, receives no DCK or root wraps).
 * It lets others look up the user's well-known Nostr `npub` on relays and
 * transitively resolve all active Drive device `AppKey`s in their roster.
 */
import { finalizeEvent, getPublicKey, type Event } from 'nostr-tools';
import {
  FACT_OP_KIND,
  buildFactOpDraft,
  buildNostrIdentityFacetAcceptanceEventDraft,
  isNostrIdentityId,
  parseFactOpEvent,
  type NostrIdentityEventDraft,
  type NostrIdentityFacet,
  type NostrIdentityId,
  type NostrIdentityKeyPurpose,
  type NostrIdentityRosterProjection,
  type SignedNostrIdentityFacetAcceptance,
  type SignedNostrIdentityRosterOp,
} from 'nostr-social-graph';
import { verifyEvent } from 'nostr-pubsub/verify';
import { isHex32 } from './protocolJson';
import { signNostrIdentityRosterOp } from './protocolProfileEvents';
import { nostrIdentityRosterParentIds, projectNostrIdentityRoster } from './protocolProfileProjection';

export const KIND_NOSTR_IDENTITY_KEY_REVOCATION = FACT_OP_KIND;
export const NOSTR_IDENTITY_KEY_REVOCATION_SCHEMA = 1;
export const NOSTR_IDENTITY_KEY_REVOCATION_TYPE = 'nostr_identity_key_revocation';
export const SOCIAL_PROFILE_PURPOSE: NostrIdentityKeyPurpose = 'social_profile';

export interface NostrIdentityKeyRevocationContent {
  schema: number;
  profile_id: NostrIdentityId;
  facet_pubkey: string;
  purposes: NostrIdentityKeyPurpose[];
  revoked_at: number;
  client_nonce: string;
  replaced_acceptance_ids: string[];
}

export interface SignedNostrIdentityKeyRevocation {
  revocation_id: string;
  signer_pubkey: string;
  content: NostrIdentityKeyRevocationContent;
  event_json: string;
}

function wirePurposeFor(purpose: NostrIdentityKeyPurpose): string {
  switch (purpose) {
    case 'app_key':
      return 'app';
    case 'recovery_phrase':
      return 'recovery';
    case 'nip46_signer':
      return 'remote_signer';
    case 'social_profile':
      return 'profile';
    case 'fips_transport':
      return 'fips_transport';
  }
}

function parseWirePurpose(value: string): NostrIdentityKeyPurpose {
  switch (value) {
    case 'app':
    case 'app_key':
      return 'app_key';
    case 'recovery':
    case 'recovery_phrase':
      return 'recovery_phrase';
    case 'remote_signer':
    case 'nip46_signer':
      return 'nip46_signer';
    case 'profile':
    case 'social_profile':
      return 'social_profile';
    case 'fips_transport':
      return 'fips_transport';
    default:
      throw new Error(`unsupported revocation purpose: ${value}`);
  }
}

/** Zero-authority `social_profile` facet (matches `NostrIdentityFacet::social_profile` in native). */
export function socialProfileFacet(pubkey: string, addedAt: number, label?: string): NostrIdentityFacet {
  const cleanLabel = label?.trim();
  return {
    pubkey: pubkey.trim().toLowerCase(),
    purposes: [SOCIAL_PROFILE_PURPOSE],
    capabilities: {},
    added_at: addedAt,
    ...(cleanLabel ? { label: cleanLabel } : {}),
  };
}

/** Active linked Nostr social profile facets, oldest first. */
export function activeSocialProfileFacets(
  projection: Pick<NostrIdentityRosterProjection, 'active_facets'> | null,
): NostrIdentityFacet[] {
  if (!projection) return [];
  return Object.values(projection.active_facets)
    .filter((facet) => facet.purposes?.includes(SOCIAL_PROFILE_PURPOSE))
    .sort((left, right) => left.added_at - right.added_at || left.pubkey.localeCompare(right.pubkey));
}

/** Most recent `add_facet` roster op adding `socialPubkey` as `social_profile`. */
export function socialProfileAddOp(
  rosterOps: SignedNostrIdentityRosterOp[],
  socialPubkey: string,
): SignedNostrIdentityRosterOp | null {
  const target = socialPubkey.trim().toLowerCase();
  for (let i = rosterOps.length - 1; i >= 0; i--) {
    const op = rosterOps[i]!;
    if (
      op.content.op.op === 'add_facet'
      && op.content.op.facet.pubkey.toLowerCase() === target
      && op.content.op.facet.purposes?.includes(SOCIAL_PROFILE_PURPOSE)
    ) {
      return op;
    }
  }
  return null;
}

export interface BuildSocialProfileAcceptanceDraftOptions {
  signerPubkey: string;
  profileId: NostrIdentityId;
  rosterOpId?: string;
  acceptedAt: number;
  clientNonce: string;
}

export function buildSocialProfileAcceptanceEventDraft(
  options: BuildSocialProfileAcceptanceDraftOptions,
): NostrIdentityEventDraft {
  return buildNostrIdentityFacetAcceptanceEventDraft({
    signerPubkey: options.signerPubkey.trim().toLowerCase(),
    profileId: options.profileId,
    purposes: [SOCIAL_PROFILE_PURPOSE],
    ...(options.rosterOpId ? { rosterOpId: options.rosterOpId } : {}),
    acceptedAt: options.acceptedAt,
    clientNonce: options.clientNonce,
  });
}

export interface BuildSocialProfileRevocationDraftOptions {
  signerPubkey: string;
  profileId: NostrIdentityId;
  purposes?: NostrIdentityKeyPurpose[];
  replacedAcceptanceIds?: string[];
  revokedAt: number;
  clientNonce: string;
}

export function buildSocialProfileRevocationEventDraft(
  options: BuildSocialProfileRevocationDraftOptions,
): NostrIdentityEventDraft {
  const signerPubkey = options.signerPubkey.trim().toLowerCase();
  if (!isHex32(signerPubkey)) throw new Error('revocation signer pubkey must be 64-char hex');
  if (!isNostrIdentityId(options.profileId)) throw new Error('revocation profileId must be a UUID');
  const nonce = options.clientNonce.trim();
  if (!nonce) throw new Error('revocation clientNonce must not be empty');
  const revokedAt = Math.trunc(options.revokedAt);
  if (!Number.isSafeInteger(revokedAt) || revokedAt < 0) {
    throw new Error('revocation revokedAt must be a non-negative integer');
  }
  const purposes = [...new Set(options.purposes ?? [SOCIAL_PROFILE_PURPOSE])];
  if (purposes.length === 0) throw new Error('revocation purposes must not be empty');
  const replace = [...new Set((options.replacedAcceptanceIds ?? []).map((id) => id.trim().toLowerCase()))].sort();
  for (const id of replace) {
    if (!isHex32(id)) throw new Error(`invalid replaced acceptance id: ${id}`);
  }
  const draft = buildFactOpDraft(
    options.profileId,
    [
      { predicate: 'type', values: [NOSTR_IDENTITY_KEY_REVOCATION_TYPE] },
      { predicate: 'schema', values: [String(NOSTR_IDENTITY_KEY_REVOCATION_SCHEMA)] },
      { predicate: 'key_pubkey', values: [signerPubkey] },
      ...purposes.map((purpose) => ({ predicate: 'purpose', values: [wirePurposeFor(purpose)] })),
      { predicate: 'revoked_at', values: [String(revokedAt)] },
      { predicate: 'client_nonce', values: [nonce] },
    ],
    replace.length > 0 ? { replace } : undefined,
  );
  return {
    kind: draft.kind,
    content: draft.content,
    created_at: revokedAt,
    tags: draft.tags,
  };
}

export function signSocialProfileRevocation(options: {
  signerSecretKey: Uint8Array;
  profileId: NostrIdentityId;
  purposes?: NostrIdentityKeyPurpose[];
  replacedAcceptanceIds?: string[];
  revokedAt: number;
  clientNonce: string;
}): SignedNostrIdentityKeyRevocation {
  const signerPubkey = getPublicKey(options.signerSecretKey);
  const draft = buildSocialProfileRevocationEventDraft({
    signerPubkey,
    profileId: options.profileId,
    purposes: options.purposes,
    replacedAcceptanceIds: options.replacedAcceptanceIds,
    revokedAt: options.revokedAt,
    clientNonce: options.clientNonce,
  });
  const event = finalizeEvent(draft, options.signerSecretKey);
  return parseNostrIdentityKeyRevocationEvent(event);
}

export function parseNostrIdentityKeyRevocationEvent(event: Event): SignedNostrIdentityKeyRevocation {
  if (event.kind !== KIND_NOSTR_IDENTITY_KEY_REVOCATION) {
    throw new Error(`invalid revocation kind: expected ${KIND_NOSTR_IDENTITY_KEY_REVOCATION}, got ${event.kind}`);
  }
  if (!verifyEvent(event)) {
    throw new Error('invalid revocation event signature');
  }
  const op = parseFactOpEvent(event);
  if (!isNostrIdentityId(op.subject)) {
    throw new Error(`invalid revocation subject uuid: ${op.subject}`);
  }
  const single = (predicate: string): string => {
    const matches = op.facts.filter((item) => item.predicate === predicate);
    if (matches.length !== 1 || matches[0]!.values.length !== 1) {
      throw new Error(`expected single value for ${predicate}`);
    }
    return matches[0]!.values[0]!;
  };
  const eventType = single('type');
  if (eventType !== NOSTR_IDENTITY_KEY_REVOCATION_TYPE) {
    throw new Error(`unexpected fact type: ${eventType}`);
  }
  const schema = Number(single('schema'));
  if (schema !== NOSTR_IDENTITY_KEY_REVOCATION_SCHEMA) {
    throw new Error(`unsupported revocation schema: ${schema}`);
  }
  const facetPubkey = single('key_pubkey').toLowerCase();
  if (!isHex32(facetPubkey)) throw new Error('invalid revocation key_pubkey');
  const signerPubkey = event.pubkey.toLowerCase();
  if (signerPubkey !== facetPubkey) {
    throw new Error('revocation event signer does not match key_pubkey');
  }
  const revokedAt = Number(single('revoked_at'));
  if (!Number.isSafeInteger(revokedAt) || revokedAt !== event.created_at) {
    throw new Error('revocation created_at mismatch');
  }
  const clientNonce = single('client_nonce');
  if (!clientNonce.trim()) throw new Error('revocation client_nonce must not be empty');

  const purposes: NostrIdentityKeyPurpose[] = [];
  for (const item of op.facts.filter((fact) => fact.predicate === 'purpose')) {
    if (item.values.length !== 1) throw new Error('invalid purpose fact');
    const parsed = parseWirePurpose(item.values[0]!);
    if (!purposes.includes(parsed)) purposes.push(parsed);
  }
  if (purposes.length === 0) throw new Error('revocation purposes must not be empty');

  return {
    revocation_id: event.id,
    signer_pubkey: signerPubkey,
    content: {
      schema,
      profile_id: op.subject,
      facet_pubkey: facetPubkey,
      purposes,
      revoked_at: revokedAt,
      client_nonce: clientNonce,
      replaced_acceptance_ids: [...op.replace],
    },
    event_json: JSON.stringify(event),
  };
}

export function isAcceptanceRevokedForPurpose(
  acceptance: SignedNostrIdentityFacetAcceptance,
  purpose: NostrIdentityKeyPurpose,
  revocations: SignedNostrIdentityKeyRevocation[],
): boolean {
  return revocations.some((rev) => (
    rev.signer_pubkey === acceptance.signer_pubkey
    && rev.content.facet_pubkey === acceptance.content.facet_pubkey
    && rev.content.profile_id === acceptance.content.profile_id
    && rev.content.purposes.includes(purpose)
    && (
      rev.content.revoked_at >= acceptance.content.accepted_at
      || rev.content.replaced_acceptance_ids.includes(acceptance.acceptance_id)
    )
  ));
}

export interface CreateSocialProfileLinkRosterOpOptions {
  profileId: NostrIdentityId;
  appKeySecretKey: Uint8Array;
  rosterOps: SignedNostrIdentityRosterOp[];
  socialPubkey: string;
  label?: string;
  createdAt: number;
  clientNonce: string;
}

/**
 * Add a zero-authority `social_profile` facet to the Drive roster (no DCK
 * rotation, no secret wraps). Returns `{ addOp, alreadyActive }`.
 */
export function createSocialProfileLinkRosterOp(
  options: CreateSocialProfileLinkRosterOpOptions,
): { addOp: SignedNostrIdentityRosterOp; alreadyActive: boolean } {
  const socialPubkey = options.socialPubkey.trim().toLowerCase();
  if (!isHex32(socialPubkey)) throw new Error('Nostr public key must be 64-char hex');
  const actorPubkey = getPublicKey(options.appKeySecretKey);
  const projection = projectNostrIdentityRoster(options.profileId, options.rosterOps);
  if (!projection.active_facets[actorPubkey]?.capabilities?.can_admin_profile) {
    throw new Error('Only an admin device can link a Nostr identity');
  }
  const existing = projection.active_facets[socialPubkey];
  if (existing) {
    const caps = existing.capabilities ?? {};
    const zeroAuthoritySocial = Boolean(
      existing.purposes?.includes(SOCIAL_PROFILE_PURPOSE)
      && !existing.purposes?.includes('app_key')
      && !caps.can_write_roots
      && !caps.can_admin_profile
      && !caps.can_recover_app_keys
      && !caps.can_receive_secret_wraps
      && !caps.can_decrypt_secret_epochs,
    );
    const existingOp = zeroAuthoritySocial ? socialProfileAddOp(options.rosterOps, socialPubkey) : null;
    if (existingOp) return { addOp: existingOp, alreadyActive: true };
    throw new Error('That key is already a device or recovery key on this account');
  }
  const previouslyPrivileged = options.rosterOps.some((op) => (
    op.content.op.op === 'add_facet'
    && op.content.op.facet.pubkey.toLowerCase() === socialPubkey
    && Boolean(
      op.content.op.facet.purposes?.some((purpose) => (
        purpose === 'app_key' || purpose === 'recovery_phrase' || purpose === 'nip46_signer'
      )),
    )
  ));
  if (previouslyPrivileged) {
    throw new Error('A revoked device or recovery key cannot be linked as a Nostr identity');
  }

  const addOp = signNostrIdentityRosterOp({
    signerSecretKey: options.appKeySecretKey,
    profileId: options.profileId,
    parents: nostrIdentityRosterParentIds(options.rosterOps),
    createdAt: options.createdAt,
    clientNonce: `${options.clientNonce}:social-add`,
    op: {
      op: 'add_facet',
      facet: socialProfileFacet(socialPubkey, options.createdAt, options.label),
    },
  });
  return { addOp, alreadyActive: false };
}

/**
 * Unlink a zero-authority `social_profile` facet from the Drive roster via
 * `tombstone_facet` (no DCK rotation needed).
 */
export function createSocialProfileUnlinkRosterOp(options: {
  profileId: NostrIdentityId;
  appKeySecretKey: Uint8Array;
  rosterOps: SignedNostrIdentityRosterOp[];
  socialPubkey: string;
  createdAt: number;
  clientNonce: string;
}): SignedNostrIdentityRosterOp {
  const socialPubkey = options.socialPubkey.trim().toLowerCase();
  if (!isHex32(socialPubkey)) throw new Error('Nostr public key must be 64-char hex');
  const actorPubkey = getPublicKey(options.appKeySecretKey);
  const projection = projectNostrIdentityRoster(options.profileId, options.rosterOps);
  if (!projection.active_facets[actorPubkey]?.capabilities?.can_admin_profile) {
    throw new Error('Only an admin device can unlink a Nostr identity');
  }
  const existing = projection.active_facets[socialPubkey];
  if (!existing || !existing.purposes?.includes(SOCIAL_PROFILE_PURPOSE) || existing.purposes?.includes('app_key')) {
    throw new Error('That Nostr identity is not linked to this account');
  }
  return signNostrIdentityRosterOp({
    signerSecretKey: options.appKeySecretKey,
    profileId: options.profileId,
    parents: nostrIdentityRosterParentIds(options.rosterOps),
    createdAt: options.createdAt,
    clientNonce: `${options.clientNonce}:social-unlink`,
    op: {
      op: 'tombstone_facet',
      pubkey: socialPubkey,
      reason: 'social_profile_unlinked',
    },
  });
}
