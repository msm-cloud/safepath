import { SymbolView } from 'expo-symbols';
import { Tabs } from 'expo-router';
import { useEffect } from 'react';

import { useClientOnlyValue } from '@/components/useClientOnlyValue';
import { useLanguage } from '@/lib/language-context';
import { useTheme } from '@/theme';
import { tabBarScreenOptions } from '@/theme/navigation';
import { stopLiveSharingOnDevice } from '@/lib/live-sharing';

// The guardian counterpart to app/(tabs)/_layout.tsx — a parallel tab
// group, routed to instead of (tabs) when profile.role === 'guardian' (see
// app/_layout.tsx). Does not touch or reuse any of the student screens.
export default function GuardianTabLayout() {
  const { colors } = useTheme();
  const { t } = useLanguage();

  // Guardians never live-share, and useLiveSharing's reconcile (the only
  // other thing that tears down an orphaned live-sharing task) only runs
  // on the student Home tab. A task still registered here was left behind
  // by a student previously signed in on this device — stop it on the
  // device only; its session belongs to that student, not this guardian.
  useEffect(() => {
    void stopLiveSharingOnDevice();
  }, []);

  return (
    <Tabs
      screenOptions={{
        ...tabBarScreenOptions(colors),
        // Disable the static render of the header on web
        // to prevent a hydration error in React Navigation.
        headerShown: useClientOnlyValue(false, true),
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: t('guardianActiveAlertsTitle'),
          // Home draws its own greeting header, as on the boards.
          headerShown: false,
          tabBarIcon: ({ color }) => (
            <SymbolView
              name={{ ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }}
              tintColor={color}
              size={26}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="past-alerts"
        options={{
          title: t('guardianPastAlertsTitle'),
          tabBarIcon: ({ color }) => (
            <SymbolView
              name={{ ios: 'clock.fill', android: 'history', web: 'history' }}
              tintColor={color}
              size={26}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="invite"
        options={{
          title: t('guardianInviteTitle'),
          tabBarLabel: t('guardianHomeInviteButton'),
          tabBarIcon: ({ color }) => (
            <SymbolView
              name={{ ios: 'person.badge.plus', android: 'person_add', web: 'person_add' }}
              tintColor={color}
              size={26}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="location-history"
        options={{
          title: t('guardianLocationHistoryTitle'),
          tabBarIcon: ({ color }) => (
            <SymbolView
              name={{ ios: 'location.fill', android: 'location_on', web: 'location_on' }}
              tintColor={color}
              size={26}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="share-location"
        options={{
          title: t('guardianShareLocationTitle'),
          // Reachable from Settings via router.push(), not its own tab —
          // same href: null reasoning as change-password/language/etc.
          // below.
          href: null,
        }}
      />
      <Tabs.Screen
        name="settings"
        options={{
          title: t('settingsTitle'),
          tabBarIcon: ({ color }) => (
            <SymbolView
              name={{ ios: 'gearshape.fill', android: 'settings', web: 'settings' }}
              tintColor={color}
              size={26}
            />
          ),
        }}
      />
      <Tabs.Screen
        name="change-password"
        options={{
          title: t('changePasswordLink'),
          // Reachable from Settings via router.push(), not its own tab —
          // same href: null reasoning as (tabs)/_layout.tsx's
          // emergency-contacts screen.
          href: null,
        }}
      />
      <Tabs.Screen
        name="delete-account"
        options={{
          title: t('deleteAccountLink'),
          href: null,
        }}
      />
      <Tabs.Screen
        name="language"
        options={{
          title: t('languageLabel'),
          href: null,
        }}
      />
      <Tabs.Screen
        name="phone-number"
        options={{
          title: t('phonePlaceholder'),
          href: null,
        }}
      />
      <Tabs.Screen
        name="safety-features"
        options={{
          title: t('safetyFeaturesLink'),
          href: null,
        }}
      />
      <Tabs.Screen
        name="tutorial"
        options={{
          title: t('helpAndTutorialLink'),
          href: null,
        }}
      />
    </Tabs>
  );
}
