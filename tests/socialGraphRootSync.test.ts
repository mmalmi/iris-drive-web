import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { resolveSocialGraphRootPubkey } from '../src/utils/socialGraph';
import { NativeSocialGraph } from '../src/nativeSocialGraph';
import {
  createSocialProfileLinkRosterOp,
  createSocialProfileUnlinkRosterOp,
} from '../src/drive/socialProfile';
import { signNostrIdentityRosterOp, type NostrIdentitySession } from '../src/drive/protocol';
import { rankUserShareContacts } from '../src/drive/shareContactSearch';

function createSession(profileId: string, appSecret: Uint8Array): NostrIdentitySession {
  const appPubkey = getPublicKey(appSecret);
  const genesis = signNostrIdentityRosterOp({
    signerSecretKey: appSecret,
    profileId,
    createdAt: 100,
    op: {
      op: 'add_facet',
      facet: {
        pubkey: appPubkey,
        purposes: ['app_key'],
        capabilities: {
          can_admin_profile: true,
          can_receive_secret_wraps: true,
          can_decrypt_secret_epochs: true,
        },
        added_at: 100,
      },
    },
  });
  return {
    status: 'active',
    profileId,
    appKeyPubkey: appPubkey,
    rosterOps: [genesis],
  };
}

describe('resolveSocialGraphRootPubkey', () => {
  it('uses own pubkey when no social_profile is linked, switches to linked social_profile, and reverts on unlink', () => {
    const profileId = '123e4567-e89b-42d3-a456-426614174099';
    const appSecret = generateSecretKey();
    const appPubkey = getPublicKey(appSecret);
    const socialOne = getPublicKey(generateSecretKey());
    const socialTwo = getPublicKey(generateSecretKey());
    const session = createSession(profileId, appSecret);

    expect(resolveSocialGraphRootPubkey(appPubkey, session)).toBe(appPubkey);

    const { addOp: linkOne } = createSocialProfileLinkRosterOp({
      profileId,
      appKeySecretKey: appSecret,
      rosterOps: session.rosterOps,
      socialPubkey: socialOne,
      createdAt: 101,
    });
    session.rosterOps = [...session.rosterOps, linkOne];
    expect(resolveSocialGraphRootPubkey(appPubkey, session)).toBe(socialOne);

    const { addOp: linkTwo } = createSocialProfileLinkRosterOp({
      profileId,
      appKeySecretKey: appSecret,
      rosterOps: session.rosterOps,
      socialPubkey: socialTwo,
      createdAt: 105,
    });
    session.rosterOps = [...session.rosterOps, linkTwo];
    expect(resolveSocialGraphRootPubkey(appPubkey, session)).toBe(socialTwo);

    const unlinkTwo = createSocialProfileUnlinkRosterOp({
      profileId,
      appKeySecretKey: appSecret,
      rosterOps: session.rosterOps,
      socialPubkey: socialTwo,
      createdAt: 110,
    });
    session.rosterOps = [...session.rosterOps, unlinkTwo];
    expect(resolveSocialGraphRootPubkey(appPubkey, session)).toBe(socialOne);

    const unlinkOne = createSocialProfileUnlinkRosterOp({
      profileId,
      appKeySecretKey: appSecret,
      rosterOps: session.rosterOps,
      socialPubkey: socialOne,
      createdAt: 115,
    });
    session.rosterOps = [...session.rosterOps, unlinkOne];
    expect(resolveSocialGraphRootPubkey(appPubkey, session)).toBe(appPubkey);
  });
});

describe('NativeSocialGraph', () => {
  it('computes real follow distances and friend-of-friend rankings when rooted at linked social_profile', async () => {
    const appSecret = generateSecretKey();
    const appPubkey = getPublicKey(appSecret);
    const socialSecret = generateSecretKey();
    const socialPubkey = getPublicKey(socialSecret);
    const friendSecret = generateSecretKey();
    const friendPubkey = getPublicKey(friendSecret);
    const fofPubkey = getPublicKey(generateSecretKey());
    const strangerPubkey = getPublicKey(generateSecretKey());

    const versions: number[] = [];
    const graph = new NativeSocialGraph(
      appPubkey,
      null,
      (v) => versions.push(v),
      async () => null,
    );

    const socialContacts = finalizeEvent({
      kind: 3,
      created_at: 200,
      tags: [['p', friendPubkey]],
      content: '',
    }, socialSecret);
    const friendContacts = finalizeEvent({
      kind: 3,
      created_at: 201,
      tags: [['p', fofPubkey]],
      content: '',
    }, friendSecret);

    // Before switching root from empty AppKey to linked social_profile, friend is unknown.
    graph.handleEvents([socialContacts, friendContacts]);
    expect(await graph.getFollowDistance(friendPubkey)).toBe(1000);

    // Switching root to the linked social_profile makes real follow distances active.
    await graph.setRoot(socialPubkey);
    expect(await graph.getFollowDistance(socialPubkey)).toBe(0);
    expect(await graph.getFollowDistance(friendPubkey)).toBe(1);
    expect(await graph.getFollowDistance(fofPubkey)).toBe(2);
    expect(await graph.getFollowDistance(strangerPubkey)).toBe(1000);
    expect(await graph.getFollows(socialPubkey)).toEqual([friendPubkey]);
    expect(await graph.getFollowedByFriends(fofPubkey)).toEqual([friendPubkey]);
    expect(versions.length).toBeGreaterThan(0);

    // Share contact ranking puts direct follow first, then friend-of-friend, then stranger.
    const ranked = await rankUserShareContacts('alex', [
      { pubkey: strangerPubkey, name: 'Alex Stranger' },
      { pubkey: fofPubkey, name: 'Alex FoF' },
      { pubkey: friendPubkey, name: 'Alex Friend' },
    ], graph);
    expect(ranked.map((c) => c.pubkey)).toEqual([friendPubkey, fofPubkey, strangerPubkey]);
    expect(ranked[0]!.follow_distance).toBe(1);
    expect(ranked[1]!.follow_distance).toBe(2);
    expect(ranked[2]!.follow_distance).toBeUndefined();

    graph.close();
  });

  it('subscribes to kind 3/10000 contact lists via runtime when root is set', async () => {
    const socialPubkey = getPublicKey(generateSecretKey());
    const close = vi.fn();
    const subscribe = vi.fn(() => ({ close }));
    const graph = new NativeSocialGraph(
      socialPubkey,
      { subscribe } as unknown as Parameters<typeof NativeSocialGraph.prototype.init>[0] & never,
      () => {},
      async () => null,
    );
    await graph.init(socialPubkey);
    expect(subscribe).toHaveBeenCalledWith(
      [{ kinds: [3, 10000], authors: [socialPubkey] }],
      expect.objectContaining({ onEvent: expect.any(Function) }),
    );
    graph.close();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
