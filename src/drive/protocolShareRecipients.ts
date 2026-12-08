import { projectSharedFolderKeys } from './protocolShareSnapshot';
import { nip19 } from 'nostr-tools';
import type {
  NostrIdentityFacet,
  NostrIdentityId,
  NostrIdentityKeyPurpose,
  NostrIdentityRosterProjection,
  ResolvedShareRecipient,
  ShareRecipient,
  ShareRecipientProfileEvidence,
  ShareRole,
  SharedFolder,
  SignedNostrIdentityFacetAcceptance,
  SignedNostrIdentityRosterOp,
} from './protocolTypes';
import { isHex32 } from './protocolJson';
import { projectNostrIdentityRoster } from './protocolProfileProjection';
import { activeShareKeyRecipients } from './protocolShareAccess';
import {
  isAcceptanceRevokedForPurpose,
  type SignedNostrIdentityKeyRevocation,
} from './socialProfile';

export function sharedFolderKeyRecipientPubkeys(folder: SharedFolder): string[] {
  const projection = projectSharedFolderKeys(folder);
  return activeShareKeyRecipients(folder, projection);
}

export function resolveShareRecipientFromProfileEvidence(
  profileId: NostrIdentityId,
  representativePubkey: string,
  rosterOps: SignedNostrIdentityRosterOp[],
  acceptances: SignedNostrIdentityFacetAcceptance[],
  displayName?: string,
  revocations: SignedNostrIdentityKeyRevocation[] = [],
): ResolvedShareRecipient {
  const normalizedRepresentative = representativePubkey.trim().toLowerCase();
  if (!isHex32(normalizedRepresentative)) {
    throw new Error('representative pubkey is invalid');
  }
  const projection = projectNostrIdentityRoster(profileId, rosterOps);
  const rosterOpById = new Map(rosterOps.map((op) => [op.op_id, op]));
  const matchingAcceptances = acceptances.filter((acceptance) => {
    const refId = acceptance.content.roster_op_id;
    if (!refId) return true;
    const op = rosterOpById.get(refId);
    return Boolean(
      op
      && op.content.profile_id === profileId
      && op.content.op.op === 'add_facet'
      && op.content.op.facet.pubkey === acceptance.content.facet_pubkey,
    );
  });
  const representativeFacet = projection.active_facets[normalizedRepresentative];
  if (!representativeFacet) {
    throw new Error(`representative pubkey is not active in NostrIdentity ${profileId}`);
  }
  if (!representativeHasActiveSelfLink(projection, normalizedRepresentative, representativeFacet, matchingAcceptances, revocations)) {
    throw new Error('representative pubkey has no active self-signed profile link');
  }
  const appPubkeys = acceptedShareAppPubkeys(projection, matchingAcceptances, revocations);
  if (appPubkeys.length === 0) {
    throw new Error('resolved NostrIdentity has no accepted AppKeys for sharing');
  }
  return {
    profile_id: profileId,
    representative_pubkey: normalizedRepresentative,
    representative_npub: nip19.npubEncode(normalizedRepresentative),
    display_name: displayName ?? representativeFacet.label,
    app_pubkeys: appPubkeys,
    linked_social_pubkeys: acceptedSocialPubkeys(projection, matchingAcceptances, revocations),
  };
}

export function resolveShareRecipientFromEvidence(
  evidence: ShareRecipientProfileEvidence,
  displayName?: string,
): ResolvedShareRecipient {
  const representativePubkey = evidenceRepresentativePubkey(evidence);
  return resolveShareRecipientFromProfileEvidence(
    evidence.profile_id,
    representativePubkey,
    evidence.roster_ops ?? [],
    evidence.acceptances ?? evidence.facet_acceptances ?? [],
    displayName ?? evidence.display_name,
  );
}

export function shareRecipientsForResolvedRecipient(
  recipient: ResolvedShareRecipient,
  role: ShareRole,
): ShareRecipient[] {
  return recipient.app_pubkeys.map((appPubkey) => ({
    profile_id: recipient.profile_id,
    app_pubkey: appPubkey,
    role,
    representative_npub_hint: recipient.representative_npub,
    display_name: recipient.display_name,
  }));
}

export function representativeHasActiveSelfLink(
  projection: NostrIdentityRosterProjection,
  representativePubkey: string,
  facet: NostrIdentityFacet,
  acceptances: SignedNostrIdentityFacetAcceptance[],
  revocations: SignedNostrIdentityKeyRevocation[] = [],
): boolean {
  return (
    facetHasPurpose(facet, 'social_profile')
    && hasActiveFacetAcceptance(projection, representativePubkey, 'social_profile', acceptances, revocations)
  ) || (
    facetHasPurpose(facet, 'app_key')
    && hasActiveFacetAcceptance(projection, representativePubkey, 'app_key', acceptances, revocations)
  );
}

export function evidenceRepresentativePubkey(evidence: ShareRecipientProfileEvidence): string {
  const pubkey = evidence.representative_pubkey?.trim().toLowerCase();
  if (pubkey) {
    if (!isHex32(pubkey)) throw new Error('representative pubkey is invalid');
    return pubkey;
  }
  const npub = evidence.representative_npub?.trim();
  if (npub) {
    try {
      const decoded = nip19.decode(npub);
      if (decoded.type === 'npub' && typeof decoded.data === 'string') {
        return decoded.data.toLowerCase();
      }
    } catch {
      throw new Error('representative npub is invalid');
    }
  }
  throw new Error('recipient evidence is missing representative pubkey');
}

export function acceptedShareAppPubkeys(
  projection: NostrIdentityRosterProjection,
  acceptances: SignedNostrIdentityFacetAcceptance[],
  revocations: SignedNostrIdentityKeyRevocation[] = [],
): string[] {
  return Object.values(projection.active_facets)
    .filter((facet) => facetHasPurpose(facet, 'app_key'))
    .filter((facet) => Boolean(facet.capabilities?.can_receive_secret_wraps))
    .filter((facet) => hasActiveFacetAcceptance(projection, facet.pubkey, 'app_key', acceptances, revocations))
    .map((facet) => facet.pubkey)
    .sort();
}

export function acceptedSocialPubkeys(
  projection: NostrIdentityRosterProjection,
  acceptances: SignedNostrIdentityFacetAcceptance[],
  revocations: SignedNostrIdentityKeyRevocation[] = [],
): string[] {
  return Object.values(projection.active_facets)
    .filter((facet) => facetHasPurpose(facet, 'social_profile'))
    .filter((facet) => hasActiveFacetAcceptance(projection, facet.pubkey, 'social_profile', acceptances, revocations))
    .map((facet) => facet.pubkey)
    .sort();
}

export function hasActiveFacetAcceptance(
  projection: NostrIdentityRosterProjection,
  facetPubkey: string,
  purpose: NostrIdentityKeyPurpose,
  acceptances: SignedNostrIdentityFacetAcceptance[],
  revocations: SignedNostrIdentityKeyRevocation[] = [],
): boolean {
  return acceptances.some((acceptance) => (
    acceptance.content.facet_pubkey === facetPubkey
    && acceptance.content.profile_id === projection.profile_id
    && acceptance.content.purposes.includes(purpose)
    && isFacetAcceptanceActiveInRoster(acceptance, projection)
    && !isAcceptanceRevokedForPurpose(acceptance, purpose, revocations)
  ));
}

export function isFacetAcceptanceActiveInRoster(
  acceptance: SignedNostrIdentityFacetAcceptance,
  projection: NostrIdentityRosterProjection,
): boolean {
  if (acceptance.content.profile_id !== projection.profile_id) return false;
  if (acceptance.content.roster_op_id && !projection.accepted_op_ids.includes(acceptance.content.roster_op_id)) {
    return false;
  }
  const facet = projection.active_facets[acceptance.content.facet_pubkey];
  if (!facet) return false;
  return acceptance.content.purposes.every((purpose) => facetHasPurpose(facet, purpose));
}

export function facetHasPurpose(facet: NostrIdentityFacet, purpose: NostrIdentityKeyPurpose): boolean {
  return Boolean(facet.purposes?.includes(purpose));
}
