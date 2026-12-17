import Foundation

// A stalled preview must never hold up the two lossless originals.
private final class LiveMix {
    private let fd: Int32 = 3
    private var pending = Data()
    private var failed = false

    init() throws {
        var metadata = stat()
        let flags = fcntl(fd, F_GETFL)
        guard flags >= 0, flags & O_ACCMODE != O_RDONLY, fstat(fd, &metadata) == 0,
              [S_IFIFO, S_IFSOCK].contains(metadata.st_mode & S_IFMT),
              fcntl(fd, F_SETFL, flags | O_NONBLOCK) != -1 else {
            throw Failure("The live microphone mix requires a writable pipe on descriptor 3.")
        }
    }

    private func fail() {
        guard !failed else { return }
        failed = true
        pending.removeAll()
        close(fd)
        send(["event": "mixError", "message": "Live mix interrupted. Both WAV tracks continue to record locally."])
    }

    func write(_ samples: UnsafeBufferPointer<SIMD2<Float>>, silent: Bool) {
        guard !failed else { return }
        for sample in samples {
            // 0.5 * (host + guest) * 32768, clipped to signed 16-bit PCM.
            let value: Int16 = silent ? 0 : Int16(min(32767, max(-32768, ((sample.x + sample.y) * 16384).rounded())))
            pending.append(UInt8(truncatingIfNeeded: value))
            pending.append(UInt8(truncatingIfNeeded: value >> 8))
        }
        while !pending.isEmpty {
            let count = pending.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
            if count > 0 {
                pending.removeFirst(count)
            } else if count < 0 && errno == EINTR {
                continue
            } else if count < 0 && errno == EAGAIN && pending.count <= 24_000 {
                return  // Retry on the next batch. Bound the queue to 250 ms.
            } else {
                fail()
                return
            }
        }
    }

    func finish() {
        if !pending.isEmpty { fail() }
    }
}

private final class MonoWAV {
    let file: FileHandle
    private var bytes: UInt32 = 0

    init(_ url: URL) throws {
        let fd = open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard fd >= 0 else {
            throw Failure("Cannot create \(url.lastPathComponent). \(String(cString: strerror(errno)))")
        }
        file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try file.write(contentsOf: header())
    }

    private func header() -> Data {
        var data = Data()
        func littleEndian<T: FixedWidthInteger>(_ x: T) {
            withUnsafeBytes(of: x.littleEndian) { data.append(contentsOf: $0) }
        }
        data.append(contentsOf: "RIFF".utf8)
        littleEndian(36 + bytes + (bytes & 1))
        data.append(contentsOf: "WAVEfmt ".utf8)
        littleEndian(UInt32(16))
        littleEndian(UInt16(1))  // linear PCM
        littleEndian(UInt16(1))  // mono
        littleEndian(UInt32(48000))
        littleEndian(UInt32(144000))
        littleEndian(UInt16(3))
        littleEndian(UInt16(24))
        data.append(contentsOf: "data".utf8)
        littleEndian(bytes)
        return data
    }

    func append(_ data: Data) throws {
        guard Int(bytes) + data.count <= Int(UInt32.max) - 37 else {
            throw Failure("Maximum WAV size reached. Start another take.")
        }
        try file.write(contentsOf: data)
        bytes += UInt32(data.count)
    }

    // Write the current length every second so even an interrupted take
    // can open in an editor. The next batch overwrites any pad byte.
    func checkpoint() throws {
        if bytes & 1 != 0 { try file.write(contentsOf: Data([0])) }
        try file.seek(toOffset: 0)
        try file.write(contentsOf: header())
        try file.seek(toOffset: 44 + UInt64(bytes))
        try file.synchronize()
    }
}

final class Tracks {
    private let host: MonoWAV, guest: MonoWAV
    private let mix: LiveMix?
    private(set) var peaks = SIMD2<Float>.zero
    // Commands use the continuous input clock. Only recorded frames reach disk.
    private(set) var inputFrames = 0
    private(set) var frames = 0

    init(at directory: URL, mixEnabled: Bool) throws {
        mix = mixEnabled ? try LiveMix() : nil
        let fm = FileManager.default
        try fm.createDirectory(at: directory, withIntermediateDirectories: true,
                               attributes: [.posixPermissions: 0o700])
        guard try fm.contentsOfDirectory(atPath: directory.path).isEmpty else {
            throw Failure("The recording folder must be empty. Choose a new folder for each take.")
        }
        host = try MonoWAV(directory.appendingPathComponent("host.wav"))
        guest = try MonoWAV(directory.appendingPathComponent("guest.wav"))
    }

    func append(_ samples: UnsafeBufferPointer<SIMD2<Float>>, paused: Bool) throws {
        let capacity = paused ? 0 : samples.count * 3
        var left = Data(capacity: capacity)
        var right = Data(capacity: capacity)
        func pack(_ sample: Float, into data: inout Data) {
            let value = Int32(min(8_388_607, max(-8_388_608, (sample * 8_388_608).rounded())))
            data.append(UInt8(truncatingIfNeeded: value))
            data.append(UInt8(truncatingIfNeeded: value >> 8))
            data.append(UInt8(truncatingIfNeeded: value >> 16))
        }
        for frame in samples {
            guard frame.x.isFinite && frame.y.isFinite else { throw Failure("Invalid input sample.") }
            peaks.x = max(peaks.x, min(1, abs(frame.x)))
            peaks.y = max(peaks.y, min(1, abs(frame.y)))
            if !paused {
                pack(frame.x, into: &left)
                pack(frame.y, into: &right)
            }
        }
        if !paused {
            try host.append(left)
            try guest.append(right)
            frames += samples.count
        }
        inputFrames += samples.count
        // Keep the worklet supplied without buffering private speech for resume.
        mix?.write(samples, silent: paused)
    }

    func clearPeaks() { peaks = .zero }
    func finishMix() { mix?.finish() }

    func checkpoint() throws {
        do { try host.checkpoint() } catch {
            try? guest.checkpoint()
            throw error
        }
        try guest.checkpoint()
    }
}
