/// The only signal a Horizon visualizer may render: the current measured stereo peak.
///
/// The decoded transport is the source of truth. Streaming, remote output, paused
/// playback, and a decoded transport that has not emitted a reading remain explicit
/// non-active states rather than being filled with generated values.
public enum NativeMusicHorizonSignal: Equatable, Sendable {
    public enum UnavailableReason: String, Equatable, Sendable {
        case remoteOutput
        case requiresDecodedPlayback
        case notPlaying
    }

    case unavailable(UnavailableReason)
    case waitingForLevels
    case active(left: Float, right: Float)

    @MainActor
    public static func resolve(
        isPlaying: Bool,
        mode: NativeMusicTransport.Mode,
        isRemoteOutput: Bool,
        levels: NativeMusicTransport.PeakLevels?
    ) -> Self {
        if isRemoteOutput {
            return .unavailable(.remoteOutput)
        }
        guard mode == .decoded else {
            return .unavailable(.requiresDecodedPlayback)
        }
        guard isPlaying else {
            return .unavailable(.notPlaying)
        }
        guard let levels else {
            return .waitingForLevels
        }
        return .active(left: normalized(levels.left), right: normalized(levels.right))
    }

    private static func normalized(_ value: Float) -> Float {
        guard value.isFinite else { return 0 }
        return min(1, max(0, value))
    }
}
