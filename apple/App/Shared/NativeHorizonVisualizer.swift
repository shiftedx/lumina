#if os(iOS)
import LuminaCore
import SwiftUI

enum NativeHorizonVisualizerPreference {
    static let key = "native.audio.horizonVisualizer"
    static let defaultValue = true
}

@MainActor
struct NativeHorizonVisualizerToggle: View {
    @AppStorage(NativeHorizonVisualizerPreference.key)
    private var isEnabled = NativeHorizonVisualizerPreference.defaultValue

    var body: some View {
        Toggle("Horizon visualizer", isOn: $isEnabled)
            .tint(LuminaTheme.brand)
            .accessibilityIdentifier("horizonVisualizerToggle")
    }
}

@MainActor
struct NativeHorizonVisualizer: View {
    let session: NativeAudioSession
    let isPlaying: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage(NativeHorizonVisualizerPreference.key)
    private var isEnabled = NativeHorizonVisualizerPreference.defaultValue
    @State private var hasMonitoringLease = false

    private var signal: NativeMusicHorizonSignal {
        NativeMusicHorizonSignal.resolve(
            isPlaying: isPlaying,
            mode: session.playbackMode,
            isRemoteOutput: session.isSonos || session.isRemoteOutput,
            levels: session.musicLevels
        )
    }

    var body: some View {
        ZStack {
            if isEnabled {
                switch signal {
                case let .active(left, right):
                    NativeHorizonEnergyField(left: CGFloat(left), right: CGFloat(right), reduceMotion: reduceMotion)
                case .waitingForLevels:
                    NativeHorizonVisualizerStatus(message: "Waiting for live levels…")
                case let .unavailable(reason):
                    NativeHorizonVisualizerStatus(message: reason.message)
                }
            }
        }
        .onAppear { beginMonitoringIfNeeded() }
        .onChange(of: isEnabled) { _, _ in updateMonitoring() }
        .onChange(of: isPlaying) { _, _ in updateMonitoring() }
        .onChange(of: session.playbackMode) { _, _ in updateMonitoring() }
        .onChange(of: session.isSonos) { _, _ in updateMonitoring() }
        .onChange(of: session.isRemoteOutput) { _, _ in updateMonitoring() }
        .onDisappear { endMonitoring() }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Horizon visualizer")
        .accessibilityValue(accessibilityValue)
        .accessibilityIdentifier("horizonVisualizer")
        .accessibilityHidden(!isEnabled)
    }

    private var accessibilityValue: String {
        guard isEnabled else { return "Off" }
        switch signal {
        case let .active(left, right):
            return "On. Left \(percentage(left)) percent, right \(percentage(right)) percent."
        case .waitingForLevels:
            return "On. Waiting for live levels."
        case let .unavailable(reason):
            return "On. \(reason.message)."
        }
    }

    private func percentage(_ level: Float) -> Int {
        Int((level * 100).rounded())
    }

    private func beginMonitoringIfNeeded() {
        guard shouldMonitorLevels, !hasMonitoringLease else { return }
        NativeMusicLevelMonitoring.acquire(session)
        hasMonitoringLease = true
    }

    private var shouldMonitorLevels: Bool {
        isEnabled
            && isPlaying
            && session.playbackMode == .decoded
            && !session.isSonos
            && !session.isRemoteOutput
    }

    private func updateMonitoring() {
        if shouldMonitorLevels {
            beginMonitoringIfNeeded()
        } else {
            endMonitoring()
        }
    }

    private func endMonitoring() {
        guard hasMonitoringLease else { return }
        NativeMusicLevelMonitoring.release(session)
        hasMonitoringLease = false
    }
}

private struct NativeHorizonVisualizerStatus: View {
    let message: String

    var body: some View {
        Text(message)
            .font(.caption.weight(.semibold))
            .foregroundStyle(.white.opacity(0.92))
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(.black.opacity(0.48), in: Capsule(style: .continuous))
            .overlay { Capsule(style: .continuous).stroke(LuminaTheme.brand.opacity(0.45), lineWidth: 1) }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
            .padding(.bottom, 28)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

private extension NativeMusicHorizonSignal.UnavailableReason {
    var message: String {
        switch self {
        case .remoteOutput:
            return "Live levels are unavailable for remote output"
        case .requiresDecodedPlayback:
            return "Live levels require decoded playback"
        case .notPlaying:
            return "Play this track to activate the visualizer"
        }
    }
}

private struct NativeHorizonEnergyField: View {
    let left: CGFloat
    let right: CGFloat
    let reduceMotion: Bool

    private var peak: CGFloat { max(left, right) }
    private var levelPair: NativeHorizonLevelPair { .init(left: left, right: right) }

    var body: some View {
        GeometryReader { geometry in
            ZStack {
                NativeHorizonEnergyBands(left: left, right: right)
                    .fill(LuminaTheme.brand.opacity(0.62))
                    .overlay {
                        NativeHorizonEnergyBands(left: left, right: right)
                            .stroke(.white.opacity(0.23), lineWidth: 1)
                    }
                    .animation(reduceMotion ? nil : .easeOut(duration: 0.10), value: levelPair)

                Circle()
                    .stroke(LuminaTheme.brand.opacity(0.18 + 0.28 * peak), lineWidth: 1.5)
                    .frame(width: min(geometry.size.width, geometry.size.height) * 0.34)
                    .scaleEffect(1 + peak * (reduceMotion ? 0.04 : 0.10))
                    .opacity(peak > 0 ? 1 : 0)
                    .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: peak)
            }
        }
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    }
}

private struct NativeHorizonLevelPair: Equatable {
    let left: CGFloat
    let right: CGFloat
}

private struct NativeHorizonEnergyBands: Shape {
    var left: CGFloat
    var right: CGFloat

    var animatableData: AnimatablePair<CGFloat, CGFloat> {
        get { AnimatablePair(left, right) }
        set {
            left = newValue.first
            right = newValue.second
        }
    }

    func path(in rect: CGRect) -> Path {
        let segmentCount = 18
        let centerX = rect.midX
        let baseline = rect.minY + rect.height * 0.57
        let maximumHeight = rect.height * 0.22
        let maximumWidth = rect.width * 0.47
        let segmentWidth = maximumWidth / CGFloat(segmentCount)
        let gap = max(1, segmentWidth * 0.22)
        var path = Path()

        for index in 0..<segmentCount {
            let position = CGFloat(index + 1) / CGFloat(segmentCount)
            let taper = 0.85 - position * 0.38
            let xOffset = position * maximumWidth
            let leftHeight = maximumHeight * max(0, left) * taper
            let rightHeight = maximumHeight * max(0, right) * taper

            if leftHeight > 0.5 {
                path.addRoundedRect(
                    in: CGRect(
                        x: centerX - xOffset - segmentWidth + gap / 2,
                        y: baseline - leftHeight / 2,
                        width: max(1, segmentWidth - gap),
                        height: leftHeight
                    ),
                    cornerSize: CGSize(width: 2, height: 2)
                )
            }
            if rightHeight > 0.5 {
                path.addRoundedRect(
                    in: CGRect(
                        x: centerX + xOffset - gap / 2,
                        y: baseline - rightHeight / 2,
                        width: max(1, segmentWidth - gap),
                        height: rightHeight
                    ),
                    cornerSize: CGSize(width: 2, height: 2)
                )
            }
        }

        return path
    }
}
#endif
