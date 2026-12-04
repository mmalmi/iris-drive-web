import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import fixture from './fixtures/guest-comment-v2.json';
import { guestRoom } from '../src/drive/guestLinkProtocol';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { checkpointComment, commentRoom, openComment, sealComment, type CommentBody } from '../src/drive/guestCommentProtocol';

const member = generateSecretKey();
const edit = generateSecretKey();
const comment = generateSecretKey();
const read = generateSecretKey();
const epoch = { epoch: 5, secret: generateSecretKey() };
const path = ['Garden.irissheet'];
const room = commentRoom('garden-share', path, epoch);
const body: CommentBody = { text: 'Plant mint here', anchor: { kind: 'sheet', sheet: 's1', row: 'r2', column: 'c3', label: 'Sheet 1 · C2' } };
const grants = new Map<string, 'editor' | 'reader' | 'commenter'>([
  [getPublicKey(edit), 'editor'], [getPublicKey(read), 'reader'], [getPublicKey(comment), 'commenter'],
]);
const policy = { grants, writers: new Set<string>(), removed: new Set<string>() };

describe('private comments on a shared item', () => {
  it('lets a comment or edit holder post text without disclosing the item, author, role, or comment to a relay', () => {
    for (const link of [comment, edit]) {
      const { event, message } = sealComment(room, member, body, link);
      const publicFields = JSON.stringify(event);
      for (const privateField of [body.text, path[0], 'garden-share', getPublicKey(member), getPublicKey(link)]) {
        expect(publicFields).not.toContain(privateField);
      }
      expect(openComment(room, event, policy)).toEqual(message);
      expect(openComment(commentRoom('garden-share', ['Other.irissheet'], epoch), event, policy)).toBeNull();
    }
  });

  it('refuses reader, removed and unproven authors even when they can encrypt an envelope', () => {
    for (const key of [read, undefined, generateSecretKey()]) {
      const { event } = sealComment(room, member, body, key);
      expect(openComment(room, event, policy)).toBeNull();
    }
    const { event } = sealComment(room, member, body, edit);
    expect(openComment(room, event, { ...policy, removed: new Set([getPublicKey(member)]) })).toBeNull();
    expect(openComment(room, event, { ...policy, grants: new Map() })).toBeNull();
    const altered = finalizeEvent({ ...event, content: 'invalid' }, generateSecretKey());
    expect(openComment(room, altered, policy)).toBeNull();
  });

  it('preserves authenticated history across rotation without allowing a withdrawn author to sign new history', () => {
    const source = commentRoom(fixture.share, fixture.path, { epoch: fixture.epoch, ...guestRoom(utf8ToBytes(fixture.epochPlaintext)) });
    const target = commentRoom(fixture.share, fixture.path, { epoch: fixture.newEpoch, ...guestRoom(utf8ToBytes(fixture.newEpochPlaintext)) });
    expect(source.topic).toBe(fixture.oldTopic);
    expect(target.topic).toBe(fixture.newTopic);
    const enabled = { ...policy, grants: new Map([[fixture.grant, 'commenter' as const]]) };
    const revoked = { ...policy, grants: new Map(), removed: new Set([fixture.author]), admins: new Set([fixture.admin]) };
    expect(openComment(source, fixture.note, enabled)).toEqual(fixture.message);
    expect(openComment(source, fixture.note, revoked)).toBeNull();
    expect(openComment(target, fixture.checkpoint, revoked)).toEqual(fixture.message);
    expect(openComment(target, fixture.checkpoint, enabled)).toBeNull();
    const forged = checkpointComment(target, member, openComment(source, fixture.note, enabled)!);
    expect(openComment(target, forged, revoked)).toBeNull();
  });

  it('keeps independently posted identical comments and deduplicates replayed relay envelopes', () => {
    const first = sealComment(room, member, body, comment);
    const second = sealComment(room, member, body, comment);
    expect(first.message.id).not.toBe(second.message.id);
    expect(openComment(room, first.event, policy)?.id).toBe(openComment(room, first.event, policy)?.id);
  });

  it('accepts a directly authorized writer and rejects content operations and oversized text', () => {
    const { event, message } = sealComment(room, member, body);
    expect(openComment(room, event, { ...policy, writers: new Set([getPublicKey(member)]) })).toEqual(message);
    expect(() => sealComment(room, member, { ...body, update: 'Yjs state' } as CommentBody)).toThrow();
    expect(() => sealComment(room, member, { ...body, text: 'x'.repeat(8193) })).toThrow();
  });
});
