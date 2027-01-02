import AVFoundation
import Foundation

/// A device-local, parametric ten-band music equalizer.
///
/// The value is intentionally independent of an audio engine. A parent can persist the
/// value alongside its playback session and apply it to each local `AVAudioUnitEQ` it owns.
public struct MusicEqualizer: Codable, Equatable, Sendable {
    public static let bandCount = 10
    public static let defaultBandFrequencies: [Double] = [31, 62, 125, 250, 500, 1_000, 2_000, 4_000, 8_000, 16_000]
    public static let frequencyRange = 20.0...20_000.0
    public static let gainRange = -12.0...12.0
    public static let qRange = 0.1...10.0
    /// Preamp is attenuation-only so a positive EQ curve has room before the output stage.
    public static let preampRange = -24.0...0.0
    public static let toneRange = -12.0...12.0
    public static let unavailableMessage = "Equalizer is unavailable for this audio output. Playback will continue without equalization."

    /// One editable parametric filter in the equalizer curve.
    public struct Band: Codable, Equatable, Identifiable, Sendable {
        public let id: Int
        public var frequency: Double {
            didSet { frequency = MusicEqualizerLimits.frequency(frequency) }
        }
        public var gain: Double {
            didSet { gain = MusicEqualizerLimits.gain(gain) }
        }
        public var q: Double {
            didSet { q = MusicEqualizerLimits.q(q) }
        }

        /// The uppercase spelling mirrors AVFoundation's `Q` filter parameter.
        public var Q: Double {
            get { q }
            set { q = newValue }
        }

        public init(id: Int, frequency: Double, gain: Double = 0, q: Double = 1) {
            self.id = id
            self.frequency = MusicEqualizerLimits.frequency(frequency)
            self.gain = MusicEqualizerLimits.gain(gain)
            self.q = MusicEqualizerLimits.q(q)
        }

        public init(frequency: Double, gain: Double = 0, q: Double = 1) {
            self.init(id: 0, frequency: frequency, gain: gain, q: q)
        }

        private enum CodingKeys: String, CodingKey {
            case id
            case frequency
            case gain
            case q
        }

        public init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            self.init(
                id: try container.decodeIfPresent(Int.self, forKey: .id) ?? 0,
                frequency: try container.decodeIfPresent(Double.self, forKey: .frequency) ?? 1_000,
                gain: try container.decodeIfPresent(Double.self, forKey: .gain) ?? 0,
                q: try container.decodeIfPresent(Double.self, forKey: .q) ?? 1
            )
        }
    }

    /// A user-named headphone curve. The master bypass state is deliberately not part of a
    /// profile, so changing profiles never unexpectedly turns processing on or off.
    public struct Profile: Codable, Equatable, Identifiable, Sendable {
        public let id: UUID
        public var name: String {
            didSet { name = MusicEqualizerLimits.profileName(name) }
        }
        public var bands: [Band] {
            didSet { bands = MusicEqualizer.normalizedBands(bands) }
        }
        public var bass: Double {
            didSet { bass = MusicEqualizerLimits.tone(bass) }
        }
        public var presence: Double {
            didSet { presence = MusicEqualizerLimits.tone(presence) }
        }
        public var preamp: Double {
            didSet { preamp = MusicEqualizerLimits.preamp(preamp) }
        }

        public init(
            id: UUID = UUID(),
            name: String,
            bands: [Band],
            bass: Double = 0,
            presence: Double = 0,
            preamp: Double = 0
        ) {
            self.id = id
            self.name = MusicEqualizerLimits.profileName(name)
            self.bands = MusicEqualizer.normalizedBands(bands)
            self.bass = MusicEqualizerLimits.tone(bass)
            self.presence = MusicEqualizerLimits.tone(presence)
            self.preamp = MusicEqualizerLimits.preamp(preamp)
        }

        private enum CodingKeys: String, CodingKey {
            case id
            case name
            case bands
            case bass
            case presence
            case preamp
        }

        public init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            self.init(
                id: try container.decodeIfPresent(UUID.self, forKey: .id) ?? UUID(),
                name: try container.decodeIfPresent(String.self, forKey: .name) ?? "Headphones",
                bands: try container.decodeIfPresent([Band].self, forKey: .bands) ?? [],
                bass: try container.decodeIfPresent(Double.self, forKey: .bass) ?? 0,
                presence: try container.decodeIfPresent(Double.self, forKey: .presence) ?? 0,
                preamp: try container.decodeIfPresent(Double.self, forKey: .preamp) ?? 0
            )
        }
    }

    /// Alias that makes the user-facing purpose of `Profile` explicit at call sites.
    public typealias HeadphoneProfile = Profile

    public var isActive: Bool
    public var bands: [Band] {
        didSet { bands = Self.normalizedBands(bands) }
    }
    /// A quick low-frequency offset applied to the first three bands.
    public var bass: Double {
        didSet { bass = MusicEqualizerLimits.tone(bass) }
    }
    /// A quick presence offset applied to the 1–4 kHz bands.
    public var presence: Double {
        didSet { presence = MusicEqualizerLimits.tone(presence) }
    }
    /// Output attenuation in dB. This is always zero or negative to preserve headroom.
    public var preamp: Double {
        didSet { preamp = MusicEqualizerLimits.preamp(preamp) }
    }
    public var profiles: [Profile] {
        didSet {
            profiles = Self.normalizedProfiles(profiles)
            if let selectedProfileID, !profiles.contains(where: { $0.id == selectedProfileID }) {
                self.selectedProfileID = nil
            }
        }
    }
    public var selectedProfileID: UUID?

    /// The same collection under the product language used by the settings UI.
    public var headphoneProfiles: [HeadphoneProfile] {
        get { profiles }
        set { profiles = newValue }
    }

    public init() {
        isActive = false
        bands = Self.defaultBands
        bass = 0
        presence = 0
        preamp = 0
        profiles = []
        selectedProfileID = nil
    }

    /// Default flat bands at the familiar ten-band graphic-EQ frequencies.
    public static var defaultBands: [Band] {
        defaultBandFrequencies.enumerated().map { Band(id: $0.offset, frequency: $0.element) }
    }

    /// A UserDefaults-safe representation. The parent may store this string with the rest of
    /// its device-local playback session.
    public var encodedString: String {
        guard let data = try? JSONEncoder().encode(self), let string = String(data: data, encoding: .utf8) else {
            return ""
        }
        return string
    }

    /// Restores a setting saved by `encodedString`, falling back to a flat, bypassed curve when
    /// the value is missing or cannot be decoded.
    public init(encodedString: String?) {
        guard let encodedString, let data = encodedString.data(using: .utf8), let decoded = try? JSONDecoder().decode(Self.self, from: data) else {
            self.init()
            return
        }
        self = decoded
    }

    /// Returns a safe setting for a potentially corrupt persisted payload.
    public init(data: Data?) {
        guard let data, let decoded = try? JSONDecoder().decode(Self.self, from: data) else {
            self.init()
            return
        }
        self = decoded
    }

    /// The effective gain sent to a band after the quick bass/presence offsets are applied.
    public func effectiveGain(forBandAt index: Int) -> Double? {
        guard bands.indices.contains(index) else { return nil }
        var gain = bands[index].gain
        if Self.bassBandIndices.contains(index) { gain += bass }
        if Self.presenceBandIndices.contains(index) { gain += presence }
        return MusicEqualizerLimits.gain(gain, allowingQuickControlSum: true)
    }

    /// The attenuation needed to counter the largest positive curve value.
    public var recommendedPreamp: Double {
        let maximumGain = bands.indices.compactMap(effectiveGain(forBandAt:)).max() ?? 0
        return MusicEqualizerLimits.preamp(-max(0, maximumGain))
    }

    /// Saves the current curve as a named headphone profile. Saving while a profile is selected
    /// updates that profile; otherwise an existing case-insensitive name is updated or a new
    /// profile is created.
    @discardableResult
    public mutating func saveProfile(named name: String) -> Profile? {
        let normalizedName = MusicEqualizerLimits.profileName(name)
        guard !normalizedName.isEmpty else { return nil }

        let profileID = selectedProfileID
            ?? profiles.first(where: { $0.name.caseInsensitiveCompare(normalizedName) == .orderedSame })?.id
            ?? UUID()
        let profile = Profile(id: profileID, name: normalizedName, bands: bands, bass: bass, presence: presence, preamp: preamp)
        if let index = profiles.firstIndex(where: { $0.id == profileID }) {
            profiles[index] = profile
        } else {
            profiles.append(profile)
        }
        selectedProfileID = profileID
        return profile
    }

    /// Selects and restores a saved profile. The master bypass remains unchanged.
    @discardableResult
    public mutating func loadProfile(_ profileID: UUID) -> Bool {
        guard let profile = profiles.first(where: { $0.id == profileID }) else { return false }
        bands = profile.bands
        bass = profile.bass
        presence = profile.presence
        preamp = profile.preamp
        selectedProfileID = profile.id
        return true
    }

    @discardableResult
    public mutating func selectProfile(_ profileID: UUID) -> Bool {
        loadProfile(profileID)
    }

    public func profile(withID profileID: UUID) -> Profile? {
        profiles.first(where: { $0.id == profileID })
    }

    @discardableResult
    public mutating func deleteProfile(_ profileID: UUID) -> Bool {
        guard profiles.contains(where: { $0.id == profileID }) else { return false }
        profiles.removeAll { $0.id == profileID }
        if selectedProfileID == profileID { selectedProfileID = nil }
        return true
    }

    public mutating func resetToFlat() {
        bands = Self.defaultBands
        bass = 0
        presence = 0
        preamp = 0
        selectedProfileID = nil
    }

    /// Applies this value to an `AVAudioUnitEQ` configured with ten bands. A mismatched unit is
    /// bypassed instead of risking a crash; playback can then continue without EQ.
    public func apply(to unit: AVAudioUnitEQ) {
        guard unit.bands.count == Self.bandCount else {
            unit.globalGain = 0
            unit.bypass = true
            return
        }

        unit.globalGain = Float(MusicEqualizerLimits.preamp(preamp))
        for index in 0..<Self.bandCount {
            let source = bands[index]
            let destination = unit.bands[index]
            destination.filterType = .parametric
            destination.frequency = Float(MusicEqualizerLimits.frequency(source.frequency))
            destination.gain = Float(effectiveGain(forBandAt: index) ?? source.gain)
            // AVAudioUnitEQ specifies bandwidth in octaves, not filter Q.
            let width = 2 * asinh(0.5 / MusicEqualizerLimits.q(source.q)) / log(2.0)
            destination.bandwidth = Float(min(5, max(0.05, width)))
            destination.bypass = !isActive
        }
        unit.bypass = !isActive
    }

    private static let bassBandIndices: Set<Int> = [0, 1, 2]
    private static let presenceBandIndices: Set<Int> = [5, 6, 7]

    fileprivate static func normalizedBands(_ bands: [Band]) -> [Band] {
        let source = bands.isEmpty ? Self.defaultBands : bands
        return (0..<Self.bandCount).map { index in
            let fallback = Self.defaultBands[index]
            guard source.indices.contains(index) else { return fallback }
            let band = source[index]
            return Band(id: index, frequency: band.frequency, gain: band.gain, q: band.q)
        }
    }

    private static func normalizedProfiles(_ profiles: [Profile]) -> [Profile] {
        profiles.map {
            Profile(id: $0.id, name: $0.name, bands: $0.bands, bass: $0.bass, presence: $0.presence, preamp: $0.preamp)
        }
    }

    private enum CodingKeys: String, CodingKey {
        case isActive
        case bands
        case bass
        case presence
        case preamp
        case profiles
        case selectedProfileID
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        isActive = try container.decodeIfPresent(Bool.self, forKey: .isActive) ?? false
        bands = Self.normalizedBands(try container.decodeIfPresent([Band].self, forKey: .bands) ?? [])
        bass = MusicEqualizerLimits.tone(try container.decodeIfPresent(Double.self, forKey: .bass) ?? 0)
        presence = MusicEqualizerLimits.tone(try container.decodeIfPresent(Double.self, forKey: .presence) ?? 0)
        preamp = MusicEqualizerLimits.preamp(try container.decodeIfPresent(Double.self, forKey: .preamp) ?? 0)
        profiles = Self.normalizedProfiles(try container.decodeIfPresent([Profile].self, forKey: .profiles) ?? [])
        let selected = try container.decodeIfPresent(UUID.self, forKey: .selectedProfileID)
        selectedProfileID = selected.flatMap { id in profiles.contains(where: { $0.id == id }) ? id : nil }
    }
}

private enum MusicEqualizerLimits {
    static func frequency(_ value: Double) -> Double {
        finite(value, defaultValue: 1_000, range: MusicEqualizer.frequencyRange)
    }

    static func gain(_ value: Double, allowingQuickControlSum: Bool = false) -> Double {
        let range = allowingQuickControlSum ? -24.0...24.0 : MusicEqualizer.gainRange
        return finite(value, defaultValue: 0, range: range)
    }

    static func q(_ value: Double) -> Double {
        finite(value, defaultValue: 1, range: MusicEqualizer.qRange)
    }

    static func tone(_ value: Double) -> Double {
        finite(value, defaultValue: 0, range: MusicEqualizer.toneRange)
    }

    static func preamp(_ value: Double) -> Double {
        finite(value, defaultValue: 0, range: MusicEqualizer.preampRange)
    }

    static func profileName(_ value: String) -> String {
        String(value.trimmingCharacters(in: .whitespacesAndNewlines).prefix(60))
    }

    private static func finite(_ value: Double, defaultValue: Double, range: ClosedRange<Double>) -> Double {
        guard value.isFinite else { return defaultValue }
        return min(range.upperBound, max(range.lowerBound, value))
    }
}
