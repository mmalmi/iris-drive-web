import { describe, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey, type Event, type Filter } from 'nostr-tools';
import { createSharedFolder, setGuestLinkGrant } from '../src/drive/shareAdmin';
import { openGuestRooms } from '../src/drive/guestRooms';
import { commentRoom, openComment, sealComment } from '../src/drive/guestCommentProtocol';
import { checkpointSharedComments, commentPolicy } from '../src/drive/commentHistory';
import type { AcceptedShareRecord } from '../src/drive/shareLibrary';

const network = vi.hoisted(() => ({ events: [] as Event[], complete: true }));
vi.mock('../src/nostr/client', () => ({ getNostrRelayUrls: () => ['wss://relay.invalid'] }));
vi.mock('../src/workerAdapter', () => ({ getWorkerAdapter: () => ({
  queryEvents: async ([filter]: [Filter]) => ({ complete: network.complete,
    events: network.events.filter(e => e.tags.some(tag => tag[0] === 'd' && filter['#d']?.includes(tag[1]))) }),
}) }));
vi.mock('../src/lib/relayHolds', () => ({ publishConfirmedEvent: async (event: Event) => { network.events.push(event); } }));

describe('office comment history on rotating a link', () => {
  it('carries real messages and replies past final revocation and later reissue, excluding forgeries', async () => {
    const admin = generateSecretKey(), commenter = generateSecretKey(), reader = generateSecretKey(), device = generateSecretKey();
    const profileId = crypto.randomUUID();
    const name = 'Roses.irissheet';
    const initial = createSharedFolder({ signerSecretKey: admin, ownerProfileId: profileId, ownerDevices: [], sourcePath: name, displayName: 'Roses', createdAt: 1 });
    const shared = setGuestLinkGrant(initial, admin, getPublicKey(commenter), 'commenter', 2);
    const stopped = setGuestLinkGrant(shared, admin, getPublicKey(commenter), null, 3);
    const reissued = setGuestLinkGrant(stopped, admin, getPublicKey(reader), 'reader', 4);
    const record = (folder: typeof shared): AcceptedShareRecord => ({ share_id: folder.share_id, local_profile_id: profileId, accepted_at: 1, invite_payload: '', root_item: name, shortcuts: [], folder });
    const room = commentRoom(shared.share_id, [name], openGuestRooms(shared, [commenter])[0]);
    const original = sealComment(room, device, { text: 'Plant roses' }, commenter);
    const reply = sealComment(room, admin, { text: 'On Friday', reply: original.message.id });
    const forged = sealComment(room, device, { text: 'Forged' }, generateSecretKey());
    network.events = [original.event, reply.event, forged.event, original.event];
    network.complete = false;
    await expect(checkpointSharedComments(record(shared), stopped, admin)).rejects.toThrow('Waiting');
    expect(network.events).toHaveLength(4);
    network.complete = true;
    await checkpointSharedComments(record(shared), stopped, admin);
    expect(network.events).toHaveLength(6);
    network.events.push(sealComment(room, device, { text: 'After revocation' }, commenter).event);
    await checkpointSharedComments(record(stopped), reissued, admin);
    const reopened = commentRoom(shared.share_id, [name], openGuestRooms(reissued, [reader])[0]);
    const received = network.events.map(event => openComment(reopened, event, commentPolicy(reissued))).filter(Boolean);
    expect(received).toEqual([original.message, reply.message]);
    const newEpoch = Math.max(...Object.keys(reissued.access!.key_epochs!).map(Number));
    expect(openGuestRooms(reissued, [commenter]).some(item => item.epoch === newEpoch)).toBe(false);
  });
});
