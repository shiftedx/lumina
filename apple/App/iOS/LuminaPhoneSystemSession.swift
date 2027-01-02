import Foundation
import Observation
import LuminaCore

/// The phone-level owner used by system surfaces such as App Intents and CarPlay.
///
/// The SwiftUI root binds its existing store here at launch. When a system surface
/// starts the process on its own, the coordinator creates the same kind of store and
/// restores only the retained session; it never starts a pairing or account flow.
@MainActor @Observable
final class LuminaPhoneSystemSession {
    static let shared = LuminaPhoneSystemSession()

    var openMusicLibrary = false
    func requestMusicLibrary() async throws {
        _ = try await requireExistingSession()
        openMusicLibrary = true
    }

    private(set) var store: LuminaStore?
    let audioSession = NativeAudioSession()

    private var restoreTask: Task<Void, Never>?

    private init() {}

    func configure(store: LuminaStore) {
        if self.store !== store {
            self.store = store
            restoreTask = nil
        }
    }

    func restoreExistingSession() async {
        let store = store ?? makeUnboundStore()
        guard store.session == nil else { return }
        if let restoreTask {
            await restoreTask.value
            return
        }

        let task = Task { @MainActor in
            await store.restore()
        }
        restoreTask = task
        await task.value
        restoreTask = nil
    }

    func requireExistingSession() async throws -> LuminaStore {
        await restoreExistingSession()
        guard let store, store.session != nil else {
            throw LuminaSystemIntegrationError.notSignedIn
        }
        return store
    }

    func browse(kind: MusicBrowseKind) async throws -> [MediaItem] {
        let store = try await requireExistingSession()
        guard !store.isOffline else { throw LuminaSystemIntegrationError.offline }
        await store.loadAudio(kind: kind)
        guard store.errorMessage == nil else { throw LuminaSystemIntegrationError.musicUnavailable }
        return store.audioItems
    }

    func tracks(for item: MediaItem) async throws -> [MusicTrack] {
        let store = try await requireExistingSession()
        guard !store.isOffline else { throw LuminaSystemIntegrationError.offline }
        return try await store.music.resolve(items: [item])
    }

    @discardableResult
    func play(item: MediaItem) async throws -> MusicTrack {
        let store = try await requireExistingSession()
        guard !store.isOffline else { throw LuminaSystemIntegrationError.offline }
        let tracks = try await store.music.resolve(items: [item])
        guard !tracks.isEmpty else { throw LuminaSystemIntegrationError.noMusicFound }
        let selectedID = item.id.replacingOccurrences(of: "-", with: "").lowercased()
        let index = tracks.firstIndex { $0.nativeID == selectedID } ?? 0
        _ = try await audioSession.play(tracks: tracks, index: index, store: store)
        return tracks[index]
    }

    @discardableResult
    func play(search rawSearch: String) async throws -> MusicTrack {
        let search = rawSearch.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !search.isEmpty else { throw LuminaSystemIntegrationError.emptySearch }

        let store = try await requireExistingSession()
        guard !store.isOffline else { throw LuminaSystemIntegrationError.offline }
        await store.loadAudio(kind: .tracks, search: search)
        guard store.errorMessage == nil else { throw LuminaSystemIntegrationError.musicUnavailable }
        guard let item = store.audioItems.first(where: \.isAudio) else {
            throw LuminaSystemIntegrationError.noMusicFound
        }
        return try await play(item: item)
    }

    private func makeUnboundStore() -> LuminaStore {
        let store = LuminaStore()
        self.store = store
        return store
    }
}

enum LuminaSystemIntegrationError: LocalizedError, Equatable {
    case notSignedIn
    case offline
    case emptySearch
    case noMusicFound
    case musicUnavailable

    var errorDescription: String? {
        switch self {
        case .notSignedIn:
            "Open Lumina on your iPhone and sign in before using music shortcuts."
        case .offline:
            "Music browsing needs the connected Lumina server."
        case .emptySearch:
            "Tell Lumina which music to play."
        case .noMusicFound:
            "Lumina could not find playable music for that request."
        case .musicUnavailable:
            "Lumina could not load music from the connected server."
        }
    }
}
