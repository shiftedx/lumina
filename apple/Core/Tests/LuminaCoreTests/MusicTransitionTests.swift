import AVFoundation
import XCTest
@testable import LuminaCore

final class MusicTransitionTests: XCTestCase {
    func testSilenceAndUnreadableInputsUseTheConservativeZeroFallback() async throws {
        let outgoing = try pcmFile(duration: 4, impulses: [])
        let incoming = try pcmFile(duration: 4, impulses: [])
        defer {
            try? FileManager.default.removeItem(at: outgoing)
            try? FileManager.default.removeItem(at: incoming)
        }

        let silenceOverlap = await MusicTransition.overlap(outgoing: outgoing, incoming: incoming)
        let missingOverlap = await MusicTransition.overlap(
            outgoing: URL(fileURLWithPath: "/tmp/lumina-transition-missing-outgoing.wav"),
            incoming: incoming
        )
        XCTAssertEqual(silenceOverlap, 0)
        XCTAssertEqual(missingOverlap, 0)
    }

    func testImpulsesUseTheActualTailAndHeadPositions() async throws {
        let outgoing = try pcmFile(duration: 12, impulses: [9.5])
        let incoming = try pcmFile(duration: 12, impulses: [2.0])
        defer {
            try? FileManager.default.removeItem(at: outgoing)
            try? FileManager.default.removeItem(at: incoming)
        }

        let overlap = await MusicTransition.overlap(outgoing: outgoing, incoming: incoming)

        // The outgoing impulse is 2.5 s before its end and the incoming impulse
        // is 2 s after its start, so their content-aware alignment is 4.5 s.
        XCTAssertEqual(overlap, 4.5, accuracy: 0.03)
        XCTAssertGreaterThanOrEqual(overlap, 0)
        XCTAssertLessThanOrEqual(overlap, 10)
    }

    func testReliablePeriodicImpulsesAddTheShortestBeatAlignedOverlap() async throws {
        let outgoing = try pcmFile(duration: 12, impulses: [8.0, 8.5, 9.0, 9.5])
        let incoming = try pcmFile(duration: 12, impulses: [0.25, 0.75, 1.25, 1.75])
        defer {
            try? FileManager.default.removeItem(at: outgoing)
            try? FileManager.default.removeItem(at: incoming)
        }

        let overlap = await MusicTransition.overlap(outgoing: outgoing, incoming: incoming)

        // A 2.75 s single-onset alignment is extended by one 0.5 s beat so
        // two observed impulses land together on the transition timeline.
        XCTAssertEqual(overlap, 3.25, accuracy: 0.03)
    }

    func testCancellationReturnsTheConservativeFallback() async throws {
        let outgoing = try pcmFile(duration: 12, impulses: [9.5])
        let incoming = try pcmFile(duration: 12, impulses: [2.0])
        defer {
            try? FileManager.default.removeItem(at: outgoing)
            try? FileManager.default.removeItem(at: incoming)
        }

        let task = Task {
            await MusicTransition.overlap(outgoing: outgoing, incoming: incoming)
        }
        task.cancel()
        let result = await task.value

        XCTAssertEqual(result, 0)
    }

    private func pcmFile(duration: Double, impulses: [Double], sampleRate: Double = 8_000) throws -> URL {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("lumina-transition-\(UUID().uuidString).wav")
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1))
        let frameCount = AVAudioFrameCount((duration * sampleRate).rounded())
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount))
        buffer.frameLength = frameCount
        let channel = try XCTUnwrap(buffer.floatChannelData).pointee
        for frame in 0..<Int(frameCount) {
            channel[frame] = 0
        }
        for impulse in impulses {
            let frame = Int((impulse * sampleRate).rounded())
            guard (0..<Int(frameCount)).contains(frame) else { continue }
            channel[frame] = 1
        }
        let file = try AVAudioFile(forWriting: url, settings: format.settings)
        try file.write(from: buffer)
        return url
    }
}
