export type AudioSource = 'phone' | 'board';

export function parseAudioSource(value: string | undefined): AudioSource {
  if (!value || value === 'phone') return 'phone';
  if (value === 'board') return 'board';
  throw new Error('EXPO_PUBLIC_AUDIO_SOURCE must be phone or board.');
}

export const audioSource = parseAudioSource(process.env.EXPO_PUBLIC_AUDIO_SOURCE);
