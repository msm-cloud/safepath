// Tests for the location-history snapshot throttle. Run with
// `pnpm test:mobile`.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  isSnapshotDue,
  recordSnapshotIfDue,
  SNAPSHOT_INTERVAL_MS,
  snapshotTime,
} from '../lib/location-history-throttle.ts';

const MIN = 60 * 1000;
const T0 = Date.parse('2026-10-10T13:33:21.000Z');

describe('snapshotTime', () => {
  it("is the fix's own time", () => {
    assert.equal(snapshotTime(T0, T0 + 2 * MIN), T0);
  });

  it('is never later than now', () => {
    assert.equal(snapshotTime(T0 + MIN, T0), T0);
  });
});

describe('isSnapshotDue', () => {
  it('records the first fix', () => {
    assert.equal(isSnapshotDue(T0, 0), true);
  });

  it('records a fix one interval after the last', () => {
    assert.equal(isSnapshotDue(T0 + SNAPSHOT_INTERVAL_MS, T0), true);
  });

  it('allows a fix that lands a little early', () => {
    assert.equal(isSnapshotDue(T0 + SNAPSHOT_INTERVAL_MS - 20 * 1000, T0), true);
  });

  it('skips a fix well inside the interval', () => {
    assert.equal(isSnapshotDue(T0 + 2 * MIN, T0), false);
  });

  // 19:38:21 fix handled at 19:40:20, next fix at 19:43:21: spacing is
  // measured from the 19:38:21 fix, so the 19:43:21 one is recorded.
  it('keeps the 5-minute cadence when a batch reaches JS late', () => {
    const lateBatchFix = snapshotTime(T0 + 5 * MIN, T0 + 7 * MIN);
    assert.equal(isSnapshotDue(T0 + 10 * MIN, lateBatchFix), true);
  });

  it('skips an older fix delivered after a newer one', () => {
    assert.equal(isSnapshotDue(T0 - MIN, T0), false);
  });
});

describe('recordSnapshotIfDue', () => {
  function makeStore(save: () => Promise<boolean>) {
    let last = 0;
    return {
      getLast: async () => last,
      setLast: async (time: number) => {
        last = time;
      },
      save,
    };
  }

  it('keeps the stamp after a save', async () => {
    const store = makeStore(async () => true);
    await recordSnapshotIfDue(T0, store);
    assert.equal(await store.getLast(), T0);
  });

  it('lets the next fix retry after a failed save', async () => {
    const results = [false, true];
    let saves = 0;
    const store = makeStore(async () => {
      saves += 1;
      return results.shift() ?? false;
    });
    await recordSnapshotIfDue(T0, store);
    assert.equal(await store.getLast(), 0);
    await recordSnapshotIfDue(T0 + 30 * 1000, store);
    assert.equal(await store.getLast(), T0 + 30 * 1000);
    assert.equal(saves, 2);
  });

  it('takes the stamp back when the save throws', async () => {
    const store = makeStore(async () => {
      throw new Error('offline');
    });
    await assert.rejects(recordSnapshotIfDue(T0, store));
    assert.equal(await store.getLast(), 0);
  });

  it('leaves a newer stamp alone when an older save fails', async () => {
    const newer = T0 + 10 * MIN;
    const store = makeStore(async () => {
      await store.setLast(newer);
      return false;
    });
    await recordSnapshotIfDue(T0, store);
    assert.equal(await store.getLast(), newer);
  });

  it('does not save while a save for the same snapshot is running', async () => {
    let finish: (saved: boolean) => void = () => {};
    let saves = 0;
    const store = makeStore(() => {
      saves += 1;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const first = recordSnapshotIfDue(T0, store);
    await new Promise((resolve) => setImmediate(resolve));
    await recordSnapshotIfDue(T0 + 30 * 1000, store);
    finish(true);
    await first;
    assert.equal(saves, 1);
  });

  it('saves one point per interval from 30-second fixes', async () => {
    let saves = 0;
    const store = makeStore(async () => {
      saves += 1;
      return true;
    });
    for (let t = 0; t < 60 * MIN; t += 30 * 1000) await recordSnapshotIfDue(T0 + t, store);
    assert.equal(saves, 14);
  });
});
