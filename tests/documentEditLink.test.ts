import { describe, expect, it } from 'vitest';
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import {
  createEditGrant, grantForVisitor, grantToken, signEnrollment, signWriterHead, readWriterHead,
  policyEvent, readPolicy, editorDecision, readEditorDecision, editorPolicyId, headEvent, readHeadEvent,
} from '../src/drive/documentEditLink';

const secret = generateSecretKey();
const owner = nip19.npubEncode(getPublicKey(secret));
const target = { npub: owner, tree: 'Trip', name: 'Trip.irisdoc' };
const readKey = '17'.repeat(33);
const writer = generateSecretKey();
const cid = { hash: '0a'.repeat(32), key: '01' + '23'.repeat(32) };

describe('document edit links', () => {
  it('only accepts a grant issued for this exact document by its named publisher', () => {
    const grant = createEditGrant(secret, target);
    const token = grantToken(grant);
    expect(token).not.toContain(grant.managerSecret);
    expect(grantForVisitor(target, token)).toBeTruthy();
    expect(grantForVisitor({ ...target, name: 'Other.irisdoc' }, token)).toBeNull();
    expect(grantForVisitor({ ...target, npub: nip19.npubEncode(getPublicKey(writer)) }, token)).toBeNull();
    expect(grantForVisitor(target, readKey)).toBeNull();
  });

  it('requires both a link-issued enrollment and the individual writer signature', () => {
    const grant = createEditGrant(secret, target);
    const room = grantForVisitor(target, grantToken(grant))!;
    const signed = signWriterHead(room, writer, signEnrollment(room, getPublicKey(writer)), cid);
    expect(readWriterHead(room, signed)?.editor).toBe(getPublicKey(writer));
    const impostor = signWriterHead(room, secret, signEnrollment(room, getPublicKey(writer)), cid);
    expect(readWriterHead(room, impostor)).toBeNull();
    const envelope = headEvent(room, readKey, generateSecretKey(), signed, 5);
    expect(JSON.stringify(envelope)).not.toContain(getPublicKey(writer));
    expect(readHeadEvent(room, readKey, envelope)?.editor).toBe(getPublicKey(writer));
    expect(readHeadEvent(room, '45'.repeat(32), envelope)).toBeNull();
  });

  it('keeps individual decisions and retirement at independent signed addresses', () => {
    const grant = createEditGrant(secret, target);
    const room = grantForVisitor(target, grantToken(grant))!;
    const editor = getPublicKey(writer);
    const deny = editorDecision(room, readKey, grant.managerSecret, editor, false, 4);
    expect(readEditorDecision(room, readKey, deny)).toEqual({ subject: editorPolicyId(room, editor), allow: false });
    expect(readEditorDecision(room, readKey, editorDecision(room, readKey, room.secret, editor, true, 5))).toBeNull();
    const another = editorDecision(room, readKey, grant.managerSecret, getPublicKey(secret), true, 4);
    const enabled = policyEvent(room, readKey, grant.managerSecret, { enabled: true, denied: [] }, 4);
    const closed = policyEvent(room, readKey, grant.managerSecret, { enabled: false, denied: [] }, 4);
    expect(new Set([deny, another, enabled, closed].map(event => event.tags[0]![1])).size).toBe(4);
  });

  it('accepts overrides from the manager and keeps the editor list encrypted', () => {
    const grant = createEditGrant(secret, target);
    const room = grantForVisitor(target, grantToken(grant))!;
    const denied = [getPublicKey(writer)];
    const event = policyEvent(room, readKey, grant.managerSecret, { enabled: true, denied }, 8);
    expect(readPolicy(room, readKey, event)).toEqual({ enabled: true, denied });
    expect(JSON.stringify(event)).not.toContain(denied[0]);
    const fake = policyEvent(room, readKey, room.secret, { enabled: true, denied: [] }, 9);
    expect(readPolicy(room, readKey, fake)).toBeNull();
    expect(readPolicy(room, readKey, policyEvent(room, readKey, grant.managerSecret, { enabled: false, denied }, 9))?.enabled).toBe(false);
  });
});
