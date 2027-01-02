import Foundation

/// The member's role in an ephemeral music listening room.
public enum MusicRoomRole: String, Codable, Sendable {
    case host
    case follower
}

/// A song suggested by a follower. The server filters this list against the
/// current visibility of the author, host, and caller before returning it.
public struct MusicRoomSuggestion: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let track: MusicTrack
    public let createdAt: String?

    public init(id: String, track: MusicTrack, createdAt: String? = nil) {
        self.id = id
        self.track = track
        self.createdAt = createdAt
    }

    enum CodingKeys: String, CodingKey {
        case id, track
        case createdAt = "created_at"
    }
}

/// The caller-filtered state published by a listening room.
public struct MusicRoomSnapshot: Codable, Equatable, Sendable {
    public let roomID: String
    public let track: MusicTrack?
    public let positionSeconds: Double
    public let isPlaying: Bool
    public let updatedAt: String
    public let expiresAt: String
    public let suggestions: [MusicRoomSuggestion]

    public init(roomID: String, track: MusicTrack? = nil, positionSeconds: Double = 0,
                isPlaying: Bool = false, updatedAt: String = "", expiresAt: String = "",
                suggestions: [MusicRoomSuggestion] = []) {
        self.roomID = roomID
        self.track = track
        self.positionSeconds = positionSeconds
        self.isPlaying = isPlaying
        self.updatedAt = updatedAt
        self.expiresAt = expiresAt
        self.suggestions = suggestions
    }

    enum CodingKeys: String, CodingKey {
        case track, suggestions
        case roomID = "room_id"
        case positionSeconds = "position_seconds"
        case isPlaying = "is_playing"
        case updatedAt = "updated_at"
        case expiresAt = "expires_at"
    }

    /// The server's timestamp, when it can be parsed as an ISO-8601 value.
    public var updatedAtDate: Date? { Self.parseDate(updatedAt) }

    /// Projects a playing room position onto the caller's current clock.
    /// Missing or implausible timestamps intentionally fall back to the
    /// server-provided position rather than making a large seek.
    public func projectedPosition(at now: Date = Date()) -> Double {
        var position = max(0, positionSeconds)
        if isPlaying, let updatedAtDate {
            let elapsed = now.timeIntervalSince(updatedAtDate)
            if elapsed >= 0, elapsed <= 60 * 60 {
                position += elapsed
            }
        }
        if let duration = track?.duration, duration.isFinite, duration > 0 {
            position = min(position, duration)
        }
        return min(604_800, position)
    }

    private static func parseDate(_ value: String) -> Date? {
        guard !value.isEmpty else { return nil }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: value) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: value)
    }
}

/// The response returned when a member creates or joins a room.
public struct MusicRoomMembership: Codable, Sendable {
    public let roomID: String
    public let code: String?
    public let role: MusicRoomRole
    public var snapshot: MusicRoomSnapshot

    public init(roomID: String, code: String? = nil, role: MusicRoomRole,
                snapshot: MusicRoomSnapshot) {
        self.roomID = roomID
        self.code = code
        self.role = role
        self.snapshot = snapshot
    }

    enum CodingKeys: String, CodingKey {
        case code, role, snapshot
        case roomID = "room_id"
    }
}

/// The response returned after a follower submits a song suggestion.
public struct MusicRoomSuggestionResult: Codable, Sendable {
    public let id: String
    public let snapshot: MusicRoomSnapshot

    public init(id: String, snapshot: MusicRoomSnapshot) {
        self.id = id
        self.snapshot = snapshot
    }
}

public enum MusicRoomError: Error, LocalizedError, Equatable, Sendable {
    case invalidCode
    case invalidPosition
    case invalidTrackID

    public var errorDescription: String? {
        switch self {
        case .invalidCode: "Enter the six-character room code."
        case .invalidPosition: "The room position is outside the supported range."
        case .invalidTrackID: "The room track is invalid."
        }
    }
}

public extension LuminaMusicLibrary {
    /// Creates a room for the currently authenticated household member.
    @discardableResult
    func createMusicRoom(trackID: String? = nil, positionSeconds: Double = 0,
                         isPlaying: Bool = false) async throws -> MusicRoomMembership {
        try validateMusicRoomPosition(positionSeconds)
        var body: [String: Any] = [
            "position_seconds": positionSeconds,
            "is_playing": isPlaying,
        ]
        if let trackID {
            try validateMusicRoomTrackID(trackID)
            body["track_id"] = trackID
        }
        return try await request("rooms", method: "POST", body: body)
    }

    /// Joins by the short code shown to the room host.
    @discardableResult
    func joinMusicRoom(code: String) async throws -> MusicRoomMembership {
        let normalized = try normalizedMusicRoomCode(code)
        return try await request("rooms/join", method: "POST", body: ["code": normalized])
    }

    /// Fetches a caller-filtered room snapshot without extending its lifetime.
    @discardableResult
    func loadMusicRoom(roomID: String) async throws -> MusicRoomSnapshot {
        try await request("rooms/\(try musicRoomPathID(roomID))")
    }

    /// Publishes the host's complete room state.
    @discardableResult
    func publishMusicRoomState(roomID: String, trackID: String?, positionSeconds: Double,
                               isPlaying: Bool) async throws -> MusicRoomSnapshot {
        try validateMusicRoomPosition(positionSeconds)
        var body: [String: Any] = [
            "track_id": trackID.map { $0 as Any } ?? NSNull(),
            "position_seconds": positionSeconds,
            "is_playing": isPlaying,
        ]
        if let trackID { try validateMusicRoomTrackID(trackID) }
        return try await request("rooms/\(try musicRoomPathID(roomID))/state", method: "PUT", body: body)
    }

    /// Refreshes the host lease without changing published state.
    @discardableResult
    func heartbeatMusicRoom(roomID: String) async throws -> MusicRoomSnapshot {
        try await request("rooms/\(try musicRoomPathID(roomID))/heartbeat", method: "POST")
    }

    /// Refreshes the host lease and publishes the current complete state in
    /// the same request. A nil track is encoded as JSON null so it clears the
    /// room track rather than leaving the prior track in place.
    @discardableResult
    func heartbeatMusicRoom(roomID: String, trackID: String?, positionSeconds: Double,
                            isPlaying: Bool) async throws -> MusicRoomSnapshot {
        try validateMusicRoomPosition(positionSeconds)
        var body: [String: Any] = [
            "track_id": trackID.map { $0 as Any } ?? NSNull(),
            "position_seconds": positionSeconds,
            "is_playing": isPlaying,
        ]
        if let trackID { try validateMusicRoomTrackID(trackID) }
        return try await request("rooms/\(try musicRoomPathID(roomID))/heartbeat", method: "POST", body: body)
    }

    /// Adds a visible track to a room as the authenticated follower.
    @discardableResult
    func suggestMusicRoomTrack(roomID: String, trackID: String) async throws -> MusicRoomSuggestionResult {
        try validateMusicRoomTrackID(trackID)
        return try await request("rooms/\(try musicRoomPathID(roomID))/suggestions", method: "POST",
                                 body: ["track_id": trackID])
    }

    /// Ends a room. The server deliberately returns 204 with no JSON body.
    func endMusicRoom(roomID: String) async throws {
        let _: MusicRoomNoContent = try await request("rooms/\(try musicRoomPathID(roomID))/end", method: "POST")
    }
}

struct MusicRoomNoContent: Decodable {}

private func musicRoomPathID(_ value: String) throws -> String {
    guard !value.isEmpty, value.utf8.count <= 128,
          value.unicodeScalars.allSatisfy({ CharacterSet.alphanumerics.contains($0) && $0.isASCII || $0 == "-" || $0 == "_" })
    else { throw LuminaError.unsafeURL }
    return value
}

private func normalizedMusicRoomCode(_ value: String) throws -> String {
    let code = value.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
    guard code.utf8.count == 6,
          code.unicodeScalars.allSatisfy({ $0.isASCII && (($0.value >= 48 && $0.value <= 57) || ($0.value >= 65 && $0.value <= 90)) })
    else { throw MusicRoomError.invalidCode }
    return code
}

private func validateMusicRoomPosition(_ value: Double) throws {
    guard value.isFinite, (0...604_800).contains(value) else { throw MusicRoomError.invalidPosition }
}

private func validateMusicRoomTrackID(_ value: String) throws {
    guard !value.isEmpty, value.utf8.count <= 128 else { throw MusicRoomError.invalidTrackID }
}
