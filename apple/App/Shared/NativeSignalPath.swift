import AVFoundation
import LuminaCore
import SwiftUI

extension PlaybackScreen {
    private var signalSource: String {
        guard audioSession.tracks.indices.contains(playback.queueIndex) else { return "Source format unavailable" }
        let track = audioSession.tracks[playback.queueIndex]
        let fields = [track.codec?.uppercased(), track.bitDepth.map { "\($0)-bit" },
                      track.sampleRate.map { "\((Double($0) / 1_000).formatted()) kHz" },
                      track.channels.map { $0 == 2 ? "Stereo" : "\($0) channels" }]
        let summary = fields.compactMap { $0 }.joined(separator: " · ")
        return summary.isEmpty ? "Source format unavailable" : summary
    }

    private var signalDestination: String {
        if audioSession.isSonos {
            return audioSession.speakers.first { $0.id == audioSession.snapshot.activeOutput.speakerID }?.name ?? "Sonos"
        }
        if audioSession.isRemoteOutput { return "Remote output" }
        return AVAudioSession.sharedInstance().currentRoute.outputs.first?.portName ?? "Device output"
    }

    private func signalStep<Detail: View>(_ name: String, glyph: LuminaGlyph,
                                          @ViewBuilder detail: () -> Detail) -> some View {
        HStack(alignment: .top, spacing: 16) {
            LuminaIcon(glyph: glyph, size: 19)
                .foregroundStyle(LuminaTheme.brand)
                .frame(width: 36, height: 36)
                .overlay(Circle().stroke(LuminaTheme.brand.opacity(0.55)))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 5) {
                Text(name).font(.headline)
                detail().font(.subheadline).foregroundStyle(.secondary)
            }
        }
    }

    var audioQualitySheet: some View {
        let item = playback.request.item
        let remote = audioSession.isSonos || audioSession.isRemoteOutput
        let device = AVAudioSession.sharedInstance()
        return NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    HStack(spacing: 14) {
                        CachedArtworkImage(url: store.imageURL(for: item, maxWidth: 200)) { image in
                            image.resizable().scaledToFill()
                        } placeholder: { LuminaTheme.theater }
                        .frame(width: 58, height: 58).clipShape(RoundedRectangle(cornerRadius: 5))
                        VStack(alignment: .leading, spacing: 3) {
                            Text(item.name).font(.headline)
                            Text([item.artists?.joined(separator: ", ") ?? item.albumArtist, item.album]
                                .compactMap { $0 }.joined(separator: " · ")).foregroundStyle(.secondary)
                        }
                    }
                    Divider()
                    signalStep("Source recording", glyph: .album) {
                        Text(signalSource).accessibilityIdentifier("audioSourceQuality")
                    }
                    signalStep("Playback", glyph: .audioTracks) {
                        if remote {
                            Text("Processing is controlled by the receiver.")
                        } else if let quality = audioSession.playbackQuality {
                            Text(quality.playback.summary).accessibilityIdentifier("audioPlaybackFormat")
                            if quality.processed != nil {
                                Text("Local processing · input \(quality.input.summary)")
                            } else {
                                Text(playback.request.methodLabel == "Compatible audio" ? "Compatible stream" : "Original stream")
                            }
                            Text(audioSession.processingSummary)
                                .accessibilityIdentifier("audioActiveProcessing")
                            if audioSession.playbackMode == .decoded {
                                if audioSession.equalizer.isActive { Text("Equalizer active") }
                                if audioSession.crossfadeSeconds < 0 {
                                    Text("Adaptive transitions selected")
                                } else if audioSession.crossfadeSeconds > 0 {
                                    Text("Crossfade selected · \(Int(audioSession.crossfadeSeconds)) seconds")
                                }
                            }
                        } else { Text("Waiting for playback format…") }
                    }
                    signalStep(signalDestination, glyph: .airplay) {
                        #if os(iOS)
                        if audioSession.matchSampleRate && !remote {
                            Text(audioSession.rateMatching.status)
                        }
                        #endif
                        if remote || device.sampleRate <= 0 {
                            Text("Output rate unknown")
                        } else {
                            Text("System output · \((device.sampleRate / 1_000).formatted()) kHz · \(device.outputNumberOfChannels) channels")
                        }
                    }
                    Divider()
                    if !remote && playback.isPlaying && audioSession.playbackMode == .decoded {
                        NativeMusicLevels(session: audioSession)
                    }
                    Text(remote ? "The receiver does not report its final output format. Source quality describes the original file." :
                            "The system or receiver may convert audio. The system rate does not confirm the final DAC format.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                .frame(maxWidth: 760, alignment: .leading).padding(26)
            }
            .background(LuminaTheme.theater)
            .navigationTitle("Signal path")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { audioQualityPresented = false } } }
        }
        .preferredColorScheme(.dark)
        .accessibilityIdentifier("audioQualitySheet")
    }
}
