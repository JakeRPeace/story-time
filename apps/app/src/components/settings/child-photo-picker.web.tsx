import { useRef } from 'react';

import { PlayerButton } from '@/components/player/player-buttons';
import { reportClientFailure } from '@/data/client-failure-reporting';
import { prepareChildPhotoFile } from '@/lib/prepare-child-photo-file';

export function ChildPhotoPicker({
  disabled,
  onPhoto,
  onError,
}: {
  disabled?: boolean;
  onPhoto: (bytes: Uint8Array) => void;
  onError: (message: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  async function onChange() {
    const file = inputRef.current?.files?.[0];
    if (!file) return;
    try {
      const bytes = await prepareChildPhotoFile(file);
      if (bytes) onPhoto(bytes);
    } catch (error) {
      reportClientFailure({ source: 'family', phase: 'prepareChildPhoto', error });
      onError(error instanceof Error ? error.message : 'This photo could not be prepared. Try another one.');
    } finally {
      if (inputRef.current) inputRef.current.value = '';
    }
  }

  return (
    <>
      <PlayerButton
        label="Choose photo"
        testID="child-photo-choose"
        variant="onMediaSecondary"
        disabled={disabled}
        onPress={() => inputRef.current?.click()}
      />
      <input
        ref={inputRef}
        data-testid="child-photo-file"
        type="file"
        accept="image/jpeg,image/png,image/webp"
        aria-label="Choose a child photo"
        aria-hidden="true"
        tabIndex={-1}
        onChange={() => { void onChange(); }}
        style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }}
      />
    </>
  );
}
