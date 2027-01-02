#if os(macOS)
import XCTest
@testable import LuminaCore

@MainActor
final class NativeMusicHorizonSignalTests: XCTestCase {
    func testDecodedPlayingUsesTheMeasuredStereoPeaksWithoutSynthesis() {
        let levels = NativeMusicTransport.PeakLevels(left: 0.25, right: 0.75)

        let signal = NativeMusicHorizonSignal.resolve(
            isPlaying: true,
            mode: .decoded,
            isRemoteOutput: false,
            levels: levels
        )

        XCTAssertEqual(signal, .active(left: 0.25, right: 0.75))
    }

    func testDecodedPlayingWithoutAReadingStaysHonest() {
        let signal = NativeMusicHorizonSignal.resolve(
            isPlaying: true,
            mode: .decoded,
            isRemoteOutput: false,
            levels: nil
        )

        XCTAssertEqual(signal, .waitingForLevels)
    }

    func testStreamingDoesNotReuseOrInventAVisualizerReading() {
        let signal = NativeMusicHorizonSignal.resolve(
            isPlaying: true,
            mode: .streaming,
            isRemoteOutput: false,
            levels: .init(left: 1, right: 1)
        )

        XCTAssertEqual(signal, .unavailable(.requiresDecodedPlayback))
    }

    func testPausedPlaybackDoesNotReuseAStaleReading() {
        let signal = NativeMusicHorizonSignal.resolve(
            isPlaying: false,
            mode: .decoded,
            isRemoteOutput: false,
            levels: .init(left: 1, right: 1)
        )

        XCTAssertEqual(signal, .unavailable(.notPlaying))
    }

    func testRemoteOutputIsExplicitlyUnavailable() {
        let signal = NativeMusicHorizonSignal.resolve(
            isPlaying: true,
            mode: .decoded,
            isRemoteOutput: true,
            levels: .init(left: 0.5, right: 0.5)
        )

        XCTAssertEqual(signal, .unavailable(.remoteOutput))
    }
}
#endif
