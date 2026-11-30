// Type-only, so it is erased and never loads the module in Expo Go.
import type { NotificationResponse } from 'expo-notifications';
import { useRouter } from 'expo-router';
import { useEffect } from 'react';

import { notificationsUnavailable } from '@/lib/notifications';
import { isAlertNotificationData, registerForPushNotifications } from '@/lib/push-notifications';

// Mounted app-wide while a guardian is signed in. Registers this device for
// alert pushes and opens the alerts on Home when one is tapped, including
// the tap that launched the app. Renders nothing.
export default function GuardianPushNotifications() {
  const router = useRouter();

  useEffect(() => {
    if (notificationsUnavailable()) return;

    let cancelled = false;
    const subscriptions: { remove(): void }[] = [];

    void registerForPushNotifications();

    (async () => {
      const Notifications = await import('expo-notifications');
      if (cancelled) return;

      // Home plays its own looping alarm while the app is open, so a push
      // arriving in the foreground only shows, without a second sound.
      Notifications.setNotificationHandler({
        handleNotification: async () => ({
          shouldShowBanner: true,
          shouldShowList: true,
          shouldPlaySound: false,
          shouldSetBadge: false,
        }),
      });

      const openAlert = (response: NotificationResponse) => {
        if (isAlertNotificationData(response.notification.request.content.data)) {
          router.navigate('/(guardian)');
        }
      };

      subscriptions.push(
        Notifications.addNotificationResponseReceivedListener(openAlert),
        // A rotated FCM token means a new Expo token; store it right away.
        Notifications.addPushTokenListener(() => {
          void registerForPushNotifications();
        })
      );

      const launchResponse = await Notifications.getLastNotificationResponseAsync();
      if (cancelled || !launchResponse) return;
      openAlert(launchResponse);
      // Otherwise signing out and back in would replay the same tap.
      Notifications.clearLastNotificationResponse();
    })();

    return () => {
      cancelled = true;
      for (const subscription of subscriptions) subscription.remove();
    };
  }, [router]);

  return null;
}
