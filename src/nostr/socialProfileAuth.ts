import { nip19 } from 'nostr-tools';
import type { NostrIdentityEventSigner } from '@iris/identity';
import { normalizeHexPubkey } from 'nostr-social-graph';
import {
  parseNostrIdentityFacetAcceptanceEvent,
  projectNostrIdentityRoster,
  type NostrIdentityId,
  type NostrIdentitySession,
} from '../drive/protocol';
import {
  buildSocialProfileAcceptanceEventDraft,
  buildSocialProfileRevocationEventDraft,
  createSocialProfileLinkRosterOp,
  createSocialProfileUnlinkRosterOp,
  parseNostrIdentityKeyRevocationEvent,
} from '../drive/socialProfile';
import {
  appendCurrentNostrIdentitySessionRosterOps,
  createRecoverySigner,
  currentUnixSeconds,
  getCurrentNostrIdentitySession,
  getSecretKey,
  nextDriveRosterOpCreatedAt,
  publishDriveIdentityRosterOps,
  publishIdentityInBackground,
  publishSignedIdentityEventJson,
  randomClientNonce,
  requireActiveDriveIdentitySession,
  requireCurrentDriveAdmin,
  type DriveRecoveryRequest,
} from './auth';

export interface DriveSocialProfileLinkResult {
  session: NostrIdentitySession;
  socialPubkey: string;
  socialNpub: string;
  acceptanceEventId: string;
}

export interface DriveSocialProfileRevokeResult {
  socialPubkey: string;
  socialNpub: string;
  revokedProfileIds: NostrIdentityId[];
}

/**
 * Link an existing Nostr key as a zero-authority `social_profile` facet on the
 * current Drive profile (kind `7368` roster op + self-signed facet acceptance).
 * The Nostr secret key is never saved and gets no Drive read/write/admin power.
 */
export async function linkDriveSocialProfile(
  request: DriveRecoveryRequest,
  options: { label?: string } = {},
): Promise<DriveSocialProfileLinkResult> {
  const before = requireActiveDriveIdentitySession();
  requireCurrentDriveAdmin(before);
  const appKeySecret = getSecretKey();
  if (!appKeySecret) throw new Error('No active Drive AppKey secret');

  const signer = await createRecoverySigner(request);
  try {
    const socialPubkey = normalizeHexPubkey(await signer.getPublicKey());
    if (!socialPubkey) throw new Error('Signer did not return a valid public key');
    const session = requireActiveDriveIdentitySession();
    if (session.profileId !== before.profileId || session.appKeyPubkey !== before.appKeyPubkey) {
      throw new Error('The active Drive user changed while linking Nostr identity');
    }
    requireCurrentDriveAdmin(session);
    const currentSecret = getSecretKey();
    if (!currentSecret) throw new Error('No active Drive AppKey secret');
    const rosterOps = [...session.rosterOps];
    const createdAt = nextDriveRosterOpCreatedAt(session.profileId, rosterOps);
    const nonce = randomClientNonce();
    const { addOp, alreadyActive } = createSocialProfileLinkRosterOp({
      profileId: session.profileId,
      appKeySecretKey: currentSecret,
      rosterOps,
      socialPubkey,
      label: options.label,
      createdAt,
      clientNonce: nonce,
    });
    const acceptedAt = Math.max(currentUnixSeconds(), addOp.content.created_at + 1);
    const acceptanceDraft = buildSocialProfileAcceptanceEventDraft({
      signerPubkey: socialPubkey,
      profileId: session.profileId,
      rosterOpId: addOp.op_id,
      acceptedAt,
      clientNonce: `${nonce}:accept`,
    });
    const signedEvent = await signer.signEvent(acceptanceDraft);
    const parsedAcceptance = parseNostrIdentityFacetAcceptanceEvent(
      signedEvent as Parameters<typeof parseNostrIdentityFacetAcceptanceEvent>[0],
    );
    if (
      parsedAcceptance.signer_pubkey !== socialPubkey
      || parsedAcceptance.content.profile_id !== session.profileId
    ) {
      throw new Error('Signed social profile acceptance did not match signer or profile');
    }

    const nextRosterOps = alreadyActive ? rosterOps : [...rosterOps, addOp];
    const updated = alreadyActive
      ? session
      : appendCurrentNostrIdentitySessionRosterOps(session.profileId, nextRosterOps);
    if (!updated) throw new Error('Drive user session is no longer active');

    void import('../utils/socialGraph').then(({ syncSocialGraphRoot }) => syncSocialGraphRoot({ force: true }));

    publishIdentityInBackground(async () => {
      await publishDriveIdentityRosterOps(nextRosterOps);
      await publishSignedIdentityEventJson(parsedAcceptance.event_json);
      const { publishOwnShareAcceptance } = await import('../drive/sharePersonLookup');
      await publishOwnShareAcceptance();
    });

    return {
      session: updated,
      socialPubkey,
      socialNpub: nip19.npubEncode(socialPubkey),
      acceptanceEventId: parsedAcceptance.acceptance_id,
    };
  } finally {
    await (signer as NostrIdentityEventSigner & { close?(): Promise<void> }).close?.();
  }
}

/**
 * Unlink a zero-authority `social_profile` facet from this Drive profile's
 * roster via `tombstone_facet` (signed by the Drive admin AppKey).
 */
export async function unlinkDriveSocialProfile(socialPubkey: string): Promise<NostrIdentitySession> {
  const session = requireActiveDriveIdentitySession();
  requireCurrentDriveAdmin(session);
  const appKeySecret = getSecretKey();
  if (!appKeySecret) throw new Error('No active Drive AppKey secret');
  const target = normalizeHexPubkey(socialPubkey);
  if (!target) throw new Error('Invalid Nostr public key');

  const rosterOps = [...session.rosterOps];
  const unlinkOp = createSocialProfileUnlinkRosterOp({
    profileId: session.profileId,
    appKeySecretKey: appKeySecret,
    rosterOps,
    socialPubkey: target,
    createdAt: nextDriveRosterOpCreatedAt(session.profileId, rosterOps),
    clientNonce: randomClientNonce(),
  });
  const nextRosterOps = [...rosterOps, unlinkOp];
  const updated = appendCurrentNostrIdentitySessionRosterOps(session.profileId, nextRosterOps);
  if (!updated) throw new Error('Drive user session is no longer active');
  void import('../utils/socialGraph').then(({ syncSocialGraphRoot }) => syncSocialGraphRoot({ force: true }));
  publishIdentityInBackground(() => publishDriveIdentityRosterOps(nextRosterOps));
  return updated;
}

/**
 * Publish kind `7368` `nostr_identity_key_revocation` fact event(s) signed by
 * the Nostr identity key itself so it stops resolving to old Drive profile(s),
 * even if the user no longer controls any of those Drive devices.
 */
export async function revokeDriveSocialProfileWithSigner(
  request: DriveRecoveryRequest,
  targetProfileId?: NostrIdentityId,
): Promise<DriveSocialProfileRevokeResult> {
  const signer = await createRecoverySigner(request);
  try {
    const socialPubkey = normalizeHexPubkey(await signer.getPublicKey());
    if (!socialPubkey) throw new Error('Signer did not return a valid public key');
    const { findActiveSocialProfileLinks } = await import('../drive/sharePersonLookup');
    const activeLinks = await findActiveSocialProfileLinks(socialPubkey);

    const targets: Array<{ profileId: NostrIdentityId; acceptanceIds: string[] }> = targetProfileId
      ? [{
          profileId: targetProfileId,
          acceptanceIds: activeLinks.find((item) => item.profileId === targetProfileId)?.acceptanceIds ?? [],
        }]
      : activeLinks;

    const currentSession = getCurrentNostrIdentitySession();
    if (
      targets.length === 0
      && currentSession?.status === 'active'
      && projectNostrIdentityRoster(currentSession.profileId, currentSession.rosterOps)
        .active_facets[socialPubkey]?.purposes?.includes('social_profile')
    ) {
      targets.push({ profileId: currentSession.profileId, acceptanceIds: [] });
    }

    if (targets.length === 0) {
      throw new Error('No active Drive links were found for that Nostr key');
    }

    const revokedProfileIds: NostrIdentityId[] = [];
    const signedEvents: string[] = [];
    const baseTime = currentUnixSeconds();
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]!;
      const draft = buildSocialProfileRevocationEventDraft({
        signerPubkey: socialPubkey,
        profileId: target.profileId,
        replacedAcceptanceIds: target.acceptanceIds,
        revokedAt: baseTime + i,
        clientNonce: `${randomClientNonce()}:revoke`,
      });
      const signed = await signer.signEvent(draft);
      const parsed = parseNostrIdentityKeyRevocationEvent(
        signed as Parameters<typeof parseNostrIdentityKeyRevocationEvent>[0],
      );
      signedEvents.push(parsed.event_json);
      revokedProfileIds.push(target.profileId);
    }

    publishIdentityInBackground(async () => {
      for (const json of signedEvents) {
        await publishSignedIdentityEventJson(json);
      }
    });

    // If the currently active Drive profile was revoked and this device is an
    // admin, tombstone the facet locally as well so the UI reflects it at once.
    if (
      currentSession?.status === 'active'
      && getSecretKey()
      && revokedProfileIds.includes(currentSession.profileId)
    ) {
      const proj = projectNostrIdentityRoster(currentSession.profileId, currentSession.rosterOps);
      if (
        proj.active_facets[currentSession.appKeyPubkey]?.capabilities?.can_admin_profile
        && proj.active_facets[socialPubkey]?.purposes?.includes('social_profile')
      ) {
        await unlinkDriveSocialProfile(socialPubkey);
      }
    }

    return {
      socialPubkey,
      socialNpub: nip19.npubEncode(socialPubkey),
      revokedProfileIds,
    };
  } finally {
    await (signer as NostrIdentityEventSigner & { close?(): Promise<void> }).close?.();
  }
}
