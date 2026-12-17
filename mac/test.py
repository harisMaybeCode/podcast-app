"""Build and exercise an offline-only test executable. No microphone access."""

import json
import math
import os
from pathlib import Path
import platform
import signal
import subprocess
import tempfile
import threading
import wave

base = Path(__file__).resolve().parent


def read_event(process, event):
    while line := process.stdout.readline():
        info = json.loads(line)
        if info["event"] == event:
            return info
        assert info["event"] in ("levels", "mutes"), info
    raise AssertionError(f"Missing event {event}")


def check_wav(directory, role, frames=None):
    path = directory / f"{role}.wav"
    with wave.open(str(path), "rb") as wav:
        assert wav.getparams()[:3] == (1, 3, 48000)
        n = wav.getnframes()
        assert n > 0
        assert frames is None or n == frames
        pattern = [0.5, -0.5] if role == "host" else [-0.25, -0.25, 0.25, 0.25]
        cycle = b"".join(int(x * 8388608).to_bytes(3, "little", signed=True) for x in pattern)
        assert wav.readframes(n) == (cycle * (n // len(pattern) + 1))[:n * 3]
        if frames is not None:
            assert path.stat().st_size == 44 + 3 * n + n % 2
        return n


with tempfile.TemporaryDirectory() as root:
    executable = Path(root) / "offline"
    subprocess.run(["xcrun", "swiftc", "-O", "-target", f"{platform.machine()}-apple-macosx15.0",
                    "-D", "SYNTHETIC", "Capture.swift", "WAV.swift", "Tests/Synthetic.swift",
                    "main.swift", "-o", str(executable)], cwd=base, check=True)
    devices = json.loads(subprocess.check_output([executable, "--list"]))
    assert devices["available"] and devices["devices"][0]["name"] == "Synthetic Vocaster"

    def launch(folder, layout="interleaved"):
        return subprocess.Popen([executable, "--output", folder], env={**os.environ, "TEST_LAYOUT": layout},
                                stdout=subprocess.PIPE, stdin=subprocess.PIPE, text=True)

    def launch_mix(folder, *flags):
        reader, writer = os.pipe()
        try:
            process = subprocess.Popen(
                ["/bin/sh", "-c", 'exec 3>&"$1"; shift; exec "$@"', "mix", str(writer),
                 executable, "--output", folder, "--mix", *flags],
                env={**os.environ, "TEST_LAYOUT": "realtime"}, pass_fds=(writer,),
                stdout=subprocess.PIPE, stdin=subprocess.PIPE, text=True)
            return process, os.fdopen(reader, "rb")
        finally:
            os.close(writer)

    def command(process, text):
        process.stdin.write(text + "\n")
        process.stdin.flush()

    directory = Path(root) / "mutes"
    process, mix = launch_mix(directory, "--mute-host", "--mute-guest")
    with process, mix:
        pcm = bytearray()
        reader = threading.Thread(target=lambda: pcm.extend(mix.read()))
        reader.start()
        read_event(process, "started")
        states = []
        for action, host, guest in [(None, True, True), ("host on", False, True),
                                    ("guest on", False, False), ("host off", True, False),
                                    ("guest off", True, True)]:
            if action:
                command(process, action)
            change = read_event(process, "mutes")
            assert (change["hostMuted"], change["guestMuted"]) == (host, guest)
            frame = change["frame"]
            assert frame % 480 == 0
            assert (frame > states[-1][0]) if states else (frame == 0)
            states.append((frame, host, guest))
            for _ in range(2):
                levels = read_event(process, "levels")
                assert (levels["hostMuted"], levels["guestMuted"]) == (host, guest)
                assert not host or levels["host"] == 0
                assert not guest or levels["guest"] == 0
            assert levels["host"] == (0 if host else 0.5)
            assert levels["guest"] == (0 if guest else 0.25)
        command(process, "stop")
        frames = read_event(process, "stopped")["frames"]
        assert process.wait(timeout=5) == 0
        reader.join(timeout=3)
        assert len(pcm) == frames * 2
        with wave.open(str(directory / "host.wav")) as h, wave.open(str(directory / "guest.wav")) as g:
            assert h.getnframes() == g.getnframes() == frames
            originals = (h.readframes(frames), g.readframes(frames))
        for (start, host, guest), (end, *_) in zip(states, states[1:] + [(frames,)]):
            for i in range(start, end):
                phase = (i % 120) * (2 * math.pi / 120)
                expected = (0 if host else 0.5 * math.sin(phase), 0 if guest else 0.25 * math.sin(2 * phase))
                for track, value in zip(originals, expected):
                    actual = int.from_bytes(track[i * 3:i * 3 + 3], "little", signed=True)
                    assert abs(actual - round(value * 8388608)) <= (1 if value else 0)
                mixed = int.from_bytes(pcm[i * 2:i * 2 + 2], "little", signed=True)
                assert abs(mixed - round(sum(expected) * 16384)) <= (0 if host and guest else 1)
        print("Mute acknowledgements, both 24-bit WAVs, levels and 16-bit pipe match at each frame")

    directory = Path(root) / "paused"
    process, mix = launch_mix(directory)
    with process, mix:
        pcm = bytearray()
        reader = threading.Thread(target=lambda: pcm.extend(mix.read()))
        reader.start()
        assert read_event(process, "started")["canPause"]
        read_event(process, "levels")
        command(process, "pause")
        first = read_event(process, "pause")
        cut = first["frame"]
        assert first["paused"] and first["inputFrame"] == cut > 0
        read_event(process, "levels")
        command(process, "host off")
        muted = read_event(process, "mutes")
        assert muted["hostMuted"] and muted["frame"] == cut < muted["inputFrame"]
        for _ in range(2):
            levels = read_event(process, "levels")
        assert levels["host"] == 0 and levels["guest"] == 0.25
        command(process, "resume")
        resume = read_event(process, "pause")
        assert not resume["paused"] and resume["frame"] == cut
        for _ in range(2):
            read_event(process, "levels")
        command(process, "pause")
        second = read_event(process, "pause")
        assert second["paused"] and second["frame"] > cut
        read_event(process, "levels")
        command(process, "stop")
        end = read_event(process, "stopped")
        assert process.wait(timeout=5) == 0
        reader.join(timeout=3)
        frames = end["frames"]
        assert frames == second["frame"] == cut + second["inputFrame"] - resume["inputFrame"]
        assert end["inputFrames"] > second["inputFrame"]
        assert len(pcm) == end["inputFrames"] * 2
        assert any(pcm[:2 * cut])
        assert not any(pcm[2 * cut:2 * resume["inputFrame"]])
        assert any(pcm[2 * resume["inputFrame"]:2 * second["inputFrame"]])
        assert not any(pcm[2 * second["inputFrame"]:])
        for role in ("host", "guest"):
            with wave.open(str(directory / f"{role}.wav")) as wav:
                assert wav.getnframes() == frames
                assert any(wav.readframes(cut))
                assert any(wav.readframes(frames - cut)) == (role == "guest")
        print("Pause omits both WAV spans, keeps mute and meters live, silences mix, stops while paused")

    for mode in ("blocked", "disconnected"):
        directory = Path(root) / mode
        process, mix = launch_mix(directory)
        with process, mix:
            if mode == "disconnected":
                mix.close()
            read_event(process, "started")
            read_event(process, "mixError")
            for _ in range(3):
                levels = read_event(process, "levels")
                assert levels["host"] == 0.5 and levels["guest"] == 0.25
            command(process, "stop")
            frames = read_event(process, "stopped")["frames"]
            assert process.wait(timeout=5) == 0
            for role in ("host", "guest"):
                with wave.open(str(directory / f"{role}.wav")) as wav:
                    assert wav.getnframes() == frames and frames >= 9000
            print(f"{mode} mix: error reported and both WAVs continued")

    with subprocess.Popen([executable, "--output", Path(root) / "missing", "--mix"],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as process:
        assert "descriptor 3" in read_event(process, "error")["message"]
        assert process.wait(timeout=5) != 0

    for layout, shutdown in [("interleaved", "command"), ("planar", "signal"), ("interleaved", "eof")]:
        directory = Path(root) / shutdown
        with launch(directory, layout) as process:
            started = read_event(process, "started")
            assert started["bits"] == 24 and started["sampleRate"] == 48000
            for _ in range(13 if shutdown == "command" else 2):
                levels = read_event(process, "levels")
                assert levels["host"] == 0.5 and levels["guest"] == 0.25
            if shutdown == "command":
                check_wav(directory, "host")  # Checkpoint readable while still running.
                process.stdin.write("stop\n")
                process.stdin.flush()
            elif shutdown == "signal":
                process.send_signal(signal.SIGINT)
            else:
                process.stdin.close()
            frames = read_event(process, "stopped")["frames"]
            assert process.wait(timeout=5) == 0
            if shutdown == "command":
                assert frames > 2**19  # Ring wrapped.
            for role in ("host", "guest"):
                check_wav(directory, role, frames)
            print(f"{layout}, {shutdown}: {frames} frames on both tracks")

        with launch(directory, layout) as process:
            assert "empty" in read_event(process, "error")["message"]
            assert process.wait(timeout=5) != 0
            check_wav(directory, "host", frames)

    directory = Path(root) / "crash"
    with launch(directory) as process:
        read_event(process, "started")
        for _ in range(12):
            read_event(process, "levels")
        process.kill()
        process.wait(timeout=5)
        assert check_wav(directory, "host") == check_wav(directory, "guest")
        print("Forced termination: both WAVs readable up to the last checkpoint")

    for layout, message in [("short", "channels changed"), ("lost", "input stopped")]:
        directory = Path(root) / layout
        with launch(directory, layout) as process:
            if layout == "lost":
                read_event(process, "started")
            assert message in read_event(process, "error")["message"]
            assert process.wait(timeout=5) != 0
            if layout == "lost":
                assert check_wav(directory, "host") == check_wav(directory, "guest")
            print(f"{layout}: correct error")
