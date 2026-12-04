import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools';
import { bytesToHex } from '@noble/hashes/utils.js';
import { addShareRecipients, createSharedFolder, setGuestLinkGrant, signShareAccessSnapshot } from '../src/drive/shareAdmin';
import { guestGrants, makeGuestProof, readGuestHead, sealGuestHead } from '../src/drive/guestLinkProtocol';
import { openGuestRooms } from '../src/drive/guestRooms';
import { buildDriveRootEvent, parseDriveRootEventForDevice } from '../src/drive/protocolRoots';
import { latestGuestAccess, folderFromAccessEventForJoin, type ShareJoinLink } from '../src/drive/shareJoinLink';
import { projectSharedFolderKeys } from '../src/drive/protocolShareSnapshot';
import { sharedFolderAuthorizedWriterPubkeys } from '../src/drive/protocolShareAccess';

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
});
