import AVFoundation
import Foundation

/// Estimates a safe overlap for two local audio files from their boundary content.
public enum MusicTransition {
    private static let maximumSeconds = 10.0
    private static let envelopeHopSeconds = 0.01
    private static let readChunkFrames: AVAudioFrameCount = 4_096
    private static let activeThreshold = 0.08
    private static let onsetRiseThreshold = 0.12
    private static let onsetCooldownSeconds = 0.08
    private static let minimumBeatSeconds = 0.25
    private static let maximumBeatSeconds = 2.0

    /// Returns a content-aware overlap in seconds, bounded to 0...10.
    ///
    /// The decoder work is deliberately placed in a utility task so callers on the
    /// main actor never perform file I/O or PCM analysis there. Unsupported files,
    /// silence, and incomplete signal evidence conservatively return zero.
    public static func overlap(outgoing: URL, incoming: URL) async -> Double {
        let analysis = Task.detached(priority: .utility) {
            guard !Task.isCancelled else { return 0.0 }
            do {
                return try analyze(outgoing: outgoing, incoming: incoming)
            } catch {
                return 0.0
            }
        }

        return await withTaskCancellationHandler(operation: {
            let value = await analysis.value
            return Task.isCancelled ? 0.0 : value
        }, onCancel: {
            analysis.cancel()
        })
    }

    private struct Envelope {
        let values: [Double]
        let startTime: Double
        let hop: Double
        let duration: Double
        let totalDuration: Double
    }

    private struct BoundaryFeatures {
        let envelope: Envelope
        let normalized: [Double]
        let activeRange: ClosedRange<Int>
        let onsets: [Double]
        let beatPeriod: Double?

        var firstAnchor: Double {
            onsets.first ?? time(for: activeRange.lowerBound)
        }

        var lastAnchor: Double {
            onsets.last ?? time(for: activeRange.upperBound)
        }

        private func time(for index: Int) -> Double {
            envelope.startTime + Double(index) * envelope.hop
        }
    }

    private enum AnalysisError: Error {
        case unsupportedPCM
        case invalidFormat
    }

    private static func analyze(outgoing: URL, incoming: URL) throws -> Double {
        guard outgoing.isFileURL, incoming.isFileURL else { return 0.0 }
        try Task.checkCancellation()

        guard let tail = try readEnvelope(at: outgoing, fromTail: true),
              let head = try readEnvelope(at: incoming, fromTail: false),
              let outgoingFeatures = features(for: tail),
              let incomingFeatures = features(for: head) else {
            return 0.0
        }
        try Task.checkCancellation()

        let rawOverlap = outgoingFeatures.envelope.totalDuration - outgoingFeatures.lastAnchor
            + incomingFeatures.firstAnchor
        guard rawOverlap.isFinite else { return 0.0 }

        let selectedOverlap: Double
        if let beatPeriod = sharedBeatPeriod(outgoingFeatures, incomingFeatures),
           let beatAligned = beatAlignedOverlap(outgoingFeatures, incomingFeatures, period: beatPeriod) {
            selectedOverlap = beatAligned
        } else {
            selectedOverlap = rawOverlap
        }

        return min(max(0.0, selectedOverlap), maximumSeconds)
    }

    private static func readEnvelope(at url: URL, fromTail: Bool) throws -> Envelope? {
        try Task.checkCancellation()
        let file = try AVAudioFile(forReading: url)
        let format = file.processingFormat
        let sampleRate = format.sampleRate
        let totalFrames = file.length
        guard sampleRate.isFinite, sampleRate > 0, totalFrames > 0,
              format.channelCount > 0 else {
            return nil
        }

        let maximumFramesAsDouble = min(
            Double(Int64.max),
            (maximumSeconds * sampleRate).rounded(.up)
        )
        guard maximumFramesAsDouble > 0 else { return nil }
        let maximumFrames = Int64(maximumFramesAsDouble)
        let framesToRead = min(totalFrames, maximumFrames)
        guard framesToRead > 0 else { return nil }

        let startFrame = fromTail ? totalFrames - framesToRead : 0
        file.framePosition = startFrame

        let hopFramesAsDouble = (sampleRate * envelopeHopSeconds).rounded()
        guard hopFramesAsDouble.isFinite, hopFramesAsDouble > 0,
              hopFramesAsDouble <= Double(Int.max) else {
            throw AnalysisError.invalidFormat
        }
        let hopFrames = max(1, Int(hopFramesAsDouble))
        let estimatedCount = Int(ceil(Double(framesToRead) / Double(hopFrames)))
        var values = [Double]()
        values.reserveCapacity(estimatedCount)

        var framesRead: Int64 = 0
        var framesInWindow = 0
        var sumSquares = 0.0
        var peak = 0.0

        while framesRead < framesToRead {
            try Task.checkCancellation()
            let requested = min(Int64(readChunkFrames), framesToRead - framesRead)
            guard let buffer = AVAudioPCMBuffer(
                pcmFormat: format,
                frameCapacity: AVAudioFrameCount(requested)
            ) else {
                throw AnalysisError.invalidFormat
            }
            try file.read(into: buffer, frameCount: AVAudioFrameCount(requested))
            let actualFrames = Int(buffer.frameLength)
            guard actualFrames > 0 else { break }

            for frame in 0..<actualFrames {
                guard let magnitude = sampleMagnitude(in: buffer, frame: frame) else {
                    throw AnalysisError.unsupportedPCM
                }
                let boundedMagnitude = min(4.0, max(0.0, magnitude))
                sumSquares += boundedMagnitude * boundedMagnitude
                peak = max(peak, boundedMagnitude)
                framesInWindow += 1

                if framesInWindow == hopFrames {
                    values.append(envelopeValue(sumSquares: sumSquares, peak: peak, frames: framesInWindow))
                    framesInWindow = 0
                    sumSquares = 0
                    peak = 0
                }
            }

            framesRead += Int64(actualFrames)
            if actualFrames < requested { break }
        }

        if framesInWindow > 0 {
            values.append(envelopeValue(sumSquares: sumSquares, peak: peak, frames: framesInWindow))
        }
        guard !values.isEmpty, framesRead > 0 else { return nil }

        return Envelope(
            values: values,
            startTime: Double(startFrame) / sampleRate,
            hop: Double(hopFrames) / sampleRate,
            duration: Double(framesRead) / sampleRate,
            totalDuration: Double(totalFrames) / sampleRate
        )
    }

    private static func envelopeValue(sumSquares: Double, peak: Double, frames: Int) -> Double {
        let rms = sqrt(sumSquares / Double(max(1, frames)))
        // RMS is stable for music; the peak contribution keeps a short impulse
        // visible after it is reduced into a 10 ms envelope bucket.
        return max(rms, peak * 0.25)
    }

    private static func sampleMagnitude(in buffer: AVAudioPCMBuffer, frame: Int) -> Double? {
        let channelCount = Int(buffer.format.channelCount)
        guard channelCount > 0 else { return nil }

        if let data = buffer.floatChannelData {
            var magnitude = 0.0
            if buffer.format.isInterleaved {
                let offset = frame * channelCount
                for channel in 0..<channelCount {
                    magnitude = max(magnitude, abs(Double(data[0][offset + channel])))
                }
            } else {
                for channel in 0..<channelCount {
                    magnitude = max(magnitude, abs(Double(data[channel][frame])))
                }
            }
            return magnitude.isFinite ? magnitude : nil
        }

        if let data = buffer.int16ChannelData {
            var magnitude = 0.0
            if buffer.format.isInterleaved {
                let offset = frame * channelCount
                for channel in 0..<channelCount {
                    magnitude = max(magnitude, abs(Double(data[0][offset + channel])) / Double(Int16.max))
                }
            } else {
                for channel in 0..<channelCount {
                    magnitude = max(magnitude, abs(Double(data[channel][frame])) / Double(Int16.max))
                }
            }
            return magnitude.isFinite ? magnitude : nil
        }

        if let data = buffer.int32ChannelData {
            var magnitude = 0.0
            if buffer.format.isInterleaved {
                let offset = frame * channelCount
                for channel in 0..<channelCount {
                    magnitude = max(magnitude, abs(Double(data[0][offset + channel])) / Double(Int32.max))
                }
            } else {
                for channel in 0..<channelCount {
                    magnitude = max(magnitude, abs(Double(data[channel][frame])) / Double(Int32.max))
                }
            }
            return magnitude.isFinite ? magnitude : nil
        }

        return nil
    }

    private static func features(for envelope: Envelope) -> BoundaryFeatures? {
        guard let maximum = envelope.values.max(), maximum.isFinite, maximum > 0.000_001 else {
            return nil
        }
        let normalized = envelope.values.map { min(1.0, max(0.0, $0 / maximum)) }
        let activeIndices = normalized.indices.filter { normalized[$0] >= activeThreshold }
        guard let firstActive = activeIndices.first, let lastActive = activeIndices.last else {
            return nil
        }

        let hop = envelope.hop
        let cooldownFrames = max(1, Int((onsetCooldownSeconds / max(hop, 0.000_001)).rounded()))
        var onsetIndices = [Int]()
        onsetIndices.reserveCapacity(min(64, normalized.count))

        for index in normalized.indices where normalized[index] >= activeThreshold {
            let previousStart = max(0, index - 4)
            let previousCount = index - previousStart
            let baseline: Double
            if previousCount == 0 {
                baseline = 0
            } else {
                baseline = normalized[previousStart..<index].reduce(0, +) / Double(previousCount)
            }
            let rise = normalized[index] - baseline
            let isLocalPeak = index == normalized.index(before: normalized.endIndex)
                || normalized[index] >= normalized[index + 1]
            guard (rise >= onsetRiseThreshold || (index == firstActive && normalized[index] >= activeThreshold)),
                  isLocalPeak,
                  onsetIndices.last.map({ index - $0 >= cooldownFrames }) ?? true else {
                continue
            }
            onsetIndices.append(index)
        }

        let onsets = onsetIndices.map { envelope.startTime + Double($0) * hop }
        return BoundaryFeatures(
            envelope: envelope,
            normalized: normalized,
            activeRange: firstActive...lastActive,
            onsets: onsets,
            beatPeriod: reliableBeatPeriod(onsets)
        )
    }

    private static func reliableBeatPeriod(_ onsets: [Double]) -> Double? {
        guard onsets.count >= 4 else { return nil }
        let intervals = zip(onsets, onsets.dropFirst()).map { $1 - $0 }.filter {
            $0 >= minimumBeatSeconds && $0 <= maximumBeatSeconds
        }
        guard intervals.count >= 3 else { return nil }

        let sorted = intervals.sorted()
        let median = sorted[sorted.count / 2]
        guard median > 0 else { return nil }
        let inliers = intervals.filter { abs($0 - median) / median <= 0.2 }
        guard inliers.count >= 3, inliers.count * 4 >= intervals.count * 3 else { return nil }

        let mean = inliers.reduce(0, +) / Double(inliers.count)
        let variance = inliers.reduce(0) { $0 + ($1 - mean) * ($1 - mean) } / Double(inliers.count)
        guard mean > 0, sqrt(variance) / mean <= 0.18 else { return nil }
        return mean
    }

    private static func sharedBeatPeriod(_ outgoing: BoundaryFeatures, _ incoming: BoundaryFeatures) -> Double? {
        guard let outgoingPeriod = outgoing.beatPeriod, let incomingPeriod = incoming.beatPeriod,
              abs(outgoingPeriod - incomingPeriod) / max(outgoingPeriod, incomingPeriod) <= 0.2 else {
            return nil
        }
        return (outgoingPeriod + incomingPeriod) / 2
    }

    /// Finds the shortest overlap that puts at least two reliable onset/beat
    /// pairs on the same timeline. This avoids stretching a transition merely
    /// because one isolated transient happened to be detected.
    private static func beatAlignedOverlap(
        _ outgoing: BoundaryFeatures,
        _ incoming: BoundaryFeatures,
        period: Double
    ) -> Double? {
        let candidates = outgoing.onsets.flatMap { outgoingOnset in
            incoming.onsets.compactMap { incomingOnset -> Double? in
                let candidate = outgoing.envelope.totalDuration - outgoingOnset + incomingOnset
                return candidate >= 0 && candidate <= maximumSeconds ? candidate : nil
            }
        }.sorted()
        guard !candidates.isEmpty else { return nil }

        let tolerance = max(0.04, period * 0.12)
        for candidate in candidates {
            var matches = 0
            for incomingOnset in incoming.onsets {
                let incomingTime = incomingOnset - candidate
                if outgoing.onsets.contains(where: { abs(($0 - outgoing.envelope.totalDuration) - incomingTime) <= tolerance }) {
                    matches += 1
                }
            }
            if matches >= 2 {
                return candidate
            }
        }
        return nil
    }
}
