import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import { Platform } from 'react-native';

import { notificationsUnavailable } from '@/lib/notifications';
import { supabase } from '@/lib/supabase';

// Remote push for guardians (send-alert-push), so an SOS or missed
// check-in reaches them while SafePath is closed. Expo's push service
// relays to FCM on Android. expo-notifications is only ever imported
// dynamically, behind notificationsUnavailable(): see lib/notifications.ts
// for why a static import crashes Expo Go on Android.

// Must match ALERT_CHANNEL_ID in supabase/functions/send-alert-push.
export const ALERT_CHANNEL_ID = 'alerts';

// Stable per installation, so a rotated token replaces this device's row
// instead of adding one. Not tied to the account.
const DEVICE_ID_KEY = 'safepath:push:deviceId';

// Sign-out must not wait on a dead network for this.
const UNREGISTER_TIMEOUT_MS = 5000;

export type PushRegistrationResult = 'registered' | 'unavailable' | 'permission-denied' | 'failed';

function pushPlatform(): 'android' | 'ios' | null {
  if (Platform.OS === 'android' || Platform.OS === 'ios') return Platform.OS;
  return null;
}

function newDeviceId(): string {
  // Uniqueness per install is all that's needed; crypto.randomUUID isn't
  // available on every Hermes build.
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
}

async function deviceId(): Promise<string> {
  const existing = await AsyncStorage.getItem(DEVICE_ID_KEY);
  if (existing) return existing;
  const created = newDeviceId();
  await AsyncStorage.setItem(DEVICE_ID_KEY, created);
  return created;
}

function easProjectId(): string | null {
  const extra = Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined;
  return extra?.eas?.projectId ?? Constants.easConfig?.projectId ?? null;
}

// High importance so the alert sounds, vibrates and shows as a heads-up
// notification even with the app closed. A channel's settings are fixed
// once created; changing them later needs a new channel id.
async function ensureAlertChannel(): Promise<void> {
  if (Platform.OS !== 'android') return;
  const Notifications = await import('expo-notifications');
  await Notifications.setNotificationChannelAsync(ALERT_CHANNEL_ID, {
    name: 'Alerts',
    description: 'SOS and missed check-in alerts from people you look after',
    importance: Notifications.AndroidImportance.MAX,
    sound: 'default',
    enableVibrate: true,
    vibrationPattern: [0, 600, 400, 600, 400, 600],
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
  });
}

// Safe to call on every launch: it refreshes the stored token and its
// updated_at, and moves the device to the signed-in account.
export async function registerForPushNotifications(): Promise<PushRegistrationResult> {
  const platform = pushPlatform();
  if (!platform || notificationsUnavailable()) return 'unavailable';

  const projectId = easProjectId();
  if (!projectId) {
    console.warn('[push] No EAS project id in the app config; push is disabled.');
    return 'unavailable';
  }

  try {
    const Notifications = await import('expo-notifications');
    await ensureAlertChannel();

    const current = await Notifications.getPermissionsAsync();
    const status =
      current.status === 'granted'
        ? current.status
        : (await Notifications.requestPermissionsAsync()).status;
    if (status !== 'granted') return 'permission-denied';

    const { data: token } = await Notifications.getExpoPushTokenAsync({ projectId });
    const { error } = await supabase.rpc('register_push_token', {
      p_token: token,
      p_platform: platform,
      p_device_id: await deviceId(),
    });
    if (error) {
      console.warn('[push] Could not store the push token:', error.message);
      return 'failed';
    }
    return 'registered';
  } catch (err) {
    console.warn('[push] Push registration failed:', err);
    return 'failed';
  }
}

// Called while still signed in, so RLS lets the row be deleted. Best-effort:
// if it fails, the next account to register on this device takes the token
// over (see register_push_token).
export async function unregisterPushToken(userId: string): Promise<void> {
  if (!pushPlatform()) return;
  try {
    const id = await AsyncStorage.getItem(DEVICE_ID_KEY);
    if (!id) return;
    const request = supabase
      .from('push_tokens')
      .delete()
      .eq('user_id', userId)
      .eq('device_id', id)
      .then(({ error }) => {
        if (error) console.warn('[push] Could not remove the push token:', error.message);
      });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, UNREGISTER_TIMEOUT_MS);
    });
    await Promise.race([request, timeout]);
    clearTimeout(timer);
  } catch (err) {
    console.warn('[push] Push token removal failed:', err);
  }
}

export type AlertNotificationData = { type: 'alert'; alertId: string };

export function isAlertNotificationData(value: unknown): value is AlertNotificationData {
  if (!value || typeof value !== 'object') return false;
  const data = value as Record<string, unknown>;
  return data.type === 'alert' && typeof data.alertId === 'string';
}
