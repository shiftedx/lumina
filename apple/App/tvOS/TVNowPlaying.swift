import SwiftUI
import LuminaCore

extension PlaybackScreen {
    var tvAudioSleeveStage: some View {
        TVNowPlaying(screen: self)
    }
}

private struct TVNowPlaying: View {
    let screen: PlaybackScreen
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @State private var horizon = false
    @State private var optionsPresented = false
    @State private var idleTask: Task<Void, Never>?
    @FocusState private var horizonFocused: Bool
    @FocusState private var auxiliaryFocus: AuxiliaryFocus?

    private enum AuxiliaryFocus: Hashable { case options, previous, next, horizon }

    private var playback: PlaybackModel { screen.playback }
    private var item: MediaItem { playback.request.item }

    var body: some View {
        GeometryReader { geometry in
            ZStack {
                LuminaTheme.theater.ignoresSafeArea()
                if horizon {
                    horizonView(size: geometry.size)
                } else {
                    sleeveView(size: geometry.size)
                }
            }
        }
        .ignoresSafeArea()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("audioPlayerStage")
        .onAppear {
            screen.focusedAudioControl = .playPause
            scheduleHorizon()
        }
        .onDisappear { idleTask?.cancel() }
        .onChange(of: screen.focusedAudioControl) { _, _ in scheduleHorizon() }
        .onChange(of: auxiliaryFocus) { _, _ in scheduleHorizon() }
        .onChange(of: playback.isPlaying) { _, _ in scheduleHorizon() }
        .onChange(of: playback.elapsedSeconds) { previous, current in
            if abs(current - previous) > 2 { scheduleHorizon() }
        }
        .onChange(of: screen.queuePresented) { _, presented in
            if !presented { screen.focusedAudioControl = .queue }
            scheduleHorizon()
        }
        .onChange(of: optionsPresented) { _, _ in scheduleHorizon() }
        .onChange(of: screen.audioQualityPresented) { _, _ in scheduleHorizon() }
        .sheet(isPresented: $optionsPresented) {
            NavigationStack {
                ScrollView {
                    NativeAudioOptions(session: screen.audioSession, playback: playback)
                        .padding(60)
                }
                .background(LuminaTheme.theater)
                .navigationTitle("Listening options")
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { optionsPresented = false } } }
            }
        }
        .sheet(isPresented: screen.$audioQualityPresented) { screen.audioQualitySheet }
    }

    private func sleeveView(size: CGSize) -> some View {
        let inset = size.width * 0.06
        let cover = min(size.width * 0.36, size.height * 0.64)
        return ScrollView {
            VStack(spacing: 0) {
                HStack {
                    brand
                    Spacer()
                    Button { optionsPresented = true } label: {
                        Label("Listening options", glyph: .volumeHigh)
                    }
                    .buttonStyle(LuminaQuietActionStyle(mediaOverlay: true))
                    .focused($auxiliaryFocus, equals: .options)
                    .accessibilityIdentifier("audioOptionsButton")
                }
                .padding(.bottom, size.height * 0.08)

                HStack(alignment: .top, spacing: size.width * 0.06) {
                    artwork
                        .frame(width: cover, height: cover)
                        .clipShape(RoundedRectangle(cornerRadius: 5))
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel("Album artwork for \(item.album ?? item.name)")
                        .accessibilityValue(item.name)
                        .accessibilityIdentifier("audioAlbumArtwork")
                        .accessibilityAction(named: "Next track") { screen.skipAudioTrack(offset: 1) }
                        .accessibilityAction(named: "Previous track") { screen.skipAudioTrack(offset: -1) }
                    VStack(alignment: .leading, spacing: 22) {
                        HStack(alignment: .firstTextBaseline) {
                            if let album = item.album, !album.isEmpty {
                                Text(album.uppercased()).font(.system(size: 20, weight: .semibold)).tracking(2)
                                    .foregroundStyle(LuminaTheme.brand).lineLimit(1)
                            }
                            Spacer()
                            Button { screen.audioQualityPresented = true } label: {
                                Text(qualityLabel).font(.system(size: 19))
                            }
                            .buttonStyle(LuminaQuietActionStyle(mediaOverlay: true))
                            .focused(screen.$focusedAudioControl, equals: .quality)
                            .accessibilityLabel("Playback quality")
                            .accessibilityIdentifier("audioQualityButton")
                        }
                        VStack(alignment: .leading, spacing: 6) {
                            Text(item.name).font(.system(size: 72, weight: .semibold)).lineLimit(2)
                                .accessibilityIdentifier("nowPlayingTitle")
                            Text(item.artists?.joined(separator: ", ") ?? item.albumArtist ?? "")
                                .font(.system(size: 36)).foregroundStyle(.white.opacity(0.7)).lineLimit(1)
                        }
                        screen.audioTimeline
                        transport
                        upNext
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                Text(playback.request.methodLabel)
                    .font(.caption).foregroundStyle(.white.opacity(0.65))
                    .accessibilityIdentifier("audioPlaybackMethod")
                    .frame(maxWidth: .infinity, alignment: .trailing)
                    .padding(.top, 24)
            }
            .padding(.horizontal, inset)
            .padding(.top, size.height * 0.07)
            .padding(.bottom, 60)
        }
        .scrollIndicators(.hidden)
        .background {
            LinearGradient(colors: [LuminaTheme.brand.opacity(0.15), .clear, .black.opacity(0.3)],
                           startPoint: .topLeading, endPoint: .bottomTrailing)
        }
    }

    private var transport: some View {
        HStack(spacing: 24) {
            Spacer()
            Button("Previous track", glyph: .previous, variant: .solid) { screen.skipAudioTrack(offset: -1); scheduleHorizon() }
                .focused($auxiliaryFocus, equals: .previous)
                .disabled(!playback.hasPrevious || playback.isReplaying)
                .accessibilityIdentifier("audioPreviousButton")
            Button(playback.isPlaying ? "Pause" : "Play", glyph: playback.isPlaying ? .pause : .play, variant: .solid) {
                if playback.hasFinished { screen.replay() } else { playback.togglePlayback() }
                scheduleHorizon()
            }
            .focused(screen.$focusedAudioControl, equals: .playPause)
            .defaultFocus(screen.$focusedAudioControl, .playPause)
            .accessibilityIdentifier("audioPlayPauseButton")
            .disabled(playback.isVideoOutputUnavailable || playback.isReplaying || (playback.hasFinished && playback.isSwitchingVideoStream))
            Button("Next track", glyph: .next, variant: .solid) { screen.skipAudioTrack(offset: 1); scheduleHorizon() }
                .focused($auxiliaryFocus, equals: .next)
                .disabled(!playback.hasNext || playback.isReplaying)
                .accessibilityIdentifier("audioNextButton")
            screen.audioRepeatButton.labelStyle(.iconOnly)
                .focused(screen.$focusedAudioControl, equals: .repeatMode)
            Button("Horizon", glyph: .fullscreen) { showHorizon() }
                .focused($auxiliaryFocus, equals: .horizon)
                .accessibilityIdentifier("audioHorizonButton")
            Button("Stop", glyph: .stop, variant: .solid) { screen.stopAudio() }
                .focused(screen.$focusedAudioControl, equals: .stop)
                .accessibilityIdentifier("audioStopButton")
            Spacer()
        }
        .labelStyle(.iconOnly)
        .buttonStyle(LuminaQuietActionStyle(mediaOverlay: true))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("audioControlBand")
    }

    @ViewBuilder private var upNext: some View {
        if playback.queue.indices.contains(playback.queueIndex + 1) {
            let next = playback.queue[playback.queueIndex + 1]
            Button { screen.queuePresented = true } label: {
                HStack(spacing: 18) {
                    CachedArtworkImage(url: screen.store.imageURL(for: next, maxWidth: 200)) { image in
                        image.resizable().scaledToFill()
                    } placeholder: { LuminaTheme.theater }
                    .frame(width: 68, height: 68).clipped()
                    VStack(alignment: .leading, spacing: 4) {
                        Text("UP NEXT").font(.system(size: 16, weight: .semibold)).tracking(2)
                        Text([next.name, next.artists?.joined(separator: ", ") ?? next.albumArtist].compactMap { $0 }.joined(separator: " · "))
                            .font(.system(size: 22)).lineLimit(1)
                    }
                    Spacer()
                    LuminaIcon(glyph: .queue)
                }
                .padding(.top, 22)
                .overlay(alignment: .top) { Rectangle().fill(.white.opacity(0.18)).frame(height: 1) }
            }
            .buttonStyle(LuminaQuietActionStyle(mediaOverlay: true))
            .focused(screen.$focusedAudioControl, equals: .queue)
            .accessibilityLabel("Queue")
            .accessibilityIdentifier("audioQueueButton")
        } else {
            Button("Queue", glyph: .queue) { screen.queuePresented = true }
                .buttonStyle(LuminaQuietActionStyle(mediaOverlay: true))
                .focused(screen.$focusedAudioControl, equals: .queue)
                .accessibilityIdentifier("audioQueueButton")
                .disabled(playback.queue.isEmpty)
        }
    }

    private func horizonView(size: CGSize) -> some View {
        ZStack(alignment: .leading) {
            Color.black
            artwork.frame(width: size.height * 1.28, height: size.height * 1.28).clipped()
                .frame(width: size.width, height: size.height, alignment: .trailing).clipped()
                .overlay {
                    LinearGradient(stops: [
                        .init(color: .black, location: 0),
                        .init(color: .black.opacity(0.94), location: 0.26),
                        .init(color: .black.opacity(0.1), location: 0.62),
                        .init(color: .clear, location: 1)
                    ], startPoint: .leading, endPoint: .trailing)
                }
                .accessibilityHidden(true)
            VStack(alignment: .leading) {
                brand
                Spacer()
                if let album = item.album {
                    Text(album.uppercased()).font(.system(size: 22, weight: .semibold)).tracking(2)
                        .foregroundStyle(LuminaTheme.brand)
                }
                Text(item.name).font(.system(size: 74, weight: .semibold)).lineLimit(2)
                    .accessibilityIdentifier("nowPlayingTitle")
                Text(item.artists?.joined(separator: ", ") ?? item.albumArtist ?? "")
                    .font(.system(size: 36)).foregroundStyle(.white.opacity(0.72))
                ProgressView(value: min(playback.elapsedSeconds, max(1, item.durationSeconds)), total: max(1, item.durationSeconds))
                    .tint(LuminaTheme.brand).frame(width: size.width * 0.31).padding(.top, 40)
            }
            .padding(.horizontal, size.width * 0.06)
            .padding(.vertical, size.height * 0.08)
            Color.clear.contentShape(Rectangle())
                .focusable().focusEffectDisabled().focused($horizonFocused)
                .onTapGesture { returnToSleeve() }
                .accessibilityElement()
                .accessibilityAddTraits(.isButton)
                .accessibilityAction { returnToSleeve() }
                .accessibilityLabel("Show playback controls")
                .accessibilityIdentifier("audioHorizon")
                .onMoveCommand { _ in returnToSleeve() }
                .onExitCommand { returnToSleeve() }
                .onPlayPauseCommand { playback.togglePlayback(); returnToSleeve() }
        }
        .onAppear { horizonFocused = true }
    }

    private var artwork: some View {
        CachedArtworkImage(url: screen.store.imageURL(for: item, maxWidth: 2000)) { image in
            image.resizable().scaledToFill()
        } placeholder: {
            LuminaTheme.theater.overlay { LuminaIcon(glyph: .music, variant: .solid, size: 64) }
        }
    }

    private var brand: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            LuminaBrandMark().frame(width: 46, height: 28).luminaBrandMarkBaseline()
            Text("Lumina").font(.system(size: 30, weight: .semibold))
        }
        .accessibilityElement(children: .ignore).accessibilityLabel("Lumina")
    }

    private var qualityLabel: String {
        if screen.audioSession.isSonos || screen.audioSession.isRemoteOutput { return "Remote output" }
        return screen.audioSession.playbackQuality?.playback.summary ?? "Playback quality"
    }

    private func scheduleHorizon() {
        idleTask?.cancel()
        guard playback.isPlaying, !horizon, !voiceOver, !screen.queuePresented, !optionsPresented, !screen.audioQualityPresented else { return }
        idleTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(30))
            guard !Task.isCancelled else { return }
            showHorizon()
        }
    }

    private func showHorizon() {
        idleTask?.cancel()
        if reduceMotion { horizon = true } else { withAnimation(.easeInOut(duration: 0.35)) { horizon = true } }
    }

    private func returnToSleeve() {
        if reduceMotion { horizon = false } else { withAnimation(.easeInOut(duration: 0.25)) { horizon = false } }
        screen.focusedAudioControl = .playPause
        scheduleHorizon()
    }
}
