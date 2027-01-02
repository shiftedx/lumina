import LuminaCore
import UIKit

/// Both music and reader checkpoints must surrender their assertion when iOS expires it.
@MainActor
enum NativeBackgroundCheckpoint {
    static func run(name: String, onExpiration: @escaping @MainActor () -> Void = {},
                    operation: @escaping @MainActor () async -> Void) async {
        var identifier = UIBackgroundTaskIdentifier.invalid
        let work = ExpiringBackgroundWork {
            guard identifier != .invalid else { return }
            UIApplication.shared.endBackgroundTask(identifier)
            identifier = .invalid
        }
        identifier = UIApplication.shared.beginBackgroundTask(withName: name) {
            work.expire()
            onExpiration()
        }
        guard identifier != .invalid else { work.expire(); return }
        work.start(operation)
        await work.wait()
    }
}

extension NativeAudioSession {
    var isSonos: Bool { snapshot.activeOutput.kind == "sonos" && snapshot.activeOutput.ticketID != nil }
    var isRemoteOutput: Bool {
        #if os(iOS)
        casting.isRemoteOutput || casting.canReturnToDevice
        #else
        false
        #endif
    }
    var repeatMode: String { snapshot.repeatMode }
    var pendingEntries: [MusicQueueEntry] { snapshot.entries.filter { $0.state != nil && $0.state != "playable" } }

    #if LUMINA_UI_TESTING
    func uiTestingTVRestoreFailureKind(_ error: Error) -> String {
        let error = error as NSError
        switch error.domain {
        case NSURLErrorDomain:
            return "url-\(error.code)"
        case NSPOSIXErrorDomain:
            return "posix-\(error.code)"
        default:
            return "other"
        }
    }

    func uiTestingTVRestoreCancellationMarker() -> String {
        "taskcancelled=\(Task.isCancelled ? 1 : 0)"
    }
    #endif

    func connectivityDidChange() {
        if store?.isOffline == true {
            cancelContinuation()
            lyricsTask?.cancel()
            statusTask?.cancel()
            syncTask?.cancel(); syncTask = nil
            lyricsLoading = false
        } else {
            Task { await refreshSharedQueue() }
        }
    }

    func enterBackground() {
        isForeground = false
        lyricsTask?.cancel(); lyricsTask = nil
        lyricsLoading = false
        statusTask?.cancel(); statusTask = nil
    }

    func resumeAfterActivation() {
        isForeground = true
        enforceSleepDeadline()
        if isSonos { startStatusPolling() }
        if playback != nil, lyrics?.refreshing != false { loadLyrics() }
    }

    func flushCheckpoint() async {
        guard let store, identity == store.music.sessionIdentity else { return }
        persist()
        await NativeBackgroundCheckpoint.run(name: "Music checkpoint") {
            await store.music.flushCheckpoint()
        }
    }
}
