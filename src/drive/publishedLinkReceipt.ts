import { computeKeyId, fromHex, toHex, type CID } from '@hashtree/core';
import { HASHTREE_ROOT_KIND } from '@hashtree/nostr';
import { matchFilter, verifyEvent } from 'nostr-tools';
import { whenRelaysHold } from '../lib/relayHolds';
import { isTreeLinkKey } from '../lib/treeLinkKey';

/** Before exposing the URL, check that a relay can serve the root for this exact link. */
export async function confirmPublishedLink(publisher: string, tree: string, key: string, cid: CID): Promise<void> {
  if (!isTreeLinkKey(key)) throw new Error('The link key is unavailable');
  const keyId = toHex(await computeKeyId(fromHex(key)));
  const hash = toHex(cid.hash);
  const filter = { kinds: [HASHTREE_ROOT_KIND], authors: [publisher], '#d': [tree] };
  await new Promise<void>((resolve, reject) => {
    const stop = whenRelaysHold(filter, event =>
      matchFilter(filter, event) && verifyEvent(event)
      && event.tags.some(([tag, value]) => tag === 'hash' && value === hash)
      && event.tags.some(([tag, value]) => tag === 'keyId' && value === keyId),
    () => {
      clearTimeout(timeout);
      resolve();
    });
    const timeout = setTimeout(() => {
      stop();
      reject(new Error('The link has not reached a relay yet. Try again when connected.'));
    }, 15_000);
  });
}
