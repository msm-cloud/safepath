// The location-history snapshot throttle, with no Expo or Supabase
// dependency so `pnpm test:mobile` can load it directly.

// One snapshot per 5 minutes, from either write path.
export const SNAPSHOT_INTERVAL_MS = 5 * 60 * 1000;

// How often the OS is asked for a fix. Far shorter than the snapshot
// interval because a sleeping phone delivers long-interval requests late;
// the throttle below still decides what is saved. Batching stays off:
// expo-location sets the maximum delay to this same interval, and Android
// only batches from twice the interval up.
export const FIX_REQUEST_INTERVAL_MS = 30 * 1000;

// Slack on the throttle check. The OS delivers the 5-minute task updates
// with a little jitter either way, so a strict `< SNAPSHOT_INTERVAL_MS`
// check drops any fix that lands just early and the next write waits for
// the following update — a 10-minute gap instead of 5.
const SNAPSHOT_THROTTLE_SLACK_MS = 30 * 1000;

// The time a fix counts as taken: its own timestamp, never later than now,
// so a fix stamped in the future can't hold back the ones after it.
export function snapshotTime(fixTimestamp: number, now: number): number {
  return Math.min(fixTimestamp, now);
}

// Spacing is measured between fixes, not between the moments the handler
// ran. Android can hand a batch to JS minutes after the fix was taken;
// measuring from then would drop the next on-time fix.
export function isSnapshotDue(fixTime: number, lastSnapshotTime: number): boolean {
  return fixTime - lastSnapshotTime >= SNAPSHOT_INTERVAL_MS - SNAPSHOT_THROTTLE_SLACK_MS;
}

export type SnapshotStore = {
  getLast: () => Promise<number>;
  setLast: (time: number) => Promise<void>;
  // Resolves false if the point was neither saved nor queued for upload.
  save: () => Promise<boolean>;
};

// Stamps before saving so two fixes arriving close together can't both get
// through. A failed save takes its own stamp back so the next fix retries,
// instead of leaving a double-length gap.
export async function recordSnapshotIfDue(fixTime: number, store: SnapshotStore): Promise<void> {
  const previous = await store.getLast();
  if (!isSnapshotDue(fixTime, previous)) return;
  await store.setLast(fixTime);

  let saved = false;
  try {
    saved = await store.save();
  } finally {
    if (!saved && (await store.getLast()) === fixTime) await store.setLast(previous);
  }
}
