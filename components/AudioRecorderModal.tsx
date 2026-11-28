/**
 * Reusable Audio Recorder Modal
 */

import { useEffect, useState } from 'react';
import { Dimensions, View, Modal, StyleSheet } from 'react-native';
import Animated, {
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { colors } from '@/constants/theme';
import {
  MOTION_DURATION_DISMISS_MS,
  MOTION_DURATION_FAST_MS,
  MOTION_DURATION_STANDARD_MS,
} from '@/constants/app';
import { AudioRecorder } from './AudioRecorder';
import { AudioEntry } from '@/types/journal';

const { height: SCREEN_HEIGHT } = Dimensions.get('window');

interface AudioRecorderModalProps {
  visible: boolean;
  onComplete: (audio: AudioEntry) => void;
  onCancel: () => void;
}

export function AudioRecorderModal({ visible, onComplete, onCancel }: AudioRecorderModalProps) {
  const insets = useSafeAreaInsets();
  const [isMounted, setIsMounted] = useState(visible);
  const translateY = useSharedValue(SCREEN_HEIGHT);
  const opacity = useSharedValue(0);

  useEffect(() => {
    if (visible) {
      setIsMounted(true);
      translateY.value = SCREEN_HEIGHT;
      opacity.value = 0;
      const frame = requestAnimationFrame(() => {
        translateY.value = withTiming(0, {
          duration: MOTION_DURATION_STANDARD_MS,
          easing: Easing.bezier(0.2, 0, 0, 1),
        });
        opacity.value = withTiming(1, { duration: MOTION_DURATION_FAST_MS });
      });
      return () => cancelAnimationFrame(frame);
    }

    if (isMounted) {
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
      opacity.value = withTiming(0, { duration: MOTION_DURATION_FAST_MS });
    }
  }, [isMounted, opacity, translateY, visible]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ translateY: translateY.value }],
  }));

  if (!isMounted) return null;

  return (
    <Modal
      visible={isMounted}
      animationType="none"
      statusBarTranslucent
    >
      <Animated.View style={[styles.animatedContainer, animatedStyle]}>
        <LinearGradient
          colors={[colors.backgroundGradientStart, colors.backgroundGradientEnd]}
          style={StyleSheet.absoluteFill}
        />
        <View style={[styles.container, { paddingBottom: insets.bottom }]}>
          <AudioRecorder
            onRecordingComplete={onComplete}
            onCancel={onCancel}
          />
        </View>
      </Animated.View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  animatedContainer: {
    flex: 1,
  },
  container: {
    flex: 1,
  },
});

