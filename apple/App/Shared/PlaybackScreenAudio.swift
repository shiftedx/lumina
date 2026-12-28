import AVKit
import AVFoundation
import Combine
import LuminaCore
import Observation
import SwiftUI
import MediaPlayer
#if canImport(UIKit)
import UIKit
#endif

extension PlaybackScreen {
    private var audioSleevePlaceholder: some View {
        let item = playback.request.item
        let album = item.album?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return LuminaTheme.theater.overlay {
            Text(String((album.isEmpty ? item.name : album).prefix(2)))
                .font(.largeTitle.weight(.semibold))
                .foregroundStyle(.white.opacity(0.85))
                .accessibilityHidden(true)
        }
    }

    #if os(tvOS)
    // The system focused button material would obscure the cover beneath the hit target.
    private struct AlbumHitTargetStyle: ButtonStyle {
        func makeBody(configuration: Configuration) -> some View {
            configuration.label
        }
    }

    var audioStage: some View {
        GeometryReader { geometry in
            let artworkSide = min(660, max(360, min(geometry.size.height - 160, geometry.size.width * 0.42)))
            let horizontalInset = max(audioHorizontalInset, (geometry.size.width - 1_500) / 2)
            let contentWidth = min(760, max(320, geometry.size.width - artworkSide - 76 - horizontalInset * 2))
            ScrollView {
                HStack(alignment: .center, spacing: 76) {
                    ZStack {
                        CachedArtworkImage(url: store.imageURL(for: playback.request.item, maxWidth: 1_600)) { image in
                            image.resizable().scaledToFill()
                        } placeholder: {
                            audioSleevePlaceholder
                        }
                        .frame(width: artworkSide, height: artworkSide)
                        .clipShape(.rect(cornerRadius: 18))
                        .accessibilityHidden(true)

                        Button { playback.togglePlayback() } label: {
                            Color.clear.frame(width: artworkSide, height: artworkSide).contentShape(.rect)
                        }
                        .buttonStyle(AlbumHitTargetStyle())
                        .focusEffectDisabled()
                        .focused($focusedAudioControl, equals: .artwork)
                        .defaultFocus($focusedAudioControl, .artwork)
                        .accessibilityLabel("Album artwork for \(playback.request.item.album ?? playback.request.item.name)")
                        .accessibilityValue(playback.request.item.name)
                        .accessibilityIdentifier("audioAlbumArtwork")
                        .accessibilityAction(named: "Next track") { skipAudioTrack(offset: 1) }
                        .accessibilityAction(named: "Previous track") { skipAudioTrack(offset: -1) }
                        .onMoveCommand { direction in
                            switch direction {
                            case .left: skipAudioTrack(offset: -1)
                            case .right: skipAudioTrack(offset: 1)
                            case .down: focusedAudioControl = .queue
                            default: break
                            }
                        }
                    }
                    .overlay {
                        if focusedAudioControl == .artwork {
                            RoundedRectangle(cornerRadius: 18)
                                .strokeBorder(.white, lineWidth: 4)
                                .shadow(color: .black.opacity(0.8), radius: 10)
                                .padding(-4)
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                    }

                    VStack(alignment: .leading, spacing: 30) {
                        VStack(alignment: .leading, spacing: 12) {
                            Label(tvAudioQualityLabel, glyph: .audioTracks)
                                .font(TVTypography.status)
                                .foregroundStyle(LuminaTheme.brand)
                            Text(playback.request.item.name)
                                .font(TVTypography.pageTitle)
                                .fixedSize(horizontal: false, vertical: true)
                                .accessibilityIdentifier("nowPlayingTitle")
                            HStack(spacing: 10) {
                                Text(playback.request.item.artists?.joined(separator: ", ") ?? playback.request.item.albumArtist ?? "")
                                    .font(TVTypography.body.weight(.semibold))
                                if let album = playback.request.item.album {
                                    Circle().fill(.white.opacity(0.45)).frame(width: 5, height: 5)
                                    Text(album).font(TVTypography.body).foregroundStyle(.white.opacity(0.78))
                                }
                            }
                            .lineLimit(2)
                        }
                        audioTimeline
                        tvAudioControlBand
                        Text(playback.request.methodLabel)
                            .font(TVTypography.metadata)
                            .foregroundStyle(.white.opacity(0.6))
                            .accessibilityIdentifier("audioPlaybackMethod")
                        NativeAudioOptions(session: audioSession, playback: playback,
                                           focusLyricsRequest: audioOptionsFocusRequest)
                    }
                    .frame(width: contentWidth, alignment: .leading)
                    .focusSection()
                }
                .frame(maxWidth: .infinity, minHeight: max(0, geometry.size.height - 160), alignment: .center)
                .padding(.horizontal, horizontalInset)
                .padding(.vertical, 80)
            }
            .scrollIndicators(.hidden)
            .scrollClipDisabled()
        }
        .ignoresSafeArea()
        .foregroundStyle(.white)
        .accessibilityIdentifier("audioPlayerStage")
        .onAppear { focusedAudioControl = .artwork }
        .onChange(of: queuePresented) { _, presented in
            if !presented { focusedAudioControl = .queue }
        }
    }

    private var tvAudioQualityLabel: String {
        if audioSession.busy || audioSession.pendingSpeakerStop != nil { return "Output changing · Format unknown" }
        if audioSession.isSonos || audioSession.isRemoteOutput { return "Remote output · Quality details" }
        return audioSession.playbackQuality?.conversionSummary ?? audioSession.playbackQuality?.playback.summary ?? "Reading playback format…"
    }

    #else
    var audioStage: some View {
        GeometryReader { geometry in
            if listeningRoomFits(geometry.size) {
                if geometry.size.height > geometry.size.width {
                    phoneAudioStage(in: geometry)
                } else {
                    listeningRoom(in: geometry)
                }
            } else if expandedAudioFits(geometry.size) {
                expandedAudioStage(in: geometry)
            } else if usesStandardPhonePushedChrome {
                phoneAudioStage(in: geometry)
            } else {
                compactAudioStage
            }
        }
        .ignoresSafeArea(.container, edges: usesListeningRoom ? .all : [])
        .environment(\.colorScheme, .dark)
        .onGeometryChange(for: CGSize.self) { $0.size } action: { audioStageSize = $0 }
    }

    private func expandedAudioFits(_ size: CGSize) -> Bool {
        size.width >= 640 && size.height >= 560 && !dynamicTypeSize.isAccessibilitySize
    }

    private func listeningRoomFits(_ size: CGSize) -> Bool {
        guard size.width >= 600, size.height >= 520, !dynamicTypeSize.isAccessibilitySize else { return false }
        return UIDevice.current.userInterfaceIdiom == .phone || size.width > size.height
    }

    var usesListeningRoom: Bool { listeningRoomFits(audioStageSize) }
    var usesExpandedAudioLayout: Bool { usesListeningRoom || expandedAudioFits(audioStageSize) }

    private func phoneAudioStage(in geometry: GeometryProxy) -> some View {
        let unfolded = listeningRoomFits(geometry.size)
        let inset = (geometry.size.width * 0.069).rounded()
        let height = geometry.size.height
        let gap: CGFloat = unfolded ? 24 : min(32, max(12, (height - geometry.size.width - 245) / 4))
        let side = max(128, min(geometry.size.width - inset * 2, height - (unfolded ? 384 : 328) - gap * 3))
        return ScrollView {
            VStack(spacing: 0) {
                VStack(spacing: 0) {
                    HStack {
                        Button { finish() } label: {
                            Image(systemName: "chevron.down").font(.system(size: 15, weight: .medium))
                                .frame(width: 44, height: 44).contentShape(.rect)
                        }
                        .accessibilityLabel("Close player")
                        .accessibilityIdentifier("closePlayerButton")
                        Spacer()
                        audioOptionsMenu
                    }
                    .padding(.horizontal, -10)
                    .overlay { Text("Now playing").font(.subheadline.weight(.semibold)) }
                    .padding(.bottom, gap * 0.65)
                    .zIndex(1)
                    CachedArtworkImage(url: store.imageURL(for: playback.request.item, maxWidth: 1_600)) { image in
                        image.resizable().scaledToFit()
                            .clipShape(.rect(cornerRadius: 9))
                            .background {
                                // Tint from the same decoded cover, without a second artwork request.
                                image.resizable().scaledToFill()
                                    .frame(width: 96, height: 128)
                                    .clipped()
                                    .blur(radius: 18)
                                    .scaleEffect(max(1, geometry.size.width / 72))
                                    .opacity(0.5)
                                    .offset(y: -side * 0.32)
                                    .allowsHitTesting(false)
                                    .accessibilityHidden(true)
                            }
                    } placeholder: {
                        audioSleevePlaceholder.clipShape(.rect(cornerRadius: 9))
                    }
                    .frame(width: side, height: side)
                    .accessibilityHidden(true)
                    .overlay {
                        Color.clear.contentShape(.rect)
                            .accessibilityElement()
                            .accessibilityLabel("Album artwork for \(playback.request.item.album ?? playback.request.item.name)")
                            .accessibilityValue(playback.request.item.name)
                            .accessibilityIdentifier("audioAlbumArtwork")
                            .accessibilityAction(named: "Next track") { skipAudioTrack(offset: 1) }
                            .accessibilityAction(named: "Previous track") { skipAudioTrack(offset: -1) }
                            .gesture(AudioArtworkSwipe(onSkip: skipAudioTrack))
                    }
                    phoneTrackDetails.padding(.top, gap)
                    audioQualityReadout
                    audioTimeline.padding(.top, gap * 0.52)
                    phoneAudioTransport.padding(.top, gap * 0.55)
                    Spacer(minLength: 28)
                    phoneAudioUtilities.padding(.horizontal, -6)
                }
                .padding(.vertical, unfolded ? 12 : 0)
                .frame(minHeight: height, alignment: .top)
                VStack(alignment: .leading, spacing: 16) {
                    if let error = displayedError ?? playback.syncError {
                        Text(error).font(.callout)
                    }
                    Text(playback.request.methodLabel).font(.caption).foregroundStyle(.secondary)
                        .accessibilityIdentifier("audioPlaybackMethod")
                    NativeAudioOptions(session: audioSession, playback: playback)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, geometry.safeAreaInsets.bottom + 16)
                .padding(.bottom, 16)
            }
            .frame(maxWidth: unfolded ? side : .infinity)
            .padding(.horizontal, inset)
            .frame(maxWidth: .infinity)
        }
        .scrollBounceBehavior(.basedOnSize)
        .background {
            LinearGradient(colors: [LuminaTheme.theater, Color(red: 0.095, green: 0.145, blue: 0.145),
                                    Color(red: 0.046, green: 0.073, blue: 0.08)],
                           startPoint: .top, endPoint: .bottom).ignoresSafeArea()
        }
        .foregroundStyle(.white)
        .buttonStyle(.plain)
        .accessibilityIdentifier("audioPlayerStage")
        .sheet(isPresented: $audioOptionsPresented) { audioOptionsSheet }
        .sheet(isPresented: $audioQualityPresented) { audioQualitySheet }
        .sheet(isPresented: $phoneLyricsPresented) {
            NavigationStack {
                NativeAudioLyrics(session: audioSession, playback: playback, prominent: true)
                    .padding(24)
                    .background(LuminaTheme.theater)
                    .navigationTitle("Lyrics")
                    .accessibilityIdentifier("audioLyrics")
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { phoneLyricsPresented = false } } }
            }
            .preferredColorScheme(.dark)
        }
    }

    private var phoneTrackDetails: some View {
        let item = playback.request.item
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(item.name)
                    .font(LuminaTheme.heading(31, relativeTo: .title).bold()).tracking(-0.85)
                    .accessibilityIdentifier("nowPlayingTitle")
                Spacer(minLength: 0)
                PhoneTrackFavorite(store: store, item: item).id(item.id)
                    .padding(.trailing, -9)
            }
            HStack(spacing: 7) {
                Text(item.artists?.joined(separator: ", ") ?? item.albumArtist ?? "")
                    .font(.body.weight(.medium))
                if let album = item.album, !album.isEmpty {
                    Text("·").opacity(0.55)
                    Text(album).foregroundStyle(.white.opacity(0.75))
                }
            }
        }
        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
    }

    private var transportDiameter: CGFloat {
        usesListeningRoom && audioStageSize.width >= audioStageSize.height ? min(88, max(56, audioStageSize.width * 0.0545)) : 68
    }

    private var phoneAudioTransport: some View {
        HStack(spacing: 0) {
            Button { audioSession.shuffleUpcoming() } label: {
                Image(systemName: "shuffle").frame(width: 44, height: 44).contentShape(.rect)
            }
            .disabled(!audioSession.canShuffleUpcoming)
            .foregroundStyle(.white.opacity(0.75))
            .accessibilityLabel("Shuffle upcoming tracks")
            .accessibilityIdentifier("audioShuffleButton")
            Spacer(minLength: 0)
            audioTrackTransportButtons(distributed: true)
            Spacer(minLength: 0)
            audioRepeatButton.labelStyle(.iconOnly).frame(width: 44, height: 44)
                .foregroundStyle(playback.repeatMode == .off ? .white.opacity(0.75) : LuminaTheme.brand)
        }
        .frame(height: transportDiameter)
    }

    private var phoneAudioUtilities: some View {
        HStack(spacing: 6) {
            PhoneAudioOutput(session: audioSession)
            Spacer(minLength: 0)
            Button { phoneLyricsPresented = true } label: {
                Image(systemName: "microphone").font(.title3).frame(width: 44, height: 44).contentShape(.rect)
            }
            .accessibilityLabel("Lyrics")
            .accessibilityIdentifier("audioLyricsButton")
            Button { queuePresented = true } label: {
                LuminaIcon(glyph: .queue).frame(width: 44, height: 44).contentShape(.rect)
            }
            .accessibilityLabel("Queue")
            .accessibilityValue("\(playback.queueIndex + 1) of \(playback.queue.count)")
            .accessibilityIdentifier("audioQueueButton")
        }
        .frame(height: 44)
        .foregroundStyle(.white.opacity(0.85))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("audioUtilityRow")
    }

    private var audioQualityReadout: some View {
        Button { audioQualityPresented = true } label: {
            HStack(spacing: 7) {
                LuminaIcon(glyph: .audioTracks, size: 14)
                Text(activeAudioQualityLabel)
                    .multilineTextAlignment(.leading)
            }
                .font(.caption.weight(.semibold))
                .foregroundStyle(LuminaTheme.brand)
                .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
                .contentShape(.rect)
        }
        .accessibilityLabel("Playback quality")
        .accessibilityValue(localQualityAvailable && audioSession.playbackQuality?.conversionSummary != nil
            ? activeAudioQualityLabel + " · " + (audioSession.playbackQuality?.playback.summary ?? "") : activeAudioQualityLabel)
        .accessibilityIdentifier("audioQualityButton")
    }

    private var localQualityAvailable: Bool {
        !audioSession.isSonos && !audioSession.isRemoteOutput && audioSession.pendingSpeakerStop == nil && !audioSession.busy
    }

    private var activeAudioQualityLabel: String {
        if audioSession.busy || audioSession.pendingSpeakerStop != nil { return "Output changing · Format unknown" }
        if audioSession.isSonos || audioSession.isRemoteOutput { return "Remote output · Quality details" }
        guard let quality = audioSession.playbackQuality else { return "Reading playback format…" }
        if let conversion = quality.conversionSummary { return conversion }
        if quality.processed != nil, quality.input.codec != quality.playback.codec {
            return "\(quality.input.codec) → \(quality.playback.summary)"
        }
        return quality.playback.summary
    }

    private var audioQualitySheet: some View {
        NavigationStack {
            List {
                NativeSignalPath(audioSession: audioSession, playback: playback)
            }
            .navigationTitle("Audio quality")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { audioQualityPresented = false } } }
        }
        .preferredColorScheme(.dark)
        .accessibilityIdentifier("audioQualitySheet")
    }

    private var audioOptionsSheet: some View {
        NavigationStack {
            ScrollView {
                NativeAudioOptions(session: audioSession, playback: playback, showsLyrics: false)
                    .padding(24)
            }
            .background(LuminaTheme.theater)
            .navigationTitle("Listening options")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { audioOptionsPresented = false }
                }
            }
        }
        .preferredColorScheme(.dark)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("audioOptionsSheet")
    }

    private func listeningRoom(in geometry: GeometryProxy) -> some View {
        let width = geometry.size.width
        let height = geometry.size.height
        let scale = min(width / 920, height / 575)
        let side = min(width * 0.386, height * 0.62)
        let margin = width * 0.051
        let rail = width * 0.371
        let artworkX = width * 0.27
        let deckX = width * 0.723
        return ZStack {
            listeningRoomCover(side: side, size: geometry.size)
                .position(x: artworkX, y: height / 2)
            listeningRoomDeck(width: rail, scale: scale)
                .position(x: deckX, y: height / 2)
            VStack(spacing: 0) {
                HStack(spacing: 0) {
                    Button { finish() } label: {
                        HStack(alignment: .firstTextBaseline, spacing: 8 * scale) {
                            LuminaBrandMark().frame(width: 20 * scale, height: 12 * scale)
                                .luminaBrandMarkBaseline()
                            Text("Lumina").font(.system(size: max(15, 15 * scale), weight: .semibold))
                                .tracking(-0.55 * scale)
                        }.frame(minHeight: 44).contentShape(.rect)
                    }
                    .accessibilityLabel("Close player")
                    .accessibilityIdentifier("closePlayerButton")
                    Spacer()
                    Button { audioArtworkPresented = true } label: {
                        Image(systemName: "arrow.down.left.and.arrow.up.right")
                            .font(.system(size: max(14, 14 * scale)))
                            .frame(width: 44, height: 44).contentShape(.rect)
                    }
                    .accessibilityLabel("Expand artwork")
                    .accessibilityIdentifier("audioExpandArtwork")
                    audioOptionsMenu
                }
                .padding(.trailing, -10)
                .overlay { Text("Now playing").font(.system(size: max(12, 10 * scale), weight: .medium))
                        .foregroundStyle(.white.opacity(0.82)) }
                .frame(height: max(52, 64 * scale))
                Spacer(minLength: 0)
                if let error = displayedError ?? playback.syncError {
                    Text(error).font(.callout).lineLimit(2)
                }
                HStack {
                    PhoneAudioOutput(session: audioSession)
                    Spacer()
                    HStack(spacing: 12) {
                        Image(systemName: "speaker.wave.2").font(.subheadline)
                        musicOutputVolume.frame(width: max(78, width * 0.075), height: 44)
                    }
                }
                .overlay {
                    HStack(spacing: max(18, 26 * scale)) {
                        Button { phoneLyricsPresented = true } label: {
                            Label("Lyrics", systemImage: "microphone").frame(minHeight: 44)
                        }
                        .accessibilityIdentifier("audioLyricsButton")
                        Button { queuePresented = true } label: {
                            Label("Queue", glyph: .queue).frame(minHeight: 44)
                        }
                        .accessibilityValue("\(playback.queueIndex + 1) of \(playback.queue.count)")
                        .accessibilityIdentifier("audioQueueButton")
                    }
                    .font(.system(size: max(13, 11 * scale), weight: .medium))
                }
                .foregroundStyle(.white.opacity(0.86))
                .frame(height: max(52, 64 * scale))
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("audioUtilityRow")
            }
            .padding(.horizontal, margin)
        }
        .frame(width: width, height: height)
        .clipped()
        .background(Color(red: 0.051, green: 0.082, blue: 0.082).ignoresSafeArea())
        .foregroundStyle(.white)
        .buttonStyle(.plain)
        .accessibilityAction(.escape) { finish() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("audioPlayerStage")
        .sheet(isPresented: $audioOptionsPresented) { audioOptionsSheet }
        .sheet(isPresented: $audioQualityPresented) { audioQualitySheet }
        .sheet(isPresented: $phoneLyricsPresented) {
            NavigationStack {
                NativeAudioLyrics(session: audioSession, playback: playback, prominent: true)
                    .padding(24).navigationTitle("Lyrics").accessibilityIdentifier("audioLyrics")
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { phoneLyricsPresented = false } } }
            }
            .preferredColorScheme(.dark)
        }
        .fullScreenCover(isPresented: $audioArtworkPresented) {
            GeometryReader { canvas in
                ZStack(alignment: .topTrailing) {
                    Color.black.ignoresSafeArea()
                    expandedAudioArtwork(side: min(canvas.size.width, canvas.size.height))
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    Button { audioArtworkPresented = false } label: {
                        Image(systemName: "arrow.up.right.and.arrow.down.left").frame(width: 44, height: 44)
                            .background(.ultraThinMaterial, in: .circle)
                    }.accessibilityLabel("Collapse artwork").padding()
                }
            }
        }
    }

    @ViewBuilder private var musicOutputVolume: some View {
        if audioSession.isRemoteOutput || audioSession.isSonos {
            MusicVolumeControl(value: Binding(get: {
                audioSession.isSonos
                    ? audioSession.remoteVolumeDraft ?? Float(audioSession.outputStatus?.volume ?? 50) / 100
                    : Float(audioSession.casting.volume)
            }, set: { value in Task { await audioSession.setOutputVolume(value) } }))
            .accessibilityLabel("Receiver volume").tint(.white)
        } else {
            #if targetEnvironment(simulator)
            // The simulator has no hardware volume control. Adjust the actual player gain.
            MusicVolumeControl(value: Binding(get: { audioSession.volume }, set: { audioSession.volume = $0 })).accessibilityLabel("Player volume").tint(.white)
            #else
            SystemMusicVolume()
            #endif
        }
    }

    private func listeningRoomCover(side: CGFloat, size: CGSize) -> some View {
        CachedArtworkImage(url: store.imageURL(for: playback.request.item, maxWidth: 1_600)) { image in
            image.resizable().scaledToFit()
                .clipShape(.rect(cornerRadius: side * 0.018))
                .shadow(color: .black.opacity(0.34), radius: side * 0.075, y: side * 0.05)
                .background {
                    // Blur a small copy of the decoded cover once, before scaling it to the window.
                    image.resizable().scaledToFill().frame(width: 144, height: 112)
                        .clipped().saturation(0.75).blur(radius: 16)
                        .scaleEffect(max(size.width / 100, size.height / 78))
                        .opacity(0.47)
                        .frame(width: size.width, height: size.height)
                        .overlay {
                            LinearGradient(colors: [.clear, Color(red: 0.04, green: 0.08, blue: 0.09).opacity(0.65)],
                                           startPoint: .leading, endPoint: .trailing)
                            LinearGradient(stops: [.init(color: .clear, location: 0.25),
                                                   .init(color: Color(red: 0.03, green: 0.055, blue: 0.06).opacity(0.97), location: 1)],
                                           startPoint: .top, endPoint: .bottom)
                        }
                        .offset(x: size.width * 0.23)
                        .allowsHitTesting(false).accessibilityHidden(true)
                }
        } placeholder: { audioSleevePlaceholder }
        .frame(width: side, height: side)
        .accessibilityHidden(true)
        .overlay {
            Color.clear.frame(width: side, height: side).contentShape(.rect)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Album artwork for \(playback.request.item.album ?? playback.request.item.name)")
                .accessibilityValue(playback.request.item.name)
                .accessibilityIdentifier("audioAlbumArtwork")
                .accessibilityAction(named: "Next track") { skipAudioTrack(offset: 1) }
                .accessibilityAction(named: "Previous track") { skipAudioTrack(offset: -1) }
                .gesture(AudioArtworkSwipe(onSkip: skipAudioTrack))
        }
    }

    private func listeningRoomDeck(width: CGFloat, scale: CGFloat) -> some View {
        let item = playback.request.item
        let titleSize = min(width * 0.139, 48 * scale)
        return VStack(alignment: .leading, spacing: 0) {
            audioQualityReadout.lineLimit(1).minimumScaleFactor(0.75)
            HStack(spacing: 6) {
                Text(item.name)
                    .font(.system(size: titleSize, weight: .bold))
                    .tracking(-titleSize * 0.053)
                    .lineLimit(2).minimumScaleFactor(0.7)
                    .accessibilityIdentifier("nowPlayingTitle")
                Spacer(minLength: 0)
                PhoneTrackFavorite(store: store, item: item, iconSize: max(18, 16 * scale)).id(item.id).padding(.trailing, -10)
            }
            .padding(.top, 4 * scale)
            HStack(spacing: 6) {
                Text(item.artists?.joined(separator: ", ") ?? item.albumArtist ?? "").fontWeight(.medium)
                if let album = item.album, !album.isEmpty {
                    Text("·").opacity(0.6)
                    Text(album).foregroundStyle(.white.opacity(0.76))
                }
            }
            .font(.system(size: max(14, scale * 15))).lineLimit(1)
            .padding(.top, 3 * scale)
            audioTimeline.padding(.top, 36 * scale)
            phoneAudioTransport.padding(.top, max(12, 23 * scale))
        }
        .frame(width: width)
    }

    private func expandedAudioStage(in geometry: GeometryProxy) -> some View {
        let gutter: CGFloat = geometry.size.width >= 1_100 ? 56 : 32
        let gap: CGFloat = geometry.size.width >= 1_100 ? 64 : 32
        let top = max(56, geometry.safeAreaInsets.top + 24)
        let height = max(1, geometry.size.height - top - 24)
        let columnWidth = min(520, (geometry.size.width - gutter * 2 - gap) * 0.48)
        let hasOutputStatus = audioSession.isSonos || audioSession.pendingSpeakerStop != nil || audioSession.casting.isRemoteOutput || audioSession.casting.canReturnToDevice
        // Align artwork with the prominent lyrics' first line, keeping room for controls below.
        let primaryTopInset: CGFloat = 48
        // Reserve the quality readout and its stack spacing above the output row.
        let controlsHeight: CGFloat = (hasOutputStatus ? 288 : 224) + 32 + 12
        let artworkSide = max(180, min(columnWidth, height - primaryTopInset - controlsHeight))
        return HStack(alignment: .top, spacing: gap) {
            VStack(spacing: 12) {
                expandedAudioArtwork(side: artworkSide)
                audioTimeline
                    .overlay(alignment: .bottom) {
                        Text(playback.request.methodLabel)
                            .font(.caption)
                            .foregroundStyle(.white.opacity(0.8))
                            .accessibilityIdentifier("audioPlaybackMethod")
                            .allowsHitTesting(false)
                    }
                expandedAudioTransport
                NativeMusicCastStatus(session: audioSession)
                    .font(.caption)
                if audioSession.isSonos || audioSession.pendingSpeakerStop != nil {
                    Button("Return to this device") { Task { await audioSession.returnHere() } }
                        .frame(minHeight: 44)
                        .disabled(audioSession.busy)
                        .accessibilityIdentifier("audioReturnHereButton")
                }
                if audioSession.pendingSpeakerStop != nil {
                    Button("Retry stopping remote output") { Task { await audioSession.retryStoppingSpeaker() } }
                        .frame(minHeight: 44)
                        .disabled(audioSession.busy)
                        .accessibilityIdentifier("audioRetryStoppingRemoteOutputButton")
                }
                if let error = displayedError ?? playback.syncError {
                    Text(error).font(.callout).foregroundStyle(.white)
                }
                Spacer(minLength: 0)
                expandedAudioRoutes
            }
            .frame(width: artworkSide)
            .frame(width: columnWidth)
            .frame(maxHeight: .infinity, alignment: .top)
            .padding(.top, primaryTopInset)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("audioPlayerPrimaryPane")

            VStack(alignment: .leading, spacing: 16) {
                expandedAudioIdentity
                if audioCompanion == .lyrics {
                    NativeAudioLyrics(session: audioSession, playback: playback, prominent: true)
                } else {
                    HStack {
                        Text("Play queue").font(.title2.bold())
                        Spacer()
                        Button { audioCompanion = .lyrics } label: {
                            Text("Done").frame(minWidth: 44, minHeight: 44).contentShape(.rect)
                        }
                        .accessibilityIdentifier("audioQueueDoneButton")
                    }
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 20) { audioQueueRows }
                            .padding(.vertical, 16)
                    }
                    .accessibilityIdentifier("audioQueueScreen")
                }
                HStack(spacing: 24) {
                    Spacer(minLength: 0)
                    Button { audioCompanion = .lyrics } label: {
                        Label("Lyrics", glyph: .subtitles).frame(minHeight: 44).contentShape(.rect)
                    }
                    .font(.callout.weight(audioCompanion == .lyrics ? .bold : .regular))
                    .accessibilityIdentifier("audioLyrics")
                    .accessibilityAddTraits(audioCompanion == .lyrics ? .isSelected : [])
                    .foregroundStyle(audioCompanion == .lyrics ? .white : .white.opacity(0.65))
                    Button { audioCompanion = .queue } label: {
                        Label("Queue", glyph: .queue).frame(minHeight: 44).contentShape(.rect)
                    }
                    .font(.callout.weight(audioCompanion == .queue ? .bold : .regular))
                    .accessibilityValue("\(playback.queueIndex + 1) of \(playback.queue.count)")
                    .accessibilityIdentifier("audioQueueButton")
                    .accessibilityAddTraits(audioCompanion == .queue ? .isSelected : [])
                    .foregroundStyle(audioCompanion == .queue ? .white : .white.opacity(0.65))
                }
                .font(.callout.weight(.semibold))
                .frame(minHeight: 44)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("audioPlayerCompanionPane")
        }
        .padding(.horizontal, gutter)
        .padding(.top, top)
        .padding(.bottom, 24)
        .frame(width: geometry.size.width, height: geometry.size.height)
        .background {
            CachedArtworkImage(url: store.imageURL(for: playback.request.item, maxWidth: 400)) { image in
                image.resizable().scaledToFill().blur(radius: 70).scaleEffect(1.08).opacity(0.48)
            } placeholder: { LuminaTheme.theater }
                .overlay(LuminaTheme.theater.opacity(0.74))
                .ignoresSafeArea()
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
        .overlay(alignment: .topLeading) {
            Button { finish() } label: {
                LuminaIcon(glyph: .chevronDown, size: 24)
                    .frame(width: 44, height: 44).contentShape(.rect)
            }
                .accessibilityLabel("Close player")
                .padding(.leading, gutter - 10)
                .padding(.top, max(32, geometry.safeAreaInsets.top + 8))
                .accessibilityIdentifier("closePlayerButton")
        }
        .foregroundStyle(.white)
        .buttonStyle(.plain)
        .accessibilityAction(.escape) { finish() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("audioPlayerStage")
        .sheet(isPresented: $audioOptionsPresented) { audioOptionsSheet }
        .sheet(isPresented: $audioQualityPresented) { audioQualitySheet }
    }

    private func expandedAudioArtwork(side: CGFloat) -> some View {
        CachedArtworkImage(url: store.imageURL(for: playback.request.item, maxWidth: 1_600)) { image in
            image.resizable().scaledToFit()
        } placeholder: {
            audioSleevePlaceholder
        }
        .frame(width: side, height: side)
        .clipShape(.rect(cornerRadius: 18))
        .accessibilityLabel("Album artwork for \(playback.request.item.album ?? playback.request.item.name)")
        .accessibilityValue(playback.request.item.name)
        .accessibilityIdentifier("audioAlbumArtwork")
        .accessibilityAction(named: "Next track") { skipAudioTrack(offset: 1) }
        .accessibilityAction(named: "Previous track") { skipAudioTrack(offset: -1) }
        .gesture(AudioArtworkSwipe(onSkip: skipAudioTrack))
    }

    private var expandedAudioIdentity: some View {
        VStack(alignment: .leading, spacing: 10) {
            audioQualityReadout
            Text(playback.request.item.name)
                .font(LuminaTheme.heading(42, relativeTo: .largeTitle).weight(.bold))
                .tracking(-0.75)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("nowPlayingTitle")
            HStack(spacing: 7) {
                Text(playback.request.item.artists?.joined(separator: ", ") ?? playback.request.item.albumArtist ?? "")
                    .font(.title3.weight(.semibold))
                if let album = playback.request.item.album {
                    Circle().fill(.white.opacity(0.45)).frame(width: 4, height: 4)
                    Text(album).font(.title3).foregroundStyle(.white.opacity(0.76))
                }
            }
            .lineLimit(2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var expandedAudioTransport: some View {
        HStack(spacing: 2) {
            Button { playback.cycleRepeat() } label: {
                LuminaIcon(glyph: playback.repeatMode == .one ? .repeatOne : .repeat)
                    .frame(width: 44, height: 44).contentShape(.rect)
            }
                .accessibilityLabel(playback.repeatMode.label)
                .accessibilityValue(playback.repeatMode.label)
                .accessibilityIdentifier("audioRepeatButton")
                .foregroundStyle(playback.repeatMode == .off ? .white.opacity(0.65) : LuminaTheme.brand)
            Spacer(minLength: 0)
            audioTrackTransportButtons()
            Spacer(minLength: 0)
            audioOptionsMenu
        }
        .frame(height: 64)
    }

    private func audioTrackTransportButtons(distributed: Bool = false) -> some View {
        Group {
            Button { Task { await audioSession.step(-1) } } label: {
                LuminaIcon(glyph: .previous, variant: .solid, size: 28)
                    .frame(width: 44, height: 44).contentShape(.rect)
            }
            .accessibilityLabel("Previous track")
            .disabled((!playback.hasPrevious && !audioSession.isSonos) || audioSession.busy)
            .accessibilityIdentifier("audioPreviousButton")
            if distributed { Spacer(minLength: 0) }
            Button {
                if playback.hasFinished { replay() } else { playback.togglePlayback() }
            } label: {
                LuminaIcon(glyph: playback.hasFinished || playback.errorMessage != nil ? .sync : playback.isPlaying ? .pause : .play,
                           variant: .solid, size: 32)
                    .foregroundStyle(LuminaTheme.theater)
                    .frame(width: distributed ? transportDiameter : 64, height: distributed ? transportDiameter : 64)
                    .background(Color(red: 0.98, green: 0.965, blue: 0.93), in: .circle)
                    .contentShape(.rect)
            }
            .accessibilityLabel(playback.hasFinished ? "Replay" : playback.errorMessage != nil ? "Retry" : playback.isPlaying ? "Pause" : "Play")
            .accessibilityIdentifier("audioPlayPauseButton")
            .disabled(playback.isVideoOutputUnavailable || playback.isReplaying)
            if distributed { Spacer(minLength: 0) }
            Button { Task { await audioSession.step(1) } } label: {
                LuminaIcon(glyph: .next, variant: .solid, size: 28)
                    .frame(width: 44, height: 44).contentShape(.rect)
            }
            .accessibilityLabel("Next track")
            .disabled((!playback.hasNext && !audioSession.isSonos) || audioSession.busy)
            .accessibilityIdentifier("audioNextButton")
        }
    }

    private var audioOptionsMenu: some View {
        Menu {
            Button("Listening options") { audioOptionsPresented = true }
            Button("Stop", glyph: .stop) { stopAudio() }
                .accessibilityIdentifier("audioStopButton")
        } label: {
            Label("More playback actions", glyph: .moreHorizontal)
                .labelStyle(.iconOnly).frame(width: 44, height: 44).contentShape(.rect)
        }
        .accessibilityIdentifier("audioOptionsButton")
    }

    private var expandedAudioRoutes: some View {
        HStack(spacing: 12) {
            Spacer(minLength: 0)
            NativeMusicAirPlayButton(session: audioSession)
            NativeMusicCastButton(session: audioSession)
        }
        .frame(height: 44)
    }

    private var compactAudioStage: some View {
        GeometryReader { geometry in
            ScrollView {
                VStack(spacing: 0) {
                    ZStack(alignment: .bottom) {
                        GeometryReader { artwork in
                            CachedArtworkImage(url: store.imageURL(for: playback.request.item, maxWidth: 2000)) { image in
                                image.resizable().scaledToFill()
                            } placeholder: {
                                audioSleevePlaceholder
                            }
                            .frame(width: artwork.size.width, height: artwork.size.height)
                            .clipped()
                            .contentShape(.rect)
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel("Album artwork for \(playback.request.item.album ?? playback.request.item.name)")
                            .accessibilityIdentifier("audioAlbumArtwork")
                            .accessibilityValue(playback.request.item.name)
                            .accessibilityAction(named: "Next track") { skipAudioTrack(offset: 1) }
                            .accessibilityAction(named: "Previous track") { skipAudioTrack(offset: -1) }
                            .gesture(AudioArtworkSwipe(onSkip: skipAudioTrack))
                            .simultaneousGesture(TapGesture().onEnded { revealAudioTimeline() })
                            .accessibilityAction(named: "Show track progress") { revealAudioTimeline() }
                        }
                        .ignoresSafeArea(.container, edges: [.top, .horizontal])
                        VStack(alignment: .leading, spacing: 12) {
                            if let error = displayedError {
                                Label(error, glyph: .warning)
                                    .font(.callout)
                            }
                            if let syncError = playback.syncError { Text(syncError).font(.caption) }
                            audioTimeline
                        }
                        .padding(.horizontal, 24)
                        .padding(.top, 64)
                        .padding(.bottom, 20 + geometry.safeAreaInsets.bottom)
                        .padding(.leading, -geometry.safeAreaInsets.leading)
                        .padding(.trailing, -geometry.safeAreaInsets.trailing)
                        .background {
                            LinearGradient(colors: [.clear, .black.opacity(0.88)], startPoint: .top, endPoint: .bottom)
                                .ignoresSafeArea(.container, edges: .horizontal)
                        }
                        .opacity(showsAudioTimeline ? 1 : 0)
                        .allowsHitTesting(showsAudioTimeline)
                        .accessibilityHidden(!showsAudioTimeline)
                    }
                    .frame(height: geometry.size.height + geometry.safeAreaInsets.bottom)
                    VStack(alignment: .leading, spacing: 24) {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(playback.request.item.name)
                                .font(LuminaTheme.heading(30, relativeTo: .title))
                                .accessibilityIdentifier("nowPlayingTitle")
                            Text(playback.request.item.artists?.joined(separator: ", ") ?? playback.request.item.albumArtist ?? "")
                                .font(.title3)
                                .foregroundStyle(.secondary)
                            if let album = playback.request.item.album {
                                Text(album).foregroundStyle(.secondary)
                            }
                        }
                        Text(playback.request.methodLabel).font(.caption).foregroundStyle(.secondary)
                            .accessibilityIdentifier("audioPlaybackMethod")
                        NativeAudioOptions(session: audioSession, playback: playback)
                    }
                    .frame(maxWidth: 1120, alignment: .leading)
                    .padding(24)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(LuminaTheme.theater.ignoresSafeArea(.container, edges: .horizontal))
                }
            }
            .scrollClipDisabled()
        }
        .foregroundStyle(.white)
        .accessibilityIdentifier("audioPlayerStage")
        .task(id: playback.request.id) { revealAudioTimeline() }
        .onDisappear { audioTimelineHideTask?.cancel() }
    }

    private var showsAudioTimeline: Bool {
        audioTimelineVisible || displayedError != nil || playback.syncError != nil
    }

    func revealAudioTimeline() {
        audioTimelineHideTask?.cancel()
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { audioTimelineVisible = true }
        guard !audioIsScrubbing, !UIAccessibility.isVoiceOverRunning else { return }
        audioTimelineHideTask = Task {
            do { try await Task.sleep(for: .seconds(1)) } catch { return }
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.25)) { audioTimelineVisible = false }
        }
    }

    func finishAudioScrubbing() {
        audioIsScrubbing = false
        revealAudioTimeline()
    }

    #endif
}

#if os(iOS)
private struct SystemMusicVolume: UIViewRepresentable {
    func makeUIView(context: Context) -> MPVolumeView {
        let volume = MPVolumeView()
        volume.showsRouteButton = false
        volume.setVolumeThumbImage(MusicVolumeControl.thumb, for: .normal)
        volume.tintColor = .white
        volume.accessibilityIdentifier = "audioSystemVolume"
        return volume
    }

    func updateUIView(_ view: MPVolumeView, context: Context) {}
}

private struct PhoneTrackFavorite: View {
    let store: LuminaStore
    let item: MediaItem
    var iconSize: CGFloat = 21
    @State private var favorite: Bool?
    @State private var saving = false
    @State private var failed = false

    var body: some View {
        Button {
            saving = true
            Task {
                defer { saving = false }
                do {
                    let updated = try await store.updateItemState(item: item, favorite: favorite != true)
                    favorite = updated.userData?.isFavorite
                } catch { failed = true }
            }
        } label: {
            Image(systemName: favorite == true ? "heart.fill" : "heart")
                .font(.system(size: iconSize, weight: .regular))
                .foregroundStyle(favorite == true ? LuminaTheme.brand : .white)
                .frame(width: 44, height: 44).contentShape(.rect)
        }
        .accessibilityLabel(favorite == true ? "Remove favorite" : "Add favorite")
        .accessibilityIdentifier("audioFavoriteButton")
        .disabled(saving || favorite == nil || store.isOffline)
        .alert("Couldn’t update favorite", isPresented: $failed) { Button("OK") {} }
        .task {
            guard !store.isOffline else { return }
            if let details = try? await store.loadItem(item, useCache: true) {
                favorite = details.userData?.isFavorite ?? false
            }
        }
    }
}

private struct PhoneAudioOutput: View {
    let session: NativeAudioSession
    @State private var presented = false
    @State private var route = "iPhone"
    @State private var headphones = false

    var body: some View {
        Button { presented = true } label: {
            HStack(spacing: 8) {
                Image(systemName: session.isSonos || session.isRemoteOutput ? "hifispeaker" : headphones ? "headphones" : "speaker.wave.2")
                    .font(.body)
                Text(session.isSonos ? "Sonos" : session.isRemoteOutput ? "Cast" : route)
                    .font(.footnote.weight(.medium)).lineLimit(1)
                Image(systemName: "chevron.right").font(.caption2)
            }
            .frame(minHeight: 44).contentShape(.rect)
        }
        .accessibilityIdentifier("audioOutputButton")
        .onAppear(perform: refresh)
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification)) { _ in refresh() }
        .sheet(isPresented: $presented) {
            VStack(spacing: 18) {
                HStack {
                    Text("Audio output").font(.headline)
                    Spacer()
                    Button("Done") { presented = false }.accessibilityIdentifier("audioOutputDone")
                }.padding(.horizontal, 24)
                HStack(spacing: 48) {
                    VStack { NativeMusicAirPlayButton(session: session); Text("AirPlay") }
                    VStack { NativeMusicCastButton(session: session); Text("Cast") }
                }
            }
            .presentationDetents([.height(200)])
            .presentationDragIndicator(.visible)
            .preferredColorScheme(.dark)
        }
    }

    private func refresh() {
        guard let output = AVAudioSession.sharedInstance().currentRoute.outputs.first else { return }
        route = output.portName
        headphones = [.headphones, .bluetoothA2DP, .bluetoothHFP, .bluetoothLE].contains(output.portType)
    }
}
#endif
