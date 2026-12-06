import type { Event } from 'nostr-tools';
import { getWorkerAdapter } from '../workerAdapter';
import { getNostrRelayUrls } from '../nostr/client';
import { startBackoffPoll } from '../lib/backoffPoll';
import { editFilter, readPolicy, type EditRoom } from './documentEditLink';

export { publishConfirmedEvent as publishDocumentEditEvent } from '../lib/relayHolds';

/** Read the grant and all of its owner's restrictions from the same relay.
 * An unrelated source that is offline cannot prevent an available relay from answering. */
export function readDocumentEditPermissions(room: EditRoom, readKey: string, receive: (events: Event[]) => void): () => void {
  const controller = new AbortController();
  let pending = false;
  const poll = startBackoffPoll(() => {
    const adapter = getWorkerAdapter();
    if (pending || !navigator.onLine || !adapter?.queryEvents) return;
    pending = true;
    const filter = editFilter(room, 'policy');
    const requests = getNostrRelayUrls().map(async relay => {
      const report = await adapter.queryEvents!([filter], {
        cache: 'network-only', localEcho: false, isolated: true, relays: [relay], sources: [],
        signal: controller.signal, deadline: Date.now() + 5000,
      });
      const events = report.events as Event[];
      return { complete: report.complete && events.some(event => readPolicy(room, readKey, event)), events };
    });
    void Promise.allSettled(requests).then(results => {
      pending = false;
      if (controller.signal.aborted) return;
      const answers = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
      if (answers.some(answer => answer.complete)) {
        // Apply restrictions seen on any available relay before allowing queued edits to leave.
        receive(answers.flatMap(answer => answer.events));
        poll.stop();
      }
    });
  }, { minMs: 2000, maxMs: 30_000 });
  poll.now();
  return () => { controller.abort(); poll.stop(); };
}
