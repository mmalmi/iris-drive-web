import graphBootstrapUrl from 'nostr-social-graph/data/socialGraph.bin?url';
import graphBootstrapReceipt from 'nostr-social-graph/data/socialGraph.json';
import type { MobileGraphReceipt } from 'nostr-social-graph/mobileGraphSnapshot';
import { serveNostrSource } from '@hashtree/worker/nostr-source-port';
import type { RuntimeSource } from 'nostr-pubsub';
import type { HistoryStatus } from '@iris/hashtree-app/nostr';
/**
 * Worker Adapter
 *
 * Main thread adapter for communicating with the hashtree worker.
 * Provides a Promise-based API wrapping postMessage communication.
 * Handles worker crash recovery with exponential backoff.
 */

import type {
  WorkerRequest,
  WorkerResponse,
  WorkerConfig as HashtreeWorkerConfig,
  WorkerNostrFilter,
  WorkerSignedEvent as SignedEvent,
  WorkerUnsignedEvent as UnsignedEvent,
  WorkerBlossomBandwidthStats as BlossomBandwidthStats,
  WorkerBlossomServerStatus as BlossomServerStatus,
  WorkerBlossomUploadProgress as BlossomUploadProgress,
} from '@hashtree/core';
import { generateRequestId } from '@hashtree/core';
import { getErrorMessage } from './utils/errorMessage';
import { allowsPublicGraphBootstrap } from './lib/graphBootstrapPolicy';
import { setVisibleInterval } from './lib/visibleInterval';

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeoutId?: ReturnType<typeof setTimeout>;
};

export type SubscriptionCallback = (event: SignedEvent) => void;
export type EoseCallback = (status?: HistoryStatus) => void;
export type WorkerAdapterConfig = HashtreeWorkerConfig & {
  discoverOwnBlossomServers?: boolean;
  discoverAuthorBlossomServers?: boolean;
  allowLoopbackAuthorBlossomServers?: boolean;
};
export type ExtendedWorkerRequest = WorkerRequest | (Record<string, unknown> & {
  type: string;
  id?: string;
});
export interface WorkerP2PProvider {
  fetch(hashHex: string, peerId?: string, htl?: number, signal?: AbortSignal): Promise<Uint8Array | null>;
  listPeerIds?: () => string[] | Promise<string[]>;
  aggregateRouting?: boolean;
}

// Worker constructor type - can be a URL object, URL string, or a Worker constructor from Vite
export type WorkerConstructor = URL | string | (new () => Worker);

export class WorkerAdapterCore {
  protected worker: Worker | null = null;
  protected workerFactory: WorkerConstructor;
  protected config: WorkerAdapterConfig & { graphBootstrap: boolean; graphBootstrapFallback: { url: string; receipt: MobileGraphReceipt } };
  protected ready = false;
  protected readyPromise: Promise<void> | null = null;
  protected readyResolve: (() => void) | null = null;
  protected initRequestId: string | null = null;
  protected initTimeoutId: ReturnType<typeof setTimeout> | null = null;
  protected restartTimer: ReturnType<typeof setTimeout> | null = null;
  protected closed = false;
  protected restartAttempts = 0;
  private recovering = false;
  private onlineListener: (() => void) | null = null;
  protected maxRestartAttempts = 10;

  // Heartbeat monitoring - detects unresponsive workers (infinite loops, deadlocks)
  protected stopHeartbeatTimer: (() => void) | null = null;
  protected unansweredPings = 0;
  protected readonly HEARTBEAT_INTERVAL_MS = 5000;  // Send ping every 5s while the page is shown
  protected readonly HEARTBEAT_MISSED_LIMIT = 3;  // 3 missed beats = unresponsive
  protected readonly INIT_TIMEOUT_MS = 30000;
  protected readonly DEFAULT_REQUEST_TIMEOUT_MS = 120000;
  protected readonly BLOSSOM_PUSH_REQUEST_TIMEOUT_MS = 600000;

  // Pending requests waiting for responses
  protected pendingRequests = new Map<string, PendingRequest>();

  // Nostr subscription callbacks
  protected subscriptions = new Map<string, { filters: WorkerNostrFilter[]; callback?: SubscriptionCallback; eose?: EoseCallback }>();
  protected globalEventCallback: ((event: SignedEvent) => void) | null = null;

  // Stream callbacks (for readFileStream)
  protected streamCallbacks = new Map<string, (chunk: Uint8Array, done: boolean) => void>();

  // SocialGraph version callback
  protected socialGraphVersionCallback: ((version: number) => void) | null = null;

  // Blossom upload progress & discovery callbacks
  protected blossomProgressCallback: ((progress: BlossomUploadProgress) => void) | null = null;
  protected blossomBandwidthCallback: ((stats: BlossomBandwidthStats) => void) | null = null;
  protected ownBlossomServersCallbacks = new Set<(servers: string[]) => void>();
  protected lastOwnBlossomServers: string[] = [];
  protected hasOwnBlossomServers = false;
  protected blossomReadErrorCallbacks = new Set<(server: string, error: string) => void>();
  protected blossomUploadErrorCallbacks = new Set<(hash: string, error: string) => void>();

  // Background Blossom push progress callback (for automatic pushes)
  protected blossomPushProgressCallback: ((treeName: string, current: number, total: number) => void) | null = null;
  protected blossomPushCompleteCallbacks = new Set<(
    treeName: string,
    pushed: number,
    skipped: number,
    failed: number,
    servers?: BlossomServerStatus[],
  ) => void>();

  // Backup progress (worker → main thread notifications)
  protected driveBackupProgressCallbacks = new Set<(target: string, done: number, total: number) => void>();

  // Tree root update callbacks (worker → main thread notifications)
  protected treeRootUpdateCallbacks = new Set<(npub: string, treeName: string, hash: Uint8Array, updatedAt: number, options: { key?: Uint8Array; visibility: string; labels?: string[]; encryptedKey?: string; keyId?: string; selfEncryptedKey?: string; selfEncryptedLinkKey?: string }) => void>();

  // Message queue for messages sent before worker is ready
  protected messageQueue: ExtendedWorkerRequest[] = [];

  // FIPS-backed P2P provider owned by the main thread.
  protected p2pProvider: WorkerP2PProvider | null = null;
  protected activeP2PFetches = new Map<string, AbortController>();
  protected nostrSource: RuntimeSource | null = null;
  protected sourceBridge: (() => void) | null = null;
  private sourceRevision = 0;

  /**
   * Create a WorkerAdapter
   * @param workerFactory - Either a URL string or a Worker constructor from Vite's `?worker` import
   * @param config - Worker configuration
   */
  constructor(workerFactory: WorkerConstructor, config: WorkerAdapterConfig) {
    this.workerFactory = workerFactory;
    this.config = {
      ...config,
      graphBootstrap: allowsPublicGraphBootstrap(config.relays),
      graphBootstrapFallback: {
        url: new URL(graphBootstrapUrl, globalThis.location?.href ?? import.meta.url).href,
        receipt: graphBootstrapReceipt as MobileGraphReceipt,
      },
    };
  }

  /**
   * Initialize the worker and wait for it to be ready
   */
  async init(): Promise<void> {
    if (this.closed) throw new Error('Worker closed');
    if (this.ready) return;
    if (this.readyPromise) return this.readyPromise;

    this.ensureOnlineRecoveryListener();
    this.readyPromise = new Promise((resolve) => {
      this.readyResolve = resolve;
    });

    this.spawnWorker();

    return this.readyPromise;
  }

  /**
   * Restart a failed or backed-off worker immediately (e.g. after returning online).
   */
  recover(): void {
    if (this.closed) return;
    if (this.ready && this.worker) return;
    this.restartAttempts = 0;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (!this.worker) {
      this.spawnWorker();
    }
  }

  protected ensureOnlineRecoveryListener(): void {
    if (this.onlineListener || typeof globalThis.addEventListener !== 'function') return;
    this.onlineListener = () => {
      if (!this.ready && !this.closed) {
        this.recover();
      }
    };
    globalThis.addEventListener('online', this.onlineListener);
  }

  protected clearInitTimeout(): void {
    if (this.initTimeoutId) {
      clearTimeout(this.initTimeoutId);
      this.initTimeoutId = null;
    }
  }

  protected cleanupRecovery(): void {
    this.closed = true;
    this.cancelAllP2PFetches(new Error('Worker closed'));
    this.clearInitTimeout();
    this.initRequestId = null;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.onlineListener && typeof globalThis.removeEventListener === 'function') {
      globalThis.removeEventListener('online', this.onlineListener);
    }
    this.onlineListener = null;
    this.readyResolve = null;
    this.readyPromise = null;
  }

  protected spawnWorker() {
    if (this.closed) return;
    this.clearInitTimeout();
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    try {
      if (this.workerFactory instanceof URL) {
        // URL object - recommended approach
        this.worker = new Worker(this.workerFactory, { type: 'module' });
      } else if (typeof this.workerFactory === 'string') {
        // URL string
        this.worker = new Worker(this.workerFactory, { type: 'module' });
      } else {
        // Vite worker constructor from ?worker import
        this.worker = new this.workerFactory();
      }
      this.setupMessageHandler();
      this.setupErrorHandler();

      const initId = generateRequestId();
      this.initRequestId = initId;
      this.initTimeoutId = setTimeout(() => {
        this.initTimeoutId = null;
        if (!this.ready && !this.closed && this.initRequestId === initId) {
          console.error('[WorkerAdapter] Worker init timed out, restarting...');
          void this.handleWorkerCrash();
        }
      }, this.INIT_TIMEOUT_MS);

      // Send init message
      const p2pState = this.getP2PProviderState();
      this.worker.postMessage({
        type: 'init',
        id: initId,
        config: this.config,
        p2pProviderEnabled: p2pState.enabled,
        p2pPeerListSupported: p2pState.peerListSupported,
        p2pAggregateRouting: p2pState.aggregateRouting,
      } as ExtendedWorkerRequest);
    } catch (error) {
      console.error('[WorkerAdapter] Failed to start worker:', error);
      void this.handleWorkerCrash();
    }
  }

  protected setupMessageHandler() {
    const worker = this.worker;
    if (!worker) return;

    worker.onmessage = async (e: MessageEvent<WorkerResponse>) => {
      if (this.worker !== worker || this.closed) return;
      // The worker package emits a few deployed message variants that lag behind
      // its exported protocol union, so the adapter validates by switch cases.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const msg: any = e.data;

      switch (msg.type) {
        case 'ready':
          this.clearInitTimeout();
          this.initRequestId = null;
          this.ready = true;
          this.restartAttempts = 0;
          this.flushMessageQueue();
          this.startHeartbeat();
          if (this.recovering) {
            this.recovering = false;
            for (const [id, { filters }] of this.subscriptions) this.postMessage({ type: 'subscribe', id, filters });
          }
          this.readyResolve?.();
          this.readyResolve = null;
          this.readyPromise = null;
          if (this.nostrSource) void this.attachNostrSource().catch(console.error);
          console.log('[WorkerAdapter] Worker ready');
          break;

        case 'pong':
          this.unansweredPings = 0;
          break;

        case 'error':
          if (msg.id && msg.id === this.initRequestId) {
            this.clearInitTimeout();
            this.initRequestId = null;
            console.error('[WorkerAdapter] Worker init failed:', msg.error);
            void this.handleWorkerCrash();
          } else if (msg.id) {
            this.rejectPending(msg.id, new Error(msg.error));
          } else {
            console.error('[WorkerAdapter] Worker error:', msg.error);
          }
          break;

        case 'result':
        case 'bool':
        case 'cid':
        case 'void':
        case 'dirListing':
        case 'peerStats':
        case 'relayStats':
        case 'nostrQuery':
        case 'storageStats':
        case 'treeRootInfo':
          this.resolvePending(msg.id, msg);
          break;

        case 'streamChunk':
          this.handleStreamChunk(msg.id, msg.chunk, msg.done);
          break;

        case 'event':
          this.handleNostrEvent(msg.subId, msg.event);
          break;

        case 'nostrStatus':
          this.handleEose(msg.subId, msg.status);
          break;

        case 'eose':
          this.handleEose(msg.subId, msg.status);
          break;

        // NIP-07 requests from worker - delegate to main thread extension
        case 'signEvent':
          await this.handleSignRequest(msg.id, msg.event);
          break;

        case 'nip44Encrypt':
          await this.handleEncryptRequest(msg.id, msg.pubkey, msg.plaintext);
          break;

        case 'nip44Decrypt':
          await this.handleDecryptRequest(msg.id, msg.pubkey, msg.ciphertext);
          break;

        // SocialGraph responses
        case 'socialGraphReady':
        case 'followDistance':
        case 'isFollowingResult':
        case 'pubkeyList':
        case 'socialGraphSize':
          this.resolvePending(msg.id, msg);
          break;

        case 'socialGraphVersion':
          this.handleSocialGraphVersion(msg.version);
          break;

        // Blossom upload progress & discovery
        case 'blossomBandwidth':
          this.handleBlossomBandwidth(msg.stats);
          break;

        case 'ownBlossomServers':
          this.handleOwnBlossomServers(Array.isArray(msg.servers) ? msg.servers : []);
          break;

        case 'blossomReadError':
          this.handleBlossomReadError(
            typeof msg.server === 'string' ? msg.server : '',
            typeof msg.error === 'string' ? msg.error : 'Read failed',
          );
          break;

        case 'blossomUploadError':
          this.handleBlossomUploadError(
            typeof msg.hash === 'string' ? msg.hash : '',
            typeof msg.error === 'string' ? msg.error : 'Upload failed',
          );
          break;

        case 'blossomUploadProgress':
          this.handleBlossomProgress(msg.progress);
          break;

        // Background Blossom push progress
        case 'blossomPushStarted':
          break;

        case 'blossomPushProgress':
          this.blossomPushProgressCallback?.(msg.treeName, msg.current, msg.total);
          break;

        case 'blossomPushComplete':
          this.handleBlossomPushComplete(
            msg.treeName,
            msg.pushed,
            msg.skipped,
            msg.failed,
            Array.isArray(msg.servers) ? msg.servers : undefined,
          );
          break;

        // Tree root updates from worker (Nostr subscriptions)
        case 'treeRootUpdate':
          this.handleTreeRootUpdate(msg as unknown as {
            npub: string;
            treeName: string;
            hash: Uint8Array;
            key?: Uint8Array;
            visibility: string;
            updatedAt: number;
            encryptedKey?: string;
            keyId?: string;
            selfEncryptedKey?: string;
            selfEncryptedLinkKey?: string;
          });
          break;

        case 'driveBackupProgress':
          for (const callback of this.driveBackupProgressCallbacks) callback(msg.target, msg.done, msg.total);
          break;

        case 'blossomPushResult':
        case 'republishResult':
          this.resolvePending(msg.id, msg);
          break;

        case 'p2pFetch':
          void this.handleP2PFetch(msg.requestId, msg.hashHex, msg.htl, msg.peerId);
          break;
        case 'p2pFetchCancel':
          this.cancelP2PFetch(msg.requestId);
          break;
        case 'p2pPeerList':
          void this.handleP2PPeerList(msg.requestId);
          break;

        default:
          console.warn('[WorkerAdapter] Unknown message type:', (msg as { type: string }).type);
      }
    };
  }

  protected setupErrorHandler() {
    const worker = this.worker;
    if (!worker) return;

    worker.onerror = (error) => {
      if (this.worker !== worker || this.closed) return;
      // Try to get more details from the error event
      const errorEvent = error as ErrorEvent;
      console.error('[WorkerAdapter] Worker crashed:', {
        message: errorEvent.message,
        filename: errorEvent.filename,
        lineno: errorEvent.lineno,
        colno: errorEvent.colno,
        error: errorEvent.error,
      });
      void this.handleWorkerCrash();
    };
  }

  protected startHeartbeat() {
    this.stopHeartbeat();
    this.unansweredPings = 0;

    this.stopHeartbeatTimer = setVisibleInterval(() => {
      if (!this.ready || !this.worker) {
        return;
      }

      // Counted in pings, not in time: a hidden or busy page wakes late,
      // which says nothing about the worker.
      if (this.unansweredPings >= this.HEARTBEAT_MISSED_LIMIT) {
        console.error('[WorkerAdapter] Worker unresponsive (no pong received), restarting...');
        this.handleWorkerCrash();
        return;
      }

      this.unansweredPings += 1;
      this.worker.postMessage({ type: 'ping', id: generateRequestId() });
    }, this.HEARTBEAT_INTERVAL_MS);
  }

  protected stopHeartbeat() {
    this.stopHeartbeatTimer?.();
    this.stopHeartbeatTimer = null;
  }

  protected async handleWorkerCrash() {
    if (this.closed) return;
    if (this.restartTimer) return;
    this.recovering = true;
    this.cancelAllP2PFetches(new Error('Worker crashed'));
    this.clearInitTimeout();
    this.initRequestId = null;
    this.stopHeartbeat();
    this.sourceBridge?.();
    this.sourceBridge = null;
    this.ready = false;
    // Keep startup callers waiting on the same promise across a failed worker.
    this.readyPromise ??= new Promise((resolve) => {
      this.readyResolve = resolve;
    });
    this.worker?.terminate();
    this.worker = null;

    // Reject all pending requests
    for (const pending of this.pendingRequests.values()) {
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      pending.reject(new Error('Worker crashed'));
    }
    this.pendingRequests.clear();

    // Attempt restart with exponential backoff
    if (this.restartAttempts < this.maxRestartAttempts) {
      this.restartAttempts++;
      const delay = Math.min(1000 * Math.pow(2, this.restartAttempts - 1), 30000);
      console.log(`[WorkerAdapter] Restarting worker in ${delay}ms (attempt ${this.restartAttempts})`);

      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.closed) {
          this.spawnWorker();
        }
      }, delay);
    } else {
      console.error('[WorkerAdapter] Max restart attempts exceeded; waiting for network recovery');
    }
  }

  protected flushMessageQueue() {
    while (this.messageQueue.length > 0) {
      const msg = this.messageQueue.shift()!;
      this.worker?.postMessage(msg);
    }
  }

  private getP2PProviderState(): {
    enabled: boolean;
    peerListSupported: boolean;
    aggregateRouting: boolean;
  } {
    const provider = this.p2pProvider;
    const enabled = provider !== null;
    const peerListSupported = provider?.listPeerIds !== undefined;
    const aggregateRouting = provider
      ? (provider.aggregateRouting === true || provider.listPeerIds === undefined)
      : false;
    return { enabled, peerListSupported, aggregateRouting };
  }

  setP2PProvider(provider: WorkerP2PProvider | null): void {
    this.p2pProvider = provider;
    const p2pState = this.getP2PProviderState();
    this.postMessage({
      type: 'setP2PProviderState',
      id: generateRequestId(),
      enabled: p2pState.enabled,
      peerListSupported: p2pState.peerListSupported,
      aggregateRouting: p2pState.aggregateRouting,
    } as ExtendedWorkerRequest);
  }

  async setNostrSource(source: RuntimeSource | null): Promise<void> {
    this.nostrSource = source;
    await this.init();
    await this.attachNostrSource();
  }

  private async attachNostrSource(): Promise<void> {
    const revision = ++this.sourceRevision;
    this.sourceBridge?.();
    this.sourceBridge = null;
    await this.request({ type: 'detachNostrSource', id: generateRequestId(), sourceId: 'fips' });
    const source = this.nostrSource;
    if (!source || revision !== this.sourceRevision || !this.ready) return;
    const channel = new MessageChannel();
    const close = serveNostrSource(channel.port1, source);
    this.sourceBridge = close;
    try {
      await this.request({ type: 'attachNostrSource', id: generateRequestId(), sourceId: source.id,
        port: channel.port2, publishAcceptance: source.publishAcceptance }, [channel.port2]);
    } catch (error) {
      close();
      if (this.sourceBridge === close) this.sourceBridge = null;
      throw error;
    }
  }

  private async handleP2PFetch(
    requestId: string,
    hashHex: string,
    htl?: number,
    peerId?: string,
  ): Promise<void> {
    const worker = this.worker;
    if (!worker) return;
    const controller = new AbortController();
    this.activeP2PFetches.set(requestId, controller);
    try {
      if (!this.p2pProvider) throw new Error('No P2P blob route configured');
      const data = await this.p2pProvider.fetch(hashHex, peerId, htl, controller.signal);
      if (controller.signal.aborted || this.worker !== worker) return;
      if (data !== null) {
        // Slice before transferring so shared buffers (e.g. P2PBlobRouter LRU cache) are never detached.
        const transferableData = data.slice();
        worker.postMessage({
          type: 'p2pFetchResult',
          id: generateRequestId(),
          requestId,
          data: transferableData,
        } as ExtendedWorkerRequest, [transferableData.buffer]);
        return;
      }
      worker.postMessage({
        type: 'p2pFetchResult',
        id: generateRequestId(),
        requestId,
      } as ExtendedWorkerRequest);
    } catch (error) {
      if (controller.signal.aborted || this.worker !== worker) return;
      worker.postMessage({
        type: 'p2pFetchResult',
        id: generateRequestId(),
        requestId,
        error: getErrorMessage(error),
      } as ExtendedWorkerRequest);
    } finally {
      if (this.activeP2PFetches.get(requestId) === controller) {
        this.activeP2PFetches.delete(requestId);
      }
    }
  }

  private cancelP2PFetch(requestId: string): void {
    const controller = this.activeP2PFetches.get(requestId);
    if (!controller) return;
    this.activeP2PFetches.delete(requestId);
    controller.abort(new Error('P2P blob request was cancelled'));
  }

  private cancelAllP2PFetches(reason: Error): void {
    for (const controller of this.activeP2PFetches.values()) {
      controller.abort(reason);
    }
    this.activeP2PFetches.clear();
  }

  private async handleP2PPeerList(requestId: string): Promise<void> {
    try {
      const peerIds = await Promise.resolve(this.p2pProvider?.listPeerIds?.() ?? []);
      this.worker?.postMessage({
        type: 'p2pPeerListResult',
        id: generateRequestId(),
        requestId,
        peerIds,
      } as ExtendedWorkerRequest);
    } catch (error) {
      this.worker?.postMessage({
        type: 'p2pPeerListResult',
        id: generateRequestId(),
        requestId,
        error: getErrorMessage(error),
      } as ExtendedWorkerRequest);
    }
  }

  protected postMessage(msg: ExtendedWorkerRequest, transfer?: Transferable[]) {
    if (this.ready && this.worker) {
      if (transfer) {
        this.worker.postMessage(msg, transfer);
      } else {
        this.worker.postMessage(msg);
      }
    } else {
      this.messageQueue.push(msg);
    }
  }

  protected resolvePending(id: string, value: unknown) {
    const pending = this.pendingRequests.get(id);
    if (pending) {
      this.pendingRequests.delete(id);
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      pending.resolve(value);
    }
  }

  protected rejectPending(id: string, error: Error) {
    const pending = this.pendingRequests.get(id);
    if (pending) {
      this.pendingRequests.delete(id);
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      pending.reject(error);
    }
  }

  protected request<T>(
    msg: ExtendedWorkerRequest,
    transfer?: Transferable[],
    timeoutMs = this.DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = (msg as { id: string }).id;

      const timeoutId = setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          reject(new Error('Request timeout'));
        }
      }, timeoutMs);

      this.pendingRequests.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timeoutId,
      });
      this.postMessage(msg, transfer);
    });
  }

  // ============================================================================
  // Stream Handling
  // ============================================================================

  protected handleStreamChunk(id: string, chunk: Uint8Array, done: boolean) {
    const callback = this.streamCallbacks.get(id);
    if (callback) {
      callback(chunk, done);
      if (done) {
        this.streamCallbacks.delete(id);
      }
    }
  }

  // ============================================================================
  // Nostr Event Handling
  // ============================================================================

  protected handleNostrEvent(subId: string, event: SignedEvent) {
    // Call global event callback (for subManager.dispatchEvent pattern)
    if (this.globalEventCallback) {
      this.globalEventCallback(event);
    }
    // Also call per-subscription callback if set
    const sub = this.subscriptions.get(subId);
    if (sub?.callback) {
      sub.callback(event);
    }
  }

  protected handleEose(subId: string, status?: HistoryStatus) {
    const sub = this.subscriptions.get(subId);
    if (sub?.eose) {
      sub.eose(status);
    }
  }

  // ============================================================================
  // NIP-07 Handlers (delegate to window.nostr)
  // ============================================================================

  protected async handleSignRequest(id: string, event: UnsignedEvent) {
    try {
      const nostr = (window as unknown as { nostr?: { signEvent: (e: UnsignedEvent) => Promise<SignedEvent> } }).nostr;
      if (!nostr?.signEvent) {
        throw new Error('NIP-07 extension not available');
      }

      const signed = await nostr.signEvent(event);
      this.worker?.postMessage({ type: 'signed', id, event: signed } as ExtendedWorkerRequest);
    } catch (err) {
      const error = getErrorMessage(err);
      this.worker?.postMessage({ type: 'signed', id, error } as ExtendedWorkerRequest);
    }
  }

  protected async handleEncryptRequest(id: string, pubkey: string, plaintext: string) {
    try {
      const nostr = (window as unknown as { nostr?: { nip44?: { encrypt: (pk: string, pt: string) => Promise<string> } } }).nostr;
      if (!nostr?.nip44?.encrypt) {
        throw new Error('NIP-44 encryption not available');
      }

      const ciphertext = await nostr.nip44.encrypt(pubkey, plaintext);
      this.worker?.postMessage({ type: 'encrypted', id, ciphertext } as ExtendedWorkerRequest);
    } catch (err) {
      const error = getErrorMessage(err);
      this.worker?.postMessage({ type: 'encrypted', id, error } as ExtendedWorkerRequest);
    }
  }

  protected async handleDecryptRequest(id: string, pubkey: string, ciphertext: string) {
    try {
      const nostr = (window as unknown as { nostr?: { nip44?: { decrypt: (pk: string, ct: string) => Promise<string> } } }).nostr;
      if (!nostr?.nip44?.decrypt) {
        throw new Error('NIP-44 decryption not available');
      }

      const plaintext = await nostr.nip44.decrypt(pubkey, ciphertext);
      this.worker?.postMessage({ type: 'decrypted', id, plaintext } as ExtendedWorkerRequest);
    } catch (err) {
      const error = getErrorMessage(err);
      this.worker?.postMessage({ type: 'decrypted', id, error } as ExtendedWorkerRequest);
    }
  }

  // ============================================================================
  // SocialGraph Version Handler
  // ============================================================================

  protected handleSocialGraphVersion(version: number) {
    this.socialGraphVersionCallback?.(version);
  }

  // ============================================================================
  // Blossom Progress Handler
  // ============================================================================

  protected handleBlossomProgress(progress: BlossomUploadProgress) {
    this.blossomProgressCallback?.(progress);
  }

  protected handleBlossomBandwidth(stats: BlossomBandwidthStats) {
    this.blossomBandwidthCallback?.(stats);
  }

  protected handleOwnBlossomServers(servers: string[]) {
    this.lastOwnBlossomServers = [...servers];
    this.hasOwnBlossomServers = true;
    for (const callback of this.ownBlossomServersCallbacks) {
      callback([...servers]);
    }
  }

  protected handleBlossomReadError(server: string, error: string) {
    for (const callback of this.blossomReadErrorCallbacks) {
      callback(server, error);
    }
  }

  protected handleBlossomUploadError(hash: string, error: string) {
    for (const callback of this.blossomUploadErrorCallbacks) {
      callback(hash, error);
    }
  }

  protected handleBlossomPushComplete(
    treeName: string,
    pushed: number,
    skipped: number,
    failed: number,
    servers?: BlossomServerStatus[],
  ) {
    for (const callback of this.blossomPushCompleteCallbacks) {
      callback(treeName, pushed, skipped, failed, servers);
    }
  }

  // ============================================================================
  // Tree Root Update Handler
  // ============================================================================

  protected handleTreeRootUpdate(msg: {
    npub: string;
    treeName: string;
    hash: Uint8Array;
    key?: Uint8Array;
    visibility: string;
    labels?: string[];
    updatedAt: number;
    encryptedKey?: string;
    keyId?: string;
    selfEncryptedKey?: string;
    selfEncryptedLinkKey?: string;
  }) {
    for (const callback of this.treeRootUpdateCallbacks) {
      callback(msg.npub, msg.treeName, msg.hash, msg.updatedAt, {
        key: msg.key,
        visibility: msg.visibility,
        labels: msg.labels,
        encryptedKey: msg.encryptedKey,
        keyId: msg.keyId,
        selfEncryptedKey: msg.selfEncryptedKey,
        selfEncryptedLinkKey: msg.selfEncryptedLinkKey,
      });
    }
  }

}
