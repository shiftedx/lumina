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
    #if LUMINA_UI_TESTING
    var systemArtworkProbeValue: String {
        let info = MPNowPlayingInfoCenter.default().nowPlayingInfo
        guard let mediaType = info?[MPNowPlayingInfoPropertyMediaType] as? NSNumber,
              mediaType.uintValue == MPNowPlayingInfoMediaType.audio.rawValue,
              let artwork = info?[MPMediaItemPropertyArtwork] as? MPMediaItemArtwork,
              let image = artwork.image(at: CGSize(width: 32, height: 32)),
              image.size.width > 0, image.size.height > 0, image.cgImage != nil else { return "Missing" }
        return info?[MPMediaItemPropertyTitle] as? String ?? "Missing title"
    }
    #endif

    var audioHorizontalInset: CGFloat {
        #if os(tvOS)
        80
        #else
        24
        #endif
    }
    var videoHorizontalInset: CGFloat {
        #if os(tvOS)
        64
        #else
        20
        #endif
    }
    var videoVerticalInset: CGFloat {
        #if os(tvOS)
        48
        #else
        16
        #endif
    }
    #if os(tvOS)
    var tvAudioControlBand: some View {
        VStack(spacing: 18) {
            Button("Queue", glyph: .queue) { queuePresented = true }
                .labelStyle(.iconOnly)
                .accessibilityValue(playback.queue.isEmpty ? "Empty" : "\(playback.queueIndex + 1) of \(playback.queue.count)")
                .accessibilityIdentifier("audioQueueButton")
                .disabled(playback.queue.isEmpty)
                .focused($focusedAudioControl, equals: .queue)
                .onMoveCommand { direction in
                    if direction == .up { focusedAudioControl = .artwork }
                }
            audioPlayPauseButton
                .focused($focusedAudioControl, equals: .playPause)
            audioRepeatButton
                .labelStyle(.iconOnly)
                .focused($focusedAudioControl, equals: .repeatMode)
            Button("Stop", glyph: .stop, variant: .solid) { stopAudio() }
                .labelStyle(.iconOnly)
                .accessibilityIdentifier("audioStopButton")
                .focused($focusedAudioControl, equals: .stop)
                .onMoveCommand { direction in
                    if direction == .down { focusedAudioControl = .timeline }
                }
        }
        .font(.title2)
        .buttonStyle(LuminaQuietActionStyle(mediaOverlay: true))
        .focusSection()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("audioControlBand")
    }
    #endif

    var audioTimeline: some View {
        #if os(tvOS)
        TVMusicTimeline(elapsed: playback.elapsedSeconds, duration: playback.request.item.durationSeconds,
                        occurrence: "\(playback.queueIndex):\(playback.request.item.id)",
                        waveform: displayedAudioWaveform,
                        focused: focusedAudioControl == .timeline,
                        seek: { playback.seek(to: $0) },
                        up: { focusedAudioControl = .artwork },
                        down: { audioOptionsFocusRequest += 1 },
                        exitPlayer: { handleExitCommand() })
            .focused($focusedAudioControl, equals: .timeline)
            .accessibilityIdentifier("audioTimeline")
        #else
        VStack(spacing: 8) {
            MusicTimeline(elapsed: playback.elapsedSeconds, duration: playback.request.item.durationSeconds,
                          waveform: displayedAudioWaveform,
                          onEditing: { editing in
                if editing {
                    audioIsScrubbing = true
                    revealAudioTimeline()
                } else {
                    finishAudioScrubbing()
                }
            }, seek: { playback.seek(to: $0) })
            .id("\(playback.queueIndex):\(playback.request.item.id)")
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("audioTimeline")
        #endif
    }

    @ViewBuilder var audioHeaderActions: some View {
        Button("Queue", glyph: .queue) { queuePresented = true }
            .labelStyle(.iconOnly)
            .accessibilityIdentifier("audioQueueButton")
        audioPlayPauseButton
        audioRepeatButton.labelStyle(.iconOnly)
        #if os(iOS)
        NativeMusicAirPlayButton(session: audioSession)
        NativeMusicCastButton(session: audioSession)
        #endif
        Button("Stop", glyph: .stop, variant: .solid) { stopAudio() }
            .labelStyle(.iconOnly)
            .accessibilityIdentifier("audioStopButton")
    }

    private var audioPlayPauseButton: some View {
        Button {
            if playback.hasFinished { replay() } else { playback.togglePlayback() }
        } label: {
            if playback.errorMessage != nil {
                Label("Retry", glyph: .sync)
            } else if playback.hasFinished {
                Label("Replay", systemImage: "arrow.counterclockwise")
            } else {
                Label(playback.isPlaying ? "Pause" : "Play",
                      glyph: playback.isPlaying ? .pause : .play, variant: .solid)
            }
        }
        .labelStyle(.iconOnly)
        .accessibilityIdentifier("audioPlayPauseButton")
        .disabled(playback.isVideoOutputUnavailable || playback.isReplaying || (playback.hasFinished && playback.isSwitchingVideoStream))
    }

    var audioRepeatButton: some View {
        Button(playback.repeatMode.label,
               glyph: playback.repeatMode == .one ? .repeatOne : .repeat) { playback.cycleRepeat() }
            .accessibilityValue(playback.repeatMode.label)
            .accessibilityIdentifier("audioRepeatButton")
    }

    func skipAudioTrack(offset: Int) {
        guard !playback.isReplaying, offset > 0 ? playback.hasNext : playback.hasPrevious else { return }
        Task { await playback.playQueued(offset: offset) }
    }

    var audioQueue: some View {
        VStack(spacing: 16) {
            HStack {
                Text("Play queue").font(.title2.bold())
                Spacer()
                Button("Done") { queuePresented = false }
                    .accessibilityIdentifier("audioQueueDoneButton")
            }
            .padding(.horizontal)
            #if os(tvOS)
            // Keep the artwork rail compact and expose remote shortcuts as buttons in Queue.
            HStack(spacing: 24) {
                Button("Previous track", glyph: .previous) { skipAudioTrack(offset: -1) }
                    .disabled(!playback.hasPrevious || playback.isReplaying)
                    .accessibilityIdentifier("audioPreviousButton")
                Button("Back 15 seconds") { playback.seek(to: max(0, playback.elapsedSeconds - 15)) }
                    .accessibilityIdentifier("audioSeekBackwardButton")
                Button("Forward 15 seconds") {
                    playback.seek(to: min(playback.request.item.durationSeconds, playback.elapsedSeconds + 15))
                }
                .disabled(playback.request.item.durationSeconds <= 0)
                .accessibilityIdentifier("audioSeekForwardButton")
                Button("Next track", glyph: .next) { skipAudioTrack(offset: 1) }
                    .disabled(!playback.hasNext || playback.isReplaying)
                    .accessibilityIdentifier("audioNextButton")
            }
            .font(.caption)
            .buttonStyle(LuminaQuietActionStyle(mediaOverlay: true))
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    audioQueueRows
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal)
                .padding(.vertical, 24)
            }
            .buttonStyle(LuminaQuietActionStyle())
            .focusSection()
            #else
            List {
                audioQueueRows
            }
            .listStyle(.plain)
            #endif
        }
        #if os(tvOS)
        .frame(width: 1000, height: 650)
        #endif
        .padding(.vertical)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("audioQueueScreen")
        #if os(tvOS)
        .onExitCommand { queuePresented = false }
        #endif
    }

    @ViewBuilder var audioQueueRows: some View {
        if audioSession.conflict != nil {
            Text("The shared queue changed. Choose which queue to keep.")
            Button("Use server") { Task { await audioSession.useServerSession() } }
                .accessibilityIdentifier("audioQueueUseServer")
            Button("Keep this device") { Task { await audioSession.keepDeviceSession() } }
                .accessibilityIdentifier("audioQueueKeepDevice")
        } else if let summary = audioSession.snapshot.undoSummary {
            Button("Undo · \(summary)") { Task { await audioSession.undoQueueEdit() } }
                .disabled(!audioSession.canUndoQueueEdit)
                .accessibilityLabel("Undo queue edit, \(summary)")
                .accessibilityIdentifier("audioQueueUndoMove")
        }
        if let message = audioSession.message {
            Text(message).accessibilityIdentifier("audioQueueMessage")
        }
        ForEach(Array(audioSession.pendingEntries.enumerated()), id: \.offset) { _, entry in
            Text("\(entry.name ?? "Requested album") · \(entry.message ?? "Waiting for import")")
        }
        if audioSession.hasUpcomingRecommendations {
            Button("Remove upcoming recommendations") { audioSession.removeUpcomingRecommendations() }
                .disabled(!audioSession.canMoveUpcoming)
        }
        let canMove = audioSession.canMoveUpcoming
        ForEach(playback.queueRows) { row in
            let index = row.index
            let item = row.item
            HStack(spacing: 16) {
                Button {
                    Task { await playback.playOccurrence(row.id) }
                } label: {
                    HStack(spacing: 16) {
                        LuminaIcon(glyph: index == playback.queueIndex ? .volumeHigh : .music,
                                   variant: .solid, size: 20)
                        VStack(alignment: .leading) {
                            Text(item.name)
                            Text(audioSession.queueOrigin(at: index)).font(.caption).foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .disabled(playback.isReplaying || audioSession.isSonos || audioSession.isRemoteOutput)
                .accessibilityIdentifier(row.accessibilityID)
                if index > playback.queueIndex {
                    Menu {
                        Button("Play next") { playback.moveOccurrence(row.id) }
                        Button("Move up") { playback.moveOccurrence(row.id, offset: -1) }
                            .disabled(index == playback.queueIndex + 1)
                        Button("Move down") { playback.moveOccurrence(row.id, offset: 1) }
                            .disabled(index == playback.queue.count - 1)
                        Button("Remove from queue", role: .destructive) { playback.removeOccurrence(row.id) }
                    } label: {
                        Label("Track actions", glyph: .moreHorizontal)
                    }
                    .labelStyle(.iconOnly)
                    .disabled(!canMove)
                }
            }
        }
    }

    func finish() {
        if let onVideoDismiss { onVideoDismiss(); return }
        if !playback.request.item.isAudio { playback.close() }
        dismiss()
    }

    func finishAndReturnHome() {
        playback.close()
        finish()
        onReturnHome()
    }

    func finishAfterPresenceTimeout() {
        guard let onAutoplayStandby else { finishAndReturnHome(); return }
        playback.close()
        finish()
        onAutoplayStandby()
    }

    func stopAudio() {
        audioSession.stop()
        dismiss()
    }

    func replay() {
        Task { await playback.replay() }
    }


}

/// The expensive bar geometry is keyed only by the fixed waveform and its laid-out size.
/// Playback progress changes the clipping rectangle, never the 256-bar path.
@MainActor
private final class MusicWaveformPathCache {
    static let shared = MusicWaveformPathCache()
    private let paths = NSCache<NSString, MusicWaveformPath>()

    private init() { paths.countLimit = 48 }

    func path(for waveform: MusicWaveform, size: CGSize) -> Path {
        let width = max(0, size.width.rounded())
        let height = max(0, size.height.rounded())
        let key = "\(waveform.visualCacheKey)|\(Int(width))x\(Int(height))" as NSString
        if let cached = paths.object(forKey: key) { return cached.path }
        guard width > 0, height > 0 else { return Path() }
        var path = Path()
        let step = width / CGFloat(waveform.peaks.count)
        let barWidth = min(3, max(1, step * 0.58))
        for (index, peak) in waveform.peaks.enumerated() {
            let magnitude = max(0.10, CGFloat(peak) / 255)
            let barHeight = max(2, height * magnitude)
            let rect = CGRect(x: CGFloat(index) * step + (step - barWidth) / 2,
                              y: (height - barHeight) / 2, width: barWidth, height: barHeight)
            path.addPath(Path(roundedRect: rect, cornerRadius: min(barWidth, barHeight) / 2))
        }
        paths.setObject(MusicWaveformPath(path), forKey: key)
        return path
    }
}

@MainActor
private final class MusicWaveformPath {
    let path: Path
    init(_ path: Path) { self.path = path }
}

private struct MusicWaveformProgressClip: Shape {
    let progress: Double
    func path(in rect: CGRect) -> Path {
        let value = progress.isFinite ? min(1, max(0, progress)) : 0
        return Path(CGRect(x: rect.minX, y: rect.minY, width: rect.width * value, height: rect.height))
    }
}

struct MusicWaveformView: View {
    let waveform: MusicWaveform
    let progress: Double

    var body: some View {
        GeometryReader { geometry in
            let path = MusicWaveformPathCache.shared.path(for: waveform, size: geometry.size)
            ZStack {
                Canvas { context, _ in
                    context.fill(path, with: .color(.white.opacity(0.30)))
                }
                Canvas { context, _ in
                    context.fill(path, with: .color(LuminaTheme.brand))
                }
                .clipShape(MusicWaveformProgressClip(progress: progress))
            }
        }
        .accessibilityHidden(true)
    }
}

#if os(tvOS)
private struct TVMusicTimeline: View {
    let elapsed: Double
    let duration: Double
    let occurrence: String
    let waveform: MusicWaveform?
    let focused: Bool
    let seek: (Double) -> Void
    let up: () -> Void
    let down: () -> Void
    let exitPlayer: () -> Void
    @State private var preview: Double?

    private func adjust(_ delta: Double) {
        guard duration > 0 else { return }
        preview = min(duration, max(0, (preview ?? elapsed) + delta))
    }

    var body: some View {
        let seconds = preview ?? elapsed
        let current = Duration.seconds(seconds).formatted(.time(pattern: .minuteSecond))
        let total = Duration.seconds(duration).formatted(.time(pattern: .minuteSecond))
        Button {
            guard let target = preview else { return }
            preview = nil
            seek(target)
        } label: {
            VStack(spacing: 8) {
                if let waveform {
                    MusicWaveformView(waveform: waveform, progress: duration > 0 ? seconds / duration : 0)
                        .frame(height: 36)
                } else {
                    ProgressView(value: min(seconds, max(1, duration)), total: max(1, duration))
                        .tint(focused ? .white : LuminaTheme.brand)
                        .frame(height: 36)
                }
                HStack {
                    Text(current)
                    Spacer()
                    if focused {
                        Text(preview == nil ? "Left or Right to preview" : "Select to seek · Back to cancel")
                        Spacer()
                    }
                    Text(total)
                }
                .font(.caption.monospacedDigit()).foregroundStyle(.white.opacity(0.8))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(focused ? .white.opacity(0.1) : .clear,
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .focusEffectDisabled()
        .onChange(of: occurrence) { preview = nil }
        .onChange(of: focused) { if !focused { preview = nil } }
        .onExitCommand {
            if preview != nil { preview = nil } else { exitPlayer() }
        }
        .onMoveCommand { direction in
            switch direction {
            case .left: adjust(-15)
            case .right: adjust(15)
            case .up: preview = nil; up()
            case .down: preview = nil; down()
            default: break
            }
        }
        .accessibilityLabel("Track position")
        .accessibilityValue(preview == nil ? "\(current) of \(total)" : "Preview \(current) of \(total)")
        .accessibilityHint("Adjust to preview, select to seek, or press Back to cancel.")
        .accessibilityAdjustableAction { adjust($0 == .increment ? 15 : -15) }
    }
}
#endif
