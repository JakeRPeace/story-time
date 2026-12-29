import { Stack } from 'expo-router';
import { StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { PlayerLinkButton } from '@/components/player/player-buttons';
import { ThemedText } from '@/components/themed-text';
import { Palette, SpacingScale } from '@/constants/theme';

/** Unknown routes (and the static export's +not-found.html) land here. */
export default function NotFoundScreen() {
  return (
    <>
      <Stack.Screen options={{ title: 'Not found' }} />
      <SafeAreaView style={styles.safeArea} edges={['left', 'right', 'bottom']}>
        <View style={styles.content}>
          <ThemedText type="subtitle" accessibilityRole="header">We couldn’t find this page.</ThemedText>
          <PlayerLinkButton href="/" label="Back to Your Library" />
        </View>
      </SafeAreaView>
    </>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: Palette.parchment },
  content: { flex: 1, gap: SpacingScale.lg, padding: SpacingScale.lg, justifyContent: 'center' },
});
