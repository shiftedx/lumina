#if os(iOS)
import LuminaCore
import SwiftUI

enum NativeIntelligentMusicMixKind: String, CaseIterable, Identifiable {
    case similar
    case flow
    case suggestions

    var id: String { rawValue }

    var title: String {
        switch self {
        case .similar: "Similar tracks"
        case .flow: "Smooth flow"
        case .suggestions: "Suggestions"
        }
    }

    var subtitle: String {
        switch self {
        case .similar: "A fresh order shaped by the track you chose."
        case .flow: "A temporary order that moves naturally through this playlist."
        case .suggestions: "New tracks that are not already in this playlist."
        }
    }

    var loadingTitle: String {
        switch self {
        case .similar: "Finding similar tracks…"
        case .flow: "Shaping a smooth flow…"
        case .suggestions: "Finding suggestions…"
        }
    }

    var emptyMessage: String {
        switch self {
        case .similar: "No similar tracks are available for this track yet."
        case .flow: "This playlist does not have enough music for a smooth flow yet."
        case .suggestions: "There are no new suggestions for this playlist right now."
        }
    }

    var primaryActionTitle: String {
        switch self {
        case .similar: "Play similar tracks"
        case .flow: "Start smooth order"
        case .suggestions: "Play suggestions"
        }
    }
}

struct NativeIntelligentMusicMixView: View {
    let store: LuminaStore
    let kind: NativeIntelligentMusicMixKind
    let seedID: String
    let seedName: String
    var playlist: MusicPlaylist? = nil
    var existingTrackIDs: [String] = []
    var onSaved: () -> Void = {}

    @Environment(NativeAudioSession.self) private var audioSession
    @State private var tracks: [MusicTrack] = []
    @State private var loading = true
    @State private var working = false
    @State private var loadError: String?
    @State private var actionError: String?
    @State private var notice: String?
    @State private var suggestionsAdded = false
    @State private var playback: PlaybackModel?

    private var canAddSuggestions: Bool {
        kind == .suggestions
            && playlist?.canEdit == true
            && playlist?.rules == nil
            && playlist?.count == existingTrackIDs.count
            && !tracks.isEmpty
            && !suggestionsAdded
    }

    var body: some View {
        NativeMusicList {
            Section {
                if loading {
                    ProgressView(kind.loadingTitle)
                        .accessibilityIdentifier("nativeIntelligentMixLoading")
                } else if let loadError {
                    VStack(alignment: .leading, spacing: 12) {
                        Label {
                            Text(loadError)
                        } icon: {
                            LuminaIcon(glyph: .warning, size: 20)
                        }
                        .accessibilityIdentifier("nativeIntelligentMixError")
                        Button("Try again", glyph: .sync) { Task { await load() } }
                    }
                } else if tracks.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        Label {
                            Text(kind.emptyMessage)
                        } icon: {
                            LuminaIcon(glyph: .music, variant: .solid, size: 20)
                        }
                        Button("Refresh mix", glyph: .sync) { Task { await load() } }
                    }
                    .accessibilityIdentifier("nativeIntelligentMixEmpty")
                } else {
                    Text("\(tracks.count) tracks in this order")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    if let actionError {
                        Label(actionError, glyph: .warning)
                            .accessibilityIdentifier("nativeIntelligentMixActionError")
                    }
                    actionButtons
                }
                if let notice {
                    Label(notice, glyph: .check)
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("nativeIntelligentMixNotice")
                }
            } header: {
                VStack(alignment: .leading, spacing: 5) {
                    Text(seedName)
                        .accessibilityIdentifier("nativeIntelligentMixSeed")
                    Text(kind.subtitle)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    if kind == .flow {
                        Text("Your saved playlist will not be changed.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }

            if !tracks.isEmpty {
                Section("Generated order") {
                    ForEach(tracks) { track in
                        Button {
                            startPlayback(at: tracks.firstIndex(of: track) ?? 0)
                        } label: {
                            NativeMusicTrackLabel(item: track.mediaItem, store: store)
                        }
                        .buttonStyle(.plain)
                        .disabled(working)
                        .accessibilityIdentifier("nativeIntelligentMixTrack-\(track.id)")
                    }
                }
            }
        }
        .navigationTitle(kind.title)
        .accessibilityIdentifier("nativeIntelligentMixScreen")
        .standardPhonePushedChrome(store: store)
        .nativeAudioPlayer(playback: $playback, store: store)
        .task(id: "\(kind.rawValue):\(seedID)") { await load() }
    }

    @ViewBuilder
    private var actionButtons: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button(kind.primaryActionTitle, glyph: .play, variant: .solid) {
                startPlayback()
            }
            .disabled(working || tracks.isEmpty)
            .accessibilityIdentifier("nativeIntelligentMixPrimaryAction")

            if kind == .suggestions {
                if canAddSuggestions {
                    Button("Add all \(tracks.count) suggestions to playlist", glyph: .playlist) {
                        addSuggestions()
                    }
                    .disabled(working)
                    .accessibilityIdentifier("nativeIntelligentMixAddSuggestions")
                } else if playlist?.rules != nil {
                    Text("Smart playlists update automatically and cannot accept manual suggestions.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                } else if playlist?.canEdit == false {
                    Text("This playlist is read only, so suggestions cannot be added here.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            Button("Refresh mix", glyph: .sync) { Task { await load() } }
                .disabled(working)
                .accessibilityIdentifier("nativeIntelligentMixRefresh")
        }
    }

    private func load() async {
        loading = true
        loadError = nil
        actionError = nil
        notice = nil
        do {
            // The server excludes the saved playlist in the same request that ranks candidates.
            let value = try await store.music.generatedMix(kind: kind.rawValue, seedID: seedID)
            guard !Task.isCancelled else { return }
            tracks = value
        } catch {
            guard !Task.isCancelled else { return }
            tracks = []
            loadError = error.localizedDescription
        }
        if !Task.isCancelled { loading = false }
    }

    private func startPlayback(at index: Int = 0) {
        guard tracks.indices.contains(index), !working else { return }
        working = true
        actionError = nil
        Task {
            defer { working = false }
            do {
                playback = try await audioSession.play(tracks: tracks, index: index, store: store, shuffle: false)
            } catch {
                actionError = error.localizedDescription
            }
        }
    }

    private func addSuggestions() {
        guard let playlist, canAddSuggestions, !working else { return }
        // Keep the saved playlist's exact occurrence order, including intentional duplicates.
        let existing = existingTrackIDs
        var savedIDs = Set(existing)
        let additions = tracks.compactMap { savedIDs.insert($0.id).inserted ? $0.id : nil }
        guard !additions.isEmpty else {
            notice = "There are no new tracks to add."
            return
        }

        working = true
        actionError = nil
        notice = nil
        Task {
            defer { working = false }
            do {
                _ = try await store.music.savePlaylist(
                    id: playlist.id,
                    name: playlist.name,
                    shared: playlist.shared,
                    itemIDs: existing + additions,
                    rules: nil,
                    revision: playlist.revision
                )
                suggestionsAdded = true
                notice = "Added \(additions.count) \(additions.count == 1 ? "track" : "tracks") to \(playlist.name)."
                onSaved()
            } catch {
                actionError = error.localizedDescription
            }
        }
    }
}
#endif
