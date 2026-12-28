import AVFoundation
import LuminaCore

extension NativeAudioSession {
    func restorePreferences(owner: String?) {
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
    func persistPreferences() {
        guard !restoringPreferences, let identity, identity == store?.music.sessionIdentity else { return }
        var values: [String: Any] = ["normalization": normalization, "crossfadeSeconds": crossfadeSeconds,
                                     "compatibility": compatibility]
        #if os(tvOS)
        values["volume"] = Double(volume)
        #endif
        LuminaPreferences.defaults.set(values, forKey: "lumina.music.preferences.\(identity)")
    }

    func configureTransport() {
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
    func restoreSleepDeadline(owner: String) {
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
    @discardableResult func pollStatus() async -> Bool {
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
    func remote(action: String, value: Int? = nil) async {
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
}
