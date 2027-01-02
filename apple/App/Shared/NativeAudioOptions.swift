import LuminaCore
import SwiftUI

struct NativeAudioOptions: View {
    @Bindable var session: NativeAudioSession
    let playback: PlaybackModel
    var focusLyricsRequest: Int? = nil
    var showsLyrics: Bool = true
    @State private var radio: NativeMixSeed?
    @State private var equalizerPresented = false
    @State private var ordering = false
    @State private var orderMessage: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if session.conflict != nil {
                VStack(alignment: .leading, spacing: 12) {
                    Text("Your saved queue differs from the server. Choose which queue to keep.")
                    HStack {
                        Button("Use server") { Task { await session.useServerSession() } }
                            .disabled(session.isRemoteOutput)
                            .accessibilityIdentifier("audioUseServerButton")
                        Button("Keep this device") { Task { await session.keepDeviceSession() } }
                            .disabled(session.isRemoteOutput)
                            .accessibilityIdentifier("audioKeepDeviceButton")
                    }
                    #if !os(tvOS)
                    .buttonStyle(.bordered)
                    #endif
                }
                .padding(.vertical, 20)
            }
            if showsLyrics {
                NativeAudioDisclosure("Lyrics", identifier: "audioLyrics",
                                      focusRequest: focusLyricsRequest) {
                    NativeAudioLyrics(session: session, playback: playback)
                }
            }
            NativeAudioDisclosure("Listening options", identifier: "audioListeningOptions") {
                VStack(alignment: .leading, spacing: 16) {
                    if playback.store.music.homeCapability == .available && !playback.store.isOffline {
                        Button("Track Radio") {
                            radio = NativeMixSeed(kind: .track, itemID: playback.request.item.id, name: playback.request.item.name)
                        }
                        .accessibilityIdentifier("nativeNowPlayingTrackRadio")
                        Toggle("Continue with recommendations", isOn: $session.continuationEnabled)
                            .accessibilityIdentifier("nativeMusicContinuation")
                    }
                    Text(hasRemoteOutput ? "Remote output" : session.playbackMode == .progressive ? "Progressive source audio" : session.playbackMode == .decoded ? "Gapless buffer · 48 kHz" : "Streaming source audio")
                        .font(.caption).foregroundStyle(.secondary)
                    Text(sourceFormat ?? "Source format information is unavailable.")
                        .font(.caption).foregroundStyle(.secondary)
                        .accessibilityIdentifier("audioSourceFormat")
                    Toggle("Normalize loudness", isOn: $session.normalization)
                        .tint(LuminaTheme.brand)
                        .accessibilityIdentifier("audioNormalizeToggle")
                        .disabled(hasRemoteOutput || session.playbackMode == .streaming || !hasLoudnessMetadata)
                    if !hasLoudnessMetadata {
                        Text("Loudness metadata is not available for this recording yet.").font(.caption)
                    }
                    if session.playbackMode == .streaming && !hasRemoteOutput {
                        Text("Streaming · source loudness")
                            .font(.caption)
                    }
                    if !hasRemoteOutput && !playback.store.isOffline && session.tracks.count > playback.queueIndex + 3 {
                        Button("Sequence upcoming tracks") { Task { await sequenceUpcoming() } }
                            .disabled(ordering || session.busy)
                        Text(orderMessage ?? "Keep the next track in place and arrange up to 99 more by sound. Your saved playlist stays unchanged.")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Text("Crossfade").font(.subheadline).foregroundStyle(.secondary)
                    Picker("Crossfade", selection: $session.crossfadeSeconds) {
                        Text("Off").tag(0.0)
                        Text("Adaptive").tag(-1.0)
                        Text("3 seconds").tag(3.0)
                        Text("6 seconds").tag(6.0)
                        Text("12 seconds").tag(12.0)
                    }
                    .pickerStyle(.menu)
                    .disabled(hasRemoteOutput || session.playbackMode == .streaming)
                    .accessibilityIdentifier("audioCrossfadePicker")
                    Menu {
                        Button("Off") { session.setSleep(minutes: nil) }
                        Button("15 minutes") { session.setSleep(minutes: 15) }
                        Button("30 minutes") { session.setSleep(minutes: 30) }
                        Button("1 hour") { session.setSleep(minutes: 60) }
                    } label: {
                        if let until = session.sleepUntil {
                            Label("Sleep timer: \(until, style: .relative)", glyph: .sleepTimer)
                        } else { Label("Sleep timer: Off", glyph: .sleepTimer) }
                    }
                    .disabled(hasRemoteOutput)
                    .accessibilityIdentifier("audioSleepTimerButton")
                    if hasRemoteOutput {
                        Text("Local processing unavailable")
                            .font(.caption)
                    }
                }
                .padding(.vertical, 8)
            }
            #if os(iOS)
            audioOutputRecovery
            if !playback.store.isOffline && !hasRemoteOutput {
                NativeAudioDisclosure("Listening room", identifier: "audioListeningRoom") {
                    MusicRoomView(session: session, playback: playback)
                }
            }
            #else
            NativeAudioDisclosure("Audio output", identifier: "audioOutput") { output }
            #endif
            if !hasRemoteOutput {
                Button("Equalizer") { equalizerPresented = true }
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("audioEqualizer")
                #if os(iOS)
                NativeAudioDisclosure("Wired audio and Sonos", identifier: "audioWiredAndSonos") {
                    VStack(alignment: .leading, spacing: 14) {
                        Toggle("Match wired output rate", isOn: $session.matchSampleRate)
                        if session.matchSampleRate {
                            Text(session.rateMatching.status).font(.caption).foregroundStyle(.secondary)
                        }
                        if !playback.store.isOffline && session.pendingSpeakerStop == nil {
                            Button("Find Sonos speakers") { Task { await session.discoverSpeakers() } }
                                .disabled(session.busy)
                            ForEach(session.speakers) { speaker in
                                Button(speaker.name) { Task { await session.cast(to: speaker) } }
                                    .disabled(session.busy)
                            }
                        }
                    }
                    .padding(.vertical, 12)
                }
                #endif
            }
            if !session.pendingEntries.isEmpty {
                NativeAudioDisclosure("Requested albums", identifier: "audioRequestedAlbums") {
                    Picker("When unavailable", selection: Binding(get: { session.snapshot.unavailablePolicy }, set: session.setUnavailablePolicy)) {
                        Text("Skip it and continue").tag("skip")
                        Text("Wait here").tag("wait")
                    }
                    .pickerStyle(.menu)
                    .disabled(hasRemoteOutput)
                    ForEach(Array(session.pendingEntries.enumerated()), id: \.offset) { _, entry in
                        VStack(alignment: .leading) {
                            Text(entry.name ?? entry.title ?? "Requested album")
                            Text(entry.message ?? entry.state ?? entry.status ?? "Waiting for import").font(.caption)
                        }
                    }
                    Button("Refresh requested albums") { Task { await session.refreshRequestedAlbums() } }
                    Text("Refreshing never starts playback. Choose Play after an album appears.").font(.caption)
                }
            }
            NativeAudioDisclosure("Download music", identifier: "audioDownloads") {
                VStack(alignment: .leading, spacing: 20) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Current track").font(.subheadline).foregroundStyle(.secondary)
                        NativeDownloadControls(items: [playback.request.item], store: playback.store)
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Album").font(.subheadline).foregroundStyle(.secondary)
                        NativeDownloadControls(items: albumItems, store: playback.store)
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Queue").font(.subheadline).foregroundStyle(.secondary)
                        NativeDownloadControls(items: playback.queue, store: playback.store)
                    }
                }
            }
            Button("Refresh shared queue", glyph: .sync) { Task { await session.refreshSharedQueue() } }
                .font(.callout)
                .padding(.vertical, 14)
                .disabled(session.isRemoteOutput)
                .accessibilityIdentifier("audioRefreshSharedQueueButton")
            if let message = session.message {
                Text(message).font(.callout).foregroundStyle(.white.opacity(0.8))
                    .padding(.bottom, 16).accessibilityIdentifier("audioSessionMessage")
            }
        }
        #if os(tvOS)
        .buttonStyle(LuminaQuietActionStyle())
        #else
        .buttonStyle(.plain)
        #endif
        .tint(LuminaTheme.ink)
        .sheet(isPresented: $equalizerPresented) {
            NavigationStack {
                MusicEqualizerView(settings: $session.equalizer,
                                   isProcessingAvailable: session.playbackMode != .streaming && !hasRemoteOutput)
                    .padding(.horizontal, 24)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Done") { equalizerPresented = false }
                        }
                    }
            }
            .preferredColorScheme(.dark)
        }
        .sheet(item: $radio) { seed in
            NativeContextualMixView(store: playback.store, audio: session, seed: seed, onPlay: { _ in })
        }
        .task(id: playback.store.music.sessionIdentity) {
            if playback.store.music.homeCapability == .unknown && !playback.store.isOffline {
                await playback.store.music.refreshHomeCapability()
            }
        }
    }

    private func sequenceUpcoming() async {
        guard !ordering else { return }
        ordering = true
        defer { ordering = false }
        let start = playback.queueIndex + 1
        let ids = session.tracks.dropFirst(start).prefix(100).map(\.id)
        let owner = session.identity
        do {
            let order = try await playback.store.music.upcomingOrder(ids)
            guard owner == session.identity, session.playback === playback,
                  start == playback.queueIndex + 1, order.count == ids.count,
                  ids == session.tracks.dropFirst(start).prefix(100).map(\.id) else { return }
            if order == Array(ids.indices) {
                orderMessage = "No changes. Tracks without analysis stay in place."
            } else {
                orderMessage = session.applyUpcomingOrder(order, startingAt: start)
                    ? "Upcoming tracks reordered." : "Queue changed. Try again after refreshing."
            }
        } catch { orderMessage = "Couldn’t arrange this queue. Try again later." }
    }

    private var albumItems: [MediaItem] {
        guard let track = session.tracks[safe: playback.queueIndex] else { return [] }
        return session.tracks.filter { entry in
            if let album = track.albumID { return entry.albumID == album }
            return entry.album == track.album && entry.artist == track.artist
        }.map(\.mediaItem)
    }

    private var sourceFormat: String? {
        let track = session.tracks[safe: playback.queueIndex]
        let encoding = track?.codec?.uppercased()
            ?? playback.request.item.container.map { "Container: \($0.uppercased())" }
        let parts = [encoding, track?.sampleRate.map { "\($0.formatted()) Hz" },
                     track?.bitDepth.map { "\($0)-bit" }, track?.channels.map { "\($0) " + ($0 == 1 ? "channel" : "channels") }].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
    private var hasLoudnessMetadata: Bool {
        guard let track = session.tracks[safe: playback.queueIndex] else { return false }
        return track.gainDB != nil || track.albumGainDB != nil
    }
    #if os(tvOS)
    private var outputVolume: Float {
        return session.isSonos ? session.remoteVolumeDraft ?? Float(session.outputStatus?.volume ?? 50) / 100 : session.volume
    }
    #endif
    private var hasRemoteOutput: Bool { session.isSonos || session.isRemoteOutput }

    #if os(iOS)
    @ViewBuilder private var audioOutputRecovery: some View {
        if hasRemoteOutput || session.pendingSpeakerStop != nil || session.casting.canReturnToDevice {
            VStack(alignment: .leading, spacing: 12) {
                NativeMusicCastStatus(session: session)
                if session.isSonos || session.pendingSpeakerStop != nil {
                    Button("Return to this device") { Task { await session.returnHere() } }
                        .disabled(session.busy)
                        .accessibilityIdentifier("audioReturnHereButton")
                }
                if session.pendingSpeakerStop != nil {
                    Button("Retry stopping remote output") { Task { await session.retryStoppingSpeaker() } }
                        .disabled(session.busy)
                        .accessibilityIdentifier("audioRetryStoppingRemoteOutputButton")
                }
            }
            .padding(.vertical, 8)
        }
    }
    #endif

    #if os(tvOS)
    private var output: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Choose output in tvOS Control Center")
                .font(.caption)
                .foregroundStyle(.secondary)
            if session.isSonos || session.pendingSpeakerStop != nil {
                Button("Return to this device") { Task { await session.returnHere() } }
                    .disabled(session.busy)
                    .accessibilityIdentifier("audioReturnHereButton")
            }
            HStack {
                Button("Volume down") { Task { await session.setOutputVolume(outputVolume - 0.1) } }
                Text("\(Int(outputVolume * 100))%")
                Button("Volume up") { Task { await session.setOutputVolume(outputVolume + 0.1) } }
            }
            .disabled(session.busy)
            if session.pendingSpeakerStop != nil {
                Button("Retry stopping remote output") { Task { await session.retryStoppingSpeaker() } }
                    .accessibilityIdentifier("audioRetryStoppingRemoteOutputButton")
            }
        }
        .padding(.vertical, 8)
    }
    #endif
}

/// Keep the expansion action and accessibility identity on the heading button alone.
struct NativeAudioDisclosure<Content: View>: View {
    let title: String
    let identifier: String
    let focusRequest: Int?
    let content: Content
    @State private var expanded = false
    @FocusState private var headingFocused: Bool

    init(_ title: String, identifier: String, focusRequest: Int? = nil,
         @ViewBuilder content: () -> Content) {
        self.title = title
        self.identifier = identifier
        self.focusRequest = focusRequest
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { expanded.toggle() } label: {
                HStack {
                    Text(title).font(.body.weight(.medium))
                    Spacer()
                    LuminaIcon(glyph: expanded ? .chevronUp : .chevronDown, size: 16)
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(.rect)
            }
            #if os(tvOS)
            .buttonStyle(LuminaQuietActionStyle())
            .padding(.vertical, 12)
            .focused($headingFocused)
            .onChange(of: focusRequest) { _, request in
                if request != nil { headingFocused = true }
            }
            #else
            .buttonStyle(.plain)
            .padding(.vertical, 4)
            #endif
            .accessibilityIdentifier(identifier)
            .accessibilityValue(expanded ? "Expanded" : "Collapsed")
            if expanded {
                content.padding(.top, 12).padding(.bottom, 24)
                    #if !os(tvOS)
                    .buttonStyle(.bordered)
                    #endif
            }
            Rectangle().fill(.white.opacity(0.14)).frame(height: 1).accessibilityHidden(true)
        }
    }
}

private extension Array {
    subscript(safe index: Index) -> Element? { indices.contains(index) ? self[index] : nil }
}

struct NativeMixSeed: Identifiable {
    let kind: MusicMixSeedKind
    let itemID: String
    let name: String

    var id: String { "\(kind.rawValue):\(itemID)" }
    var action: String { kind == .track ? "Track Radio" : "Instant Mix" }
}

struct NativeContextualMixView: View {
    @Environment(\.dismiss) private var dismiss
    let store: LuminaStore
    let audio: NativeAudioSession
    let seed: NativeMixSeed
    var onPlay: (PlaybackModel) -> Void

    @State private var preview: MusicMixPreview?
    @State private var failure: String?
    @State private var notice: String?
    @State private var loading = false
    @State private var working = false
    @State private var confirming = false
    @State private var saving = false
    @State private var playlistName = ""

    var body: some View {
        NavigationStack {
            List {
                Section {
                    if loading {
                        ProgressView("Preparing mix")
                    } else if let preview {
                        if preview.items.isEmpty {
                            Text("No matching tracks are available.")
                        } else {
                            Text("\(preview.items.count) tracks")
                            actions(preview)
                        }
                    } else if let failure {
                        Text(failure)
                        Button("Try again") { Task { await load() } }
                    }
                } header: {
                    Text(preview?.seed.name ?? seed.name)
                        .accessibilityIdentifier("nativeMixPreview")
                }
                if let notice { Text(notice).accessibilityIdentifier("nativeMixNotice") }
                if preview != nil, let failure { Text(failure).accessibilityIdentifier("nativeMixError") }
                if let preview, !preview.items.isEmpty {
                    Section("Preview order") {
                        ForEach(preview.items) { item in
                            VStack(alignment: .leading) {
                                Text(item.track.title)
                                if !item.track.artist.isEmpty { Text(item.track.artist).font(.subheadline) }
                                Text(reason(for: item.reason)).font(.caption).foregroundStyle(.secondary)
                            }
                            .accessibilityElement(children: .combine)
                        }
                    }
                }
            }
            .navigationTitle(seed.action)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
            .task(id: store.music.sessionIdentity) { await load() }
            .alert("Replace the listening queue?", isPresented: $confirming) {
                Button("Play Mix", role: .destructive) {
                    guard let preview else { return }
                    run {
                        let model = try await audio.playMix(preview, store: store)
                        dismiss()
                        onPlay(model)
                    }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("This starts the preview from its first track and replaces the current queue.")
            }
        }
    }

    @ViewBuilder
    private func actions(_ preview: MusicMixPreview) -> some View {
        Button("Play Mix") { confirming = true }
            .disabled(working || !audio.canEditMixQueue)
            .accessibilityIdentifier("nativeMixPlay")
        Button("Add to Queue") {
            run {
                let saved = try await audio.appendMix(preview.items, store: store)
                notice = saved == nil ? "These tracks are already queued or the queue is full." : "Mix added to the queue."
            }
        }
        .disabled(working || !audio.canEditMixQueue)
        .accessibilityIdentifier("nativeMixAppend")
        Button("Save as Playlist") {
            playlistName = preview.seed.name + " Mix"
            saving = true
        }
        .disabled(working || saving)
        .accessibilityIdentifier("nativeMixSave")
        if saving {
            TextField("Playlist name", text: $playlistName)
            Button("Save Playlist") {
                let name = playlistName.trimmingCharacters(in: .whitespacesAndNewlines)
                run {
                    _ = try await store.music.savePlaylist(name: name, shared: false,
                                                          itemIDs: preview.items.map(\.id), rules: nil, revision: nil)
                    saving = false
                    notice = "Playlist saved."
                }
            }
            .disabled(working || playlistName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button("Cancel") { saving = false }.disabled(working)
        }
        if !audio.canEditMixQueue {
            Text("Check the current queue and output in Now Playing before changing playback.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private func reason(for match: MusicMixReason) -> String {
        switch match.code {
        case .seedTrack: "From this album"
        case .sameArtist: "Same artist"
        case .sharedGenre: match.genre.map { "Shared genre: \($0)" } ?? "Shared genre"
        }
    }

    private func load() async {
        loading = true
        preview = nil
        failure = nil
        notice = nil
        defer { loading = false }
        do {
            let value = try await store.music.contextualMix(kind: seed.kind, seedID: seed.itemID)
            guard !Task.isCancelled else { return }
            preview = value
        } catch {
            if !Task.isCancelled { failure = error.localizedDescription }
        }
    }

    private func run(_ action: @escaping @MainActor () async throws -> Void) {
        working = true
        failure = nil
        notice = nil
        Task {
            defer { working = false }
            do { try await action() }
            catch { failure = error.localizedDescription }
        }
    }
}
