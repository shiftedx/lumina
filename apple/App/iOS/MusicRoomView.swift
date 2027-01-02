import Foundation
import LuminaCore
import SwiftUI

@MainActor
struct MusicRoomView: View {
    let playback: PlaybackModel
    private let controller: MusicRoomController

    init(session: NativeAudioSession, playback: PlaybackModel) {
        self.playback = playback
        controller = session.roomController
    }

    var body: some View {
        MusicRoomPanel(controller: controller, playback: playback)
            .tint(LuminaTheme.brand)
            .accessibilityIdentifier("musicRoomView")
            .onAppear { controller.activate() }
    }
}

private struct MusicRoomPanel: View {
    let controller: MusicRoomController
    let playback: PlaybackModel

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let membership = controller.membership {
                MusicRoomActivePanel(controller: controller, playback: playback, membership: membership)
            } else {
                MusicRoomJoinPanel(controller: controller)
            }
            if controller.isWorking {
                ProgressView()
                    .controlSize(.small)
                    .accessibilityLabel("Listening room is working")
            }
            if let errorMessage = controller.errorMessage {
                Text(errorMessage)
                    .font(.callout)
                    .foregroundStyle(.red)
                    .accessibilityIdentifier("musicRoomError")
            }
            if let statusMessage = controller.statusMessage {
                Text(statusMessage)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("musicRoomStatus")
            }
        }
        .padding(.vertical, 8)
    }
}

private struct MusicRoomJoinPanel: View {
    let controller: MusicRoomController

    var body: some View {
        @Bindable var controller = controller
        VStack(alignment: .leading, spacing: 14) {
            Text("Create a room to share what you are listening to, or join a household member with their code.")
                .font(.callout)
                .foregroundStyle(.secondary)

            Button("Create listening room") {
                Task { await controller.createRoom() }
            }
            .buttonStyle(.borderedProminent)
            .disabled(controller.isWorking)
            .accessibilityIdentifier("musicRoomCreateButton")

            Divider()

            Text("Join a room")
                .font(.subheadline.weight(.semibold))
            HStack(spacing: 10) {
                TextField("ABC123", text: $controller.joinCode)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .keyboardType(.asciiCapable)
                    .textFieldStyle(.roundedBorder)
                    .onChange(of: controller.joinCode) { _, value in
                        let filtered = String(value.uppercased().filter { $0.isASCII && ($0.isLetter || $0.isNumber) }.prefix(6))
                        if filtered != value { controller.joinCode = filtered }
                    }
                    .accessibilityLabel("Listening room code")
                    .accessibilityIdentifier("musicRoomCodeField")
                Button("Join room") {
                    Task { await controller.joinRoom() }
                }
                .buttonStyle(.bordered)
                .disabled(controller.isWorking || controller.joinCode.count != 6)
                .accessibilityIdentifier("musicRoomJoinButton")
            }
        }
    }
}

private struct MusicRoomActivePanel: View {
    let controller: MusicRoomController
    let playback: PlaybackModel
    let membership: MusicRoomMembership

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .firstTextBaseline) {
                Label(membership.role == .host ? "Hosting" : "Joined as follower", systemImage: membership.role == .host ? "person.2.fill" : "person.2")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                if membership.role == .host {
                    Button("End room", role: .destructive) {
                        Task { await controller.endRoom() }
                    }
                    .disabled(controller.isWorking)
                    .accessibilityIdentifier("musicRoomEndButton")
                } else {
                    Button("Leave room", role: .destructive) {
                        controller.leaveRoom()
                    }
                    .disabled(controller.isWorking)
                    .accessibilityIdentifier("musicRoomLeaveButton")
                }
            }

            if membership.role == .host, let code = membership.code {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Share this code")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(verbatim: code)
                        .font(.title2.monospaced().weight(.semibold))
                        .accessibilityLabel("Listening room code \(code)")
                        .accessibilityIdentifier("musicRoomCode")
                }
            }

            if let track = membership.snapshot.track {
                MusicRoomTrackSummary(track: track, isPlaying: membership.snapshot.isPlaying,
                                      position: membership.snapshot.projectedPosition())
            } else {
                Text("The host has not selected a track.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }

            if membership.role == .follower {
                if controller.needsFollowerPlayback {
                    Button("Play host track") {
                        Task { await controller.followRoomTrack() }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(controller.isWorking)
                    .accessibilityIdentifier("musicRoomFollowButton")
                } else if membership.snapshot.track != nil {
                    Button("Sync with host") {
                        Task { await controller.followRoomTrack() }
                    }
                    .buttonStyle(.bordered)
                    .disabled(controller.isWorking)
                    .accessibilityIdentifier("musicRoomSyncButton")
                }

                if !controller.suggestionCandidates.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Suggest a song")
                            .font(.subheadline.weight(.semibold))
                        ForEach(controller.suggestionCandidates) { track in
                            Button {
                                Task { await controller.suggest(track) }
                            } label: {
                                MusicRoomActionRow(title: track.title, subtitle: track.artist, actionTitle: "Suggest")
                            }
                            .disabled(controller.isWorking)
                            .accessibilityIdentifier("musicRoomSuggestButton-\(track.id)")
                        }
                    }
                }
            }

            if !membership.snapshot.suggestions.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Suggestions")
                        .font(.subheadline.weight(.semibold))
                    ForEach(membership.snapshot.suggestions) { suggestion in
                        HStack(spacing: 10) {
                            MusicRoomActionRow(title: suggestion.track.title, subtitle: suggestion.track.artist,
                                               actionTitle: nil)
                            if membership.role == .host {
                                Button("Play") {
                                    Task { await controller.playSuggestion(suggestion) }
                                }
                                .buttonStyle(.bordered)
                                .disabled(controller.isWorking)
                                .accessibilityIdentifier("musicRoomPlaySuggestionButton-\(suggestion.id)")
                            }
                        }
                    }
                }
            }
        }
    }
}

private struct MusicRoomTrackSummary: View {
    let track: MusicTrack
    let isPlaying: Bool
    let position: Double

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(isPlaying ? "Playing now" : "Paused")
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(track.title)
                .font(.body.weight(.medium))
            Text([track.artist, track.album].filter { !$0.isEmpty }.joined(separator: " · "))
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(formatPosition(position))
                .font(.caption2.monospacedDigit())
                .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(track.title), \(track.artist), \(isPlaying ? "playing" : "paused")")
        .accessibilityValue(formatPosition(position))
        .accessibilityIdentifier("musicRoomCurrentTrack")
    }
}

private struct MusicRoomActionRow: View {
    let title: String
    let subtitle: String
    let actionTitle: String?

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .lineLimit(1)
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            if let actionTitle { Text(actionTitle).font(.caption.weight(.semibold)) }
        }
        .contentShape(.rect)
    }
}

private func formatPosition(_ seconds: Double) -> String {
    let value = max(0, Int(seconds.rounded(.down)))
    return String(format: "%d:%02d", value / 60, value % 60)
}
