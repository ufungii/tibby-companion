# Phone microphone and PCB microphone

Phone-microphone testing remains the default. The app layout and controls remain
the same; the existing microphone labels describe the selected source. The PCB
record button still sends START/STOP. This checkout implements audio recording,
not camera/video capture. Any video implementation in another firmware/app must
retain its own START/STOP handling when these changes are merged.

## Select a source without changing the interface

| Firmware | App build setting | Result |
| --- | --- | --- |
| Existing micless firmware | unset or `EXPO_PUBLIC_AUDIO_SOURCE=phone` | Existing PCB button + phone microphone test |
| Updated micless firmware (`CONFIG_TIBBY_APP_MICROPHONE=y`, default) | `phone` | Same test, without initializing I2S |
| Updated mic-equipped firmware (`CONFIG_TIBBY_APP_MICROPHONE=n`) | `phone` | PCB button + phone microphone; no board audio sent |
| Updated mic-equipped firmware | `EXPO_PUBLIC_AUDIO_SOURCE=board` | PCB button + board microphone over BLE |
| Firmware without the new audio characteristic | `board` | Connection fails explicitly; no phone-mic fallback |

Set the app environment variable before starting Metro/exporting or building the
app. These are developer/build settings; there is no new source-selection screen.
Keep the app in the foreground for these tests. Board mode does not request phone
microphone permission. It still uses the existing conversation context, upload,
backend WAV validation, transcription/connection-check and reply playback flow.
The backend needs no changes: both sources produce mono PCM16 16 kHz WAV.

The mic-equipped firmware defaults to phone mode on each connection. A board app
explicitly selects board mode by writing byte `01` to the new characteristic
before arming controls. Thus the same mic-equipped firmware supports both app
builds. Changing builds/sources requires disconnecting and reconnecting.

## Firmware build and hardware configuration

The updated local source is `tibby_backend/tibby/tibby_fw_periph`. That directory
is in a separate nested Git repository. The portable artifact tracked in the
companion repository is [firmware-dual-microphone.patch](firmware-dual-microphone.patch).
It is a standalone patch against upstream commit
`08e1b3a459b9f2dc9beab9d95399f58991c60018`, and includes the earlier micless changes.
Do not also apply `firmware-app-microphone.patch` or `firmware-compatibility.patch`.
Do not apply it again to the already updated local source.

For a clean checkout of that upstream commit:

```sh
git apply --check /path/to/firmware-dual-microphone.patch
git apply /path/to/firmware-dual-microphone.patch
cd tibby_fw_periph
idf.py set-target esp32s3
idf.py menuconfig
idf.py build
```

`esp32s3` is the repository prototype target, not a verified identification of
the board on hand. Select its actual target. Under **TIBBY audio input**, keep
app microphone enabled for the current micless test. Disable it to include the
I2S driver and board-audio characteristic. Confirm the following against actual
hardware before flashing a matching build:

| Setting | Prototype default |
| --- | --- |
| Active-low record button, internal pull-up | GPIO 6 |
| I2S bit clock | GPIO 12 |
| I2S word select | GPIO 13 |
| I2S microphone data | GPIO 9 |
| I2S slot | Left (microphone L/R low) |
| Format | Philips I2S, 32-bit slots, 16 kHz |
| Conversion | Signed sample shifted right 16 bits to PCM16 |

These settings assume the prototype ICS-43434-style microphone. They do not
implement PDM or analog ADC microphones. Target-specific GPIO restrictions,
reserved pins, mic part/format, button polarity and pin conflicts with other
peripherals must be checked against the real board. Invalid I2S initialization
is logged; it does not prevent phone-microphone testing on mic-equipped firmware.

## Wire contract and lifecycle

The existing name `TIBBY_peripheral`, service `180D`, START/STOP notify
characteristic `2A37`, and legacy TTS write `2A38` are preserved. Legacy TTS
still only logs received bytes; this change does not implement PCB speaker playback.

Mic-equipped builds add notify/write characteristic
`7b930001-6d75-4f47-9a62-746962627901` under service `180D`.
Write exactly one byte (`00` phone, `01` board) with response to select the source.
Audio never travels on the START/STOP characteristic.

Each audio notification has an eight-byte header:

| Byte | Meaning |
| --- | --- |
| 0 | Protocol version `1` |
| 1 | `1`: PCM data, `2`: END, `3`: ERROR |
| 2-3 | Nonzero recording session ID, little-endian uint16 |
| 4-7 | Packet sequence, little-endian uint32, starting at zero |
| 8 onward | PCM16 little-endian samples for DATA; empty for END/ERROR |

Only DATA advances the sequence. The terminal marker carries the next expected
sequence. Receivers reject gaps, duplicates, session changes, invalid packets,
ERROR, empty clips, clips exceeding 30 seconds, and missing END. They copy exact
notification buffer ranges before reuse. An invalid/partial clip is never
submitted as successful audio. No packet metadata is uploaded as sound.

First PCB press sends START. The board waits up to three seconds for the app's
audio subscription, then starts I2S, discards startup samples and streams only
that interaction. A second press or 30 seconds of samples ends capture. END
is authoritative for board audio; STOP is advisory so a lost END cannot turn
partial audio into an upload. The receiver times out after 35 seconds.
Board audio stops on unsubscribe, disconnect or BLE stack reset. Reconnecting
does not resume an old recording. The microphone is disabled while idle.

The transport keeps every sample and splits blocks to negotiated ATT MTU minus
three bytes and the header, aligned to two-byte samples. It requests MTU 512
in firmware defaults; the phone controls actual negotiation. Brief allocation/
busy errors get bounded retries of the unsent packet. Persistent send errors,
I2S read errors and DMA receive overflow abort the clip. This detects loss; it
does not implement retransmission of accepted packets or offline audio storage.
Small MTUs or slow radios may fail the throughput test rather than supply usable
real-time audio. No codec or voice-activity detection has been added; explicit
button recording and the existing backend PCM format are used for this prototype.

## Merge with firmware currently running on the PCB

Keep the real firmware's board configuration, drivers, boot/power sequence,
camera/video behavior and unrelated peripherals. Port these pieces separately:

1. `include/audio_packet.h`: portable framing and MTU payload calculation.
2. `include/tibby_audio.h` and `src/tibby_audio.c`: button queue, phone/board
   selection, capture lifecycle, bounded I2S reads and error handling.
3. `src/gatt_svc.c` and `include/gatt_svc.h`: additional characteristic, source
   write, separate PCM/control sends, subscription and disconnect cleanup.
4. `main.c`: initialize capture before enabling button input; route a debounced
   physical press to `tibby_button_pressed()` and reset capture on BLE reset.
5. Kconfig pin/slot/sample conversion settings and preferred MTU default.

The example CMake source glob includes the new `.c` file. An explicit source
list in the real firmware must add it. Existing button/video handling should
call the controller once per press rather than installing a second interrupt
handler for the same button. Do not overwrite the current firmware wholesale
with this prototype or assume this patch applies cleanly to an unknown revision.

## Verification and physical test matrix

Automated app checks cover existing phone PCM/control behavior plus board WAV
assembly, sample preservation, sequence/session validation, terminal markers,
timeouts, cancellation, errors, source selection, separate notification streams,
and disconnects. Run `npm run typecheck`, `npm run lint`, and `npm test` in
`tibby_app`. These tests use fake transports; they do not exercise a radio or mic.

No ESP-IDF toolchain or PCB is available in this environment. Firmware compilation,
flash, audio quality, GPIO correctness and physical BLE throughput are unverified.
No firmware was flashed. Compile both `CONFIG_TIBBY_APP_MICROPHONE` configurations
with the team's actual ESP-IDF version before hardware use.

On real hardware, test these separately:

1. Default phone app + existing firmware: record button starts/stops phone audio;
   backend demo returns a labelled receipt, or Navigator transcribes actual speech.
2. Default phone app + mic-equipped updated firmware: repeat the same test; verify
   the PCB microphone does not stream and I2S is not enabled for the recording.
3. Board app + updated firmware: first press starts board capture; speak toward
   the PCB away from the phone; second press yields a valid backend receipt or
   transcript. Repeat at 30-second auto-stop; the next press must start a new clip.
4. Cancel, disarm, change conversation and disconnect during capture: no stale or
   partial upload/reply; reconnect/re-arm starts a new session.
5. Disconnect during transfer, reduce MTU/throughput, and check wrong microphone
   wiring/slot: show a transfer/validation error, never silently switch microphones.
6. Confirm video starts/stops in the actual video-enabled implementation separately;
   passing these audio checks does not verify camera behavior.

API references: [ESP-IDF I2S](https://docs.espressif.com/projects/esp-idf/en/stable/esp32s3/api-reference/peripherals/i2s.html),
[NimBLE GATT server](https://mynewt.apache.org/v1_11_0/network/ble_hs/ble_gatts.html).
