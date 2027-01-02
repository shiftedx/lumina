import SwiftUI

@MainActor
enum NativeMusicLevelMonitoring {
    private static var referenceCounts: [ObjectIdentifier: Int] = [:]

    static func acquire(_ session: NativeAudioSession) {
        let identifier = ObjectIdentifier(session)
        let count = referenceCounts[identifier, default: 0]
        referenceCounts[identifier] = count + 1
        if count == 0 {
            session.attachMusicLevels()
        }
    }

    static func release(_ session: NativeAudioSession) {
        let identifier = ObjectIdentifier(session)
        guard let count = referenceCounts[identifier] else { return }
        if count <= 1 {
            referenceCounts.removeValue(forKey: identifier)
            session.detachMusicLevels()
        } else {
            referenceCounts[identifier] = count - 1
        }
    }
}

struct NativeMusicLevels: View {
    let session: NativeAudioSession

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hasMonitoringLease = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if session.playbackMode == .decoded, let levels = session.musicLevels {
                Text("Mixer levels").font(.caption.weight(.semibold)).foregroundStyle(LuminaTheme.brand)
                VStack(alignment: .leading, spacing: 4) {
                    NativeMusicLevelRow(label: "L", level: levels.left, reduceMotion: reduceMotion)
                    NativeMusicLevelRow(label: "R", level: levels.right, reduceMotion: reduceMotion)
                }
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Stereo output levels")
            }
        }
        .onAppear { beginMonitoring() }
        .onDisappear { endMonitoring() }
    }

    private func beginMonitoring() {
        guard !hasMonitoringLease else { return }
        NativeMusicLevelMonitoring.acquire(session)
        hasMonitoringLease = true
    }

    private func endMonitoring() {
        guard hasMonitoringLease else { return }
        NativeMusicLevelMonitoring.release(session)
        hasMonitoringLease = false
    }
}

private struct NativeMusicLevelRow: View {
    private static let segmentCount = 48

    let label: String
    let level: Float
    let reduceMotion: Bool

    private var filledSegments: Int {
        Int(ceil(Double(min(1, max(0, level))) * Double(Self.segmentCount)))
    }

    var body: some View {
        HStack(spacing: 6) {
            Text(label)
                .font(.caption2.monospaced().weight(.semibold))
                .foregroundStyle(.secondary)
                .frame(width: 10, alignment: .leading)

            HStack(spacing: 2) {
                ForEach(0..<Self.segmentCount, id: \.self) { index in
                    Capsule(style: .continuous)
                        .fill(index < filledSegments ? LuminaTheme.brand : LuminaTheme.brand.opacity(0.18))
                }
            }
            .frame(maxWidth: .infinity).frame(height: 6)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label == "L" ? "Left channel" : "Right channel")
        .accessibilityValue("\(Int((level * 100).rounded())) percent")
        .animation(reduceMotion ? nil : .linear(duration: 0.08), value: level)
    }
}
