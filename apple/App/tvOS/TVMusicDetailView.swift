import LuminaCore
import SwiftUI

/// A music-first detail surface that leaves the shared listening session running while people browse.
@MainActor
struct TVMusicDetailView: View {
    let item: MediaItem
    let store: LuminaStore
    let onOpen: (MediaItem) -> Void

    @Environment(NativeAudioSession.self) private var audioSession
    @State private var fileQuality: MusicCollectionFileQuality?
    @State private var currentItem: MediaItem
    @State private var album: MediaItem?
    @State private var artist: MediaItem?
    @State private var albumTracks = [MediaItem]()
    @State private var artistAlbums = [MediaItem]()
    @State private var selectedTrackID: String?
    @State private var loading = true
    @State private var preparing = false
    @State private var errorMessage: String?
    @State private var mixSeed: NativeMixSeed?
    @State private var mixPlayback: PlaybackModel?
    @State private var mixOrigin: FocusTarget?
    @State private var replacement: (() -> Void)?
    @State private var returnFocus: FocusTarget?
    @FocusState private var focusedControl: FocusTarget?

    private enum FocusTarget: Hashable {
        case play
        case shuffle
        case mix
        case next
        case album
        case artistAlbum(String)
        case artist
        case track(String)
    }

    init(item: MediaItem, store: LuminaStore, onOpen: @escaping (MediaItem) -> Void) {
        self.item = item
        self.store = store
        self.onOpen = onOpen
        _currentItem = State(initialValue: item)
    }

    var body: some View {
        TVHeroScrollView {
            Group {
                if loading {
                    ProgressView("Loading music…")
                        .frame(maxWidth: .infinity, minHeight: 520)
                } else if currentItem.type == "MusicArtist" {
                    artistDetail
                } else {
                    albumOrTrackDetail
                }
            }
            .padding(.horizontal, 80)
            .padding(.top, 54)
            .padding(.bottom, 120)
        }
        .modifier(AlbumArtworkBackground(url: store.imageURL(for: artworkItem, maxWidth: 760),
                                         enabled: currentItem.type != "MusicArtist"))
        .foregroundStyle(LuminaTheme.ink)
        .accessibilityIdentifier(currentItem.isAudio ? "detailScreen" : "musicCollectionScreen")
        .task(id: item.id) {
            // A pop restarts the task. Keep the originating button mounted
            // instead of replacing it with the loading view.
            if let returnFocus, currentItem.id == item.id {
                self.returnFocus = nil
                focusedControl = returnFocus
            } else {
                await load()
            }
        }
        .alert("Replace your queue?", isPresented: Binding(get: { replacement != nil }, set: { if !$0 { replacement = nil } }), presenting: replacement) { action in
            Button("Replace queue", role: .destructive) { action() }
            Button("Cancel", role: .cancel) {}
        } message: { _ in Text("Playing this album will discard queue edits.") }
        .onPlayPauseCommand { handlePlayPause() }
        .sheet(item: $mixSeed, onDismiss: { focusedControl = mixOrigin }) { seed in
            NativeContextualMixView(store: store, audio: audioSession, seed: seed) { mixPlayback = $0 }
        }
        .nativeAudioPlayer(playback: $mixPlayback, store: store)
    }

    private var albumOrTrackDetail: some View {
        HStack(alignment: .top, spacing: 72) {
            VStack(alignment: .leading, spacing: 24) {
                TVArtwork(item: artworkItem, store: store, aspect: 1)
                    .frame(width: 420, height: 420)

                VStack(alignment: .leading, spacing: 10) {
                    Text(currentItem.isAudio ? currentItem.name : (album?.name ?? currentItem.name))
                        .font(TVTypography.pageTitle)
                        .lineLimit(3)
                        .minimumScaleFactor(0.72)
                        .fixedSize(horizontal: false, vertical: true)
                    if let artistName, !artistName.isEmpty {
                        Text(artistName)
                            .font(TVTypography.body)
                            .foregroundStyle(LuminaTheme.muted)
                            .lineLimit(2)
                    }
                    if let albumName = album?.name, currentItem.isAudio, albumName != currentItem.name {
                        Text(albumName)
                            .font(TVTypography.metadata)
                            .foregroundStyle(LuminaTheme.muted)
                            .lineLimit(2)
                    }
                }

                actionRow
                    .focusedValue(\.tvHeroRegion, true)
                pivotActions
                if let errorMessage = displayedError {
                    Label(errorMessage, glyph: .warning, variant: .solid, size: 24)
                        .font(TVTypography.metadata)
                        .foregroundStyle(LuminaTheme.accentInk)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("musicDetailError")
                }
            }
            .frame(width: 440, alignment: .leading)
            .focusSection()

            trackListing
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var artistDetail: some View {
        HStack(alignment: .top, spacing: 72) {
            VStack(alignment: .leading, spacing: 24) {
                TVArtwork(item: currentItem, store: store, aspect: 1)
                    .frame(width: 420, height: 420)
                Text(currentItem.name)
                    .font(TVTypography.pageTitle)
                    .lineLimit(3)
                    .minimumScaleFactor(0.72)
                    .fixedSize(horizontal: false, vertical: true)
                if albumCount > 0 {
                    Text(albumCount == 1 ? "1 album" : "\(albumCount) albums")
                        .font(TVTypography.metadata)
                        .foregroundStyle(LuminaTheme.muted)
                }
                if store.music.homeCapability == .available && !store.isOffline {
                    instantMixButton(for: currentItem, kind: .artist, focus: .mix)
                }
                if let errorMessage = displayedError {
                    Label(errorMessage, glyph: .warning, variant: .solid, size: 24)
                        .font(TVTypography.metadata)
                        .foregroundStyle(LuminaTheme.accentInk)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("musicDetailError")
                }
            }
            .frame(width: 440, alignment: .leading)
            .focusSection()

            VStack(alignment: .leading, spacing: 28) {
                HStack(alignment: .firstTextBaseline) {
                    Text("Albums")
                        .font(TVTypography.sectionTitle)
                        .accessibilityAddTraits(.isHeader)
                    Spacer()
                    if !artistAlbums.isEmpty {
                        Text("\(artistAlbums.count)")
                            .font(TVTypography.metadata)
                            .foregroundStyle(LuminaTheme.muted)
                    }
                }
                if artistAlbums.isEmpty {
                    emptyMusicContent(title: "No albums available", message: "This artist has no albums available right now.")
                } else {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 220, maximum: 260), spacing: 32, alignment: .top)], spacing: 42) {
                        ForEach(artistAlbums) { album in
                            TVMusicAlbumCard(item: album, store: store, quality: fileQuality?.albums[album.id]) {
                                returnFocus = .artistAlbum(album.id)
                                onOpen(album)
                            }
                            .focused($focusedControl, equals: .artistAlbum(album.id))
                                .accessibilityIdentifier("musicItem-\(album.id)")
                        }
                    }
                    .focusSection()
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var actionRow: some View {
        VStack(alignment: .leading, spacing: 16) {
            Button {
                playSelectedTrack()
            } label: {
                Label(
                    preparing ? "Preparing…" : primaryButtonLabel,
                    glyph: primaryButtonGlyph,
                    variant: .solid,
                    size: 28
                )
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(LuminaQuietActionStyle(primary: true))
            .disabled(preparing || albumTracks.isEmpty)
            .accessibilityIdentifier(currentItem.isAudio ? "playButton" : "musicPlayButton")
            .accessibilityValue(primaryButtonLabel)
            .focused($focusedControl, equals: .play)
            .defaultFocus($focusedControl, .play)

            if currentItem.type == "MusicAlbum" && !store.isOffline {
                Button("Play next") {
                    guard let owner = store.music.sessionIdentity else { return }
                    preparing = true
                    Task {
                        defer { preparing = false }
                        do {
                            try await audioSession.playAlbumNext(albumTracks, store: store, owner: owner)
                            errorMessage = nil
                        } catch { errorMessage = "Could not queue this album. Check your queue and connection." }
                    }
                }
                .buttonStyle(LuminaQuietActionStyle())
                .disabled(preparing || albumTracks.isEmpty || !audioSession.canEditMixQueue)
                .focused($focusedControl, equals: .next)
                .accessibilityIdentifier("musicPlayNextButton")
            }

            if store.music.homeCapability == .available && !store.isOffline {
                instantMixButton(for: currentItem, kind: currentItem.isAudio ? .track : .album, focus: .mix)
            }

            if albumTracks.count > 1 {
                Button {
                    play(at: 0, shuffle: true)
                } label: {
                    Label("Shuffle", glyph: .shuffle, size: 24)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .buttonStyle(LuminaQuietActionStyle())
                .disabled(preparing)
                .accessibilityIdentifier("musicShuffleButton")
                .focused($focusedControl, equals: .shuffle)
            }
        }
        .focusSection()
    }

    @ViewBuilder private var pivotActions: some View {
        if album != nil || artist != nil {
            VStack(alignment: .leading, spacing: 16) {
                if let album, currentItem.isAudio {
                    Button { returnFocus = .album; onOpen(album) } label: {
                        Label("Album", glyph: .album, size: 24).frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(LuminaQuietActionStyle())
                    .accessibilityIdentifier("musicAlbumButton")
                    .focused($focusedControl, equals: .album)
                }
                if let artist {
                    Button { returnFocus = .artist; onOpen(artist) } label: {
                        Label("Artist", glyph: .artist, size: 24).frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(LuminaQuietActionStyle())
                    .accessibilityIdentifier("musicArtistButton")
                    .focused($focusedControl, equals: .artist)
                }
            }
            .focusSection()
        }
    }

    private var trackListing: some View {
        VStack(alignment: .leading, spacing: 20) {
            HStack(alignment: .firstTextBaseline) {
                Text(album?.name ?? "Track listing")
                    .font(TVTypography.sectionTitle)
                    .lineLimit(2)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                if !albumTracks.isEmpty {
                    Text(albumTracks.count == 1 ? "1 track" : "\(albumTracks.count) tracks")
                        .font(TVTypography.metadata)
                        .foregroundStyle(LuminaTheme.muted)
                }
            }

            if let quality = fileQuality?.album {
                NativeAlbumFileQuality(quality: quality)
            }
            if albumTracks.isEmpty {
                emptyMusicContent(title: "No tracks available", message: "Try refreshing this album.")
            } else {
                LazyVStack(spacing: 6) {
                    ForEach(albumTracks) { track in
                        HStack(spacing: 12) {
                            Button {
                                play(trackID: track.id)
                            } label: {
                                TVMusicTrackRow(
                                    track: track,
                                    isCurrent: isCurrentTrack(track),
                                    duration: formattedDuration(track.durationSeconds),
                                    quality: fileQuality?.tracks[track.id]
                                )
                            }
                            .buttonStyle(LuminaQuietActionStyle(selected: isCurrentTrack(track)))
                            .focused($focusedControl, equals: .track(track.id))
                            .accessibilityLabel([trackAccessibilityLabel(track), fileQuality?.tracks[track.id]?.summary ?? ""].filter { !$0.isEmpty }.joined(separator: ", "))
                            .accessibilityValue(isCurrentTrack(track) ? (audioSession.playback?.isPlaying == true ? "Playing" : "Paused") : "")
                            .accessibilityIdentifier("musicItem-\(track.id)")
                            .contextMenu {
                                if store.music.homeCapability == .available && !store.isOffline {
                                    Button("Track Radio") {
                                        mixOrigin = .track(track.id)
                                        mixSeed = NativeMixSeed(kind: .track, itemID: track.id, name: track.name)
                                    }
                                    .accessibilityIdentifier("tvTrackRadio-\(track.id)")
                                }
                            }
                        }
                    }
                }
                .focusSection()
            }
        }
    }

    private func instantMixButton(for item: MediaItem, kind: MusicMixSeedKind, focus: FocusTarget) -> some View {
        Button(kind == .track ? "Track Radio" : "Instant Mix") {
            mixOrigin = focus
            mixSeed = NativeMixSeed(kind: kind, itemID: item.id, name: item.name)
        }
        .buttonStyle(LuminaQuietActionStyle())
        .focused($focusedControl, equals: focus)
        .accessibilityLabel("\(kind == .track ? "Track Radio" : "Instant Mix") from \(item.name)")
        .accessibilityIdentifier(focus == .mix ? "tvInstantMix-current" : "tvTrackRadio-\(item.id)")
    }

    private var artworkItem: MediaItem { album ?? currentItem }
    private var albumCount: Int { currentItem.childCount ?? artistAlbums.count }
    private var artistName: String? { currentItem.artists?.joined(separator: ", ") ?? currentItem.albumArtist ?? artist?.name }
    private var playLabel: String { currentItem.isAudio ? "Play song" : "Play album" }
    private var controlsCurrentAlbum: Bool {
        sharesActiveAlbumQueue && audioSession.playback != nil && audioSession.playback?.errorMessage == nil
    }
    private var displayedError: String? {
        errorMessage ?? (sharesActiveAlbumQueue ? audioSession.playback?.errorMessage : nil)
    }
    private var primaryButtonLabel: String {
        guard controlsCurrentAlbum else { return playLabel }
        return audioSession.playback?.isPlaying == true ? "Pause" : "Resume"
    }
    private var primaryButtonGlyph: LuminaGlyph {
        guard !preparing else { return .play }
        return controlsCurrentAlbum && audioSession.playback?.isPlaying == true ? .pause : .play
    }

    private func emptyMusicContent(title: String, message: String) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title).font(TVTypography.action)
            Text(message).font(TVTypography.metadata).foregroundStyle(LuminaTheme.muted)
            Button("Try again", glyph: .sync, action: { Task { await load() } })
                .buttonStyle(LuminaQuietActionStyle())
        }
        .frame(maxWidth: .infinity, minHeight: 240, alignment: .leading)
        .focusSection()
    }

    private func load() async {
        loading = true
        preparing = false
        errorMessage = nil
        album = nil
        artist = nil
        albumTracks = []
        artistAlbums = []
        selectedTrackID = nil
        fileQuality = nil
        defer { loading = false }

        do {
            let loaded = try await store.loadItem(item, useCache: true)
            guard !Task.isCancelled else { return }
            currentItem = loaded

            switch loaded.type {
            case "MusicArtist":
                artistAlbums = try await store.musicChildren(of: loaded)
            case "MusicAlbum":
                album = loaded
                albumTracks = try await store.musicChildren(of: loaded)
                guard !Task.isCancelled else { return }
                loading = false
                if !NativeNowPlayingBar.holdsFocus && !albumTracks.isEmpty { focusedControl = .play }
                await resolveArtist(for: albumTracks.first)
            case "Audio":
                // A track remains playable even if its optional album/artist pivots cannot load.
                selectedTrackID = loaded.id
                albumTracks = [loaded]
                guard let track = try? await store.music.track(for: loaded), !Task.isCancelled else { return }
                if let albumID = track.albumID,
                   let resolvedAlbum = try? await store.musicCollection(id: albumID, expectedType: "MusicAlbum"),
                   !Task.isCancelled {
                    album = resolvedAlbum
                    if let resolvedTracks = try? await store.musicChildren(of: resolvedAlbum),
                       !Task.isCancelled, !resolvedTracks.isEmpty {
                        albumTracks = resolvedTracks
                    }
                }
                if let artistID = track.artistID {
                    artist = try? await store.musicCollection(id: artistID, expectedType: "MusicArtist")
                    guard !Task.isCancelled else { return }
                }
            default:
                errorMessage = "This music item is unavailable."
            }
            guard !Task.isCancelled else { return }
            loading = false
            if !NativeNowPlayingBar.holdsFocus, let selectedTrackID { focusedControl = .track(selectedTrackID) }
            let collectionID = album?.id ?? (currentItem.type == "MusicArtist" ? currentItem.id : nil)
            if let collectionID {
                let facts = try? await store.music.fileQuality(for: collectionID)
                guard !Task.isCancelled else { return }
                fileQuality = facts
            }
        } catch is CancellationError {
            return
        } catch {
            errorMessage = "This music collection could not load. Check your connection and try again."
        }
    }

    private func resolveArtist(for track: MediaItem?) async {
        guard let track else { return }
        guard let metadata = try? await store.music.track(for: track), let artistID = metadata.artistID,
              !Task.isCancelled else { return }
        artist = try? await store.musicCollection(id: artistID, expectedType: "MusicArtist")
        guard !Task.isCancelled else { return }
    }

    private func handlePlayPause() {
        if audioSession.playback != nil {
            Task { await audioSession.toggle() }
        } else {
            playSelectedTrack()
        }
    }

    private func playSelectedTrack() {
        guard !albumTracks.isEmpty else { return }
        if controlsCurrentAlbum {
            Task { await audioSession.toggle() }
            return
        }
        let index = selectedTrackID.flatMap { id in albumTracks.firstIndex { $0.id == id } } ?? 0
        play(at: index, shuffle: false)
    }

    private func play(trackID: String) {
        guard let index = albumTracks.firstIndex(where: { $0.id == trackID }) else { return }
        play(at: index, shuffle: false)
    }

    private func play(at index: Int, shuffle: Bool) {
        guard albumTracks.indices.contains(index), !preparing else { return }
        // Queue metadata can survive a failed restore without an active player.
        if !shuffle, controlsCurrentAlbum {
            selectedTrackID = albumTracks[index].id
            Task { await audioSession.select(index) }
            return
        }

        let sameOrder = !shuffle && sharesActiveAlbumQueue
            && audioSession.snapshot.entries.allSatisfy { $0.kind == "track" && $0.provenance == nil }
        if !sameOrder && (!audioSession.tracks.isEmpty || !audioSession.snapshot.entries.isEmpty) {
            replacement = { startAlbum(at: index, shuffle: shuffle) }
        } else {
            startAlbum(at: index, shuffle: shuffle)
        }
    }

    private func startAlbum(at index: Int, shuffle: Bool) {
        guard albumTracks.indices.contains(index) else { return }
        selectedTrackID = albumTracks[index].id
        preparing = true
        errorMessage = nil
        Task {
            defer { preparing = false }
            do {
                let tracks = try await store.music.resolve(items: albumTracks)
                guard !Task.isCancelled, tracks.indices.contains(index) else { return }
                _ = try await audioSession.play(tracks: tracks, index: index, store: store, shuffle: shuffle)
            } catch is CancellationError {
                return
            } catch {
                errorMessage = "This album could not start. Check the connection and try again."
            }
        }
    }

    private var sharesActiveAlbumQueue: Bool {
        guard audioSession.tracks.count == albumTracks.count, !albumTracks.isEmpty else { return false }
        return zip(audioSession.tracks, albumTracks).allSatisfy { existing, displayed in
            existing.mediaItem.id == displayed.id
        }
    }

    private func isCurrentTrack(_ track: MediaItem) -> Bool {
        audioSession.playback?.request.item.id == track.id
    }

    private func trackAccessibilityLabel(_ track: MediaItem) -> String {
        let number = track.indexNumber.map { "Track \($0), " } ?? ""
        return number + track.name + (track.durationSeconds > 0 ? ", \(formattedDuration(track.durationSeconds))" : "")
    }

    private func formattedDuration(_ seconds: Double) -> String {
        let value = max(0, Int(seconds.rounded()))
        return value >= 3600
            ? String(format: "%d:%02d:%02d", value / 3600, value / 60 % 60, value % 60)
            : String(format: "%d:%02d", value / 60, value % 60)
    }
}

private struct TVMusicTrackRow: View {
    let track: MediaItem
    let isCurrent: Bool
    let duration: String
    let quality: MusicFileQuality?
    @Environment(\.isFocused) private var isFocused

    var body: some View {
        HStack(spacing: 20) {
            Text(track.indexNumber.map(String.init) ?? "–")
                .font(TVTypography.metadata.monospacedDigit())
                .monospacedDigit()
                .foregroundStyle(isFocused ? Color.black.opacity(0.7) : isCurrent ? LuminaTheme.accentInk : LuminaTheme.muted)
                .frame(width: 48, alignment: .trailing)
            VStack(alignment: .leading, spacing: 4) {
                Text(track.name)
                    .font(TVTypography.cardTitle.weight(isCurrent ? .semibold : .medium))
                    .lineLimit(1)
                if let subtitle = track.displaySubtitle.nilIfEmpty {
                    Text(subtitle)
                        .font(TVTypography.metadata)
                        .foregroundStyle(isFocused ? Color.black.opacity(0.7) : LuminaTheme.muted)
                        .lineLimit(1)
                }
                if let quality {
                    NativeTrackFileQuality(quality: quality)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if isCurrent {
                LuminaIcon(glyph: .volumeHigh, variant: .solid, size: 24)
                    .foregroundStyle(isFocused ? Color.black : LuminaTheme.accentInk)
                    .accessibilityHidden(true)
            }
            Text(duration)
                .font(TVTypography.metadata.monospacedDigit())
                .foregroundStyle(isFocused ? Color.black.opacity(0.7) : LuminaTheme.muted)
                .frame(width: 80, alignment: .trailing)
        }
        .frame(maxWidth: .infinity, minHeight: 72, alignment: .leading)
    }
}

private struct TVMusicAlbumCard: View {
    let item: MediaItem
    let store: LuminaStore
    let quality: MusicAlbumFileQuality?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 12) {
                TVArtwork(item: item, store: store, aspect: 1)
                Text(item.name)
                    .font(TVTypography.cardTitle)
                    .lineLimit(2)
                Text(item.albumArtist ?? item.displaySubtitle)
                    .font(TVTypography.metadata)
                    .foregroundStyle(LuminaTheme.muted)
                    .lineLimit(1)
                if let quality { NativeAlbumFileQualityCaption(quality: quality) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(.rect)
        }
        .buttonStyle(TVArtworkButtonStyle(aspect: 1))
        .accessibilityLabel("Open album \(item.name)")
        .accessibilityValue(quality?.accessibilitySummary ?? "")
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
