import Foundation

extension LuminaStore {
    /// A bounded, independent sample that leaves the current Library wall intact.
    public func loadStandbyArtwork() async throws -> [MediaItem] {
        guard let active = session else { throw LuminaError.notSignedIn }
        do {
            try Task.checkCancellation()
            let page = try await client.items(origin: active.serverURL, token: active.accessToken,
                deviceID: active.deviceID, search: "", start: 0, types: "Movie,Series", sort: .recentlyAdded, limit: 50)
            try Task.checkCancellation()
            guard isCurrent(active) else { throw LuminaError.notSignedIn }
            return page.items.filter {
                ["Movie", "Series"].contains($0.type) && (backdropURL(for: $0) != nil || imageURL(for: $0) != nil)
            }
        } catch {
            if isCurrent(active), let failure = error as? LuminaError,
               failure == .http(401) || failure == .http(403) { clearSession() }
            throw error
        }
    }

    /// Actor-scoped catalog reads keep the current Library wall and its navigation state intact.
    public func titles(featuring person: MediaPerson) async throws -> [MediaItem] {
        guard let active = session else { throw LuminaError.notSignedIn }
        var result: [MediaItem] = []
        var start = 0
        do {
            while true {
                try Task.checkCancellation()
                let page = try await client.items(origin: active.serverURL, token: active.accessToken,
                    deviceID: active.deviceID, search: "", start: start, types: "Movie,Series", person: person)
                guard isCurrent(active) else { throw LuminaError.notSignedIn }
                result.append(contentsOf: page.items)
                start += page.items.count
                if page.items.isEmpty || start >= page.total { return result }
            }
        } catch {
            if isCurrent(active), let failure = error as? LuminaError,
               failure == .http(401) || failure == .http(403) { clearSession() }
            throw error
        }
    }

    /// Searches without replacing the current Library wall, filters, or alphabet anchors.
    public func searchHome(query: String) async throws -> [MediaItem] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        guard let active = session else { throw LuminaError.notSignedIn }
        do {
            // Mixed type requests use ranked video search. The music endpoint
            // lists tracks only when Audio is the sole requested type.
            @Sendable func search(_ types: String) async throws -> [MediaItem] {
                try await client.items(origin: active.serverURL, token: active.accessToken,
                    deviceID: active.deviceID, search: trimmed, start: 0, types: types).items
            }
            async let videos = search("Movie,Series,Episode")
            async let collections = search("MusicAlbum,MusicArtist")
            async let tracks = search("Audio")
            let items = try await videos + collections + tracks
            try Task.checkCancellation()
            guard isCurrent(active) else { throw LuminaError.notSignedIn }
            // Keep server order within each group, with exact titles ahead of related hits.
            let exact = items.filter { $0.name.localizedCaseInsensitiveCompare(trimmed) == .orderedSame }
            let related = items.filter { $0.name.localizedCaseInsensitiveCompare(trimmed) != .orderedSame }
            return Array((exact + related).prefix(50))
        } catch {
            if isCurrent(active), let failure = error as? LuminaError,
               failure == .http(401) || failure == .http(403) {
                clearSession()
            }
            throw error
        }
    }
}
