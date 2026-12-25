import { DEFAULT_PUBLIC_RELAYS, EARLIER_PUBLIC_RELAY_LISTS, RETIRED_PUBLIC_RELAYS } from '@iris/hashtree-app/defaultRelays';

const normalize = (relay: string): string => relay.trim().replace(/\/+$/, '');
const retiredRelays = new Set(RETIRED_PUBLIC_RELAYS.map(normalize));
const withoutRetired = (relays: readonly string[]): Set<string> => (
  new Set(relays.map(normalize).filter(relay => !retiredRelays.has(relay)))
);
const shippedSets = [DEFAULT_PUBLIC_RELAYS, ...EARLIER_PUBLIC_RELAY_LISTS].map(withoutRetired);

/**
 * Fixed public graph bootstrap is allowed only with the shipped public relay policy.
 * Relays that were shipped once and no longer answer do not count as a custom choice,
 * and neither does a list saved before a default relay was added.
 */
export function allowsPublicGraphBootstrap(relays: readonly string[]): boolean {
  const configured = withoutRetired(relays);
  return configured.size > 0 && shippedSets.some(shipped => (
    configured.size === shipped.size && [...configured].every(relay => shipped.has(relay))
  ));
}

export interface FipsBootstrapOptions {
  websocketSeedUrls?: readonly string[];
  stunServers?: readonly string[];
}

export function getFipsBootstrapOptions(
  relays: readonly string[],
  explicit: FipsBootstrapOptions = {},
): FipsBootstrapOptions {
  const publicDefaultsAllowed = allowsPublicGraphBootstrap(relays);
  return {
    websocketSeedUrls: explicit.websocketSeedUrls ?? (publicDefaultsAllowed ? undefined : []),
    stunServers: explicit.stunServers ?? (publicDefaultsAllowed ? undefined : []),
  };
}
