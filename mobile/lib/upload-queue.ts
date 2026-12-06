// Offline queue for location points that failed to upload. Points are kept
// on the phone and sent oldest first, with their original timestamps, once
// the network is back. No Expo or Supabase dependency so `pnpm test:mobile`
// can load it directly; the AsyncStorage-backed queues live in
// location-upload-queues.ts.

export type QueuedPoint<P> = {
  // The account the point was recorded under. A point is only ever sent
  // while that same account is signed in.
  userId: string;
  // The fix's own time, epoch ms.
  recordedAt: number;
  // Points from different groups never share a batch, so one rejected
  // group (an ended live-sharing session) can't take others down with it.
  group: string;
  payload: P;
};

// 'retry' keeps the batch and stops the flush; 'drop' discards the batch
// because sending it again can never succeed.
export type UploadOutcome = 'sent' | 'retry' | 'drop';

export type QueueStorage = {
  read: () => Promise<string | null>;
  write: (raw: string) => Promise<void>;
  remove: () => Promise<void>;
};

export type UploadQueueOptions = {
  storage: QueueStorage;
  // Oldest points go first once the queue is full.
  maxItems: number;
  // Rows per insert request.
  batchSize: number;
  // Points older than this are dropped; read on every operation so it can
  // follow a setting that changes.
  maxAgeMs: () => Promise<number>;
  now?: () => number;
};

export type FlushResult = { sent: number; dropped: number; remaining: number };

export type SendBatch<P> = (batch: QueuedPoint<P>[]) => Promise<UploadOutcome>;

export type UploadQueue<P> = {
  enqueue: (point: QueuedPoint<P>) => Promise<void>;
  flush: (userId: string, send: SendBatch<P>) => Promise<FlushResult>;
  clear: () => Promise<void>;
  size: () => Promise<number>;
};

// Errors worth retrying: no network (supabase-js reports a failed fetch with
// an empty code), PostgREST connection and JWT errors, and Postgres
// connection, resource, shutdown and serialization failures. Anything else
// is a rejection by the database (RLS, constraint) that will happen again.
export function uploadErrorOutcome(code: string | null | undefined): 'retry' | 'drop' {
  if (!code) return 'retry';
  if (/^PGRST(0|3)\d\d$/.test(code)) return 'retry';
  if (/^(08|40|53|57)/.test(code)) return 'retry';
  return 'drop';
}

function isQueuedPoint(value: unknown): value is QueuedPoint<unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const point = value as Record<string, unknown>;
  return (
    typeof point.userId === 'string' &&
    point.userId.length > 0 &&
    typeof point.recordedAt === 'number' &&
    Number.isFinite(point.recordedAt) &&
    typeof point.group === 'string' &&
    'payload' in point
  );
}

function parse<P>(raw: string | null): QueuedPoint<P>[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isQueuedPoint) as QueuedPoint<P>[];
  } catch {
    return [];
  }
}

function nextBatch<P>(points: QueuedPoint<P>[], batchSize: number): QueuedPoint<P>[] {
  const first = points[0];
  let end = 1;
  while (
    end < points.length &&
    end < batchSize &&
    points[end].group === first.group &&
    points[end].userId === first.userId
  ) {
    end += 1;
  }
  return points.slice(0, end);
}

export function createUploadQueue<P>(options: UploadQueueOptions): UploadQueue<P> {
  const { storage, maxItems, batchSize } = options;
  const now = options.now ?? Date.now;

  // Every operation runs after the previous one, so two fixes arriving
  // together can't both read the same queue and send a point twice.
  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  }

  async function load(): Promise<{ points: QueuedPoint<P>[]; pruned: boolean }> {
    const stored = parse<P>(await storage.read());
    const oldestAllowed = now() - (await options.maxAgeMs());
    let points = stored.filter((point) => point.recordedAt >= oldestAllowed);
    if (points.length > maxItems) points = points.slice(points.length - maxItems);
    return { points, pruned: points.length !== stored.length };
  }

  async function save(points: QueuedPoint<P>[]): Promise<void> {
    if (points.length === 0) {
      await storage.remove();
    } else {
      await storage.write(JSON.stringify(points));
    }
  }

  return {
    enqueue: (point) =>
      serial(async () => {
        const { points } = await load();
        // Kept in time order; a late-delivered fix slots in where it belongs.
        let index = points.length;
        while (index > 0 && points[index - 1].recordedAt > point.recordedAt) index -= 1;
        points.splice(index, 0, point);
        await save(points.length > maxItems ? points.slice(points.length - maxItems) : points);
      }),

    flush: (userId, send) =>
      serial(async () => {
        const loaded = await load();
        let points = loaded.points;
        let dirty = loaded.pruned;
        let sent = 0;
        let dropped = 0;

        // Never upload another account's points under this one.
        const owned = points.filter((point) => point.userId === userId);
        if (owned.length !== points.length) {
          dropped += points.length - owned.length;
          points = owned;
          dirty = true;
        }

        while (points.length > 0) {
          const batch = nextBatch(points, batchSize);
          const outcome = await send(batch);
          if (outcome === 'retry') break;
          if (outcome === 'sent') sent += batch.length;
          else dropped += batch.length;
          points = points.slice(batch.length);
          // Saved after each batch so a process killed mid-flush doesn't
          // send the same points again.
          await save(points);
          dirty = false;
        }

        if (dirty) await save(points);
        return { sent, dropped, remaining: points.length };
      }),

    clear: () => serial(() => storage.remove()),

    size: () => serial(async () => (await load()).points.length),
  };
}
