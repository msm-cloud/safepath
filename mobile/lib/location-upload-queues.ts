import AsyncStorage from '@react-native-async-storage/async-storage';

import { DEFAULT_RETENTION_HOURS } from '@/lib/location-history-retention';
import { supabase } from '@/lib/supabase';
import { createUploadQueue, type QueueStorage } from '@/lib/upload-queue';

// The two on-device queues for location points that failed to upload (see
// upload-queue.ts), plus the account they belong to.

const HISTORY_QUEUE_KEY = 'safepath.locationUploads.history';
const LIVE_QUEUE_KEY = 'safepath.locationUploads.live';
const OWNER_KEY = 'safepath.locationUploads.ownerId';
const HISTORY_KEEP_HOURS_KEY = 'safepath.locationHistory.keepHours';

const HOUR_MS = 60 * 60 * 1000;
const BATCH_SIZE = 50;

// 24 hours of 5-minute snapshots.
const HISTORY_MAX_ITEMS = 288;

// The server deletes live points after 2 hours, so older ones are useless.
const LIVE_MAX_AGE_MS = 2 * HOUR_MS;
// 2 hours of 12-second fixes.
const LIVE_MAX_ITEMS = 600;

export type HistoryPayload = { lat: number; lng: number };
export type LivePayload = { sessionId: string; lat: number; lng: number };

function asyncStorageQueue(key: string): QueueStorage {
  return {
    read: () => AsyncStorage.getItem(key),
    write: (raw) => AsyncStorage.setItem(key, raw),
    remove: () => AsyncStorage.removeItem(key),
  };
}

export async function getHistoryKeepHours(): Promise<number> {
  try {
    const hours = Number(await AsyncStorage.getItem(HISTORY_KEEP_HOURS_KEY));
    return hours > 0 ? hours : DEFAULT_RETENTION_HOURS;
  } catch {
    return DEFAULT_RETENTION_HOURS;
  }
}

export async function setHistoryKeepHours(hours: number): Promise<void> {
  try {
    await AsyncStorage.setItem(HISTORY_KEEP_HOURS_KEY, String(hours));
  } catch {
    // Non-fatal: the default keep time applies until the next refresh.
  }
}

export const historyUploadQueue = createUploadQueue<HistoryPayload>({
  storage: asyncStorageQueue(HISTORY_QUEUE_KEY),
  maxItems: HISTORY_MAX_ITEMS,
  batchSize: BATCH_SIZE,
  maxAgeMs: async () => (await getHistoryKeepHours()) * HOUR_MS,
});

export const liveUploadQueue = createUploadQueue<LivePayload>({
  storage: asyncStorageQueue(LIVE_QUEUE_KEY),
  maxItems: LIVE_MAX_ITEMS,
  batchSize: BATCH_SIZE,
  maxAgeMs: async () => LIVE_MAX_AGE_MS,
});

export type UploadUser = { userId: string; signedIn: boolean };

// The account to record a point under. Offline for longer than the access
// token lasts, getSession() can come back empty while the person is still
// signed in; the last account seen on this device is used then, and its
// points wait in the queue until a session confirms who is signed in.
export async function resolveUploadUser(): Promise<UploadUser | null> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (session) {
    try {
      await AsyncStorage.setItem(OWNER_KEY, session.user.id);
    } catch {
      // Non-fatal: only matters for the offline fallback below.
    }
    return { userId: session.user.id, signedIn: true };
  }
  try {
    const owner = await AsyncStorage.getItem(OWNER_KEY);
    return owner ? { userId: owner, signedIn: false } : null;
  } catch {
    return null;
  }
}

// Sign-out and account deletion: nothing recorded under this account may
// be uploaded later, under it or anyone else.
export async function clearLocationUploads(): Promise<void> {
  await Promise.all([historyUploadQueue.clear(), liveUploadQueue.clear()]);
  await AsyncStorage.multiRemove([OWNER_KEY, HISTORY_KEEP_HOURS_KEY]);
}
