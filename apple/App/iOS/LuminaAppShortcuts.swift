import AppIntents
import LuminaCore

struct BrowseLuminaMusicIntent: AppIntent {
    static let title: LocalizedStringResource = "Browse Lumina Music"
    static let description = IntentDescription("Open Lumina's music library using the existing signed-in session.")
    static let openAppWhenRun = true
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresLocalDeviceAuthentication

    func perform() async throws -> some IntentResult {
        try await LuminaPhoneSystemSession.shared.requestMusicLibrary()
        return .result(dialog: "Lumina is ready to browse music.")
    }
}

struct PlayLuminaMusicIntent: AudioPlaybackIntent {
    static let title: LocalizedStringResource = "Play Lumina Music"
    static let description = IntentDescription("Search the connected Lumina music library and start native playback.")
    static let openAppWhenRun = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresLocalDeviceAuthentication

    @Parameter(title: "Music", requestValueDialog: "What should Lumina play?")
    var query: String

    static var parameterSummary: some ParameterSummary {
        Summary("Play \(\.$query) in Lumina")
    }

    func perform() async throws -> some IntentResult {
        let track = try await LuminaPhoneSystemSession.shared.play(search: query)
        return .result(dialog: "Playing \(track.title) by \(track.artist) in Lumina.")
    }
}

struct LuminaAppShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: BrowseLuminaMusicIntent(),
            phrases: [
                "Browse music in \(.applicationName)",
                "Open music in \(.applicationName)",
            ],
            shortTitle: "Browse music",
            systemImageName: "music.note.list"
        )
        AppShortcut(
            intent: PlayLuminaMusicIntent(),
            phrases: [
                "Play music in \(.applicationName)",
                "Listen to music in \(.applicationName)",
            ],
            shortTitle: "Play music",
            systemImageName: "play.circle.fill"
        )
    }

    static let shortcutTileColor: ShortcutTileColor = .teal
}
