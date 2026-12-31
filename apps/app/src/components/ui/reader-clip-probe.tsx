import { requireOptionalNativeModule } from 'expo';
import { useEffect, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { Palette, Radii, SpacingScale } from '@/constants/theme';

type ProbeModule = {
  check(): Promise<'imported' | 'restored' | 'missing' | 'invalid' | 'retry'>;
  reset(): Promise<'reset' | 'retry'>;
};

const messages = {
  checking: 'Checking this iPhone…',
  imported: 'New handoff verified. The app saved a receipt and cleared the App Clip marker.',
  restored: 'Previous receipt found. This confirms persistence only. Reset before a new install test.',
  missing: 'No marker or receipt found.',
  invalid: 'Unexpected test data. The handoff could not be verified.',
  retry: 'Storage unavailable. Unlock this iPhone and retry.',
  reset: 'Test marker and receipt cleared.',
  unavailable: 'Use a debug build with the native probe installed.',
};

export function ReaderClipProbe() {
  const [status, setStatus] = useState<keyof typeof messages>('checking');
  const [visible, setVisible] = useState(true);
  const running = useRef(false);

  async function run(operation: keyof ProbeModule) {
    if (running.current) return;
    running.current = true;
    setStatus('checking');
    try {
      const probe = requireOptionalNativeModule<ProbeModule>('ReaderClipProbe');
      setStatus(probe?.[operation] ? await probe[operation]() : 'unavailable');
    } catch {
      setStatus('retry');
    } finally {
      running.current = false;
    }
  }

  useEffect(() => { void run('check'); }, []);

  return (
    <Modal visible={visible} transparent onRequestClose={() => setVisible(false)}>
      <View style={styles.backdrop}>
        <View style={styles.panel} accessibilityViewIsModal>
          <ScrollView>
            <Text accessibilityRole="header" style={styles.title}>App Clip installation test</Text>
            <Text accessibilityLiveRegion="polite" style={styles.body}>{messages[status]}</Text>
            {status !== 'unavailable' && status !== 'checking' && (
              <>
                <Pressable accessibilityRole="button" onPress={() => void run('check')} style={styles.button}>
                  <Text style={styles.label}>Check again</Text>
                </Pressable>
                <Pressable accessibilityRole="button" onPress={() => void run('reset')} style={styles.button}>
                  <Text style={styles.label}>Reset test</Text>
                </Pressable>
              </>
            )}
            <Pressable accessibilityRole="button" onPress={() => setVisible(false)} style={styles.button}>
              <Text style={styles.label}>Close</Text>
            </Pressable>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'center', padding: SpacingScale.xl, backgroundColor: 'rgba(0,0,0,0.45)' },
  panel: { maxHeight: '80%', padding: SpacingScale.xl, backgroundColor: Palette.card, borderRadius: Radii.xl },
  title: { fontSize: 22, color: Palette.leaf, fontWeight: '600' },
  body: { fontSize: 16, lineHeight: 24, color: Palette.ink, marginVertical: SpacingScale.lg },
  button: { minHeight: SpacingScale.touchTarget, justifyContent: 'center', alignItems: 'center' },
  label: { color: Palette.moss, fontSize: 16, fontWeight: '600' },
});
