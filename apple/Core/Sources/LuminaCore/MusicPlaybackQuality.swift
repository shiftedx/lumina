import AVFoundation

/// The format read from the active native asset, rather than inferred from its filename.
public struct MusicAudioFormat: Equatable, Sendable {
    public let codec: String
    public let sampleRate: Double
    public let bitDepth: Int?
    public let channels: Int
    public let bitRate: Int?

    init(_ format: AVAudioFormat, estimatedBitRate: Double? = nil) {
        let description = format.streamDescription.pointee
        switch description.mFormatID {
        case kAudioFormatFLAC: codec = "FLAC"
        case kAudioFormatAppleLossless: codec = "ALAC"
        case kAudioFormatMPEG4AAC, kAudioFormatMPEG4AAC_HE, kAudioFormatMPEG4AAC_HE_V2: codec = "AAC"
        case kAudioFormatMPEGLayer3: codec = "MP3"
        case kAudioFormatOpus: codec = "Opus"
        case kAudioFormatLinearPCM: codec = description.mFormatFlags & kAudioFormatFlagIsFloat != 0 ? "PCM Float" : "PCM"
        default: codec = "Audio"
        }
        sampleRate = format.sampleRate
        bitDepth = description.mBitsPerChannel > 0 ? Int(description.mBitsPerChannel) : Self.losslessBitDepth(format)
        channels = Int(format.channelCount)
        let rate = description.mFormatID == kAudioFormatLinearPCM
            ? format.sampleRate * Double(description.mBitsPerChannel) * Double(format.channelCount)
            : estimatedBitRate
        bitRate = rate.flatMap { $0.isFinite && $0 > 0 && $0 < Double(Int.max) ? Int($0.rounded()) : nil }
    }

    private static func losslessBitDepth(_ format: AVAudioFormat) -> Int? {
        let description = format.streamDescription.pointee
        if description.mFormatID == kAudioFormatAppleLossless {
            return [kAppleLosslessFormatFlag_16BitSourceData: 16, kAppleLosslessFormatFlag_20BitSourceData: 20,
                    kAppleLosslessFormatFlag_24BitSourceData: 24, kAppleLosslessFormatFlag_32BitSourceData: 32][description.mFormatFlags]
        }
        guard description.mFormatID == kAudioFormatFLAC, let cookie = format.magicCookie,
              cookie.count >= 42, cookie.count <= 4_096 else { return nil }
        let bytes = Array(cookie.prefix(64))
        let header: Int
        if bytes.starts(with: [0x66, 0x4c, 0x61, 0x43]) { header = 4 }
        else if bytes.count >= 50, Array(bytes[4..<8]) == [0x64, 0x66, 0x4c, 0x61],
                bytes[0..<4].reduce(0, { $0 << 8 | Int($1) }) == cookie.count,
                bytes[8..<12].allSatisfy({ $0 == 0 }) { header = 12 }
        else { return nil }
        guard bytes.count >= header + 38, bytes[header] & 0x7f == 0,
              Array(bytes[(header + 1)..<(header + 4)]) == [0, 0, 34] else { return nil }
        // RFC 9639 §8.2: STREAMINFO's packed sample rate/channels/bit-depth/sample-count field.
        let packed = bytes[(header + 14)..<(header + 22)].reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
        let depth = Int((packed >> 36) & 31) + 1
        guard Double(packed >> 44) == format.sampleRate,
              Int((packed >> 41) & 7) + 1 == Int(format.channelCount), (4...32).contains(depth) else { return nil }
        return depth
    }

    public var summary: String {
        var parts = [codec]
        if let bitDepth { parts.append("\(bitDepth)-bit") }
        if sampleRate.isFinite, sampleRate > 0 {
            parts.append("\((sampleRate / 1_000).formatted(.number.precision(.fractionLength(0...1)))) kHz")
        }
        if let bitRate { parts.append("\(Int((Double(bitRate) / 1_000).rounded()).formatted()) kbps") }
        return parts.joined(separator: " · ")
    }
}

public struct MusicPlaybackQuality: Equatable, Sendable {
    public let input: MusicAudioFormat
    /// The actual engine connection format when local processing is active.
    public let processed: MusicAudioFormat?

    public var playback: MusicAudioFormat { processed ?? input }

    public var conversionSummary: String? {
        guard let processed, input.sampleRate.isFinite, processed.sampleRate.isFinite,
              input.sampleRate > 0, processed.sampleRate > 0, input.sampleRate != processed.sampleRate else { return nil }
        func rate(_ hz: Double) -> String {
            (hz / 1_000).formatted(.number.precision(.fractionLength(0...3))) + " kHz"
        }
        return "\(rate(input.sampleRate)) input → \(rate(processed.sampleRate)) engine"
    }
}

/// A snapshot of one occurrence. Each format describes only its own stage.
/// An absent component is unmeasured, never inherited from another stage.
public struct MusicEvidence: Codable, Equatable, Sendable {
    public enum State: String, Codable, Sendable { case observed, requested, pending, unavailable, unknown }
    public enum Origin: String, Codable, Sendable { case manifest, transport, asset, engine, system, receiver, user }
    public enum Mode: String, Codable, Sendable { case decoded, progressive, streaming, compatible, saved }
    public enum Route: String, Codable, Sendable { case sonos, cast, airplay, tv, local }

    public struct Fact<Value: Codable & Equatable & Sendable>: Codable, Equatable, Sendable {
        public let state: State
        public let origin: Origin
        public let value: Value?

        init(_ state: State, _ origin: Origin, _ value: Value? = nil) {
            precondition((state == .observed || state == .requested) == (value != nil))
            self.state = state
            self.origin = origin
            self.value = value
        }

        private enum CodingKeys: CodingKey { case state, origin, value }

        public init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            let state = try container.decode(State.self, forKey: .state)
            let requiresValue = state == .observed || state == .requested
            guard container.contains(.value) == requiresValue else {
                throw DecodingError.dataCorruptedError(forKey: .value, in: container,
                    debugDescription: "Unexpected value presence for evidence state")
            }
            self.init(state, try container.decode(Origin.self, forKey: .origin),
                      requiresValue ? try container.decode(Value.self, forKey: .value) : nil)
        }
    }

    public struct Format: Codable, Equatable, Sendable {
        public let codec: String?
        public let sampleRate: Double?
        public let channels: Int?
        public let bitDepth: Int?

        init(codec: String?, sampleRate: Double?, channels: Int?, bitDepth: Int?) {
            self.codec = codec.flatMap { $0.isEmpty || $0 == "Audio" ? nil : $0 }
            self.sampleRate = sampleRate.flatMap { $0.isFinite && $0 > 0 ? $0 : nil }
            self.channels = channels.flatMap { $0 > 0 ? $0 : nil }
            self.bitDepth = bitDepth.flatMap { $0 > 0 ? $0 : nil }
        }

        init(_ audio: MusicAudioFormat) {
            self.init(codec: audio.codec, sampleRate: audio.sampleRate, channels: audio.channels, bitDepth: audio.bitDepth)
        }

        func observation(_ origin: Origin) -> Fact<Format> {
            if codec == nil && sampleRate == nil && channels == nil && bitDepth == nil {
                return Fact(.unknown, origin)
            }
            return Fact(.observed, origin, self)
        }
    }

    public let mode: Fact<Mode>
    public let source: Fact<Format>
    public let delivered: Fact<Format>
    public let processing: Fact<Format>
    /// Gain stage only, excluding volume and the fade envelope.
    public let gainLinear: Fact<Double>
    public let systemRoute: Fact<Route>
    public let receiver: Fact<Format>

    static func playback(path: Mode, saved: Bool, compatible: Bool, source: Format,
                         delivered: Fact<Format>, processing: Format?, gain: Double?) -> Self {
        Self(mode: .init(.observed, .transport, saved ? .saved : compatible ? .compatible : path),
             source: source.observation(.manifest), delivered: delivered,
             processing: processing?.observation(.engine) ?? .init(.unknown, .engine),
             gainLinear: gain.flatMap { $0.isFinite ? Fact(.observed, .engine, $0) : nil } ?? .init(.unknown, .engine),
             systemRoute: .init(.unknown, .system), receiver: .init(.unknown, .receiver))
    }

    /// Replace both observations together. Calling without arguments clears a lost route.
    public func withRoute(_ route: Fact<Route>? = nil, receiver: Fact<Format>? = nil) -> Self {
        Self(mode: mode, source: source, delivered: delivered, processing: processing, gainLinear: gainLinear,
             systemRoute: route ?? Fact(.unknown, .system),
             receiver: route?.state == .observed ? receiver ?? Fact(.unknown, .receiver) : Fact(.unknown, .receiver))
    }
}
