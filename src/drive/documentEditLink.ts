import { finalizeEvent, generateSecretKey, getEventHash, getPublicKey, nip19, nip44, verifyEvent, type Event, type EventTemplate } from 'nostr-tools';
import { isTreeLinkKey } from '../lib/treeLinkKey';
import { sha256 } from '@noble/hashes/sha2.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';

const KIND = 30078;
const LABEL = 'iris-drive/document-edit/v1';
const KEY = /^[0-9a-f]{64}$/;
export interface EditTarget { npub: string; tree: string; name: string }
export interface EditGrant { secret: string; managerSecret: string; signature: string }
export interface EditRoom { topic: string; secret: string; invite: string; manager: string }
export interface EditPolicy { enabled: boolean; denied: string[]; blocked?: string[] }
export interface EncryptedFile { hash: string; key: string }
export interface WriterHead { editor: string; root: EncryptedFile; signed: Event }
type Credential = Pick<EditRoom, 'topic' | 'invite' | 'manager'>;

function topicFor(target: EditTarget, invite: string, manager: string): string {
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify([LABEL, target.npub, target.tree, target.name, invite, manager]))));
}

function template(kind: string, topic: string, content: string, at: number): EventTemplate {
  return { kind: KIND, tags: [['d', topic], ['l', LABEL + '/' + kind]], created_at: at, content };
}

/** Discard any verification cache attached to an event object before using its fields. */
function signedFor(event: Event, kind: string, topic: string): boolean {
  if (!event || event.kind !== KIND || event.tags?.length !== 2 ||
      event.tags[0]?.[0] !== 'd' || event.tags[0]?.[1] !== topic ||
      event.tags[1]?.[0] !== 'l' || event.tags[1]?.[1] !== LABEL + '/' + kind) return false;
  const { id, kind: eventKind, tags, pubkey, created_at, content, sig } = event;
  return verifyEvent({ id, kind: eventKind, tags, pubkey, created_at, content, sig });
}

export function createEditGrant(owner: Uint8Array, target: EditTarget): EditGrant {
  if (nip19.npubEncode(getPublicKey(owner)) !== target.npub) throw new Error('Only the link publisher can grant editing');
  const invite = generateSecretKey();
  const manager = generateSecretKey();
  const topic = topicFor(target, getPublicKey(invite), getPublicKey(manager));
  const cert = finalizeEvent(template('grant', topic, '', 0), owner);
  return { secret: bytesToHex(invite), managerSecret: bytesToHex(manager), signature: cert.sig };
}

/** The manager secret stays in the account's encrypted device notes. */
export function grantToken(grant: EditGrant): string {
  return [grant.secret, getPublicKey(hexToBytes(grant.managerSecret)), grant.signature].join('.');
}

export function grantForVisitor(target: EditTarget, token: string): EditRoom | null {
  if (!/^[0-9a-f]{64}\.[0-9a-f]{64}\.[0-9a-f]{128}$/.test(token)) return null;
  try {
    const [secret, manager, sig] = token.split('.') as [string, string, string];
    const decoded = nip19.decode(target.npub);
    if (decoded.type !== 'npub') return null;
    const invite = getPublicKey(hexToBytes(secret));
    const topic = topicFor(target, invite, manager);
    const grant = { ...template('grant', topic, '', 0), pubkey: decoded.data };
    return verifyEvent({ ...grant, id: getEventHash(grant), sig }) ? { topic, secret, invite, manager } : null;
  } catch { return null; }
}

export function signEnrollment(room: EditRoom, editor: string): Event {
  return finalizeEvent(template('join', room.topic, editor, 0), hexToBytes(room.secret));
}

export function signWriterHead(room: Credential, editor: Uint8Array, enrollment: Event, root: EncryptedFile): Event {
  return finalizeEvent(writerHeadTemplate(room, enrollment, root), editor);
}

export function writerHeadTemplate(room: Credential, enrollment: Event, root: EncryptedFile): EventTemplate {
  return template('head', room.topic, JSON.stringify({ enrollment, root }), Math.floor(Date.now() / 1000));
}

export function readWriterHead(room: Credential, event: Event): WriterHead | null {
  try {
    if (event.content.length > 4096 || !signedFor(event, 'head', room.topic)) return null;
    const { enrollment, root } = JSON.parse(event.content);
    if (!signedFor(enrollment, 'join', room.topic) || enrollment.pubkey !== room.invite ||
        enrollment.content !== event.pubkey || !root || typeof root.hash !== 'string' || typeof root.key !== 'string' || !KEY.test(root.hash) || !isTreeLinkKey(root.key)) return null;
    return { editor: event.pubkey, root: { hash: root.hash, key: root.key }, signed: event };
  } catch { return null; }
}

function sealKey(room: Credential, readKey: string): Uint8Array {
  return hkdf(sha256, hexToBytes(readKey), hexToBytes(room.topic), utf8ToBytes(LABEL), 32);
}

export function editFilter(room: Credential, type: 'stream' | 'policy') {
  if (type === 'policy') return { kinds: [KIND], authors: [room.manager], '#l': [LABEL + '/policy', LABEL + '/editor'] };
  return { kinds: [KIND], '#d': [room.topic], '#l': [LABEL + '/stream'] };
}

export function headEvent(room: Credential, readKey: string, streamKey: Uint8Array, head: Event, at: number): Event {
  return finalizeEvent(template('stream', room.topic, nip44.v2.encrypt(JSON.stringify(head), sealKey(room, readKey)), at), streamKey);
}

export function readHeadEvent(room: Credential, readKey: string, event: Event): WriterHead | null {
  try {
    if (event.content.length > 12000 || !signedFor(event, 'stream', room.topic)) return null;
    return readWriterHead(room, JSON.parse(nip44.v2.decrypt(event.content, sealKey(room, readKey))));
  } catch { return null; }
}

/** An editable link must not disclose a folder's membership list. */
export function editorPolicyId(room: Credential, editor: string): string {
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify([LABEL, room.topic, editor]))));
}

export function policyEvent(room: Credential, readKey: string, managerSecret: string, policy: EditPolicy, at: number): Event {
  return finalizeEvent(template('policy', policy.enabled ? room.topic : room.topic + '/closed', nip44.v2.encrypt(JSON.stringify(policy), sealKey(room, readKey)), at), hexToBytes(managerSecret));
}

export function readPolicy(room: Credential, readKey: string, event: Event): EditPolicy | null {
  try {
    if (event.pubkey !== room.manager || event.content.length > 100000) return null;
    const closed = event.tags[0]?.[1] === room.topic + '/closed';
    if (!signedFor(event, 'policy', closed ? room.topic + '/closed' : room.topic)) return null;
    const p = JSON.parse(nip44.v2.decrypt(event.content, sealKey(room, readKey)));
    if (p.enabled !== !closed || typeof p.enabled !== 'boolean' || !Array.isArray(p.denied) || !p.denied.every((key: unknown) => typeof key === 'string' && KEY.test(key))) return null;
    if (p.blocked !== undefined && (!Array.isArray(p.blocked) || !p.blocked.every((k: unknown) => typeof k === 'string' && KEY.test(k)))) return null;
    return { enabled: p.enabled, denied: p.denied, ...(p.blocked && { blocked: p.blocked }) };
  } catch { return null; }
}

/** A separate replaceable address per editor keeps decisions about two people independent. */
export function editorDecision(room: Credential, readKey: string, managerSecret: string, editor: string, allow: boolean, at: number): Event {
  const subject = editorPolicyId(room, editor);
  return finalizeEvent(template('editor', room.topic + '/' + subject,
    nip44.v2.encrypt(JSON.stringify(allow), sealKey(room, readKey)), at), hexToBytes(managerSecret));
}

export function readEditorDecision(room: Credential, readKey: string, event: Event): { subject: string; allow: boolean } | null {
  try {
    const address = event.tags[0]?.[1] ?? '';
    const subject = address.slice(room.topic.length + 1);
    if (!KEY.test(subject) || address !== room.topic + '/' + subject || event.pubkey !== room.manager ||
        !signedFor(event, 'editor', address) || event.content.length > 1024) return null;
    const allow = JSON.parse(nip44.v2.decrypt(event.content, sealKey(room, readKey)));
    return typeof allow === 'boolean' ? { subject, allow } : null;
  } catch { return null; }
}
