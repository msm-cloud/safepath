// Tests for the offline location upload queue and the history keep time.
// Run with `pnpm test:mobile`.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_RETENTION_HOURS, historyKeepHours } from '../lib/location-history-retention.ts';
import {
  createUploadQueue,
  type QueuedPoint,
  type QueueStorage,
  type UploadOutcome,
  uploadErrorOutcome,
} from '../lib/upload-queue.ts';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-12-06T05:28:04.000Z');
const ALICE = 'alice-id';
const BOB = 'bob-id';

type Payload = { lat: number };

function memoryStorage(initial: string | null = null): QueueStorage & { raw: () => string | null } {
  let value = initial;
  return {
    read: async () => value,
    write: async (raw) => {
      value = raw;
    },
    remove: async () => {
      value = null;
    },
    raw: () => value,
  };
}

function makeQueue(
  options: {
    storage?: QueueStorage;
    maxItems?: number;
    batchSize?: number;
    maxAgeMs?: number | (() => number);
    now?: () => number;
  } = {}
) {
  const storage = options.storage ?? memoryStorage();
  const maxAge = options.maxAgeMs ?? 24 * HOUR;
  return createUploadQueue<Payload>({
    storage,
    maxItems: options.maxItems ?? 100,
    batchSize: options.batchSize ?? 50,
    maxAgeMs: async () => (typeof maxAge === 'function' ? maxAge() : maxAge),
    now: options.now ?? (() => T0 + HOUR),
  });
}

function point(minutes: number, userId = ALICE, group = userId): QueuedPoint<Payload> {
  return { userId, group, recordedAt: T0 + minutes * MIN, payload: { lat: minutes } };
}

// Records every batch it is given and answers from a script of outcomes
// ('sent' once the script runs out).
function recorder(script: UploadOutcome[] = []) {
  const batches: QueuedPoint<Payload>[][] = [];
  const send = async (batch: QueuedPoint<Payload>[]): Promise<UploadOutcome> => {
    batches.push(batch);
    return script.shift() ?? 'sent';
  };
  const sentTimes = () => batches.flat().map((p) => p.recordedAt);
  return { send, batches, sentTimes };
}

describe('uploadErrorOutcome', () => {
  it('retries a failed fetch, which has no code', () => {
    assert.equal(uploadErrorOutcome(''), 'retry');
    assert.equal(uploadErrorOutcome(undefined), 'retry');
    assert.equal(uploadErrorOutcome(null), 'retry');
  });

  it('retries PostgREST connection and JWT errors', () => {
    for (const code of ['PGRST000', 'PGRST002', 'PGRST301', 'PGRST303']) {
      assert.equal(uploadErrorOutcome(code), 'retry', code);
    }
  });

  it('retries Postgres connection, resource and shutdown errors', () => {
    for (const code of ['08006', '40001', '53300', '57P01']) {
      assert.equal(uploadErrorOutcome(code), 'retry', code);
    }
  });

  it('drops points the database rejects', () => {
    for (const code of ['42501', '23503', '23514', '22P02', 'PGRST204']) {
      assert.equal(uploadErrorOutcome(code), 'drop', code);
    }
  });
});

describe('flush', () => {
  it('sends points oldest first with their original timestamps', async () => {
    const queue = makeQueue();
    await queue.enqueue(point(10));
    await queue.enqueue(point(0));
    await queue.enqueue(point(5));
    const { send, sentTimes } = recorder();

    const result = await queue.flush(ALICE, send);

    assert.deepEqual(sentTimes(), [T0, T0 + 5 * MIN, T0 + 10 * MIN]);
    assert.deepEqual(result, { sent: 3, dropped: 0, remaining: 0 });
    assert.equal(await queue.size(), 0);
  });

  it('stops at the first retry and keeps that batch and the rest', async () => {
    const queue = makeQueue({ batchSize: 1 });
    for (const m of [0, 5, 10]) await queue.enqueue(point(m));
    const { send, sentTimes } = recorder(['sent', 'retry']);

    const result = await queue.flush(ALICE, send);

    assert.deepEqual(sentTimes(), [T0, T0 + 5 * MIN]);
    assert.deepEqual(result, { sent: 1, dropped: 0, remaining: 2 });

    const next = recorder();
    await queue.flush(ALICE, next.send);
    assert.deepEqual(next.sentTimes(), [T0 + 5 * MIN, T0 + 10 * MIN]);
  });

  it('drops a rejected batch and carries on with the next', async () => {
    const queue = makeQueue();
    await queue.enqueue(point(0, ALICE, 'session-a'));
    await queue.enqueue(point(5, ALICE, 'session-b'));
    const { send, batches } = recorder(['drop', 'sent']);

    const result = await queue.flush(ALICE, send);

    assert.equal(batches.length, 2);
    assert.deepEqual(result, { sent: 1, dropped: 1, remaining: 0 });
  });

  it('sends in batches that never mix groups', async () => {
    const queue = makeQueue({ batchSize: 2 });
    await queue.enqueue(point(0, ALICE, 'a'));
    await queue.enqueue(point(1, ALICE, 'a'));
    await queue.enqueue(point(2, ALICE, 'a'));
    await queue.enqueue(point(3, ALICE, 'b'));
    const { send, batches } = recorder();

    await queue.flush(ALICE, send);

    assert.deepEqual(
      batches.map((b) => b.map((p) => p.group)),
      [['a', 'a'], ['a'], ['b']]
    );
  });

  it('saves progress after each batch', async () => {
    const storage = memoryStorage();
    const queue = makeQueue({ storage, batchSize: 1 });
    for (const m of [0, 5]) await queue.enqueue(point(m));
    let storedDuringSecondSend: string | null = null;
    let calls = 0;

    await queue.flush(ALICE, async () => {
      calls += 1;
      if (calls === 2) storedDuringSecondSend = storage.raw();
      return 'sent';
    });

    const remaining = JSON.parse(storedDuringSecondSend ?? '[]') as QueuedPoint<Payload>[];
    assert.deepEqual(
      remaining.map((p) => p.recordedAt),
      [T0 + 5 * MIN]
    );
  });

  it('sends nothing from an empty queue', async () => {
    const queue = makeQueue();
    const { send, batches } = recorder();
    assert.deepEqual(await queue.flush(ALICE, send), { sent: 0, dropped: 0, remaining: 0 });
    assert.equal(batches.length, 0);
  });
});

describe('ownership', () => {
  it("never uploads another account's points", async () => {
    const queue = makeQueue();
    await queue.enqueue(point(0, ALICE));
    await queue.enqueue(point(5, BOB));
    await queue.enqueue(point(10, ALICE));
    const { send, batches } = recorder();

    const result = await queue.flush(BOB, send);

    assert.deepEqual(
      batches.flat().map((p) => p.userId),
      [BOB]
    );
    assert.deepEqual(result, { sent: 1, dropped: 2, remaining: 0 });
  });

  it("drops the other account's points instead of keeping them for later", async () => {
    const queue = makeQueue();
    await queue.enqueue(point(0, ALICE));

    await queue.flush(BOB, recorder().send);
    const later = recorder();
    await queue.flush(ALICE, later.send);

    assert.equal(later.batches.length, 0);
    assert.equal(await queue.size(), 0);
  });

  it('keeps the queue when the owner flushes while still offline', async () => {
    const queue = makeQueue();
    await queue.enqueue(point(0, ALICE));

    await queue.flush(ALICE, recorder(['retry']).send);

    assert.equal(await queue.size(), 1);
  });
});

describe('clear (sign-out, account deletion, history off)', () => {
  it('empties the queue and removes the stored copy', async () => {
    const storage = memoryStorage();
    const queue = makeQueue({ storage });
    for (const m of [0, 5, 10]) await queue.enqueue(point(m));

    await queue.clear();

    assert.equal(storage.raw(), null);
    assert.equal(await queue.size(), 0);
  });

  it('leaves nothing to upload for the next account to sign in', async () => {
    const queue = makeQueue();
    await queue.enqueue(point(0, ALICE));
    await queue.clear();
    const { send, batches } = recorder();

    await queue.flush(BOB, send);
    await queue.flush(ALICE, send);

    assert.equal(batches.length, 0);
  });

  it('waits for a flush in progress, so a cleared point is never sent afterwards', async () => {
    const queue = makeQueue({ batchSize: 1 });
    for (const m of [0, 5]) await queue.enqueue(point(m));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sent: number[] = [];

    const flushing = queue.flush(ALICE, async (batch) => {
      await gate;
      sent.push(...batch.map((p) => p.recordedAt));
      return 'retry';
    });
    const clearing = queue.clear();
    release();
    await Promise.all([flushing, clearing]);

    assert.equal(await queue.size(), 0);
    assert.deepEqual(sent, [T0]);
  });
});

describe('limits', () => {
  it('drops the oldest points once the queue is full', async () => {
    const queue = makeQueue({ maxItems: 3 });
    for (const m of [0, 5, 10, 15, 20]) await queue.enqueue(point(m));
    const { send, sentTimes } = recorder();

    await queue.flush(ALICE, send);

    assert.deepEqual(sentTimes(), [T0 + 10 * MIN, T0 + 15 * MIN, T0 + 20 * MIN]);
  });

  it('drops points older than the maximum age', async () => {
    const queue = makeQueue({ maxAgeMs: 2 * HOUR, now: () => T0 + 2 * HOUR + 7 * MIN });
    for (const m of [0, 5, 10]) await queue.enqueue(point(m));
    const { send, sentTimes } = recorder();

    const result = await queue.flush(ALICE, send);

    assert.deepEqual(sentTimes(), [T0 + 10 * MIN]);
    assert.equal(result.remaining, 0);
  });

  it('follows a keep time that changes between operations', async () => {
    let keep = 24 * HOUR;
    const queue = makeQueue({ maxAgeMs: () => keep, now: () => T0 + 7 * HOUR });
    for (const m of [0, 120, 300]) await queue.enqueue(point(m));

    keep = 6 * HOUR;
    const { send, sentTimes } = recorder();
    await queue.flush(ALICE, send);

    assert.deepEqual(sentTimes(), [T0 + 120 * MIN, T0 + 300 * MIN]);
  });
});

describe('storage', () => {
  it('reads damaged data as an empty queue', async () => {
    for (const raw of ['not json', '{"a":1}', '42', 'null']) {
      const queue = makeQueue({ storage: memoryStorage(raw) });
      assert.equal(await queue.size(), 0, raw);
    }
  });

  it('skips stored entries that are not points', async () => {
    const good = point(5);
    const raw = JSON.stringify([
      { userId: '', recordedAt: T0, group: 'x', payload: {} },
      { userId: ALICE, recordedAt: 'soon', group: ALICE, payload: {} },
      { userId: ALICE, recordedAt: T0, payload: {} },
      good,
    ]);
    const queue = makeQueue({ storage: memoryStorage(raw) });
    const { send, sentTimes } = recorder();

    await queue.flush(ALICE, send);

    assert.deepEqual(sentTimes(), [good.recordedAt]);
  });

  it('never sends a point twice when two flushes start together', async () => {
    const queue = makeQueue();
    for (const m of [0, 5, 10]) await queue.enqueue(point(m));
    const { send, sentTimes } = recorder();

    await Promise.all([queue.flush(ALICE, send), queue.flush(ALICE, send)]);

    assert.deepEqual(sentTimes(), [T0, T0 + 5 * MIN, T0 + 10 * MIN]);
  });

  it('keeps every point when fixes are queued at the same moment', async () => {
    const queue = makeQueue();
    await Promise.all([0, 5, 10].map((m) => queue.enqueue(point(m))));
    assert.equal(await queue.size(), 3);
  });
});

describe('historyKeepHours', () => {
  it('is the default with no retention set', () => {
    assert.equal(historyKeepHours([]), DEFAULT_RETENTION_HOURS);
  });

  it('is the longest retention across links', () => {
    assert.equal(
      historyKeepHours([{ retention_hours: 6 }, { retention_hours: 72 }, { retention_hours: 24 }]),
      72
    );
  });

  it('can be shorter than the default, like the server purge', () => {
    assert.equal(historyKeepHours([{ retention_hours: 6 }]), 6);
  });

  it('ignores values that are not a positive number of hours', () => {
    assert.equal(historyKeepHours([{ retention_hours: 0 }, { retention_hours: Number.NaN }]), 24);
  });
});
