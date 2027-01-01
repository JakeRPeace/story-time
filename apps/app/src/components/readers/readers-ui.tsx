import type { ReactNode } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';

import { ThemedText } from '@/components/themed-text';
import { BookplateCard } from '@/components/ui/bookplate-card';
import { LinenButton } from '@/components/ui/linen-button';
import { BookshelfMaxWidth, FontFamily, FontStyle, Palette, Radii, SpacingScale, Tactile } from '@/constants/theme';
import { addSafeAreaInset } from '@/lib/safe-area-content';

export type ReadersAccess = 'loading' | 'parent' | 'restricted';
export type ReaderActionVariant = 'primary' | 'secondary' | 'outline' | 'destructive' | 'tertiary';

export function ReadersPage({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <SafeAreaView style={styles.page} edges={['left', 'right']}>
      <KeyboardAvoidingView
        style={styles.page}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={[
            styles.scrollContent,
            { paddingBottom: addSafeAreaInset(SpacingScale.xxxl, insets.bottom) },
          ]}
          keyboardShouldPersistTaps="handled">
          <View style={styles.content}>{children}</View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

export function ReaderPageHeading({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <View style={styles.heading}>
      <ThemedText type="title" accessibilityRole="header" style={styles.title}>{title}</ThemedText>
      <ThemedText themeColor="textSecondary" style={styles.subtitle}>{subtitle}</ThemedText>
    </View>
  );
}

export function ReaderSectionHeading({ children }: { children: ReactNode }) {
  return <ThemedText type="subtitle" accessibilityRole="header" style={styles.sectionHeading}>{children}</ThemedText>;
}

export function ReaderCard({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return <BookplateCard style={[styles.card, style]}>{children}</BookplateCard>;
}

export function ReaderNotice({ children, tone = 'info' }: { children: ReactNode; tone?: 'info' | 'error' }) {
  return (
    <View style={[styles.notice, tone === 'error' && styles.errorNotice]}>
      <ThemedText accessibilityLiveRegion="polite" style={[styles.noticeText, tone === 'error' && styles.errorText]}>
        {children}
      </ThemedText>
    </View>
  );
}

export function ReaderActionButton({
  label,
  onPress,
  variant = 'secondary',
  accessibilityLabel,
  accessibilityHint,
  disabled = false,
  busy = false,
  testID,
}: {
  label: string;
  onPress: () => void;
  variant?: ReaderActionVariant;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  disabled?: boolean;
  busy?: boolean;
  testID?: string;
}) {
  const linenVariant = variant === 'primary'
    ? 'primary'
    : variant === 'secondary'
      ? 'meadow'
      : variant === 'destructive'
        ? 'destructive'
        : variant === 'tertiary'
          ? 'quiet'
          : 'secondary';

  return (
    <LinenButton
      label={label}
      variant={linenVariant}
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled, busy }}
      aria-disabled={disabled}
      disabled={disabled}
      testID={testID}
      onPress={onPress}
      style={styles.actionButton}
    />
  );
}

export function ReadersUnavailableScreen({ onBack }: { onBack: () => void }) {
  return (
    <ReadersPage>
      <ReaderCard>
        <ThemedText type="subtitle" accessibilityRole="header" style={styles.cardTitle}>
          Readers aren’t available yet.
        </ThemedText>
        <ReaderActionButton label="Back" variant="outline" onPress={onBack} />
      </ReaderCard>
    </ReadersPage>
  );
}

export function ReaderAccessMessage({ access, onBack }: { access: ReadersAccess; onBack: () => void }) {
  const message = access === 'loading'
    ? 'Checking who can manage Readers for this Bookshelf…'
    : 'Only the Parent for this Bookshelf can view Readers or invitation options.';

  return (
    <ReaderCard>
      <ThemedText type="subtitle" accessibilityRole="header" style={styles.cardTitle}>
        {access === 'loading' ? 'Just a moment' : 'For Parents'}
      </ThemedText>
      <ThemedText>{message}</ThemedText>
      {access !== 'loading' && (
        <ReaderActionButton label="Back to Bookshelf" variant="outline" onPress={onBack} />
      )}
    </ReaderCard>
  );
}

export const readersUiStyles = StyleSheet.create({
  section: { gap: SpacingScale.cardGap },
  cardContent: { gap: SpacingScale.sm },
  cardTitle: { color: Palette.leaf },
  readerName: { color: Palette.inkStrong, fontFamily: FontFamily.bodySemiBold, fontWeight: '600', fontSize: 15, lineHeight: 21 },
  readerEmail: { color: Palette.muted, fontSize: 13.5, lineHeight: 20 },
  readerTile: {
    width: 44,
    height: 44,
    borderRadius: 10,
    backgroundColor: Palette.thumbPersonal,
    alignItems: 'center',
    justifyContent: 'center',
  },
  readerTileLetter: {
    color: Palette.thumbPersonalInk,
    fontFamily: FontFamily.displaySemiBold,
    fontSize: 20,
    lineHeight: 24,
  },
  readerIdentityRow: { flexDirection: 'row', alignItems: 'center', gap: SpacingScale.md, flex: 1 },
  statusRow: { flexWrap: 'wrap', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: SpacingScale.md },
  statusPill: {
    minHeight: 26,
    justifyContent: 'center',
    paddingHorizontal: SpacingScale.md,
    paddingVertical: 4,
    borderRadius: Radii.pill,
    backgroundColor: Palette.meadowTint,
  },
  statusPillText: { color: Palette.meadowInk, fontSize: 12.5, lineHeight: 16, fontWeight: '600', fontFamily: FontFamily.bodySemiBold },
  pendingPill: { backgroundColor: Palette.vellum },
  pendingPillText: { color: Palette.chestnut },
  expiredPill: { backgroundColor: Palette.stop },
  expiredPillText: { color: Palette.errorInk },
  removedPill: { backgroundColor: Palette.stop },
  removedPillText: { color: Palette.errorInk },
  removedReaderName: { color: Palette.muted, ...FontStyle.bodySemiBold },
  actionRow: { flexDirection: 'row', flexWrap: 'wrap', gap: SpacingScale.sm },
  previewCard: { backgroundColor: Palette.meadowTint, borderColor: Palette.sageWash },
  fieldGroup: { gap: SpacingScale.xs },
  fieldLabel: { color: Palette.inkStrong, ...FontStyle.bodySemiBold },
  textInput: {
    ...Tactile?.insetField,
    color: Palette.inkStrong,
    fontFamily: FontFamily.body,
    fontSize: 16,
    lineHeight: 24,
  },
  textInputInvalid: { borderColor: Palette.errorInk, borderTopColor: Palette.errorInk },
  fieldHelp: { color: Palette.muted, fontSize: 13.5, lineHeight: 20 },
  fieldError: { color: Palette.errorInk, ...FontStyle.bodySemiBold, fontSize: 14, lineHeight: 21 },
  checkboxList: { gap: SpacingScale.sm },
  checkbox: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: SpacingScale.md,
    paddingHorizontal: SpacingScale.md,
    paddingVertical: SpacingScale.sm + 2,
    borderWidth: 1,
    borderColor: Palette.hairline,
    borderRadius: 12,
    borderCurve: 'continuous',
    backgroundColor: Palette.card,
  },
  checkboxSelected: { borderColor: Palette.moss, backgroundColor: Palette.sageSoft },
  checkboxBox: {
    width: 22,
    height: 22,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1.5,
    borderColor: Palette.insetTopBorder,
    borderRadius: 6,
    backgroundColor: Palette.card,
  },
  checkboxBoxSelected: { borderColor: Palette.moss, backgroundColor: Palette.moss },
  checkmark: {
    width: 6,
    height: 11,
    marginBottom: 2,
    borderRightWidth: 2,
    borderBottomWidth: 2,
    borderColor: Palette.card,
    transform: [{ rotate: '45deg' }],
  },
  checkboxLabel: { flex: 1, color: Palette.inkStrong },
  previewList: { gap: SpacingScale.sm },
});

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: Palette.parchment },
  scroll: { flex: 1 },
  scrollContent: {
    alignItems: 'center',
    paddingHorizontal: SpacingScale.gutter,
    paddingTop: SpacingScale.xl,
    paddingBottom: SpacingScale.xxxl,
  },
  content: { width: '100%', maxWidth: BookshelfMaxWidth, gap: SpacingScale.xl },
  heading: { gap: SpacingScale.xs },
  title: { color: Palette.leaf },
  subtitle: { fontSize: 15, lineHeight: 23, color: Palette.muted, fontFamily: FontFamily.body },
  sectionHeading: { color: Palette.leaf },
  cardTitle: { color: Palette.leaf },
  card: {
    borderRadius: 13,
    borderCurve: 'continuous',
    gap: SpacingScale.md,
    padding: SpacingScale.lg,
  },
  actionButton: {
    flexGrow: 1,
    minWidth: SpacingScale.touchTarget,
  },
  notice: {
    paddingVertical: SpacingScale.md,
    paddingHorizontal: SpacingScale.lg,
    borderWidth: 0,
    borderLeftWidth: 3,
    borderLeftColor: Palette.sage,
    borderRadius: 13,
    borderCurve: 'continuous',
    backgroundColor: Palette.meadowTint,
  },
  errorNotice: { borderLeftColor: Palette.errorInk, backgroundColor: Palette.errorTint },
  noticeText: { color: Palette.meadowInk, ...FontStyle.bodyMedium, lineHeight: 22 },
  errorText: { color: Palette.errorInk },
});
