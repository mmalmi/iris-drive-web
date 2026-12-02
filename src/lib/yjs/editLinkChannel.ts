import { BlossomStore, fromHex, LinkType, toHex, type CID } from '@hashtree/core';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools';
import { rememberEditor } from '../../drive/editLinkEditors';
import { nostr, nostrStore } from '../../nostr';
import { getSecretKey } from '../../nostr/auth';
import { getTree } from '../../store';
import { publishDocumentEditEvent, readDocumentEditPermissions } from '../../drive/documentEditRelay';
import { getEffectiveBlossomServers } from '../runtimeNetwork';
import { settingsStore } from '../../stores/settings';
import {
  editorPolicyId, editFilter, headEvent, readEditorDecision, readHeadEvent, readPolicy, signEnrollment, signWriterHead, writerHeadTemplate,
  type EditPolicy, type EditRoom, type WriterHead,
} from '../../drive/documentEditLink';

export interface LinkContribution {
  editor: string;
  name: string;
  data: Uint8Array;
  proof: Event;
  timestamp: number;
}
type Change = { name: string; cid: CID; size: number; meta: { timestamp: number } };
interface Options {
  room: EditRoom;
  readKey: string;
  visitor: boolean;
  /** Checks the original account and current item permission again at application time. */
  allows(editor: string): boolean;
  onPermission(canWrite: boolean): void;
  onContribution(change: LinkContribution): Promise<void>;
  onSave(state: 'unsaved' | 'saving' | 'saved' | 'error'): void;
}

const LIMIT = 32 * 1024 * 1024;
const MAX_BATCHES = 128;
const FILE = /^(?:u-([0-9a-f]{64})|i-([0-9a-f]{64})\.(png|jpg|gif|webp|avif|bmp|ico|svg))$/;
const storageKey = (room: EditRoom, type: string) => 'iris-drive.doc-edit.' + room.topic + '.' + type;

function guestKey(room: EditRoom): Uint8Array {
  const name = storageKey(room, 'guest');
  const existing = localStorage.getItem(name);
  if (existing) return fromHex(existing);
  const key = generateSecretKey();
  localStorage.setItem(name, toHex(key));
  return key;
}

function newer(event: Event, previous?: Event): boolean {
  return !previous || event.created_at > previous.created_at ||
    (event.created_at === previous.created_at && event.id < previous.id);
}

/** One replaceable, encrypted head per tab/stream. Each root retains every batch in that stream. */
export class EditLinkChannel {
  private readonly writer: Uint8Array | null;
  private readonly editor: string;
  private stream = generateSecretKey();
  private entries: Change[] = [];
  private announcedAt = 0;
  private readonly heads = new Map<string, Event>();
  private readonly seen = new Set<string>();
  private policy?: EditPolicy;
  private signedPolicy?: Event;
  private readonly decisions = new Map<string, { event: Event; allow: boolean }>();
  private history = false;
  private offlineHistory = false;
  private publishing?: Promise<void>;
  private readonly uploadKey = generateSecretKey();
  private stopped = false;
  private sending: Promise<void> = Promise.resolve();
  private incoming: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private readonly stops: Array<() => void> = [];
  private readonly retry = () => { this.flush(); this.applyHeads(); };

  constructor(private readonly options: Options) {
    const account = nostrStore.getState();
    if (account.isLoggedIn && account.pubkey) {
      this.editor = account.pubkey;
      const secret = getSecretKey();
      this.writer = secret && getPublicKey(secret) === this.editor ? secret : null;
    } else {
      this.writer = guestKey(options.room);
      this.editor = getPublicKey(this.writer);
    }
    const policyKey = storageKey(options.room, 'policy');
    try { this.offlineHistory = localStorage.getItem(policyKey + '.checked') === '1'; } catch { /* Online confirmation required. */ }
    const takePolicy = (event: Event) => {
      const decision = readEditorDecision(options.room, options.readKey, event);
      if (decision) {
        if (!newer(event, this.decisions.get(decision.subject)?.event)) return;
        this.decisions.set(decision.subject, { event, allow: decision.allow });
        try { localStorage.setItem(policyKey + '.' + decision.subject, JSON.stringify(event)); } catch { /* For this visit only. */ }
        options.onPermission(this.canWrite);
        this.retry();
        return;
      }
      const next = readPolicy(options.room, options.readKey, event);
      if (!next || this.policy?.enabled === false || (next.enabled && !newer(event, this.signedPolicy))) return;
      this.signedPolicy = event;
      this.policy = next;
      options.onPermission(this.canWrite);
      try { localStorage.setItem(policyKey, JSON.stringify(event)); } catch { /* Still verified for this visit. */ }
      this.retry();
    };
    try {
      for (const key of Object.keys(localStorage).filter(key => key.startsWith(policyKey + '.') && key !== policyKey + '.checked')) takePolicy(JSON.parse(localStorage.getItem(key)!));
      const cached = localStorage.getItem(policyKey);
      if (cached) takePolicy(JSON.parse(cached));
    } catch { /* A fresh signed policy is required. */ }
    const policy = nostr.subscribe(editFilter(options.room, 'policy'), { closeAfterHistory: false });
    policy.on('event', takePolicy);
    let stopRead: (() => void) | undefined;
    const refresh = () => {
      stopRead?.();
      this.history = false;
      options.onPermission(this.canWrite);
      if (!navigator.onLine) return;
      stopRead = readDocumentEditPermissions(options.room, options.readKey, events => {
        for (const event of events) takePolicy(event);
        this.history = true;
        this.offlineHistory = true;
        try { localStorage.setItem(policyKey + '.checked', '1'); } catch { /* For this visit only. */ }
        options.onPermission(this.canWrite);
        this.retry();
      });
    };
    refresh();
    window.addEventListener('offline', refresh);
    window.addEventListener('online', refresh);
    this.stops.push(() => {
      stopRead?.();
      window.removeEventListener('offline', refresh);
      window.removeEventListener('online', refresh);
    });
    const stream = nostr.subscribe(editFilter(options.room, 'stream'), { closeAfterHistory: false });
    stream.on('event', event => {
      if (!newer(event, this.heads.get(event.pubkey))) return;
      const head = readHeadEvent(options.room, options.readKey, event);
      if (!head) return;
      rememberEditor(options.room.topic, head.editor);
      this.heads.set(event.pubkey, event);
      this.enqueueHead(head);
    });
    this.stops.push(() => policy.stop(), () => stream.stop());
    for (const key of Object.keys(localStorage).filter(key => key.startsWith(this.storagePrefix()))) {
      try {
        const event: Event = JSON.parse(localStorage.getItem(key)!);
        const head = readHeadEvent(options.room, options.readKey, event);
        if (head?.editor === this.editor && newer(event, this.heads.get(event.pubkey))) this.heads.set(event.pubkey, event);
      } catch { /* Ignore incomplete local records. */ }
    }
    this.applyHeads();
  }

  private permitted(editor: string): boolean {
    const subject = editorPolicyId(this.options.room, editor);
    const allowed = this.decisions.get(subject)?.allow ?? !this.policy?.blocked?.includes(subject);
    return allowed && !this.stopped && (this.history || (this.options.visitor && this.offlineHistory && !navigator.onLine)) && !!this.policy?.enabled && !this.policy.denied.includes(subject) && this.options.allows(editor);
  }

  accepts(editor: string): boolean { return this.permitted(editor); }

  get canWrite(): boolean { return this.permitted(this.editor); }

  private applyHeads(): void {
    for (const event of this.heads.values()) {
      const head = readHeadEvent(this.options.room, this.options.readKey, event);
      if (head) this.enqueueHead(head);
    }
  }

  private enqueueHead(head: WriterHead): void {
    if (!this.permitted(head.editor)) return;
    this.incoming = this.incoming.then(async () => {
      if (!this.permitted(head.editor)) return;
      const tree = getTree();
      const root = { hash: fromHex(head.root.hash), key: fromHex(head.root.key) };
      const entries = await tree.listDirectory(root);
      if (entries.length > MAX_BATCHES) return;
      for (const item of entries) {
        const match = FILE.exec(item.name);
        if (!match || item.type === LinkType.Dir || (match[1] ?? match[2]) !== toHex(item.cid.hash) ||
            !Number.isSafeInteger(item.size) || item.size < 1 || item.size > LIMIT) continue;
        const timestamp = item.meta?.timestamp;
        if (typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp >= 36 ** 9) continue;
        const id = head.editor + '/' + item.name;
        if (this.seen.has(id) || !this.permitted(head.editor)) continue;
        const data = await tree.readFileRange(item.cid, 0, item.size + 1);
        if (!data || data.length !== item.size) throw new Error('Document edit is unavailable');
        if (!this.permitted(head.editor)) return;
        await this.options.onContribution({ editor: head.editor, name: item.name, data, timestamp, proof: head.signed });
        this.seen.add(id);
      }
    }).catch(() => this.scheduleRetry());
  }

  private scheduleRetry(): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.retry(); }, 5000);
  }

  saveUpdate(update: Uint8Array): Promise<string> { return this.append('u-', '', update); }
  saveImage(extension: string, bytes: Uint8Array): Promise<string> {
    if (!/^(png|jpg|gif|webp|avif|bmp|ico|svg)$/.test(extension)) return Promise.reject(new Error('Unsupported image'));
    return this.append('i-', '.' + extension, bytes);
  }

  private append(prefix: string, suffix: string, bytes: Uint8Array): Promise<string> {
    if (!this.canWrite || !bytes.length || bytes.length > LIMIT) return Promise.reject(new Error('Cannot save this document edit'));
    this.options.onSave('unsaved');
    const write = this.sending.then(async () => {
      const tree = getTree();
      const file = await tree.putFile(bytes);
      if (!this.canWrite) throw new Error('Edit access changed');
      if (this.entries.length >= MAX_BATCHES || this.announcedAt > Math.floor(Date.now() / 1000) + 10) { this.entries = []; this.stream = generateSecretKey(); this.announcedAt = 0; }
      const name = prefix + toHex(file.cid.hash) + suffix;
      const entries = this.entries.some(e => e.name === name) ? this.entries : [...this.entries, { name, cid: file.cid, size: file.size, meta: { timestamp: Date.now() } }];
      const dir = await tree.putDirectory(entries.map(e => ({ ...e, type: LinkType.File })));
      if (!dir.cid.key || !this.canWrite) throw new Error('Cannot publish this edit');
      const room = this.options.room;
      const enrollment = signEnrollment(room, this.editor);
      const root = { hash: toHex(dir.cid.hash), key: toHex(dir.cid.key) };
      const head = this.writer ? signWriterHead(room, this.writer, enrollment, root)
        : await nostr.signEvent(writerHeadTemplate(room, enrollment, root));
      if (head.pubkey !== this.editor || !this.canWrite) throw new Error('Editor identity changed');
      const at = Math.max(Math.floor(Date.now() / 1000), this.announcedAt + 1);
      const event = headEvent(room, this.options.readKey, this.stream, head, at);
      // The exact signed head can be retried after a tab closes. No signing key is stored here.
      localStorage.setItem(this.outboxPrefix() + event.pubkey, JSON.stringify(event));
      this.entries = entries;
      this.announcedAt = at;
      this.heads.set(event.pubkey, event);
      this.flush();
      return name;
    });
    this.sending = write.then(() => {}, () => { this.options.onSave('error'); });
    return write;
  }

  private storagePrefix(): string { return storageKey(this.options.room, 'writer.' + this.editor + '.'); }
  private outboxPrefix(): string { return this.storagePrefix() + 'pending.'; }

  private flush(): void {
    if (this.publishing || !this.history || !this.canWrite || !navigator.onLine) return;
    this.publishing = this.sendPending().finally(() => { this.publishing = undefined; });
  }

  private async sendPending(): Promise<void> {
    const prefix = this.outboxPrefix();
    try {
      for (const key of Object.keys(localStorage).filter(key => key.startsWith(prefix))) {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const event: Event = JSON.parse(raw);
        const head = readHeadEvent(this.options.room, this.options.readKey, event);
        if (!head || head.editor !== this.editor) continue;
        this.options.onSave('saving');
        // Guests have no account signer in the worker. Use an upload-only key and the
        // normal configured write servers; only encrypted Hashtree blocks leave this tab.
        const servers = getEffectiveBlossomServers(settingsStore.getState().network.blossomServers).filter(s => s.write);
        if (servers.length === 0) throw new Error('No upload server is enabled');
        const target = new BlossomStore({ servers, signer: async draft => finalizeEvent(draft, this.uploadKey) });
        const result = await getTree().push({ hash: fromHex(head.root.hash), key: fromHex(head.root.key) }, target, { concurrency: 2 });
        if (result.errors.length || !(result.pushed || result.skipped)) throw new Error('Could not send document changes');
        if (!this.canWrite) return;
        await publishDocumentEditEvent(event);
        // Keep the latest accepted head for this stream so a returning offline editor
        // can recover their own edits before the original account has incorporated them.
        if (localStorage.getItem(key) === raw) {
          localStorage.setItem(this.storagePrefix() + 'saved.' + event.pubkey, raw);
          localStorage.removeItem(key);
        }
      }
      if (Object.keys(localStorage).some(key => key.startsWith(prefix))) this.scheduleRetry();
      else this.options.onSave('saved');
    } catch { this.options.onSave('unsaved'); this.scheduleRetry(); }
  }

  destroy(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const stop of this.stops) stop();
    this.options.onPermission(false);
  }
}
