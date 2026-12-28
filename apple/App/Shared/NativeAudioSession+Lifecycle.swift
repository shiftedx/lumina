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
    private func hasCurrentAudioOwner() -> Bool {
        guard let identity else { return false }
        guard identity == store?.music.sessionIdentity else {
            stop()
            if let store { restoreFromRoot(store: store) }
            return false
        }
        return true
    }

    func connectivityDidChange() {
        guard hasCurrentAudioOwner() else { return }
        if store?.isOffline == true {
            cancelContinuation()
            lyricsTask?.cancel()
            statusTask?.cancel()
            syncTask?.cancel(); syncTask = nil
            lyricsLoading = false
        } else {
            Task { [weak self, owner = identity] in
                guard let self, self.identity == owner, self.hasCurrentAudioOwner() else { return }
                await self.refreshSharedQueue()
            }
        }
    }

    func enterBackground() {
        rememberBackgroundOutputs()
        isForeground = false
        guard hasCurrentAudioOwner() else { return }
        lyricsTask?.cancel(); lyricsTask = nil
        lyricsLoading = false
        statusTask?.cancel(); statusTask = nil
    }

    func resumeAfterActivation() {
        checkBackgroundOutputs()
        isForeground = true
        guard hasCurrentAudioOwner() else { return }
        enforceSleepDeadline()
        if isSonos { startStatusPolling() }
        if playback != nil, lyrics?.refreshing != false { loadLyrics() }
    }

    func flushCheckpoint() async {
        guard hasCurrentAudioOwner(), let store else { return }
        persist()
        await NativeBackgroundCheckpoint.run(name: "Music checkpoint") {
            await store.music.flushCheckpoint()
        }
    }
}
