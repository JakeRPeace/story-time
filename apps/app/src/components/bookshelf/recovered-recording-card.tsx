import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { PlayerButton } from '@/components/player/player-buttons';
import { ThemedText } from '@/components/themed-text';
import { SpacingScale } from '@/constants/theme';
import type { LocalStoryRecord } from '@/data/local-story-repository';
import { READER_FALLBACK_NAME } from '@/data/story-repository';

export type RecoveredReaderOption = {
  id: string;
  displayName: string;
};

type Props = {
  record: LocalStoryRecord;
  number: number;
  signedInReaderId?: string;
  availableReaders?: readonly RecoveredReaderOption[];
  busy: boolean;
  discardBlocked: boolean;
  onAssignReader(readerId: string): void;
  onAdd(): void;
  onDiscard(): void;
};

export function RecoveredRecordingCard({ record, number, signedInReaderId, availableReaders = [], busy, discardBlocked, onAssignReader, onAdd, onDiscard }: Props) {
  const [choosingReader, setChoosingReader] = useState(false);
  const safeRecordId = record.id.replace(/[^A-Za-z0-9_-]/g, '-');
  const unassigned = record.readerId === 'unknown-reader';
  const readerName = availableReaders.find((person) => person.id === record.readerId)?.displayName.trim() || READER_FALLBACK_NAME;

  return (
    <View style={styles.list}>
      <ThemedText>{`Recording ${number}`}</ThemedText>
      {unassigned ? (
        <>
          <PlayerButton
            label="Choose Reader"
            testID="choose-reader"
            disabled={busy || availableReaders.length === 0}
            accessibilityState={{ expanded: choosingReader }}
            onPress={() => setChoosingReader(!choosingReader)}
          />
          {choosingReader && (
            <View style={styles.list}>
              {availableReaders.map((reader) => (
                <PlayerButton
                  key={reader.id}
                  label={reader.displayName}
                  testID={`assign-reader-${safeRecordId}-${reader.id.replace(/[^A-Za-z0-9_-]/g, '-')}`}
                  disabled={busy}
                  onPress={() => onAssignReader(reader.id)}
                />
              ))}
            </View>
          )}
        </>
      ) : signedInReaderId === record.readerId ? (
        <PlayerButton label="Review" testID={`recovered-keep-${safeRecordId}`} disabled={busy} onPress={onAdd} />
      ) : (
        <ThemedText>{`Waiting for ${readerName} to add this.`}</ThemedText>
      )}
      <PlayerButton label="Discard" testID={`recovered-discard-${safeRecordId}`} variant="destructive" disabled={busy || discardBlocked} onPress={onDiscard} />
    </View>
  );
}

const styles = StyleSheet.create({
  list: {
    gap: SpacingScale.md,
  },
});
