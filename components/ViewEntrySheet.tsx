/**
 * View/Edit Entry Bottom Sheet - Apple Journal Style
 * Refactored to use shared components
 */

import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { 
  View, 
  Text, 
  TextInput,
  StyleSheet, 
  ScrollView, 
  Pressable,
} from 'react-native';
import { colors, spacing, typography, fonts } from '@/constants/theme';
import { Icon, IconSize } from './Icons';
import { BottomSheet } from './BottomSheet';
import { MediaToolbar } from './MediaToolbar';
import { ContentBlockRenderer } from './ContentBlockRenderer';
import { AudioRecorderModal } from './AudioRecorderModal';
import { ActionSheet, ActionSheetItem } from './ActionSheet';
import { useContentEditor } from '@/hooks/useContentEditor';
import { updateEntry, deleteEntry, formatDate } from '@/services/storage';
import { ContentBlock, JournalEntry } from '@/types/journal';
import { showAlert } from '@/utils/alert';

interface ViewEntrySheetProps {
  entry: JournalEntry | null;
  visible: boolean;
  onClose: () => void;
  onUpdated: () => void;
  onDeleted: () => void;
}

function contentFingerprint(content: ContentBlock[]): string {
  return JSON.stringify(content);
}

export function ViewEntrySheet({ entry, visible, onClose, onUpdated, onDeleted }: ViewEntrySheetProps) {
  const [isEditing, setIsEditing] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [entryTitle, setEntryTitle] = useState(entry?.title || '');
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);
  const textInputRef = useRef<TextInput>(null);
  
  const {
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
    getFilteredContent,
  } = useContentEditor(entry?.content || []);
  const savingRef = useRef(false);

  const originalFingerprint = useMemo(() => contentFingerprint(entry?.content || []), [entry?.content]);
  const currentFingerprint = useMemo(() => contentFingerprint(getFilteredContent()), [getFilteredContent]);
  const hasUnsavedChanges = Boolean(
    entry && (entryTitle.trim() !== (entry.title || '') || currentFingerprint !== originalFingerprint)
  );

  // Reset content when entry changes
  useEffect(() => {
    if (entry) {
      resetContent(entry.content);
      setEntryTitle(entry.title || '');
      setIsEditing(true);
    }
  }, [entry, resetContent]);

  useEffect(() => {
    if (visible && entry) {
      resetContent(entry.content);
      setEntryTitle(entry.title || '');
      setIsEditing(true);
    }
  }, [visible, entry, resetContent]);

  // Save changes
  const handleSave = useCallback(async () => {
    if (!entry || savingRef.current) return;

    savingRef.current = true;
    setIsSaving(true);
    try {
      const result = await updateEntry(entry.id, {
        title: entryTitle.trim(),
        content: getFilteredContent(),
      });
      if (result === null) {
        // null means entry not found. Storage errors throw.
        showAlert('Error', 'Failed to save changes. Please try again.');
        return;
      }
      await commitMediaChanges();
      onUpdated();
      onClose();
    } catch (error) {
      console.error('Error saving entry:', error);
      showAlert('Error', 'Failed to save changes. Please try again.');
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  }, [entry, getFilteredContent, onUpdated, entryTitle, onClose, commitMediaChanges]);

  // Delete entry
  const handleDelete = useCallback(() => {
    setShowDeleteConfirm(true);
  }, []);

  const confirmDelete = useCallback(async () => {
    if (!entry) return;
    try {
      const deleted = await deleteEntry(entry.id);
      if (!deleted) {
        showAlert('Error', 'Failed to delete entry. Please try again.');
        return;
      }
      onDeleted();
      onClose();
    } catch (error) {
      console.error('Error deleting entry:', error);
      showAlert('Error', 'Failed to delete entry. Please try again.');
    }
  }, [entry, onDeleted, onClose]);

  const deleteActions: ActionSheetItem[] = useMemo(() => [
    {
      id: 'delete',
      label: 'Delete Entry',
      icon: 'trash-outline',
      destructive: true,
      onPress: confirmDelete,
    },
  ], [confirmDelete]);

  const confirmDiscard = useCallback(() => {
    void discardSessionMedia();
    setIsEditing(false);
    if (entry) resetContent(entry.content);
    onClose();
  }, [entry, resetContent, onClose, discardSessionMedia]);

  const discardActions: ActionSheetItem[] = useMemo(() => [
    {
      id: 'discard',
      label: 'Discard Changes',
      icon: 'close-circle-outline',
      destructive: true,
      onPress: confirmDiscard,
    },
  ], [confirmDiscard]);

  // Close sheet
  const handleClose = useCallback(() => {
    if (isEditing && hasUnsavedChanges) {
      setShowDiscardConfirm(true);
    } else {
      onClose();
    }
  }, [isEditing, hasUnsavedChanges, onClose]);

  if (!entry) return null;

  return (
    <>
      <BottomSheet visible={visible} onClose={handleClose}>
        {/* Header */}
        <View style={styles.header}>
          <Pressable onPress={handleDelete} style={styles.headerButton}>
            <Icon name="trash-outline" size={IconSize.md} color={colors.error} />
          </Pressable>
          
          <View style={styles.headerCenter}>
            <Text style={styles.dateText}>{formatDate(entry.createdAt)}</Text>
          </View>
          
          {isEditing ? (
            <Pressable 
              onPress={handleSave} 
              style={styles.headerButton}
              disabled={isSaving}
            >
              <Text style={[styles.doneText, isSaving && styles.doneTextDisabled]}>
                {isSaving ? 'Saving...' : 'Done'}
              </Text>
            </Pressable>
          ) : (
            <Pressable onPress={() => setIsEditing(true)} style={styles.headerButton}>
              <Text style={styles.editText}>Edit</Text>
            </Pressable>
          )}
        </View>

        {/* Content Area */}
        <View style={styles.keyboardView}>
          <ScrollView 
            style={styles.scrollView}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {isEditing ? (
              <TextInput
                style={styles.titleInput}
                placeholder="Title (optional)"
                placeholderTextColor={colors.textTertiary}
                value={entryTitle}
                onChangeText={setEntryTitle}
                returnKeyType="next"
              />
            ) : entryTitle ? (
              <Text style={styles.titleText}>{entryTitle}</Text>
            ) : null}

            {contentBlocks.map((block, index) => (
              <View key={block.id}>
                <ContentBlockRenderer
                  block={block}
                  isEditing={isEditing}
                  onUpdateText={updateTextContent}
                  onRemove={removeBlock}
                  textInputRef={index === 0 ? textInputRef : undefined}
                />
              </View>
            ))}
          </ScrollView>

          {isEditing && (
            <MediaToolbar
              onPickImage={pickImage}
              onTakePhoto={takePhoto}
              onRecordAudio={() => setShowAudioRecorder(true)}
            />
          )}
        </View>
      </BottomSheet>

      <AudioRecorderModal
        visible={showAudioRecorder}
        onComplete={handleAudioComplete}
        onCancel={() => setShowAudioRecorder(false)}
      />

      <ActionSheet
        visible={showDeleteConfirm}
        title="Delete Entry"
        message="Are you sure? This cannot be undone."
        items={deleteActions}
        onClose={() => setShowDeleteConfirm(false)}
      />

      <ActionSheet
        visible={showDiscardConfirm}
        title="Discard Changes?"
        message="You have unsaved changes."
        items={discardActions}
        onClose={() => setShowDiscardConfirm(false)}
      />
    </>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  headerButton: {
    minWidth: 60,
    paddingVertical: spacing.xs,
  },
  headerCenter: {
    flex: 1,
    alignItems: 'center',
  },
  dateText: {
    fontSize: typography.sizes.md,
    fontFamily: fonts.medium,
    color: colors.textPrimary,
  },
  doneText: {
    fontSize: typography.sizes.lg,
    fontFamily: fonts.semibold,
    color: colors.accent,
    textAlign: 'right',
  },
  doneTextDisabled: {
    opacity: 0.5,
  },
  editText: {
    fontSize: typography.sizes.lg,
    fontFamily: fonts.medium,
    color: colors.accent,
    textAlign: 'right',
  },
  keyboardView: {
    flex: 1,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    padding: spacing.lg,
    paddingBottom: 20,
  },
  titleInput: {
    fontSize: typography.sizes.xl,
    fontFamily: fonts.bold,
    color: colors.textPrimary,
    marginBottom: spacing.sm,
    padding: 0,
  },
  titleText: {
    fontSize: typography.sizes.xl,
    fontFamily: fonts.bold,
    color: colors.textPrimary,
    marginBottom: spacing.md,
  },
});
