import assert from 'node:assert/strict';
import test from 'node:test';
import { captureBoardAudio, createBoardDecoder } from '../src/services/boardAudio.ts';
import { parseAudioSource } from '../src/services/audioSource.ts';

export function packet(type: number, sequence: number, pcm: number[] = [], session = 1) {
  const result = new Uint8Array(8 + pcm.length);
  const view = new DataView(result.buffer);
  result[0] = 1; result[1] = type;
  view.setUint16(2, session, true); view.setUint32(4, sequence, true);
  result.set(pcm, 8); return result;
}

test('phone remains the default source; invalid source never silently selects a microphone', () => {
  assert.equal(parseAudioSource(undefined), 'phone');
  assert.equal(parseAudioSource('phone'), 'phone');
  assert.equal(parseAudioSource('board'), 'board');
  assert.throws(() => parseAudioSource('auto'), /must be/);
});

test('board packets preserve signed PCM bytes and require END before making backend WAV', () => {
  const decode = createBoardDecoder();
  const first = packet(1, 0, [0, 128, 255, 127]);
  assert.deepEqual(decode(first), { seconds: 4 / 32000 });
  first.fill(0); // The BLE transport may reuse its receive buffer.
  decode(packet(1, 1, [0, 0]));
  const result = decode(packet(2, 2));
  assert.equal(result.seconds, 6 / 32000);
  assert.ok(result.wav);
  assert.deepEqual([...result.wav.slice(44)], [0, 128, 255, 127, 0, 0]);
  assert.throws(() => decode(packet(2, 2)), /after its end/);
});

test('dropped, duplicate, changed-session, malformed and failed board recordings are rejected', () => {
  for (const next of [packet(1, 2, [0, 0]), packet(1, 0, [0, 0]), packet(2, 1, [], 2), packet(3, 1)]) {
    const decode = createBoardDecoder(); decode(packet(1, 0, [0, 0]));
    assert.throws(() => decode(next));
  }
  for (const invalid of [new Uint8Array([1]), packet(1, 0, [1]), packet(1, 0), packet(9, 0), packet(2, 0), packet(1, 0, [0, 0], 0)]) {
    assert.throws(() => createBoardDecoder()(invalid));
  }
});

test('board recording accepts exactly 30 seconds and rejects overflow', () => {
  const fill = (decode: ReturnType<typeof createBoardDecoder>) => {
    let sequence = 0;
    for (let bytes = 0; bytes < 960000;) {
      const count = Math.min(504, 960000 - bytes);
      decode(packet(1, sequence++, Array(count).fill(1))); bytes += count;
    }
    return sequence;
  };
  const decode = createBoardDecoder();
  const sequence = fill(decode);
  const result = decode(packet(2, sequence));
  assert.equal(result.seconds, 30); assert.equal(result.wav?.length, 960044);
  const overflow = createBoardDecoder(); fill(overflow);
  assert.throws(() => overflow(packet(1, sequence, [0, 0])), /exceeds/);
  assert.throws(() => createBoardDecoder()(packet(1, 0, Array(506).fill(1))), /Unsupported/);
});

test('board capture cancellation and transfer errors release subscriptions without uploading partial audio', () => {
  let receive!: (value: Uint8Array) => void;
  let unsubscribed = 0; let errors = 0; let completions = 0;
  const callbacks = { progress() {}, error() { errors++; }, complete() { completions++; } };
  const subscribe = (handler: typeof receive) => { receive = handler; return () => { unsubscribed++; }; };
  const cancelled = captureBoardAudio(callbacks, subscribe);
  receive(packet(1, 0, [1, 0])); cancelled.cancel(); receive(packet(2, 1));
  assert.equal(completions, 0); assert.equal(errors, 0); assert.equal(unsubscribed, 1);
  captureBoardAudio(callbacks, subscribe); receive(packet(1, 1, [1, 0]));
  assert.equal(completions, 0); assert.equal(errors, 1); assert.equal(unsubscribed, 2);
  captureBoardAudio(callbacks, subscribe); receive(packet(1, 0, [1, 0])); receive(packet(2, 1));
  assert.equal(completions, 1); assert.equal(unsubscribed, 3);
});

test('missing board END times out without uploading', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let errors = 0; let released = 0;
  captureBoardAudio({ progress() {}, complete() { assert.fail('Partial upload'); }, error(error) { assert.match(error.message, /end marker/); errors++; } },
    (receive) => { receive(packet(1, 0, [1, 0])); return () => { released++; }; });
  context.mock.timers.tick(35000);
  assert.equal(errors, 1); assert.equal(released, 1);
});
