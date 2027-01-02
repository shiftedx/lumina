import Foundation
import XCTest
@testable import LuminaCore

@MainActor
final class MusicRoomTests: XCTestCase {
    override func setUp() {
        super.setUp()
        MusicRoomURLProtocol.handler = nil
    }

    override func tearDown() {
        MusicRoomURLProtocol.handler = nil
        super.tearDown()
    }

    func testRoomContractUsesMemberScopedRoutesAndSupportsNoContentEnd() async throws {
        let library = library()
        library.configure(session: session())
        let requests = RoomRequestRecorder()
        let snapshot = roomSnapshotJSON()
        MusicRoomURLProtocol.handler = { transport in
            requests.append(transport.request)
            let path = transport.request.url?.path
            switch (transport.request.httpMethod, path) {
            case ("POST", "/Lumina/Music/rooms"):
                transport.respond(["room_id": "room-1", "code": "AB7KQ2", "role": "host", "snapshot": snapshot], status: 201)
            case ("POST", "/Lumina/Music/rooms/join"):
                transport.respond(["room_id": "room-1", "role": "follower", "snapshot": snapshot])
            case ("GET", "/Lumina/Music/rooms/room-1"):
                transport.respond(snapshot)
            case ("PUT", "/Lumina/Music/rooms/room-1/state"),
                 ("POST", "/Lumina/Music/rooms/room-1/heartbeat"):
                transport.respond(snapshot)
            case ("POST", "/Lumina/Music/rooms/room-1/suggestions"):
                transport.respond(["id": "suggestion-1", "snapshot": snapshot])
            case ("POST", "/Lumina/Music/rooms/room-1/end"):
                transport.respond(nil, status: 204)
            default:
                transport.respond([:], status: 404)
            }
        }

        let created = try await library.createMusicRoom(trackID: "track-1", positionSeconds: 12.5, isPlaying: true)
        XCTAssertEqual(created.roomID, "room-1")
        XCTAssertEqual(created.code, "AB7KQ2")
        XCTAssertEqual(created.role, .host)
        XCTAssertEqual(created.snapshot.track?.id, "track-1")

        let joined = try await library.joinMusicRoom(code: " ab7kq2 ")
        XCTAssertEqual(joined.role, .follower)
        XCTAssertNil(joined.code)

        let loaded = try await library.loadMusicRoom(roomID: "room-1")
        XCTAssertEqual(loaded.suggestions.first?.id, "suggestion-1")

        _ = try await library.publishMusicRoomState(roomID: "room-1", trackID: nil, positionSeconds: 0, isPlaying: false)
        _ = try await library.heartbeatMusicRoom(roomID: "room-1", trackID: "track-1", positionSeconds: 12.5, isPlaying: true)
        _ = try await library.heartbeatMusicRoom(roomID: "room-1")
        let suggestion = try await library.suggestMusicRoomTrack(roomID: "room-1", trackID: "track-1")
        XCTAssertEqual(suggestion.id, "suggestion-1")
        try await library.endMusicRoom(roomID: "room-1")

        XCTAssertEqual(requests.all.map(\.httpMethod), ["POST", "POST", "GET", "PUT", "POST", "POST", "POST", "POST"])
        XCTAssertTrue(requests.all.allSatisfy { $0.value(forHTTPHeaderField: "Authorization")?.contains("room-test-token") == true })
        XCTAssertEqual(try musicRoomBody(requests.all[0])["track_id"] as? String, "track-1")
        XCTAssertEqual(try musicRoomBody(requests.all[1])["code"] as? String, "AB7KQ2")
        XCTAssertTrue(try musicRoomBody(requests.all[3])["track_id"] is NSNull)
        XCTAssertEqual(try musicRoomBody(requests.all[4])["track_id"] as? String, "track-1")
        XCTAssertEqual(try musicRoomBody(requests.all[6])["track_id"] as? String, "track-1")
        XCTAssertEqual(requests.all[7].url?.path, "/Lumina/Music/rooms/room-1/end")
    }

    func testRoomSnapshotProjectsRecentPlayingPositionAndDecodesSuggestions() throws {
        let updated = ISO8601DateFormatter().string(from: Date(timeIntervalSinceNow: -2))
        var json = roomSnapshotJSON()
        json["updated_at"] = updated
        let snapshot = try JSONDecoder().decode(MusicRoomSnapshot.self, from: JSONSerialization.data(withJSONObject: json))

        XCTAssertEqual(snapshot.roomID, "room-1")
        XCTAssertEqual(snapshot.track?.title, "Room track")
        XCTAssertEqual(snapshot.suggestions.first?.track.id, "track-2")
        XCTAssertNotNil(snapshot.updatedAtDate)
        XCTAssertGreaterThan(snapshot.projectedPosition(), snapshot.positionSeconds)
    }

    func testRoomInputValidationDoesNotIssueNetworkRequests() async throws {
        let library = library()
        library.configure(session: session())
        let requests = RoomRequestRecorder()
        MusicRoomURLProtocol.handler = { transport in
            requests.append(transport.request)
            transport.respond([:], status: 500)
        }

        do {
            _ = try await library.joinMusicRoom(code: "bad")
            XCTFail("Expected invalid code")
        } catch let error as MusicRoomError {
            XCTAssertEqual(error, .invalidCode)
        }

        do {
            _ = try await library.createMusicRoom(positionSeconds: .infinity)
            XCTFail("Expected invalid position")
        } catch let error as MusicRoomError {
            XCTAssertEqual(error, .invalidPosition)
        }

        do {
            _ = try await library.loadMusicRoom(roomID: "room/other")
            XCTFail("Expected unsafe room id")
        } catch let error as LuminaError {
            if case .unsafeURL = error {} else { XCTFail("Unexpected error: \(error)") }
        }

        XCTAssertTrue(requests.all.isEmpty)
    }

    private func library() -> LuminaMusicLibrary {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MusicRoomURLProtocol.self]
        return LuminaMusicLibrary(client: LuminaClient(configuration: configuration),
                                  root: FileManager.default.temporaryDirectory.appending(path: UUID().uuidString))
    }

    private func session() -> LuminaSession {
        LuminaSession(serverURL: URL(string: "https://media.example.test:8765")!, accessToken: "room-test-token",
                      userID: "room-member", username: "member", serverName: "Lumina", deviceID: "room-device")
    }
}

private func roomTrackJSON(id: String = "track-1", title: String = "Room track") -> [String: Any] {
    [
        "id": id, "title": title, "artist": "Artist", "album_artist": "Artist", "album": "Album",
        "audio_url": "/Audio/\(id)/stream", "artwork_url": NSNull(), "gain_is_manual": false, "genres": [],
    ]
}

private func roomSnapshotJSON() -> [String: Any] {
    [
        "room_id": "room-1", "track": roomTrackJSON(), "position_seconds": 12.5, "is_playing": true,
        "updated_at": "2027-01-01T12:00:00Z", "expires_at": "2027-01-01T12:30:00Z",
        "suggestions": [["id": "suggestion-1", "track": roomTrackJSON(id: "track-2", title: "Suggested track"),
                         "created_at": "2027-01-01T12:01:00Z"]],
    ]
}

private func musicRoomBody(_ request: URLRequest) throws -> [String: Any] {
    let data: Data
    if let httpBody = request.httpBody {
        data = httpBody
    } else {
        let stream = try XCTUnwrap(request.httpBodyStream)
        stream.open()
        defer { stream.close() }
        var result = Data()
        var buffer = [UInt8](repeating: 0, count: 1024)
        while true {
            let count = stream.read(&buffer, maxLength: buffer.count)
            guard count > 0 else { break }
            result.append(buffer, count: count)
        }
        data = result
    }
    return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
}

private final class RoomRequestRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var requests = [URLRequest]()

    func append(_ request: URLRequest) { lock.withLock { requests.append(request) } }
    var all: [URLRequest] { lock.withLock { requests } }
}

private final class MusicRoomURLProtocol: URLProtocol {
    nonisolated(unsafe) static var handler: ((MusicRoomURLProtocol) -> Void)?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() { Self.handler?(self) }
    override func stopLoading() {}

    func respond(_ value: Any?, status: Int = 200) {
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil,
                                       headerFields: ["Content-Type": "application/json"] )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if let value {
            client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: value))
        }
        client?.urlProtocolDidFinishLoading(self)
    }
}
