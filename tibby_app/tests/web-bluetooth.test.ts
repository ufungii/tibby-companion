import assert from 'node:assert/strict';
import test from 'node:test';
import { createWebWearable } from '../src/services/webBluetooth.ts';
import type { WebDevice } from '../src/services/webBluetooth.ts';
import { BOARD_AUDIO } from '../src/services/boardAudio.ts';
import { packet } from './board-audio.test.ts';
import { pcmToWav } from '../src/services/audio.ts';

function setup(source: 'phone' | 'board' = 'phone') {
  let starts = 0; let stops = 0;
  const microphone = Object.assign(new EventTarget(), {
    properties: { notify: true }, value: undefined as DataView | undefined,
    async startNotifications() { starts++; return this; },
    async stopNotifications() { stops++; return this; },
  });
  const modes: number[] = [];
  const boardAudio = Object.assign(new EventTarget(), {
    properties: { notify: true }, value: undefined as DataView | undefined,
    async writeValueWithResponse(value: Uint8Array) { modes.push(...value); },
    async startNotifications() { return this; }, async stopNotifications() { return this; },
  });
  const device = Object.assign(new EventTarget(), {
    id: 'test-board', name: 'TIBBY_peripheral',
    gatt: {
      connected: false,
      async connect() { this.connected = true; return {
        async getPrimaryService(uuid: string) {
          assert.equal(uuid, '0000180d-0000-1000-8000-00805f9b34fb');
          return { async getCharacteristic(uuid: string) {
            if (uuid === BOARD_AUDIO) return boardAudio;
            assert.equal(uuid, '00002a37-0000-1000-8000-00805f9b34fb');return microphone;
          } };
        },
      }; },
      disconnect() { this.connected = false; device.dispatchEvent(new Event('gattserverdisconnected')); },
    },
  });
  const wearable = createWebWearable({ async requestDevice(options) {
    assert.deepEqual(options.filters, [{ name: 'TIBBY_peripheral' }]);
    assert.deepEqual(options.optionalServices, ['0000180d-0000-1000-8000-00805f9b34fb']);
    return device;
  } }, pcmToWav, source);
  const send = (value: DataView) => { microphone.value = value;microphone.dispatchEvent(new Event('characteristicvaluechanged')); };
  const sendBoard = (packet: Uint8Array) => {
    boardAudio.value = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    boardAudio.dispatchEvent(new Event('characteristicvaluechanged'));
  };
  return { wearable, microphone, boardAudio, modes, device, send, sendBoard, starts: () => starts, stops: () => stops };
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('web chooser uses firmware identity; notification copies preserve DataView offset and PCM', async () => {
  const f = setup();assert.equal(f.wearable.available, true);
  const [device] = await f.wearable.scan();await f.wearable.connect(device.id, () => assert.fail('Unexpected disconnect'));
  let wav: Uint8Array | undefined;const progress: number[] = [];
  const recording = f.wearable.capture({ complete: (value) => { wav = value; }, error: assert.ifError, progress: (value) => progress.push(value) });
  await flush();assert.equal(f.starts(), 1);
  const buffer = new Uint8Array([99, 99, 0, 128, 255, 127, 99]);
  f.send(new DataView(buffer.buffer, 2, 4));buffer.fill(0);
  recording.stop();await flush();assert.equal(f.stops(), 1);
  assert.ok(wav);assert.deepEqual(wav.slice(44), new Uint8Array([0, 128, 255, 127]));
  assert.deepEqual(progress, [4 / 32000]);await f.wearable.destroy();
});

test('cancel before notifications start prevents late callbacks', async () => {
  const f = setup();await f.wearable.scan();await f.wearable.connect(f.device.id, () => {});
  const capture = f.wearable.capture({ complete: () => assert.fail('Cancelled capture completed'), error: () => assert.fail('Cancelled capture failed'), progress: () => assert.fail('Late sample accepted') });
  capture.cancel();await flush();assert.equal(f.starts(), 0);
  f.send(new DataView(new ArrayBuffer(4)));await f.wearable.destroy();
});

test('disconnect cancels recording and notifies once; malformed notification is rejected', async () => {
  const f = setup();let disconnects = 0;await f.wearable.scan();await f.wearable.connect(f.device.id, () => disconnects++);
  let errors = 0;
  f.wearable.capture({ complete: () => assert.fail('Malformed capture completed'), error: () => errors++, progress() {} });
  await flush();f.send(new DataView(new ArrayBuffer(3)));assert.equal(errors, 1);
  f.wearable.capture({ complete: () => assert.fail('Disconnected capture completed'), error: assert.ifError, progress() {} });
  await flush();f.device.gatt.disconnect();assert.equal(disconnects, 1);
  assert.throws(() => f.wearable.capture({ complete() {}, error() {}, progress() {} }), /Connect/);
  await f.wearable.destroy();assert.equal(disconnects, 1);
});

test('pending chooser cannot resurrect a destroyed connection', async () => {
  const f = setup();let choose!: (value: WebDevice) => void;
  const wearable = createWebWearable({ requestDevice: () => new Promise((resolve) => { choose = resolve; }) }, pcmToWav);
  const selection = wearable.scan();await wearable.destroy();choose(f.device);
  await assert.rejects(selection, /cancelled/);
  await assert.rejects(wearable.connect(f.device.id, () => {}), /Choose/);
});

test('unsupported browser reports unavailable rather than simulating discovery', async () => {
  const wearable = createWebWearable(undefined, pcmToWav);
  assert.equal(wearable.available, false);await assert.rejects(wearable.scan(), /Bluefy/);
});


test('PCB controls require explicit START/STOP and stop listening after disarm', async () => {
  const f = setup(); await f.wearable.scan(); await f.wearable.connect(f.device.id, () => {});
  const commands: string[] = [];
  const stop = f.wearable.listenControls((command) => commands.push(command), assert.ifError);
  await flush();
  for (const text of ['START', 'STARTED', 'STOP\n']) {
    const bytes = new TextEncoder().encode(text); f.send(new DataView(bytes.buffer));
  }
  f.send(new DataView(new Uint8Array([1, 0, 0, 0]).buffer));
  assert.deepEqual(commands, ['start', 'stop']);
  stop(); await flush();
  f.send(new DataView(new TextEncoder().encode('START').buffer));
  assert.deepEqual(commands, ['start', 'stop']);
  await f.wearable.destroy();
});


test('board mode selects firmware source and isolates button controls from framed PCM', async () => {
  const f = setup('board'); await f.wearable.scan(); await f.wearable.connect(f.device.id, () => {});
  assert.deepEqual(f.modes, [1]);
  const commands: string[] = []; let wav: Uint8Array | undefined;
  const disarm = f.wearable.listenControls((command) => commands.push(command), assert.ifError);
  await flush();
  f.send(new DataView(new TextEncoder().encode('START\n').buffer));
  f.wearable.capture({ progress() {}, complete(value) { wav = value; }, error: assert.ifError });
  await flush();
  f.sendBoard(packet(1, 0, [1, 0, 2, 0]));
  // STOP alone cannot turn a truncated transfer into a valid WAV.
  f.send(new DataView(new TextEncoder().encode('STOP').buffer));
  assert.equal(wav, undefined);
  f.sendBoard(packet(2, 1));
  assert.deepEqual(commands, ['start', 'stop']);
  assert.deepEqual(wav?.slice(44), new Uint8Array([1, 0, 2, 0]));
  await flush();
  // Completing PCM capture leaves PCB controls armed for another interaction.
  f.send(new DataView(new TextEncoder().encode('START\n').buffer));
  assert.deepEqual(commands, ['start', 'stop', 'start']);
  disarm(); await f.wearable.destroy();
});

test('board mode disconnect cancels partial PCM instead of completing an upload', async () => {
  const f = setup('board'); await f.wearable.scan(); await f.wearable.connect(f.device.id, () => {});
  f.wearable.capture({ progress() {}, complete() { assert.fail('Partial board upload'); }, error: assert.ifError });
  await flush(); f.sendBoard(packet(1, 0, [1, 0])); f.device.gatt.disconnect();
  f.sendBoard(packet(2, 1)); await f.wearable.destroy();
});
