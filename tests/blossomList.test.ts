import { describe, expect, test, vi } from 'vitest';
import type { Event, EventTemplate } from 'nostr-tools';
import { BLOSSOM_SERVER_LIST_KIND } from '@iris/svelte-ui/blossomServersSettings';
import {
  publishWriteBlossomServers,
  removeDiscoveredBlossomServer,
  selectLatestBlossomServerList,
} from '../src/lib/blossomList';

const PUBKEY = 'aa'.repeat(32);

function fakeSigned(template: EventTemplate): Event {
  return {
    ...template,
    id: 'ff'.repeat(32),
    pubkey: PUBKEY,
    sig: 'ee'.repeat(64),
  };
}

describe('blossomList (BUD-03 kind 10063)', () => {
  test('selects the newest kind 10063 event with NIP-01 id tie-breaking and sanitizes URLs', () => {
    const snapshot = selectLatestBlossomServerList(
      [
        {
          id: 'bb'.repeat(32),
          pubkey: PUBKEY,
          kind: BLOSSOM_SERVER_LIST_KIND,
          created_at: 200,
          tags: [['server', 'https://older-tie.example.com']],
        },
        {
          id: 'aa'.repeat(32),
          pubkey: PUBKEY,
          kind: BLOSSOM_SERVER_LIST_KIND,
          created_at: 200,
          tags: [
            ['server', 'https://kept.example.com/'],
            ['server', 'http://127.0.0.1:8080'],
            ['server', 'https://kept.example.com'],
            ['server', 'https://second.example.com'],
          ],
        },
        {
          id: '00'.repeat(32),
          pubkey: 'cc'.repeat(32),
          kind: BLOSSOM_SERVER_LIST_KIND,
          created_at: 999,
          tags: [['server', 'https://other-user.example.com']],
        },
      ],
      PUBKEY,
    );

    expect(snapshot).toEqual({
      servers: ['https://kept.example.com', 'https://second.example.com'],
      latestCreatedAt: 200,
    });
  });

  test('publishes write servers merge-safely while preserving existing published servers', async () => {
    const publishedTemplates: EventTemplate[] = [];
    const ingested: Event[] = [];
    const updatedOwn = vi.fn();

    const result = await publishWriteBlossomServers({
      pubkey: PUBKEY,
      writeUrls: ['https://upload.iris.to', 'http://127.0.0.1:18780'],
      cachedOwnServers: ['https://stale-cache.example.com'],
      deps: {
        queryEvents: async () => [
          {
            id: '11'.repeat(32),
            pubkey: PUBKEY,
            kind: BLOSSOM_SERVER_LIST_KIND,
            created_at: Math.floor(Date.now() / 1000) + 120,
            tags: [['server', 'https://existing.example.com']],
          },
        ],
        publishTemplate: async (template) => {
          publishedTemplates.push(template);
          return fakeSigned(template);
        },
        ingestSignedEvent: async (event) => {
          ingested.push(event);
        },
        updateOwnServers: updatedOwn,
      },
    });

    expect(result).toEqual({
      servers: ['https://existing.example.com', 'https://upload.iris.to'],
      preservedExistingCount: 1,
    });
    expect(publishedTemplates).toHaveLength(1);
    expect(publishedTemplates[0].kind).toBe(BLOSSOM_SERVER_LIST_KIND);
    expect(publishedTemplates[0].tags).toEqual([
      ['alt', 'File servers used by the user'],
      ['server', 'https://existing.example.com'],
      ['server', 'https://upload.iris.to'],
    ]);
    expect(publishedTemplates[0].created_at).toBeGreaterThan(Math.floor(Date.now() / 1000) + 120);
    expect(ingested).toHaveLength(1);
    expect(updatedOwn).toHaveBeenCalledWith(['https://existing.example.com', 'https://upload.iris.to']);
  });

  test('falls back to cachedOwnServers when relay query finds no event', async () => {
    const publishedTemplates: EventTemplate[] = [];
    const result = await publishWriteBlossomServers({
      pubkey: PUBKEY,
      writeUrls: ['https://upload.iris.to'],
      cachedOwnServers: ['https://discovered.example.com'],
      deps: {
        queryEvents: async () => [],
        publishTemplate: async (template) => {
          publishedTemplates.push(template);
          return fakeSigned(template);
        },
        ingestSignedEvent: async () => {},
        updateOwnServers: vi.fn(),
      },
    });

    expect(result).toEqual({
      servers: ['https://discovered.example.com', 'https://upload.iris.to'],
      preservedExistingCount: 1,
    });
  });

  test('removes a single discovered server while preserving remaining published servers', async () => {
    const publishedTemplates: EventTemplate[] = [];
    const updatedOwn = vi.fn();

    const result = await removeDiscoveredBlossomServer({
      pubkey: PUBKEY,
      urlToRemove: 'https://remove-me.example.com/',
      cachedOwnServers: ['https://remove-me.example.com', 'https://keep-me.example.com'],
      deps: {
        queryEvents: async () => [
          {
            id: '22'.repeat(32),
            pubkey: PUBKEY,
            kind: BLOSSOM_SERVER_LIST_KIND,
            created_at: 1000,
            tags: [
              ['server', 'https://remove-me.example.com'],
              ['server', 'https://keep-me.example.com'],
            ],
          },
        ],
        publishTemplate: async (template) => {
          publishedTemplates.push(template);
          return fakeSigned(template);
        },
        ingestSignedEvent: async () => {},
        updateOwnServers: updatedOwn,
      },
    });

    expect(result.servers).toEqual(['https://keep-me.example.com']);
    expect(publishedTemplates[0].tags).toEqual([
      ['alt', 'File servers used by the user'],
      ['server', 'https://keep-me.example.com'],
    ]);
    expect(updatedOwn).toHaveBeenCalledWith(['https://keep-me.example.com']);
  });
});
