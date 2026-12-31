import * as Linking from 'expo-linking';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import {
  authCallbackRemountState,
  clearStoredPendingInvitation,
  firstParam,
  fragmentFromUrl,
} from '@/auth/auth-callback-helpers';
import {
  clearPendingInvitation,
  getPendingInvitationEpoch,
  parseStrictInvitationFragment,
  savePendingInvitation,
} from '@/auth/pending-invitation';
import { getPendingInvitationStorage } from '@/auth/pending-invitation-storage';
import { acknowledgeAppClipInvitation } from '@/auth/reader-clip-handoff';
import {
  clearCapturedWebInvitationToken,
  getWebInvitationCaptureSnapshot,
  subscribeToWebInvitationCapture,
} from '@/auth/web-invitation-capture';
import { isReadersFeatureEnabled } from '@/components/readers/readers-helpers';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { FontStyle, Palette, Radii, SpacingScale, Tactile } from '@/constants/theme';
import { reportClientFailure } from '@/data/client-failure-reporting';

type InviteRouteStatus = 'loading' | 'invalid' | 'readers-unavailable';

export default function InviteRouteScreen() {
  const params = useLocalSearchParams<{ '#'?: string | string[] }>();
  const linkingUrl = Linking.useURL();
  const webInvitationCapture = useSyncExternalStore(
    subscribeToWebInvitationCapture,
    getWebInvitationCaptureSnapshot,
    getWebInvitationCaptureSnapshot,
  );
  const readersEnabled = isReadersFeatureEnabled(process.env.EXPO_PUBLIC_READERS);
  const platformFragment = Platform.OS === 'web'
    ? undefined
    : fragmentFromUrl(linkingUrl);
  const routeFragment = Platform.OS !== 'web' ? firstParam(params['#']) : undefined;
  const incomingToken = Platform.OS === 'web'
    ? webInvitationCapture.token
    : parseStrictInvitationFragment(platformFragment) ?? parseStrictInvitationFragment(routeFragment);
  const [status, setStatus] = useState<InviteRouteStatus>(readersEnabled ? 'loading' : 'readers-unavailable');
  const handledTokenRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!readersEnabled) {
      setStatus('readers-unavailable');
      clearCapturedWebInvitationToken(webInvitationCapture.sequence);
      void clearStoredPendingInvitation();
      return;
    }

    if (!incomingToken) {
      // Wait briefly on native in case initial URL resolves on the next tick.
      const timer = setTimeout(() => {
        if (!handledTokenRef.current) setStatus('invalid');
      }, 300);
      return () => clearTimeout(timer);
    }

    if (handledTokenRef.current === incomingToken) return;
    handledTokenRef.current = incomingToken;
    const epoch = getPendingInvitationEpoch();
    let active = true;

    void (async () => {
      try {
        const storage = getPendingInvitationStorage();
        if (Platform.OS !== 'web' && linkingUrl && parseStrictInvitationFragment(platformFragment)) {
          authCallbackRemountState.consumedNativeFragmentUrl = linkingUrl;
        }
        await savePendingInvitation(incomingToken, storage, Date.now(), epoch);
        if (!active || epoch !== getPendingInvitationEpoch()) return;
        await acknowledgeAppClipInvitation(incomingToken);
        if (!active || epoch !== getPendingInvitationEpoch()) return;
        if (Platform.OS !== 'web') {
          router.setParams({ '#': undefined });
        } else {
          clearCapturedWebInvitationToken(webInvitationCapture.sequence);
        }
        // Navigate internally without putting the token in route parameters.
        router.replace('/auth/callback');
      } catch (error) {
        reportClientFailure({ source: 'invite', phase: 'captureInviteRoute', error });
        try {
          await clearPendingInvitation(getPendingInvitationStorage());
        } catch {
          // Best-effort cleanup on failed capture.
        }
        if (active) setStatus('invalid');
      }
    })();

    return () => {
      active = false;
    };
  }, [incomingToken, linkingUrl, platformFragment, readersEnabled, webInvitationCapture.sequence]);

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right', 'bottom']}>
      <View style={styles.centeredWrap}>
        <ThemedView type="backgroundElement" style={styles.card}>
          {status === 'loading' ? (
            <>
              <ActivityIndicator color={Palette.sageButton} />
              <ThemedText accessibilityLiveRegion="polite" style={styles.status}>
                Opening your invitation…
              </ThemedText>
            </>
          ) : status === 'readers-unavailable' ? (
            <>
              <ThemedText accessibilityLiveRegion="polite" style={styles.status}>
                Readers aren’t available yet.
              </ThemedText>
              <Pressable accessibilityRole="button" onPress={() => router.replace('/')} style={styles.button}>
                <ThemedText style={styles.buttonText}>Go to Your Library</ThemedText>
              </Pressable>
            </>
          ) : (
            <>
              <ThemedText type="title" accessibilityRole="header" style={styles.title}>
                Storytime
              </ThemedText>
              <ThemedText accessibilityLiveRegion="polite" style={styles.status}>
                Open the full link from your message or email. If it has expired, ask the Parent for a new link.
              </ThemedText>
              <Pressable accessibilityRole="button" onPress={() => router.replace('/')} style={styles.button}>
                <ThemedText style={styles.buttonText}>Go to Your Library</ThemedText>
              </Pressable>
            </>
          )}
        </ThemedView>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: Palette.parchment,
  },
  centeredWrap: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: SpacingScale.gutter,
  },
  card: {
    ...Tactile?.bookplateCard,
    width: '100%',
    maxWidth: 440,
    alignSelf: 'center',
    alignItems: 'center',
    gap: SpacingScale.lg,
    padding: SpacingScale.xl,
  },
  title: {
    color: Palette.leaf,
    textAlign: 'center',
  },
  status: {
    color: Palette.ink,
    textAlign: 'center',
  },
  button: {
    ...Tactile?.primaryButtonSurface,
    minHeight: 48,
    justifyContent: 'center',
    alignItems: 'center',
    alignSelf: 'stretch',
    paddingHorizontal: SpacingScale.lg,
    borderRadius: Radii.lg,
  },
  buttonText: {
    color: Palette.card,
    ...FontStyle.bodySemiBold,
    fontSize: 15,
    textAlign: 'center',
  },
});
