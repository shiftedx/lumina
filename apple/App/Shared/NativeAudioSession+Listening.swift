import Foundation
import LuminaCore

extension NativeAudioSession {
    func restorePreferences(owner: String?) {
        restoringPreferences = true
        defer { restoringPreferences = false }
        let values = owner.flatMap { LuminaPreferences.defaults.dictionary(forKey: "lumina.music.preferences.\($0)") }
        equalizer = (values?["equalizer"] as? Data).flatMap {
            try? JSONDecoder().decode(MusicEqualizer.self, from: $0)
        } ?? MusicEqualizer()
        #if os(iOS)
        matchSampleRate = values?["matchSampleRate"] as? Bool ?? false
        #endif
        normalization = values?["normalization"] as? Bool ?? true
        crossfadeSeconds = values?["crossfadeSeconds"] as? Double ?? 0
        #if os(iOS)
        volume = Self.defaultLocalVolume
        #else
        volume = Float(values?["volume"] as? Double ?? Double(Self.defaultLocalVolume))
        #endif
        compatibility = values?["compatibility"] as? Bool ?? false
    }
    func persistPreferences() {
        guard !restoringPreferences, let identity, identity == store?.music.sessionIdentity else { return }
        var values: [String: Any] = ["normalization": normalization, "crossfadeSeconds": crossfadeSeconds,
                                     "compatibility": compatibility]
        #if os(tvOS)
        values["volume"] = Double(volume)
        #else
        values["matchSampleRate"] = matchSampleRate
        #endif
        values["equalizer"] = try? JSONEncoder().encode(equalizer)
        LuminaPreferences.defaults.set(values, forKey: "lumina.music.preferences.\(identity)")
    }

    var processingSummary: String {
        guard let transport, playbackQuality != nil else { return "Reading audio processing…" }
        return transport.processingSummary
    }

    func configureTransport() {
        transport?.configure(repeatMode: snapshot.repeatMode, crossfade: crossfadeSeconds, normalize: normalization, volume: volume, shuffle: snapshot.shuffle, equalizer: equalizer)
    }

    /// Snapshot only local queue state. The Cast controller owns receiver state and may not
    /// infer a track from a receiver URL.
    func musicCastState() -> (index: Int, track: LuminaCore.MusicTrack, position: Double, playing: Bool)? {
        guard let index = snapshot.currentIndex, tracks.indices.contains(index) else { return nil }
        let position = max(0, playback?.elapsedSeconds ?? snapshot.positionSeconds)
        return (index, tracks[index], position, playback?.isPlaying == true)
    }

    func musicCastTrack(at index: Int) -> LuminaCore.MusicTrack? {
        tracks.indices.contains(index) ? tracks[index] : nil
    }

    func musicCastTracks(from index: Int) -> [(index: Int, track: LuminaCore.MusicTrack)] {
        guard tracks.indices.contains(index) else { return [] }
        return Array(tracks[index...].prefix(100).enumerated()).map { offset, track in
            (index + offset, track)
        }
    }

    func musicCastQueueIsLimited(from index: Int, limit: Int) -> Bool {
        tracks.indices.contains(index) && tracks.distance(from: index, to: tracks.endIndex) > limit
    }
}
