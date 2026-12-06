import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools';
import { bytesToHex } from '@noble/hashes/utils.js';
import { addShareRecipients, createSharedFolder, recipientEvidenceForAppKey, revokeShareMember, setGuestLinkGrant, signShareAccessSnapshot } from '../src/drive/shareAdmin';
import { guestGrants, makeGuestProof, readGuestHead, sealGuestHead } from '../src/drive/guestLinkProtocol';
import { activeLinkContributors, contributorToResolved, mergeLinkContributor, openGuestContributor, sealGuestContributor } from '../src/drive/guestContributors';
import { openGuestRooms } from '../src/drive/guestRooms';
import { buildDriveRootEvent, parseDriveRootEventForDevice } from '../src/drive/protocolRoots';
import { latestGuestAccess, folderFromAccessEventForJoin, parseShareJoinLink, type ShareJoinLink } from '../src/drive/shareJoinLink';
import { projectSharedFolderKeys } from '../src/drive/protocolShareSnapshot';
import { sharedFolderAuthorizedWriterPubkeys } from '../src/drive/protocolShareAccess';
import { signNostrIdentityRosterOp, shareRecipientsForResolvedRecipient } from '../src/drive/protocol';

const profile = 'cf43bb5e-ecc3-415c-816f-8302dbb98d87';
const owner = generateSecretKey(), device = generateSecretKey(), writer = getPublicKey(device);
const edit = generateSecretKey(), view = generateSecretKey(), comment = generateSecretKey(), transport = generateSecretKey();
const cid = { hash: new Uint8Array(32).fill(5), key: new Uint8Array(32).fill(8) };

function sample() {
  let folder = createSharedFolder({ signerSecretKey: owner, ownerProfileId: profile, ownerDevices: [],
    displayName: 'Testing', sourcePath: 'Testing', createdAt: 12 });
  folder = setGuestLinkGrant(folder, owner, getPublicKey(view), 'reader', 13);
  folder = setGuestLinkGrant(folder, owner, getPublicKey(edit), 'editor', 14);
  folder = setGuestLinkGrant(folder, owner, getPublicKey(comment), 'commenter', 15);
  const proof = makeGuestProof(folder.share_id, edit, device, getPublicKey(transport));
  const root = buildDriveRootEvent({ deviceSecretKey: device, rootScopeId: folder.share_id, driveId: 'main', root: cid,
    authorizedAppKeyPubkeys: [getPublicKey(owner), ...guestGrants(folder).keys()], wrapForSigner: false, dckGeneration: 4, publishedAt: 20 });
  const room = openGuestRooms(folder, [edit])[0]!;
  return { folder, proof: { ...proof, root }, room };
}

describe('private and independently removable folder links', () => {
  it('pins each link to its signed scope and role without adding devices to the access list', () => {
    const { folder } = sample();
    const snapshot = signShareAccessSnapshot(owner, folder);
    const link: ShareJoinLink = { v: 2, guest: true, role: 'reader', admin: getPublicKey(owner), share_id: folder.share_id,
      owner_profile_id: profile, name: 'Testing', key: bytesToHex(view) };
    expect(folderFromAccessEventForJoin(link, snapshot, writer)).toBeTruthy();
    expect(folderFromAccessEventForJoin({ ...link, role: 'editor' }, snapshot, writer)).toBeNull();
    expect(folderFromAccessEventForJoin({ ...link, comment: true }, snapshot, writer)).toBeNull();
    expect(folderFromAccessEventForJoin({ ...link, key: bytesToHex(edit), role: 'editor' }, snapshot, writer)).toBeTruthy();
    expect(folderFromAccessEventForJoin({ ...link, key: bytesToHex(comment), comment: true }, snapshot, writer)).toBeTruthy();
    expect(projectSharedFolderKeys(folder).active_facets).toHaveProperty(getPublicKey(owner));
    expect(sharedFolderAuthorizedWriterPubkeys(folder)).toEqual([getPublicKey(owner)]);
    expect(snapshot.content).not.toContain(writer);
  });

  it('requires a grant to survive a newer ACL signed by another authorized administrator', () => {
    const { folder } = sample();
    const sibling = generateSecretKey();
    const withSibling = addShareRecipients(folder, owner, [
      { profile_id: profile, app_pubkey: getPublicKey(sibling), role: 'admin' },
    ], 21);
    const removed = setGuestLinkGrant(withSibling, sibling, getPublicKey(view), null, 25);
    const anchor = signShareAccessSnapshot(owner, withSibling);
    const revoked = signShareAccessSnapshot(sibling, removed);
    const link: ShareJoinLink = { v: 2, guest: true, role: 'reader', admin: getPublicKey(owner), share_id: folder.share_id,
      owner_profile_id: profile, name: 'Testing', key: bytesToHex(view) };
    const forged = finalizeEvent({ ...revoked, created_at: revoked.created_at + 1 }, generateSecretKey());
    expect(latestGuestAccess(link, [forged, revoked])).toBeNull();
    expect(guestGrants(latestGuestAccess(link, [forged, anchor])!.folder).get(getPublicKey(view))).toBe('reader');
    expect(guestGrants(latestGuestAccess(link, [revoked, forged, anchor])!.folder).has(getPublicKey(view))).toBe(false);
  });

  it('lets new readers discover and decrypt privately signed editor roots while the issuer is absent', () => {
    const { folder, proof, room } = sample();
    const envelope = sealGuestHead(room, transport, proof, 20);
    const serialized = JSON.stringify(envelope);
    for (const hidden of [folder.share_id, writer, getPublicKey(edit), getPublicKey(view), bytesToHex(edit), getPublicKey(owner)]) {
      expect(serialized).not.toContain(hidden);
    }
    const readerRoom = openGuestRooms(folder, [view])[0]!;
    expect(readerRoom.topic).toBe(room.topic);
    const read = readGuestHead(readerRoom, folder, envelope);
    expect(read?.root?.id).toBe(proof.root.id);
    expect(Object.keys(JSON.parse(read!.root!.content).root_key_wraps)).not.toContain(writer);
    expect(() => parseDriveRootEventForDevice(read!.root!, device)).toThrow();
    expect(parseDriveRootEventForDevice(read!.root!, view).root.hash).toEqual(cid.hash);
    expect(parseDriveRootEventForDevice(read!.root!, comment).root.key).toEqual(cid.key);
  });

  it('rejects copied envelopes, wrong roles, wrong scopes, forged roots and announcements made for another writer', () => {
    const { folder, proof, room } = sample();
    const seal = (message: typeof proof) => sealGuestHead(room, transport, message, 20);
    const read = (event: Event) => readGuestHead(room, folder, event);
    for (const key of [view, comment]) expect(read(seal({ ...proof, ...makeGuestProof(folder.share_id, key, device, getPublicKey(transport)) }))).toBeNull();
    const amended = finalizeEvent({ ...proof.root, tags: [['d', 'iris-drive/'+folder.share_id+'/trash/root']] }, device);
    expect(read(seal({ ...proof, root: amended }))).toBeNull();
    expect(read(seal({ ...proof, root: { ...proof.root, content: '{}' } }))).toBeNull();
    expect(read(sealGuestHead(room, generateSecretKey(), proof, 21))).toBeNull();
    expect(read(seal({ ...proof, announcement: makeGuestProof(folder.share_id, edit, generateSecretKey(), getPublicKey(transport)).announcement }))).toBeNull();
    expect(read({ ...seal(proof), content: seal(proof).content })).toBeNull();
  });

  it('withdrawing the editor rotates the epoch and invalidates prior and replayed proofs without breaking the separate viewer link', () => {
    const { folder, proof, room } = sample();
    const revoked = setGuestLinkGrant(folder, owner, getPublicKey(edit), null, 30);
    expect(guestGrants(revoked).get(getPublicKey(view))).toBe('reader');
    expect(openGuestRooms(revoked, [edit])[0]!.topic).toBe(room.topic);
    const current = openGuestRooms(revoked, [view])[0]!;
    expect(current.topic).not.toBe(room.topic);
    expect(readGuestHead(room, revoked, sealGuestHead(room, transport, proof, 25))).toBeNull();
    expect(readGuestHead(current, revoked, sealGuestHead(current, transport, proof, 31))).toBeNull();
  });

  it('seals contributor identity strictly to folder admins only when a root edit is present and supports promotion on link removal', () => {
    const { folder, proof, room } = sample();
    const aliceProfile = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const bobProfile = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const bobSecret = generateSecretKey();
    const makeRoster = (profileId: string, secret: Uint8Array) => [signNostrIdentityRosterOp({
      signerSecretKey: secret,
      profileId,
      createdAt: 5,
      op: {
        op: 'add_facet',
        facet: {
          pubkey: getPublicKey(secret),
          purposes: ['app_key'],
          capabilities: {
            can_write_roots: true,
            can_admin_profile: true,
            can_receive_secret_wraps: true,
            can_decrypt_secret_epochs: true,
          },
          added_at: 5,
        },
      },
    })];
    const aliceEv = recipientEvidenceForAppKey({
      appKeySecretKey: device,
      profileId: aliceProfile,
      rosterOps: makeRoster(aliceProfile, device),
      displayName: 'Alice',
      acceptedAt: 20,
    });
    const bobEv = recipientEvidenceForAppKey({
      appKeySecretKey: bobSecret,
      profileId: bobProfile,
      rosterOps: makeRoster(bobProfile, bobSecret),
      displayName: 'Bob',
      acceptedAt: 20,
    });

    const sealed = sealGuestContributor(folder, device, aliceEv)!;
    expect(sealed).toBeTruthy();

    // 1) Rootless enrollment head strips contributor identity completely.
    const enrollHead = sealGuestHead(room, transport, {
      grant: proof.grant,
      announcement: proof.announcement,
      contributor: sealed,
    }, 20);
    const openedEnroll = readGuestHead(room, folder, enrollHead);
    expect(openedEnroll?.root).toBeUndefined();
    expect(openedEnroll?.contributor).toBeUndefined();

    // 2) Edit head carries contributor identity readable ONLY by admin, not by another link visitor.
    const editHead = sealGuestHead(room, transport, { ...proof, contributor: sealed }, 21);
    const read = readGuestHead(room, folder, editHead)!;
    expect(read.contributor).toBeTruthy();
    const adminContributor = openGuestContributor(folder, owner, read.announcement.pubkey, read.grant.pubkey, read.contributor!, 21);
    expect(adminContributor?.profile_id).toBe(aliceProfile);
    expect(adminContributor?.display_name).toBe('Alice');
    expect(adminContributor?.app_pubkeys).toEqual([writer]);
    // Other link visitor (Bob) cannot decrypt Alice's contributor identity.
    expect(openGuestContributor(folder, bobSecret, read.announcement.pubkey, read.grant.pubkey, read.contributor!, 21)).toBeNull();
    // Spoofed evidence (Alice wraps Bob's evidence) is rejected by admin.
    const spoofed = sealGuestContributor(folder, device, bobEv)!;
    expect(openGuestContributor(folder, owner, read.announcement.pubkey, read.grant.pubkey, spoofed, 22)).toBeNull();

    // 3) Promoting Alice atomically while removing the edit link keeps Alice as direct Editor and revokes the link.
    const contributors = mergeLinkContributor(undefined, adminContributor!)!;
    expect(activeLinkContributors(folder, contributors).map(c => c.profile_id)).toEqual([aliceProfile]);
    const promotedRecipients = shareRecipientsForResolvedRecipient(contributorToResolved(adminContributor!), 'editor');
    const afterRemoval = setGuestLinkGrant(folder, owner, getPublicKey(edit), null, 30, promotedRecipients);
    expect(guestGrants(afterRemoval).has(getPublicKey(edit))).toBe(false);
    expect(sharedFolderAuthorizedWriterPubkeys(afterRemoval)).toContain(writer);
    const latestEpoch = Object.values(afterRemoval.access!.key_epochs!).sort((a, b) => b.epoch - a.epoch)[0]!;
    expect(latestEpoch.wrapped_secrets[writer]).toBeTruthy();
    expect(latestEpoch.wrapped_secrets[getPublicKey(edit)]).toBeUndefined();
    // Revoking Alice ensures she cannot reappear in activeLinkContributors.
    const revoked = revokeShareMember(afterRemoval, owner, aliceProfile, 40);
    expect(activeLinkContributors(revoked, contributors)).toEqual([]);
  });

  it('rejects legacy v1 join links with an explicit message to ask for a new link', () => {
    const legacy = btoa(JSON.stringify({
      v: 1,
      share_id: '11111111-1111-4111-8111-111111111111',
      owner_profile_id: '22222222-2222-4222-8222-222222222222',
      admin: 'a'.repeat(64),
      name: 'Trip',
      role: 'editor',
      key: '01'.repeat(32),
    })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(() => parseShareJoinLink(`https://drive.iris.to/#/share-join/${legacy}`))
      .toThrow('This older invite link is no longer supported. Ask for a new link.');
  });
});
