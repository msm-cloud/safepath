import { Platform } from 'react-native';

import { createLocationService } from '@/lib/location-service-rules';

// The app-wide instance; live-sharing.ts and location-history.ts register
// their drivers with it.
export const locationService = createLocationService();

export type ForegroundServiceText = {
  notificationTitle: string;
  notificationBody: string;
};

// JavaScript has no direct view of the service, but Android lists its
// notification for exactly as long as it runs in the foreground. A swiped
// or blocked notification reads as not running, which costs one restart.
async function isServiceNotificationShown(titles: string[]): Promise<boolean> {
  const Notifications = await import('expo-notifications');
  const presented = await Notifications.getPresentedNotificationsAsync();
  return presented.some(({ request }) => titles.includes(request.content.title ?? ''));
}

// `titles` are the service notification titles in every app language, since
// the running one may predate a language change.
export async function checkLocationService(titles: string[]): Promise<void> {
  if (Platform.OS !== 'android') return;
  try {
    await locationService.checkHealth(() => isServiceNotificationShown(titles));
  } catch (err) {
    console.warn('[location-service] health check failed:', err);
  }
}
