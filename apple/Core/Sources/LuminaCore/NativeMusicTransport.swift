import AVFoundation
import Darwin

/// Two file-backed engine slots at most. Unknown or large files use AVQueuePlayer instead.
/// Only the decoded path schedules its successor against the same audio clock.
@MainActor
public final class NativeMusicTransport {
    public struct State: Sendable {
        public var index: Int
        public var position: Double
        public var playing: Bool
        public var finished: Bool
        public var error: String?
        public init(index: Int, position: Double, playing: Bool, finished: Bool = false, error: String? = nil) {
            self.index = index; self.position = position; self.playing = playing; self.finished = finished; self.error = error
        }
    }
    private final class PreparedAudio: @unchecked Sendable {
        let file: AVAudioFile
        let temporary: URL?
        var duration: Double { Double(file.length) / file.processingFormat.sampleRate }
        init(file: AVAudioFile, temporary: URL?) { self.file = file; self.temporary = temporary }
        deinit { if let temporary { try? FileManager.default.removeItem(at: temporary) } }
    }
    private struct Slot {
        let audio: PreparedAudio
        var index: Int
        let node: Int
        var hostStart: UInt64
        let offset: Double
        let length: Double
        var end: UInt64 { hostStart + AVAudioTime.hostTime(forSeconds: length) }
    }
    public enum Mode: Sendable { case decoded, progressive, streaming }
    public private(set) var mode = Mode.streaming

    public enum Boundary: Equatable, Sendable {
        case ready, preparing, ineligible(String)
    }

    /// Read the existing slots without requesting another asset or probing the route.
    public var boundary: Boundary {
        if blockedAdvance != nil { return .ineligible("Waiting for a library request") }
        guard state.playing else { return .ineligible("Playback inactive") }
        guard MusicPlaybackPolicy.nextIndex(current: state.index, count: tracks.count, repeatMode: repeatMode) != nil
        else { return .ineligible("End of queue") }
        if fallbackNext != nil { return .ineligible("Preload unavailable. Retrying at the boundary.") }
        guard mode == .decoded else { return .ineligible("System player controls the transition") }
        guard crossfade == 0 else { return .ineligible("Crossfade enabled") }
        guard let next, let current else { return .preparing }
        return next.hostStart == current.end ? .ready : .ineligible("Next track prepared late")
    }
    public private(set) var state: State
    public var onChange: ((State) -> Void)?
    public var onNaturalEnd: ((Int) -> Void)?
    public var onTrack: ((PlaybackRequest, Int) -> Void)?
    public var onMode: ((Mode) -> Void)?
    public private(set) var quality: MusicPlaybackQuality? {
        didSet { onQuality?(quality) }
    }
    public var evidence: MusicEvidence? {
        guard tracks.indices.contains(state.index) else { return nil }
        if mode == .decoded {
            guard current?.index == state.index else { return nil }
        } else {
            guard let item = streaming?.currentItem, item === currentStreamItem else { return nil }
        }
        let track = tracks[state.index]
        let source = MusicEvidence.Format(codec: track.codec, sampleRate: track.sampleRate.map { Double($0) },
                                          channels: track.channels, bitDepth: track.bitDepth)
        let path: MusicEvidence.Mode = switch mode {
        case .decoded: .decoded
        case .progressive: .progressive
        case .streaming: .streaming
        }
        var gain: Double?
        if mode == .decoded, let current {
            let stages = gainStages[current.node]
            let db = Double(stages[0].globalGain + stages[1].globalGain)
            if db.isFinite { gain = pow(10.0, db / 20) }
        }
        guard let request = requests[state.index] else { return nil }
        let compatible = URLComponents(url: request.url, resolvingAgainstBaseURL: false)?
            .queryItems?.contains { $0.name == "format" && $0.value == "flac" } == true
        let snapshot = MusicEvidence.playback(
            path: path, saved: request.url.isFileURL, compatible: compatible, source: source,
            delivered: quality.map { MusicEvidence.Format($0.input).observation(.asset) }
                ?? .init(qualityTask == nil ? .unknown : .pending, .asset),
            processing: quality?.processed.map { MusicEvidence.Format($0) }, gain: gain)
        #if os(iOS) || os(tvOS)
        // Read the current route on demand. Never retain a receiver after disconnection.
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        if outputs.contains(where: { $0.portType == .airPlay }) {
            return snapshot.withRoute(.init(.observed, .system, .airplay))
        }
        #if os(tvOS)
        if !outputs.isEmpty { return snapshot.withRoute(.init(.observed, .system, .tv)) }
        #endif
        #endif
        return snapshot
    }

    public var onQuality: ((MusicPlaybackQuality?) -> Void)?
    private var qualityTask: Task<Void, Never>?
    private var qualityProbeID: ObjectIdentifier?
    public var onUnsupportedAudio: (() -> Void)?
    public var allowsAdvance: ((Int, Int?) -> Bool)?
    public var onBlockedAdvance: ((Int, Int?) -> Void)?
    public var source: (Int) async throws -> PlaybackRequest
    private var tracks: [MusicTrack]
    private var gains: [Float] = []
    private var sourceQueueEligible = false
    private var lastTickState: State?
    private var requests: [Int: PlaybackRequest] = [:]
    private var engine: AVAudioEngine?
    private var nodes: [AVAudioPlayerNode] = []
    private var gainStages: [[AVAudioUnitEQ]] = []
    private var current: Slot?
    private var next: Slot?
    private var retiring: Slot?
    private var streaming: AVQueuePlayer?
    private var progressiveAssets: [ObjectIdentifier: ProgressiveMusicAsset] = [:]
    private var bufferedStreams: Set<ObjectIdentifier> = []
    private var streamItems: [ObjectIdentifier: Int] = [:]
    private var streamObserver: Any?
    private var timer: Task<Void, Never>?
    private var loading: Task<Void, Never>?
    private var generation = 0
    private var lookaheadGeneration = 0
    private var repeatMode = "off"
    private var crossfade = 0.0
    private var normalize = true
    private var shuffle = false
    private var volume: Float = 0.8
    private var streamIndex: Int?
    private var streamCurrentItem: ObjectIdentifier?
    private var currentStreamItem: AVPlayerItem?
    private var fallbackNext: Int?
    private var preparingNext = false
    private var blockedAdvance: (from: Int, to: Int?)?
    private var wantsPlayback = false
    private var pausedAt: UInt64?
    private var playbackStartsAt: UInt64 = 0

    public init(tracks: [MusicTrack], index: Int, position: Double, source: @escaping (Int) async throws -> PlaybackRequest) {
        self.tracks = tracks
        self.state = State(index: index, position: max(0, position), playing: false)
        self.source = source
        rebuildGainPolicy()
    }

    isolated deinit {
        qualityTask?.cancel()
        if let streamObserver { streaming?.removeTimeObserver(streamObserver) }
        progressiveAssets.values.forEach { $0.cancel() }
    }

    private func prepareEngine() -> AVAudioEngine {
        if let engine { return engine }
        let engine = AVAudioEngine()
        self.engine = engine
        nodes = [AVAudioPlayerNode(), AVAudioPlayerNode()]
        gainStages = (0..<2).map { _ in [AVAudioUnitEQ(numberOfBands: 0), AVAudioUnitEQ(numberOfBands: 0)] }
        engine.mainMixerNode.outputVolume = volume
        let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
        for index in nodes.indices {
            let node = nodes[index], stages = gainStages[index]
            engine.attach(node)
            stages.forEach { engine.attach($0) }
            engine.connect(node, to: stages[0], format: format)
            engine.connect(stages[0], to: stages[1], format: format)
            engine.connect(stages[1], to: engine.mainMixerNode, format: format)
        }
        return engine
    }

    public func configure(repeatMode: String, crossfade: Double, normalize: Bool, volume: Float, shuffle: Bool = false) {
        let changed = self.repeatMode != repeatMode || self.crossfade != crossfade
        self.repeatMode = repeatMode
        self.crossfade = min(12, max(0, crossfade))
        let gainsChanged = self.normalize != normalize || self.shuffle != shuffle
        self.normalize = normalize
        self.shuffle = shuffle
        if gainsChanged { rebuildGainPolicy() }
        self.volume = min(1, max(0, volume))
        engine?.mainMixerNode.outputVolume = self.volume
        streaming?.volume = self.volume
        if changed { invalidateLookahead() }
        if gainsChanged, let next {
            applyGain(index: next.index, node: next.node, envelope: self.crossfade > 0 ? 0 : 1)
        }
        tick()
        requireProcessingIfNeeded()
    }

    public func start(playing: Bool = true) async { await start(playing: playing, reusing: nil) }

    // Paused changes leave the scheduled audio intact until resume or cancellation.
    public private(set) var pendingSourcePlayback: Bool?

    private var bufferCurrent = false
    public private(set) var bufferingUnavailable = false

    private func resetPlaybackChoice() {
        bufferCurrent = false
        bufferingUnavailable = false
        pendingSourcePlayback = nil
    }

    public var canSwitchSourcePlayback: Bool {
        guard let request = requests[state.index], quality != nil, mode != .streaming, !bufferingUnavailable,
              !request.url.isFileURL, request.methodLabel != "Compatible audio",
              retiring == nil, !state.finished, state.error == nil else { return false }
        return canUseSourcePlayer(request, index: state.index)
    }

    public func setSourcePlayback(_ enabled: Bool) async {
        let index = state.index
        tick()
        guard index == state.index, canSwitchSourcePlayback, let request = requests[index] else { return }
        pendingSourcePlayback = nil
        guard enabled != (mode == .progressive) else { return }
        guard wantsPlayback else {
            pendingSourcePlayback = enabled
            return
        }
        bufferCurrent = !enabled
        await start(playing: true, reusing: request)
    }

    private func start(playing: Bool, reusing request: PlaybackRequest?) async {
        stopRuntime()
        wantsPlayback = playing
        state.finished = false; state.error = nil
        let token = generation
        guard tracks.indices.contains(state.index) else { return }
        do {
            let resolved = request
            let request: PlaybackRequest
            if let resolved { request = resolved } else { request = try await source(state.index) }
            guard token == generation, !Task.isCancelled else { return }
            requests = [state.index: request]
            if resolved == nil { onTrack?(request, state.index) }
            let track = tracks[state.index]
            if !playing {
                state.playing = false; state.finished = false; state.error = nil
                onChange?(state)
                return
            }
            if !bufferCurrent, !request.url.isFileURL, canUseSourcePlayer(request, index: state.index) {
                mode = .progressive; onMode?(mode)
                try await beginStreaming(request, playing: playing)
                guard token == generation, !Task.isCancelled else { return }
            } else if MusicPlaybackPolicy.canBuffer(duration: track.duration, sampleRate: track.sampleRate, channels: track.channels),
               let audio = try await Self.prepare(request.url) {
                guard token == generation, !Task.isCancelled else { return }
                mode = .decoded; onMode?(mode)
                if playing { try beginDecoded(audio, index: state.index, offset: state.position) }
            } else {
                guard token == generation, !Task.isCancelled else { return }
                // Metadata admission does not guarantee a decodable, bounded input.
                if bufferCurrent, !request.url.isFileURL, canUseSourcePlayer(request, index: state.index) {
                    bufferCurrent = false
                    bufferingUnavailable = true
                    mode = .progressive
                } else {
                    mode = .streaming
                }
                onMode?(mode)
                try await beginStreaming(request, playing: playing)
                guard token == generation, !Task.isCancelled else { return }
            }
            state.playing = playing && (mode == .decoded || streaming?.timeControlStatus == .playing); state.finished = false; state.error = nil
            onChange?(state)
            if playing { startClock(); prepareNext() }
        } catch {
            guard token == generation, !Task.isCancelled else { return }
            stopRuntime(); state.playing = false
            state.error = error.localizedDescription
            onChange?(state)
        }
    }

    /// A handoff must acknowledge rendered playback, not merely a request to play.
    public func confirmPlaying(timeout: Double = 10) async -> Bool {
        let token = generation
        let deadline = ContinuousClock.now.advanced(by: .seconds(min(10, max(0, timeout))))
        repeat {
            guard token == generation, wantsPlayback, !Task.isCancelled else { return false }
            if mode == .decoded, let current, mach_absolute_time() >= playbackStartsAt,
               engine?.isRunning == true, nodes[current.node].isPlaying,
               let rendered = nodes[current.node].lastRenderTime, rendered.hostTime >= playbackStartsAt { return true }
            if mode != .decoded, streaming?.currentItem?.status == .readyToPlay,
               streaming?.timeControlStatus == .playing {
                state.playing = true
                return true
            }
            do { try await Task.sleep(for: .milliseconds(50)) } catch { return false }
        } while ContinuousClock.now < deadline
        return false
    }

    public func pause() {
        tick()
        if wantsPlayback, current != nil || streaming?.currentItem != nil {
            generation += 1
            lookaheadGeneration += 1
            loading?.cancel(); loading = nil; preparingNext = false
            timer?.cancel(); timer = nil
            pausedAt = mach_absolute_time()
            wantsPlayback = false
            nodes.forEach { $0.pause() }
            engine?.pause()
            progressiveAssets.values.forEach { $0.setPaused(true) }
            streaming?.pause()
            lastTickState = nil
        } else if pausedAt == nil { stopRuntime() }
        state.playing = false
        onChange?(state)
    }

    public func resume() async {
        guard !wantsPlayback else { return }
        if let enabled = pendingSourcePlayback {
            pendingSourcePlayback = nil
            if canSwitchSourcePlayback, let request = requests[state.index] {
                bufferCurrent = !enabled
                await start(playing: true, reusing: request)
                return
            }
        }
        if mode == .progressive, let request = requests[state.index], !canUseSourcePlayer(request, index: state.index) {
            await start(playing: true, reusing: request)
            return
        }
        guard let pausedAt, !state.finished else { await start(); return }
        do {
            if mode == .decoded, current != nil, let engine {
                try engine.start()
                let resumeAt = mach_absolute_time() + AVAudioTime.hostTime(forSeconds: 0.08)
                playbackStartsAt = resumeAt
                let shift = resumeAt - pausedAt
                // The sample timelines stay paused; move host-clock boundaries by
                // the same interval so queued starts and overlapping fades stay aligned.
                current?.hostStart += shift
                next?.hostStart += shift
                retiring?.hostStart += shift
                for slot in [current, next, retiring].compactMap({ $0 }) {
                    nodes[slot.node].play(at: AVAudioTime(hostTime: max(resumeAt, slot.hostStart)))
                }
                state.playing = true
            } else if let streaming, let item = streaming.currentItem, item.status != .failed {
                progressiveAssets.values.forEach { $0.setPaused(false) }
                streaming.play()
                state.playing = streaming.timeControlStatus == .playing
            } else { await start(); return }
            self.pausedAt = nil
            wantsPlayback = true
            tick()
            if wantsPlayback { startClock(); prepareNext() }
        } catch {
            stopRuntime()
            state.playing = false; state.error = error.localizedDescription
            onChange?(state)
        }
    }
    public func seek(_ seconds: Double) async {
        let wasPlaying = wantsPlayback
        state.position = min(max(0, seconds), tracks[state.index].duration ?? max(0, seconds))
        if mode == .progressive, let streaming, streaming.currentItem != nil {
            let token = generation
            let input = streaming.currentItem.flatMap { progressiveAssets[ObjectIdentifier($0)] }
            input?.beginSeek()
            defer { input?.endSeek() }
            await streaming.seek(to: CMTime(seconds: state.position, preferredTimescale: 600))
            guard token == generation else { return }
            onChange?(state)
        } else {
            if pendingSourcePlayback == true { bufferCurrent = false }
            await start(playing: wasPlaying)
        }
    }
    public func select(_ index: Int, position: Double = 0, playing: Bool = true) async {
        guard tracks.indices.contains(index) else { return }
        resetPlaybackChoice()
        state.index = index; state.position = max(0, position)
        await start(playing: playing)
    }
    // The same playing occurrence can move when Undo restores an earlier entry.
    public func replaceUpcoming(_ tracks: [MusicTrack], currentIndex: Int? = nil) {
        if let index = currentIndex, index != state.index {
            guard tracks.indices.contains(index), self.tracks.indices.contains(state.index),
                  tracks[index].id == self.tracks[state.index].id else { return }
            let request = requests[state.index]
            requests.removeAll()
            requests[index] = request
            state.index = index
            current?.index = index
            if let streamCurrentItem {
                streamIndex = index
                streamItems[streamCurrentItem] = index
            }
        }
        self.tracks = tracks
        rebuildGainPolicy()
        invalidateLookahead()
        requireProcessingIfNeeded()
    }
    public func stop() { resetPlaybackChoice(); pause(); stopRuntime(); state.finished = true; onChange?(state) }

    private func stopRuntime() {
        pendingSourcePlayback = nil
        qualityTask?.cancel(); qualityTask = nil; qualityProbeID = nil; quality = nil
        generation += 1
        wantsPlayback = false; blockedAdvance = nil; pausedAt = nil; playbackStartsAt = 0
        lastTickState = nil
        loading?.cancel(); loading = nil
        preparingNext = false; fallbackNext = nil
        timer?.cancel(); timer = nil
        nodes.forEach { $0.stop() }
        engine?.stop()
        if let streamObserver { streaming?.removeTimeObserver(streamObserver) }
        streamObserver = nil
        streaming?.pause(); streaming?.removeAllItems(); streaming = nil
        progressiveAssets.values.forEach { $0.cancel() }; progressiveAssets.removeAll(); bufferedStreams.removeAll()
        streamItems.removeAll(); streamIndex = nil; streamCurrentItem = nil; currentStreamItem = nil
        requests.removeAll()
        current = nil; next = nil; retiring = nil
    }

    private func applyGain(index: Int, node: Int, envelope: Float) {
        // AVAudioMixing.volume is limited to 0...1. EQ stages carry positive
        // ReplayGain as decibels; the player volume remains only a fade envelope.
        let linear = gains.indices.contains(index) ? gains[index] : 1
        let db = linear > 0 ? 20 * log10(linear) : -192
        let first = min(24, max(-96, db))
        let second = min(24, max(-96, db - first))
        let level = linear > 0 ? min(1, max(0, envelope)) : 0
        if gainStages[node][0].globalGain != first { gainStages[node][0].globalGain = first }
        if gainStages[node][1].globalGain != second { gainStages[node][1].globalGain = second }
        if nodes[node].volume != level { nodes[node].volume = level }
    }

    private func beginDecoded(_ audio: PreparedAudio, index: Int, offset: Double) throws {
        let engine = prepareEngine()
        let file = audio.file
        let rate = file.processingFormat.sampleRate
        let frame = AVAudioFramePosition(min(Double(file.length - 1), max(0, offset) * rate))
        let count = AVAudioFrameCount(file.length - frame)
        nodes[0].scheduleSegment(file, startingFrame: frame, frameCount: count, at: nil, completionHandler: nil)
        nodes[0].prepare(withFrameCount: 4_096)
        engine.prepare(); try engine.start()
        let start = mach_absolute_time() + AVAudioTime.hostTime(forSeconds: 0.08)
        playbackStartsAt = start
        current = Slot(audio: audio, index: index, node: 0, hostStart: start, offset: Double(frame) / rate,
            length: Double(count) / rate)
        applyGain(index: index, node: 0, envelope: 1)
        nodes[0].play(at: AVAudioTime(hostTime: start))
        reportDecodedQuality(audio, node: 0)
    }

    private func reportDecodedQuality(_ audio: PreparedAudio, node: Int) {
        let bytes = (try? audio.file.url.resourceValues(forKeys: [.fileSizeKey]).fileSize).map(Double.init)
        let rate = audio.duration > 0 ? bytes.map { $0 * 8 / audio.duration } : nil
        quality = MusicPlaybackQuality(input: MusicAudioFormat(audio.file.fileFormat, estimatedBitRate: rate),
            processed: MusicAudioFormat(nodes[node].outputFormat(forBus: 0)))
    }

    private func reportStreamingQuality(_ item: AVPlayerItem) {
        let identifier = ObjectIdentifier(item)
        guard item.status == .readyToPlay, qualityProbeID != identifier else { return }
        qualityTask?.cancel(); qualityProbeID = identifier; quality = nil
        let input = progressiveAssets[identifier]
        qualityTask = Task { [weak self, weak item] in
            guard let item else { return }
            defer {
                if !Task.isCancelled, self?.qualityProbeID == identifier { self?.qualityTask = nil }
            }
            do {
                guard let track = try await item.asset.loadTracks(withMediaType: .audio).first,
                      let description = try await track.load(.formatDescriptions).first else { return }
                let format = AVAudioFormat(cmAudioFormatDescription: description)
                let estimated = (try? await track.load(.estimatedDataRate)).map(Double.init) ?? 0
                let duration = (try? await item.asset.load(.duration))?.seconds ?? 0
                let bytes: Int64?
                if let input { bytes = await input.contentLength() }
                else if let asset = item.asset as? AVURLAsset, asset.url.isFileURL {
                    bytes = (try? asset.url.resourceValues(forKeys: [.fileSizeKey]).fileSize).map(Int64.init)
                } else { bytes = nil }
                let average = duration.isFinite && duration > 0 ? bytes.map { Double($0) * 8 / duration } : nil
                guard let self, !Task.isCancelled,
                      self.streaming?.currentItem === item else { return }
                self.quality = MusicPlaybackQuality(input: MusicAudioFormat(format,
                    estimatedBitRate: estimated > 0 ? estimated : average), processed: nil)
            } catch { /* Unknown format metadata must not interrupt playback. */ }
        }
    }

    private func prepareNext() {
        guard state.playing, !preparingNext, fallbackNext == nil, next == nil, retiring == nil else { return }
        guard mode != .progressive || sourceQueueEligible && crossfade == 0 else { return }
        if let streaming, streaming.items().count >= 2 { return }
        let candidate = MusicPlaybackPolicy.nextIndex(current: state.index, count: tracks.count, repeatMode: repeatMode)
        guard allowsAdvance?(state.index, candidate) != false else { blockedAdvance = (state.index, candidate); return }
        blockedAdvance = nil
        guard let index = candidate else { return }
        if mode != .decoded { prepareStreamingNext(index); return }
        guard let slot = current else { return }
        // A suspended source must not retain the outgoing file after Stop.
        let playing = (hostStart: slot.hostStart, length: slot.length, end: slot.end, node: slot.node)
        preparingNext = true
        let token = generation
        let lookaheadToken = lookaheadGeneration
        loading = Task { [weak self] in
            guard let self else { return }
            defer { if token == generation, lookaheadToken == lookaheadGeneration { preparingNext = false } }
            do {
                guard token == generation, lookaheadToken == lookaheadGeneration, !Task.isCancelled else { return }
                let request = try await source(index)
                guard token == generation, lookaheadToken == lookaheadGeneration, !Task.isCancelled else { return }
                requests = requests.filter { $0.key == state.index }
                requests[index] = request
                let track = tracks[index]
                guard MusicPlaybackPolicy.canBuffer(duration: track.duration, sampleRate: track.sampleRate, channels: track.channels),
                      let audio = try await Self.prepare(request.url) else {
                    guard token == generation, lookaheadToken == lookaheadGeneration, !Task.isCancelled else { return }
                    fallbackNext = index
                    return
                }
                guard token == generation, lookaheadToken == lookaheadGeneration, !Task.isCancelled, current?.hostStart == playing.hostStart else { return }
                let overlap = min(crossfade, playing.length / 2, audio.duration / 2)
                let node = 1 - playing.node
                nodes[node].scheduleSegment(audio.file, startingFrame: 0, frameCount: AVAudioFrameCount(audio.file.length),
                    at: nil, completionHandler: nil)
                nodes[node].prepare(withFrameCount: 4_096)
                let wanted = playing.end - AVAudioTime.hostTime(forSeconds: overlap)
                let host = max(wanted, mach_absolute_time() + AVAudioTime.hostTime(forSeconds: 0.04))
                let slot = Slot(audio: audio, index: index, node: node, hostStart: host, offset: 0, length: audio.duration)
                next = slot
                applyGain(index: index, node: slot.node, envelope: overlap > 0 ? 0 : 1)
                nodes[slot.node].play(at: AVAudioTime(hostTime: host))
            } catch {
                guard token == generation, lookaheadToken == lookaheadGeneration, !Task.isCancelled else { return }
                if (error as? URLError)?.code == .userAuthenticationRequired {
                    fail("Access to this track was denied. Sign in again before continuing.")
                    return
                }
                fallbackNext = index
                state.error = "The next track could not preload. Streaming will be tried at the boundary."
                onChange?(state)
            }
        }
    }

    private func invalidateLookahead() {
        lookaheadGeneration += 1
        blockedAdvance = nil
        loading?.cancel(); loading = nil; preparingNext = false; fallbackNext = nil
        if let next { nodes[next.node].stop(); self.next = nil }
        if let streaming {
            for item in streaming.items().dropFirst() { streaming.remove(item) }
            streamItems = streamItems.filter { $0.key == streamCurrentItem }
            discardProgressiveAssets(except: Set(streamItems.keys))
        }
        if state.playing { prepareNext() }
    }

    private func startClock() {
        timer?.cancel()
        let interval: Duration = mode == .decoded ? .milliseconds(100) : .seconds(1)
        timer = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                guard !Task.isCancelled, let self else { return }
                tick()
            }
        }
    }

    private func tick() {
        guard wantsPlayback else { return }
        if mode != .decoded {
            guard let streaming else { return }
            state.playing = streaming.timeControlStatus == .playing
            if let item = streaming.currentItem, let index = streamItems[ObjectIdentifier(item)], ObjectIdentifier(item) != streamCurrentItem {
                qualityTask?.cancel(); qualityTask = nil; qualityProbeID = nil
                if quality != nil { quality = nil }
                resetPlaybackChoice()
                streamCurrentItem = ObjectIdentifier(item); currentStreamItem = item; streamIndex = index; state.index = index
                let retained = Set(streaming.items().map { ObjectIdentifier($0) })
                streamItems = streamItems.filter { retained.contains($0.key) }
                discardProgressiveAssets(except: retained)
                if let request = requests[index] { onTrack?(request, index) }
                prepareNext()
            }
            if mode == .progressive { updateProgressiveBuffers(streaming) }
            if let item = streaming.currentItem { reportStreamingQuality(item) }
            // AVQueuePlayer can remove a failed item before the next clock callback.
            // Retain the current occurrence until its failure has been inspected.
            if (streaming.currentItem ?? currentStreamItem)?.status == .failed {
                fail("This audio format could not stream. Try a compatible copy.")
                onUnsupportedAudio?()
                return
            }
            if streaming.currentItem == nil {
                if let index = fallbackNext {
                    fallbackNext = nil
                    let token = generation
                    Task { [weak self] in
                        guard let self, token == generation, wantsPlayback else { return }
                        await select(index)
                    }
                } else { ended() }
            }
            if state.playing { prepareNext() }
            publishTick()
            return
        }
        let now = max(mach_absolute_time(), playbackStartsAt)
        if let queued = next, now >= queued.hostStart {
            if let outgoing = current {
                state.position = outgoing.offset + min(AVAudioTime.seconds(forHostTime: now - outgoing.hostStart), outgoing.length)
                onChange?(state)
            }
            retiring = current; current = queued; next = nil
            resetPlaybackChoice()
            state.index = queued.index; state.position = 0
            quality = nil
            if let request = requests[queued.index] { onTrack?(request, queued.index) }
            reportDecodedQuality(queued.audio, node: queued.node)
        }
        guard let current else { return }
        let since = now >= current.hostStart ? AVAudioTime.seconds(forHostTime: now - current.hostStart) : 0
        state.position = current.offset + min(since, current.length)
        if let previous = retiring {
            let overlap = previous.end > current.hostStart ? AVAudioTime.seconds(forHostTime: previous.end - current.hostStart) : 0
            let fraction = overlap > 0 ? min(1, since / overlap) : 1
            applyGain(index: previous.index, node: previous.node, envelope: Float(cos(fraction * .pi / 2)))
            applyGain(index: current.index, node: current.node, envelope: Float(sin(fraction * .pi / 2)))
            if now >= previous.end { nodes[previous.node].stop(); retiring = nil; prepareNext() }
        } else { applyGain(index: current.index, node: current.node, envelope: 1) }
        if now >= current.end && next == nil {
            if let blocked = blockedAdvance {
                state.playing = false
                stopRuntime()
                onChange?(state)
                onBlockedAdvance?(blocked.from, blocked.to)
                return
            }
            if let index = fallbackNext {
                fallbackNext = nil
                let token = generation
                Task { [weak self] in
                    guard let self, token == generation, wantsPlayback else { return }
                    await select(index)
                }
            } else if !preparingNext && MusicPlaybackPolicy.nextIndex(current: state.index, count: tracks.count, repeatMode: repeatMode) == nil { ended() }
        }
        publishTick()
    }

    private func publishTick() {
        // Crossfade envelopes need the audio clock's 100 ms tick. Browsing,
        // checkpoints and system Now Playing only need whole-second progress.
        if let previous = lastTickState,
           previous.index == state.index, previous.playing == state.playing,
           previous.finished == state.finished, previous.error == state.error,
           abs(previous.position - state.position) < 1 { return }
        lastTickState = state
        onChange?(state)
    }

    private func fail(_ message: String) {
        stopRuntime()
        state.playing = false; state.finished = false; state.error = message
        onChange?(state)
    }

    private func ended() {
        if let blocked = blockedAdvance {
            state.playing = false
            stopRuntime(); onChange?(state)
            onBlockedAdvance?(blocked.from, blocked.to)
            return
        }
        stopRuntime()
        state.finished = true; state.playing = false
        onChange?(state)
        onNaturalEnd?(state.index)
    }

    private func rebuildGainPolicy() {
        gains = MusicPlaybackPolicy.queueGains(tracks, enabled: normalize, shuffle: shuffle)
        let codecs = ["mp3", "aac", "alac", "flac", "pcm_s16le", "pcm_s24le", "pcm_s32le", "pcm_f32le"]
        // Keep engine preloading if any occurrence needs processing or an unqualified source format.
        sourceQueueEligible = zip(tracks, gains).allSatisfy { track, gain in
            gain == 1 && codecs.contains(track.codec?.lowercased() ?? "")
                && MusicPlaybackPolicy.canBuffer(duration: track.duration, sampleRate: track.sampleRate, channels: track.channels)
        }
    }

    private func canUseSourcePlayer(_ request: PlaybackRequest, index: Int) -> Bool {
        sourceQueueEligible && crossfade == 0 && tracks.indices.contains(index)
            && !request.isTranscoding && request.url.pathExtension.lowercased() != "m3u8"
    }

    private func requireProcessingIfNeeded() {
        guard wantsPlayback, mode == .progressive, let request = requests[state.index],
              !canUseSourcePlayer(request, index: state.index) else { return }
        let token = generation
        Task { [weak self] in
            guard let self, token == generation, wantsPlayback, !canUseSourcePlayer(request, index: state.index) else { return }
            // Retain the occurrence identity when a listening option requires the engine.
            await start(playing: true, reusing: request)
        }
    }

    private func updateProgressiveBuffers(_ player: AVQueuePlayer) {
        let currentItem = player.currentItem
        let playing = player.timeControlStatus == .playing
        let remaining = (currentItem?.duration.seconds ?? 0) - state.position
        for item in player.items() {
            let id = ObjectIdentifier(item)
            guard let input = progressiveAssets[id] else { continue }
            let position = item === currentItem ? state.position : 0
            let ranges = item.loadedTimeRanges
            let ahead = ranges.compactMap { value -> Double? in
                let range = value.timeRangeValue
                guard range.start.seconds <= position, range.end.seconds > position else { return nil }
                return range.end.seconds - position
            }.max() ?? 0
            let wasLimited = bufferedStreams.contains(id)
            // Keep a reserve without receiving the whole track. Hysteresis avoids rapid suspend/resume.
            // Let waiting playback recover and let the successor preroll before the real item boundary.
            let canLimit = playing && (item === currentItem || remaining.isFinite && remaining > 2)
            let limited = canLimit && (ahead >= 8 || wasLimited && ahead > 4)
            guard limited != wasLimited else { continue }
            if limited { bufferedStreams.insert(id) } else { bufferedStreams.remove(id) }
            input.setReadAheadLimited(limited)
        }
    }

    private func discardProgressiveAssets(except retained: Set<ObjectIdentifier>) {
        bufferedStreams.formIntersection(retained)
        for (id, asset) in progressiveAssets where !retained.contains(id) { asset.cancel() }
        progressiveAssets = progressiveAssets.filter { retained.contains($0.key) }
    }

    private func streamingItem(_ request: PlaybackRequest) throws -> AVPlayerItem {
        let item: AVPlayerItem
        if mode == .progressive, !request.url.isFileURL {
            let input = try ProgressiveMusicAsset(url: request.url) { [weak self] id, code in
                Task { @MainActor in
                    guard let self, let itemID = self.progressiveAssets.first(where: { $0.value.id == id })?.key else { return }
                    let active = self.streaming?.currentItem.map(ObjectIdentifier.init) ?? self.streamCurrentItem
                    if code != .userAuthenticationRequired, itemID != active, let index = self.streamItems[itemID] {
                        if let item = self.streaming?.items().first(where: { ObjectIdentifier($0) == itemID }) { self.streaming?.remove(item) }
                        self.progressiveAssets.removeValue(forKey: itemID)?.cancel()
                        self.bufferedStreams.remove(itemID)
                        self.streamItems.removeValue(forKey: itemID)
                        self.fallbackNext = index
                        self.state.error = "The next track could not preload. It will be tried at the boundary."
                    } else {
                        self.fail(code == .userAuthenticationRequired
                            ? "Access to this track was denied. Sign in again before continuing."
                            : "This audio could not stream. Try again.")
                        return
                    }
                    self.onChange?(self.state)
                }
            }
            item = AVPlayerItem(asset: input.asset)
            progressiveAssets[ObjectIdentifier(item)] = input
            item.preferredForwardBufferDuration = 2
        } else {
            item = AVPlayerItem(url: request.url)
            item.preferredForwardBufferDuration = mode == .progressive ? 2 : 8
        }
        return item
    }

    private func beginStreaming(_ request: PlaybackRequest, playing: Bool) async throws {
        let token = generation
        let item = try streamingItem(request)
        let queue = AVQueuePlayer(items: [item])
        streamItems[ObjectIdentifier(item)] = state.index; streamIndex = state.index; streamCurrentItem = ObjectIdentifier(item)
        streaming = queue
        currentStreamItem = item
        // Native clock delivery avoids synchronous currentTime() calls across queue handoffs.
        streamObserver = queue.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.1, preferredTimescale: 600), queue: .main) { [weak self, weak queue] time in
            MainActor.assumeIsolated {
                guard let self, let queue, self.streaming === queue, self.wantsPlayback else { return }
                if time.seconds.isFinite { self.state.position = max(0, time.seconds) }
                self.tick()
            }
        }
        queue.volume = volume
        if state.position > 0 { await queue.seek(to: CMTime(seconds: state.position, preferredTimescale: 600)) }
        guard token == generation, !Task.isCancelled else { return }
        if playing { queue.play() }
    }
    private func prepareStreamingNext(_ index: Int) {
        guard let streaming else { return }
        preparingNext = true
        let token = generation
        let lookaheadToken = lookaheadGeneration
        loading = Task { [weak self] in
            guard let self else { return }
            defer { if token == generation, lookaheadToken == lookaheadGeneration { preparingNext = false } }
            do {
                guard token == generation, lookaheadToken == lookaheadGeneration, !Task.isCancelled else { return }
                let request = try await source(index)
                guard token == generation, lookaheadToken == lookaheadGeneration, !Task.isCancelled else { return }
                requests = requests.filter { $0.key == state.index }
                requests[index] = request
                if mode == .progressive, !canUseSourcePlayer(request, index: index) {
                    fallbackNext = index
                    return
                }
                let item = try streamingItem(request)
                if streaming.canInsert(item, after: nil) {
                    streaming.insert(item, after: nil)
                    streamItems[ObjectIdentifier(item)] = index
                } else {
                    progressiveAssets.removeValue(forKey: ObjectIdentifier(item))?.cancel()
                    fallbackNext = index
                }
            } catch {
                if token == generation, lookaheadToken == lookaheadGeneration, !Task.isCancelled {
                    if (error as? URLError)?.code == .userAuthenticationRequired {
                        fail("Access to this track was denied. Sign in again before continuing.")
                        return
                    }
                    fallbackNext = index
                    state.error = "The next track is unavailable."; onChange?(state)
                }
            }
        }
    }

    nonisolated private static func prepare(_ url: URL) async throws -> PreparedAudio? {
        var temporary: URL?
        let local: URL
        if url.isFileURL { local = url }
        else {
            do {
                let file = try await BoundedMusicDownload(origin: url).download()
                temporary = file; local = file
            } catch let error as URLError where error.code == .dataLengthExceedsMaximum {
                return nil
            }
        }
        defer { if let temporary { try? FileManager.default.removeItem(at: temporary) } }
        try Task.checkCancellation()
        let size = try local.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        guard size <= MusicPlaybackPolicy.maximumTrackBytes else { return nil }
        let downloaded = temporary
        let audio = await Task.detached(priority: .userInitiated) {
            do {
                let file = try AVAudioFile(forReading: local)
                let format = file.processingFormat
                guard file.length > 0, file.length <= Int64(UInt32.max),
                      format.sampleRate.isFinite, format.sampleRate > 0, (1...2).contains(format.channelCount) else { return nil as PreparedAudio? }
                // Keep the existing admission ceiling; no whole-track PCM is allocated.
                let convertedFrames = ceil(Double(file.length) * 48_000 / format.sampleRate) + 1
                guard convertedFrames * 8 + Double(file.length) * Double(format.channelCount) * 4
                    <= Double(MusicPlaybackPolicy.maximumTrackBytes) else { return nil }
                return PreparedAudio(file: file, temporary: downloaded)
            } catch { return nil }
        }.value
        try Task.checkCancellation()
        // Transfer the private download's lifetime to its active/scheduled slot.
        if audio != nil { temporary = nil }
        return audio
    }
}
