import { derived, get, type Readable } from 'svelte/store';
import { getPublicKey, type Event } from 'nostr-tools';
import { hexToBytes } from '@noble/hashes/utils.js';
import { nostr } from '../nostr/client';
import { nostrStore } from '../nostr/store';
import { getSecretKey } from '../nostr/auth';
import type { RouteInfo } from '../utils/route';
import { routeStore } from '../stores/route';
import { acceptedShares, type AcceptedShareRecord } from './shareLibrary';
import { ownedShareAtPath } from './sharePeople';
import { activeShareScope } from './shareScope';
import { hadLinkRoom, commentPolicy } from './commentHistory';
import { COMMENT_LINK_LABEL } from './guestLinkProtocol';
import { openGuestRooms } from './guestRooms';
import { documentKind } from '../lib/documentNames';
import { commentRoom, openComment, sealComment, type CommentBody, type SharedComment } from './guestCommentProtocol';
import { publishConfirmedEvent } from '../lib/relayHolds';

function resolveSpace(route: RouteInfo, pubkey: string | null, shares: AcceptedShareRecord[]) {
  if (!route.npub || !pubkey || route.isPermalink || route.treeName !== 'main'
    || !['document', 'sheet', 'slides'].includes(documentKind(route.path.at(-1)) ?? '')) return null;
  const owned = ownedShareAtPath(route.path, route.npub, shares);
  const path = owned?.rest ?? route.path;
  if (path.length !== 1) return null;
  const scope = activeShareScope(owned?.record.share_id ?? route.npub, { pubkey, isLoggedIn: true }, shares);
  if (!scope) return null;
  const standalone = scope.record.root_item ?? scope.record.opened_links?.find(item => item.doc)?.doc ?? scope.record.folder.source_path.split('/').at(-1);
  if (standalone && standalone !== path[0]) return null;
  if (!standalone && !scope.record.folder.access?.grants?.some(grant => grant.display_name === COMMENT_LINK_LABEL)) return null;
  const { folder } = scope.record;
  if (!hadLinkRoom(folder)) return null;
  const ownKey = scope.rooms.length ? null : getSecretKey();
  const current = scope.rooms[0] ?? (ownKey && openGuestRooms(folder, [ownKey], true)[0]);
  if (!current || current.epoch !== scope.epoch) return null;
  const room = commentRoom(folder.share_id, path, current);
  const bearer = scope.editorLink ?? scope.commenterLink;
  return {
    folder, room, place: JSON.stringify([folder.share_id, path, pubkey]),
    author: pubkey, bearer, canPost: scope.canWrite || !!scope.commenterLink,
    policy: commentPolicy(folder),
  };
}
type Space = NonNullable<ReturnType<typeof resolveSpace>>;
const activeDevice = derived(nostrStore, state => state.isLoggedIn ? state.pubkey : null);
export const sharedCommentSpace: Readable<Space | null> = derived([routeStore, activeDevice, acceptedShares], ([route, pubkey, shares], set) => {
  const next = resolveSpace(route, pubkey, shares);
  if (next && previous && next.folder === previous.folder && next.author === previous.author && next.bearer?.key === previous.bearer?.key
    && next.room.topic === previous.room.topic) return;
  if (next?.place !== previous?.place || next?.room.topic !== previous?.room.topic) retry = undefined;
  previous = next;
  set(next);
}, null as Space | null);
let previous: Space | null = null;
const inFlight = new Set<string>();
// A retry after a delayed relay acknowledgment reuses the already queued message and its ID.
let retry: { place: string; topic: string; body: string; post: ReturnType<typeof sealComment> } | undefined;

export function watchSharedComments(space: Space, accept: (message: SharedComment) => void): () => void {
  const stream = nostr.subscribe({ kinds: [30078], '#d': [space.room.topic] }, { closeAfterHistory: false });
  stream.on('event', (event: Event) => {
    if (inFlight.has(event.id) || get(sharedCommentSpace) !== space) return;
    const message = openComment(space.room, event, space.policy);
    if (message) accept(message);
  });
  return () => stream.stop();
}

export async function postSharedComment(space: Space, body: CommentBody): Promise<SharedComment> {
  const key = getSecretKey();
  if (get(sharedCommentSpace) !== space || !key || space.author !== getPublicKey(key) || !space.canPost) {
    throw new Error('You no longer have permission to comment here.');
  }
  const content = JSON.stringify(body);
  const post = retry?.place === space.place && retry.topic === space.room.topic && retry.body === content
    ? retry.post : sealComment(space.room, key, body, space.bearer && hexToBytes(space.bearer.key));
  const { event, message } = post;
  if (!openComment(space.room, event, space.policy)) throw new Error('You no longer have permission to comment here.');
  retry = { place: space.place, topic: space.room.topic, body: content, post };
  inFlight.add(event.id);
  try {
    await publishConfirmedEvent(event);
    if (retry?.post === post) retry = undefined;
    return message;
  } finally { inFlight.delete(event.id); }
}
