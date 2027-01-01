import { Link } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { ReaderAvatar, StoryCover } from '@/components/bookshelf/story-card';
import { ThemedText } from '@/components/themed-text';
import { HoldProgressFill, MotionTokens, MotionView, StoryReveal, usePressSpring } from '@/components/ui/motion';
import { FontFamily, Palette, Radii, Shadows, SpacingScale } from '@/constants/theme';
import type { StorySummary } from '@/data/story-repository';
import { hapticLightImpact, hapticSuccess } from '@/lib/haptics';

const HOLD_EXIT_MS = 2000;
const HINT_DURATION_MS = 2200;

/**
 * Calm midnight bedtime Bookshelf view for young listeners: large clothbound covers,
 * Reader faces, zero adult controls, and a 2-second hold-to-exit lock pill.
 */
export function StoryTimeView({
  bookshelfId,
  childName,
  stories,
  newStoryIds,
  onExit,
}: {
  bookshelfId: string;
  childName?: string;
  stories: readonly StorySummary[];
  newStoryIds?: Readonly<Record<string, true>>;
  onExit: () => void;
}) {
  const heading = childName?.trim() ? `${childName.trim()}’s Story Time` : 'Story Time';

  return (
    <View style={styles.container}>
      <StoryReveal distance={8} duration={MotionTokens.durationBase} style={styles.header}>
        <ThemedText type="title" accessibilityRole="header" style={styles.heading}>
          {heading}
        </ThemedText>
        <ThemedText type="tagline" style={styles.subtitle}>
          Tap a Story to watch &amp; listen
        </ThemedText>
      </StoryReveal>

      <View style={styles.grid}>
        {stories.map((story, index) => (
          <StoryReveal
            key={story.id}
            delay={Math.min(index * MotionTokens.staggerStep, MotionTokens.staggerCap)}
            distance={8}
            duration={MotionTokens.durationBase}
            style={styles.gridCell}>
            <StoryTimeCard
              story={story}
              bookshelfId={bookshelfId}
              isNew={Boolean(newStoryIds && Object.hasOwn(newStoryIds, story.id))}
            />
          </StoryReveal>
        ))}
      </View>

      <View style={styles.lockFooter}>
        <HoldToExitButton onExit={onExit} />
      </View>
    </View>
  );
}

function StoryTimeCard({
  story,
  bookshelfId,
  isNew,
}: {
  story: StorySummary;
  bookshelfId: string;
  isNew: boolean;
}) {
  const spring = usePressSpring({ scaleTo: 0.965, translateY: 1.5 });
  const a11yLabel = [
    story.title,
    `read by ${story.readerName}`,
    isNew ? 'new' : undefined,
  ].filter(Boolean).join(', ');

  return (
    <Link
      href={{ pathname: '/story/[id]', params: { id: story.id, bookshelfId, storyTime: '1' } }}
      asChild>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={a11yLabel}
        onPressIn={spring.onPressIn}
        onPressOut={spring.onPressOut}
        style={({ pressed }) => [styles.cardTarget, pressed && styles.pressed]}>
        <MotionView style={[styles.card, spring.animatedStyle]}>
          <View style={styles.coverWrap}>
            <StoryCover story={story} size="large" />
            {isNew ? (
              <View style={styles.newBadge}>
                <View style={styles.newDot} />
                <ThemedText type="smallBold" maxFontSizeMultiplier={1.35} style={styles.newBadgeText}>New</ThemedText>
              </View>
            ) : null}
          </View>
          <ThemedText style={styles.cardTitle} numberOfLines={2}>
            {story.title}
          </ThemedText>
          <View style={styles.readerRow}>
            <ReaderAvatar
              name={story.readerName}
              nameMissing={story.readerNameMissing}
              imageUrl={story.readerImageUrl}
              avatarKey={story.readerAvatarKey}
            />
            <ThemedText type="small" style={styles.readerName} numberOfLines={1}>
              {story.readerName}
            </ThemedText>
          </View>
        </MotionView>
      </Pressable>
    </Link>
  );
}

function HoldToExitButton({ onExit }: { onExit: () => void }) {
  const [holding, setHolding] = useState(false);
  const [showHint, setShowHint] = useState(false);
  const holdSpring = usePressSpring({ scaleTo: 0.965, translateY: 1 });
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdingRef = useRef(false);

  function clearHoldTimer() {
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }

  useEffect(() => () => {
    clearHoldTimer();
    if (hintTimerRef.current) {
      clearTimeout(hintTimerRef.current);
      hintTimerRef.current = null;
    }
  }, []);

  function startHold() {
    if (holdingRef.current) return;
    holdingRef.current = true;
    if (hintTimerRef.current) {
      clearTimeout(hintTimerRef.current);
      hintTimerRef.current = null;
    }
    setShowHint(false);
    setHolding(true);
    holdSpring.onPressIn();
    hapticLightImpact();

    holdTimerRef.current = setTimeout(() => {
      clearHoldTimer();
      holdingRef.current = false;
      setHolding(false);
      holdSpring.onPressOut();
      hapticSuccess();
      onExit();
    }, HOLD_EXIT_MS);
  }

  function cancelHold() {
    if (!holdingRef.current) return;
    clearHoldTimer();
    holdingRef.current = false;
    setHolding(false);
    holdSpring.onPressOut();
    setShowHint(true);
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
    hintTimerRef.current = setTimeout(() => {
      setShowHint(false);
      hintTimerRef.current = null;
    }, HINT_DURATION_MS);
  }

  const label = holding
    ? 'Keep holding to exit…'
    : showHint
      ? 'Hold for 2 seconds to exit Story Time'
      : 'Hold 2s to exit Story Time';

  const exitImmediately = () => {
    clearHoldTimer();
    holdingRef.current = false;
    setHolding(false);
    holdSpring.onPressOut();
    hapticSuccess();
    onExit();
  };

  const webKeyProps = {
    onKeyDown: (event: { key?: string; preventDefault?: () => void }) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault?.();
        exitImmediately();
      }
    },
  };

  return (
    <Pressable
      testID="story-time-exit-hold"
      accessibilityRole="button"
      accessibilityLabel="Exit Story Time"
      accessibilityHint="Press and hold for 2 seconds to return to Adult View"
      accessibilityActions={[{ name: 'activate', label: 'Exit Story Time' }]}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === 'activate') exitImmediately();
      }}
      pressRetentionOffset={24}
      onPressIn={startHold}
      onPressOut={cancelHold}
      {...(webKeyProps as object)}
      style={styles.lockTarget}>
      <MotionView style={[styles.lockPill, holdSpring.animatedStyle]}>
        <HoldProgressFill
          active={holding}
          durationMs={HOLD_EXIT_MS}
          color="rgba(189, 155, 125, 0.36)"
        />
        <View style={styles.lockContent} pointerEvents="none">
          <View style={styles.padlock} accessible={false}>
            <View style={styles.padlockShackle} />
            <View style={styles.padlockBody} />
          </View>
          <ThemedText type="smallBold" maxFontSizeMultiplier={1.35} style={styles.lockText}>
            {label}
          </ThemedText>
        </View>
      </MotionView>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: {
    flexGrow: 1,
    gap: SpacingScale.xl,
  },
  header: {
    alignItems: 'center',
    gap: SpacingScale.xs,
    paddingTop: SpacingScale.sm,
  },
  heading: {
    color: Palette.playerInk,
    textAlign: 'center',
    fontSize: 30,
    lineHeight: 36,
  },
  subtitle: {
    color: Palette.playerMuted,
    textAlign: 'center',
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SpacingScale.md,
    justifyContent: 'flex-start',
  },
  gridCell: {
    flexBasis: '46%',
    flexGrow: 1,
    maxWidth: '48%',
  },
  cardTarget: {
    minHeight: SpacingScale.touchTarget,
    minWidth: SpacingScale.touchTarget,
  },
  pressed: {
    opacity: 0.94,
  },
  card: {
    alignItems: 'center',
    gap: SpacingScale.sm,
    paddingVertical: SpacingScale.md + 2,
    paddingHorizontal: SpacingScale.sm + 2,
    borderRadius: Radii.xl,
    borderCurve: 'continuous',
    backgroundColor: 'rgba(249, 245, 236, 0.08)',
    borderWidth: 1,
    borderColor: 'rgba(189, 155, 125, 0.35)',
    ...Shadows?.card,
  },
  coverWrap: {
    position: 'relative',
    alignItems: 'center',
    justifyContent: 'center',
  },
  newBadge: {
    position: 'absolute',
    top: -6,
    right: -10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: SpacingScale.sm,
    paddingVertical: 2,
    borderRadius: Radii.pill,
    backgroundColor: Palette.biscuitTint,
    borderWidth: 1,
    borderColor: Palette.bevelStrong,
  },
  newDot: {
    width: 6,
    height: 6,
    borderRadius: Radii.pill,
    backgroundColor: Palette.brass,
  },
  newBadgeText: {
    fontSize: 11,
    lineHeight: 14,
    color: Palette.chestnut,
  },
  cardTitle: {
    color: Palette.playerInk,
    fontFamily: FontFamily.displaySemiBold,
    fontSize: 18,
    lineHeight: 22,
    textAlign: 'center',
    minHeight: 44,
  },
  readerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: SpacingScale.xs + 2,
    maxWidth: '100%',
  },
  readerName: {
    color: Palette.bevelStrong,
    flexShrink: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  lockFooter: {
    marginTop: 'auto',
    alignItems: 'center',
    paddingTop: SpacingScale.lg,
  },
  lockTarget: {
    maxWidth: '100%',
  },
  lockPill: {
    minHeight: 48,
    minWidth: 220,
    maxWidth: '100%',
    borderRadius: Radii.pill,
    backgroundColor: 'rgba(249, 245, 236, 0.1)',
    borderWidth: 1,
    borderColor: 'rgba(249, 245, 236, 0.22)',
    overflow: 'hidden',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: SpacingScale.lg,
    paddingVertical: SpacingScale.sm,
    position: 'relative',
  },
  lockContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SpacingScale.sm,
  },
  padlock: {
    width: 12,
    height: 14,
    alignItems: 'center',
    justifyContent: 'flex-end',
  },
  padlockShackle: {
    width: 8,
    height: 6,
    borderTopLeftRadius: 4,
    borderTopRightRadius: 4,
    borderWidth: 1.5,
    borderBottomWidth: 0,
    borderColor: Palette.playerMuted,
    marginBottom: -1,
  },
  padlockBody: {
    width: 12,
    height: 8,
    borderRadius: 2,
    backgroundColor: Palette.playerMuted,
  },
  lockText: {
    color: Palette.playerMuted,
    fontSize: 13,
    lineHeight: 18,
  },
});
