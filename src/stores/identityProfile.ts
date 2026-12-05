import { fallbackIdentityName } from '@iris/svelte-ui/profile';
import {
  representativeProfileAuthors,
  selectLatestRepresentativeProfileEvent,
  type NostrMetadataEventLike,
} from '@iris/identity';

import type { Event as NostrToolsEvent } from 'nostr-tools';
import { verifyEvent } from 'nostr-pubsub/verify';
import { writable, type Readable } from 'svelte/store';
import {
  KIND_NOSTR_IDENTITY_ROSTER_OP,
  parseNostrIdentityRosterOpEvent,
  projectNostrIdentityRoster,
  type SignedNostrIdentityRosterOp,
} from '../drive/protocol';
import { nostr } from '../nostr/client';
import { queryConfiguredRelaysDirectly } from '../nostr/directQuery';
import { waitForWorkerAdapter } from '../lib/workerInit';
import { getStoredNostrIdentitySessionForAccount } from '../nostr/auth';
import { getProfileName, type Profile } from './profile';

export interface IdentityProfileNameState {
  name: string;
  fallbackName: string;
  representativePubkey?: string;
  loading: boolean;
}

const nameStores = new Map<string, Readable<IdentityProfileNameState>>();
const HEX_IDENTIFIER_RE = /^[0-9a-f]{64}$/i;
const SHORT_HEX_IDENTIFIER_RE = /^[0-9a-f]{6,}\.{3}[0-9a-f]{4,}$/i;
const UUID_IDENTIFIER_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOSTR_IDENTIFIER_RE = /^n(pub|profile)1[02-9ac-hj-np-z]+$/i;

export function createIdentityProfileNameStore(
  profileId: string | undefined,
  appKeyPubkey: string,
): Readable<IdentityProfileNameState> {
  const key = `${profileId ?? ''}:${appKeyPubkey}`;
  const existing = nameStores.get(key);
  if (existing) return existing;

  const fallbackName = fallbackIdentityName(profileId || appKeyPubkey);
  const store = writable<IdentityProfileNameState>({
    name: fallbackName,
    fallbackName,
    loading: true,
  });

  void resolveIdentityProfileName(profileId, appKeyPubkey, fallbackName, store);

  nameStores.set(key, { subscribe: store.subscribe });
  return nameStores.get(key)!;
}

async function resolveIdentityProfileName(
  profileId: string | undefined,
  appKeyPubkey: string,
  fallbackName: string,
  store: ReturnType<typeof writable<IdentityProfileNameState>>,
): Promise<void> {
  const projection = await identityProjectionForAccount(profileId, appKeyPubkey);
  const authors = projection ? representativeProfileAuthors(projection) : [];
  if (authors.length === 0 || !projection) {
    store.set({ name: fallbackName, fallbackName, loading: false });
    return;
  }
  await fetchIdentityProfileName(authors, projection, fallbackName, store);
}

async function identityProjectionForAccount(
  profileId: string | undefined,
  appKeyPubkey: string,
): Promise<NonNullable<ReturnType<typeof projectNostrIdentityRoster>> | null> {
  const session = getStoredNostrIdentitySessionForAccount(appKeyPubkey);
  if (session && (!profileId || session.profileId === profileId)) {
    return projectNostrIdentityRoster(session.profileId, session.rosterOps);
  }
  if (!profileId) return null;
  const rosterOps = await fetchIdentityRosterOps(profileId);
  if (rosterOps.length === 0) return null;
  const projection = projectNostrIdentityRoster(profileId, rosterOps);
  return projection.active_facets[appKeyPubkey] ? projection : null;
}

async function fetchIdentityRosterOps(
  profileId: string,
  timeoutMs = 5000,
): Promise<SignedNostrIdentityRosterOp[]> {
  await ensureIdentityProfileRelays();
  const byId = new Map<string, SignedNostrIdentityRosterOp>();

  await new Promise<void>((resolve) => {
    let resolved = false;
    const finish = () => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      sub.stop();
      resolve();
    };
    const sub = nostr.subscribe(
      { kinds: [KIND_NOSTR_IDENTITY_ROSTER_OP], '#i': [profileId], limit: 500 },
      { closeAfterHistory: true },
    );
    const timer = setTimeout(finish, timeoutMs);

    sub.on('event', (event) => {
      try {
        const raw = event as NostrToolsEvent;
        if (!verifyEvent(raw)) {
          console.warn('[identityProfile] Ignoring roster event with invalid signature');
          return;
        }
        const signed = parseNostrIdentityRosterOpEvent(raw);
        if (signed.content.profile_id === profileId) {
          byId.set(signed.op_id, signed);
        }
      } catch (error) {
        console.warn('[identityProfile] Ignoring invalid roster event:', error);
      }
    });
    sub.on('history', finish);
  });

  return Array.from(byId.values())
    .sort((left, right) => left.content.created_at - right.content.created_at || left.op_id.localeCompare(right.op_id));
}

/** Once a name has arrived, other relays get this long to send a newer copy. */
const IDENTITY_NAME_SETTLE_MS = 1500;
/** A name nobody sent is given up after this long. */
const IDENTITY_NAME_LISTEN_MAX_MS = 20000;
/** How long the worker gets to answer before the relays are asked directly too. */
const IDENTITY_NAME_DIRECT_AFTER_MS = 1500;
const IDENTITY_NAME_DIRECT_MS = 6000;

/**
 * Listens until a name arrives rather than until the relays report the end of
 * what they have: while the worker is busy an answer can reach the page long
 * after that, and this store is kept for the whole visit, so a lookup closed at
 * that point would leave the placeholder name up until a reload.
 */
async function fetchIdentityProfileName(
  authors: string[],
  projection: NonNullable<ReturnType<typeof projectNostrIdentityRoster>>,
  fallbackName: string,
  store: ReturnType<typeof writable<IdentityProfileNameState>>,
): Promise<void> {
  await ensureIdentityProfileRelays();

  const events: NostrMetadataEventLike[] = [];
  await new Promise<void>((resolve) => {
    let resolved = false;
    let historySeen = false;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let stopDirect: (() => void) | null = null;
    const finish = () => {
      if (resolved) return;
      resolved = true;
      clearTimeout(giveUpTimer);
      clearTimeout(directTimer);
      if (settleTimer) clearTimeout(settleTimer);
      sub.stop();
      stopDirect?.();
      resolve();
    };
    const sub = nostr.subscribe({ kinds: [0], authors, limit: Math.max(20, authors.length) });
    const giveUpTimer = setTimeout(finish, IDENTITY_NAME_LISTEN_MAX_MS);

    const handleProfileEvent = (raw: NostrToolsEvent) => {
      if (resolved) return;
      events.push({
        kind: raw.kind,
        pubkey: raw.pubkey,
        created_at: raw.created_at,
        content: raw.content,
      });
      store.set(identityNameFromEvents(projection, events, fallbackName, !historySeen));
      settleTimer ??= setTimeout(finish, IDENTITY_NAME_SETTLE_MS);
    };

    sub.on('event', (event) => {
      const raw = event as NostrToolsEvent;
      if (!verifyEvent(raw)) {
        console.warn('[identityProfile] Ignoring profile event with invalid signature');
        return;
      }
      handleProfileEvent(raw);
    });
    sub.on('history', () => {
      historySeen = true;
      if (!resolved) store.set(identityNameFromEvents(projection, events, fallbackName, false));
    });

    const directTimer = setTimeout(() => {
      if (resolved || events.length > 0) return;
      stopDirect = queryConfiguredRelaysDirectly([{ kinds: [0], authors }], handleProfileEvent, IDENTITY_NAME_DIRECT_MS);
    }, IDENTITY_NAME_DIRECT_AFTER_MS);
  });

  store.set(identityNameFromEvents(projection, events, fallbackName, false));
}

function identityNameFromEvents(
  projection: NonNullable<ReturnType<typeof projectNostrIdentityRoster>>,
  events: NostrMetadataEventLike[],
  fallbackName: string,
  loading = true,
): IdentityProfileNameState {
  const representative = selectLatestRepresentativeProfileEvent(projection, events);
  const profileName = representative
    ? getProfileName(representative.profile as unknown as Profile, representative.pubkey)
    : undefined;
  const name = displayNameOrFallback(profileName, fallbackName);
  return {
    name,
    fallbackName,
    representativePubkey: representative?.pubkey,
    loading,
  };
}

function displayNameOrFallback(name: string | undefined, fallbackName: string): string {
  const candidate = name?.trim();
  if (!candidate || isMachineIdentifier(candidate)) return fallbackName;
  return candidate;
}

function isMachineIdentifier(value: string): boolean {
  return HEX_IDENTIFIER_RE.test(value)
    || SHORT_HEX_IDENTIFIER_RE.test(value)
    || UUID_IDENTIFIER_RE.test(value)
    || NOSTR_IDENTIFIER_RE.test(value);
}

function ensureIdentityProfileRelays(): Promise<void> {
  return waitForWorkerAdapter(3000).then(() => undefined);
}
