import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Linking, Modal, Platform, ScrollView, View } from 'react-native';

import Button from '@/components/ui/Button';
import Card from '@/components/ui/Card';
import IconTile from '@/components/ui/IconTile';
import Text from '@/components/ui/Text';
import {
  BackgroundLocationDisclosureContext,
  type BackgroundLocationPurpose,
} from '@/lib/background-location-disclosure';
import { useLanguage } from '@/lib/language-context';
import { PRIVACY_POLICY_URL } from '@/lib/privacy';
import type { TranslationKey } from '@/lib/translations';
import { useTheme } from '@/theme';

const LOCATION_ICON = { ios: 'location.fill', android: 'location_on', web: 'location_on' } as const;

const PURPOSE_KEYS: Record<BackgroundLocationPurpose, TranslationKey> = {
  liveSharing: 'backgroundLocationDisclosureLiveSharing',
  locationHistory: 'backgroundLocationDisclosureLocationHistory',
  guardianLocationHistory: 'backgroundLocationDisclosureGuardianLocationHistory',
};

// Mounted once at the root, around the navigator, so every screen that
// turns on a background location feature shares one dialog.
export function BackgroundLocationDisclosureProvider({ children }: { children: ReactNode }) {
  const [purpose, setPurpose] = useState<BackgroundLocationPurpose | null>(null);
  const pending = useRef<((accepted: boolean) => void) | null>(null);

  const show = useCallback(
    (next: BackgroundLocationPurpose) =>
      new Promise<boolean>((resolve) => {
        // A second request replaces the first, which counts as declined.
        pending.current?.(false);
        pending.current = resolve;
        setPurpose(next);
      }),
    []
  );

  const answer = useCallback((accepted: boolean) => {
    const resolve = pending.current;
    pending.current = null;
    setPurpose(null);
    resolve?.(accepted);
  }, []);

  useEffect(
    () => () => {
      pending.current?.(false);
      pending.current = null;
    },
    []
  );

  return (
    <BackgroundLocationDisclosureContext.Provider value={show}>
      {children}
      {purpose && <DisclosureModal purpose={purpose} onAnswer={answer} />}
    </BackgroundLocationDisclosureContext.Provider>
  );
}

function DisclosureModal({
  purpose,
  onAnswer,
}: {
  purpose: BackgroundLocationPurpose;
  onAnswer: (accepted: boolean) => void;
}) {
  const { t } = useLanguage();
  const { colors, spacing } = useTheme();
  const points: TranslationKey[] = [
    'backgroundLocationDisclosureNotification',
    Platform.OS === 'ios'
      ? 'backgroundLocationDisclosureNextStepIos'
      : 'backgroundLocationDisclosureNextStepAndroid',
  ];

  return (
    <Modal visible transparent animationType="fade" onRequestClose={() => onAnswer(false)}>
      {/* The whole card scrolls, so long Bangla text or a large font size
          never pushes the buttons off screen. */}
      <ScrollView
        style={{ backgroundColor: colors.overlay }}
        contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: spacing.xl }}
        bounces={false}
      >
        <Card>
          <View style={{ gap: spacing.md }}>
            <IconTile icon={LOCATION_ICON} tone="primarySoft" />
            <Text variant="title" accessibilityRole="header">
              {t('backgroundLocationDisclosureTitle')}
            </Text>
            <Text variant="body">{t(PURPOSE_KEYS[purpose])}</Text>
            <View style={{ gap: spacing.sm }}>
              {points.map((key) => (
                <View key={key} style={{ flexDirection: 'row', gap: spacing.sm }}>
                  <Text variant="body" color="primary">
                    •
                  </Text>
                  <Text variant="body" color="textSecondary" style={{ flex: 1 }}>
                    {t(key)}
                  </Text>
                </View>
              ))}
            </View>
            {PRIVACY_POLICY_URL !== '' && (
              <Text
                variant="caption"
                weight="bold"
                accessibilityRole="link"
                onPress={() => void Linking.openURL(PRIVACY_POLICY_URL)}
                style={{ textDecorationLine: 'underline' }}
              >
                {t('privacyPolicyLink')}
              </Text>
            )}
            <View style={{ gap: spacing.sm, marginTop: spacing.sm }}>
              <Button
                title={t('backgroundLocationDisclosureContinue')}
                variant="primary"
                onPress={() => onAnswer(true)}
              />
              <Button
                title={t('backgroundLocationDisclosureNotNow')}
                variant="ghost"
                onPress={() => onAnswer(false)}
              />
            </View>
          </View>
        </Card>
      </ScrollView>
    </Modal>
  );
}
