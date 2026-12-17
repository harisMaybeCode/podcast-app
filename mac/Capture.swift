import AVFoundation
import CoreAudio
import Synchronization

private func check(_ status: OSStatus, _ operation: String) throws {
    guard status == noErr else { throw Failure("Core Audio could not \(operation) (\(status)).") }
}

private func objects(_ parent: AudioObjectID, _ selector: AudioObjectPropertySelector,
                     _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) throws -> [AudioObjectID] {
    var address = AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: 0)
    var bytes: UInt32 = 0
    try check(AudioObjectGetPropertyDataSize(parent, &address, 0, nil, &bytes), "count audio objects")
    if bytes == 0 { return [] }
    let stride = MemoryLayout<AudioObjectID>.size
    var ids = [AudioObjectID](repeating: 0, count: Int(bytes) / stride)
    try check(AudioObjectGetPropertyData(parent, &address, 0, nil, &bytes, &ids), "list audio objects")
    return Array(ids.prefix(Int(bytes) / stride))
}

struct Vocaster {
    let name: String
    let id: AudioDeviceID
    let channels: Int
    let usable: Bool

    static func devices() throws -> [Vocaster] {
        let ids = try objects(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDevices)
        var result: [Vocaster] = []
        for id in ids {
            var address = AudioObjectPropertyAddress(mSelector: kAudioObjectPropertyName,
                                                     mScope: kAudioObjectPropertyScopeGlobal, mElement: 0)
            var unmanaged: Unmanaged<CFString>?
            var bytes = UInt32(MemoryLayout.size(ofValue: unmanaged))
            guard AudioObjectGetPropertyData(id, &address, 0, nil, &bytes, &unmanaged) == noErr,
                  let name = unmanaged?.takeRetainedValue() as String? else { continue }
            let model = name.lowercased().filter { $0.isLetter || $0.isNumber }
            guard model.contains("vocastertwo") || model.contains("vocaster2") else { continue }
            let streams = try objects(id, kAudioDevicePropertyStreams, kAudioDevicePropertyScopeInput)
            var count = 0
            var supported = true
            for stream in streams {
                address.mSelector = kAudioStreamPropertyVirtualFormat
                var format = AudioStreamBasicDescription()
                bytes = UInt32(MemoryLayout.size(ofValue: format))
                try check(AudioObjectGetPropertyData(stream, &address, 0, nil, &bytes, &format),
                          "read Vocaster input format")
                let flags = format.mFormatFlags
                if format.mSampleRate != 48_000 || format.mFormatID != kAudioFormatLinearPCM ||
                    flags & kAudioFormatFlagIsFloat == 0 || flags & kAudioFormatFlagIsBigEndian != 0 ||
                    format.mBitsPerChannel != 32 || format.mBytesPerFrame != 4 * format.mChannelsPerFrame {
                    supported = false
                }
                count += Int(format.mChannelsPerFrame)
            }
            result.append(Vocaster(name: name, id: id, channels: count, usable: supported && count >= 6))
        }
        return result
    }

    static func select() throws -> Vocaster {
        let all = try devices()
        let usable = all.filter(\.usable)
        if all.isEmpty { throw Failure("Connect and power on a Vocaster Two, then try again.") }
        guard let device = usable.first else {
            throw Failure("Check the Vocaster Two in Audio MIDI Setup. Inputs 5 and 6 must be available at 48 kHz.")
        }
        guard usable.count == 1 else { throw Failure("Connect just one Vocaster Two.") }
        return device
    }

    func start(_ ring: CaptureRing) throws -> AudioDeviceIOProcID {
        var proc: AudioDeviceIOProcID?
        let status = AudioDeviceCreateIOProcID(id, { _, _, data, inputTime, _, _, context in
            let ring = Unmanaged<CaptureRing>.fromOpaque(context!).takeUnretainedValue()
            let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: data))
            let stamp = inputTime.pointee
            ring.receive(buffers, hostTime: stamp.mFlags.contains(.hostTimeValid) ? stamp.mHostTime : 0)
            return noErr
        }, Unmanaged.passUnretained(ring).toOpaque(), &proc)
        try check(status, "attach to the Vocaster")
        guard let proc else { throw Failure("Core Audio did not attach to the Vocaster.") }
        let started = AudioDeviceStart(id, proc)
        if started != noErr {
            AudioDeviceDestroyIOProcID(id, proc)
            try check(started, "start the Vocaster")
        }
        return proc
    }

    func stop(_ proc: AudioDeviceIOProcID) {
        AudioDeviceStop(id, proc)
        AudioDeviceDestroyIOProcID(id, proc)
    }
}

// The low three bits select muted inputs and pause, the rest count input frames.
// One atomic update orders each command with respect to the audio callback.
struct CaptureControls: Sendable {
    let bits: Int
    var host: Bool { bits & 1 != 0 }
    var guest: Bool { bits & 2 != 0 }
    var paused: Bool { bits & 4 != 0 }
    var frame: Int { bits >> 3 }
}

// One producer on the audio thread, one consumer on the disk thread.
// No locks, disk operations, logging or heap allocations in the callback.
final class CaptureRing: @unchecked Sendable {
    private static let capacity = 1 << 19
    private let storage = UnsafeMutablePointer<SIMD2<Float>>.allocate(capacity: capacity)
    private let read = Atomic<Int>(0)
    private let written = Atomic<Int>(0)
    private let error = Atomic<Int>(0)
    private let firstTick = Atomic<UInt64>(0)
    private let state: Atomic<Int>
    private let changes = Mutex<[CaptureControls]>([])

    init(_ initial: CaptureControls) {
        state = Atomic(initial.bits)
        storage.initialize(repeating: .zero, count: Self.capacity)
    }
    deinit { storage.deallocate() }

    func setMuted(host: Bool, muted: Bool) {
        set(host ? 1 : 2, to: muted)
    }

    func setPaused(_ paused: Bool) {
        set(4, to: paused)
    }

    // Only the command reader and disk writer take this lock.
    private func set(_ bit: Int, to enabled: Bool) {
        changes.withLock { pending in
            let value = enabled ? state.bitwiseOr(bit, ordering: .acquiringAndReleasing)
                                : state.bitwiseAnd(~bit, ordering: .acquiringAndReleasing)
            pending.append(CaptureControls(bits: value.newValue))
        }
    }

    func controlChanges(through end: Int) -> [CaptureControls] {
        changes.withLock { pending in
            guard let next = pending.first, next.frame <= end else { return [] }
            let count = pending.prefix { $0.frame <= end }.count
            let ready = Array(pending.prefix(count))
            pending.removeFirst(count)
            return ready
        }
    }

    // AudioDeviceIOProc supplies one buffer per enabled input stream.
    // Accept a single interleaved stream or several channel groups.
    private func channel(_ index: Int, in buffers: UnsafeMutableAudioBufferListPointer)
        -> (data: UnsafePointer<Float>, stride: Int, frames: Int)? {
        var remaining = index
        for buffer in buffers {
            let stride = Int(buffer.mNumberChannels)
            if remaining < stride {
                guard let raw = buffer.mData else { return nil }
                let base = UnsafePointer(raw.assumingMemoryBound(to: Float.self))
                return (base + remaining, stride, Int(buffer.mDataByteSize) / (stride * 4))
            }
            remaining -= stride
        }
        return nil
    }

    func receive(_ buffers: UnsafeMutableAudioBufferListPointer, hostTime: UInt64 = 0) {
        guard error.load(ordering: .relaxed) == 0 else { return }
        // Focusrite DAW inputs 5 and 6, indexed from zero here.
        guard let host = channel(4, in: buffers), let guest = channel(5, in: buffers),
              host.frames == guest.frames else {
            error.store(1, ordering: .releasing)
            return
        }
        let begin = written.load(ordering: .relaxed)
        if begin == 0 { firstTick.store(hostTime, ordering: .relaxed) }
        let end = begin + host.frames
        guard end - read.load(ordering: .acquiring) <= Self.capacity else {
            error.store(2, ordering: .releasing)
            return
        }
        let claim = state.wrappingAdd(host.frames << 3, ordering: .acquiringAndReleasing)
        let muted = CaptureControls(bits: claim.oldValue)
        for i in 0..<host.frames {
            storage[(begin + i) & (Self.capacity - 1)] =
                SIMD2(muted.host ? 0 : host.data[i * host.stride],
                      muted.guest ? 0 : guest.data[i * guest.stride])
        }
        written.store(end, ordering: .releasing)
    }

    // Called after the consumer has acquired the first batch. Use the
    // hardware timestamp, which can precede the callback by a buffer.
    func startedAt(fallback: TimeInterval) -> Int64 {
        let first = firstTick.load(ordering: .relaxed)
        let now = AudioGetCurrentHostTime()
        guard first > 0, first <= now else { return Int64(fallback * 1000) }
        let age = Double(AudioConvertHostTimeToNanos(now - first)) / 1e9
        return Int64((Date().timeIntervalSince1970 - age) * 1000)
    }

    func drain(_ consume: (UnsafeBufferPointer<SIMD2<Float>>) throws -> Void) throws {
        var begin = read.load(ordering: .relaxed)
        let end = written.load(ordering: .acquiring)
        while begin < end {
            let slot = begin & (Self.capacity - 1)
            let count = min(end - begin, Self.capacity - slot, 8192)
            try consume(UnsafeBufferPointer(start: storage + slot, count: count))
            begin += count
            read.store(begin, ordering: .releasing)
        }
        switch error.load(ordering: .acquiring) {
        case 1: throw Failure("Vocaster input channels changed. Check both XLR inputs and reconnect.")
        case 2: throw Failure("Disk writes fell behind. Recording stopped to prevent gaps.")
        default: break
        }
    }
}
