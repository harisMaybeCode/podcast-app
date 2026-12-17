# Two microphones on one Mac

Run the studio server on the Mac connected to the Vocaster Two for in-person sessions. The helper uses Core Audio directly. It saves two separate, uncompressed 24-bit mono WAVs at 48 kHz on that Mac. Both files together use about 1.04 GB per hour, in addition to the video. A single take can run for just over eight hours before reaching the WAV size limit.

## First use

On macOS 15 or later with Swift 6 and the Xcode Command Line Tools, run these commands from the studio directory.

```sh
./mac/build.sh
./mac/bin/vocaster --list
```

Connect both XLR microphones and power on the interface. The device check only lists Vocaster Two interfaces. It reports `"available":true` when exactly one offers compatible inputs. The helper never switches to a built-in microphone.

Make a short test take before the interview. Allow microphone access for the app launching the studio when macOS asks. Speak into each microphone in turn and check the two files. The browser has separate recording permissions. For video sync, clap once on camera after recording starts. The WAVs can include audio from the countdown.

**Pause recording** stops adding frames to both WAVs. The meters and mute controls remain active. The live audio feed sends silence during the pause. **Resume recording** continues the same files. In standalone mode the matching commands are `pause` and `resume`.

Each software mute replaces that microphone with silence from the next audio buffer. It affects its WAV file, the studio level meter and the live mono mix. The other microphone keeps recording, so it can still pick up voices in the room. These controls leave the Vocaster hardware and its direct headphone monitoring alone.

| File | Focusrite input | Source |
| --- | --- | --- |
| `host.wav` | 5 | Host XLR |
| `guest.wav` | 6 | Guest XLR |

The first two channels carry a video call mix. The helper reads zero-based indices 4 and 5 from the full Core Audio device. Focusrite documents the mapping and rate at [https://support.focusrite.com/hc/en-gb/articles/5830218712082-Vocaster-One-and-Vocaster-Two-Channel-Ordering](https://support.focusrite.com/hc/en-gb/articles/5830218712082-Vocaster-One-and-Vocaster-Two-Channel-Ordering) and [https://userguides.focusrite.com/hc/en-gb/articles/26905068611730-Vocaster-Two-specifications](https://userguides.focusrite.com/hc/en-gb/articles/26905068611730-Vocaster-Two-specifications).

## Recording and recovery

Studio stores the files under `vocaster/<room>/<take>/` in its data directory. Keep both originals until you have checked your backup. The helper has no network connection. A remote server cannot access the Mac’s USB inputs.

For a standalone recording, use a fresh directory. Type `stop` and press Return to finish.

```sh
./mac/bin/vocaster --output "$HOME/Movies/GAH-$(date +%Y%m%d-%H%M%S)"
```

The helper writes WAV lengths and syncs files approximately once a second. Following a crash, check each file up to the last saved header. A short tail may be missing. If there are extra audio bytes beyond the header length, FFmpeg can try to salvage them. Run these commands on copies in the take directory after recording has stopped.

```sh
ffmpeg -n -ignore_length 1 -i host.wav -c copy recovered-host.wav
ffmpeg -n -ignore_length 1 -i guest.wav -c copy recovered-guest.wav
```

## Server interface and tests

The executable takes `--list` or `--output <new or empty folder> [--mute-host] [--mute-guest] [--mix]`. The mute flags take effect before the first sample. Keep stdin open and consume newline-delimited JSON on stdout. Send `host off` or `guest off` on its own line to mute, then `host on` or `guest on` to unmute. The helper acknowledges the initial settings at frame zero and each change at its first affected frame. A line containing `stop`, EOF, SIGINT, SIGTERM or SIGHUP stops recording. Wait for the process to exit before serving files.

With `--mix`, pass a writable pipe or socket as file descriptor 3. Read raw signed 16-bit little-endian mono PCM at 48 kHz, averaging the two channels after muting. Frame numbers match both WAV files. Read continuously and handle byte splits. The helper buffers up to 250 ms on a stalled pipe, then closes the mix and reports an error. Both local WAVs continue. The client must keep its audio silent if the mix fails, since switching to the browser’s microphone could bypass a mute. Omitting `--mix` disables the additional stream.

| Event | Fields |
| --- | --- |
| `devices` | `available`, `devices` with `id`, `name`, `channels` and `usable` |
| `started` | `startedAt` in Unix milliseconds, `device`, `sampleRate`, `bits` |
| `mutes` | `hostMuted`, `guestMuted` and zero-based `frame` |
| `levels` | `hostMuted`, `guestMuted`, `host` and `guest` linear peaks from 0 to 1, about ten times per second |
| `mixError` | `message` indicating that the mix stopped while the WAVs continue |
| `stopped` | `frames`, `duration` in seconds |
| `error` | `message`, followed by exit status 1 |

Run `python3 mac/test.py` from the studio directory. It builds a separate temporary executable with synthetic 14-channel input. It checks channel separation, frame-accurate mutes, live mix levels, stalled pipes, PCM bytes, the ring buffer, graceful stops, forced termination, device loss and overwrite protection without opening a microphone. The synthetic build reports a fake device for `--list`. Its `TEST_LAYOUT=realtime` mode generates a 400 Hz host tone and an 800 Hz guest tone at normal recording speed. A hardware test is still needed to verify permissions, channel routing and sync on the actual interface.
