import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import * as ReactNative from 'react-native';
import type { LayoutChangeEvent, StyleProp, ViewStyle } from 'react-native';

const { Platform, StyleSheet, View } = ReactNative;

const AnimatedApi = ReactNative.Animated;
const EasingApi = ReactNative.Easing;
const AccessibilityApi = ReactNative.AccessibilityInfo;

const CAN_ANIMATE = Boolean(
  typeof AnimatedApi?.Value === 'function' &&
    Boolean(AnimatedApi?.View) &&
    typeof AnimatedApi?.timing === 'function' &&
    typeof AnimatedApi?.spring === 'function' &&
    (Platform.OS !== 'web' || typeof window !== 'undefined'),
);

const USE_NATIVE_DRIVER = Platform.OS !== 'web';
export const MotionView = (CAN_ANIMATE ? AnimatedApi.View : View) as typeof ReactNative.Animated.View;

/**
 * Unified app-wide motion vocabulary (Appllama native motion discipline):
 * - Responsive (finger-driven): critically damped springs that start from live state.
 * - Narrative (system-driven): under 300ms with strong exponential ease-out.
 */
export const MotionTokens = {
  durationFast: 150,
  durationBase: 240,
  durationEmphasis: 280,
  staggerStep: 38,
  staggerCap: 260,
  springSnap: { stiffness: 420, damping: 32, mass: 0.9 },
  springPressIn: { stiffness: 520, damping: 34, mass: 0.75 },
  springPressOut: { stiffness: 360, damping: 28, mass: 0.85 },
  springPop: { stiffness: 380, damping: 22, mass: 0.9 },
} as const;

function easeOutStrong() {
  if (typeof EasingApi?.bezier === 'function') return EasingApi.bezier(0.23, 1, 0.32, 1);
  if (typeof EasingApi?.out === 'function' && EasingApi?.cubic) return EasingApi.out(EasingApi.cubic);
  return undefined;
}

/** `null` until a native read lands. Web can answer synchronously. */
let cachedReducedMotion: boolean | null = null;
let primingReducedMotion = false;

function readWebReducedMotion(): boolean | null {
  if (Platform.OS === 'web' && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  return null;
}

function getInitialReducedMotion(): boolean | null {
  const web = readWebReducedMotion();
  if (web !== null) return web;
  return cachedReducedMotion;
}

function rememberReducedMotion(enabled: boolean) {
  cachedReducedMotion = enabled;
}

/**
 * Reads Reduce Motion as early as possible (app startup, under the splash) so the
 * first painted entrance can begin at its resting pose when the setting is on.
 */
export function primeReducedMotion(): void {
  if (primingReducedMotion || cachedReducedMotion !== null) return;
  if (!CAN_ANIMATE || Platform.OS === 'web' || typeof AccessibilityApi?.isReduceMotionEnabled !== 'function') return;
  primingReducedMotion = true;
  try {
    void AccessibilityApi.isReduceMotionEnabled()
      .then((enabled) => {
        rememberReducedMotion(Boolean(enabled));
      })
      .catch(() => {
        primingReducedMotion = false;
      });
  } catch {
    primingReducedMotion = false;
  }
}

primeReducedMotion();

/**
 * Respects OS-level Reduce Motion on iOS, Android, and Web (`prefers-reduced-motion`).
 * Until the preference is known, motion stays off so the first frame is the resting pose.
 * Safely defaults to static rendering under minimal Node test stubs.
 */
export function useReducedMotion(): boolean {
  const [preference, setPreference] = useState<boolean | null>(getInitialReducedMotion);

  useEffect(() => {
    if (!CAN_ANIMATE) return;

    const publish = (enabled: boolean) => {
      rememberReducedMotion(enabled);
      setPreference(enabled);
    };

    if (Platform.OS === 'web' && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const media = window.matchMedia('(prefers-reduced-motion: reduce)');
      publish(media.matches);
      const onChange = (event: MediaQueryListEvent) => publish(event.matches);
      media.addEventListener?.('change', onChange);
      return () => media.removeEventListener?.('change', onChange);
    }

    if (!AccessibilityApi?.isReduceMotionEnabled) return;
    let mounted = true;
    void AccessibilityApi.isReduceMotionEnabled()
      .then((enabled) => {
        if (mounted) publish(Boolean(enabled));
      })
      .catch(() => {
        if (mounted) publish(false);
      });
    const subscription = AccessibilityApi.addEventListener?.('reduceMotionChanged', (enabled) => {
      if (mounted) publish(Boolean(enabled));
    });
    return () => {
      mounted = false;
      subscription?.remove?.();
    };
  }, []);

  // Unknown stays reduced so a from-frame (opacity 0 / offset) never flashes first.
  return preference !== false;
}

/**
 * Calm storybook entrance: glides swiftly into place with strong ease-out (< 300ms).
 * Resolves immediately with zero motion when Reduce Motion is enabled or during SSR/tests.
 */
export function StoryReveal({
  children,
  delay = 0,
  duration = MotionTokens.durationBase,
  distance = 8,
  scaleFrom,
  style,
}: {
  children: ReactNode;
  delay?: number;
  duration?: number;
  distance?: number;
  scaleFrom?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const reduced = useReducedMotion();
  const [settled, setSettled] = useState(false);
  // Capture initial animation eligibility once so an animated node attached at 0 is
  // never detached later (RN 0.88 Fabric's AnimatedProps.__restoreDefaultValues()
  // reverts detached native-driven props back to their initial mount value).
  const [mountedAnimated] = useState(() => CAN_ANIMATE && !reduced);
  const [progress] = useState(() => (CAN_ANIMATE ? new AnimatedApi.Value(mountedAnimated ? 0 : 1) : null));
  const active = mountedAnimated && !reduced && !settled && progress != null;

  useEffect(() => {
    if (!progress) return;
    if (!active) {
      progress.setValue(1);
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      progress.setValue(1);
      setSettled(true);
    };
    const easing = easeOutStrong();
    const animation = AnimatedApi.timing(progress, {
      toValue: 1,
      duration,
      delay,
      ...(easing ? { easing } : {}),
      useNativeDriver: USE_NATIVE_DRIVER,
    });
    const fallbackTimer = setTimeout(finish, delay + duration + 250);
    animation.start(finish);
    return () => {
      done = true;
      clearTimeout(fallbackTimer);
      animation.stop();
    };
  }, [active, progress, delay, duration]);

  // Keep motionStyle stably attached at progress=1 after settling so RN Fabric never
  // calls restoreDefaultValues() back to the initial mount value. On native, keep
  // opacity untouched (always 1) and glide on transform so content can never hide.
  const motionStyle = mountedAnimated && progress
    ? {
        ...(Platform.OS === 'web' ? { opacity: progress } : {}),
        transform: [
          {
            translateY: progress.interpolate({
              inputRange: [0, 1],
              outputRange: [distance, 0],
            }),
          },
          ...(scaleFrom === undefined
            ? []
            : [{
                scale: progress.interpolate({
                  inputRange: [0, 1],
                  outputRange: [scaleFrom, 1],
                }),
              }]),
        ],
      }
    : null;

  // Always MotionView so settling does not remount focused inputs.
  return <MotionView style={motionStyle ? [style, motionStyle] : style}>{children}</MotionView>;
}

/**
 * Whisper-gentle vertical float (2.5–3px over 4.6s) for decorative storybook illustrations.
 * Pauses completely when Reduce Motion is enabled.
 */
export function GentleFloat({
  children,
  amplitude = 3,
  duration = 4600,
  style,
}: {
  children: ReactNode;
  amplitude?: number;
  duration?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const reduced = useReducedMotion();
  const [drift] = useState(() => (CAN_ANIMATE ? new AnimatedApi.Value(0) : null));
  const active = CAN_ANIMATE && !reduced && drift != null;

  useEffect(() => {
    if (!active || !drift || !AnimatedApi?.loop || !AnimatedApi?.sequence) return;
    const half = Math.max(800, Math.round(duration / 2));
    const easing = EasingApi?.inOut ? EasingApi.inOut(EasingApi.sin) : undefined;
    const loop = AnimatedApi.loop(
      AnimatedApi.sequence([
        AnimatedApi.timing(drift, {
          toValue: 1,
          duration: half,
          ...(easing ? { easing } : {}),
          useNativeDriver: USE_NATIVE_DRIVER,
        }),
        AnimatedApi.timing(drift, {
          toValue: 0,
          duration: half,
          ...(easing ? { easing } : {}),
          useNativeDriver: USE_NATIVE_DRIVER,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [active, drift, duration]);

  const floatStyle = active && drift
    ? {
        transform: [
          {
            translateY: drift.interpolate({
              inputRange: [0, 1],
              outputRange: [0, -amplitude],
            }),
          },
        ],
      }
    : null;

  return <MotionView style={floatStyle ? [style, floatStyle] : style}>{children}</MotionView>;
}

/**
 * Tactile critically-damped spring press physics for buttons and bookplate cards.
 * Keeps the outer Pressable bounding box stable (preserving 44pt/48dp tap targets & `<Link asChild>`)
 * while smoothly depressing the inner visual face (`MotionView`) on press-in and releasing cleanly.
 */
export function usePressSpring({
  scaleTo = 0.97,
  translateY = 1.5,
  disabled = false,
}: {
  scaleTo?: number;
  translateY?: number;
  disabled?: boolean;
} = {}) {
  const reduced = useReducedMotion();
  const active = CAN_ANIMATE && !reduced;
  // 0 is already the resting pose (scale 1, no offset).
  const [press] = useState(() => (CAN_ANIMATE ? new AnimatedApi.Value(0) : null));
  const running = useRef<{ stop: () => void } | null>(null);

  useEffect(() => {
    if (!active) running.current?.stop();
    return () => {
      running.current?.stop();
      running.current = null;
    };
  }, [active]);

  const play = useCallback((toValue: number, springConfig: { stiffness: number; damping: number; mass: number }) => {
    if (!active || !press || typeof AnimatedApi?.spring !== 'function') return;
    running.current?.stop();
    const animation = AnimatedApi.spring(press, {
      toValue,
      ...springConfig,
      useNativeDriver: USE_NATIVE_DRIVER,
    });
    running.current = animation;
    animation.start();
  }, [active, press]);

  const onPressIn = useCallback(() => {
    if (disabled) return;
    play(1, MotionTokens.springPressIn);
  }, [disabled, play]);

  const onPressOut = useCallback(() => {
    play(0, MotionTokens.springPressOut);
  }, [play]);

  const animatedStyle = active && press
    ? {
        transform: [
          {
            scale: press.interpolate({
              inputRange: [0, 1],
              outputRange: [1, scaleTo],
            }),
          },
          {
            translateY: press.interpolate({
              inputRange: [0, 1],
              outputRange: [0, translateY],
            }),
          },
        ],
      }
    : undefined;

  return {
    onPressIn,
    onPressOut,
    animatedStyle,
  };
}

/**
 * Crisp spring pop for momentary beats like the 3-2-1 recording countdown.
 * Includes a subtle expanding halo ripple behind the number; key by the changing
 * value (`key={countdown}`) to replay cleanly on each beat.
 */
export function CountdownPop({
  children,
  ringColor,
  style,
}: {
  children: ReactNode;
  ringColor?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const reduced = useReducedMotion();
  const [pop] = useState(() => (CAN_ANIMATE ? new AnimatedApi.Value(reduced ? 1 : 0) : null));
  const [ring] = useState(() => (CAN_ANIMATE ? new AnimatedApi.Value(0) : null));
  const active = CAN_ANIMATE && !reduced && pop != null;

  useEffect(() => {
    if (!pop) return;
    if (!active) {
      pop.setValue(1);
      ring?.setValue(1);
      return;
    }
    const spring = AnimatedApi.spring(pop, {
      toValue: 1,
      ...MotionTokens.springPop,
      useNativeDriver: USE_NATIVE_DRIVER,
    });
    spring.start();
    let ringAnim: { start: () => void; stop: () => void } | undefined;
    if (ring && ringColor) {
      ring.setValue(0);
      const easing = easeOutStrong();
      ringAnim = AnimatedApi.timing(ring, {
        toValue: 1,
        duration: 540,
        ...(easing ? { easing } : {}),
        useNativeDriver: USE_NATIVE_DRIVER,
      });
      ringAnim.start();
    }
    return () => {
      spring.stop();
      ringAnim?.stop();
    };
  }, [active, pop, ring, ringColor]);

  const popStyle = active && pop
    ? {
        opacity: pop.interpolate({ inputRange: [0, 1], outputRange: [0.2, 1] }),
        transform: [
          {
            scale: pop.interpolate({ inputRange: [0, 1], outputRange: [0.72, 1] }),
          },
        ],
      }
    : null;

  return (
    <View style={styles.countdownWrap} pointerEvents="none">
      {active && ring && ringColor ? (
        <MotionView
          pointerEvents="none"
          style={[
            styles.countdownRing,
            {
              borderColor: ringColor,
              opacity: ring.interpolate({ inputRange: [0, 0.25, 1], outputRange: [0, 0.45, 0] }),
              transform: [
                {
                  scale: ring.interpolate({ inputRange: [0, 1], outputRange: [0.7, 1.85] }),
                },
              ],
            },
          ]}
        />
      ) : null}
      <MotionView style={popStyle ? [style, popStyle] : style}>{children}</MotionView>
    </View>
  );
}

/**
 * Tactile spring pop for radio dots, checkmarks, and active badge pills when toggled on.
 * Stays static when Reduce Motion is enabled.
 */
export function SelectionPop({
  children,
  style,
}: {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const reduced = useReducedMotion();
  const [pop] = useState(() => (CAN_ANIMATE ? new AnimatedApi.Value(reduced ? 1 : 0) : null));
  const active = CAN_ANIMATE && !reduced && pop != null;

  useEffect(() => {
    if (!pop) return;
    if (!active) {
      pop.setValue(1);
      return;
    }
    const animation = AnimatedApi.spring(pop, {
      toValue: 1,
      ...MotionTokens.springPop,
      useNativeDriver: USE_NATIVE_DRIVER,
    });
    animation.start();
    return () => animation.stop();
  }, [active, pop]);

  const popStyle = active && pop
    ? {
        transform: [
          {
            scale: pop.interpolate({ inputRange: [0, 1], outputRange: [0.65, 1] }),
          },
        ],
      }
    : null;

  return <MotionView style={popStyle ? [style, popStyle] : style}>{children}</MotionView>;
}

/**
 * Native-driver horizontal progress fill for press-and-hold controls (e.g. Story Time lock pill).
 * Animates strictly on `transform` (`translateX` + `scaleX`) with zero JS intervals or layout thrash.
 */
export function HoldProgressFill({
  active: holding,
  durationMs,
  color,
  style,
}: {
  active: boolean;
  durationMs: number;
  color: string;
  style?: StyleProp<ViewStyle>;
}) {
  const reduced = useReducedMotion();
  const [width, setWidth] = useState(0);
  const [progress] = useState(() => (CAN_ANIMATE ? new AnimatedApi.Value(0) : null));
  const runningRef = useRef<{ stop: () => void } | null>(null);

  useEffect(() => {
    if (!progress || !CAN_ANIMATE) return;
    runningRef.current?.stop();
    if (reduced) {
      progress.setValue(holding ? 1 : 0);
      return;
    }
    if (holding) {
      progress.setValue(0);
      const linear = EasingApi?.linear;
      const animation = AnimatedApi.timing(progress, {
        toValue: 1,
        duration: durationMs,
        ...(linear ? { easing: linear } : {}),
        useNativeDriver: USE_NATIVE_DRIVER,
      });
      runningRef.current = animation;
      animation.start();
    } else {
      const easing = easeOutStrong();
      const animation = AnimatedApi.timing(progress, {
        toValue: 0,
        duration: MotionTokens.durationFast,
        ...(easing ? { easing } : {}),
        useNativeDriver: USE_NATIVE_DRIVER,
      });
      runningRef.current = animation;
      animation.start();
    }
    return () => {
      runningRef.current?.stop();
      runningRef.current = null;
    };
  }, [holding, durationMs, progress, reduced]);

  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    if (nextWidth > 0 && Math.abs(nextWidth - width) > 0.5) setWidth(nextWidth);
  }, [width]);

  if (!CAN_ANIMATE || !progress) {
    return (
      <View
        pointerEvents="none"
        style={[
          styles.holdFillHost,
          style,
          holding ? { backgroundColor: color, opacity: 1 } : null,
        ]}
      />
    );
  }

  return (
    <View pointerEvents="none" onLayout={onLayout} style={[styles.holdFillHost, style]}>
      {reduced ? (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: color, opacity: holding ? 0.9 : 0 }]} />
      ) : (
        <MotionView
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            {
              backgroundColor: color,
              transform: [
                {
                  translateX: progress.interpolate({
                    inputRange: [0, 1],
                    outputRange: [-width / 2, 0],
                  }),
                },
                {
                  scaleX: progress,
                },
              ],
            },
          ]}
        />
      )}
    </View>
  );
}

/**
 * Critically-damped sliding thumb for segmented controls (e.g. Adult View / Story Time).
 * Translates smoothly on the native driver; snaps instantly under Reduce Motion.
 */
export function SegmentedThumb({
  activeIndex,
  count,
  inset = 4,
  style,
}: {
  activeIndex: number;
  count: number;
  inset?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const reduced = useReducedMotion();
  const [containerWidth, setContainerWidth] = useState(0);
  const [pos] = useState(() => (CAN_ANIMATE ? new AnimatedApi.Value(activeIndex) : null));
  const initializedRef = useRef(false);

  useEffect(() => {
    if (!pos || !CAN_ANIMATE) return;
    if (!initializedRef.current || reduced) {
      initializedRef.current = true;
      pos.setValue(activeIndex);
      return;
    }
    const animation = AnimatedApi.spring(pos, {
      toValue: activeIndex,
      ...MotionTokens.springSnap,
      useNativeDriver: USE_NATIVE_DRIVER,
    });
    animation.start();
    return () => animation.stop();
  }, [activeIndex, pos, reduced]);

  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    if (nextWidth > 0 && Math.abs(nextWidth - containerWidth) > 0.5) setContainerWidth(nextWidth);
  }, [containerWidth]);

  const innerWidth = Math.max(0, containerWidth - inset * 2);
  const segmentWidth = count > 0 ? innerWidth / count : 0;

  return (
    <View pointerEvents="none" onLayout={onLayout} style={styles.segmentTrack}>
      {segmentWidth > 0 ? (
        CAN_ANIMATE && pos ? (
          <MotionView
            pointerEvents="none"
            style={[
              styles.segmentThumb,
              {
                top: inset,
                bottom: inset,
                left: inset,
                width: segmentWidth,
                transform: [
                  {
                    translateX: pos.interpolate({
                      inputRange: [0, Math.max(1, count - 1)],
                      outputRange: [0, segmentWidth * Math.max(1, count - 1)],
                    }),
                  },
                ],
              },
              style,
            ]}
          />
        ) : (
          <View
            pointerEvents="none"
            style={[
              styles.segmentThumb,
              {
                top: inset,
                bottom: inset,
                left: inset + segmentWidth * activeIndex,
                width: segmentWidth,
              },
              style,
            ]}
          />
        )
      ) : null}
    </View>
  );
}

/**
 * Soft breathing halo pulse for live recording status or inviting Story Player controls.
 */
export function BreathingHalo({
  active: pulsing = true,
  color,
  size = 14,
  style,
}: {
  active?: boolean;
  color: string;
  size?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const reduced = useReducedMotion();
  const shouldPulse = CAN_ANIMATE && !reduced && pulsing;
  const [pulse] = useState(() => (CAN_ANIMATE ? new AnimatedApi.Value(0) : null));

  useEffect(() => {
    if (!shouldPulse || !pulse || !AnimatedApi?.loop || !AnimatedApi?.sequence) {
      pulse?.setValue(0);
      return;
    }
    const easing = EasingApi?.inOut ? EasingApi.inOut(EasingApi.sin ?? EasingApi.ease) : undefined;
    const loop = AnimatedApi.loop(
      AnimatedApi.sequence([
        AnimatedApi.timing(pulse, {
          toValue: 1,
          duration: 950,
          ...(easing ? { easing } : {}),
          useNativeDriver: USE_NATIVE_DRIVER,
        }),
        AnimatedApi.timing(pulse, {
          toValue: 0,
          duration: 950,
          ...(easing ? { easing } : {}),
          useNativeDriver: USE_NATIVE_DRIVER,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [shouldPulse, pulse]);

  const radius = size / 2;

  return (
    <View style={[styles.haloWrap, { width: size, height: size }, style]} pointerEvents="none">
      {shouldPulse && pulse ? (
        <MotionView
          style={[
            styles.haloRing,
            {
              width: size,
              height: size,
              borderRadius: radius,
              backgroundColor: color,
              opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.38, 0.04] }),
              transform: [
                {
                  scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 1.9] }),
                },
              ],
            },
          ]}
        />
      ) : null}
      <View
        style={{
          width: Math.round(size * 0.72),
          height: Math.round(size * 0.72),
          borderRadius: radius,
          backgroundColor: color,
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  haloWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  haloRing: {
    position: 'absolute',
  },
  countdownWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  countdownRing: {
    position: 'absolute',
    width: 112,
    height: 112,
    borderRadius: 56,
    borderWidth: 2.5,
  },
  holdFillHost: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    overflow: 'hidden',
  },
  segmentTrack: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  segmentThumb: {
    position: 'absolute',
    borderRadius: 9,
    borderCurve: 'continuous',
  },
});
