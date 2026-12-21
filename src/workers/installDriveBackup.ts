/**
 * Runs backups in the storage worker, beside the library's own handler.
 *
 * Parts are read through the library's own `get`, so a part this device
 * does not hold comes from wherever the Drive keeps it, as for any read. The
 * worker answers the page through `postMessage`; replies to the questions
 * asked here are taken out of that stream before they reach the page.
 *
 * Uploads are signed with the account's key as the worker has it, or, for an
 * account in a browser extension, by the page, as the library itself does.
 */
import { finalizeEvent } from 'nostr-tools';
import {
  BlossomStore,
  HashTree,
  toHex,
  type CID,
  type TreeNode,
  type WorkerBlossomServerConfig as BlossomServerConfig,
  type WorkerBlossomServerStatus as BlossomServerStatus,
} from '@hashtree/core';
import { confirmedUploads } from './installUploadOnce';
import {
  backUp,
  checkBackup,
  folderPlace,
  serverPlace,
  type DriveBackupRequest,
  type DriveBackupResult,
  type DriveParts,
  type UnsignedAuth,
} from './driveBackup';
import { forgetHolding, measureHolding, type HoldingParts } from './driveHolding';
import {
  effectiveWriteBlossomServers,
  normalizeBlossomUrl,
  pushLocalTree,
  type LocalTreeParts,
} from './localBlossomPush';

interface Message { type?: string; id?: string; [field: string]: unknown }
interface WorkerScope {
  postMessage(message: unknown, options?: unknown): void;
  onmessage: ((event: MessageEvent) => unknown) | null;
  addEventListener(type: 'message', listener: (event: MessageEvent<Message>) => void): void;
}

const scope = self as unknown as WorkerScope;
const post = scope.postMessage.bind(scope);
const replies = new Map<string, (reply: Message) => void>();
const signatures = new Map<string, (reply: Message) => void>();
const running = new Map<string, AbortController>();
let secretKey: Uint8Array | null = null;
let configuredBlossomServers: BlossomServerConfig[] = [];
let discoverOwnBlossomServers = true;
let discoveredOwnBlossomServers: string[] = [];
let sequence = 0;
const PROGRESS_EVERY_MS = 150;
const MAX_REMEMBERED_NODES = 200_000;

function keyFromHex(hex: unknown): Uint8Array | null {
  if (typeof hex !== 'string' || !/^[0-9a-f]{64}$/i.test(hex)) return null;
  return new Uint8Array(hex.match(/.{2}/g)!.map((byte) => parseInt(byte, 16)));
}

// Replies to the library's handler, asked from here, stay here.
scope.postMessage = (message: unknown, options?: unknown) => {
  const msg = message as Message | null;
  if (msg?.type === 'ownBlossomServers' && Array.isArray(msg.servers)) {
    discoveredOwnBlossomServers = msg.servers.filter((url): url is string => typeof url === 'string');
  }
  const id = msg?.id;
  const reply = typeof id === 'string' ? replies.get(id) : undefined;
  if (reply) {
    replies.delete(id!);
    reply(msg as Message);
    return;
  }
  post(message, options);
};

/** Asks the library's own handler, as the page would. */
function ask(message: Message): Promise<Message> {
  const id = `drive-backup-${++sequence}`;
  return new Promise((resolve, reject) => {
    const handler = scope.onmessage;
    if (!handler) {
      reject(new Error('Drive storage is not ready yet'));
      return;
    }
    replies.set(id, (reply) => (reply.error ? reject(new Error(String(reply.error))) : resolve(reply)));
    void Promise.resolve(handler.call(scope, new MessageEvent('message', { data: { ...message, id } }))).catch((error) => {
      replies.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

async function getPart(hash: Uint8Array): Promise<Uint8Array | null> {
  const reply = await ask({ type: 'get', hash });
  return (reply.data as Uint8Array | undefined) ?? null;
}

const missing = new Set<string>();
const tree = new HashTree({
  store: {
    async get(hash) {
      const bytes = await getPart(hash);
      if (!bytes) missing.add(toHex(hash));
      return bytes;
    },
    async put() { return false; },
    async has(hash) { return (await getPart(hash)) !== null; },
    async delete() { return false; },
  },
});

// A part's hash fixes what it holds, so what was learned about it stays true.
const nodes = new Map<string, TreeNode | null>();
const driveParts: DriveParts = {
  async node(cid: CID) {
    const hex = toHex(cid.hash);
    if (nodes.has(hex)) return nodes.get(hex)!;
    missing.delete(hex);
    const node = await tree.getTreeNode(cid);
    if (!node && missing.has(hex)) throw new Error('Some parts of your Drive could not be found');
    if (nodes.size >= MAX_REMEMBERED_NODES) nodes.clear();
    nodes.set(hex, node);
    return node;
  },
  bytes: getPart,
};

function sign(event: UnsignedAuth): Promise<unknown> {
  if (secretKey) return Promise.resolve(finalizeEvent(event, secretKey));
  const id = `drive-backup-sign-${++sequence}`;
  return new Promise((resolve, reject) => {
    signatures.set(id, (reply) => (reply.error ? reject(new Error(String(reply.error))) : resolve(reply.event)));
    post({ type: 'signEvent', id, event });
  });
}

async function run(id: string, request: DriveBackupRequest): Promise<void> {
  running.get(request.target)?.abort();
  const controller = new AbortController();
  running.set(request.target, controller);
  const root: CID = request.root.key ? { hash: request.root.hash, key: request.root.key } : { hash: request.root.hash };
  let result: DriveBackupResult;
  try {
    const place = request.place.kind === 'server'
      ? serverPlace(request.place.url, (input, init) => globalThis.fetch(input, init), sign, confirmedUploads, request.fresh)
      : folderPlace(request.place.handle);
    if (request.job === 'check') {
      result = { check: await checkBackup(root, driveParts, place, { signal: controller.signal }) };
    } else {
      let shownAt = 0;
      const backup = await backUp(root, driveParts, place, {
        signal: controller.signal,
        onProgress(done, total) {
          const now = Date.now();
          if (done !== 0 && done !== total && now - shownAt < PROGRESS_EVERY_MS) return;
          shownAt = now;
          post({ type: 'driveBackupProgress', target: request.target, done, total });
        },
      });
      result = { backup };
    }
  } catch (error) {
    result = { error: controller.signal.aborted ? 'stopped' : error instanceof Error ? error.message : String(error) };
  } finally {
    if (running.get(request.target) === controller) running.delete(request.target);
  }
  post({ type: 'result', id, ...result });
}

// One measurement at a time; a newer one replaces one still going.
let measuring: AbortController | null = null;

async function measure(id: string, root: { hash: Uint8Array; key?: Uint8Array }, maxAgeMs: number | undefined): Promise<void> {
  measuring?.abort();
  const controller = new AbortController();
  measuring = controller;
  const holdingParts: HoldingParts = {
    async has(hash) { return (await ask({ type: 'has', hash })).value === true; },
    node: driveParts.node,
  };
  try {
    const holding = await measureHolding(root.key ? { hash: root.hash, key: root.key } : { hash: root.hash }, holdingParts, { signal: controller.signal, maxAgeMs });
    post({ type: 'result', id, holding });
  } catch (error) {
    post({ type: 'result', id, error: controller.signal.aborted ? 'stopped' : error instanceof Error ? error.message : String(error) });
  } finally {
    if (measuring === controller) measuring = null;
  }
}

function normalizeServerList(value: unknown): BlossomServerConfig[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry === 'string') return [{ url: entry, read: true, write: false }];
    if (!entry || typeof entry !== 'object') return [];
    const candidate = entry as { url?: unknown; read?: unknown; write?: unknown };
    if (typeof candidate.url !== 'string' || !candidate.url.trim()) return [];
    return [{
      url: candidate.url,
      read: candidate.read !== false,
      write: candidate.write === true,
    }];
  });
}

async function pushLocalToBlossom(
  id: string,
  cidHash: Uint8Array,
  cidKey: Uint8Array | undefined,
  treeName: string | undefined,
): Promise<void> {
  const name = treeName || 'unknown';
  const writeServers = effectiveWriteBlossomServers(
    configuredBlossomServers,
    discoveredOwnBlossomServers,
    discoverOwnBlossomServers,
  );
  const writeUrls = writeServers.map((server) => normalizeBlossomUrl(server.url));
  const perServer = new Map<string, BlossomServerStatus>(
    writeServers.map((server) => [normalizeBlossomUrl(server.url), { url: server.url, uploaded: 0, failed: 0, skipped: 0 }]),
  );

  const blossomStore = new BlossomStore({
    servers: writeServers,
    signer: sign as unknown as ConstructorParameters<typeof BlossomStore>[0]['signer'],
    onUploadProgress: (serverUrl, status) => {
      const normalized = normalizeBlossomUrl(serverUrl);
      let entry = perServer.get(normalized);
      if (!entry) {
        entry = { url: serverUrl, uploaded: 0, failed: 0, skipped: 0 };
        perServer.set(normalized, entry);
      }
      entry[status] += 1;
    },
    logger: (entry) => {
      if (entry.operation === 'put' && !entry.success && entry.error) {
        post({ type: 'blossomUploadError', hash: entry.hash, error: `${entry.server}: ${entry.error}` });
      }
    },
  });

  const localParts: LocalTreeParts = {
    async has(hash) { return (await ask({ type: 'has', hash })).value === true; },
    async get(hash) {
      if ((await ask({ type: 'has', hash })).value !== true) return null;
      return getPart(hash);
    },
    getRoot: getPart,
  };

  let lastNotify = 0;
  try {
    const cid: CID = cidKey ? { hash: cidHash, key: cidKey } : { hash: cidHash };
    const result = await pushLocalTree(cid, localParts, blossomStore, {
      nodes,
      maxRememberedNodes: MAX_REMEMBERED_NODES,
      isConfirmed: (hex) => {
        if (writeUrls.length === 0 || !writeUrls.every((url) => confirmedUploads.has(url, hex))) return false;
        for (const status of perServer.values()) status.skipped += 1;
        return true;
      },
      onProgress: (current, total) => {
        const now = Date.now();
        if (now - lastNotify >= 100 || current === total) {
          lastNotify = now;
          post({ type: 'blossomPushProgress', treeName: name, current, total });
        }
      },
    });
    const servers = Array.from(perServer.values());
    const errors = result.errors.map((entry) => entry.error.message);
    post({
      type: 'blossomPushComplete',
      treeName: name,
      pushed: result.pushed,
      skipped: result.skipped,
      failed: result.failed,
      servers,
    });
    post({
      type: 'blossomPushResult',
      id,
      pushed: result.pushed,
      skipped: result.skipped,
      failed: result.failed,
      servers,
      errors,
    });
  } catch (error) {
    const servers = Array.from(perServer.values());
    post({
      type: 'blossomPushResult',
      id,
      pushed: 0,
      skipped: 0,
      failed: 1,
      servers,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

scope.addEventListener('message', (event) => {
  const message = event.data;
  switch (message?.type) {
    case 'init': {
      const cfg = message.config as { nsec?: unknown; blossomServers?: unknown; discoverOwnBlossomServers?: unknown } | undefined;
      secretKey = keyFromHex(cfg?.nsec);
      configuredBlossomServers = normalizeServerList(cfg?.blossomServers);
      discoverOwnBlossomServers = cfg?.discoverOwnBlossomServers !== false;
      return;
    }
    case 'setIdentity':
      secretKey = keyFromHex(message.nsec);
      discoveredOwnBlossomServers = [];
      forgetHolding();
      return;
    case 'setBlossomServers':
      configuredBlossomServers = normalizeServerList(message.servers);
      if (typeof message.discoverOwnServers === 'boolean') {
        discoverOwnBlossomServers = message.discoverOwnServers;
      }
      return;
    case 'pushToBlossom':
      if (message.localOnly !== true) return;
      event.stopImmediatePropagation();
      void pushLocalToBlossom(
        String(message.id),
        message.cidHash as Uint8Array,
        message.cidKey as Uint8Array | undefined,
        typeof message.treeName === 'string' ? message.treeName : undefined,
      );
      return;
    case 'signed': {
      const reply = typeof message.id === 'string' ? signatures.get(message.id) : undefined;
      if (!reply) return;
      event.stopImmediatePropagation();
      signatures.delete(message.id!);
      reply(message);
      return;
    }
    case 'driveBackup':
      event.stopImmediatePropagation();
      void run(String(message.id), message.request as DriveBackupRequest);
      return;
    case 'driveBackupStop':
      event.stopImmediatePropagation();
      running.get(String(message.target))?.abort();
      return;
    case 'driveHolding':
      event.stopImmediatePropagation();
      void measure(String(message.id), message.root as { hash: Uint8Array; key?: Uint8Array }, typeof message.maxAgeMs === 'number' ? message.maxAgeMs : undefined);
      return;
  }
});
