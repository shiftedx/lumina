import LuminaCore
import SwiftUI

struct NativeMusicWaveform: View {
    let library: LuminaMusicLibrary
    let item: MediaItem
    let position: Double
    var focused = false
    @State private var samples: [UInt8]?
    @State private var sampledID: String?

    var body: some View {
        Canvas { context, size in
            let fraction = min(1, max(0, position / max(1, item.durationSeconds)))
            let cursor = fraction * size.width
            let ink = focused ? LuminaTheme.theater : Color.white
            let played = focused ? ink : LuminaTheme.brand
            let remaining = ink.opacity(0.36)
            guard sampledID == item.id, let samples else {
                let bar = CGRect(x: 0, y: size.height / 2 - 2, width: size.width, height: 4)
                context.fill(Path(bar), with: .color(remaining))
                context.fill(Path(CGRect(x: 0, y: bar.minY, width: cursor, height: 4)), with: .color(played))
                return
            }
            let count = min(samples.count, max(1, Int(size.width / 2.7)))
            let stride = size.width / CGFloat(count)
            let height = size.height - 10
            for index in 0..<count {
                let range = (index * samples.count / count)..<((index + 1) * samples.count / count)
                let level = max(1, CGFloat(samples[range].max() ?? 0) / 255 * height)
                let x = CGFloat(index) * stride
                let bar = CGRect(x: x, y: (height - level) / 2, width: stride * 0.65, height: level)
                context.fill(Path(bar), with: .color(x < cursor ? played : remaining))
            }
            for step in 0...50 {
                let tick = CGRect(x: size.width * CGFloat(step) / 50, y: height + 4, width: 1, height: step % 5 == 0 ? 6 : 3)
                context.fill(Path(tick), with: .color(ink.opacity(0.25)))
            }
            context.fill(Path(CGRect(x: cursor - 1, y: 0, width: 2, height: height)), with: .color(ink))
        }
        .accessibilityHidden(true)
        .allowsHitTesting(false)
        .task(id: item.id) {
            let peaks = await library.waveform(for: item)
            guard !Task.isCancelled else { return }
            samples = peaks
            sampledID = item.id
        }
    }
}
