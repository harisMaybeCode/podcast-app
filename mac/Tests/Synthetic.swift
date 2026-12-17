import CoreAudio
import Foundation

// Compiled only by test.py. This source exercises both a 14-channel USB
// stream and 14 separate mono streams. Unused channels carry a decoy.
final class Synthetic {
    static let device = Vocaster(name: "Synthetic Vocaster", id: 0, channels: 14, usable: true)
    let queue = DispatchQueue(label: "test.audio")
    let timer: DispatchSourceTimer
    init(_ ring: CaptureRing) {
        let layout = ProcessInfo.processInfo.environment["TEST_LAYOUT"]
        timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now(), repeating: .milliseconds(10))
        var sent = 0
        timer.setEventHandler {
            if layout == "lost" && sent > 0 { return }
            let realtime = layout == "realtime"
            let count = realtime ? 480 : 4801
            let planar = layout == "planar"
            let channels = layout == "short" ? 4 : 14
            let streams = planar ? channels : 1
            let stride = channels / streams
            let buffers = AudioBufferList.allocate(maximumBuffers: streams)
            let data = UnsafeMutablePointer<Float>.allocate(capacity: count * channels)
            defer {
                data.deallocate()
                buffers.unsafeMutablePointer.deallocate()
            }
            data.initialize(repeating: 0.9375, count: count * channels)
            for s in 0..<streams {
                buffers[s] = AudioBuffer(mNumberChannels: UInt32(stride),
                                         mDataByteSize: UInt32(count * stride * 4),
                                         mData: data + s * count * stride)
            }
            if realtime {
                for i in 0..<count {
                    let phase = Double(i) * (2 * .pi / 120)
                    data[i * stride + 4] = Float(0.5 * sin(phase))
                    data[i * stride + 5] = Float(0.25 * sin(phase * 2))
                }
            } else if channels >= 6 {
                for i in 0..<count {
                    data[planar ? 4 * count + i : i * stride + 4] = (sent + i) % 2 == 0 ? 0.5 : -0.5
                    data[planar ? 5 * count + i : i * stride + 5] = (sent + i) % 4 < 2 ? -0.25 : 0.25
                }
            }
            sent += count
            ring.receive(buffers)
        }
        timer.resume()
    }
    func stop() {
        timer.cancel()
        queue.sync {}
    }
}
