/**
 * Real `nostr-social-graph` backing for `NativeBackendAdapter` (when the web
 * UI runs against a local native htree server instead of the Web Worker).
 */
import { SocialGraph, type NostrEvent as GraphNostrEvent } from 'nostr-social-graph';
import graphBootstrapUrl from 'nostr-social-graph/data/socialGraph.bin?url';
import type { NostrRuntime, RuntimeSubscription } from 'nostr-pubsub';

const DEFAULT_BOOTSTRAP_PUBKEY = '4523be58d395b1b196a9b8c82b038b6895cb02b683d0c253a955068dba1facd0';
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const MAX_FOLLOW_SUB_AUTHORS = 64;

function normalizePubkey(pubkey: string | undefined | null): string | null {
  if (!pubkey) return null;
  const trimmed = pubkey.trim().toLowerCase();
  return HEX_64_RE.test(trimmed) ? trimmed : null;
}

export class NativeSocialGraph {
  private graph: SocialGraph;
  private version = 0;
  private bootstrapPromise: Promise<void> | null = null;
  private contactSub: RuntimeSubscription | null = null;
  private subscribedAuthorsKey = '';
  private closed = false;

  constructor(
    initialRoot: string | undefined,
    private readonly runtime: NostrRuntime | null,
    private readonly onVersion: (version: number) => void,
    private readonly loadBootstrapBytes: () => Promise<Uint8Array | null> = fetchBootstrapGraphBytes,
  ) {
    this.graph = new SocialGraph(normalizePubkey(initialRoot) ?? DEFAULT_BOOTSTRAP_PUBKEY);
  }

  async init(rootPubkey?: string): Promise<{ version: number; size: number }> {
    const root = normalizePubkey(rootPubkey);
    if (root) {
      await this.graph.setRoot(root);
    }
    await this.ensureBootstrapLoaded();
    this.subscribeForCurrentRoot();
    return { version: this.version, size: this.graph.size().users };
  }

  async setRoot(pubkey: string): Promise<void> {
    const normalized = normalizePubkey(pubkey);
    if (!normalized) return;
    await this.ensureBootstrapLoaded();
    if (this.graph.getRoot() !== normalized) {
      await this.graph.setRoot(normalized);
      this.bumpVersion();
    }
    this.subscribeForCurrentRoot();
  }

  handleEvents(events: GraphNostrEvent[]): boolean {
    let changed = false;
    for (const event of events) {
      try {
        if (this.graph.handleEvent(event, true)) {
          changed = true;
        }
      } catch {
        // Ignore malformed or out-of-scope events.
      }
    }
    if (changed) {
      this.bumpVersion();
      this.subscribeForCurrentRoot();
    }
    return changed;
  }

  async getFollowDistance(pubkey: string): Promise<number> {
    await this.ensureBootstrapLoaded();
    const normalized = normalizePubkey(pubkey);
    if (!normalized) return 1000;
    return this.graph.getFollowDistance(normalized);
  }

  async getFollows(pubkey: string): Promise<string[]> {
    await this.ensureBootstrapLoaded();
    const normalized = normalizePubkey(pubkey);
    if (!normalized) return [];
    const existing = Array.from(this.graph.getFollowedByUser(normalized));
    if (existing.length === 0) {
      this.subscribeAuthors([normalized]);
    }
    return existing;
  }

  async getFollowedByFriends(pubkey: string): Promise<string[]> {
    await this.ensureBootstrapLoaded();
    const normalized = normalizePubkey(pubkey);
    if (!normalized) return [];
    return Array.from(this.graph.followedByFriends(normalized));
  }

  async getSize(): Promise<number> {
    await this.ensureBootstrapLoaded();
    return this.graph.size().users;
  }

  async getUsersByDistance(distance: number): Promise<string[]> {
    await this.ensureBootstrapLoaded();
    return Array.from(this.graph.getUsersByFollowDistance(distance));
  }

  close(): void {
    this.closed = true;
    this.contactSub?.close();
    this.contactSub = null;
    this.subscribedAuthorsKey = '';
  }

  private bumpVersion(): void {
    this.version += 1;
    this.onVersion(this.version);
  }

  private ensureBootstrapLoaded(): Promise<void> {
    if (this.bootstrapPromise) return this.bootstrapPromise;
    this.bootstrapPromise = (async () => {
      try {
        const bytes = await this.loadBootstrapBytes();
        if (!bytes || bytes.byteLength === 0 || this.closed) return;
        const root = this.graph.getRoot();
        const loaded = await SocialGraph.fromBinary(root, bytes);
        if (this.closed) return;
        if (this.graph.size().follows > 0 || this.graph.size().mutes > 0) {
          await loaded.merge(this.graph);
        }
        if (loaded.getRoot() !== this.graph.getRoot()) {
          await loaded.setRoot(this.graph.getRoot());
        }
        this.graph = loaded;
        this.bumpVersion();
      } catch {
        // Bootstrap snapshot is optional (e.g. offline/tests).
      }
    })();
    return this.bootstrapPromise;
  }

  private subscribeForCurrentRoot(): void {
    const root = this.graph.getRoot();
    if (!root || !HEX_64_RE.test(root)) return;
    const follows = Array.from(this.graph.getFollowedByUser(root)).slice(0, MAX_FOLLOW_SUB_AUTHORS);
    this.subscribeAuthors([root, ...follows]);
  }

  private subscribeAuthors(authors: string[]): void {
    if (this.closed || !this.runtime || authors.length === 0) return;
    const unique = Array.from(new Set(authors.filter((pk) => HEX_64_RE.test(pk)))).sort();
    const key = unique.join(',');
    if (!key || key === this.subscribedAuthorsKey) return;
    this.subscribedAuthorsKey = key;
    this.contactSub?.close();
    this.contactSub = this.runtime.subscribe(
      [{ kinds: [3, 10000], authors: unique }],
      {
        onEvent: (event) => {
          this.handleEvents([event as unknown as GraphNostrEvent]);
        },
      },
    );
  }
}

async function fetchBootstrapGraphBytes(): Promise<Uint8Array | null> {
  if (typeof fetch !== 'function' || !graphBootstrapUrl) return null;
  const response = await fetch(graphBootstrapUrl);
  if (!response.ok) return null;
  return new Uint8Array(await response.arrayBuffer());
}
