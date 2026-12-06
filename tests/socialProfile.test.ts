import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools';
import { hexToBytes } from '@noble/hashes/utils.js';
import {
  APP_KEY_WRITER_CAPABILITIES,
  appKeyFacet,
  nostrIdentityRosterParentIds,
  projectNostrIdentityRoster,
  signNostrIdentityFacetAcceptance,
  signNostrIdentityRosterOp,
  type SignedNostrIdentityRosterOp,
} from 'nostr-social-graph';
import {
  activeSocialProfileFacets,
  buildSocialProfileAcceptanceEventDraft,
  createSocialProfileLinkRosterOp,
  createSocialProfileUnlinkRosterOp,
  parseNostrIdentityKeyRevocationEvent,
  signSocialProfileRevocation,
} from '../src/drive/socialProfile';
import {
  activeSocialProfileAcceptancesFromEvents,
  rankedCandidateProfileIdsForPubkey,
  resolveShareRecipientFromEvents,
} from '../src/drive/sharePersonLookup';

const ADMIN_CAPS = {
  can_write_roots: true,
  can_admin_profile: true,
  can_recover_app_keys: true,
  can_receive_secret_wraps: true,
  can_decrypt_secret_epochs: true,
};

function createProfile(profileId: string, adminSk: Uint8Array, createdAt: number): SignedNostrIdentityRosterOp[] {
  const adminPk = getPublicKey(adminSk);
  return [
    signNostrIdentityRosterOp({
      signerSecretKey: adminSk,
      profileId,
      createdAt,
      clientNonce: `${profileId}:bootstrap`,
      op: {
        op: 'add_facet',
        facet: appKeyFacet(adminPk, { addedAt: createdAt, capabilities: ADMIN_CAPS }),
      },
    }),
  ];
}

function asEvents(ops: SignedNostrIdentityRosterOp[]): Event[] {
  return ops.map((op) => JSON.parse(op.event_json) as Event);
}

describe('zero-authority social_profile linking, revocations, and transitive lookup', () => {
  it('produces the exact same kind 7368 event IDs as native Rust iris-drive-core', () => {
    const sk = hexToBytes('7f7ff03d123792d6ac594bfa67bf6d0c0ab55b6b1fdb6249303fe861f1ccba9a');
    const pk = getPublicKey(sk);
    const profileId = '4ec8a9da-89cd-452f-9b76-74170a5e6caf';
    const rosterOpId = '2268b20912aeb07fd4055b9a4ea43d5d17dde6a1fe67e671ba1332b7716c5dfb';

    const acceptance = finalizeEvent(
      buildSocialProfileAcceptanceEventDraft({
        signerPubkey: pk,
        profileId,
        rosterOpId,
        acceptedAt: 1_794_682_779,
        clientNonce: 'fixture-social:accept',
      }),
      sk,
    );
    expect(acceptance.id).toBe('3f7b7874dd32010f5154f8adc433746b07cc27d8e91c38e99e674b0845011f0c');

    const revocation = signSocialProfileRevocation({
      signerSecretKey: sk,
      profileId,
      replacedAcceptanceIds: [acceptance.id],
      revokedAt: 1_794_682_800,
      clientNonce: 'fixture-social:revoke',
    });
    expect(revocation.revocation_id).toBe('acc3cd71211bb165e9e4b60d7cd300a4df294de687a99c70f12172295fdc9ff3');
    const parsed = parseNostrIdentityKeyRevocationEvent(JSON.parse(revocation.event_json) as Event);
    expect(parsed.content.profile_id).toBe(profileId);
    expect(parsed.content.replaced_acceptance_ids).toEqual([acceptance.id]);
    expect(parsed.content.purposes).toEqual(['social_profile']);
  });

  it('links social_profile with zero Drive authority and resolves transitively to admin-approved devices', () => {
    const profileId = '11111111-1111-4111-8111-111111111111';
    const dev1Sk = generateSecretKey();
    const dev1Pk = getPublicKey(dev1Sk);
    const dev2Sk = generateSecretKey();
    const dev2Pk = getPublicKey(dev2Sk);
    const socialSk = generateSecretKey();
    const socialPk = getPublicKey(socialSk);

    let ops = createProfile(profileId, dev1Sk, 1_700_000_000);
    const { addOp, alreadyActive } = createSocialProfileLinkRosterOp({
      profileId,
      appKeySecretKey: dev1Sk,
      rosterOps: ops,
      socialPubkey: socialPk,
      label: 'Alice',
      createdAt: 1_700_000_010,
      clientNonce: 'link-1',
    });
    expect(alreadyActive).toBe(false);
    ops = [...ops, addOp];

    const projection = projectNostrIdentityRoster(profileId, ops);
    const facet = projection.active_facets[socialPk]!;
    expect(facet.purposes).toEqual(['social_profile']);
    expect(facet.capabilities?.can_write_roots).toBeFalsy();
    expect(facet.capabilities?.can_admin_profile).toBeFalsy();
    expect(facet.capabilities?.can_recover_app_keys).toBeFalsy();
    expect(facet.capabilities?.can_receive_secret_wraps).toBeFalsy();
    expect(facet.capabilities?.can_decrypt_secret_epochs).toBeFalsy();
    expect(activeSocialProfileFacets(projection).map((f) => f.pubkey)).toEqual([socialPk]);

    const socialAcc = finalizeEvent(
      buildSocialProfileAcceptanceEventDraft({
        signerPubkey: socialPk,
        profileId,
        rosterOpId: addOp.op_id,
        acceptedAt: 1_700_000_011,
        clientNonce: 'link-1:accept',
      }),
      socialSk,
    );

    // Admin dev1 later approves dev2 without social key signing anything again.
    const dev2Op = signNostrIdentityRosterOp({
      signerSecretKey: dev1Sk,
      profileId,
      parents: nostrIdentityRosterParentIds(ops),
      createdAt: 1_700_000_020,
      clientNonce: 'add-dev2',
      op: {
        op: 'add_facet',
        facet: appKeyFacet(dev2Pk, { addedAt: 1_700_000_020, capabilities: APP_KEY_WRITER_CAPABILITIES }),
      },
    });
    ops = [...ops, dev2Op];

    const dev1Acc = JSON.parse(signNostrIdentityFacetAcceptance({
      signerSecretKey: dev1Sk,
      profileId,
      purposes: ['app_key'],
      rosterOpId: ops[0]!.op_id,
      acceptedAt: 1_700_000_000,
      clientNonce: 'dev1:accept',
    }).event_json) as Event;
    const dev2Acc = JSON.parse(signNostrIdentityFacetAcceptance({
      signerSecretKey: dev2Sk,
      profileId,
      purposes: ['app_key'],
      rosterOpId: dev2Op.op_id,
      acceptedAt: 1_700_000_020,
      clientNonce: 'dev2:accept',
    }).event_json) as Event;

    const resolved = resolveShareRecipientFromEvents(
      socialPk,
      [socialAcc],
      [...asEvents(ops), socialAcc, dev1Acc, dev2Acc],
    );
    expect(resolved).not.toBeNull();
    expect(resolved!.profile_id).toBe(profileId);
    expect(resolved!.representative_pubkey).toBe(socialPk);
    expect(resolved!.app_pubkeys).toEqual([dev1Pk, dev2Pk].sort());
    expect(resolved!.linked_social_pubkeys).toEqual([socialPk]);
  });

  it('prefers the newest accepted profile, respects identity-key revocations, and allows Drive-side unlink/relink', () => {
    const profileA = '22222222-2222-4222-8222-222222222222';
    const profileB = '33333333-3333-4333-8333-333333333333';
    const devASk = generateSecretKey();
    const devAPk = getPublicKey(devASk);
    const devBSk = generateSecretKey();
    const devBPk = getPublicKey(devBSk);
    const socialSk = generateSecretKey();
    const socialPk = getPublicKey(socialSk);

    let opsA = createProfile(profileA, devASk, 1_700_000_000);
    const linkA = createSocialProfileLinkRosterOp({
      profileId: profileA,
      appKeySecretKey: devASk,
      rosterOps: opsA,
      socialPubkey: socialPk,
      createdAt: 1_700_000_010,
      clientNonce: 'a-link',
    });
    opsA = [...opsA, linkA.addOp];
    const accA = finalizeEvent(buildSocialProfileAcceptanceEventDraft({
      signerPubkey: socialPk,
      profileId: profileA,
      rosterOpId: linkA.addOp.op_id,
      acceptedAt: 1_700_000_011,
      clientNonce: 'a-acc',
    }), socialSk);
    const devAAcc = JSON.parse(signNostrIdentityFacetAcceptance({
      signerSecretKey: devASk,
      profileId: profileA,
      purposes: ['app_key'],
      rosterOpId: opsA[0]!.op_id,
      acceptedAt: 1_700_000_000,
    }).event_json) as Event;

    let opsB = createProfile(profileB, devBSk, 1_700_000_100);
    const linkB = createSocialProfileLinkRosterOp({
      profileId: profileB,
      appKeySecretKey: devBSk,
      rosterOps: opsB,
      socialPubkey: socialPk,
      createdAt: 1_700_000_110,
      clientNonce: 'b-link',
    });
    opsB = [...opsB, linkB.addOp];
    const accB = finalizeEvent(buildSocialProfileAcceptanceEventDraft({
      signerPubkey: socialPk,
      profileId: profileB,
      rosterOpId: linkB.addOp.op_id,
      acceptedAt: 1_700_000_111,
      clientNonce: 'b-acc',
    }), socialSk);
    const devBAcc = JSON.parse(signNostrIdentityFacetAcceptance({
      signerSecretKey: devBSk,
      profileId: profileB,
      purposes: ['app_key'],
      rosterOpId: opsB[0]!.op_id,
      acceptedAt: 1_700_000_100,
    }).event_json) as Event;

    const allEvents = [...asEvents(opsA), ...asEvents(opsB), accA, accB, devAAcc, devBAcc];
    expect(rankedCandidateProfileIdsForPubkey(socialPk, [accA, accB])).toEqual([profileB, profileA]);
    expect(resolveShareRecipientFromEvents(socialPk, [accA, accB], allEvents)?.profile_id).toBe(profileB);
    expect(resolveShareRecipientFromEvents(socialPk, [accA, accB], allEvents)?.app_pubkeys).toEqual([devBPk]);

    // Identity key revokes both profiles -> lookup returns null.
    const revA = JSON.parse(signSocialProfileRevocation({
      signerSecretKey: socialSk,
      profileId: profileA,
      replacedAcceptanceIds: [accA.id],
      revokedAt: 1_700_000_200,
      clientNonce: 'rev-a',
    }).event_json) as Event;
    const revB = JSON.parse(signSocialProfileRevocation({
      signerSecretKey: socialSk,
      profileId: profileB,
      replacedAcceptanceIds: [accB.id],
      revokedAt: 1_700_000_201,
      clientNonce: 'rev-b',
    }).event_json) as Event;
    const ownRevoked = [accA, accB, revA, revB];
    expect(activeSocialProfileAcceptancesFromEvents(socialPk, ownRevoked)).toEqual([]);
    expect(resolveShareRecipientFromEvents(socialPk, ownRevoked, [...allEvents, revA, revB])).toBeNull();

    // Drive-side unlink removes from roster, and re-link succeeds cleanly.
    const unlinkB = createSocialProfileUnlinkRosterOp({
      profileId: profileB,
      appKeySecretKey: devBSk,
      rosterOps: opsB,
      socialPubkey: socialPk,
      createdAt: 1_700_000_300,
      clientNonce: 'b-unlink',
    });
    opsB = [...opsB, unlinkB];
    expect(activeSocialProfileFacets(projectNostrIdentityRoster(profileB, opsB))).toEqual([]);

    const relinkB = createSocialProfileLinkRosterOp({
      profileId: profileB,
      appKeySecretKey: devBSk,
      rosterOps: opsB,
      socialPubkey: socialPk,
      createdAt: 1_700_000_310,
      clientNonce: 'b-relink',
    });
    opsB = [...opsB, relinkB.addOp];
    const accB2 = finalizeEvent(buildSocialProfileAcceptanceEventDraft({
      signerPubkey: socialPk,
      profileId: profileB,
      rosterOpId: relinkB.addOp.op_id,
      acceptedAt: 1_700_000_311,
      clientNonce: 'b-acc-2',
    }), socialSk);
    const resolvedAgain = resolveShareRecipientFromEvents(
      socialPk,
      [...ownRevoked, accB2],
      [...allEvents, revA, revB, ...asEvents([unlinkB, relinkB.addOp]), accB2],
    );
    expect(resolvedAgain?.profile_id).toBe(profileB);
    expect(resolvedAgain?.app_pubkeys).toEqual([devBPk]);
    expect(devAPk).not.toBe(devBPk);
  });
});
