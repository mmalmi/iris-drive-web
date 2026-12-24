import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event, type Filter } from 'nostr-tools';

const settings = vi.hoisted(() => ({ loaded: Promise.resolve(), relays: [] as string[] }));
vi.mock('../src/stores/settings', () => ({
  settingsStore: { subscribe: (run: (value: unknown) => void) => { run({ network: { relays: settings.relays } }); return () => {}; } },
  waitForSettingsLoaded: () => settings.loaded,
}));
vi.mock('../src/lib/runtimeNetwork', () => ({ getEffectiveNostrRelays: (relays: string[]) => relays }));

import { confirmRelayEvent, queryConfiguredRelaysDirectly, queryRelaysDirectly } from '../src/nostr/directQuery';

/** What each relay sends when asked. A relay that is not listed never opens; `null` refuses the connection. */
let relays: Record<string, unknown[] | null> = {};
let opened: string[] = [];
let closed: string[] = [];
let sent: [url: string, frame: unknown[]][] = [];

class FakeRelay {
  onopen?: () => void;
  onmessage?: (message: { data: string }) => void;
  onerror?: () => void;
  onclose?: () => void;
  constructor(readonly url: string) {
    opened.push(url);
    if (relays[url] === null) setTimeout(() => this.onerror?.(), 1);
    else if (relays[url]) setTimeout(() => this.onopen?.(), 1);
  }
  send(raw: string) {
    const frame = JSON.parse(raw) as unknown[];
    sent.push([this.url, frame]);
    if (frame[0] !== 'REQ') return;
    const answers = (relays[this.url] ?? []).map((event) => ['EVENT', frame[1], event]);
    for (const answer of [...answers, ['EOSE', frame[1]]]) setTimeout(() => this.onmessage?.({ data: JSON.stringify(answer) }), 1);
  }
  close() {
    closed.push(this.url);
    this.onclose?.();
  }
}

const secret = generateSecretKey();
const signed = (kind: number, content = '', tags: string[][] = [], key = secret): Event => (
  // Without the "already verified" mark that signing leaves on the object.
  JSON.parse(JSON.stringify(finalizeEvent({ kind, created_at: 100, tags, content }, key)))
);

function ask(urls: string[], filters: Filter[], listenMs = 1000): Promise<Event[]> {
  return new Promise((resolve) => {
    const events: Event[] = [];
    queryRelaysDirectly(urls, filters, (event) => events.push(event), listenMs, () => resolve(events));
  });
}

beforeEach(() => vi.stubGlobal('WebSocket', FakeRelay));
afterEach(() => {
  relays = {};
  opened = [];
  closed = [];
  sent = [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('direct relay lookups', () => {
  it('hands over each answer once, without waiting for a relay that is slow or down', async () => {
    const profile = signed(0, '{"name":"Alice"}');
    relays = { 'wss://one.example/': [profile], 'wss://two.example/': [profile], 'wss://down.example/': null };
    const received: string[] = [];
    let done = false;
    const stop = queryRelaysDirectly(
      ['wss://silent.example', 'wss://down.example', 'wss://one.example', 'wss://two.example'],
      [{ kinds: [0] }], (event) => received.push(event.id), 1000, () => { done = true; },
    );
    await vi.waitFor(() => expect(sent.filter(([, frame]) => frame[0] === 'CLOSE')).toHaveLength(2));
    expect(received).toEqual([profile.id]);
    expect(done).toBe(false); // the silent relay may still answer
    stop();
    expect(done).toBe(true);
  });

  it('ends when every relay has answered, and at the time limit otherwise', async () => {
    relays = { 'wss://empty.example/': [], 'wss://refuses.example/': null };
    expect(await ask(['wss://empty.example', 'wss://refuses.example', 'not a relay'], [{ kinds: [0] }], 60_000)).toEqual([]);
    expect(await ask(['wss://never-opens.example'], [{ kinds: [0] }], 20)).toEqual([]);
    expect(await ask([], [{ kinds: [0] }])).toEqual([]);
  });

  it('drops forged events and events nobody asked for, and still takes the real one from another relay', async () => {
    const real = signed(0, '{"name":"Alice"}', [['t', 'music']]);
    const somebodyElse = getPublicKey(generateSecretKey());
    relays = {
      'wss://dishonest.example/': [
        { ...real, content: '{"name":"Mallory"}' },
        { ...signed(0, '{"name":"Mallory"}'), pubkey: somebodyElse },
        signed(1, 'not a profile', [['t', 'music']]),
        signed(0, 'another subject', [['t', 'news']]),
        signed(0, 'another author', [['t', 'music']], generateSecretKey()),
      ],
      'wss://honest.example/': [real],
    };
    const filter = { kinds: [0], authors: [real.pubkey, somebodyElse], '#t': ['music'] };
    expect(await ask(['wss://dishonest.example', 'wss://honest.example'], [filter])).toMatchObject([real]);
  });

  it('asks about hundreds of people in one request', async () => {
    const keys = Array.from({ length: 5 }, generateSecretKey);
    const authors = [...Array.from({ length: 700 }, (_, index) => index.toString(16).padStart(64, '0')), ...keys.map(getPublicKey)];
    const profiles = keys.map((key) => signed(0, '{}', [], key));
    relays = { 'wss://many.example/': profiles };
    expect(await ask(['wss://many.example'], [{ kinds: [0], authors }, { kinds: [3], authors }])).toMatchObject(profiles);
    const requests = sent.filter(([, frame]) => frame[0] === 'REQ');
    expect(requests).toHaveLength(1);
    expect(requests[0][1].slice(2)).toEqual([{ kinds: [0], authors }, { kinds: [3], authors }]);
  });

  it('gives callers an event of their own, which other code can check again', async () => {
    relays = { 'wss://own.example/': [signed(0)] };
    const [event] = await ask(['wss://own.example'], [{ kinds: [0] }]);
    expect(verifyEvent(event)).toBe(true); // marks the event it is given
  });

  it('says so when a caller fails on an event', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    relays = { 'wss://caller.example/': [signed(0)] };
    await new Promise<void>((resolve) => {
      queryRelaysDirectly(['wss://caller.example'], [{ kinds: [0] }], () => { throw new Error('broken caller'); }, 1000, resolve);
    });
    expect(warn).toHaveBeenCalledWith('Relay lookup:', expect.objectContaining({ message: 'broken caller' }));
    warn.mockRestore();
  });

  it('waits for the saved settings, then asks only the relays chosen there', async () => {
    let load = () => {};
    settings.loaded = new Promise<void>((resolve) => { load = resolve; });
    settings.relays = ['wss://default.example'];
    relays = { 'wss://default.example/': [signed(0)], 'wss://chosen.example/': [signed(0)] };
    const received: Event[] = [];
    const stop = queryConfiguredRelaysDirectly([{ kinds: [0] }], (event) => received.push(event), 1000);
    const stopEarly = queryConfiguredRelaysDirectly([{ kinds: [3] }], () => {}, 1000);
    stopEarly();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(opened).toEqual([]);

    settings.relays = ['wss://chosen.example'];
    load();
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(opened).toEqual(['wss://chosen.example/']);
    expect(sent.filter(([, frame]) => frame[0] === 'REQ')).toHaveLength(1);
    stop();
  });

  it('uses one connection to a relay for several lookups, and closes it when it is no longer used', async () => {
    vi.useFakeTimers();
    relays = { 'wss://shared.example/': [signed(0), signed(3)] };
    const answers = Promise.all([0, 3, 0].map((kind) => ask(['wss://shared.example'], [{ kinds: [kind] }])));
    await vi.advanceTimersByTimeAsync(500);
    expect((await answers).map(([event]) => event.kind)).toEqual([0, 3, 0]);
    expect(opened).toEqual(['wss://shared.example/']);
    expect(closed).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(closed).toEqual(['wss://shared.example/']);
  });

  it('confirms that the relays hold an event, asking again while they do not', async () => {
    const event = signed(1);
    settings.loaded = Promise.resolve();
    settings.relays = ['wss://confirm.example'];
    relays = { 'wss://confirm.example/': [] };
    setTimeout(() => { relays['wss://confirm.example/'] = [event]; }, 100);
    expect(await confirmRelayEvent(event.id)).toBe(true);
    expect(sent.filter(([, frame]) => frame[0] === 'REQ')).toHaveLength(2);
  });
});
