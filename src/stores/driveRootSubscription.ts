import type { Event } from 'nostr-tools';
import { getCurrentNostrIdentitySession, getSecretKey, nostr } from '../nostr';
import { driveRootDTag, KIND_DRIVE_ROOT } from '../drive/protocol';
import { acceptedShares } from '../drive/shareLibrary';
import { activeShareScope } from '../drive/shareScope';
import { publishGuestHead } from '../drive/guestRooms';

/** Relay requests for the opaque room and public Drive addresses must be separate. */
export function subscribeToDriveAddresses(scope: string, driveId: string, receive: (event: Event) => void) {
  const listen = (addresses: string[]) => {
    const sub = nostr.subscribe({ kinds: [KIND_DRIVE_ROOT], '#d': addresses }, { closeAfterHistory: false });
    sub.on('event', receive);
    return () => sub.stop();
  };
  const shared = driveId === 'main' && scope !== getCurrentNostrIdentitySession()?.profileId;
  let publicSub: (() => void) | undefined;
  let privateSub: (() => void) | undefined;
  let lastTopics = '';
  let announced = '';
  function refresh(reconnect = false) {
    if (!publicSub || reconnect) {
      publicSub?.();
      publicSub = listen([driveRootDTag(scope, driveId), scope]);
    }
    if (!shared) return;
    const share = activeShareScope(scope);
    const topics = share?.rooms.map(room => room.topic) ?? [];
    const key = topics.join('/');
    if (lastTopics !== key || reconnect) {
      privateSub?.();
      privateSub = topics.length ? listen(topics) : undefined;
      lastTopics = key;
    }
    const current = share?.rooms.find(room => room.epoch === share.epoch);
    if (!current || !share?.editorLink || announced === current.topic
      || share.directWriters.includes(getCurrentNostrIdentitySession()?.appKeyPubkey ?? '')) return;
    const device = getSecretKey();
    if (device) {
      announced = current.topic;
      void publishGuestHead(scope, current, share.editorLink, device).catch(() => {
        if (announced === current.topic) announced = '';
      });
    }
  }
  refresh();
  const stopShares = shared ? acceptedShares.subscribe(() => refresh()) : undefined;
  return { refresh, stop() { stopShares?.(); privateSub?.(); publicSub?.(); } };
}
