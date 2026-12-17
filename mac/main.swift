import AVFoundation
import Foundation
import Synchronization

struct Failure: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

func send(_ event: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: event) else { return }
    data.append(10)
    do { try FileHandle.standardOutput.write(contentsOf: data) }
    catch { quit.store(true, ordering: .relaxed) }
}

let quit = Atomic<Bool>(false)
func stopping() -> Bool { quit.load(ordering: .relaxed) }

func waitForPermission() throws {
    if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
        let answer = DispatchSemaphore(value: 0)
        AVCaptureDevice.requestAccess(for: .audio) { _ in answer.signal() }
        while answer.wait(timeout: .now() + 0.1) == .timedOut {
            if stopping() { return }
        }
    }
    guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
        throw Failure("Allow microphone access for the app running Studio in System Settings → Privacy & Security → Microphone.")
    }
}

func run() throws {
    let args = Array(CommandLine.arguments.dropFirst())
    if args == ["--list"] {
        #if SYNTHETIC
        let devices = [Synthetic.device]
        #else
        let devices = try Vocaster.devices()
        #endif
        send(["event": "devices", "available": devices.filter(\.usable).count == 1,
              "devices": devices.map { ["id": $0.id, "name": $0.name, "channels": $0.channels,
                                         "usable": $0.usable] as [String: Any] }])
        return
    }
    let options = Set(args.dropFirst(2))
    guard args.count >= 2, args[0] == "--output", !args[1].isEmpty,
          options.isSubset(of: ["--mix", "--mute-host", "--mute-guest"]) else {
        throw Failure("Usage: vocaster --list | --output <new or empty folder> [--mix] [--mute-host] [--mute-guest]")
    }
    var controls = CaptureControls(bits: (options.contains("--mute-host") ? 1 : 0) |
                                       (options.contains("--mute-guest") ? 2 : 0))
    let ring = CaptureRing(controls)
    signal(SIGPIPE, SIG_IGN)
    let signals = [SIGINT, SIGTERM, SIGHUP].map { number in
        signal(number, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: number, queue: .global())
        source.setEventHandler { quit.store(true, ordering: .relaxed) }
        source.resume()
        return source
    }
    defer { signals.forEach { $0.cancel() } }
    DispatchQueue.global().async {
        while let input = readLine() {
            let command = input.trimmingCharacters(in: .whitespacesAndNewlines)
            if command == "stop" { break }
            switch command {
            case "host on", "host off", "guest on", "guest off":
                ring.setMuted(host: command.hasPrefix("host "), muted: command.hasSuffix(" off"))
            case "pause", "resume":
                ring.setPaused(command == "pause")
            default: continue
            }
        }
        quit.store(true, ordering: .relaxed)
    }

    #if SYNTHETIC
    let device = Synthetic.device
    #else
    let device = try Vocaster.select()
    try waitForPermission()
    #endif
    if stopping() { throw Failure("Stopped before recording began.") }
    let tracks = try Tracks(at: URL(fileURLWithPath: args[1], isDirectory: true),
                            mixEnabled: options.contains("--mix"))
    var finalized = false
    defer { if !finalized { try? tracks.checkpoint() } }
    #if SYNTHETIC
    let source = Synthetic(ring)
    let stop = { source.stop() }
    #else
    let proc = try device.start(ring)
    let stop = { device.stop(proc) }
    #endif
    var live = true
    defer {
        if live { stop() }
        withExtendedLifetime(ring) {}
    }
    let origin = Date().timeIntervalSince1970
    var lastInput = ProcessInfo.processInfo.systemUptime
    var lastSave = lastInput
    var savedFrames = 0
    var lastLevels = lastInput
    func acknowledge(_ change: CaptureControls) {
        let pauseChanged = change.paused != controls.paused
        controls = change
        if pauseChanged {
            send(["event": "pause", "paused": change.paused, "frame": tracks.frames,
                  "inputFrame": change.frame])
        } else {
            send(["event": "mutes", "frame": tracks.frames, "inputFrame": change.frame,
                  "hostMuted": change.host, "guestMuted": change.guest])
        }
    }
    func drain() throws {
        try ring.drain { samples in
            lastInput = ProcessInfo.processInfo.systemUptime
            if tracks.inputFrames == 0 {
                send(["event": "started", "device": device.name, "sampleRate": 48000, "bits": 24,
                      "startedAt": ring.startedAt(fallback: origin), "canPause": true])
                acknowledge(controls)
            }
            let begin = tracks.inputFrames
            for change in ring.controlChanges(through: begin + samples.count) {
                let part = (tracks.inputFrames - begin)..<(change.frame - begin)
                if !part.isEmpty { try tracks.append(UnsafeBufferPointer(rebasing: samples[part]), paused: controls.paused) }
                tracks.clearPeaks()
                acknowledge(change)
            }
            let remainder = samples[(tracks.inputFrames - begin)...]
            if !remainder.isEmpty { try tracks.append(UnsafeBufferPointer(rebasing: remainder), paused: controls.paused) }
        }
    }
    while !stopping() {
        try drain()
        let now = ProcessInfo.processInfo.systemUptime
        if now - lastInput > 3 { throw Failure("Vocaster input stopped. Check the USB connection.") }
        if tracks.inputFrames > 0 && now - lastLevels >= 0.1 {
            send(["event": "levels", "host": tracks.peaks.x, "guest": tracks.peaks.y,
                  "hostMuted": controls.host, "guestMuted": controls.guest])
            tracks.clearPeaks()
            lastLevels = now
        }
        if now - lastSave >= 1 && tracks.frames != savedFrames {
            try tracks.checkpoint()
            lastSave = now
            savedFrames = tracks.frames
        }
        usleep(10_000)
    }
    stop()
    live = false
    try drain()
    guard tracks.frames > 0 else { throw Failure("Stopped before receiving any audio.") }
    for change in ring.controlChanges(through: tracks.inputFrames) { acknowledge(change) }
    tracks.finishMix()
    try tracks.checkpoint()
    finalized = true
    send(["event": "stopped", "frames": tracks.frames, "inputFrames": tracks.inputFrames,
          "duration": Double(tracks.frames) / 48000])
}

do { try run() } catch {
    send(["event": "error", "message": error.localizedDescription])
    exit(1)
}
