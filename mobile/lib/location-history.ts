import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';

import { devLog } from '@/lib/dev-log';
import { getLiveSharingPermission, hasStartedBackgroundLocationTask } from '@/lib/location';
import {
  FIX_REQUEST_INTERVAL_MS,
  recordSnapshotIfDue,
  snapshotTime,
} from '@/lib/location-history-throttle';
import { historyKeepHours } from '@/lib/location-history-retention';
import { type ForegroundServiceText, locationService } from '@/lib/location-service';
import {
  type HistoryPayload,
  historyUploadQueue,
  resolveUploadUser,
  setHistoryKeepHours,
} from '@/lib/location-upload-queues';
import { supabase } from '@/lib/supabase';
import { type QueuedPoint, type UploadOutcome, uploadErrorOutcome } from '@/lib/upload-queue';

// Recorded live location ("location history") — the device half. Separate
// feature from live-sharing.ts: this records one coarse location snapshot
// every ~5 minutes while the student has the toggle on, into
// public.location_history_points, for a guardian to look back over. Same
// non-covert stance as live sharing — an un-suppressed Android
// foreground-service notification runs the whole time it's recording, and
// the Home card shows a standing banner.
//
// Two write paths, never both feeding a foreground service at once:
//   * Standalone — this module's own tracking, used whenever live sharing
//     is NOT also running. Two sub-modes, chosen by the permission the
//     student granted (same split as live-sharing.ts):
//       - 'background' ("Allow all the time"): an expo-task-manager task
//         plus a Location.startLocationUpdatesAsync foreground
//         service, so snapshots keep coming while the app is closed or the
//         phone is locked.
//       - 'foreground' (only "While using the app"):
//         Location.watchPositionAsync in the app's own JS context, no
//         background task and no notification. Snapshots are taken only
//         while SafePath is open; the Home card shows a warning. This is
//         what keeps a background-permission downgrade (routine on Android
//         11+) from silently killing the whole feature.
//   * Piggyback — while live sharing IS running it already holds a
//     foreground service and streams fixes every ~12s; live-sharing.ts
//     calls maybeRecordHistoryPoint() on each of those, throttled to one
//     write per 5 min, and this module's own task stays stopped. Avoids a
//     second persistent notification. location-service-rules.ts starts and
//     stops the standalone task around that.
//
// UI-agnostic, like live-sharing.ts / sos-trigger.ts — no React, no t().
// The one piece of user-facing text (the notification) is passed in by the
// caller, already translated.
//
// TaskManager.defineTask below runs at module scope, and this module is
// imported from the custom entry point (mobile/index.js) so it is defined
// on every JS launch, headless ones included — same hard requirement and
// reasoning as live-sharing.ts.

export const LOCATION_HISTORY_TASK = 'safepath-location-history';

// Mirrored to AsyncStorage so the headless task and the live-sharing
// piggyback path (either of which can run in a fresh JS context with no
// React state) can read the current state. profiles.location_history_enabled
// stays the real source of truth; the hook keeps this flag in sync.
const ENABLED_KEY = 'safepath.locationHistory.enabled';
const LAST_WRITE_KEY = 'safepath.locationHistory.lastWriteAt';

// Coarser than live sharing's High — a breadcrumb trail doesn't need a hot
// GPS fix, and Balanced leans on the fused/network provider, which is far
// lighter on the battery for a recording that can run for hours.
const HISTORY_ACCURACY = Location.Accuracy.Balanced;

// A delivered fix older than this is dropped rather than recorded — same
// stale "last known location" hazard live-sharing.ts guards against, with
// a looser bound since snapshots are 5 min apart anyway.
const MAX_FIX_AGE_MS = 10 * 60 * 1000;
const MAX_FIX_FUTURE_SKEW_MS = 60 * 1000;

export type LocationHistoryMode = 'background' | 'foreground';

// Whether startLocationHistory() has run in THIS JS process. The native
// hasStartedLocationUpdatesAsync() flag is persisted and survives process
// death, so after an OEM battery-kill it can read `true` while nothing is
// actually running — treat tracking as not active until we've re-issued
// the request ourselves, same as live-sharing.ts.
let trackingStartedThisProcess = false;

// Which sub-mode the standalone path is currently running in (null when
// stopped). Lets isLocationHistoryActive() tell the reconciler when the
// running mode no longer matches the permission the user now has, so it
// can hand over (e.g. background -> foreground after a permission
// downgrade) instead of leaving a dead task in place.
let activeMode: LocationHistoryMode | null = null;

// Foreground-mode watcher subscription (null unless a foreground-mode
// standalone recording is running in this JS context). Background mode
// uses the OS task instead and leaves this null. Same generation-counter
// guard as live-sharing.ts: watchPositionAsync is async, so a stop() that
// runs while a start() is still resolving would otherwise install an
// orphaned watcher that keeps firing.
let foregroundSubscription: Location.LocationSubscription | null = null;
let foregroundWatchGeneration = 0;

async function getEnabledFlag(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(ENABLED_KEY)) === '1';
  } catch {
    return false;
  }
}

// Called by the hook whenever profiles.location_history_enabled changes so
// the two headless write paths above see the current state.
export async function setLocationHistoryEnabledFlag(enabled: boolean): Promise<void> {
  try {
    if (enabled) {
      await AsyncStorage.setItem(ENABLED_KEY, '1');
    } else {
      await AsyncStorage.removeItem(ENABLED_KEY);
      // Turning history off also discards what was recorded but not yet sent.
      await historyUploadQueue.clear();
    }
  } catch {
    // Non-fatal — the DB column is the real source of truth; worst case a
    // headless write is skipped until the hook re-syncs on next focus.
  }
}

async function getLastWriteAt(): Promise<number> {
  try {
    const raw = await AsyncStorage.getItem(LAST_WRITE_KEY);
    return raw ? Number(raw) : 0;
  } catch {
    return 0;
  }
}

async function setLastWriteAt(ts: number): Promise<void> {
  try {
    await AsyncStorage.setItem(LAST_WRITE_KEY, String(ts));
  } catch {
    // Non-fatal — worst case the throttle lets an extra snapshot through.
  }
}

type HistoryPoint = QueuedPoint<HistoryPayload>;

async function sendHistoryBatch(batch: HistoryPoint[]): Promise<UploadOutcome> {
  const { error } = await supabase.from('location_history_points').insert(
    batch.map((point) => ({
      user_id: point.userId,
      lat: point.payload.lat,
      lng: point.payload.lng,
      recorded_at: new Date(point.recordedAt).toISOString(),
    }))
  );
  if (!error) return 'sent';
  const outcome = uploadErrorOutcome(error.code);
  console.warn(
    `[location-history] upload of ${batch.length} failed (${outcome}) — ` +
      `code=${error.code || '?'} message=${error.message}`
  );
  return outcome;
}

// Sends queued points first so they reach the server in time order.
// Resolves the number still waiting.
async function flushHistoryQueue(userId: string): Promise<number> {
  const { sent, dropped, remaining } = await historyUploadQueue.flush(userId, sendHistoryBatch);
  if (sent > 0 || dropped > 0) {
    console.log(
      `[location-history] queue: ${sent} uploaded, ${dropped} dropped, ${remaining} waiting`
    );
  }
  return remaining;
}

// Resolves true once the point is on the server or queued for it.
async function saveHistoryPoint(location: Location.LocationObject): Promise<boolean> {
  const now = Date.now();
  const age = now - location.timestamp;
  if (age > MAX_FIX_AGE_MS || age < -MAX_FIX_FUTURE_SKEW_MS) {
    console.warn(`[location-history] skipped — fix ${Math.round(age / 1000)}s off`);
    return false;
  }

  const user = await resolveUploadUser();
  if (!user) {
    console.warn('[location-history] no signed-in account on this device — skipping');
    return false;
  }

  const point: HistoryPoint = {
    userId: user.userId,
    group: user.userId,
    // The fix's own time, never a future one.
    recordedAt: Math.min(location.timestamp, now),
    payload: { lat: location.coords.latitude, lng: location.coords.longitude },
  };

  // Without a session the insert would go out unauthenticated and be
  // rejected, so the point waits in the queue instead.
  if (user.signedIn && (await flushHistoryQueue(user.userId)) === 0) {
    const outcome = await sendHistoryBatch([point]);
    if (outcome === 'sent') {
      console.log('[location-history] snapshot recorded');
      return true;
    }
    if (outcome === 'drop') return false;
  }

  await historyUploadQueue.enqueue(point);
  console.log('[location-history] snapshot queued for upload');
  return true;
}

// Caches how long the server keeps this account's points, so the headless
// task can drop queued points older than that without a network call.
// Keeps the previous value if the read fails.
export async function refreshHistoryKeepHours(userId: string): Promise<void> {
  const { data, error } = await supabase
    .from('location_history_retention')
    .select('retention_hours')
    .or(
      `and(user_id.eq.${userId},recorded_by_role.eq.user),` +
        `and(guardian_id.eq.${userId},recorded_by_role.eq.guardian)`
    );
  if (error || !data) return;
  await setHistoryKeepHours(historyKeepHours(data));
}

// Sends whatever is queued, e.g. when the app comes back to the foreground.
export async function flushHistoryUploads(): Promise<void> {
  try {
    const user = await resolveUploadUser();
    if (user?.signedIn) await flushHistoryQueue(user.userId);
  } catch (err) {
    console.warn('[location-history] queue flush failed:', err);
  }
}

// Throttled write shared by both paths, spaced by fix time (see
// location-history-throttle.ts).
async function recordThrottled(location: Location.LocationObject): Promise<void> {
  const fixTime = snapshotTime(location.timestamp, Date.now());
  try {
    await recordSnapshotIfDue(fixTime, {
      getLast: getLastWriteAt,
      setLast: setLastWriteAt,
      save: () => saveHistoryPoint(location),
    });
  } catch (err) {
    console.warn('[location-history] snapshot failed, retrying on the next fix:', err);
  }
}

// Called by live-sharing.ts on every live-sharing fix while live sharing
// is running. No-op unless history is enabled; otherwise records at most
// one snapshot per 5 min, so this module's own foreground-service task can
// stay stopped while live sharing already holds one.
export async function maybeRecordHistoryPoint(location: Location.LocationObject): Promise<void> {
  if (!(await getEnabledFlag())) return;
  await recordThrottled(location);
}

devLog(`[location-history] module loaded — registering task ${LOCATION_HISTORY_TASK}`);

TaskManager.defineTask(LOCATION_HISTORY_TASK, async ({ data, error }) => {
  if (error) {
    console.warn('[location-history] task error:', error.message);
    return;
  }
  const locations = (data as { locations?: Location.LocationObject[] } | null)?.locations;
  if (!locations || locations.length === 0) return;
  if (!(await getEnabledFlag())) return;

  await recordThrottled(locations[locations.length - 1]);
});

// Active only if a delivery path is genuinely running in THIS process — a
// foreground watcher we hold a handle to, or an OS task we started (and
// that the native side still reports as started). Pass `mode` to also
// require that running path to be the mode the caller now wants: a
// mismatch (permission downgraded/upgraded since we started) reads as not
// active, so the reconciler re-establishes tracking in the right mode.
export async function isLocationHistoryActive(mode?: LocationHistoryMode): Promise<boolean> {
  const running = foregroundSubscription
    ? true
    : trackingStartedThisProcess && (await hasStartedBackgroundLocationTask(LOCATION_HISTORY_TASK));
  if (!running) return false;
  if (mode && activeMode !== mode) return false;
  return true;
}

// The translated notification text for restarts that no screen asked for.
// Set by LocationServiceHealth, which is mounted for the whole UI lifetime.
let notificationText: ForegroundServiceText | null = null;

export function setLocationHistoryNotificationText(text: ForegroundServiceText): void {
  notificationText = text;
}

async function stopForegroundHistoryWatch(): Promise<void> {
  // Invalidate any startForegroundHistoryWatch still in flight, as well as
  // the subscription we currently hold.
  foregroundWatchGeneration += 1;
  if (foregroundSubscription) {
    foregroundSubscription.remove();
    foregroundSubscription = null;
  }
}

async function startForegroundHistoryWatch(): Promise<void> {
  await stopForegroundHistoryWatch();
  const generation = foregroundWatchGeneration;
  const subscription = await Location.watchPositionAsync(
    {
      accuracy: HISTORY_ACCURACY,
      timeInterval: FIX_REQUEST_INTERVAL_MS,
      // Time-based only — a stationary person still needs a periodic
      // breadcrumb. 0 disables the distance filter.
      distanceInterval: 0,
    },
    (location) => {
      void recordThrottled(location);
    }
  );

  if (generation !== foregroundWatchGeneration) {
    // stopForegroundHistoryWatch (or another start) ran while
    // watchPositionAsync was resolving — this subscription is already
    // orphaned, drop it instead of installing it.
    subscription.remove();
    devLog('[location-history] foreground watcher discarded (superseded before it resolved)');
    return;
  }
  foregroundSubscription = subscription;
  devLog('[location-history] foreground watcher subscribed');
}

// Starts whichever delivery path `mode` calls for. Clears the other path
// first, so switching modes (the user grants "Allow all the time" later,
// or Android downgrades it) is a clean handover.
async function startTracking(
  mode: LocationHistoryMode,
  text: ForegroundServiceText
): Promise<void> {
  await stopTracking();

  if (mode === 'background') {
    await Location.startLocationUpdatesAsync(LOCATION_HISTORY_TASK, {
      accuracy: HISTORY_ACCURACY,
      timeInterval: FIX_REQUEST_INTERVAL_MS,
      // Time-based only — a stationary person still needs a periodic
      // breadcrumb. 0 disables the distance filter.
      distanceInterval: 0,
      pausesUpdatesAutomatically: false,
      showsBackgroundLocationIndicator: true,
      foregroundService: {
        notificationTitle: text.notificationTitle,
        notificationBody: text.notificationBody,
        notificationColor: '#2f95dc',
      },
    });
  } else {
    // No background permission — startLocationUpdatesAsync would throw.
    // Watch from the app's own JS context instead; snapshots stop when the
    // app is backgrounded, which the Home card warns about.
    await startForegroundHistoryWatch();
  }

  trackingStartedThisProcess = true;
  activeMode = mode;
  locationService.noteStarted();
  console.log(`[location-history] standalone tracking started (${mode})`);
}

// Resolves true if an OS task was unregistered.
async function stopTracking(): Promise<boolean> {
  let unregistered = false;
  await stopForegroundHistoryWatch();
  if (await hasStartedBackgroundLocationTask(LOCATION_HISTORY_TASK)) {
    try {
      await Location.stopLocationUpdatesAsync(LOCATION_HISTORY_TASK);
      unregistered = true;
    } catch (err) {
      console.warn('[location-history] failed to stop task:', err);
    }
  }
  trackingStartedThisProcess = false;
  activeMode = null;
  return unregistered;
}

async function restartTracking(): Promise<void> {
  if (!notificationText) return;
  const permission = await getLiveSharingPermission();
  if (permission === 'denied') return;
  await startTracking(permission === 'granted' ? 'background' : 'foreground', notificationText);
}

locationService.setHistory({
  isWanted: getEnabledFlag,
  isActive: () => isLocationHistoryActive(),
  usesService: async () =>
    activeMode === 'background' && (await isLocationHistoryActive('background')),
  stop: stopTracking,
  restart: restartTracking,
});

// No-op if already recording in `mode`, or while live sharing is carrying
// history through the piggyback path.
export function startLocationHistory(
  mode: LocationHistoryMode,
  text: ForegroundServiceText
): Promise<void> {
  return locationService.startHistory(async () => {
    if (await isLocationHistoryActive(mode)) return;
    await startTracking(mode, text);
  });
}

export function stopLocationHistory(): Promise<void> {
  return locationService.stopHistory();
}

// Sign-out teardown: stops recording and forgets this account's headless
// state, so the next account signed in on this device doesn't inherit an
// "enabled" flag (and a recording it never opted into) or a throttle
// timestamp. profiles.location_history_enabled is left alone — it's the
// account's own preference and resumes wherever that account signs in.
export async function resetLocationHistoryOnDevice(): Promise<void> {
  // Cleared before the stop so a health check can't start it again.
  try {
    await AsyncStorage.multiRemove([ENABLED_KEY, LAST_WRITE_KEY]);
  } catch {
    // Non-fatal — the next account's hook re-syncs the enabled flag from
    // its own profile on first focus.
  }
  await stopLocationHistory();
}
