import Foundation

public struct MusicTrack: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var title: String
    public var artist: String
    public var albumArtist: String
    public var album: String
    public var albumID: String?
    public var artistID: String?
    public var number: Int?
    public var disc: Int?
    public var duration: Double?
    public var artworkURL: String?
    public var audioURL: String
    public var codec: String?
    public var sampleRate: Int?
    public var bitDepth: Int?
    public var channels: Int?
    public var gainDB: Double?
    public var peak: Double?
    public var albumGainDB: Double?
    public var albumPeak: Double?
    public var gainIsManual: Bool
    public var genres: [String]

    enum CodingKeys: String, CodingKey {
        case id, title, artist, album, number, disc, duration, codec, channels, peak, genres
        case albumArtist = "album_artist", albumID = "album_id", artistID = "artist_id"
        case artworkURL = "artwork_url", audioURL = "audio_url", sampleRate = "sample_rate"
        case bitDepth = "bit_depth", gainDB = "gain_db", albumGainDB = "album_gain_db"
        case albumPeak = "album_peak", gainIsManual = "gain_is_manual"
    }

    public var nativeID: String { id.replacingOccurrences(of: "-", with: "").lowercased() }
    public var mediaItem: MediaItem {
        MediaItem(id: nativeID, name: title, type: "Audio", overview: nil, productionYear: nil,
                  seriesName: nil, seriesID: nil, seasonID: nil, collectionType: nil, indexNumber: number,
                  parentIndexNumber: disc, runTimeTicks: duration.map { Int64(min(604800, max(0, $0)) * tickScale) },
                  userData: nil, imageTags: artworkURL == nil ? nil : ["Primary": "music"],
                  backdropImageTags: nil, parentBackdropItemID: nil, parentBackdropImageTags: nil,
                  album: album, albumID: albumID?.replacingOccurrences(of: "-", with: ""),
                  albumPrimaryImageTag: artworkURL == nil ? nil : "music", artists: [artist],
                  albumArtist: albumArtist, childCount: nil, container: codec)
    }
}

extension MusicTrack {
    /// Local playback metadata for an audio file retained in the member's downloads.
    public init(downloadedItem item: MediaItem) {
        id = item.id
        title = item.name
        artist = item.artists?.joined(separator: ", ") ?? item.albumArtist ?? ""
        albumArtist = item.albumArtist ?? artist
        album = item.album ?? ""
        albumID = item.albumID
        artistID = nil
        number = item.indexNumber
        disc = item.parentIndexNumber
        duration = item.durationSeconds
        artworkURL = nil
        audioURL = ""
        codec = item.container
        sampleRate = nil; bitDepth = nil; channels = nil
        gainDB = nil; peak = nil; albumGainDB = nil; albumPeak = nil
        gainIsManual = false
        genres = item.genres ?? []
    }

}

public struct MusicPlaylistRules: Codable, Hashable, Sendable {
    public var genres: [String] = []
    public var artistID: String?
    public var yearFrom: Int?
    public var yearTo: Int?
    public var favorites = false
    public var unplayed = false
    public init(genres: [String] = [], artistID: String? = nil, yearFrom: Int? = nil, yearTo: Int? = nil, favorites: Bool = false, unplayed: Bool = false) {
        self.genres = genres; self.artistID = artistID; self.yearFrom = yearFrom
        self.yearTo = yearTo; self.favorites = favorites; self.unplayed = unplayed
    }
    enum CodingKeys: String, CodingKey {
        case genres, favorites, unplayed
        case artistID = "artist_id", yearFrom = "year_from", yearTo = "year_to"
    }
}

public struct MusicPlaylist: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var shared: Bool
    public var rules: MusicPlaylistRules?
    public var revision: Int
    public var count: Int?
    public var canEdit: Bool
    enum CodingKeys: String, CodingKey {
        case id, name, shared, rules, revision, count
        case canEdit = "can_edit"
    }
}

public struct MusicCue: Codable, Hashable, Sendable {
    public var start: Double
    public var text: String
}

public struct MusicLyrics: Codable, Sendable {
    public var plain: String?
    public var cues: [MusicCue] = []
    public var source: String?
    public var instrumental = false
    public var refreshing = false
    public var error: String?
    public var retryAfterSeconds: Int?
    public init() {}
    enum CodingKeys: String, CodingKey {
        case plain, cues, source, instrumental, refreshing, error
        case retryAfterSeconds = "retry_after_seconds"
    }
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        plain = try values.decodeIfPresent(String.self, forKey: .plain)
        cues = try values.decodeIfPresent([MusicCue].self, forKey: .cues) ?? []
        source = try values.decodeIfPresent(String.self, forKey: .source)
        instrumental = try values.decodeIfPresent(Bool.self, forKey: .instrumental) ?? false
        refreshing = try values.decodeIfPresent(Bool.self, forKey: .refreshing) ?? false
        error = try values.decodeIfPresent(String.self, forKey: .error)
        retryAfterSeconds = try values.decodeIfPresent(Int.self, forKey: .retryAfterSeconds)
    }
}

public struct MusicOutput: Codable, Hashable, Sendable {
    public var kind: String
    public var ticketID: String?
    public var speakerID: String?
    public var queueIndices: [Int]?
    public init(kind: String = "browser", ticketID: String? = nil, speakerID: String? = nil, queueIndices: [Int]? = nil) {
        self.kind = kind; self.ticketID = ticketID; self.speakerID = speakerID; self.queueIndices = queueIndices
    }
    enum CodingKeys: String, CodingKey {
        case kind
        case ticketID = "ticket_id", speakerID = "speaker_id", queueIndices = "queue_indices"
    }
}

public struct MusicQueueEntry: Codable, Hashable, Sendable {
    public var kind: String
    public var itemID: String?
    public var requestID: String?
    public var title: String?
    public var status: String?
    public var state: String?
    public var name: String?
    public var message: String?
    public var tracks: [MusicTrack]?
    public var provenance: MusicQueueProvenance?
    public init(kind: String, itemID: String? = nil, requestID: String? = nil, provenance: MusicQueueProvenance? = nil) {
        self.kind = kind; self.itemID = itemID; self.requestID = requestID
        self.provenance = provenance
    }
    enum CodingKeys: String, CodingKey {
        case kind, title, status, state, name, message, tracks, provenance
        case itemID = "item_id", requestID = "request_id"
    }
}

public struct MusicListeningSnapshot: Codable, Sendable {
    public var revision: Int
    public var queue: [MusicTrack]
    public var currentIndex: Int?
    public var positionSeconds: Double
    public var repeatMode: String
    public var shuffle: Bool
    public var activeOutput: MusicOutput
    public var updatedAt: String?
    public var occurrenceIDs: [String]?
    public var queueGeneration: Int?
    public var undoSummary: String?
    /// Server-provided structural-edit signal when queue history is available.
    public var queueEdited: Bool?
    public var removedCount: Int
    public var entries: [MusicQueueEntry]
    public var entryIndex: Int?
    public var unavailablePolicy: String

    /// Flat playback positions can skip waiting requests or span a resolved album.
    public func logicalEntry(at position: Int) -> Int? {
        var offset = 0
        for (index, entry) in entries.enumerated() {
            let count = entry.tracks?.count ?? (entry.kind == "track" ? 1 : 0)
            if position >= offset && position < offset + count { return index }
            offset += count
        }
        return nil
    }

    /// An album can replace an untouched album queue without another decision.
    /// Generated suggestions are disposable; member edits and pending requests are not.
    public var requiresAlbumReplacementConfirmation: Bool {
        guard !queue.isEmpty || !entries.isEmpty else { return false }
        return queueEdited == true || entries.contains {
            $0.kind == "acquisition" && $0.state != "playable" && $0.state != "failed"
        }
    }

    /// Return the original positions so playback can keep duplicate tracks distinct.
    public mutating func shuffleUpcoming(after index: Int) -> [Int]? {
        guard queue.indices.contains(index), queue.count - index > 2,
              (occurrenceIDs?.count ?? queue.count) == queue.count,
              entries.isEmpty || (entries.count == queue.count && entries.allSatisfy({
                  $0.kind == "track" && ($0.tracks?.count ?? 1) == 1
              })) else { return nil }
        let start = index + 1
        var order = Array(queue.indices)
        order[start...].shuffle()
        if order.elementsEqual(queue.indices) { order.swapAt(start, start + 1) }
        queue = order.map { queue[$0] }
        if !entries.isEmpty { entries = order.map { entries[$0] } }
        if let ids = occurrenceIDs { occurrenceIDs = order.map { ids[$0] } }
        queueEdited = true
        shuffle = true
        return order
    }

    public mutating func moveUpcoming(from: Int, to: Int) -> Bool {
        guard from != to, queue.indices.contains(from), queue.indices.contains(to),
              min(from, to) > (currentIndex ?? -1) else { return false }
        if !entries.isEmpty {
            guard let source = logicalEntry(at: from), let target = logicalEntry(at: to),
                  min(source, target) > (entryIndex ?? -1),
                  entries[min(source, target)...max(source, target)].allSatisfy({
                      $0.kind == "track" && ($0.tracks?.count ?? 1) == 1
                  }) else { return false }
            let entry = entries.remove(at: source)
            entries.insert(entry, at: target)
        }
        let track = queue.remove(at: from)
        queue.insert(track, at: to)
        queueEdited = true
        return true
    }

    public init(revision: Int = 0, queue: [MusicTrack] = [], currentIndex: Int? = nil, positionSeconds: Double = 0, repeatMode: String = "off", shuffle: Bool = false, activeOutput: MusicOutput = .init(), entries: [MusicQueueEntry] = [], entryIndex: Int? = nil, unavailablePolicy: String = "skip", queueEdited: Bool? = nil) {
        self.revision = revision; self.queue = queue; self.currentIndex = currentIndex
        self.positionSeconds = positionSeconds; self.repeatMode = repeatMode; self.shuffle = shuffle
        self.activeOutput = activeOutput; self.entries = entries; self.entryIndex = entryIndex
        self.unavailablePolicy = unavailablePolicy; self.removedCount = 0
        self.queueEdited = queueEdited
    }
    enum CodingKeys: String, CodingKey {
        case revision, queue, shuffle, entries
        case occurrenceIDs = "occurrence_ids", queueGeneration = "queue_generation", undoSummary = "undo_summary", queueEdited = "queue_edited"
        case currentIndex = "current_index", positionSeconds = "position_seconds", repeatMode = "repeat"
        case activeOutput = "active_output", updatedAt = "updated_at", removedCount = "removed_count"
        case entryIndex = "entry_index", unavailablePolicy = "unavailable_policy"
    }
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        revision = try values.decode(Int.self, forKey: .revision)
        queue = try values.decode([MusicTrack].self, forKey: .queue)
        currentIndex = try values.decodeIfPresent(Int.self, forKey: .currentIndex)
        positionSeconds = try values.decode(Double.self, forKey: .positionSeconds)
        repeatMode = try values.decode(String.self, forKey: .repeatMode)
        shuffle = try values.decode(Bool.self, forKey: .shuffle)
        // A malformed remote descriptor must not prevent local queue recovery.
        if let output = try? values.decode(MusicOutput.self, forKey: .activeOutput),
           output.kind == "sonos", output.ticketID?.isEmpty == false, output.speakerID?.isEmpty == false,
           let indices = output.queueIndices, !indices.isEmpty,
           indices.allSatisfy(queue.indices.contains),
           zip(indices, indices.dropFirst()).allSatisfy({ $0.0 < $0.1 }) {
            activeOutput = output
        } else {
            activeOutput = MusicOutput()
        }
        updatedAt = try values.decodeIfPresent(String.self, forKey: .updatedAt)
        removedCount = try values.decodeIfPresent(Int.self, forKey: .removedCount) ?? 0
        entries = try values.decodeIfPresent([MusicQueueEntry].self, forKey: .entries) ?? []
        entryIndex = try values.decodeIfPresent(Int.self, forKey: .entryIndex)
        if let ids = try values.decodeIfPresent([String].self, forKey: .occurrenceIDs),
           ids.count == (entries.isEmpty ? queue.count : entries.count), Set(ids).count == ids.count {
            occurrenceIDs = ids
            queueGeneration = try values.decodeIfPresent(Int.self, forKey: .queueGeneration)
            undoSummary = try values.decodeIfPresent(String.self, forKey: .undoSummary)
        }
        queueEdited = try values.decodeIfPresent(Bool.self, forKey: .queueEdited)
        unavailablePolicy = try values.decodeIfPresent(String.self, forKey: .unavailablePolicy) ?? "skip"
    }
}

public struct MusicSpeaker: Decodable, Identifiable, Sendable {
    public var id: String
    public var name: String
    public var model: String
    public var coordinatorID: String
    enum CodingKeys: String, CodingKey { case id, name, model; case coordinatorID = "coordinator_id" }
}

public struct MusicOutputTrack: Decodable, Sendable {
    public var durationSeconds: Double?
    public var positionSeconds: Double?
    public var trackNumber: Int?
    enum CodingKeys: String, CodingKey {
        case durationSeconds = "duration_seconds", positionSeconds = "position_seconds", trackNumber = "track_number"
    }
}

public struct MusicOutputStatus: Decodable, Sendable {
    public var playing: Bool?
    public var transportState: String?
    public var state: String?
    public var volume: Int?
    public var positionSeconds: Double?
    public var track: MusicOutputTrack?
    enum CodingKeys: String, CodingKey {
        case playing, state, volume, track
        case transportState = "transport_state", positionSeconds = "position_seconds"
    }
}

public struct MusicCastResult: Decodable, Sendable {
    public var ticketID: String
    public var session: MusicListeningSnapshot
    public var queueIndices: [Int]
    public var requestedCount: Int
    public var queuedCount: Int
    public var excludedCount: Int
    public var currentIndex: Int
    public var positionSeconds: Double
    enum CodingKeys: String, CodingKey {
        case session
        case ticketID = "ticket_id", queueIndices = "queue_indices"
        case requestedCount = "requested_count", queuedCount = "queued_count", excludedCount = "excluded_count"
        case currentIndex = "current_index", positionSeconds = "position_seconds"
    }
}

public enum MusicAPIError: Error, LocalizedError {
    case conflict(MusicListeningSnapshot)
    case http(Int)
    public var errorDescription: String? {
        switch self {
        case .conflict: "Your queue changed on another device. Choose which queue to keep."
        case .http(403): "Your account cannot perform this action. Check access and listening limits."
        case .http(409): "This playlist changed on another screen. Reopen it before saving."
        case .http(let code): "The server returned HTTP \(code). Try again."
        }
    }
}

struct MusicSessionConflict: Decodable {
    struct Detail: Decodable { var session: MusicListeningSnapshot }
    var detail: Detail
}

public enum MusicHomeCapability: Equatable, Sendable {
    case unknown, available, disabled, unsupported
}

public enum MusicHomeShelf: String, Codable, CaseIterable, Hashable, Sendable {
    case resume, recent, playlists, downloads, mixes
}

public struct MusicHomeLayout: Codable, Equatable, Sendable {
    public var order: [MusicHomeShelf]
    public var hidden: [MusicHomeShelf]

    public init(order: [MusicHomeShelf], hidden: [MusicHomeShelf]) {
        self.order = order
        self.hidden = hidden
    }

    public static let reset = Self(order: [], hidden: [])
}

public struct MusicHome: Decodable, Sendable {
    public var layout: MusicHomeLayout
    public let resume: MusicHomeResume?
    public let recent: [MusicHomeAlbum]
    public let playlists: [MusicPlaylist]
    public let mixes: [MusicHomeMix]

    var isEmpty: Bool { resume == nil && recent.isEmpty && playlists.isEmpty }
}

public enum MusicHomeState: Sendable {
    case idle
    case loading
    case empty(MusicHome)
    case ready(MusicHome)
    case failed(String)

    public var content: MusicHome? {
        switch self {
        case .empty(let home), .ready(let home): home
        default: nil
        }
    }
}

public struct MusicHomeResume: Decodable, Sendable {
    public enum State: String, Decodable, Sendable { case playable, waiting, unavailable }

    public struct Track: Decodable, Sendable {
        public let id: String?
        public let title: String?
        public let artist: String?
        public let album: String?
        public let albumID: String?
        public let artworkURL: String?
        public let duration: Double?

        enum CodingKeys: String, CodingKey {
            case id, title, artist, album, duration
            case albumID = "album_id", artworkURL = "artwork_url"
        }
    }

    public let state: State
    public let revision: Int
    public let entryIndex: Int?
    public let currentIndex: Int?
    public let positionSeconds: Double
    public let track: Track

    enum CodingKeys: String, CodingKey {
        case state, revision, track
        case entryIndex = "entry_index", currentIndex = "current_index", positionSeconds = "position_seconds"
    }
}

public struct MusicHomeAlbum: Decodable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let posterURL: String?
    public let artistName: String?

    enum CodingKeys: String, CodingKey {
        case id, name
        case posterURL = "poster_url", artistName = "artist_name"
    }
}

public struct MusicHomeMix: Decodable, Identifiable, Sendable {
    public let kind: String
    public let name: String
    public var id: String { kind }
}

public enum MusicMixSeedKind: String, Codable, Sendable {
    case track, album, artist
}

public enum MusicMixReasonCode: String, Codable, Sendable {
    case seedTrack = "seed_track"
    case sameArtist = "same_artist"
    case sharedGenre = "shared_genre"
}

public struct MusicMixReason: Decodable, Sendable {
    public let code: MusicMixReasonCode
    public let itemID: String?
    public let artistID: String?
    public let genre: String?

    enum CodingKeys: String, CodingKey {
        case code, genre
        case itemID = "item_id", artistID = "artist_id"
    }
}

public struct MusicQueueProvenance: Codable, Hashable, Sendable {
    public enum Source: String, Codable, Sendable { case contextualMix = "contextual_mix" }

    public let source: Source
    public let reason: MusicMixReasonCode

    public init(reason: MusicMixReasonCode) {
        source = .contextualMix
        self.reason = reason
    }
}

public struct MusicMixPreview: Decodable, Sendable {
    public struct Seed: Decodable, Sendable {
        public let id: String
        public let kind: MusicMixSeedKind
        public let name: String
        public let artistID: String?
        public let genres: [String]

        enum CodingKeys: String, CodingKey {
            case id, kind, name, genres
            case artistID = "artist_id"
        }
    }

    public struct Item: Decodable, Identifiable, Sendable {
        public let track: MusicTrack
        public let reason: MusicMixReason
        public var id: String { track.id }

        public init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            track = try MusicTrack(from: decoder)
            reason = try values.decode(MusicMixReason.self, forKey: .reason)
        }

        enum CodingKeys: String, CodingKey { case reason }
    }

    public let seed: Seed
    public let items: [Item]
    public let exhausted: Bool
}
