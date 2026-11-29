import type { KeyValueStorage } from '@/lib/key-value-storage';

// A guardian whose app was closed while an alert was raised and resolved
// would otherwise never learn it happened. Home therefore also loads alerts
// resolved within this window and shows them as a quiet banner. Free of
// React Native imports so it can be unit tested under plain Node.

export const RECENTLY_RESOLVED_WINDOW_MS = 60 * 60 * 1000;

export const DISMISSED_BANNERS_KEY = 'safepath:resolvedAlertBanners:dismissed';

export type AlertStatusRow = {
  status: string;
  resolved_at: string | null;
};

export function recentlyResolvedCutoff(nowMs: number): string {
  return new Date(nowMs - RECENTLY_RESOLVED_WINDOW_MS).toISOString();
}

export function isRecentlyResolved(row: AlertStatusRow, nowMs: number): boolean {
  if (row.status === 'active' || !row.resolved_at) return false;
  const resolvedMs = new Date(row.resolved_at).getTime();
  return Number.isFinite(resolvedMs) && nowMs - resolvedMs <= RECENTLY_RESOLVED_WINDOW_MS;
}

// Alert id -> when it was dismissed. Entries older than the window can no
// longer match a banner, so they are pruned on every write.
type DismissedMap = Record<string, number>;

function parse(raw: string | null): DismissedMap {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const result: DismissedMap = {};
    for (const [id, at] of Object.entries(value)) {
      if (typeof at === 'number') result[id] = at;
    }
    return result;
  } catch {
    return {};
  }
}

function prune(map: DismissedMap, nowMs: number): DismissedMap {
  const result: DismissedMap = {};
  for (const [id, at] of Object.entries(map)) {
    if (nowMs - at <= RECENTLY_RESOLVED_WINDOW_MS) result[id] = at;
  }
  return result;
}

// Per device, not per account: alert ids are globally unique. Storage
// errors are swallowed — at worst a dismissed banner shows once more.
export function createDismissedBannerStore(
  storage: KeyValueStorage,
  clock: () => number = Date.now
) {
  async function read(): Promise<DismissedMap> {
    try {
      return parse(await storage.getItem(DISMISSED_BANNERS_KEY));
    } catch {
      return {};
    }
  }

  return {
    async load(): Promise<Set<string>> {
      return new Set(Object.keys(await read()));
    },

    async dismiss(alertId: string): Promise<void> {
      const nowMs = clock();
      const next = prune(await read(), nowMs);
      next[alertId] = nowMs;
      try {
        await storage.setItem(DISMISSED_BANNERS_KEY, JSON.stringify(next));
      } catch {
        // Best-effort — see above.
      }
    },
  };
}
