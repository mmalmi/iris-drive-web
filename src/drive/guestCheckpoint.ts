import type { Event } from 'nostr-tools';
import { getWorkerAdapter } from '../workerAdapter';
import { getNostrRelayUrls } from '../nostr/client';
import { treeRootRegistry } from '../TreeRootRegistry';
import { driveRootBackfillFilters } from '../lib/driveRootResolverPolicy';
import { withDriveRootLock } from '../lib/driveRootTabs';
import { applyDriveRootEvent, resolveDriveRootProjectionNow } from '../stores/treeRootResolver';
import { activeShareScope } from './shareScope';
import { KIND_DRIVE_ROOT } from './protocolTypes';
import { publishNostrIdentityDriveRootIfAvailable } from './profileDriveRootPublish';

/** Adopt private contributions under the owner's signature before an epoch or write grant changes. */
export async function checkpointGuestDrive(scope: string): Promise<void> {
  const share = activeShareScope(scope);
  const adapter = getWorkerAdapter();
  if (!share?.rooms.length || !adapter?.queryEvents) throw new Error('Cannot read the latest linked edits');
  const key = scope + '/main';
  // Keep the opaque room selector out of the public folder query.
  const filters = [
    [{ kinds: [KIND_DRIVE_ROOT], '#d': share.rooms.map(room => room.topic) }],
    driveRootBackfillFilters(scope, 'main', new Set(share.directWriters)),
  ];
  const relays = getNostrRelayUrls();
  const snapshots = await Promise.all(filters.map(group => Promise.allSettled(relays.map(relay => adapter.queryEvents!(group, {
    relays: [relay], cache: 'network-only', localEcho: false, isolated: true, sources: [], deadline: Date.now() + 7000,
  })))));
  for (const reports of snapshots) {
    if (!reports.some(report => report.status === 'fulfilled' && report.value.complete)) {
      throw new Error('Waiting for the latest linked edits. Try again when connected.');
    }
    for (const report of reports) {
      if (report.status !== 'fulfilled') continue;
      for (const event of report.value.events) applyDriveRootEvent(key, scope, 'main', event as Event, { rebuild: false });
    }
  }
  await withDriveRootLock(scope, 'main', async () => {
    if (!await resolveDriveRootProjectionNow(key)) throw new Error('Could not retain the current folder');
    const root = treeRootRegistry.get(scope, 'main');
    if (!root?.key || !await publishNostrIdentityDriveRootIfAvailable('main', { hash: root.hash, key: root.key }, { rootScopeId: scope, confirmStored: true })) {
      throw new Error('Could not save the latest linked edits');
    }
  });
  if (activeShareScope(scope)?.record.folder.access?.updated_at !== share.record.folder.access?.updated_at) {
    throw new Error('Sharing permissions changed. Try again.');
  }
}
