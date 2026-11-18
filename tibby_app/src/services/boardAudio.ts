import { pcmToWav } from './audio.ts';
import type { Capture, CaptureCallbacks } from './wearableTypes';

export const BOARD_AUDIO = '7b930001-6d75-4f47-9a62-746962627901';

// Keep transport integrity checks identical in native and browser receivers.
export function createBoardDecoder() {
  let session: number | undefined;
  let sequence = 0;
  let bytes = 0;
  let ended = false;
  const chunks: Uint8Array[] = [];
  return (packet: Uint8Array): { seconds: number; wav?: Uint8Array } => {
    if (ended) throw new Error('Board audio arrived after its end marker.');
    if (packet.length < 8 || packet.length > 512 || packet[0] !== 1) throw new Error('Unsupported board audio packet.');
    const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    const incomingSession = view.getUint16(2, true);
    if (!incomingSession || (session !== undefined && incomingSession !== session)) throw new Error('Board audio session changed. Record again.');
    if (view.getUint32(4, true) !== sequence) throw new Error('Board audio packet missing or out of order. Record again.');
    session = incomingSession;
    if (packet[1] === 3) throw new Error('Board microphone or Bluetooth transfer failed. Record again.');
    if (packet[1] === 2) {
      if (packet.length !== 8) throw new Error('Invalid board audio end marker.');
      ended = true;
      const pcm = new Uint8Array(bytes);
      let offset = 0;
      for (const chunk of chunks) { pcm.set(chunk, offset); offset += chunk.length; }
      return { seconds: bytes / 32000, wav: pcmToWav(pcm) };
    }
    if (packet[1] !== 1 || packet.length <= 8 || packet.length % 2) throw new Error('Invalid board PCM packet.');
    if (bytes + packet.length - 8 > 960000) throw new Error('Board recording exceeds 30 seconds.');
    chunks.push(packet.slice(8)); bytes += packet.length - 8; sequence++;
    return { seconds: bytes / 32000 };
  };
}

export function captureBoardAudio(callbacks: CaptureCallbacks,
  subscribe: (receive: (packet: Uint8Array) => void, fail: (error: Error) => void) => () => void): Capture {
  const decode = createBoardDecoder();
  let ended = false;
  let unsubscribe: (() => void) | undefined;
  const finish = (error?: Error, wav?: Uint8Array, cancelled = false) => {
    if (ended) return;
    ended = true; clearTimeout(timer); unsubscribe?.();
    if (cancelled) return;
    if (error) callbacks.error(error);
    else if (wav) callbacks.complete(wav);
  };
  const fail = (error: Error) => finish(error);
  const timer = setTimeout(() => fail(new Error('Board audio timed out before a complete end marker. Record again.')), 35000);
  try {
    unsubscribe = subscribe((packet) => {
      if (ended) return;
      try {
        const result = decode(packet);
        callbacks.progress(result.seconds);
        if (result.wav) finish(undefined, result.wav);
      } catch (cause) { fail(cause instanceof Error ? cause : new Error('Invalid board audio.')); }
    }, fail);
    if (ended) unsubscribe();
  } catch (cause) { fail(cause instanceof Error ? cause : new Error('Could not receive board audio.')); }
  return {
    // STOP commands are advisory. Only a validated END packet completes a clip.
    stop: () => fail(new Error('Board audio stopped before its end marker.')),
    cancel: () => finish(undefined, undefined, true),
  };
}
