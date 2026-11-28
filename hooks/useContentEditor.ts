/**
 * Content editor hook shared by CreateEntrySheet and ViewEntrySheet.
 *
 * Manages an ordered list of ContentBlocks (text/image/audio) and exposes
 * actions to add, update, and remove blocks. Media picked via the image
 * picker or audio recorder is persisted to local storage before being
 * added as a block (see services/media.ts).
 *
 * Media deletion is deferred until save/discard so discarding an edit
 * never permanently deletes files that still belong to the saved entry.
 */

import { useState, useCallback, useRef } from 'react';
import * as ImagePicker from 'expo-image-picker';
import { ContentBlock, AudioEntry } from '@/types/journal';
import { generateId } from '@/utils/id';
import { saveImageToLocal, saveAudioToLocal, deleteMediaFile } from '@/services/media';
import { showAlert } from '@/utils/alert';
import { IMAGE_PICKER_QUALITY } from '@/constants/app';

function ensureEditableTextBlock(content: ContentBlock[]): ContentBlock[] {
  if (content.length === 0) {
    return [{ id: generateId(), type: 'text', content: '' }];
  }
  if (content.some(block => block.type === 'text')) {
    return [...content];
  }
  return [{ id: generateId(), type: 'text', content: '' }, ...content];
}

function isMediaBlock(block: ContentBlock): boolean {
  return (block.type === 'image' || block.type === 'audio') && Boolean(block.content);
}

export function useContentEditor(initialContent: ContentBlock[] = []) {
  const [contentBlocks, setContentBlocks] = useState<ContentBlock[]>(
    ensureEditableTextBlock(initialContent)
  );
  const [showAudioRecorder, setShowAudioRecorder] = useState(false);

  /** Media URIs removed during this edit session — deleted only on save. */
  const pendingDeletesRef = useRef<string[]>([]);
  /** Media URIs added during this session — deleted on discard. */
  const sessionAddedRef = useRef<string[]>([]);

  const clearMediaTracking = useCallback(() => {
    pendingDeletesRef.current = [];
    sessionAddedRef.current = [];
  }, []);

  const resetContent = useCallback((newContent?: ContentBlock[]) => {
    clearMediaTracking();
    setContentBlocks(ensureEditableTextBlock(newContent || []));
  }, [clearMediaTracking]);

  const updateTextContent = useCallback((id: string, content: string) => {
    setContentBlocks(prev =>
      prev.map(block =>
        block.id === id ? { ...block, content } : block
      )
    );
  }, []);

  const trackAddedMedia = useCallback((uri: string) => {
    sessionAddedRef.current.push(uri);
  }, []);

  const pickImage = useCallback(async () => {
    const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (status !== 'granted') {
      showAlert('Permission needed', 'Please grant photo library access.');
      return;
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      allowsMultipleSelection: true,
      quality: IMAGE_PICKER_QUALITY,
    });

    if (!result.canceled && result.assets.length > 0) {
      try {
        const newBlocks: ContentBlock[] = await Promise.all(
          result.assets.map(async (asset) => {
            const persistedUri = await saveImageToLocal(asset.uri);
            trackAddedMedia(persistedUri);
            return {
              id: generateId(),
              type: 'image' as const,
              content: persistedUri,
              imageData: {
                id: generateId(),
                uri: persistedUri,
                width: asset.width || 0,
                height: asset.height || 0,
              },
            };
          })
        );

        setContentBlocks(prev => [...prev, ...newBlocks]);
      } catch (error) {
        console.error('Failed to save images:', error);
        showAlert('Error', 'Failed to save images. Please try again.');
      }
    }
  }, [trackAddedMedia]);

  const takePhoto = useCallback(async () => {
    const { status } = await ImagePicker.requestCameraPermissionsAsync();
    if (status !== 'granted') {
      showAlert('Permission needed', 'Please grant camera access.');
      return;
    }

    const result = await ImagePicker.launchCameraAsync({ quality: IMAGE_PICKER_QUALITY });

    if (!result.canceled && result.assets.length > 0) {
      try {
        const asset = result.assets[0];
        const persistedUri = await saveImageToLocal(asset.uri);
        trackAddedMedia(persistedUri);
        const newBlock: ContentBlock = {
          id: generateId(),
          type: 'image',
          content: persistedUri,
          imageData: {
            id: generateId(),
            uri: persistedUri,
            width: asset.width || 0,
            height: asset.height || 0,
          },
        };

        setContentBlocks(prev => [...prev, newBlock]);
      } catch (error) {
        console.error('Failed to save photo:', error);
        showAlert('Error', 'Failed to save photo. Please try again.');
      }
    }
  }, [trackAddedMedia]);

  const handleAudioComplete = useCallback(async (audio: AudioEntry) => {
    try {
      const persistedUri = await saveAudioToLocal(audio.uri);
      trackAddedMedia(persistedUri);
      const persistedAudio: AudioEntry = { ...audio, uri: persistedUri };
      const newBlock: ContentBlock = {
        id: generateId(),
        type: 'audio',
        content: persistedUri,
        audioData: persistedAudio,
      };

      setContentBlocks(prev => [...prev, newBlock]);
    } catch (error) {
      console.error('Failed to save audio:', error);
      showAlert('Error', 'Failed to save voice note. Please try again.');
    }
    setShowAudioRecorder(false);
  }, [trackAddedMedia]);

  /**
   * Remove a content block from the editor. Media files are NOT deleted
   * immediately — they are queued and only removed on successful save
   * (or discarded session media is cleaned up on discard).
   */
  const removeBlock = useCallback((id: string) => {
    setContentBlocks(prev => {
      const target = prev.find(b => b.id === id);
      if (target && isMediaBlock(target)) {
        pendingDeletesRef.current.push(target.content);
      }
      const filtered = prev.filter(block => block.id !== id);
      if (filtered.length === 0 || !filtered.some(b => b.type === 'text')) {
        return [...filtered, { id: generateId(), type: 'text', content: '' }];
      }
      return filtered;
    });
  }, []);

  /** After a successful save: permanently delete media the user removed. */
  const commitMediaChanges = useCallback(async (): Promise<void> => {
    const toDelete = [...pendingDeletesRef.current];
    pendingDeletesRef.current = [];
    sessionAddedRef.current = [];
    await Promise.all(toDelete.map(uri => deleteMediaFile(uri)));
  }, []);

  /**
   * On discard: delete media added during this session and clear the
   * pending-delete queue so original entry media stays intact.
   */
  const discardSessionMedia = useCallback(async (): Promise<void> => {
    const toDelete = [...sessionAddedRef.current];
    pendingDeletesRef.current = [];
    sessionAddedRef.current = [];
    await Promise.all(toDelete.map(uri => deleteMediaFile(uri)));
  }, []);

  const hasContent = useCallback(() => {
    return contentBlocks.some(block =>
      (block.type === 'text' && block.content.trim()) ||
      block.type === 'image' ||
      block.type === 'audio'
    );
  }, [contentBlocks]);

  const getFilteredContent = useCallback(() => {
    return contentBlocks.filter(block =>
      block.type !== 'text' || block.content.trim()
    );
  }, [contentBlocks]);

  return {
    contentBlocks,
    showAudioRecorder,
    setShowAudioRecorder,
    resetContent,
    updateTextContent,
    pickImage,
    takePhoto,
    handleAudioComplete,
    removeBlock,
    commitMediaChanges,
    discardSessionMedia,
    hasContent,
    getFilteredContent,
  };
}
