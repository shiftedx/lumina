import Foundation
import LuminaCore
import Observation

@MainActor @Observable
final class MusicRoomController {
    private struct Context {
        let session: NativeAudioSession
        let playback: PlaybackModel
        let store: LuminaStore
        let owner: String
    }

    @ObservationIgnored private weak var session: NativeAudioSession?
    @ObservationIgnored private var roomTask: Task<Void, Never>?
    @ObservationIgnored private var membershipOwner: String?
    @ObservationIgnored private var followedTrackID: String?
    @ObservationIgnored private var followerSyncing = false

    private(set) var membership: MusicRoomMembership?
    var joinCode = ""
    private(set) var isWorking = false
    private(set) var errorMessage: String?
    private(set) var statusMessage: String?

    init(session: NativeAudioSession) {
        self.session = session
    }

    var isHost: Bool { membership?.role == .host }
    var isFollower: Bool { membership?.role == .follower }
    var roomCode: String? { membership?.code }
    var snapshot: MusicRoomSnapshot? { membership?.snapshot }

    var currentPlaybackTrackID: String? {
        currentContext()?.playback.request.item.isAudio == true ? currentContext()?.playback.request.item.id : nil
    }

    var needsFollowerPlayback: Bool {
        guard isFollower, let track = membership?.snapshot.track, let current = currentPlaybackTrackID else { return false }
        return normalizedTrackID(track.id) != normalizedTrackID(current)
    }

    var suggestionCandidates: [MusicTrack] {
        guard isFollower, let context = currentContext() else { return [] }
        var seen = Set<String>()
        var candidates = context.session.tracks
        if let current = context.session.tracks[safe: context.playback.queueIndex], !candidates.contains(where: { $0.id == current.id }) {
            candidates.insert(current, at: 0)
        }
        if !candidates.contains(where: { normalizedTrackID($0.id) == normalizedTrackID(context.playback.request.item.id) }) {
            candidates.insert(MusicTrack(downloadedItem: context.playback.request.item), at: 0)
        }
        return Array(candidates.filter { seen.insert(normalizedTrackID($0.id)).inserted }.prefix(8))
    }

    func activate() {
        guard membership != nil else { return }
        startRoomTaskIfNeeded()
    }

    func createRoom() async {
        guard !isWorking, membership == nil, let context = currentContext(requireActive: true) else { return }
        isWorking = true
        errorMessage = nil
        statusMessage = nil
        defer { isWorking = false }

        let trackID = context.playback.request.item.isAudio ? context.playback.request.item.id : nil
        do {
            let created = try await context.store.music.createMusicRoom(
                trackID: trackID,
                positionSeconds: roomPosition(context.playback.elapsedSeconds),
                isPlaying: context.playback.isPlaying
            )
            guard ownerIsCurrent(context.owner, session: context.session, requireActive: true) else { return }
            membership = created
            membershipOwner = context.owner
            followedTrackID = nil
            statusMessage = "Room created. Share the code with household members."
            startRoomTaskIfNeeded()
        } catch {
            guard ownerIsCurrent(context.owner, session: context.session, requireActive: false), !(error is CancellationError) else { return }
            errorMessage = roomErrorMessage(error)
        }
    }

    func joinRoom() async {
        guard !isWorking, membership == nil, let context = currentContext(requireActive: true) else { return }
        let code = joinCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard code.count == 6 else {
            errorMessage = MusicRoomError.invalidCode.localizedDescription
            return
        }
        isWorking = true
        errorMessage = nil
        statusMessage = nil
        defer { isWorking = false }

        do {
            let joined = try await context.store.music.joinMusicRoom(code: code)
            guard ownerIsCurrent(context.owner, session: context.session, requireActive: true) else { return }
            membership = joined
            membershipOwner = context.owner
            joinCode = ""
            followedTrackID = nil
            statusMessage = "Joined the listening room."
            startRoomTaskIfNeeded()
            if joined.role == .follower { await synchronizeFollower(joined.snapshot, owner: context.owner) }
        } catch {
            guard ownerIsCurrent(context.owner, session: context.session, requireActive: false), !(error is CancellationError) else { return }
            errorMessage = roomErrorMessage(error)
        }
    }

    /// Leaving as a follower is deliberately local. The contract has no
    /// participant-leave mutation; stopping polling is enough to release this
    /// member's opt-in room membership, while the host lease remains intact.
    func leaveRoom() {
        guard membership != nil else { return }
        stopRoomLocally(message: "Left the listening room.")
    }

    func endRoom() async {
        guard !isWorking, isHost, let membership, let context = currentContext(requireActive: true),
              membershipOwner == context.owner else { return }
        isWorking = true
        errorMessage = nil
        defer { isWorking = false }

        do {
            try await context.store.music.endMusicRoom(roomID: membership.roomID)
            guard ownerIsCurrent(context.owner, session: context.session, requireActive: true) else { return }
            stopRoomLocally(message: "Listening room ended.")
        } catch {
            guard ownerIsCurrent(context.owner, session: context.session, requireActive: false), !(error is CancellationError) else { return }
            if roomHasGoneAway(error) {
                stopRoomLocally(message: "Listening room ended.")
            } else {
                errorMessage = roomErrorMessage(error)
            }
        }
    }

    func followRoomTrack() async {
        guard isFollower, let context = currentContext(requireActive: true), let snapshot = membership?.snapshot else { return }
        await synchronizeFollower(snapshot, owner: context.owner)
    }

    func suggest(_ track: MusicTrack) async {
        guard !isWorking, isFollower, let membership, let context = currentContext(requireActive: true),
              membershipOwner == context.owner else { return }
        isWorking = true
        errorMessage = nil
        defer { isWorking = false }

        do {
            let result = try await context.store.music.suggestMusicRoomTrack(roomID: membership.roomID, trackID: track.id)
            guard ownerIsCurrent(context.owner, session: context.session, requireActive: true),
                  self.membership?.roomID == membership.roomID else { return }
            self.membership?.snapshot = result.snapshot
            statusMessage = "Suggestion sent."
        } catch {
            guard ownerIsCurrent(context.owner, session: context.session, requireActive: false), !(error is CancellationError) else { return }
            errorMessage = roomErrorMessage(error)
        }
    }

    func playSuggestion(_ suggestion: MusicRoomSuggestion) async {
        guard !isWorking, isHost, let membership, let context = currentContext(requireActive: true),
              membershipOwner == context.owner else { return }
        isWorking = true
        errorMessage = nil
        defer { isWorking = false }

        do {
            try await adoptRoomTrack(suggestion.track, position: 0, isPlaying: true, context: context)
            guard ownerIsCurrent(context.owner, session: context.session, requireActive: true),
                  let current = currentContext(requireActive: true) else { return }
            let published = try await current.store.music.heartbeatMusicRoom(
                roomID: membership.roomID,
                trackID: current.playback.request.item.id,
                positionSeconds: roomPosition(current.playback.elapsedSeconds),
                isPlaying: true
            )
            guard ownerIsCurrent(context.owner, session: context.session, requireActive: true),
                  self.membership?.roomID == membership.roomID else { return }
            self.membership?.snapshot = published
            statusMessage = "Now playing the suggested track."
        } catch {
            guard ownerIsCurrent(context.owner, session: context.session, requireActive: false), !(error is CancellationError) else { return }
            errorMessage = error is LuminaError ? "This track could not be played on this device." : roomErrorMessage(error)
        }
    }

    private func startRoomTaskIfNeeded() {
        guard roomTask == nil, membership != nil else { return }
        roomTask = Task { [weak self] in
            guard let self else { return }
            await self.runRoomLoop()
        }
    }

    private func runRoomLoop() async {
        defer { roomTask = nil }
        while !Task.isCancelled {
            guard let membership else { return }
            guard let context = currentContext(), membershipOwner == context.owner else {
                stopRoomLocally()
                return
            }
            guard context.session.isForeground else {
                guard await sleep(seconds: 5) else { return }
                continue
            }

            do {
                if membership.role == .host {
                    try await publishHostHeartbeat(membership, context: context)
                } else {
                    try await pollFollowerRoom(membership, context: context)
                }
            } catch {
                guard !Task.isCancelled, ownerIsCurrent(context.owner, session: context.session, requireActive: false) else { return }
                if roomHasGoneAway(error) {
                    stopRoomLocally(message: "The listening room is no longer available.")
                    return
                }
                errorMessage = roomErrorMessage(error)
            }

            let interval: Double = membership.role == .host ? 8 : 3
            guard await sleep(seconds: interval) else { return }
        }
    }

    private func publishHostHeartbeat(_ membership: MusicRoomMembership, context: Context) async throws {
        guard let current = currentContext(requireActive: true), current.owner == context.owner else { return }
        let trackID = current.playback.request.item.isAudio ? current.playback.request.item.id : nil
        let snapshot = try await current.store.music.heartbeatMusicRoom(
            roomID: membership.roomID,
            trackID: trackID,
            positionSeconds: roomPosition(current.playback.elapsedSeconds),
            isPlaying: current.playback.isPlaying
        )
        guard ownerIsCurrent(context.owner, session: context.session, requireActive: true), self.membership?.roomID == membership.roomID else { return }
        self.membership?.snapshot = snapshot
    }

    private func pollFollowerRoom(_ membership: MusicRoomMembership, context: Context) async throws {
        let snapshot = try await context.store.music.loadMusicRoom(roomID: membership.roomID)
        guard ownerIsCurrent(context.owner, session: context.session, requireActive: true), self.membership?.roomID == membership.roomID else { return }
        self.membership?.snapshot = snapshot
        if membership.role == .follower { await synchronizeFollower(snapshot, owner: context.owner) }
    }

    private func synchronizeFollower(_ snapshot: MusicRoomSnapshot, owner: String) async {
        guard !followerSyncing, isFollower, let membership, membership.snapshot.roomID == snapshot.roomID,
              ownerIsCurrent(owner, session: session, requireActive: true), let context = currentContext(requireActive: true) else { return }
        followerSyncing = true
        defer { followerSyncing = false }

        guard let track = snapshot.track else {
            if let followedTrackID, let current = currentContext(requireActive: true),
               normalizedTrackID(current.playback.request.item.id) == normalizedTrackID(followedTrackID) {
                current.session.pause()
            }
            followedTrackID = nil
            return
        }

        let targetPosition = snapshot.projectedPosition()
        let currentID = normalizedTrackID(context.playback.request.item.id)
        let targetID = normalizedTrackID(track.id)
        if currentID != targetID {
            do {
                try await adoptRoomTrack(track, position: targetPosition, isPlaying: snapshot.isPlaying, context: context)
                guard ownerIsCurrent(owner, session: context.session, requireActive: true) else { return }
                followedTrackID = targetID
            } catch is CancellationError {
                return
            } catch {
                errorMessage = "This room track could not be played on this device."
            }
            return
        }

        followedTrackID = targetID
        guard ownerIsCurrent(owner, session: context.session, requireActive: true),
              let current = currentContext(requireActive: true) else { return }
        let drift = targetPosition - current.playback.elapsedSeconds
        if drift.isFinite, abs(drift) > 0.75 {
            await current.session.seek(targetPosition)
        }
        guard ownerIsCurrent(owner, session: context.session, requireActive: true),
              let synchronized = currentContext(requireActive: true) else { return }
        if snapshot.isPlaying, !synchronized.playback.isPlaying {
            await synchronized.session.toggle()
        } else if !snapshot.isPlaying, synchronized.playback.isPlaying {
            synchronized.session.pause()
        }
    }

    private func adoptRoomTrack(_ track: MusicTrack, position: Double, isPlaying: Bool, context: Context) async throws {
        let request = try await context.store.preparePlayback(for: track.mediaItem, startPositionSeconds: roomPosition(position))
        guard ownerIsCurrent(context.owner, session: context.session, requireActive: true),
              let current = currentContext(requireActive: true), current.playback === context.playback else { throw CancellationError() }
        let model = PlaybackModel(request: request, store: context.store, queue: [track.mediaItem], queueIndex: 0,
                                  initiallyPaused: !isPlaying)
        current.session.adopt(model, preparedTracks: [track])
    }

    private func currentContext(requireActive: Bool = false) -> Context? {
        guard let session,
              let playback = session.playback,
              let owner = playback.store.music.sessionIdentity,
              playback.request.item.isAudio,
              !playback.closed,
              !playback.store.isOffline,
              !session.isRemoteOutput,
              !session.isSonos,
              !requireActive || session.isForeground else { return nil }
        return Context(session: session, playback: playback, store: playback.store, owner: owner)
    }

    private func ownerIsCurrent(_ owner: String, session: NativeAudioSession?, requireActive: Bool) -> Bool {
        guard let session, self.session === session, let current = currentContext(requireActive: false), current.owner == owner else { return false }
        return !requireActive || session.isForeground
    }

    func reset() {
        joinCode = ""
        errorMessage = nil
        statusMessage = nil
        stopRoomLocally()
    }

    private func stopRoomLocally(message: String? = nil) {
        membership = nil
        membershipOwner = nil
        followedTrackID = nil
        roomTask?.cancel()
        roomTask = nil
        if let message { statusMessage = message }
    }

    private func sleep(seconds: Double) async -> Bool {
        do {
            try await Task.sleep(for: .seconds(seconds))
            return !Task.isCancelled
        } catch {
            return false
        }
    }

    private func roomPosition(_ value: Double) -> Double {
        guard value.isFinite else { return 0 }
        return min(604_800, max(0, value))
    }

    private func normalizedTrackID(_ value: String) -> String {
        value.replacingOccurrences(of: "-", with: "").lowercased()
    }

    private func roomHasGoneAway(_ error: Error) -> Bool {
        guard case MusicAPIError.http(let status) = error else { return false }
        return status == 401 || status == 403 || status == 404
    }

    private func roomErrorMessage(_ error: Error) -> String {
        if let error = error as? MusicRoomError { return error.localizedDescription }
        if case MusicAPIError.http(let status) = error {
            switch status {
            case 409: return "The listening room is full."
            case 422: return "That listening room request is invalid."
            default: return "The listening room is unavailable. Try again later."
            }
        }
        return "The listening room is unavailable. Try again later."
    }
}

private extension Array {
    subscript(safe index: Index) -> Element? { indices.contains(index) ? self[index] : nil }
}
