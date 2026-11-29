import { useRouter } from 'expo-router';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { useRef, useState } from 'react';
import { type ScrollView, type TextInput, View } from 'react-native';

import Banner from '@/components/ui/Banner';
import Button from '@/components/ui/Button';
import Card from '@/components/ui/Card';
import Input from '@/components/ui/Input';
import Screen from '@/components/ui/Screen';
import Text from '@/components/ui/Text';
import { isDeleteConfirmation } from '@/lib/account-deletion';
import { useAuth } from '@/lib/auth-context';
import { useLanguage } from '@/lib/language-context';
import type { TranslationKey } from '@/lib/translations';
import { useInputScroll } from '@/lib/use-input-scroll';
import { useTheme } from '@/theme';

type Item = { icon: SymbolViewProps['name']; key: TranslationKey };

const PROFILE: Item = {
  icon: { ios: 'person.crop.circle', android: 'account_circle', web: 'account_circle' },
  key: 'deleteAccountItemProfile',
};
const SAFETY: Item = {
  icon: { ios: 'exclamationmark.triangle', android: 'warning', web: 'warning' },
  key: 'deleteAccountItemSafety',
};
const LOCATION: Item = {
  icon: { ios: 'location', android: 'location_on', web: 'location_on' },
  key: 'deleteAccountItemLocation',
};

const ITEMS = {
  user: [
    PROFILE,
    SAFETY,
    LOCATION,
    {
      icon: { ios: 'person.2', android: 'people', web: 'people' },
      key: 'deleteAccountItemLinksUser',
    },
  ],
  guardian: [
    PROFILE,
    LOCATION,
    {
      icon: { ios: 'person.2', android: 'people', web: 'people' },
      key: 'deleteAccountItemLinksGuardian',
    },
  ],
} satisfies Record<'user' | 'guardian', Item[]>;

// Shared between the student ((tabs)/delete-account.tsx) and guardian
// ((guardian)/delete-account.tsx) tab groups. Deletion is immediate, with
// no grace period, so the button stays disabled until DELETE is typed.
// On success AuthProvider signs out and the welcome screen confirms it.
export default function DeleteAccountScreen() {
  const { t } = useLanguage();
  const { role, deleteAccount } = useAuth();
  const { colors, spacing } = useTheme();
  const router = useRouter();

  const [typed, setTyped] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scrollRef = useRef<ScrollView>(null);
  const inputRef = useRef<TextInput>(null);
  const { onInputFocus, onInputBlur } = useInputScroll(scrollRef);

  const isGuardian = role === 'guardian';
  const confirmed = isDeleteConfirmation(typed);

  const handleDelete = async () => {
    if (!confirmed || deleting) return;
    setError(null);
    setDeleting(true);
    const result = await deleteAccount();
    // 'deleted' unmounts this screen with the sign-out.
    if (result === 'deleted') return;
    setDeleting(false);
    setError(
      t(result === 'session_expired' ? 'deleteAccountSessionExpired' : 'deleteAccountFailed')
    );
  };

  return (
    <Screen edges={['bottom']} scrollRef={scrollRef} contentStyle={{ gap: spacing.xl }}>
      <Text variant="h2" accessibilityRole="header" style={{ marginTop: spacing.lg }}>
        {t('deleteAccountTitle')}
      </Text>

      <Card>
        <View style={{ gap: spacing.md }}>
          <Text variant="label">{t('deleteAccountWhatGoes')}</Text>
          {ITEMS[isGuardian ? 'guardian' : 'user'].map(({ icon, key }) => (
            <View key={key} style={{ flexDirection: 'row', gap: spacing.md, alignItems: 'center' }}>
              <SymbolView name={icon} tintColor={colors.textSecondary} size={22} />
              <Text style={{ flex: 1 }}>{t(key)}</Text>
            </View>
          ))}
        </View>
      </Card>

      <Text color="textSecondary">
        {t(isGuardian ? 'deleteAccountLinkedGuardian' : 'deleteAccountLinkedUser')}
      </Text>

      <Banner tone="danger" message={t('deleteAccountIrreversible')} />

      <Input
        ref={inputRef}
        label={t('deleteAccountTypeLabel')}
        value={typed}
        onChangeText={setTyped}
        autoCapitalize="characters"
        autoCorrect={false}
        autoComplete="off"
        returnKeyType="done"
        editable={!deleting}
        onFocus={() => onInputFocus(inputRef)}
        onBlur={() => onInputBlur(inputRef)}
        onSubmitEditing={handleDelete}
      />

      {error && <Banner tone="danger" message={error} />}

      <View style={{ marginTop: 'auto', gap: spacing.md }}>
        <Button
          title={t('deleteAccountConfirmButton')}
          variant="danger"
          disabled={!confirmed}
          loading={deleting}
          loadingTitle={t('deletingAccount')}
          onPress={handleDelete}
        />
        <Button
          title={t('keepAccountButton')}
          variant="secondary"
          disabled={deleting}
          onPress={() => router.navigate('/settings')}
        />
      </View>
    </Screen>
  );
}
