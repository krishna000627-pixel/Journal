/**
 * Reusable Bottom Sheet Component
 * Used by both CreateEntrySheet and ViewEntrySheet.
 *
 * Features:
 * - Spring open / timed close with a fading backdrop for a slick feel.
 * - Drag-to-dismiss: grab the handle and pull down to close (release past
 *   a distance/velocity threshold dismisses; otherwise it springs back).
 * - Keyboard-aware: lifts above the soft keyboard (see keyboard effect).
 */

import { useCallback, useRef, useEffect, useState, ReactNode } from 'react';
import {
  View,
  StyleSheet,
  Pressable,
  Modal,
  Dimensions,
  Keyboard,
  Platform,
  PanResponder,
} from 'react-native';
import Animated, {
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { colors, borderRadius, spacing } from '@/constants/theme';
import {
  BOTTOM_SHEET_HEIGHT_RATIO,
  MOTION_DURATION_DISMISS_MS,
  MOTION_DURATION_FAST_MS,
  MOTION_DURATION_KEYBOARD_MS,
} from '@/constants/app';

const { height: SCREEN_HEIGHT } = Dimensions.get('window');

/** Drag distance (px) past which releasing dismisses the sheet. */
const DISMISS_DISTANCE = 120;
/** Downward fling velocity past which releasing dismisses regardless of distance. */
const DISMISS_VELOCITY = 0.5;
/** Small visual gap so the toolbar floats cleanly above Android keyboards. */
const KEYBOARD_CLEARANCE = spacing.sm;

interface BottomSheetProps {
  visible: boolean;
  onClose: () => void;
  children: ReactNode;
  height?: number;
}

export function BottomSheet({ visible, onClose, children, height = BOTTOM_SHEET_HEIGHT_RATIO }: BottomSheetProps) {
  const insets = useSafeAreaInsets();
  const translateY = useSharedValue(SCREEN_HEIGHT);
  const backdropOpacity = useSharedValue(0);
  const keyboardOffset = useSharedValue(0);
  const [isMounted, setIsMounted] = useState(visible);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const springToRest = useCallback(() => {
    translateY.value = withSpring(0, {
      damping: 24,
      stiffness: 220,
      mass: 0.9,
    });
    backdropOpacity.value = withTiming(1, { duration: MOTION_DURATION_FAST_MS });
  }, [backdropOpacity, translateY]);

  const animateOut = useCallback(() => {
    translateY.value = withTiming(
      SCREEN_HEIGHT,
      {
        duration: MOTION_DURATION_DISMISS_MS,
        easing: Easing.bezier(0.4, 0, 1, 1),
      },
      (finished) => {
        if (finished) runOnJS(setIsMounted)(false);
      }
    );
    backdropOpacity.value = withTiming(0, { duration: MOTION_DURATION_FAST_MS });
  }, [backdropOpacity, translateY]);

  useEffect(() => {
    if (visible) {
      setIsMounted(true);
      translateY.value = SCREEN_HEIGHT;
      backdropOpacity.value = 0;
      const frame = requestAnimationFrame(springToRest);
      return () => cancelAnimationFrame(frame);
    }
    if (isMounted) {
      animateOut();
    }
  }, [animateOut, backdropOpacity, isMounted, springToRest, translateY, visible]);

  // Drag-to-dismiss: only claim the gesture on a deliberate downward drag so
  // it doesn't fight inner scroll views. Lives on the handle area.
  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: (_evt, gesture) =>
        gesture.dy > 6 && Math.abs(gesture.dy) > Math.abs(gesture.dx),
      onPanResponderMove: (_evt, gesture) => {
        if (gesture.dy > 0) {
          translateY.value = gesture.dy;
          // Fade the backdrop a little as the sheet is pulled down.
          const progress = Math.min(gesture.dy / (SCREEN_HEIGHT * height), 1);
          backdropOpacity.value = 1 - progress * 0.55;
        }
      },
      onPanResponderRelease: (_evt, gesture) => {
        if (gesture.dy > DISMISS_DISTANCE || gesture.vy > DISMISS_VELOCITY) {
          // Request close. The parent decides whether to actually dismiss
          // (it may show a "Discard changes?" confirm). Return to rest so a
          // blocked dismissal feels intentional instead of stranded mid-drag.
          springToRest();
          onCloseRef.current();
        } else {
          springToRest();
        }
      },
    })
  ).current;

  // Track keyboard so we can lift the sheet above it.
  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';

    const showSub = Keyboard.addListener(showEvent, (e) => {
      keyboardOffset.value = withTiming(e.endCoordinates.height + KEYBOARD_CLEARANCE, {
        duration: MOTION_DURATION_KEYBOARD_MS,
        easing: Easing.bezier(0.2, 0, 0, 1),
      });
    });
    const hideSub = Keyboard.addListener(hideEvent, () => {
      keyboardOffset.value = withTiming(0, {
        duration: MOTION_DURATION_KEYBOARD_MS,
        easing: Easing.bezier(0.4, 0, 1, 1),
      });
    });
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, [keyboardOffset]);

  const baseHeight = SCREEN_HEIGHT * height;
  const sheetAnimatedStyle = useAnimatedStyle(() => {
    const offset = keyboardOffset.value;
    const maxAvailableHeight = SCREEN_HEIGHT - insets.top - offset - spacing.md;
    const sheetHeight = offset > 0 ? Math.min(baseHeight, maxAvailableHeight) : baseHeight;
    return {
      height: sheetHeight,
      bottom: offset,
      paddingBottom: offset > 0 ? 0 : insets.bottom,
      transform: [{ translateY: translateY.value }],
    };
  }, [baseHeight, insets.bottom, insets.top]);

  const backdropAnimatedStyle = useAnimatedStyle(() => ({
    opacity: backdropOpacity.value,
  }));

  if (!isMounted) return null;

  return (
    <Modal visible={isMounted} transparent animationType="none" statusBarTranslucent>
      {/* Backdrop (fades with the sheet). Tapping requests close; the parent
          drives the actual dismissal via the `visible` prop. */}
      <Animated.View style={[styles.backdrop, backdropAnimatedStyle]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
      </Animated.View>

      {/* Sheet */}
      <Animated.View
        style={[
          styles.sheet,
          sheetAnimatedStyle,
        ]}
      >
        <LinearGradient
          colors={[colors.backgroundSecondary, colors.background]}
          style={StyleSheet.absoluteFill}
        />

        {/* Handle — drag target for swipe-to-dismiss */}
        <View style={styles.handleContainer} {...panResponder.panHandlers}>
          <View style={styles.handle} />
        </View>

        {children}
      </Animated.View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: colors.scrim,
  },
  sheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    borderTopLeftRadius: borderRadius.xl,
    borderTopRightRadius: borderRadius.xl,
    overflow: 'hidden',
  },
  handleContainer: {
    alignItems: 'center',
    paddingBottom: spacing.md,
    // Larger touch target for the drag gesture
    paddingTop: spacing.lg,
  },
  handle: {
    width: 46,
    height: 5,
    borderRadius: 2.5,
    backgroundColor: colors.textTertiary,
  },
});
