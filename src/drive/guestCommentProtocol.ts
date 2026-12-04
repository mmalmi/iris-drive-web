import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { finalizeEvent, generateSecretKey, nip44, verifyEvent, type Event } from 'nostr-tools';

const LABEL = 'iris-drive/comment/v2';
const KIND = 30078;
const HEX_ID = /^[0-9a-f]{64}$/;

export type CommentAnchor =
  | { kind: 'document'; quote: string; from: string; to: string }
  | { kind: 'sheet'; sheet: string; row: string; column: string; label: string }
  | { kind: 'slide'; slide: string; element?: string; label: string };
export interface CommentBody { text: string; anchor?: CommentAnchor; reply?: string }
export interface SharedComment extends CommentBody { id: string; author: string; at: number }
export interface CommentPolicy {
  grants: ReadonlyMap<string, 'editor' | 'reader' | 'commenter'>;
  writers: ReadonlySet<string>;
  removed: ReadonlySet<string>;
  admins?: ReadonlySet<string>;
}

/** Unrelated opaque addresses for comments on different items or in different access epochs. */
export function commentRoom(share: string, path: readonly string[], room: { secret: Uint8Array; epoch: number }) {
  const place = utf8ToBytes(JSON.stringify([LABEL, share, path, room.epoch]));
  const key = hkdf(sha256, room.secret, place, utf8ToBytes('encryption'), 32);
  return { topic: bytesToHex(sha256(key)), key };
}
type Room = ReturnType<typeof commentRoom>;

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const only = (item: Record<string, unknown>, fields: string[]) => Object.keys(item).every(field => fields.includes(field));
const short = (value: unknown, length = 200): value is string => typeof value === 'string' && value.length > 0 && value.length <= length;

function validAnchor(value: unknown): value is CommentAnchor {
  if (!record(value)) return false;
  if (value.kind === 'document') {
    const position = (v: unknown) => short(v, 512) && /^(?:[0-9a-f]{2})+$/.test(v);
    return only(value, ['kind', 'quote', 'from', 'to']) && short(value.quote, 512) && position(value.from) && position(value.to);
  }
  if (value.kind === 'sheet') return only(value, ['kind', 'sheet', 'row', 'column', 'label'])
    && [value.sheet, value.row, value.column, value.label].every(v => short(v));
  return value.kind === 'slide' && only(value, ['kind', 'slide', 'element', 'label']) && short(value.slide)
    && (value.element === undefined || short(value.element)) && short(value.label);
}

function validBody(value: unknown): value is CommentBody {
  return record(value) && only(value, ['text', 'anchor', 'reply']) && short(value.text, 8192) && !!value.text.trim()
    && (value.anchor === undefined || validAnchor(value.anchor))
    && (value.reply === undefined || (value.anchor === undefined && typeof value.reply === 'string' && HEX_ID.test(value.reply)));
}

function validTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000;
}

function validSignature(event: Event, coordinate: string, nonce = false): boolean {
  if (!event || event.kind !== KIND || !validTime(event.created_at) || event.tags?.length !== (nonce ? 2 : 1) || event.tags[0]?.length !== 2 ||
    event.tags[0][0] !== 'd' || event.tags[0][1] !== coordinate) return false;
  if (nonce && (event.tags[1]?.length !== 2 || event.tags[1][0] !== 'nonce' || !/^[0-9a-f]{32}$/.test(event.tags[1][1]))) return false;
  const { id, kind, created_at, pubkey, tags, content, sig } = event;
  return verifyEvent({ id, kind, created_at, pubkey, tags, content, sig });
}

function asMessage(note: Event, body: CommentBody): SharedComment {
  return { ...body, id: note.id, author: note.pubkey, at: note.created_at };
}

/** An independent relay address per message keeps concurrent comments and replies. The real device
 * signs inside the ciphertext. A bearer proves this exact message was made with its role key. */
export function sealComment(room: Room, device: Uint8Array, body: CommentBody, link?: Uint8Array) {
  if (!validBody(body)) throw new Error('Invalid comment');
  const created_at = Math.floor(Date.now() / 1000);
  const note = finalizeEvent({
    kind: KIND, created_at, tags: [['d', room.topic], ['nonce', bytesToHex(randomBytes(16))]], content: JSON.stringify(body),
  }, device);
  const permit = link && finalizeEvent({
    kind: KIND, created_at, tags: [['d', note.id]], content: LABEL,
  }, link);
  const event = finalizeEvent({
    kind: KIND, created_at, tags: [['d', room.topic]], content: nip44.v2.encrypt(JSON.stringify({ note, permit }), room.key),
  }, generateSecretKey());
  return { event, message: asMessage(note, body) };
}

/** Only text operations reach the UI; a valid room key alone conveys no authority to post. */
export function openComment(room: Room, envelope: Event, policy: CommentPolicy): SharedComment | null {
  try {
    if (envelope.content.length > 90_000 || !validSignature(envelope, room.topic)) return null;
    const payload = JSON.parse(nip44.v2.decrypt(envelope.content, room.key));
    if (!record(payload)) return null;
    if ('checkpoint' in payload) {
      const checkpoint = payload.checkpoint as Event;
      if (!only(payload, ['checkpoint']) || !validSignature(checkpoint, room.topic) || !policy.admins?.has(checkpoint.pubkey)) return null;
      const message: unknown = JSON.parse(checkpoint.content);
      if (!record(message)) return null;
      const { id, author, at, ...body } = message;
      return typeof id === 'string' && HEX_ID.test(id) && typeof author === 'string' && HEX_ID.test(author) && validTime(at) && validBody(body)
        ? { id, author, at, ...body } : null;
    }
    if (!only(payload, ['note', 'permit'])) return null;
    const { note, permit } = payload as { note: Event; permit?: Event };
    if (!validSignature(note, room.topic, true) || policy.removed.has(note.pubkey) || policy.grants.has(note.pubkey)) return null;
    if (!policy.writers.has(note.pubkey)) {
      if (!permit || permit.content !== LABEL || !validSignature(permit, note.id)) return null;
      const role = policy.grants.get(permit.pubkey);
      if (role !== 'editor' && role !== 'commenter') return null;
    }
    const body: unknown = JSON.parse(note.content);
    return validBody(body) ? asMessage(note, body) : null;
  } catch { return null; }
}

/** The administrator carries a previously authenticated message into the next epoch. Original
 * identities and reply IDs survive even when a guest's former signing grant is withdrawn. */
export function checkpointComment(room: Room, admin: Uint8Array, message: SharedComment): Event {
  const created_at = Math.floor(Date.now() / 1000);
  const event = { kind: KIND, created_at, tags: [['d', room.topic]] };
  const checkpoint = finalizeEvent({ ...event, content: JSON.stringify(message) }, admin);
  return finalizeEvent({ ...event, content: nip44.v2.encrypt(JSON.stringify({ checkpoint }), room.key) }, generateSecretKey());
}
