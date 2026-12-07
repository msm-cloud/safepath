import { useEffect } from 'react';
import { AppState } from 'react-native';

import { useAuth } from '@/lib/auth-context';
import { useLanguage } from '@/lib/language-context';
import { flushLiveUploads } from '@/lib/live-sharing';
import { flushHistoryUploads, setLocationHistoryNotificationText } from '@/lib/location-history';
import { checkLocationService } from '@/lib/location-service';
import { translations } from '@/lib/translations';

const SERVICE_TITLES = [
  ...Object.values(translations.liveSharingNotificationTitle),
  ...Object.values(translations.locationHistoryNotificationTitle),
];

// Lets the native side register that the app is in the foreground, and the
// Home reconcile run first, before looking at the service.
const CHECK_DELAY_MS = 2000;

// Checks on every return to the app, on any screen, that the location
// service is really running, and sends any queued location points.
// Renders nothing.
export default function LocationServiceHealth() {
  const { session } = useAuth();
  const { t } = useLanguage();
  const userId = session?.user.id;

  const notificationTitle = t('locationHistoryNotificationTitle');
  const notificationBody = t('locationHistoryNotificationBody');

  useEffect(() => {
    setLocationHistoryNotificationText({ notificationTitle, notificationBody });
  }, [notificationTitle, notificationBody]);

  useEffect(() => {
    if (!userId) return;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cancel = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const schedule = () => {
      cancel();
      timer = setTimeout(() => {
        void checkLocationService(SERVICE_TITLES);
        // Points that couldn't be sent while the phone was asleep or offline.
        void flushHistoryUploads();
        void flushLiveUploads();
      }, CHECK_DELAY_MS);
    };

    if (AppState.currentState === 'active') schedule();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') schedule();
      else cancel();
    });

    return () => {
      cancel();
      subscription.remove();
    };
  }, [userId]);

  return null;
}
