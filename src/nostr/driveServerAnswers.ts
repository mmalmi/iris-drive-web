/**
 * Asks the message servers and counts who answered, so that "nobody has it"
 * is never confused with "nobody could be asked".
 */
import type { Event as NostrToolsEvent, Filter } from 'nostr-tools';
import { verifyEvent } from 'nostr-pubsub/verify';
import { getWorkerAdapter, waitForWorkerAdapter } from '../lib/workerInit';
import { getNostrRelayUrls } from './client';

/** Shown instead of "not found" when too few servers answered to know. */
export const DRIVE_UNREACHABLE_MESSAGE =
  'Could not reach Drive to look for your files. Check your connection and try again.';

export interface DriveServerAnswers {
  /** Only events with a valid signature. */
  events: NostrToolsEvent[];
  /** More than half of the servers sent everything they hold (EOSE) in time. */
  mostAnswered: boolean;
}

/** One server that is down keeps nobody out, but a few empty answers prove nothing. */
export function mostServersAnswered(sources: readonly { complete: boolean }[], asked: number): boolean {
  return sources.filter((source) => source.complete).length * 2 > asked;
}

export async function askDriveServers(filters: Filter[], timeoutMs: number): Promise<DriveServerAnswers> {
  const deadline = Date.now() + timeoutMs;
  const adapter = getWorkerAdapter() ?? await waitForWorkerAdapter(timeoutMs).catch(() => null);
  if (!adapter?.queryEvents) return { events: [], mostAnswered: false };
  const relays = getNostrRelayUrls();
  const report = await adapter.queryEvents(filters, {
    cache: 'network-only', localEcho: false, relays, sources: [], deadline,
  });
  return {
    events: (report.events as NostrToolsEvent[]).filter((event) => verifyEvent(event)),
    mostAnswered: mostServersAnswered(report.sources, relays.length),
  };
}
