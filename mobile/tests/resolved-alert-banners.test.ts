// Tests for the guardian's recently-resolved alert banners. Storage is an
// in-memory fake. Run with `pnpm test:mobile`.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { KeyValueStorage } from '../lib/key-value-storage.ts';
import {
  createDismissedBannerStore,
  DISMISSED_BANNERS_KEY,
  isRecentlyResolved,
  recentlyResolvedCutoff,
  RECENTLY_RESOLVED_WINDOW_MS,
} from '../lib/resolved-alert-banners.ts';

const NOW = Date.parse('2026-11-30T10:00:00.000Z');
const MINUTE = 60 * 1000;

function memoryStorage(): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: async (key) => data.get(key) ?? null,
    setItem: async (key, value) => {
      data.set(key, value);
    },
    getAllKeys: async () => [...data.keys()],
    multiRemove: async (keys) => {
      for (const key of keys) data.delete(key);
    },
  };
}

function minutesAgo(n: number): string {
  return new Date(NOW - n * MINUTE).toISOString();
}

describe('isRecentlyResolved', () => {
  it('is false for an active alert', () => {
    assert.equal(isRecentlyResolved({ status: 'active', resolved_at: null }, NOW), false);
  });

  it('is true for an alert resolved within the window', () => {
    assert.equal(isRecentlyResolved({ status: 'resolved', resolved_at: minutesAgo(1) }, NOW), true);
    assert.equal(
      isRecentlyResolved({ status: 'false_alarm', resolved_at: minutesAgo(59) }, NOW),
      true
    );
  });

  it('is false once the window has passed or the time is missing', () => {
    assert.equal(
      isRecentlyResolved({ status: 'resolved', resolved_at: minutesAgo(61) }, NOW),
      false
    );
    assert.equal(isRecentlyResolved({ status: 'resolved', resolved_at: null }, NOW), false);
    assert.equal(isRecentlyResolved({ status: 'resolved', resolved_at: 'garbage' }, NOW), false);
  });
});

describe('recentlyResolvedCutoff', () => {
  it('is one window before now', () => {
    assert.equal(Date.parse(recentlyResolvedCutoff(NOW)), NOW - RECENTLY_RESOLVED_WINDOW_MS);
  });
});

describe('createDismissedBannerStore', () => {
  it('remembers dismissed alerts', async () => {
    const store = createDismissedBannerStore(memoryStorage(), () => NOW);
    await store.dismiss('a1');
    await store.dismiss('a2');
    assert.deepEqual([...(await store.load())].sort(), ['a1', 'a2']);
  });

  it('prunes dismissals older than the window on write', async () => {
    const storage = memoryStorage();
    let clock = NOW - RECENTLY_RESOLVED_WINDOW_MS - MINUTE;
    const store = createDismissedBannerStore(storage, () => clock);
    await store.dismiss('old');
    clock = NOW;
    await store.dismiss('new');
    assert.deepEqual([...(await store.load())], ['new']);
  });

  it('treats unreadable storage as nothing dismissed', async () => {
    const storage = memoryStorage();
    storage.data.set(DISMISSED_BANNERS_KEY, '{not json');
    const store = createDismissedBannerStore(storage);
    assert.equal((await store.load()).size, 0);

    const failing: KeyValueStorage = {
      ...storage,
      getItem: async () => {
        throw new Error('boom');
      },
      setItem: async () => {
        throw new Error('boom');
      },
    };
    const failingStore = createDismissedBannerStore(failing, () => NOW);
    assert.equal((await failingStore.load()).size, 0);
    await failingStore.dismiss('a1');
  });
});
