import AVFoundation
import LuminaCore
import Observation

private enum NativeAudioOutputError: LocalizedError {
    case returnRequired
    var errorDescription: String? { "Return to this device before starting another queue." }
}

@MainActor @Observable
final class NativeAudioSession {
    #if os(iOS)
    let casting = NativeMusicCasting()
    #endif
    private(set) var playback: PlaybackModel?
    private var compatibleAudioIDs = Set<String>()
    private(set) var tracks: [LuminaCore.MusicTrack] = []
    private(set) var lyrics: MusicLyrics?
    private(set) var lyricsError: String?
    var lyricsLoading = false
    private(set) var retryAllowedAt: Date?
    private(set) var speakers: [MusicSpeaker] = []
    private(set) var outputStatus: MusicOutputStatus?
    private(set) var conflict: MusicListeningSnapshot?
    private(set) var snapshot = MusicListeningSnapshot()
    private(set) var message: String?
    private(set) var busy = false
    private(set) var playbackMode = NativeMusicTransport.Mode.streaming
    private(set) var playbackQuality: MusicPlaybackQuality?
    var compatibility = false { didSet { persistPreferences() } }
    var normalization = true { didSet { configureTransport(); persistPreferences() } }
    var crossfadeSeconds = 0.0 {
        didSet {
            if ![0.0, 3, 6, 12].contains(crossfadeSeconds) { crossfadeSeconds = 0 }
            configureTransport(); persistPreferences()
        }
    }
    #if os(iOS)
    private static let defaultLocalVolume: Float = 1
    #else
    private static let defaultLocalVolume: Float = 0.8
    #endif
    var volume: Float = NativeAudioSession.defaultLocalVolume {
        didSet {
            let clamped: Float = volume.isFinite ? min(1, max(0, volume)) : Self.defaultLocalVolume
            if volume != clamped { volume = clamped; return }
            configureTransport(); persistPreferences()
        }
    }
    private var restoringPreferences = false
    private(set) var sleepUntil: Date?
    private(set) var pendingSpeakerStop: String?
    private(set) var remoteVolumeDraft: Float?
    private var volumeTask: Task<Void, Never>?
    // NotificationCenter permits unregistering its tokens during nonisolated deinit.
    nonisolated(unsafe) private var interruptionObserver: NSObjectProtocol?
    nonisolated(unsafe) private var routeObserver: NSObjectProtocol?
    private(set) var store: LuminaStore?
    private(set) var identity: String?
    private var restoreTask: Task<Void, Never>?
    private var restoreStartTask: Task<Void, Never>?
    private var restoreTaskGeneration = 0
    private var startTask: Task<Void, Never>?
    var lyricsTask: Task<Void, Never>?
    var isForeground = true
    var statusTask: Task<Void, Never>?
    var syncTask: Task<Void, Never>?
    private var sleepTimer: DispatchSourceTimer?
    private var transport: NativeMusicTransport?
    private var dirty = false
    private var deniedOwner: String?
    private var writesSuspended: Bool { deniedOwner != nil && deniedOwner == identity }
    private var syncing = false
    private var writingMixQueue = false
    private var continuationTask: Task<Void, Never>?
    private var deliberatePlayback = false
    private static let continuationKey = "lumina.music.continuation"
    var continuationEnabled = LuminaPreferences.defaults.bool(forKey: NativeAudioSession.continuationKey) {
        didSet {
            LuminaPreferences.defaults.set(continuationEnabled, forKey: Self.continuationKey)
            if !continuationEnabled { cancelContinuation() }
        }
    }
    private var syncAgain = false
    private var syncAgainRestoreTaskID: Int?
    private var generation = 0
    private(set) var pauseRevision = 0
    @ObservationIgnored private var backgroundOutputs: Set<String>?
    private var statusRevision = 0
    private var lastCheckpoint = Date.distantPast
    private var preparedTracks: [LuminaCore.MusicTrack]?
    private var transferring = false
    private var refreshingShared = false
    private var waitingForEntry: Int?
    private var waitingNextIndex: Int?
    private var restoringPausedQueue = false
    private var transportReady = false
    private var pendingTVRestoreToggle = false

    #if LUMINA_UI_TESTING
    /// A deliberately small, non-identifying snapshot for the paused-queue
    /// restore race. It is surfaced through the existing Home semantic root
    /// only in UI-test builds, then removed once the ordering is proven.
    private(set) var uiTestingTVRestoreDiagnostics = "outcome=initial events=initial restoring=0 playback=0 ready=0 pending=0 conflict=0 index=0 generation=0"
    private var uiTestingTVRestoreEvents = ["initial"]

    private func uiTestingTVRestoreFailureKind(_ error: Error) -> String {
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

    private func uiTestingTVRestoreCancellationMarker() -> String {
        "taskcancelled=\(Task.isCancelled ? 1 : 0)"
    }

    private func recordTVRestoreDiagnostic(_ outcome: String) {
        uiTestingTVRestoreEvents.append(outcome)
        if uiTestingTVRestoreEvents.count > 8 { uiTestingTVRestoreEvents.removeFirst() }
        uiTestingTVRestoreDiagnostics = "outcome=\(outcome) events=\(uiTestingTVRestoreEvents.joined(separator: ",")) restoring=\(restoringPausedQueue ? 1 : 0) playback=\(playback == nil ? 0 : 1) ready=\(transportReady ? 1 : 0) pending=\(pendingTVRestoreToggle ? 1 : 0) conflict=\(conflict == nil ? 0 : 1) index=\(snapshot.currentIndex == nil ? 0 : 1) generation=\(generation)"
    }
    #endif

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

    init() {
        #if os(iOS)
        casting.attach(self)
        #endif
        interruptionObserver = NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] notification in
            let began = (notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) == AVAudioSession.InterruptionType.began.rawValue
            if began { MainActor.assumeIsolated { self?.pauseForOutputLoss() } }
        }
        routeObserver = NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] notification in
            let unplugged = (notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue
            let previous = notification.userInfo?[AVAudioSessionRouteChangePreviousRouteKey] as? AVAudioSessionRouteDescription
            let outputs = Set(previous?.outputs.map(\.uid) ?? [])
            MainActor.assumeIsolated {
                if unplugged || !outputs.isSubset(of: Self.currentOutputs) { self?.pauseForOutputLoss() }
            }
        }
    }

    deinit {
        if let interruptionObserver { NotificationCenter.default.removeObserver(interruptionObserver) }
        if let routeObserver { NotificationCenter.default.removeObserver(routeObserver) }
    }

    func adoptForPlayback(_ model: PlaybackModel) async throws {
        if playback === model { return }
        guard !transferring else { throw URLError(.cancelled) }
        guard !isRemoteOutput else {
            message = NativeAudioOutputError.returnRequired.localizedDescription
            throw NativeAudioOutputError.returnRequired
        }
        guard let owner = model.store.music.sessionIdentity else { throw LuminaError.notSignedIn }
        cancelRestoreTask()
        let token = generation
        if model.store.isOffline {
            pendingSpeakerStop = nil
            snapshot.activeOutput = .init()
        }
        if let ticket = pendingSpeakerStop ?? snapshot.activeOutput.ticketID {
            guard owner == identity, !busy, !transferring else { throw URLError(.cancelled) }
            busy = true; transferring = true
            defer { if owner == identity { busy = false; transferring = false } }
            _ = try await model.store.music.control(ticketID: ticket, action: "stop")
            guard token == generation, owner == model.store.music.sessionIdentity, !Task.isCancelled else { throw CancellationError() }
            pendingSpeakerStop = nil
            snapshot.activeOutput = .init()
            dirty = true
        }
        guard token == generation, owner == model.store.music.sessionIdentity, !Task.isCancelled else { throw CancellationError() }
        guard !isRemoteOutput else {
            message = NativeAudioOutputError.returnRequired.localizedDescription
            throw NativeAudioOutputError.returnRequired
        }
        adopt(model)
    }

    func adopt(_ model: PlaybackModel, preservingTVRestoreToggle: Bool = false,
               preparedTracks: [LuminaCore.MusicTrack]? = nil) {
        guard playback !== model else { return }
        guard !isRemoteOutput else {
            message = "Return playback here before starting local playback."
            return
        }
        #if os(iOS)
        casting.detach()
        #endif
        generation += 1
        transportReady = false
        if !preservingTVRestoreToggle { clearTVRestoreToggle() }
        startTask?.cancel(); lyricsTask?.cancel(); statusTask?.cancel()
        transport?.onChange = nil; transport?.onTrack = nil; transport?.onUnsupportedAudio = nil
        playback?.audioOwner = nil
        playback?.close()
        transport?.stop(); transport = nil
        playback = model
        self.preparedTracks = preparedTracks
        compatibleAudioIDs.removeAll()
        let ownerChanged = identity != model.store.music.sessionIdentity
        store = model.store
        identity = model.store.music.sessionIdentity
        if ownerChanged { restorePreferences(owner: identity) }
        model.audioOwner = self
        startTask = Task { await model.start() }
    }

    func play(items: [MediaItem], startingAt item: MediaItem, store: LuminaStore) async throws -> PlaybackModel {
        let owner = store.music.sessionIdentity
        let tracks = try await store.music.resolve(items: items.filter(\.isAudio))
        guard owner == store.music.sessionIdentity else { throw LuminaError.notSignedIn }
        let selectedID = item.id.replacingOccurrences(of: "-", with: "").lowercased()
        guard let index = tracks.firstIndex(where: { $0.nativeID == selectedID }) else {
            throw URLError(.resourceUnavailable)
        }
        return try await play(tracks: tracks, index: index, store: store)
    }

    func play(tracks: [LuminaCore.MusicTrack], index: Int = 0, store: LuminaStore, shuffle: Bool = false) async throws -> PlaybackModel {
        try await play(tracks: tracks, index: index, store: store, shuffle: shuffle, generated: [:])
    }

    func playMix(_ mix: MusicMixPreview, store: LuminaStore) async throws -> PlaybackModel {
        guard canEditMixQueue, !writingMixQueue, !store.isOffline, !mix.items.isEmpty else { throw URLError(.resourceUnavailable) }
        let reasons = Dictionary(mix.items.map { ($0.id, $0.reason.code) }, uniquingKeysWith: { first, _ in first })
        return try await play(tracks: mix.items.map(\.track), index: 0, store: store, shuffle: false, generated: reasons)
    }

    private func play(tracks: [LuminaCore.MusicTrack], index: Int, store: LuminaStore, shuffle: Bool,
                      generated: [String: MusicMixReasonCode]) async throws -> PlaybackModel {
        guard !busy, !transferring, !writingMixQueue else { throw URLError(.cancelled) }
        guard !isRemoteOutput else {
            message = NativeAudioOutputError.returnRequired.localizedDescription
            throw NativeAudioOutputError.returnRequired
        }
        guard tracks.indices.contains(index), let owner = store.music.sessionIdentity else { throw LuminaError.notSignedIn }
        cancelRestoreTask()
        let token = generation
        busy = true; transferring = true
        defer {
            if token == generation, owner == store.music.sessionIdentity { busy = false; transferring = false }
        }
        let selected = tracks[index]
        let orderedTracks = shuffle ? [selected] + tracks.enumerated().filter { $0.offset != index }.map(\.element).shuffled() : tracks
        let selectedIndex = shuffle ? 0 : index
        // A failed remote Stop must not start a second output.
        if let ticket = pendingSpeakerStop ?? (isSonos ? snapshot.activeOutput.ticketID : nil) {
            guard owner == identity else { throw LuminaError.notSignedIn }
            _ = try await store.music.control(ticketID: ticket, action: "stop")
            guard token == generation, owner == store.music.sessionIdentity, !Task.isCancelled else { throw CancellationError() }
            pendingSpeakerStop = nil
        }
        let request = try await store.preparePlayback(for: selected.mediaItem)
        guard token == generation, owner == store.music.sessionIdentity, !Task.isCancelled else { throw CancellationError() }
        let recovering = deniedOwner == owner
        let shared = store.isOffline ? nil : (try? await store.music.loadSession())
        let revision = shared?.revision ?? snapshot.revision
        guard token == generation, owner == store.music.sessionIdentity, !Task.isCancelled else { throw CancellationError() }
        guard !isRemoteOutput else {
            message = NativeAudioOutputError.returnRequired.localizedDescription
            throw NativeAudioOutputError.returnRequired
        }
        if deniedOwner == owner {
            guard recovering, shared != nil else { throw LuminaError.notSignedIn }
            deniedOwner = nil
        }
        let ownerChanged = identity != owner
        self.store = store; identity = owner
        if ownerChanged { restorePreferences(owner: owner) }
        snapshot = MusicListeningSnapshot(revision: revision, queue: orderedTracks, currentIndex: selectedIndex,
            shuffle: shuffle, entries: orderedTracks.map {
                MusicQueueEntry(kind: "track", itemID: $0.id, provenance: generated[$0.id].map { .init(reason: $0) })
            }, entryIndex: selectedIndex)
        self.tracks = orderedTracks
        let model = PlaybackModel(request: request, store: store, queue: orderedTracks.map(\.mediaItem), queueIndex: selectedIndex)
        busy = false; transferring = false
        adopt(model, preparedTracks: orderedTracks)
        changed()
        return model
    }

    func start(_ model: PlaybackModel) async {
        guard playback === model, let store else { return }
        let owner = identity, token = generation
        cancelContinuation()
        let startIntent = pauseRevision
        deliberatePlayback = !model.initiallyPaused
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .default)
            try AVAudioSession.sharedInstance().setActive(true)
            let resolved: [LuminaCore.MusicTrack]
            if let preparedTracks { resolved = preparedTracks; self.preparedTracks = nil }
            else if store.isOffline {
                resolved = model.queue.filter { store.offline.localURL(for: $0.id) != nil }
                    .map { store.music.cachedTrack(for: $0.id) ?? MusicTrack(downloadedItem: $0) }
            } else { resolved = try await store.music.resolve(items: model.queue) }
            guard token == generation, owner == store.music.sessionIdentity, playback === model else { return }
            guard !resolved.isEmpty, resolved.indices.contains(model.queueIndex) else { throw URLError(.resourceUnavailable) }
            tracks = resolved
            if snapshot.queue.map(\.id) != resolved.map(\.id) {
                snapshot = MusicListeningSnapshot(revision: store.music.cachedSession?.revision ?? snapshot.revision,
                    queue: resolved, currentIndex: model.queueIndex, positionSeconds: model.elapsedSeconds,
                    entries: resolved.map { MusicQueueEntry(kind: "track", itemID: $0.id) }, entryIndex: model.queueIndex)
                dirty = !model.initiallyPaused
            }
            model.configureAudioQueue(resolved.map(\.mediaItem), index: model.queueIndex, repeatMode: snapshot.repeatMode)
            let transport = NativeMusicTransport(tracks: resolved, index: model.queueIndex, position: model.elapsedSeconds) { [weak self, weak store] index in
                guard let self, let store, self.identity == owner, self.tracks.indices.contains(index) else { throw LuminaError.notSignedIn }
                return try await store.preparePlayback(for: self.tracks[index].mediaItem,
                    forceTranscode: self.compatibleAudioIDs.contains(self.tracks[index].mediaItem.id))
            }
            self.transport = transport; model.audioTransport = transport
            waitingForEntry = nil; waitingNextIndex = nil
            transport.allowsAdvance = { [weak self] from, to in
                self?.pendingBoundary(from: from, to: to) == nil
            }
            transport.onBlockedAdvance = { [weak self] from, to in
                guard let self, let entry = pendingBoundary(from: from, to: to) else { return }
                waitingForEntry = entry; waitingNextIndex = to
                snapshot.entryIndex = entry
                message = "Waiting for requested album. Refresh requested albums or choose Skip, then Play."
                changed()
            }
            transport.onTrack = { [weak self, weak model] request, index in
                guard let self, let model, self.playback === model else { return }
                model.receiveAudioTrack(request, index: index)
                self.playbackQuality = nil
                self.snapshot.currentIndex = index
                self.snapshot.entryIndex = self.logicalIndex(for: index)
                self.loadLyrics()
            }
            var receivedState = false
            transport.onChange = { [weak self, weak model] state in
                guard let self, let model, self.playback === model, !self.isSonos, !self.isRemoteOutput else { return }
                model.receiveAudioState(state)
                self.snapshot.currentIndex = state.index
                self.snapshot.positionSeconds = state.position
                if !receivedState && model.initiallyPaused && !state.playing {
                    receivedState = true; self.persist(); return
                }
                receivedState = true
                if Date().timeIntervalSince(self.lastCheckpoint) >= 5 || !state.playing {
                    self.lastCheckpoint = Date()
                    self.changed()
                }
                self.enforceSleepDeadline()
            }
            transport.onNaturalEnd = { [weak self, weak model] index in
                guard let self, let model, self.playback === model else { return }
                self.continueNaturally(after: index)
            }
            transport.onMode = { [weak self] mode in self?.playbackMode = mode }
            transport.onQuality = { [weak self, weak model] quality in
                guard let self, let model, self.playback === model else { return }
                self.playbackQuality = quality
            }
            transport.onUnsupportedAudio = { [weak self, weak model, weak transport] in
                guard let self, let model, let transport, self.playback === model,
                      !self.compatibleAudioIDs.contains(model.request.item.id) else { return }
                let itemID = model.request.item.id, index = model.queueIndex, position = model.elapsedSeconds
                let intent = self.pauseRevision
                self.compatibleAudioIDs.insert(itemID)
                Task { [weak self, weak model, weak transport] in
                    guard let self, let model, let transport, self.playback === model,
                          self.transport === transport, model.request.item.id == itemID,
                          model.queueIndex == index, self.pauseRevision == intent,
                          !self.isRemoteOutput, !self.isSonos, !self.transferring else { return }
                    await transport.select(index, position: position)
                }
            }
            configureTransport()
            if isSonos {
                await transport.start(playing: false)
                startStatusPolling()
            } else { await transport.start(playing: !model.initiallyPaused && startIntent == pauseRevision) }
            guard token == generation, owner == store.music.sessionIdentity, playback === model else { return }
            if startIntent != pauseRevision { transport.pause() }
            transportReady = true
            #if LUMINA_UI_TESTING
            recordTVRestoreDiagnostic("transport-ready")
            #endif
            if model.initiallyPaused, pendingTVRestoreToggle {
                pendingTVRestoreToggle = false
                if conflict == nil {
                    #if LUMINA_UI_TESTING
                    recordTVRestoreDiagnostic("pending-consumed")
                    #endif
                    await toggle()
                }
            }
        } catch {
            guard token == generation, owner == store.music.sessionIdentity else { return }
            if model.initiallyPaused { clearTVRestoreToggle() }
            #if LUMINA_UI_TESTING
            recordTVRestoreDiagnostic("transport-failed")
            #endif
            model.errorMessage = error.localizedDescription
        }
    }

    /// A SwiftUI root task is a presentation lifetime, not a retained playback
    /// lifetime. Keep restoration owned here so a redraw cannot cancel a valid
    /// paused shared-queue restore after it has claimed this member's state.
    func restoreFromRoot(store: LuminaStore) {
        let owner = store.music.sessionIdentity
        guard identity != owner || self.store == nil else { return }
        cancelRestoreTask()
        let taskID = restoreTaskGeneration
        restoreTask = Task { [weak self, weak store] in
            guard let self, let store else { return }
            await self.restore(store: store, restoreTaskID: taskID)
        }
    }

    private func restore(store: LuminaStore, restoreTaskID: Int?) async {
        let owner = store.music.sessionIdentity
        guard isCurrentRestoreTask(restoreTaskID), identity != owner || self.store == nil else { return }
        cancelContinuation()
        generation += 1
        let token = generation
        #if os(iOS)
        casting.detach()
        #endif
        startTask?.cancel(); lyricsTask?.cancel(); statusTask?.cancel(); syncTask?.cancel(); syncTask = nil
        transport?.onChange = nil; transport?.onTrack = nil; transport?.onUnsupportedAudio = nil
        playback?.audioOwner = nil; playback?.close(); playback = nil; transport?.stop(); transport = nil
        transportReady = false
        clearTVRestoreToggle()
        self.store = store; identity = owner
        tracks = []; lyrics = nil; conflict = nil; message = nil
        compatibleAudioIDs.removeAll()
        speakers = []; outputStatus = nil; pendingSpeakerStop = nil; busy = false; transferring = false
        volumeTask?.cancel(); volumeTask = nil; remoteVolumeDraft = nil
        snapshot = MusicListeningSnapshot()
        sleepTimer?.cancel(); sleepTimer = nil; sleepUntil = nil
        restorePreferences(owner: owner)
        guard let owner else { return }
        restoringPausedQueue = true
        #if LUMINA_UI_TESTING
        recordTVRestoreDiagnostic("restore-start")
        #endif
        defer {
            if isCurrentRestoreTask(restoreTaskID) {
                restoringPausedQueue = false
                if !transportReady { pendingTVRestoreToggle = false }
                if restoreTaskID != nil {
                    restoreTask = nil
                    restoreStartTask = nil
                }
                #if LUMINA_UI_TESTING
                recordTVRestoreDiagnostic("restore-finished")
                #endif
            }
        }
        await store.music.waitForPersistentCache()
        guard token == generation, owner == store.music.sessionIdentity,
              isCurrentRestoreTask(restoreTaskID), !Task.isCancelled else { return }
        dirty = LuminaPreferences.defaults.bool(forKey: "lumina.music.dirty.\(owner)")
        let cached = store.music.cachedSession
        if let cached { snapshot = cached }
        guard !store.isOffline else {
            snapshot.activeOutput = .init()
            tracks = snapshot.queue
            restoreSleepDeadline(owner: owner)
            return
        }
        do {
            let server = try await store.music.loadSession()
            guard token == generation, owner == store.music.sessionIdentity,
                  isCurrentRestoreTask(restoreTaskID), !Task.isCancelled else { return }
            if deniedOwner == owner { deniedOwner = nil }
            if dirty, let cached, cached.revision != server.revision {
                conflict = server
                pendingTVRestoreToggle = false
                message = "Your saved queue differs from the server. Choose which queue to keep."
            } else if !dirty { snapshot = server }
        } catch {
            guard token == generation, owner == store.music.sessionIdentity,
                  isCurrentRestoreTask(restoreTaskID), !Task.isCancelled else { return }
            message = "Queue restore is unavailable. Your saved queue is still available."
        }
        guard owner == store.music.sessionIdentity, isCurrentRestoreTask(restoreTaskID), !Task.isCancelled else { return }
        restoreSleepDeadline(owner: owner)
        let restoredStartTask = await install(snapshot, store: store, preservingTVRestoreToggle: true,
                                              restoreTaskID: restoreTaskID)
        guard isCurrentRestoreTask(restoreTaskID), !Task.isCancelled else { return }
        if let restoredStartTask { await restoredStartTask.value }
        guard isCurrentRestoreTask(restoreTaskID), !Task.isCancelled else { return }
        if dirty, conflict == nil { await syncNow(restoreTaskID: restoreTaskID) }
    }

    @discardableResult
    private func install(_ value: MusicListeningSnapshot, store: LuminaStore,
                         preservingTVRestoreToggle: Bool = false,
                         restoreTaskID: Int? = nil) async -> Task<Void, Never>? {
        guard isCurrentRestoreTask(restoreTaskID), !Task.isCancelled, !isRemoteOutput else {
            if isRemoteOutput { message = "Return playback here before changing the shared queue." }
            return nil
        }
        generation += 1
        let token = generation, owner = identity
        transportReady = false
        #if LUMINA_UI_TESTING
        recordTVRestoreDiagnostic("install-start")
        #endif
        if !preservingTVRestoreToggle { clearTVRestoreToggle() }
        startTask?.cancel(); lyricsTask?.cancel(); statusTask?.cancel()
        transport?.onChange = nil; transport?.onTrack = nil; transport?.onUnsupportedAudio = nil
        playback?.audioOwner = nil; playback?.close(); playback = nil
        transport?.stop(); transport = nil
        snapshot = value; tracks = value.queue
        store.music.persistCheckpoint(snapshot: value, owner: identity)
        guard let index = value.currentIndex, value.queue.indices.contains(index) else {
            clearTVRestoreToggle()
            #if LUMINA_UI_TESTING
            recordTVRestoreDiagnostic("install-no-index")
            #endif
            playback?.audioOwner = nil; playback?.close(); playback = nil
            transport?.stop(); transport = nil
            if isSonos { startStatusPolling() }
            return nil
        }
        do {
            let owner = identity
            let track = value.queue[index]
            let request = try await store.preparePlayback(for: track.mediaItem)
            guard token == generation, owner == identity, owner == store.music.sessionIdentity,
                  isCurrentRestoreTask(restoreTaskID), !Task.isCancelled else {
                #if LUMINA_UI_TESTING
                recordTVRestoreDiagnostic("install-stale-\(uiTestingTVRestoreCancellationMarker())")
                #endif
                return nil
            }
            guard !isRemoteOutput else {
                message = "Return playback here before changing the shared queue."
                return nil
            }
            let resumed = PlaybackRequest(id: request.id, item: request.item, url: request.url,
                startPositionSeconds: value.positionSeconds, mediaSourceID: request.mediaSourceID,
                isTranscoding: request.isTranscoding, methodLabel: request.methodLabel,
                sourceContainer: request.sourceContainer)
            let model = PlaybackModel(request: resumed, store: store, queue: value.queue.map(\.mediaItem), queueIndex: index, initiallyPaused: true)
            adopt(model, preservingTVRestoreToggle: preservingTVRestoreToggle, preparedTracks: value.queue)
            if restoreTaskID != nil { restoreStartTask = startTask }
            return startTask
        } catch {
            guard token == generation, owner == store.music.sessionIdentity,
                  isCurrentRestoreTask(restoreTaskID), !Task.isCancelled else { return nil }
            clearTVRestoreToggle()
            #if LUMINA_UI_TESTING
            recordTVRestoreDiagnostic("install-failed-\(uiTestingTVRestoreFailureKind(error))-\(uiTestingTVRestoreCancellationMarker())")
            #endif
            message = "Saved playback is paused. The track is unavailable until the server or download is reachable."
            if isSonos { startStatusPolling() }
            return nil
        }
    }

    func refreshSharedQueue() async {
        guard !writingMixQueue, !syncing, !refreshingShared, !transferring, !restoringPausedQueue, let store, !store.isOffline,
              let owner = identity, owner == store.music.sessionIdentity, !isRemoteOutput else { return }
        refreshingShared = true
        defer { refreshingShared = false }
        let recovering = writesSuspended
        // Never interrupt an active output to publish or adopt a foreground refresh.
        if dirty, playback?.isPlaying != true, !isSonos, conflict == nil { await syncNow() }
        guard owner == store.music.sessionIdentity, !restoringPausedQueue, !isRemoteOutput else { return }
        let token = generation, revision = snapshot.revision, entries = snapshot.entries
        guard recovering == writesSuspended else { return }
        do {
            let server = try await store.music.loadSession()
            guard !syncing, !writingMixQueue, revision == snapshot.revision, entries == snapshot.entries else { return }
            guard token == generation, owner == store.music.sessionIdentity, !restoringPausedQueue, !isRemoteOutput else { return }
            guard owner == identity, !Task.isCancelled else { return }
            guard recovering == writesSuspended else { return }
            if recovering { deniedOwner = nil }
            let changedRemotely = server.revision != snapshot.revision || server.queue.map(\.id) != snapshot.queue.map(\.id)
                || server.entries != snapshot.entries || server.activeOutput.kind != snapshot.activeOutput.kind
                || server.activeOutput.ticketID != snapshot.activeOutput.ticketID
            if changedRemotely {
                if dirty || playback?.isPlaying == true || isSonos || pendingSpeakerStop != nil {
                    conflict = server
                    message = "Your saved queue differs from the server. Choose which queue to keep."
                } else {
                    dirty = false
                    await install(server, store: store)
                    guard owner == store.music.sessionIdentity else { return }
                    message = "Shared queue refreshed. Playback is paused."
                }
            } else if isSonos { await pollStatus() }
            else if recovering && dirty && conflict == nil { await syncNow() }
        } catch {
            guard token == generation, owner == store.music.sessionIdentity else { return }
            message = "Shared queue refresh is unavailable. Your saved queue is still available."
        }
    }

    func resumeFromHome(_ resume: MusicHomeResume, store: LuminaStore) async throws -> PlaybackModel? {
        guard let owner = identity, owner == store.music.sessionIdentity else { throw LuminaError.notSignedIn }
        guard !restoringPausedQueue, !busy, (!dirty || store.isOffline), conflict == nil,
              !transferring, !isRemoteOutput, !isSonos, playback?.isPlaying != true else {
            message = "Open Now Playing to check the current queue before resuming."
            return nil
        }
        let token = generation
        let offline = store.isOffline
        let saved = offline ? store.music.cachedSession : try await store.music.loadSession()
        guard owner == store.music.sessionIdentity, token == generation, !Task.isCancelled, offline == store.isOffline,
              (!dirty || offline), conflict == nil, !transferring, !isRemoteOutput, !isSonos, playback?.isPlaying != true else {
            throw CancellationError()
        }
        guard let saved, resume.state == .playable, saved.activeOutput.kind == "browser",
              saved.revision == resume.revision, saved.entryIndex == resume.entryIndex,
              saved.currentIndex == resume.currentIndex, saved.positionSeconds == resume.positionSeconds,
              let index = saved.currentIndex, saved.queue.indices.contains(index),
              saved.queue[index].id == resume.track.id else {
            if offline { await store.music.refreshOfflineHome(isDownloaded: { store.offline.localURL(for: $0) != nil }) }
            else { await store.music.refreshHome() }
            message = "The saved queue changed. Check the updated Resume card."
            return nil
        }
        if offline && store.offline.localURL(for: saved.queue[index].nativeID) == nil {
            await store.music.refreshOfflineHome(isDownloaded: { store.offline.localURL(for: $0) != nil })
            message = "Download this track when connected to resume offline."
            return nil
        }
        return try await playSavedQueue(index: nil, validated: saved)
    }

    func playSavedQueue(index: Int? = nil) async throws -> PlaybackModel? {
        try await playSavedQueue(index: index, validated: nil)
    }

    private func playSavedQueue(index requestedIndex: Int?, validated: MusicListeningSnapshot?) async throws -> PlaybackModel? {
        guard !busy, !transferring, !writingMixQueue else { throw URLError(.cancelled) }
        guard !writesSuspended, let store, let owner = identity, owner == store.music.sessionIdentity else { throw LuminaError.notSignedIn }
        guard conflict == nil else { message = "Choose Use server or Keep this device before playing the shared queue."; return nil }
        guard !isRemoteOutput else {
            message = "Return playback here before starting local playback."
            return playback
        }
        if isSonos {
            await pollStatus()
            guard owner == store.music.sessionIdentity else { throw LuminaError.notSignedIn }
            message = "Use the speaker controls or return playback to this device."
            return playback
        }
        guard pendingSpeakerStop == nil else { message = "Stop the previous speaker before starting local playback."; return nil }
        let value = validated ?? snapshot
        guard !value.queue.isEmpty else {
            message = value.entries.isEmpty ? "Your shared queue is empty." : "Waiting for requested album. Refresh requested albums when an import is ready."
            return nil
        }
        if requestedIndex == nil, value.unavailablePolicy == "wait", let entry = value.entryIndex,
           value.entries.indices.contains(entry), let state = value.entries[entry].state, state != "playable" {
            message = "Waiting for requested album. Refresh requested albums or choose Skip, then Play."
            return nil
        }
        let index = requestedIndex ?? value.currentIndex ?? 0
        guard value.queue.indices.contains(index) else { return nil }
        let token = generation
        let request = try await store.preparePlayback(for: value.queue[index].mediaItem)
        guard token == generation, owner == store.music.sessionIdentity else { throw LuminaError.notSignedIn }
        guard !isRemoteOutput else {
            message = "Return playback here before starting local playback."
            return playback
        }
        if validated != nil, (dirty && !store.isOffline) || conflict != nil || transferring || isSonos || playback?.isPlaying == true {
            throw CancellationError()
        }
        let position = requestedIndex == nil && value.currentIndex != nil ? value.positionSeconds : 0
        let resumed = PlaybackRequest(id: request.id, item: request.item, url: request.url,
            startPositionSeconds: position, mediaSourceID: request.mediaSourceID,
            isTranscoding: request.isTranscoding, methodLabel: request.methodLabel,
            sourceContainer: request.sourceContainer)
        tracks = value.queue
        snapshot = value
        snapshot.currentIndex = index; snapshot.positionSeconds = position
        snapshot.entryIndex = logicalIndex(for: index)
        let model = PlaybackModel(request: resumed, store: store, queue: value.queue.map(\.mediaItem), queueIndex: index)
        adopt(model, preparedTracks: value.queue)
        changed()
        return model
    }

    var canEditMixQueue: Bool {
        !writesSuspended && !busy && !transferring && !restoringPausedQueue && !isRemoteOutput && !isSonos && !isAirPlaying
            && pendingSpeakerStop == nil && conflict == nil
    }

    func appendMix(_ items: [MusicMixPreview.Item], store: LuminaStore,
                   isCurrent: () -> Bool = { true }) async throws -> MusicListeningSnapshot? {
        try await insertUpcoming(.mix(items), store: store, isCurrent: isCurrent)
    }

    func playAlbumNext(_ items: [MediaItem], store: LuminaStore, owner: String) async throws {
        guard identity == owner, owner == store.music.sessionIdentity else { throw CancellationError() }
        let intent = generation
        guard !items.isEmpty, items.allSatisfy(\.isAudio) else { throw URLError(.resourceUnavailable) }
        cancelContinuation()
        _ = try await insertUpcoming(.album(items), store: store, isCurrent: {
            identity == owner && store.music.sessionIdentity == owner && generation == intent && !Task.isCancelled
        })
    }

    private enum Upcoming {
        case mix([MusicMixPreview.Item])
        case album([MediaItem])
    }

    private func insertUpcoming(_ batch: Upcoming, store: LuminaStore,
                                isCurrent: () -> Bool) async throws -> MusicListeningSnapshot? {
        guard canEditMixQueue, !store.isOffline, identity == store.music.sessionIdentity,
              !writingMixQueue, !syncing else { throw URLError(.resourceUnavailable) }
        if dirty { await syncNow() }
        guard isCurrent(), canEditMixQueue, !dirty, !syncing, !writingMixQueue, let owner = identity,
              owner == store.music.sessionIdentity else { throw URLError(.resourceUnavailable) }

        let queue = snapshot
        let entries = queue.entries.isEmpty ? queue.queue.map { MusicQueueEntry(kind: "track", itemID: $0.id) } : queue.entries
        var occurrenceIDs = queue.occurrenceIDs?.map(Optional.some)
        var appended = entries
        let capacity = max(0, 5_000 - entries.count)
        let cursor = queue.entryIndex ?? queue.currentIndex
        switch batch {
        case .album(let items):
            guard items.count <= capacity, entries.isEmpty || cursor.map({ entries.indices.contains($0) }) == true else {
                throw URLError(.resourceUnavailable)
            }
            let insertion = entries.isEmpty ? 0 : (cursor ?? -1) + 1
            occurrenceIDs?.insert(contentsOf: Array(repeating: nil, count: items.count), at: insertion)
            appended.insert(contentsOf: items.map { MusicQueueEntry(kind: "track", itemID: $0.id) }, at: insertion)
        case .mix(let items):
            var included = Set(entries.compactMap(\.itemID))
            for entry in entries { included.formUnion(entry.tracks?.map(\.id) ?? []) }
            let additions = items.filter { included.insert($0.id).inserted }.prefix(capacity)
            guard !additions.isEmpty else { return nil }
            occurrenceIDs?.append(contentsOf: Array(repeating: nil, count: additions.count))
            appended += additions.map {
                MusicQueueEntry(kind: "track", itemID: $0.id, provenance: .init(reason: $0.reason.code))
            }
        }
        let token = generation
        writingMixQueue = true
        defer {
            writingMixQueue = false
            if owner == identity, owner == store.music.sessionIdentity, dirty, conflict == nil { changed() }
        }
        do {
            let saved = try await store.music.saveSession(itemIDs: queue.queue.map(\.id),
                currentIndex: queue.currentIndex, positionSeconds: queue.positionSeconds, repeatMode: queue.repeatMode,
                shuffle: queue.shuffle, baseRevision: queue.revision, entries: appended,
                entryIndex: cursor ?? 0, unavailablePolicy: queue.unavailablePolicy, occurrenceIDs: occurrenceIDs)
            guard owner == identity, owner == store.music.sessionIdentity else { throw CancellationError() }
            // Route eligibility gates dispatch only. Never give the old order
            // the accepted edit's revision, even if Stop superseded this edit.
            guard snapshot.revision == queue.revision, conflict == nil else { throw CancellationError() }
            guard token == generation, !isRemoteOutput, !isSonos, !transferring,
                  snapshot.entries == queue.entries, snapshot.occurrenceIDs == queue.occurrenceIDs,
                  snapshot.queue.map(\.id) == queue.queue.map(\.id),
                  snapshot.unavailablePolicy == queue.unavailablePolicy else {
                conflict = saved
                message = "The shared queue changed. Choose which queue to keep."
                throw MusicAPIError.conflict(saved)
            }

            // Do not replace the playing transport. The server can reproject an
            // acquisition or prune tracks while resolving the append.
            let preservesPlayback: Bool
            switch batch {
            case .mix:
                preservesPlayback = playback == nil || saved.queue.map(\.id).starts(with: tracks.map(\.id))
            case .album:
                let count = (queue.currentIndex ?? -1) + 1
                preservesPlayback = saved.removedCount == 0
                    && snapshot.entryIndex == queue.entryIndex && snapshot.currentIndex == queue.currentIndex
                    && (playback == nil || (count > 0 && saved.currentIndex == queue.currentIndex))
                    && saved.queue.prefix(count).map(\.id) == tracks.prefix(count).map(\.id)
            }
            if !preservesPlayback {
                conflict = saved
                message = "The shared queue changed while playing. Choose which queue to keep."
                throw MusicAPIError.conflict(saved)
            }
            if playback == nil {
                snapshot = saved
                tracks = saved.queue
            } else {
                snapshot.queue = saved.queue
                adoptHistory(saved)
                snapshot.entries = saved.entries
                snapshot.revision = saved.revision
                if waitingForEntry == nil, let index = snapshot.currentIndex { snapshot.entryIndex = logicalIndex(for: index) }
                tracks = saved.queue
                playback?.configureAudioQueue(tracks.map(\.mediaItem), index: snapshot.currentIndex ?? 0, repeatMode: snapshot.repeatMode)
                transport?.replaceUpcoming(tracks)
            }
            if case .album = batch, saved.queueEdited == nil { snapshot.queueEdited = true }
            persist()
            return saved
        } catch MusicAPIError.conflict(let server) {
            if token == generation, owner == identity, owner == store.music.sessionIdentity {
                conflict = server
                message = "Your saved queue differs from the server. Choose which queue to keep."
            }
            throw MusicAPIError.conflict(server)
        } catch {
            if token == generation, owner == identity, owner == store.music.sessionIdentity {
                suspendIfDenied(error, owner: owner)
            }
            throw error
        }
    }

    private var isAirPlaying: Bool {
        AVAudioSession.sharedInstance().currentRoute.outputs.contains { $0.portType == .airPlay }
    }

    func cancelContinuation() {
        continuationTask?.cancel()
        continuationTask = nil
    }

    private func continueNaturally(after index: Int) {
        guard let store, let owner = identity, tracks.indices.contains(index),
              continuationEnabled, deliberatePlayback, canEditMixQueue, !isAirPlaying,
              !store.isOffline, store.music.homeCapability == .available, snapshot.repeatMode == "off",
              snapshot.unavailablePolicy != "wait" || pendingEntries.isEmpty else { return }
        let token = generation
        let seed = tracks[index].id
        let exclusions = Array(tracks.suffix(100).map(\.id))
        let expectedCount = tracks.count
        let deadline = ContinuousClock.now + .seconds(4)
        cancelContinuation()
        continuationTask = Task { [weak self, weak store] in
            guard let self, let store else { return }
            let isCurrent = {
                !Task.isCancelled && ContinuousClock.now < deadline && self.continuationEnabled
                    && self.generation == token && self.identity == owner && store.music.sessionIdentity == owner
                    && !store.isOffline && self.canEditMixQueue && !self.isAirPlaying
                    && self.playback?.isPlaying == false && self.snapshot.currentIndex == index
                    && self.tracks.count == expectedCount && self.snapshot.repeatMode == "off"
                    && (self.snapshot.unavailablePolicy != "wait" || self.pendingEntries.isEmpty)
            }
            do {
                let mix = try await store.music.contextualMix(kind: .track, seedID: seed, excluding: exclusions)
                guard isCurrent(), !mix.items.isEmpty else { return }
                guard try await self.appendMix(Array(mix.items.prefix(12)), store: store, isCurrent: isCurrent) != nil,
                      !Task.isCancelled, ContinuousClock.now < deadline,
                      self.generation == token, self.identity == owner, !self.isAirPlaying,
                      self.canEditMixQueue, self.snapshot.currentIndex == index, self.playback?.isPlaying == false,
                      self.continuationEnabled, self.tracks.indices.contains(index + 1) else { return }
                await self.transport?.select(index + 1)
            } catch {
                // Natural completion remains valid if preview, sync or playback cannot continue.
            }
        }
    }

    func queueOrigin(at flatIndex: Int) -> String {
        guard let index = snapshot.logicalEntry(at: flatIndex) else { return "Manual pick" }
        let entry = snapshot.entries[index]
        if entry.kind == "acquisition" { return "Requested album" }
        switch entry.provenance?.reason {
        case .seedTrack: return "Recommended · Seed track"
        case .sameArtist: return "Recommended · Same artist"
        case .sharedGenre: return "Recommended · Shared genre"
        case nil: return "Manual pick"
        }
    }

    var hasUpcomingRecommendations: Bool {
        let cursor = snapshot.entryIndex ?? -1
        return snapshot.entries.enumerated().contains { $0.offset > cursor && $0.element.provenance != nil }
    }

    func removeUpcomingRecommendations() {
        guard canMoveUpcoming else { return }
        cancelContinuation()
        let cursor = snapshot.entryIndex ?? -1
        let kept = snapshot.entries.enumerated().filter { $0.offset <= cursor || $0.element.provenance == nil }
        guard kept.count != snapshot.entries.count else { return }
        let playable = tracks.indices.filter { offset in
            guard let index = logicalIndex(for: offset) else { return true }
            return index <= cursor || snapshot.entries[index].provenance == nil
        }
        tracks = playable.map { tracks[$0] }
        snapshot.queue = tracks
        snapshot.occurrenceIDs = snapshot.occurrenceIDs.map { ids in kept.map { ids[$0.offset] } }
        snapshot.undoSummary = nil
        snapshot.entries = kept.map(\.element)
        playback?.configureAudioQueue(tracks.map(\.mediaItem), index: snapshot.currentIndex ?? 0,
                                      repeatMode: snapshot.repeatMode, retainingOccurrences: playable)
        transport?.replaceUpcoming(tracks)
        changed()
    }

    private func suspendIfDenied(_ error: Error, owner: String) {
        guard case MusicAPIError.http(let status) = error, status == 401 || status == 403 else { return }
        // stop() synchronously publishes both paused and finished states.
        deniedOwner = owner
        cancelContinuation()
        syncTask?.cancel()
        syncTask = nil
        syncAgain = false
        syncAgainRestoreTaskID = nil
        snapshot.undoSummary = nil
        transport?.stop()
        persist()
    }

    func syncNow(restoreTaskID: Int? = nil) async {
        guard !writesSuspended, let owner = identity, owner == store?.music.sessionIdentity else { return }
        if syncing {
            syncAgain = true
            syncAgainRestoreTaskID = restoreTaskID
            return
        }
        guard !transferring, !writingMixQueue, !isSonos, conflict == nil, dirty, let store, !store.isOffline,
              isCurrentRestoreTask(restoreTaskID), !Task.isCancelled else { return }
        syncing = true
        defer {
            syncing = false
            if syncAgain {
                let followUpRestoreTaskID = syncAgainRestoreTaskID
                syncAgain = false
                syncAgainRestoreTaskID = nil
                Task { await syncNow(restoreTaskID: followUpRestoreTaskID) }
            }
        }
        let sent = snapshot
        let token = generation
        do {
            let saved = try await store.music.saveSession(itemIDs: sent.queue.map(\.id), currentIndex: sent.currentIndex,
                positionSeconds: sent.positionSeconds, repeatMode: sent.repeatMode, shuffle: sent.shuffle,
                baseRevision: sent.revision, entries: sent.entries.isEmpty ? nil : sent.entries,
                entryIndex: sent.entryIndex, unavailablePolicy: sent.unavailablePolicy, occurrenceIDs: sent.occurrenceIDs)
            guard owner == identity, owner == store.music.sessionIdentity, token == generation,
                  isCurrentRestoreTask(restoreTaskID), !Task.isCancelled else { return }
            // Preserve a newer local position/order while advancing its optimistic base.
            let sameOrder = snapshot.queue.map(\.id) == sent.queue.map(\.id)
                && snapshot.occurrenceIDs == sent.occurrenceIDs && snapshot.entries == sent.entries
                && snapshot.unavailablePolicy == sent.unavailablePolicy
            let unchanged = sameOrder && snapshot.currentIndex == sent.currentIndex
                && snapshot.positionSeconds == sent.positionSeconds && snapshot.repeatMode == sent.repeatMode
                && snapshot.entryIndex == sent.entryIndex && snapshot.shuffle == sent.shuffle
            snapshot.revision = saved.revision
            if saved.removedCount > 0 && !unchanged {
                conflict = saved
                message = "Some queue entries are unavailable. Choose which queue to keep."
                persist()
                return
            }
            if unchanged { dirty = false }
            if saved.queue.map(\.id) != sent.queue.map(\.id) {
                if !unchanged || playback?.isPlaying == true || isRemoteOutput {
                    conflict = saved
                    message = "The shared queue changed while playing. Choose which queue to keep."
                } else { await install(saved, store: store, restoreTaskID: restoreTaskID) }
            } else if unchanged {
                adoptSavedEntries(saved)
            } else if sameOrder {
                // Playback may have advanced during the write. Retain the live cursor.
                adoptSavedEntries(saved)
                snapshot.entryIndex = waitingForEntry ?? snapshot.currentIndex.flatMap { logicalIndex(for: $0) }
            }
            persist()
        } catch MusicAPIError.conflict(let server) {
            guard owner == identity, owner == store.music.sessionIdentity, token == generation,
                  isCurrentRestoreTask(restoreTaskID), !Task.isCancelled else { return }
            conflict = server
            message = "Your saved queue differs from the server. Choose which queue to keep."
        } catch {
            guard owner == identity, owner == store.music.sessionIdentity, token == generation,
                  isCurrentRestoreTask(restoreTaskID), !Task.isCancelled else { return }
            suspendIfDenied(error, owner: owner)
            message = "Queue sync is unavailable. Changes remain on this device."
        }
    }

    private func adoptHistory(_ saved: MusicListeningSnapshot) {
        snapshot.occurrenceIDs = saved.occurrenceIDs
        snapshot.queueGeneration = saved.queueGeneration
        snapshot.undoSummary = saved.undoSummary
        if let edited = saved.queueEdited { snapshot.queueEdited = edited }
    }

    private func liveOccurrence(_ value: MusicListeningSnapshot) -> String? {
        guard let ids = value.occurrenceIDs,
              let index = value.entryIndex ?? (value.entries.isEmpty ? value.currentIndex : nil),
              ids.indices.contains(index) else { return nil }
        if value.unavailablePolicy == "wait", value.entries.indices.contains(index),
           let state = value.entries[index].state, state != "playable" { return nil }
        return ids[index]
    }

    var canUndoQueueEdit: Bool {
        canMoveUpcoming && !syncing && !refreshingShared && transportReady && waitingForEntry == nil
            && store?.isOffline == false && snapshot.activeOutput.kind == "browser"
            && snapshot.queueGeneration != nil && snapshot.undoSummary != nil && liveOccurrence(snapshot) != nil
    }

    func undoQueueEdit() async {
        guard canUndoQueueEdit, let store, let owner = identity, owner == store.music.sessionIdentity,
              let expected = snapshot.queueGeneration, let live = liveOccurrence(snapshot),
              let transport, transport.state.index == snapshot.currentIndex else { return }
        cancelContinuation()
        let token = generation
        let revision = snapshot.revision
        // Fence the edit with a fresh cursor, even between periodic checkpoints.
        snapshot.positionSeconds = transport.state.position
        dirty = true
        persist()
        await syncNow()
        guard token == generation, owner == identity, owner == store.music.sessionIdentity,
              canUndoQueueEdit, snapshot.revision > revision, expected == snapshot.queueGeneration,
              liveOccurrence(snapshot) == live, transport.state.index == snapshot.currentIndex,
              !Task.isCancelled else { return }

        busy = true
        transferring = true
        defer {
            if token == generation, owner == identity {
                busy = false
                transferring = false
                if owner == identity, owner == store.music.sessionIdentity, dirty, conflict == nil { changed() }
            }
        }
        do {
            let saved = try await store.music.undoQueueEdit(baseRevision: snapshot.revision, queueGeneration: expected)
            guard token == generation, owner == identity, owner == store.music.sessionIdentity else { return }
            guard !isRemoteOutput, !isAirPlaying, waitingForEntry == nil,
                  liveOccurrence(snapshot) == live, liveOccurrence(saved) == live,
                  let index = saved.currentIndex, saved.queue.indices.contains(index),
                  tracks.indices.contains(transport.state.index), transport.state.index == snapshot.currentIndex,
                  tracks[transport.state.index].id == saved.queue[index].id else {
                conflict = saved
                message = "Playback changed. Choose which queue to keep."
                return
            }
            let previous = snapshot
            snapshot = saved
            snapshot.positionSeconds = transport.state.position
            tracks = saved.queue
            playback?.applyQueueUndo(previous: previous, restored: snapshot)
            transport.replaceUpcoming(tracks, currentIndex: index)
            message = "Queue edit undone."
            persist()
        } catch MusicAPIError.conflict(let server) {
            guard token == generation, owner == identity, owner == store.music.sessionIdentity else { return }
            conflict = server
            message = "The shared queue changed. Choose which queue to keep."
        } catch {
            guard token == generation, owner == identity, owner == store.music.sessionIdentity else { return }
            suspendIfDenied(error, owner: owner)
            message = "Could not undo the queue edit. Refresh the shared queue."
        }
    }

    func useServerSession() async {
        guard !transferring else { return }
        guard !isRemoteOutput else {
            message = "Return playback here before changing the shared queue."
            return
        }
        guard let server = conflict, let store else { return }
        conflict = nil; dirty = false
        await install(server, store: store)
        persist()
    }
    func keepDeviceSession() async {
        guard !transferring else { return }
        guard !isRemoteOutput else {
            message = "Return playback here before changing the shared queue."
            return
        }
        guard let server = conflict else { return }
        if let ids = snapshot.occurrenceIDs, let known = server.occurrenceIDs {
            let valid = Set(known)
            if !ids.allSatisfy(valid.contains) { snapshot.occurrenceIDs = nil }
        } else { snapshot.occurrenceIDs = nil }
        snapshot.undoSummary = nil
        snapshot.revision = server.revision; conflict = nil; dirty = true
        await syncNow()
    }
    private func changed() {
        guard !writesSuspended else { return }
        dirty = true; persist()
        guard store?.isOffline != true, syncTask == nil else { return }
        syncTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled, let self else { return }
            syncTask = nil
            await syncNow()
        }
    }
    func persist() {
        store?.music.persistCheckpoint(snapshot: snapshot, owner: identity)
        if let identity { LuminaPreferences.defaults.set(dirty, forKey: "lumina.music.dirty.\(identity)") }
    }

    func toggle() async {
        guard !writesSuspended, !transferring else { return }
        #if os(iOS)
        if isRemoteOutput { casting.togglePlayback(); return }
        #endif
        guard pendingSpeakerStop == nil else { message = "Stop the previous speaker before starting local playback."; return }
        if isSonos { await remote(action: playback?.isPlaying == true ? "pause" : "play"); return }
        if waitingForEntry != nil {
            guard snapshot.unavailablePolicy == "skip" else {
                message = "Waiting for requested album. Refresh requested albums or choose Skip, then Play."
                return
            }
            self.waitingForEntry = nil
            if let next = waitingNextIndex { await select(next) }
            else { message = "There are no more playable tracks after this requested album." }
            waitingNextIndex = nil
            return
        }
        if playback?.isPlaying == true { pause() }
        else {
            cancelContinuation()
            deliberatePlayback = true
            await transport?.resume()
        }
    }

    /// Returns true only when a valid paused queue is still restoring. The TV
    /// root can then retain one Remote Play/Pause intent without stealing a
    /// music detail's command to begin a fresh album.
    func toggleTVPausedRestoreIfNeeded() async -> Bool {
        guard restoringPausedQueue,
              conflict == nil,
              let index = snapshot.currentIndex,
              snapshot.queue.indices.contains(index),
              playback == nil || playback?.initiallyPaused == true else {
            #if LUMINA_UI_TESTING
            recordTVRestoreDiagnostic("remote-not-restoring")
            #endif
            return false
        }
        if transportReady {
            #if LUMINA_UI_TESTING
            recordTVRestoreDiagnostic("remote-ready")
            #endif
            await toggle()
        } else {
            pendingTVRestoreToggle.toggle()
            #if LUMINA_UI_TESTING
            recordTVRestoreDiagnostic("remote-pending")
            #endif
        }
        return true
    }

    #if LUMINA_UI_TESTING
    func recordTVRestoreRemoteOutcome(_ outcome: String) {
        recordTVRestoreDiagnostic(outcome)
    }
    #endif
    private static var currentOutputs: Set<String> {
        Set(AVAudioSession.sharedInstance().currentRoute.outputs.map(\.uid))
    }

    func rememberBackgroundOutputs() {
        backgroundOutputs = Self.currentOutputs
    }

    func checkBackgroundOutputs() {
        defer { backgroundOutputs = nil }
        if let backgroundOutputs, !backgroundOutputs.isSubset(of: Self.currentOutputs) {
            pauseForOutputLoss()
        }
    }

    private func pauseForOutputLoss() {
        pauseRevision &+= 1
        pendingTVRestoreToggle = false
        guard !isRemoteOutput, !isSonos || transferring else { return }
        cancelContinuation()
        #if os(iOS)
        casting.cancelPendingHandoff()
        #endif
        transport?.pause()
        if playback != nil { message = "Playback paused. Check the output before choosing Play." }
    }

    func pause() {
        pauseRevision &+= 1
        pendingTVRestoreToggle = false
        cancelContinuation()
        #if os(iOS)
        casting.cancelPendingHandoff()
        #endif
        guard !transferring else { transport?.pause(); return }
        #if os(iOS)
        if isRemoteOutput { casting.pause(); return }
        #endif
        if isSonos { Task { await remote(action: "pause") } }
        else { transport?.pause(); changed() }
    }
    func seek(_ seconds: Double) async {
        cancelContinuation()
        guard !writesSuspended, !transferring else { return }
        #if os(iOS)
        if isRemoteOutput { casting.seek(to: seconds); return }
        #endif
        if isSonos { await remote(action: "seek", value: Int(max(0, seconds))); return }
        await transport?.seek(seconds); changed()
    }
    func select(_ index: Int) async {
        cancelContinuation()
        guard !writesSuspended, !transferring else { return }
        guard tracks.indices.contains(index) else { return }
        if isSonos || isRemoteOutput {
            message = "Return playback here before choosing another queued track."
            return
        }
        await transport?.select(index)
        changed()
    }
    func step(_ offset: Int) async {
        guard !transferring else { return }
        #if os(iOS)
        if isRemoteOutput { await casting.step(by: offset); return }
        #endif
        if isSonos { await remote(action: offset < 0 ? "previous" : "next") }
        else { await select((playback?.queueIndex ?? 0) + offset) }
    }
    func cycleRepeat() {
        cancelContinuation()
        guard !transferring else { return }
        guard !isSonos, !isRemoteOutput else { return }
        snapshot.repeatMode = snapshot.repeatMode == "off" ? "all" : snapshot.repeatMode == "all" ? "one" : "off"
        playback?.configureAudioQueue(tracks.map(\.mediaItem), index: playback?.queueIndex ?? 0, repeatMode: snapshot.repeatMode)
        configureTransport(); changed()
    }
    var canMoveUpcoming: Bool {
        canEditMixQueue && !writingMixQueue && waitingForEntry == nil && !(syncing && snapshot.occurrenceIDs == nil)
    }

    var canShuffleUpcoming: Bool {
        guard canMoveUpcoming, let playback, tracks.count - playback.queueIndex > 2 else { return false }
        return snapshot.entries.isEmpty || snapshot.entries.count == tracks.count
    }

    func shuffleUpcoming() {
        guard canShuffleUpcoming, let playback else { return }
        guard let order = snapshot.shuffleUpcoming(after: playback.queueIndex) else {
            message = "Requested albums stay together. Shuffle is unavailable for this queue."
            return
        }
        tracks = snapshot.queue
        updateUpcoming(retainingOccurrences: order)
        configureTransport()
    }

    func move(from: Int, to: Int) {
        guard canMoveUpcoming, from != to, let playback, min(from, to) > playback.queueIndex else { return }
        let source = snapshot.logicalEntry(at: from) ?? from
        let target = snapshot.logicalEntry(at: to) ?? to
        guard snapshot.moveUpcoming(from: from, to: to) else {
            message = "Move tracks within the same section. Requested albums stay together."
            return
        }
        tracks = snapshot.queue
        playback.reflectQueueMove(from: from, to: to)
        if let id = snapshot.occurrenceIDs?.remove(at: source) {
            snapshot.occurrenceIDs?.insert(id, at: target)
        }
        updateUpcoming()
    }

    func remove(at index: Int) {
        guard canMoveUpcoming else { return }
        guard !isSonos, !isRemoteOutput, tracks.indices.contains(index), index > (playback?.queueIndex ?? -1) else { return }
        guard !snapshot.entries.contains(where: { $0.kind != "track" }) else { message = "Refresh requested albums before removing entries."; return }
        snapshot.occurrenceIDs?.remove(at: index)
        tracks.remove(at: index)
        if snapshot.entries.indices.contains(index) { snapshot.entries.remove(at: index) }
        playback?.reflectQueueRemoval(at: index)
        queueEdited()
    }
    private func queueEdited() {
        snapshot.queue = tracks
        if snapshot.entries.count != tracks.count {
            snapshot.entries = tracks.map { MusicQueueEntry(kind: "track", itemID: $0.id) }
        }
        snapshot.entryIndex = playback?.queueIndex
        updateUpcoming()
    }
    private func updateUpcoming(retainingOccurrences: [Int]? = nil) {
        message = nil
        snapshot.undoSummary = nil
        playback?.configureAudioQueue(tracks.map(\.mediaItem), index: playback?.queueIndex ?? 0, repeatMode: snapshot.repeatMode, retainingOccurrences: retainingOccurrences)
        transport?.replaceUpcoming(tracks)
        changed()
    }
    private func adoptSavedEntries(_ saved: MusicListeningSnapshot) {
        // Pruning a pending request can unblock Repeat All without changing any track IDs.
        func blocksNext() -> Bool {
            guard snapshot.unavailablePolicy == "wait", let from = transport?.state.index else { return false }
            let to = MusicPlaybackPolicy.nextIndex(current: from, count: tracks.count, repeatMode: snapshot.repeatMode)
            return pendingBoundary(from: from, to: to) != nil
        }
        let wasBlocked = blocksNext()
        adoptHistory(saved)
        snapshot.entries = saved.entries
        snapshot.entryIndex = saved.entryIndex
        if wasBlocked != blocksNext() { transport?.replaceUpcoming(tracks) }
    }
    private func logicalIndex(for flat: Int) -> Int? {
        snapshot.logicalEntry(at: flat) ?? (snapshot.entries.isEmpty ? nil : snapshot.entryIndex)
    }
    private func pendingBoundary(from: Int, to: Int?) -> Int? {
        guard snapshot.unavailablePolicy == "wait", let first = logicalIndex(for: from) else { return nil }
        let last = to.flatMap { logicalIndex(for: $0) }
        if to == from { return nil }
        let candidates: [Int]
        if let last, last > first { candidates = Array((first + 1)..<last) }
        else if let last { candidates = Array((first + 1)..<snapshot.entries.count) + Array(0..<last) }
        else { candidates = Array((first + 1)..<snapshot.entries.count) }
        return candidates.first { snapshot.entries[$0].state.map { $0 != "playable" } ?? false }
    }
    func refreshRequestedAlbums() async {
        guard !isRemoteOutput else {
            message = "Return playback here before changing the queued albums."
            return
        }
        await refreshSharedQueue()
    }
    func setUnavailablePolicy(_ policy: String) {
        cancelContinuation()
        guard !transferring else { return }
        guard !isRemoteOutput else {
            message = "Return playback here before changing the queued albums."
            return
        }
        snapshot.undoSummary = nil
        snapshot.unavailablePolicy = policy == "wait" ? "wait" : "skip"
        transport?.replaceUpcoming(tracks)
        changed()
    }

    func loadLyrics(retry: Bool = false) {
        lyricsTask?.cancel()
        guard let store, let playback else { return }
        let item = playback.request.item, owner = identity
        lyrics = store.music.cachedLyrics(for: item.id)
        lyricsError = nil; lyricsLoading = !store.isOffline
        guard !store.isOffline, isForeground else { lyricsLoading = false; return }
        lyricsTask = Task { [weak self] in
            guard let self else { return }
            defer { if identity == owner, self.playback?.request.item.id == item.id { lyricsLoading = false } }
            do {
                for poll in 0..<13 {
                    guard !store.isOffline else { return }
                    let value = try await store.music.lyrics(for: item, retry: retry && poll == 0)
                    guard !Task.isCancelled, owner == store.music.sessionIdentity, self.playback?.request.item.id == item.id else { return }
                    lyrics = value
                    retryAllowedAt = value.retryAfterSeconds.map { Date().addingTimeInterval(Double(max(0, $0))) }
                    if !value.refreshing { return }
                    try await Task.sleep(for: .seconds(5))
                }
            } catch {
                guard !Task.isCancelled, owner == store.music.sessionIdentity, self.playback?.request.item.id == item.id else { return }
                lyricsError = "Lyrics are unavailable. Try again when the server is reachable."
            }
        }
    }

    private func restorePreferences(owner: String?) {
        restoringPreferences = true
        defer { restoringPreferences = false }
        let values = owner.flatMap { LuminaPreferences.defaults.dictionary(forKey: "lumina.music.preferences.\($0)") }
        normalization = values?["normalization"] as? Bool ?? true
        crossfadeSeconds = values?["crossfadeSeconds"] as? Double ?? 0
        #if os(iOS)
        volume = Self.defaultLocalVolume
        #else
        volume = Float(values?["volume"] as? Double ?? Double(Self.defaultLocalVolume))
        #endif
        compatibility = values?["compatibility"] as? Bool ?? false
    }
    private func persistPreferences() {
        guard !restoringPreferences, let identity, identity == store?.music.sessionIdentity else { return }
        var values: [String: Any] = ["normalization": normalization, "crossfadeSeconds": crossfadeSeconds,
                                     "compatibility": compatibility]
        #if os(tvOS)
        values["volume"] = Double(volume)
        #endif
        LuminaPreferences.defaults.set(values, forKey: "lumina.music.preferences.\(identity)")
    }

    private func configureTransport() {
        transport?.configure(repeatMode: snapshot.repeatMode, crossfade: crossfadeSeconds, normalize: normalization, volume: volume, shuffle: snapshot.shuffle)
    }
    func setSleep(minutes: Int?) {
        sleepTimer?.cancel(); sleepTimer = nil
        sleepUntil = minutes.map { Date().addingTimeInterval(Double($0) * 60) }
        if let identity {
            let key = "lumina.music.sleep.\(identity)"
            if let sleepUntil { LuminaPreferences.defaults.set(sleepUntil.timeIntervalSince1970, forKey: key) }
            else { LuminaPreferences.defaults.removeObject(forKey: key) }
        }
        guard let deadline = sleepUntil else { return }
        let timer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
        timer.schedule(deadline: .now() + max(0, deadline.timeIntervalSinceNow), leeway: .milliseconds(100))
        timer.setEventHandler { [weak self] in Task { @MainActor in self?.enforceSleepDeadline() } }
        sleepTimer = timer; timer.resume()
    }
    private func restoreSleepDeadline(owner: String) {
        let value = LuminaPreferences.defaults.double(forKey: "lumina.music.sleep.\(owner)")
        if value > Date().timeIntervalSince1970 {
            sleepUntil = Date(timeIntervalSince1970: value)
            let timer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
            timer.schedule(deadline: .now() + max(0, value - Date().timeIntervalSince1970))
            timer.setEventHandler { [weak self] in Task { @MainActor in self?.enforceSleepDeadline() } }
            sleepTimer?.cancel(); sleepTimer = timer; timer.resume()
        } else { sleepUntil = nil }
    }
    func enforceSleepDeadline() {
        guard let sleepUntil, Date() >= sleepUntil else { return }
        cancelContinuation()
        transport?.pause()
        setSleep(minutes: nil)
        message = "Sleep timer paused playback."
    }
    func discoverSpeakers() async {
        guard let store else { return }
        let owner = identity
        busy = true; defer { if owner == identity { busy = false } }
        do {
            let discovered = try await store.music.speakers()
            guard owner == store.music.sessionIdentity else { return }
            speakers = discovered
        } catch { if owner == store.music.sessionIdentity { message = error.localizedDescription } }
    }
    func cast(to speaker: MusicSpeaker) async {
        cancelContinuation()
        guard !writesSuspended, !writingMixQueue, !busy, let store, let index = snapshot.currentIndex, tracks.indices.contains(index) else { return }
        let owner = identity, token = generation
        busy = true; transferring = true
        defer { if owner == identity, token == generation { busy = false; transferring = false } }
        do {
            let intent = pauseRevision
            let requested = Array(tracks.dropFirst(index).prefix(100)).map(\.id)
            let position = playback?.elapsedSeconds ?? snapshot.positionSeconds
            // Keep the prepared local source paused until the response matches this queue.
            if !isSonos { transport?.pause() }
            let result = try await store.music.cast(speakerID: speaker.id,
                itemIDs: requested, baseRevision: snapshot.revision,
                currentIndex: index, positionSeconds: position, compatibility: compatibility)
            guard owner == store.music.sessionIdentity, token == generation else {
                if owner == store.music.sessionIdentity {
                    message = "The speaker accepted a transfer after playback changed. Refresh the shared queue to check its output."
                }
                return
            }
            guard intent == pauseRevision, result.currentIndex == index,
                  result.session.activeOutput.ticketID == result.ticketID,
                  result.session.activeOutput.queueIndices == result.queueIndices,
                  result.queueIndices.first == index, result.queueIndices.count == result.queuedCount,
                  result.queueIndices.allSatisfy({ $0 >= index && $0 < index + requested.count }),
                  result.queueIndices == Array(Set(result.queueIndices)).sorted(),
                  result.session.queue.map(\.id) == tracks.map(\.id),
                  abs(result.positionSeconds - position) <= 0.25 else {
                _ = try? await store.music.control(ticketID: result.ticketID, action: "stop")
                if owner == identity, token == generation { message = "Transfer interrupted. Refresh the shared queue before resuming." }
                return
            }
            snapshot = result.session; tracks = result.session.queue
            dirty = false; persist()
            playback?.configureAudioQueue(tracks.map(\.mediaItem), index: result.currentIndex, repeatMode: snapshot.repeatMode)
            if result.excludedCount > 0 { message = "\(result.excludedCount) unsupported or unavailable tracks were excluded from the speaker." }
            startStatusPolling()
        } catch MusicAPIError.conflict(let server) {
            guard owner == store.music.sessionIdentity, token == generation else { return }
            conflict = server; message = "The shared queue changed. Choose which queue to keep before transferring."
        } catch { if owner == store.music.sessionIdentity, token == generation { message = error.localizedDescription } }
    }
    func returnHere() async {
        guard !writesSuspended, !busy, let store, let ticket = snapshot.activeOutput.ticketID else { return }
        let owner = identity, token = generation
        let targetTransport = transport
        let intent = pauseRevision
        busy = true; transferring = true
        defer { if owner == identity, token == generation { busy = false; transferring = false } }
        do {
            // Keep the grant until the local transport confirms the paused occurrence.
            _ = try await store.music.control(ticketID: ticket, action: "pause")
            guard owner == store.music.sessionIdentity, token == generation, intent == pauseRevision,
                  ticket == snapshot.activeOutput.ticketID, await pollStatus(),
                  (outputStatus?.transportState ?? outputStatus?.state) == "PAUSED_PLAYBACK",
                  outputStatus?.playing != true else { throw URLError(.cannotConnectToHost) }
            guard owner == store.music.sessionIdentity, token == generation else { return }
            let index = snapshot.currentIndex ?? 0
            guard tracks.indices.contains(index) else { return }
            let position = snapshot.positionSeconds
            guard intent == pauseRevision else { return }
            targetTransport?.replaceUpcoming(tracks)
            await targetTransport?.select(index, position: position, playing: false)
            guard owner == store.music.sessionIdentity, token == generation, intent == pauseRevision else { return }
            guard let staged = targetTransport?.state, staged.error == nil, !staged.playing,
                  staged.index == index, abs(staged.position - position) <= 0.25 else {
                targetTransport?.pause()
                throw URLError(.cannotDecodeContentData)
            }
            await targetTransport?.resume()
            let confirmed = await targetTransport?.confirmPlaying() == true
            guard owner == store.music.sessionIdentity, token == generation else { return }
            guard confirmed, intent == pauseRevision, let target = targetTransport?.state,
                  target.index == index, abs(target.position - position) <= 0.25 else {
                targetTransport?.pause()
                throw URLError(.cannotDecodeContentData)
            }
            do {
                let saved = try await store.music.saveSession(itemIDs: tracks.map(\.id), currentIndex: index,
                    positionSeconds: snapshot.positionSeconds, repeatMode: snapshot.repeatMode, shuffle: snapshot.shuffle,
                    baseRevision: snapshot.revision, acknowledgedOutputTicket: ticket, entries: snapshot.entries,
                    entryIndex: snapshot.entryIndex, unavailablePolicy: snapshot.unavailablePolicy,
                    occurrenceIDs: snapshot.occurrenceIDs)
                guard owner == store.music.sessionIdentity, token == generation else {
                    if owner == store.music.sessionIdentity {
                        message = "Output ownership changed during the return. Refresh the shared queue before continuing."
                    }
                    return
                }
                snapshot = saved; dirty = false; persist()
            } catch {
                if owner == store.music.sessionIdentity, token == generation { targetTransport?.pause() }
                throw error
            }
            do { _ = try await store.music.control(ticketID: ticket, action: "stop") }
            catch {
                guard owner == store.music.sessionIdentity, token == generation else { return }
                targetTransport?.pause(); pendingSpeakerStop = ticket
                throw error
            }
            guard owner == store.music.sessionIdentity, token == generation else { return }
            statusTask?.cancel(); outputStatus = nil
            if let state = targetTransport?.state { playback?.receiveAudioState(state) }
        } catch MusicAPIError.conflict(let server) {
            guard owner == store.music.sessionIdentity, token == generation else { return }
            conflict = server; message = "Output ownership changed. Resolve the shared queue before returning here."
        } catch { if owner == store.music.sessionIdentity, token == generation { message = error.localizedDescription } }
    }
    func startStatusPolling() {
        statusTask?.cancel()
        guard isForeground else { statusTask = nil; return }
        statusTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, self.isSonos, self.store?.isOffline != true else { return }
                if !self.transferring { await pollStatus() }
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }
    @discardableResult private func pollStatus() async -> Bool {
        guard let ticket = snapshot.activeOutput.ticketID, let store else { return false }
        let owner = identity, token = generation
        statusRevision &+= 1
        let revision = statusRevision
        func isCurrent() -> Bool {
            !Task.isCancelled && revision == statusRevision && token == generation
                && owner == store.music.sessionIdentity && ticket == snapshot.activeOutput.ticketID
        }
        do {
            let value = try await store.music.status(ticketID: ticket)
            guard isCurrent() else { return false }
            guard let number = value.track?.trackNumber, number > 0,
                  let indices = snapshot.activeOutput.queueIndices, indices.indices.contains(number - 1),
                  tracks.indices.contains(indices[number - 1]),
                  let position = value.track?.positionSeconds ?? value.positionSeconds,
                  position.isFinite, position >= 0 else { throw URLError(.badServerResponse) }
            let index = indices[number - 1]
            if index != snapshot.currentIndex {
                let request = try await store.preparePlayback(for: tracks[index].mediaItem)
                guard isCurrent() else { return false }
                snapshot.currentIndex = index
                snapshot.entryIndex = logicalIndex(for: index)
                playback?.configureAudioQueue(tracks.map(\.mediaItem), index: index, repeatMode: snapshot.repeatMode)
                playback?.receiveAudioTrack(request, index: index)
            }
            outputStatus = value
            snapshot.positionSeconds = position
            let playing = value.playing ?? ((value.transportState ?? value.state ?? "").uppercased() == "PLAYING")
            playback?.receiveAudioState(.init(index: index, position: position, playing: playing))
            persist()
            return true
        } catch {
            guard isCurrent() else { return false }
            outputStatus = nil
            playback?.receiveAudioState(.init(index: snapshot.currentIndex ?? 0,
                                              position: snapshot.positionSeconds, playing: false))
            message = "The remote output is not responding. Retry before returning playback here."
            return false
        }
    }
    func retryStoppingSpeaker() async {
        guard let ticket = pendingSpeakerStop, let store else { return }
        let owner = identity
        do {
            _ = try await store.music.control(ticketID: ticket, action: "stop")
            guard owner == store.music.sessionIdentity else { return }
            pendingSpeakerStop = nil
            message = "Speaker stopped. Choose Play to resume here."
        } catch {
            if owner == store.music.sessionIdentity { message = "The speaker has not acknowledged Stop. Local playback remains paused." }
        }
    }
    private func remote(action: String, value: Int? = nil) async {
        guard let ticket = snapshot.activeOutput.ticketID, let store else { return }
        let owner = identity
        do {
            _ = try await store.music.control(ticketID: ticket, action: action, value: value)
            guard owner == store.music.sessionIdentity, ticket == snapshot.activeOutput.ticketID else { return }
            await pollStatus()
        } catch { if owner == store.music.sessionIdentity { message = error.localizedDescription } }
    }

    /// Snapshot only local queue state. The Cast controller owns receiver state and may not
    /// infer a track from a receiver URL.
    func musicCastState() -> (index: Int, track: LuminaCore.MusicTrack, position: Double, playing: Bool)? {
        guard let index = snapshot.currentIndex, tracks.indices.contains(index) else { return nil }
        let position = max(0, playback?.elapsedSeconds ?? snapshot.positionSeconds)
        return (index, tracks[index], position, playback?.isPlaying == true)
    }

    func prepareMusicCastTicket(for index: Int, position: Double) async throws -> MusicReceiverTicket {
        guard let store, identity == store.music.sessionIdentity else {
            throw LuminaError.notSignedIn
        }
        let projection = musicCastTracks(from: index)
        guard !projection.isEmpty else { throw LuminaError.notSignedIn }
        return try await store.prepareMusicReceiver(itemIDs: projection.map { $0.track.id }, currentIndex: 0,
                                                    positionSeconds: position)
    }

    func beginMusicCastHandoff() {
        cancelContinuation()
        transport?.pause()
        playback?.receiveAudioState(.init(index: snapshot.currentIndex ?? 0,
                                           position: snapshot.positionSeconds, playing: false))
    }

    func receiveMusicCastStatus(index: Int, position: Double, playing: Bool) {
        guard tracks.indices.contains(index) else { return }
        snapshot.currentIndex = index
        snapshot.entryIndex = logicalIndex(for: index)
        snapshot.positionSeconds = max(0, position)
        playback?.receiveAudioState(.init(index: index, position: snapshot.positionSeconds, playing: playing))
        persist()
    }

    func returnFromMusicCast(index: Int, position: Double, playing: Bool) async -> Bool {
        guard tracks.indices.contains(index), let transport else { return false }
        await transport.select(index, position: max(0, position), playing: false)
        guard self.transport === transport, transport.state.error == nil,
              transport.state.index == index, abs(transport.state.position - position) <= 0.25 else { return false }
        if playing { await transport.resume() }
        let resumed: Bool
        if playing { resumed = await transport.confirmPlaying() }
        else { resumed = true }
        guard resumed else { transport.pause(); return false }
        receiveMusicCastStatus(index: index, position: max(0, position), playing: playing)
        return true
    }

    func musicCastTrack(at index: Int) -> LuminaCore.MusicTrack? {
        tracks.indices.contains(index) ? tracks[index] : nil
    }

    func musicCastTracks(from index: Int) -> [(index: Int, track: LuminaCore.MusicTrack)] {
        guard tracks.indices.contains(index) else { return [] }
        return Array(tracks[index...].prefix(100).enumerated()).map { offset, track in
            (index + offset, track)
        }
    }

    func musicCastQueueIsLimited(from index: Int, limit: Int) -> Bool {
        tracks.indices.contains(index) && tracks.distance(from: index, to: tracks.endIndex) > limit
    }
    func setOutputVolume(_ value: Float) async {
        volumeTask?.cancel()
        #if os(iOS)
        if isRemoteOutput { casting.setVolume(Double(value)); return }
        #endif
        guard isSonos else {
            remoteVolumeDraft = nil
            #if os(tvOS)
            volume = value
            #endif
            return
        }
        let target = min(1, max(0, value)), owner = identity, ticket = snapshot.activeOutput.ticketID
        remoteVolumeDraft = target
        volumeTask = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
            guard let self, !Task.isCancelled, owner == identity,
                  owner == store?.music.sessionIdentity, ticket == snapshot.activeOutput.ticketID else { return }
            await remote(action: "volume", value: Int(target * 100))
            if !Task.isCancelled, owner == identity { remoteVolumeDraft = nil }
        }
    }
    func stop() {
        cancelContinuation()
        // Session teardown hides local state without writing another member's queue.
        cancelRestoreTask()
        guard let store, identity == store.music.sessionIdentity else {
            #if os(iOS)
            casting.detach()
            #endif
            clearPlayback()
            identity = nil; speakers = []; outputStatus = nil; conflict = nil; pendingSpeakerStop = nil
            return
        }
        guard !busy else { return }
        if isRemoteOutput {
            #if os(iOS)
            casting.detach()
            #endif
            clearPlayback()
            return
        }
        let owner = identity
        if let ticket = pendingSpeakerStop ?? snapshot.activeOutput.ticketID {
            busy = true
            Task {
                defer { if owner == identity { busy = false } }
                do {
                    _ = try await store.music.control(ticketID: ticket, action: "stop")
                    guard owner == store.music.sessionIdentity else { return }
                    clearPlayback(); pendingSpeakerStop = nil
                    dirty = true; persist(); await syncNow()
                } catch {
                    guard owner == store.music.sessionIdentity else { return }
                    message = "The speaker has not acknowledged Stop. Its controls remain available."
                }
            }
        } else {
            clearPlayback()
            dirty = true; persist()
            Task { await syncNow() }
        }
    }

    private func clearPlayback() {
        cancelContinuation()
        #if os(iOS)
        casting.detach()
        #endif
        cancelRestoreTask()
        volumeTask?.cancel(); volumeTask = nil; remoteVolumeDraft = nil
        waitingForEntry = nil; waitingNextIndex = nil
        generation += 1
        transportReady = false
        clearTVRestoreToggle()
        startTask?.cancel(); lyricsTask?.cancel(); statusTask?.cancel(); syncTask?.cancel(); syncTask = nil
        transport?.onChange = nil; transport?.onTrack = nil; transport?.onUnsupportedAudio = nil
        playback?.audioOwner = nil; playback?.close(); playback = nil
        transport?.stop(); transport = nil
        preparedTracks = nil
        tracks = []; snapshot.queue = []; snapshot.currentIndex = nil; snapshot.positionSeconds = 0
        compatibleAudioIDs.removeAll()
        snapshot.occurrenceIDs = nil; snapshot.queueGeneration = nil; snapshot.undoSummary = nil
        snapshot.entries = []; snapshot.entryIndex = nil; snapshot.activeOutput = .init()
        lyrics = nil; lyricsError = nil; lyricsLoading = false
        setSleep(minutes: nil)
    }

    private func clearTVRestoreToggle() {
        pendingTVRestoreToggle = false
        restoringPausedQueue = false
    }

    private func cancelRestoreTask() {
        restoreTaskGeneration += 1
        restoreTask?.cancel()
        restoreStartTask?.cancel()
        restoreTask = nil
        restoreStartTask = nil
        if syncAgainRestoreTaskID != nil { syncAgain = false }
        syncAgainRestoreTaskID = nil
        clearTVRestoreToggle()
    }

    private func isCurrentRestoreTask(_ taskID: Int?) -> Bool {
        taskID == nil || taskID == restoreTaskGeneration
    }
}
