import Foundation
import XCTest
@testable import LuminaCore

@MainActor
final class LuminaMusicLibraryTests: XCTestCase {
    override func setUp() {
        super.setUp()
        MusicURLProtocol.handler = nil
    }

    func testMoveAndReverseSecondDuplicatePreserveRequestAndRewind() throws {
        let a = try JSONDecoder().decode(MusicTrack.self, from: musicJSON(trackJSON()))
        let b = try JSONDecoder().decode(MusicTrack.self, from: musicJSON(trackJSON(id: musicTrackTwoID)))
        let entries = [
            MusicQueueEntry(kind: "track", itemID: a.id),
            MusicQueueEntry(kind: "track", itemID: b.id),
            MusicQueueEntry(kind: "acquisition", requestID: UUID().uuidString),
            MusicQueueEntry(kind: "track", itemID: b.id),
            MusicQueueEntry(kind: "track", itemID: a.id, provenance: .init(reason: .sameArtist))
        ]
        var saved = MusicListeningSnapshot(revision: 5, queue: [a, b, b, a], currentIndex: 0,
                                           positionSeconds: 48, entries: entries, entryIndex: 0)
        XCTAssertFalse(saved.moveUpcoming(from: 3, to: 1))
        XCTAssertTrue(saved.moveUpcoming(from: 3, to: 2))
        XCTAssertTrue(saved.requiresAlbumReplacementConfirmation)
        XCTAssertEqual(saved.queue, [a, b, a, b])
        XCTAssertEqual(saved.entries[3].provenance?.reason, .sameArtist)
        saved.positionSeconds = 3
        XCTAssertTrue(saved.moveUpcoming(from: 2, to: 3))
        XCTAssertEqual(saved.entries, entries)
        XCTAssertEqual(saved.queue, [a, b, b, a])
        XCTAssertEqual(saved.currentIndex, 0)
        XCTAssertEqual(saved.positionSeconds, 3)
        saved.currentIndex = 2
        XCTAssertFalse(saved.moveUpcoming(from: 3, to: 2))
    }

    func testShufflePreservesCursorAndDuplicateIdentityWithoutSplittingRequests() throws {
        let a = try JSONDecoder().decode(MusicTrack.self, from: musicJSON(trackJSON()))
        let b = try JSONDecoder().decode(MusicTrack.self, from: musicJSON(trackJSON(id: musicTrackTwoID)))
        var saved = MusicListeningSnapshot(queue: [a, b, b, a], currentIndex: 1, positionSeconds: 42,
            entries: [a, b, b, a].map { MusicQueueEntry(kind: "track", itemID: $0.id) })
        saved.occurrenceIDs = ["first", "current", "third", "fourth"]
        XCTAssertEqual(saved.shuffleUpcoming(after: 1), [0, 1, 3, 2])
        XCTAssertEqual(saved.occurrenceIDs, ["first", "current", "fourth", "third"])
        XCTAssertEqual(saved.queue, [a, b, a, b])
        XCTAssertEqual(saved.entries.map(\.itemID), [a.id, b.id, a.id, b.id])
        XCTAssertEqual(saved.currentIndex, 1)
        XCTAssertEqual(saved.positionSeconds, 42)
        XCTAssertTrue(saved.requiresAlbumReplacementConfirmation)
        saved.entries.insert(.init(kind: "acquisition", requestID: UUID().uuidString), at: 2)
        XCTAssertNil(saved.shuffleUpcoming(after: 1))
        XCTAssertEqual(saved.queue, [a, b, a, b])
    }

    func testAlbumReplacementConfirmsOnlyManualEditsOrPendingRequests() throws {
        let first = try JSONDecoder().decode(MusicTrack.self, from: musicJSON(trackJSON()))
        let second = try JSONDecoder().decode(MusicTrack.self, from: musicJSON(trackJSON(id: musicTrackTwoID)))
        let untouched = MusicListeningSnapshot(queue: [first, second], entries: [
            .init(kind: "track", itemID: first.id), .init(kind: "track", itemID: second.id),
        ])
        let generated = MusicListeningSnapshot(queue: [second], entries: [
            .init(kind: "track", itemID: second.id, provenance: .init(reason: .sameArtist)),
        ])
        let manual = MusicListeningSnapshot(queue: [second], entries: [
            .init(kind: "track", itemID: second.id),
        ], queueEdited: true)
        let pending = MusicListeningSnapshot(queue: [first], entries: [
            .init(kind: "track", itemID: first.id), .init(kind: "acquisition", requestID: UUID().uuidString),
        ])

        XCTAssertFalse(MusicListeningSnapshot().requiresAlbumReplacementConfirmation)
        XCTAssertFalse(untouched.requiresAlbumReplacementConfirmation)
        XCTAssertFalse(generated.requiresAlbumReplacementConfirmation)
        XCTAssertTrue(manual.requiresAlbumReplacementConfirmation)
        XCTAssertTrue(pending.requiresAlbumReplacementConfirmation)
        XCTAssertFalse(MusicListeningSnapshot(queue: [second], entries: manual.entries, queueEdited: false)
            .requiresAlbumReplacementConfirmation)
        XCTAssertTrue(MusicListeningSnapshot(queue: [second], entries: generated.entries, queueEdited: true)
            .requiresAlbumReplacementConfirmation)
    }

    func testHomeCapabilityFallsBackWithoutTouchingSavedQueue() async throws {
        let requests = MusicRequests()
        let library = library()
        library.configure(session: session())
        MusicURLProtocol.handler = { transport in
            requests.append(transport.request)
            switch transport.request.url?.lastPathComponent {
            case "capability": transport.respond(["enabled": false])
            case "session": transport.respond(snapshotJSON(revision: 4, position: 23))
            default: transport.respond([:], status: 404)
            }
        }
        await library.refreshHome()
        XCTAssertEqual(library.homeCapability, .disabled)
        XCTAssertNil(library.homeState.content)
        let saved = try await library.loadSession()
        XCTAssertEqual(saved.positionSeconds, 23)
        XCTAssertEqual(saved.currentIndex, 2)
        library.configure(session: session(user: "bob"))
        MusicURLProtocol.handler = { $0.respond([:], status: 404) }
        await library.refreshHome()
        XCTAssertEqual(library.homeCapability, .unsupported)
        XCTAssertNil(library.homeState.content)
        XCTAssertEqual(requests.all.map { $0.url?.lastPathComponent }, ["capability", "session"])
    }

    func testHomeLayoutAndContextualMixShareTypedMemberContracts() async throws {
        let requests = MusicRequests()
        let library = library()
        library.configure(session: session())
        let hidden = ["downloads"]
        MusicURLProtocol.handler = { transport in
            requests.append(transport.request)
            switch transport.request.url?.lastPathComponent {
            case "capability": transport.respond(["enabled": true])
            case "home":
                transport.respond([
                    "layout": ["order": ["resume", "downloads"], "hidden": []],
                    "resume": ["state": "playable", "revision": 2, "entry_index": 1, "current_index": 1,
                               "position_seconds": 23, "track": ["id": musicTrackID, "title": "Saved track"]],
                    "recent": [], "playlists": [], "mixes": [["kind": "rotation", "name": "Rotation"]],
                ])
            case "layout": transport.respond(["order": ["resume", "downloads"], "hidden": hidden])
            case "contextual-mix":
                var track = trackJSON(id: musicTrackTwoID)
                track["reason"] = ["code": "shared_genre", "genre": "Soul"]
                transport.respond([
                    "seed": ["id": musicTrackID, "kind": "track", "name": "Saved track", "genres": ["Soul"]],
                    "items": [track], "exhausted": true,
                ])
            case "session":
                var saved = snapshotJSON(revision: 3, position: 23)
                saved["entries"] = [
                    ["kind": "track", "item_id": musicTrackID],
                    ["kind": "track", "item_id": musicTrackTwoID,
                     "provenance": ["source": "contextual_mix", "reason": "shared_genre"]],
                ]
                transport.respond(saved)
            default: transport.respond([:], status: 404)
            }
        }
        await library.refreshHome()
        XCTAssertEqual(library.homeCapability, .available)
        XCTAssertEqual(library.homeState.content?.resume?.positionSeconds, 23)
        let newLayout = MusicHomeLayout(order: [.resume, .downloads], hidden: [.downloads])
        try await library.saveHomeLayout(newLayout)
        XCTAssertEqual(library.homeState.content?.layout, newLayout)
        XCTAssertEqual(try musicBody(requests.all[2])["hidden"] as? [String], hidden)
        let preview = try await library.contextualMix(kind: .track, seedID: musicTrackID, excluding: [musicTrackID])
        XCTAssertEqual(preview.items.first?.reason.genre, "Soul")
        XCTAssertEqual(preview.items.first?.track.id, musicTrackTwoID)
        let query = try XCTUnwrap(requests.all[3].url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems })
        XCTAssertTrue(query.contains(URLQueryItem(name: "exclude_item_ids", value: musicTrackID)))

        let generated = MusicQueueEntry(kind: "track", itemID: musicTrackTwoID, provenance: .init(reason: .sharedGenre))
        let saved = try await library.saveSession(itemIDs: [musicTrackID, musicTrackTwoID], currentIndex: 0,
            positionSeconds: 23, repeatMode: "off", shuffle: false, baseRevision: 2,
            entries: [.init(kind: "track", itemID: musicTrackID), generated], entryIndex: 0, occurrenceIDs: ["manual", nil])
        XCTAssertEqual(saved.entries[1].provenance, generated.provenance)
        let body = try musicBody(requests.all[4])
        let occurrences = try XCTUnwrap(body["occurrence_ids"] as? [Any])
        XCTAssertEqual(occurrences.first as? String, "manual")
        XCTAssertTrue(occurrences.last is NSNull)
        let entries = try XCTUnwrap(body["entries"] as? [[String: Any]])
        XCTAssertNil(entries[0]["provenance"])
        XCTAssertEqual(entries[1]["provenance"] as? [String: String], ["source": "contextual_mix", "reason": "shared_genre"])

        library.configure(session: session(user: "bob"))
        XCTAssertEqual(library.homeCapability, .unknown)
        XCTAssertNil(library.homeState.content)
    }

    func testOfflineHomeKeepsOnlyMemberLayoutAndSavedOccurrence() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let connected = library(root: root)
        connected.configure(session: session())
        MusicURLProtocol.handler = { transport in
            if transport.request.url?.lastPathComponent == "capability" { transport.respond(["enabled": true]); return }
            transport.respond([
                "layout": ["order": ["downloads", "resume"], "hidden": ["mixes"]],
                "recent": [], "playlists": [playlistJSON()], "mixes": [["kind": "rotation", "name": "Rotation"]],
            ])
        }
        await connected.refreshHome()
        let snapshot = try JSONDecoder().decode(MusicListeningSnapshot.self, from: musicJSON(snapshotJSON(revision: 6, position: 23)))
        connected.persistCheckpoint(snapshot: snapshot)
        await connected.flushCheckpoint()

        let cold = library(root: root)
        cold.configure(session: session())
        await cold.refreshOfflineHome(isDownloaded: { _ in false })
        XCTAssertEqual(cold.homeCapability, .available)
        XCTAssertEqual(cold.homeState.content?.layout.order.first, .downloads)
        XCTAssertEqual(cold.homeState.content?.resume?.currentIndex, 2)
        XCTAssertEqual(cold.homeState.content?.resume?.state, .unavailable)
        XCTAssertEqual(cold.homeState.content?.resume?.positionSeconds, 23)
        XCTAssertEqual(cold.homeState.content?.playlists.count, 0)
        XCTAssertNil(cold.homeState.content?.resume?.track.artworkURL)

        await cold.refreshOfflineHome(isDownloaded: { _ in true })
        XCTAssertEqual(cold.homeState.content?.resume?.state, .playable)
        cold.configure(session: session(user: "bob"))
        await cold.refreshOfflineHome(isDownloaded: { _ in true })
        XCTAssertEqual(cold.homeCapability, .unknown)
        XCTAssertNil(cold.homeState.content)
    }

    func testMusicHomeKeepsItsShelvesDuringARefreshAndAfterCancellingIt() async {
        let requests = MusicRequests()
        let library = library()
        library.configure(session: session())
        let started = expectation(description: "Second Music Home refresh is in flight")
        MusicURLProtocol.handler = { transport in
            requests.append(transport.request)
            switch requests.getCount {
            case 1: transport.respond(["enabled": true])
            case 2: transport.respond(["layout": ["order": ["playlists"], "hidden": []],
                                       "recent": [], "playlists": [playlistJSON()], "mixes": []])
            default: started.fulfill()
            }
        }
        await library.refreshHome()
        let refresh = Task { await library.refreshHome() }
        await fulfillment(of: [started], timeout: 10)
        XCTAssertEqual(library.homeState.content?.playlists.count, 1, "A refresh must not take loaded shelves off the screen")
        refresh.cancel()
        await refresh.value
        XCTAssertEqual(library.homeState.content?.playlists.count, 1, "A cancelled refresh must keep the loaded shelves")
        MusicURLProtocol.handler = { $0.respond([:], status: 503) }
        await library.refreshHomeCapability()
        XCTAssertEqual(library.homeState.content?.playlists.count, 1, "A failed capability check must keep the loaded shelves")
    }

    func testCollectionFileQualityUsesOneNativeReadAndSeparatesMixedAndUnknownFacts() async throws {
        let requests = MusicRequests()
        let library = library()
        library.configure(session: session())
        let album: [String: Any] = ["track_count": 2, "codecs": ["aac", "flac"], "bit_depths": [24],
            "sample_rates": [44100, 96000], "bitrate_kbps": 1028, "formats_complete": true]
        MusicURLProtocol.handler = { transport in
            requests.append(transport.request)
            transport.respond(["album": album, "albums": ["native-album": album, "partial-album": ["track_count": 2, "codecs": ["flac"], "bit_depths": [24], "sample_rates": [96000], "bitrate_kbps": NSNull(), "formats_complete": false]], "tracks": [
                "native-track": ["codec": "flac", "bitrate_kbps": 1800, "bit_depth": 24, "sample_rate": 96000],
                "unknown-track": ["codec": NSNull(), "bitrate_kbps": NSNull(), "bit_depth": NSNull(), "sample_rate": NSNull()]]])
        }
        let result = try await library.fileQuality(for: "native-album")
        XCTAssertEqual(requests.all.count, 1)
        XCTAssertEqual(requests.all[0].url?.path, "/Lumina/Music/titles/native-album/quality")
        XCTAssertEqual(requests.all[0].httpMethod, "GET")
        XCTAssertTrue(requests.all[0].value(forHTTPHeaderField: "Authorization")?.contains("Token=\"music-test-token-alice\"") == true)
        XCTAssertTrue(result.albums["partial-album"]?.formatSummary.contains("Partial file metadata") == true)
        XCTAssertEqual(result.albums["partial-album"]?.bitrateSummary, "Bitrate unavailable")
        XCTAssertEqual(result.album?.codecs, ["aac", "flac"])
        XCTAssertEqual(result.albums["native-album"]?.sampleRates, [44100, 96000])
        XCTAssertTrue(result.album?.formatSummary.contains("Mixed formats") == true)
        XCTAssertFalse(result.album?.formatSummary.contains("24-bit") == true, "A mixed AAC/FLAC album must not imply every track is 24-bit")
        XCTAssertEqual(result.tracks["native-track"]?.bitDepth, 24)
        XCTAssertEqual(result.tracks["native-track"]?.bitrateKbps, 1800)
        XCTAssertTrue(result.tracks["native-track"]?.summary.contains("96 kHz") == true)
        XCTAssertEqual(result.tracks["unknown-track"]?.summary, "Format unavailable · Bitrate unavailable")
        MusicURLProtocol.handler = { $0.respond([:], status: 404) }
        do { _ = try await library.fileQuality(for: "native-album"); XCTFail("Old-server availability must remain distinguishable from file quality") }
        catch MusicAPIError.http(let status) { XCTAssertEqual(status, 404) }
    }

    func testPlaylistCreateRefreshesSmartListsAndSurfacesRevisionAndOwnerErrors() async throws {
        let requests = MusicRequests()
        let library = library()
        library.configure(session: session())
        MusicURLProtocol.handler = { transport in
            let request = transport.request
            requests.append(request)
            switch request.httpMethod {
            case "POST": transport.respond(playlistJSON())
            case "GET": transport.respond([playlistJSON(), playlistJSON(id: "smart", count: NSNull(), rules: ["genres": ["Soul"], "favorites": true, "unplayed": false])])
            case "PUT": transport.respond([:], status: 409)
            case "DELETE": transport.respond([:], status: 403)
            default: transport.respond([:], status: 404)
            }
        }
        let saved = try await library.savePlaylist(name: "Morning", shared: true, itemIDs: [musicTrackID], rules: nil, revision: nil)
        XCTAssertEqual(saved.id, "playlist-one")
        XCTAssertEqual(library.playlists.map(\.id), ["playlist-one", "smart"])
        XCTAssertNil(library.errorMessage, "Smart playlist summaries use count:null")
        let created = try musicBody(requests.all[0])
        XCTAssertEqual(created["item_ids"] as? [String], [musicTrackID])
        XCTAssertEqual(created["shared"] as? Bool, true)
        XCTAssertEqual(requests.all[0].url?.path, "/Lumina/Music/playlists")
        do {
            _ = try await library.savePlaylist(id: saved.id, name: "Changed", shared: true, itemIDs: [], rules: nil, revision: 1)
            XCTFail("A stale playlist revision must be surfaced")
        } catch MusicAPIError.http(let code) {
            XCTAssertEqual(code, 409)
        }
        XCTAssertEqual(try musicBody(requests.all[2])["revision"] as? Int, 1)
        do {
            try await library.deletePlaylist(saved)
            XCTFail("An owner-only mutation must be surfaced")
        } catch MusicAPIError.http(let code) {
            XCTAssertEqual(code, 403)
            XCTAssertTrue(errorText(.http(code)).contains("access and listening limits"))
        }
        XCTAssertEqual(library.playlists.map(\.id), ["playlist-one", "smart"], "Failed writes must not replace the visible list")
    }

    func testDeleteRefreshCannotBeOverwrittenByEarlierCatalogResponse() async throws {
        let library = library()
        library.configure(session: session())
        let requests = MusicRequests()
        let pending = PendingMusicResponse()
        let started = expectation(description: "Older playlist refresh is in flight")
        MusicURLProtocol.handler = { transport in
            requests.append(transport.request)
            if transport.request.httpMethod == "DELETE" {
                transport.respond(["deleted": true])
            } else {
                let reads = requests.getCount
                if reads == 2 {
                    pending.set(transport)
                    started.fulfill()
                } else { transport.respond(reads == 1 ? [playlistJSON()] : []) }
            }
        }
        await library.refresh()
        let playlist = try XCTUnwrap(library.playlists.first)
        let oldRefresh = Task { await library.refresh() }
        await fulfillment(of: [started], timeout: 10)
        try await library.deletePlaylist(playlist)
        XCTAssertTrue(library.playlists.isEmpty)
        pending.respond([playlistJSON()])
        await oldRefresh.value
        XCTAssertTrue(library.playlists.isEmpty, "An older catalog response must not resurrect a deleted playlist")
        XCTAssertFalse(library.isBusy)
        XCTAssertNil(library.errorMessage)
    }

    func testRestoreKeepsDuplicateCursorAndWaitWhenSpeakerMappingIsInvalid() throws {
        var saved = snapshotJSON(revision: 3, position: 7)
        saved["entries"] = [
            ["kind": "track", "item_id": musicTrackID],
            ["kind": "track", "item_id": musicTrackTwoID,
             "provenance": ["source": "contextual_mix", "reason": "same_artist"]],
            ["kind": "track", "item_id": musicTrackID],
            ["kind": "acquisition", "request_id": "pending", "state": "requested"]
        ] as [[String: Any]]
        saved["unavailable_policy"] = "wait"
        saved["entry_index"] = 2
        for mapping in [[], [2, 2], [2, 0], [0, 3], [0, 2]] {
            saved["active_output"] = ["kind": "sonos", "ticket_id": "cast", "speaker_id": "room",
                                      "queue_indices": mapping] as [String: Any]
            let restored = try JSONDecoder().decode(MusicListeningSnapshot.self, from: musicJSON(saved))
            XCTAssertEqual(restored.activeOutput.kind, mapping == [0, 2] ? "sonos" : "browser")
            XCTAssertEqual(restored.queue.map(\.id), [musicTrackID, musicTrackTwoID, musicTrackID])
            XCTAssertEqual(restored.currentIndex, 2)
            XCTAssertEqual(restored.entryIndex, 2)
            XCTAssertEqual(restored.positionSeconds, 7)
            XCTAssertEqual(restored.entries[1].provenance?.reason, .sameArtist)
            XCTAssertEqual(restored.entries.last?.state, "requested")
            XCTAssertEqual(restored.unavailablePolicy, "wait")
        }
    }

    func testSessionWritesPreserveDuplicateOrderIntentionalRewindAndConflictSnapshot() async throws {
        let requests = MusicRequests()
        let library = library()
        library.configure(session: session())
        MusicURLProtocol.handler = { transport in
            let request = transport.request
            requests.append(request)
            let body = try! musicBody(request)
            let revision = body["base_revision"] as! Int
            let position = body["position_seconds"] as! Double
            if revision == 1 && position == 1 {
                transport.respond(["detail": ["code": "music_session_conflict", "session": snapshotJSON(revision: 2, position: 7)]], status: 409)
            } else {
                transport.respond(snapshotJSON(revision: revision + 1, position: position))
            }
        }
        let ids = [musicTrackID, musicTrackTwoID, musicTrackID]
        let first = try await library.saveSession(itemIDs: ids, currentIndex: 2, positionSeconds: 50, repeatMode: "all", shuffle: true, baseRevision: 0)
        XCTAssertEqual(first.queue.map(\.id), ids)
        let rewound = try await library.saveSession(itemIDs: ids, currentIndex: 2, positionSeconds: 7, repeatMode: "all", shuffle: true, baseRevision: 1)
        XCTAssertEqual(rewound.positionSeconds, 7)
        XCTAssertEqual(rewound.revision, 2)
        let write = try musicBody(requests.all[1])
        XCTAssertNil(write["occurrence_ids"])
        XCTAssertNil(rewound.undoSummary)
        XCTAssertEqual(write["item_ids"] as? [String], ids)
        XCTAssertEqual(write["current_index"] as? Int, 2)
        XCTAssertEqual(write["position_seconds"] as? Double, 7)
        XCTAssertEqual((write["active_output"] as? [String: String])?["kind"], "browser")
        do {
            _ = try await library.saveSession(itemIDs: [musicTrackTwoID], currentIndex: 0, positionSeconds: 1, repeatMode: "off", shuffle: false, baseRevision: 1)
            XCTFail("Concurrent changes must return the latest queue")
        } catch MusicAPIError.conflict(let current) {
            XCTAssertEqual(current.queue.map(\.id), ids)
            XCTAssertEqual(current.currentIndex, 2)
            XCTAssertEqual(current.positionSeconds, 7)
            XCTAssertEqual(current.revision, 2)
        }
    }

    func testQueueUndoUsesCheckpointRevisionAndLogicalOccurrencesAndSurfacesRace() async throws {
        let requests = MusicRequests()
        let library = library()
        library.configure(session: session())
        MusicURLProtocol.handler = { transport in
            let request = transport.request
            requests.append(request)
            var saved = snapshotJSON(revision: 8, position: 3)
            saved["occurrence_ids"] = ["second", "middle", "first"]
            saved["queue_generation"] = 7
            saved["undo_summary"] = "Reordered queue"
            if request.httpMethod == "PUT" {
                transport.respond(saved)
            } else if requests.all.count == 2 {
                saved["revision"] = 9
                saved["queue_generation"] = 9
                saved["occurrence_ids"] = ["first", "middle", "second"]
                saved["current_index"] = 0
                saved["undo_summary"] = NSNull()
                transport.respond(saved)
            } else {
                saved["revision"] = 10
                transport.respond(["detail": ["session": saved]], status: 409)
            }
        }
        let ids = [musicTrackID, musicTrackTwoID, musicTrackID]
        let saved = try await library.saveSession(itemIDs: ids, currentIndex: 2, positionSeconds: 3,
            repeatMode: "all", shuffle: true, baseRevision: 7, occurrenceIDs: ["second", "middle", "first"])
        let checkpoint = try JSONDecoder().decode(MusicListeningSnapshot.self, from: JSONEncoder().encode(saved))
        XCTAssertEqual(checkpoint.undoSummary, "Reordered queue")
        XCTAssertEqual(checkpoint.occurrenceIDs, ["second", "middle", "first"])
        let generation = try XCTUnwrap(checkpoint.queueGeneration)
        let restored = try await library.undoQueueEdit(baseRevision: checkpoint.revision, queueGeneration: generation)
        XCTAssertEqual(restored.revision, 9)
        XCTAssertEqual(restored.positionSeconds, 3)
        XCTAssertEqual(restored.currentIndex, 0)
        XCTAssertEqual(restored.occurrenceIDs?.first, "first")
        XCTAssertNil(restored.undoSummary)
        let put = try musicBody(requests.all[0])
        XCTAssertEqual(put["occurrence_ids"] as? [String], checkpoint.occurrenceIDs)
        let undo = requests.all[1]
        XCTAssertEqual(undo.httpMethod, "POST")
        XCTAssertEqual(undo.url?.path, "/Lumina/Music/session/undo")
        XCTAssertEqual(try musicBody(undo) as? [String: Int], ["base_revision": 8, "queue_generation": 7])
        do {
            _ = try await library.undoQueueEdit(baseRevision: 8, queueGeneration: 7)
            XCTFail("A stale Undo must surface the competing edit")
        } catch MusicAPIError.conflict(let latest) {
            XCTAssertEqual(latest.revision, 10)
            XCTAssertEqual(latest.occurrenceIDs, checkpoint.occurrenceIDs)
            XCTAssertEqual(latest.undoSummary, "Reordered queue")
        }
        XCTAssertEqual(requests.all.count, 3)
    }

    func testAccountSwitchRejectsLateResponseAndCheckpointsStayOwnerScopedWithoutURLs() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let library = library(root: root)
        let alice = session()
        let bob = session(user: "bob", token: alice.accessToken)
        library.configure(session: alice)
        var checkpointJSON = snapshotJSON(revision: 4, position: 7)
        checkpointJSON["entries"] = [["kind": "track", "item_id": musicTrackID, "tracks": [trackJSON()]]]
        let checkpoint = try JSONDecoder().decode(MusicListeningSnapshot.self, from: musicJSON(checkpointJSON))
        library.persistCheckpoint(snapshot: checkpoint)
        let aliceIdentity = try XCTUnwrap(library.sessionIdentity)
        let started = expectation(description: "First member's session request started")
        let pending = PendingMusicResponse()
        MusicURLProtocol.handler = { transport in
            pending.set(transport)
            started.fulfill()
        }
        let loading = Task { try await library.loadSession() }
        await fulfillment(of: [started], timeout: 10)
        library.configure(session: bob)
        XCTAssertNotEqual(library.sessionIdentity, aliceIdentity)
        XCTAssertNil(library.cachedSession)
        pending.respond(snapshotJSON(revision: 5, position: 30))
        do {
            _ = try await loading.value
            XCTFail("Late metadata from a different member must be discarded")
        } catch is CancellationError {}
        XCTAssertNil(library.cachedTrack(for: musicTrackID))
        library.persistCheckpoint(snapshot: .init(revision: 1))
        library.persistCheckpoint(snapshot: checkpoint, owner: aliceIdentity)
        XCTAssertEqual(library.cachedSession?.revision, 1, "A stale owner's checkpoint must not replace the new owner's in-memory queue")
        library.configure(session: alice)
        await library.waitForPersistentCache()
        XCTAssertEqual(library.cachedSession?.revision, 4)
        XCTAssertEqual(library.cachedSession?.queue.map(\.id), [musicTrackID, musicTrackTwoID, musicTrackID])
        XCTAssertEqual(library.cachedSession?.positionSeconds, 7)
        let nested = try XCTUnwrap(library.cachedSession?.entries.first?.tracks?.first)
        XCTAssertEqual(nested.id, musicTrackID)
        XCTAssertEqual(nested.audioURL, "")
        XCTAssertNil(nested.artworkURL)
        let directories = try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
        XCTAssertEqual(directories.count, 2)
        for directory in directories {
            let file = directory.appending(path: "queue.json")
            let text = String(decoding: try Data(contentsOf: file), as: UTF8.self)
            XCTAssertFalse(text.contains("music-test-token"))
            XCTAssertFalse(text.contains("ApiKey"))
            XCTAssertFalse(text.contains("example.test"))
            XCTAssertFalse(text.contains("/Audio/"))
            XCTAssertFalse(text.contains("/Items/"))
        }
        library.configure(session: bob)
        await library.waitForPersistentCache()
        XCTAssertEqual(library.cachedSession?.revision, 1)
        XCTAssertEqual(library.cachedSession?.queue.count, 0)
    }

    func testCheckpointWriterRestoresLatestDuplicateQueueAcrossSignOutAndAccountSwitch() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let library = library(root: root)
        let alice = session()
        let bob = session(user: "bob", token: "music-test-token-bob")
        library.configure(session: alice)
        for revision in 4...104 {
            let intermediate = try JSONDecoder().decode(MusicListeningSnapshot.self, from: musicJSON(snapshotJSON(revision: revision, position: Double(revision))))
            library.persistCheckpoint(snapshot: intermediate)
        }
        let latest = try JSONDecoder().decode(MusicListeningSnapshot.self, from: musicJSON(snapshotJSON(revision: 105, position: 7)))
        library.persistCheckpoint(snapshot: latest)
        XCTAssertEqual(library.cachedSession?.revision, 105, "The current playback snapshot remains available before background writing completes")
        await library.flushCheckpoint()
        library.configure(session: nil)
        library.configure(session: alice)
        await library.waitForPersistentCache()
        XCTAssertEqual(library.cachedSession?.revision, 105)
        XCTAssertEqual(library.cachedSession?.positionSeconds, 7, "A deliberate rewind must win over an earlier higher position")
        XCTAssertEqual(library.cachedSession?.queue.map(\.id), [musicTrackID, musicTrackTwoID, musicTrackID])
        XCTAssertEqual(library.cachedSession?.repeatMode, "all")
        XCTAssertTrue(library.cachedSession?.shuffle == true)
        let aliceIdentity = try XCTUnwrap(library.sessionIdentity)
        var final = latest
        final.revision = 106; final.positionSeconds = 6
        library.persistCheckpoint(snapshot: final)
        library.configure(session: nil)
        await library.flushCheckpoint()
        let restored = self.library(root: root)
        restored.configure(session: alice)
        await restored.waitForPersistentCache()
        XCTAssertEqual(restored.cachedSession?.revision, 106, "Signing out must drain an accepted checkpoint before a new library restores it")
        XCTAssertEqual(restored.cachedSession?.positionSeconds, 6)
        restored.configure(session: bob)
        restored.persistCheckpoint(snapshot: latest, owner: aliceIdentity)
        await restored.flushCheckpoint()
        XCTAssertNil(restored.cachedSession, "A former member cannot replace the active member's checkpoint")
        restored.configure(session: alice)
        await restored.waitForPersistentCache()
        XCTAssertEqual(restored.cachedSession?.revision, 106, "A rejected stale checkpoint must not overwrite the member's latest queue")
    }

    func testPersistedLyricsLoadWithTheQueueAndANewerCheckpointWins() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let alice = session()
        let track = try JSONDecoder().decode(MusicTrack.self, from: musicJSON(trackJSON()))
        let secondTrack = try JSONDecoder().decode(MusicTrack.self, from: musicJSON(trackJSON(id: musicTrackTwoID)))
        let saved = library(root: root)
        saved.configure(session: alice)
        MusicURLProtocol.handler = { transport in
            let plain = transport.request.url?.path.contains(secondTrack.nativeID) == true ? "Later lyrics" : "Cached lyrics"
            transport.respond(["plain": plain, "cues": [], "source": "fixture"])
        }
        _ = try await saved.lyrics(for: track.mediaItem)
        _ = try await saved.lyrics(for: secondTrack.mediaItem)
        let original = try JSONDecoder().decode(MusicListeningSnapshot.self, from: musicJSON(snapshotJSON(revision: 4, position: 7)))
        saved.persistCheckpoint(snapshot: original)
        await saved.flushCheckpoint()

        let restored = library(root: root)
        restored.configure(session: alice)
        let newer = try JSONDecoder().decode(MusicListeningSnapshot.self, from: musicJSON(snapshotJSON(revision: 5, position: 3)))
        restored.persistCheckpoint(snapshot: newer)
        await restored.waitForPersistentCache()
        XCTAssertEqual(restored.cachedSession?.revision, 5, "A late disk read must not replace an accepted in-memory checkpoint")
        XCTAssertEqual(restored.cachedLyrics(for: track.nativeID)?.plain, "Cached lyrics")
        XCTAssertEqual(restored.cachedLyrics(for: secondTrack.nativeID)?.plain, "Later lyrics")

        let pending = PendingMusicResponse()
        let started = expectation(description: "Lyrics refresh started")
        MusicURLProtocol.handler = { transport in
            pending.set(transport)
            started.fulfill()
        }
        let refresh = Task { try await restored.lyrics(for: track.mediaItem, retry: true) }
        await fulfillment(of: [started], timeout: 10)
        restored.configure(session: LuminaSession(serverURL: alice.serverURL, accessToken: alice.accessToken,
                                                 userID: alice.userID, username: alice.username,
                                                 serverName: alice.serverName, deviceID: "replacement-device"))
        pending.respond(["plain": "Obsolete lyrics", "cues": [], "source": "fixture"])
        do {
            _ = try await refresh.value
            XCTFail("A response from the old device binding must be discarded")
        } catch is CancellationError {}
        await restored.waitForPersistentCache()
        XCTAssertEqual(restored.cachedLyrics(for: track.nativeID)?.plain, "Cached lyrics")
        restored.configure(session: session(user: "bob"))
        await restored.waitForPersistentCache()
        XCTAssertNil(restored.cachedLyrics(for: track.nativeID))
        XCTAssertNil(restored.cachedSession)
    }

    func testLatePersistedQueueDoesNotReplaceForegroundTrackMetadata() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let alice = session()
        var cached = snapshotJSON(revision: 4, position: 7)
        cached["queue"] = [trackJSON(title: "Cached title")]
        let saved = library(root: root)
        saved.configure(session: alice)
        saved.persistCheckpoint(snapshot: try JSONDecoder().decode(MusicListeningSnapshot.self, from: musicJSON(cached)))
        await saved.flushCheckpoint()

        let restored = library(root: root)
        restored.configure(session: alice)
        MusicURLProtocol.handler = { transport in
            var live = snapshotJSON(revision: 5, position: 3)
            live["queue"] = [trackJSON(title: "Live title")]
            transport.respond(live)
        }
        _ = try await restored.loadSession()
        await restored.waitForPersistentCache()
        XCTAssertEqual(restored.cachedTrack(for: musicTrackID)?.title, "Live title", "A late persisted queue must only fill missing track metadata")
    }

    func testDownloadRequestUsesOwnOriginNativeFormatAndMediaBrowserHeaderOnly() throws {
        let library = library()
        library.configure(session: session())
        let track = try JSONDecoder().decode(MusicTrack.self, from: musicJSON(trackJSON()))
        let request = try library.downloadRequest(for: track.mediaItem)
        XCTAssertEqual(request.url?.scheme, "https")
        XCTAssertEqual(request.url?.host, "media.example.test")
        XCTAssertEqual(request.url?.port, 8765)
        XCTAssertEqual(request.url?.path, "/Lumina/Music/tracks/\(track.nativeID)/download")
        let query = URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false)?.queryItems
        XCTAssertEqual(query, [URLQueryItem(name: "format", value: "native")])
        XCTAssertTrue(request.value(forHTTPHeaderField: "Authorization")?.contains("Token=\"music-test-token-alice\"") == true)
        XCTAssertTrue(request.value(forHTTPHeaderField: "Authorization")?.contains("DeviceId=\"music-test-device\"") == true)
        XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))
        XCTAssertFalse(request.url!.absoluteString.contains("music-test-token"))
        let compatible = try library.downloadRequest(for: track.mediaItem, format: "flac")
        XCTAssertEqual(URLComponents(url: compatible.url!, resolvingAgainstBaseURL: false)?.queryItems, [URLQueryItem(name: "format", value: "flac")])
        library.configure(session: nil)
        XCTAssertThrowsError(try library.downloadRequest(for: track.mediaItem))
    }

    func testMetadataHistoryIsBoundedWithoutTruncatingTheResolvedQueue() async throws {
        let library = library()
        library.configure(session: session())
        let ids = (1...640).map { String(format: "00000000-0000-0000-0001-%012d", $0) }
        let requests = MusicRequests()
        MusicURLProtocol.handler = { @Sendable transport in
            requests.append(transport.request)
            if transport.request.httpMethod == "POST" { transport.respond(ids.map { trackJSON(id: $0) }) }
            else { transport.respond(trackJSON(id: ids[0])) }
        }
        let queue = try await library.resolve(items: [])
        XCTAssertEqual(queue.map(\.id), ids, "Cache eviction must never truncate or reorder playback's queue")
        let retained = ids.filter { library.cachedTrack(for: $0) != nil }.count
        print("LUMINA_METADATA_BENCH resolved=\(queue.count) retained=\(retained)")
        XCTAssertLessThanOrEqual(retained, 512, "Browsing new albums must not retain every earlier track for the session")
        let latest = try XCTUnwrap(queue.last)
        XCTAssertEqual(library.cachedTrack(for: latest.id), latest)
        XCTAssertEqual(library.cachedTrack(for: latest.nativeID), latest)
        XCTAssertNil(library.cachedTrack(for: ids[0]))
        XCTAssertNil(library.cachedTrack(for: queue[0].nativeID))
        let reloaded = try await library.track(for: queue[0].mediaItem)
        XCTAssertEqual(reloaded.id, ids[0], "An evicted track remains available through the member API")
        XCTAssertEqual(requests.getCount, 1)
    }

    private func library(root: URL? = nil) -> LuminaMusicLibrary {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MusicURLProtocol.self]
        return LuminaMusicLibrary(client: LuminaClient(configuration: configuration), root: root ?? FileManager.default.temporaryDirectory.appending(path: UUID().uuidString))
    }

    private func session(user: String = "alice", token: String = "music-test-token-alice") -> LuminaSession {
        LuminaSession(serverURL: URL(string: "https://media.example.test:8765")!, accessToken: token, userID: user,
                      username: user, serverName: "Lumina", deviceID: "music-test-device")
    }

    private func errorText(_ error: MusicAPIError) -> String { error.localizedDescription }
}

private let musicTrackID = "00000000-0000-0000-0000-000000000001"
private let musicTrackTwoID = "00000000-0000-0000-0000-000000000002"

private func trackJSON(id: String = musicTrackID, title: String = "Synthetic track") -> [String: Any] {
    ["id": id, "title": title, "artist": "Artist", "album_artist": "Artist", "album": "Album",
     "audio_url": "https://media.example.test/Audio/\(id)/stream?ApiKey=music-test-token-alice",
     "artwork_url": "/Items/album/Images/Primary?ApiKey=music-test-token-alice", "gain_is_manual": false, "genres": []]
}

private func playlistJSON(id: String = "playlist-one", count: Any = 2, rules: Any = NSNull()) -> [String: Any] {
    ["id": id, "name": "Morning", "shared": true, "revision": 1, "count": count, "can_edit": true, "rules": rules]
}

private func snapshotJSON(revision: Int, position: Double) -> [String: Any] {
    ["revision": revision, "queue": [trackJSON(), trackJSON(id: musicTrackTwoID), trackJSON()],
     "current_index": 2, "position_seconds": position, "repeat": "all", "shuffle": true, "active_output": ["kind": "browser"]]
}

private func musicJSON(_ value: Any) -> Data { try! JSONSerialization.data(withJSONObject: value) }

private func musicBody(_ request: URLRequest) throws -> [String: Any] {
    if let data = request.httpBody { return try JSONSerialization.jsonObject(with: data) as! [String: Any] }
    let stream = try XCTUnwrap(request.httpBodyStream)
    stream.open()
    defer { stream.close() }
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 1024)
    while true {
        let count = stream.read(&buffer, maxLength: buffer.count)
        guard count > 0 else { break }
        data.append(buffer, count: count)
    }
    return try JSONSerialization.jsonObject(with: data) as! [String: Any]
}

private final class MusicRequests: @unchecked Sendable {
    private let lock = NSLock()
    private var requests = [URLRequest]()
    func append(_ request: URLRequest) { lock.withLock { requests.append(request) } }
    var all: [URLRequest] { lock.withLock { requests } }
    var getCount: Int { lock.withLock { requests.filter { $0.httpMethod == "GET" }.count } }
}

private final class PendingMusicResponse: @unchecked Sendable {
    private let lock = NSLock()
    private var transport: MusicURLProtocol?
    func set(_ value: MusicURLProtocol) { lock.withLock { transport = value } }
    func respond(_ value: Any) { lock.withLock { transport }?.respond(value) }
}

private final class MusicURLProtocol: URLProtocol {
    nonisolated(unsafe) static var handler: ((MusicURLProtocol) -> Void)?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() { Self.handler?(self) }
    override func stopLoading() {}
    func respond(_ value: Any, status: Int = 200) {
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: musicJSON(value))
        client?.urlProtocolDidFinishLoading(self)
    }
}
