import SwiftUI
import LuminaCore

/// A cinematic tvOS title screen backed by the same metadata and artwork used throughout Lumina.
@MainActor
struct TVDetailView: View {
    let item: MediaItem
    let store: LuminaStore
    let onOpen: (MediaItem) -> Void
    let onPlayback: (PlaybackRequest) -> Void

    @State private var isPreparingPlayback = false
    @State private var playbackError: String?
    @State private var refreshedItem: MediaItem?
    @State private var relatedItems = [MediaItem]()
    @State private var detailError: String?
    @State private var isLoadingDetail = true
    @State private var playbackPreparationTask: Task<Void, Never>?
    @State private var playbackPreparationID: UUID?
    @FocusState private var focusedAction: Action?

    private enum Action: Hashable { case play, watchlist, more }
    private var currentItem: MediaItem { refreshedItem ?? item }

    var body: some View {
        GeometryReader { geometry in
            TVHeroScrollView {
                VStack(alignment: .leading, spacing: 34) {
                    MediaBillboard(item: currentItem, store: store, context: "", showsOverview: false, showsContext: false,
                                   artworkFirst: true, wideMinimumHeight: min(900, max(620, geometry.size.height * 0.82))) {
                        if !metadataFacts.isEmpty {
                            Text(metadataFacts.joined(separator: " · "))
                                .font(TVTypography.metadata.weight(.medium))
                                .foregroundStyle(.white.opacity(0.9))
                                .accessibilityIdentifier("movieDetailFacts")
                        }
                        detailActionRow
                        detailStatus
                    }
                    .focusedValue(\.tvHeroRegion, true)
                    .focusSection()

                    if let overview = currentItem.overview, !overview.isEmpty {
                        NativeVideoSynopsis(overview: MediaOverview(overview))
                            .id(currentItem.id)
                            .padding(.horizontal, 82)
                            .focusSection()
                    }

                    if !castMembers.isEmpty {
                        TVDetailCastRail(people: castMembers, store: store)
                            .padding(.horizontal, 82)
                    }

                    if !relatedItems.isEmpty {
                        TVDetailRelatedRail(items: relatedItems, store: store, onOpen: onOpen)
                            .padding(.horizontal, 82)
                    }
                }
                .padding(.bottom, 76)
            }
            .ignoresSafeArea(.container, edges: [.horizontal, .top])
            .background(LuminaTheme.theater.ignoresSafeArea())
            .accessibilityIdentifier("detailScreen")
            .onPlayPauseCommand { preparePlayback(forceTranscode: false) }
            .defaultFocus($focusedAction, .play)
            .task(id: item.id) { await refreshItem() }
            .onDisappear { cancelPlaybackPreparation() }
        }
    }

    private var metadataFacts: [String] {
        var facts = [String]()
        if let genres = currentItem.genres?.filter({ !$0.isEmpty }), !genres.isEmpty {
            facts.append(genres.prefix(3).joined(separator: " · "))
        }
        if let officialRating = currentItem.officialRating, !officialRating.isEmpty {
            facts.append(officialRating)
        }
        if let communityRating = currentItem.communityRating {
            facts.append("Community \(communityRating.formatted(.number.precision(.fractionLength(1)))) / 10")
        }
        facts += sourceFormatFacts(for: currentItem)
        return facts
    }


    private var detailActionRow: some View {
        HStack(alignment: .top, spacing: 16) {
            playbackButton
            if !currentItem.isAudio {
                TVWatchlistButton(item: currentItem, store: store)
                    .focused($focusedAction, equals: .watchlist)
                TVDetailOverflowActions(
                    item: currentItem,
                    store: store,
                    isLoading: isLoadingDetail || isPreparingPlayback,
                    onUpdated: { refreshedItem = $0 },
                    onCompatibilityPlayback: { preparePlayback(forceTranscode: true) }
                )
                .focused($focusedAction, equals: .more)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .focusSection()
    }

    private var castMembers: [MediaPerson] {
        var seen = Set<String>()
        return (currentItem.people ?? []).filter { person in
            guard person.type?.caseInsensitiveCompare("Actor") == .orderedSame else { return false }
            return seen.insert(person.detailIdentity).inserted
        }
    }

    private var playbackButton: some View {
        Button {
            preparePlayback(forceTranscode: false)
        } label: {
            Label(isPreparingPlayback ? "Preparing…" : currentItem.resumeSeconds > 5 ? "Resume" : "Play",
                  glyph: .play, variant: .solid, size: 28)
                .frame(minWidth: 172)
        }
        .buttonStyle(TVDetailTextActionStyle(primary: true))
        .controlSize(.large)
        .disabled(isPreparingPlayback || !currentItem.isPlayable)
        .accessibilityIdentifier("playButton")
        .focused($focusedAction, equals: .play)
    }

    @ViewBuilder private var detailStatus: some View {
        if let detailError {
            Label(detailError, glyph: .warning)
                .foregroundStyle(LuminaTheme.accentInk)
                .accessibilityIdentifier("detailStateError")
        }
        if let playbackError {
            Label(playbackError, glyph: .warning)
                .foregroundStyle(LuminaTheme.accentInk)
                .accessibilityIdentifier("playbackError")
        }
    }

    private func refreshItem() async {
        isLoadingDetail = true
        detailError = nil
        defer { isLoadingDetail = false }
        do {
            let loaded = try await store.loadItem(item, useCache: true)
            guard !Task.isCancelled else { return }
            refreshedItem = loaded
            isLoadingDetail = false
            // Related titles enhance the screen when available but never replace usable title details.
            let related = try? await store.relatedItems(for: loaded, useCache: true)
            guard !Task.isCancelled else { return }
            relatedItems = related?.filter { $0.id != loaded.id } ?? []
        } catch {
            detailError = (error as? LocalizedError)?.errorDescription ?? "The latest title details could not load. Check your connection and try again."
        }
    }

    private func preparePlayback(forceTranscode: Bool) {
        guard currentItem.isPlayable, !isPreparingPlayback else { return }
        let preparationID = UUID()
        let playbackItem = currentItem
        playbackPreparationID = preparationID
        isPreparingPlayback = true
        playbackError = nil
        playbackPreparationTask = Task {
            defer { finishPlaybackPreparation(preparationID) }
            do {
                let request = try await store.preparePlayback(for: playbackItem, forceTranscode: forceTranscode)
                guard !Task.isCancelled, playbackPreparationID == preparationID else { return }
                onPlayback(request)
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, playbackPreparationID == preparationID else { return }
                playbackError = tvPlaybackFailureMessage(error, store: store, otherwise: forceTranscode
                    ? "Compatibility conversion could not start. Check the server and try again."
                    : "Playback could not start. Try Convert for compatibility.")
            }
        }
    }

    private func finishPlaybackPreparation(_ preparationID: UUID) {
        guard playbackPreparationID == preparationID else { return }
        playbackPreparationTask = nil
        playbackPreparationID = nil
        isPreparingPlayback = false
    }

    private func cancelPlaybackPreparation() {
        playbackPreparationTask?.cancel()
        playbackPreparationTask = nil
        playbackPreparationID = nil
        isPreparingPlayback = false
    }
}

/// A show opens on its current episode; seasons stay in place above a horizontal episode rail.
@MainActor
struct TVVideoCollectionView: View {
    let item: MediaItem
    let store: LuminaStore
    let onOpen: (MediaItem) -> Void
    let onPlayback: (PlaybackRequest) -> Void

    @ScaledMetric(relativeTo: .body) private var episodeSynopsisHeight: CGFloat = 114
    @ScaledMetric(relativeTo: .caption) private var episodeTitleLinesHeight: CGFloat = 64
    @ScaledMetric(relativeTo: .caption2) private var episodeMetadataHeight: CGFloat = 30

    private var episodeCardHeight: CGFloat { 210 + episodeTitleLinesHeight + episodeMetadataHeight }

    @State private var seasons = [MediaItem]()
    @State private var episodes = [MediaItem]()
    @State private var selectedSeasonID: String?
    @State private var selectedEpisodeID: String?
    @State private var detailRevision = 0
    @State private var episodeDetails = [String: MediaItem]()
    @State private var seasonEpisodes = [String: [MediaItem]]()
    @State private var refreshedItem: MediaItem?
    @State private var relatedItems = [MediaItem]()
    @State private var isLoading = true
    @State private var isLoadingSeason = false
    @State private var isPreparingPlayback = false
    @State private var errorMessage: String?
    @State private var playbackPreparationTask: Task<Void, Never>?
    @State private var playbackPreparationID: UUID?
    @State private var seasonTask: Task<Void, Never>?
    @State private var seasonGeneration = UUID()
    @FocusState private var focusedAction: Action?
    @State private var returnEpisodeID: String?
    /// The selection when the player was opened, moved along by `follow`.
    @State private var playerEpisodeID: String?
    /// tvOS gives focus back a moment after the player has gone and drops a move made before that.
    @State private var movesFocusToSelection = false
    @State private var railPosition = ScrollPosition()

    private enum Action: Hashable { case play, watchlist, more, season(String), episode(String), related }

    init(item: MediaItem, store: LuminaStore, onOpen: @escaping (MediaItem) -> Void,
         onPlayback: @escaping (PlaybackRequest) -> Void, initialSeasonID: String? = nil,
         initialEpisodeID: String? = nil) {
        self.item = item
        self.store = store
        self.onOpen = onOpen
        self.onPlayback = onPlayback
        _selectedSeasonID = State(initialValue: initialSeasonID)
        _selectedEpisodeID = State(initialValue: initialEpisodeID)
        _returnEpisodeID = State(initialValue: initialEpisodeID)
    }

    private var currentItem: MediaItem { refreshedItem ?? item }
    private var selectedEpisode: MediaItem? {
        guard let selectedEpisodeID else { return nil }
        if let detail = episodeDetails[selectedEpisodeID] { return detail }
        return episodes.first { $0.id == selectedEpisodeID }
    }
    var body: some View {
        TVHeroScrollView {
            VStack(alignment: .leading, spacing: 12) {
                episodeHero
                    .focusedValue(\.tvHeroRegion, true)
                    .focusSection()
                collectionContent
                if !castMembers.isEmpty {
                    TVDetailCastRail(people: castMembers, store: store)
                        .padding(.horizontal, 82).padding(.top, 30)
                }
                if !relatedItems.isEmpty {
                    TVDetailRelatedRail(items: relatedItems, store: store, onOpen: onOpen)
                        .focused($focusedAction, equals: .related)
                        .padding(.horizontal, 82).padding(.top, 30)
                }
            }
            .padding(.bottom, 76)
        }
        .ignoresSafeArea(.container, edges: [.horizontal, .top])
        .background(LuminaTheme.theater.ignoresSafeArea())
        .accessibilityIdentifier("videoCollectionScreen")
        .onPlayPauseCommand { if !isLoading { preparePlayback(forceTranscode: false) } }
        .defaultFocus($focusedAction, returnEpisodeID.map(Action.episode) ?? .play)
        .task(id: item.id) { await load() }
        .task(id: "\(selectedEpisodeID ?? "")-\(detailRevision)") { await loadEpisodeDetail() }
        .onChange(of: store.lastPlayback) { _, playback in
            if let playback { follow(playback) }
        }
        .onChange(of: focusedAction) { _, action in
            guard let action else { return }
            if movesFocusToSelection {
                // Focus came back to the card the player was opened from.
                movesFocusToSelection = false
                focusedAction = selectedEpisodeID.map(Action.episode)
                return
            }
            // Once the viewer leaves the card the player was opened from, a late answer must not pull focus back.
            if playerEpisodeID != nil, action != returnEpisodeID.map(Action.episode) { returnEpisodeID = nil }
            if case let .episode(id) = action {
                selectedEpisodeID = id
                // Going to a card is a choice, even if it is the one just played.
                if id != returnEpisodeID { playerEpisodeID = nil }
            }
        }
        .onDisappear {
            cancelPlaybackPreparation()
            seasonTask?.cancel()
            seasonGeneration = UUID()
            isLoadingSeason = false
        }
    }

    private var episodeHero: some View {
        MediaBillboard(item: currentItem, store: store, context: "", showsOverview: false, showsContext: false,
                       showsMetadata: false, showsProgress: false, artworkFirst: true, wideMinimumHeight: 820) {
            VStack(alignment: .leading, spacing: 20) {
                if let episode = selectedEpisode {
                    Text(episodeHeading(episode))
                        .font(TVTypography.action)
                        .lineLimit(2)
                        .accessibilityIdentifier("collectionEpisodeTitle")
                    episodeFacts(episode)
                    if let overview = episode.overview {
                        TVEpisodeSynopsis(title: episodeHeading(episode), overview: MediaOverview(overview),
                                          previewHeight: episodeSynopsisHeight)
                            .id(episode.id)
                    }
                }
                collectionActionRow
                if let errorMessage, !isLoading {
                    Label(errorMessage, glyph: .warning)
                        .font(TVTypography.metadata)
                        .foregroundStyle(LuminaTheme.accentInk)
                        .accessibilityIdentifier("collectionError")
                }
            }
        }
    }

    private func episodeHeading(_ episode: MediaItem) -> String {
        let number = [episode.parentIndexNumber.map { "S\($0)" }, episode.indexNumber.map { "E\($0)" }]
            .compactMap { $0 }.joined(separator: " · ")
        return number.isEmpty ? episode.name : "\(number) — \(episode.name)"
    }

    private func episodeFacts(_ episode: MediaItem) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(technicalFacts(episode).joined(separator: "  ·  "))
            if let genres = currentItem.genres, !genres.isEmpty {
                Text(genres.prefix(3).joined(separator: ", "))
            }
            if let rating = episode.communityRating ?? currentItem.communityRating {
                Label("Community \(rating.formatted(.number.precision(.fractionLength(1)))) / 10",
                      glyph: .ratingStar, variant: .solid)
            }
        }
        .font(TVTypography.cardTitle)
        .foregroundStyle(.white.opacity(0.86))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("collectionEpisodeMetadata")
    }

    private func technicalFacts(_ episode: MediaItem) -> [String] {
        var facts = [String]()
        if episode.durationSeconds > 0 {
            facts.append(Duration.seconds(episode.durationSeconds).formatted(.units(allowed: [.hours, .minutes], width: .abbreviated)))
        }
        if let rawDate = episode.premiereDate,
           let date = try? Date(rawDate, strategy: .iso8601) {
            facts.append(date.formatted(date: .abbreviated, time: .omitted))
        } else if let year = episode.productionYear { facts.append(String(year)) }
        if let rating = episode.officialRating ?? currentItem.officialRating { facts.append(rating) }
        facts += sourceFormatFacts(for: episode)
        return facts
    }

    private var collectionActionRow: some View {
        HStack(spacing: 16) {
            Button { preparePlayback(forceTranscode: false) } label: {
                Label(isPreparingPlayback ? "Preparing…" : playLabel,
                      glyph: .play, variant: .solid, size: 28)
                    .frame(minWidth: 216)
            }
            .buttonStyle(TVDetailTextActionStyle(primary: true))
            .disabled(isPreparingPlayback || selectedEpisode == nil || isLoadingSeason)
            .accessibilityIdentifier("playButton")
            .focused($focusedAction, equals: .play)
            TVWatchlistButton(item: currentItem, store: store)
                .focused($focusedAction, equals: .watchlist)
            TVDetailOverflowActions(
                item: currentItem, episode: selectedEpisode, store: store,
                isLoading: isLoading || isPreparingPlayback,
                onUpdated: { refreshedItem = $0 },
                onMarked: { await showMarked() },
                onCompatibilityPlayback: { preparePlayback(forceTranscode: true) }
            )
            .focused($focusedAction, equals: .more)
        }
        .focusSection()
    }

    private var playLabel: String {
        guard let episode = selectedEpisode, episode.resumeSeconds > 5 else { return "Play episode" }
        let total = Int(episode.resumeSeconds)
        return String(format: "Resume %d:%02d", total / 60, total % 60)
    }

    private var castMembers: [MediaPerson] {
        var seen = Set<String>()
        return (currentItem.people ?? []).filter {
            $0.type?.caseInsensitiveCompare("Actor") == .orderedSame && seen.insert($0.detailIdentity).inserted
        }
    }

    @ViewBuilder private var collectionContent: some View {
        if isLoading {
            ProgressView("Loading episodes…").frame(maxWidth: .infinity, minHeight: 220)
        } else if episodes.isEmpty, let errorMessage {
            TVMessageView(title: "Could not load episodes", message: errorMessage, actionTitle: "Try again") { Task { await load() } }
        } else {
            VStack(alignment: .leading, spacing: 18) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 18) {
                        ForEach(seasons) { season in
                            Button { selectSeason(season) } label: {
                                HStack(spacing: 10) {
                                    Text(season.name)
                                }
                            }
                            .buttonStyle(TVDetailTextActionStyle(selected: season.id == selectedSeasonID))
                            .focused($focusedAction, equals: .season(season.id))
                            .accessibilityIdentifier("videoCollectionItem-\(season.id)")
                            .accessibilityAddTraits(season.id == selectedSeasonID ? .isSelected : [])
                        }
                    }
                    .padding(.horizontal, 82).padding(.vertical, 8)
                }
                .accessibilityIdentifier("collectionSeasonSelector")
                .focusSection()
                if isLoadingSeason {
                    ProgressView("Loading episodes…").frame(height: 200).frame(maxWidth: .infinity)
                } else if episodes.isEmpty {
                    Text("No episodes yet").padding(.horizontal, 82)
                } else {
                    ScrollView(.horizontal, showsIndicators: false) {
                        LazyHStack(alignment: .top, spacing: 30) {
                            ForEach(episodes) { episode in
                                Button {
                                    selectEpisode(episode)
                                    preparePlayback(forceTranscode: false)
                                } label: { episodeCard(episode, selected: episode.id == selectedEpisodeID) }
                                    .buttonStyle(TVArtworkButtonStyle(aspect: 16 / 9))
                                    .disabled(isPreparingPlayback)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(width: 320, height: episodeCardHeight, alignment: .topLeading)
                                    .focused($focusedAction, equals: .episode(episode.id))
                                    .accessibilityIdentifier("videoCollectionItem-\(episode.id)")
                                    .accessibilityHint("Play this episode")
                                    .accessibilityValue(episode.id == selectedEpisodeID ? "Selected" : "")
                                    .accessibilityAddTraits(episode.id == selectedEpisodeID ? .isSelected : [])
                            }
                        }
                        .padding(.horizontal, 82).padding(.vertical, 16)
                    }
                    .scrollPosition($railPosition)
                    .frame(height: episodeCardHeight + 32)
                    .scrollClipDisabled()
                    .accessibilityIdentifier("collectionEpisodeRail")
                    .focusSection()
                }
            }
        }
    }

    private func episodeCard(_ episode: MediaItem, selected: Bool) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            TVArtwork(item: episode, store: store, aspect: 16 / 9)
                .frame(width: 320, height: 180)
                .overlay(alignment: .topTrailing) {
                    UnwatchedEpisodeCorner(episode: episode, size: 28)
                }
                .clipShape(.rect(cornerRadius: 4))
                .overlay(alignment: .bottom) {
                    if episode.resumeSeconds > 0, episode.durationSeconds > 0 {
                        ProgressView(value: min(episode.resumeSeconds / episode.durationSeconds, 1))
                            .tint(LuminaTheme.brand).padding(.horizontal, 10).padding(.bottom, 8)
                    }
                }
                .overlay {
                    if selected {
                        RoundedRectangle(cornerRadius: 4)
                            .strokeBorder(LuminaTheme.brand, lineWidth: 4)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                }
            Text(episodeHeading(episode))
                .font(TVTypography.cardTitle)
                .foregroundStyle(.white).lineLimit(2)
            if let timing = episodeCardTiming(episode) {
                Text(timing)
                    .font(TVTypography.metadata)
                    .foregroundStyle(LuminaTheme.muted)
                    .lineLimit(1)
            }
        }
        .frame(width: 320, height: episodeCardHeight, alignment: .topLeading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(episodeHeading(episode))\(episodeCardTiming(episode).map { ", \($0)" } ?? "")\(episode.userData?.played == true ? ", Watched" : episode.resumeSeconds > 0 ? ", In progress" : ", Unwatched")")
    }

    private func episodeCardTiming(_ episode: MediaItem) -> String? {
        guard episode.durationSeconds > 0 else { return nil }
        let inProgress = episode.resumeSeconds > 0 && episode.resumeSeconds < episode.durationSeconds
        let seconds = inProgress ? episode.durationSeconds - episode.resumeSeconds : episode.durationSeconds
        let units: Set<Duration.UnitsFormatStyle.Unit> = seconds < 60 ? [.seconds] : [.hours, .minutes]
        let time = Duration.seconds(seconds).formatted(.units(allowed: units, width: .abbreviated))
        return inProgress ? time + " remaining" : time
    }

    private func preferredEpisode(in values: [MediaItem]) -> MediaItem? {
        values.first { $0.resumeSeconds > 0 && $0.userData?.played != true }
            ?? values.first { $0.userData?.played != true } ?? values.first
    }

    private func load() async {
        isLoading = episodes.isEmpty
        errorMessage = nil
        seasonEpisodes.removeAll()
        defer { isLoading = false }
        do {
            let loaded = try await store.loadItem(item, useCache: true)
            guard !Task.isCancelled else { return }
            refreshedItem = loaded
            seasons = item.type == "Series" ? try await store.loadChildren(of: item, useCache: true) : [loaded]
            guard !Task.isCancelled else { return }
            let preferred = (store.resumeItems + store.nextUpItems).first {
                $0.type == "Episode" && ($0.seriesID == item.id || $0.seasonID == item.id) && $0.userData?.played != true
            }
            let initialSeason = seasons.first { $0.id == selectedSeasonID }
                ?? seasons.first { $0.id == preferred?.seasonID } ?? seasons.first
            showSeason: if let initialSeason {
                let shownSeasonID = selectedSeasonID
                let shown = try await store.loadChildren(of: initialSeason, useCache: true)
                guard !Task.isCancelled else { return }
                episodeDetails.removeAll()
                detailRevision += 1
                // A season chosen meanwhile is already fresh: by the viewer after a mark, or by follow().
                guard selectedSeasonID == shownSeasonID else { break showSeason }
                (selectedSeasonID, episodes) = (initialSeason.id, shown)
                seasonEpisodes[initialSeason.id] = shown
                // When no Home continuation is cached, walk only as far as the first
                // season with an unwatched episode rather than loading every season.
                if preferred == nil && selectedEpisodeID == nil && episodes.allSatisfy({ $0.userData?.played == true }) {
                    for season in seasons where season.id != initialSeason.id {
                        let candidates = try await store.loadChildren(of: season, useCache: true)
                        seasonEpisodes[season.id] = candidates
                        guard !Task.isCancelled else { return }
                        if candidates.contains(where: { $0.userData?.played != true }) {
                            selectedSeasonID = season.id
                            episodes = candidates
                            break
                        }
                    }
                }
                selectedEpisodeID = episodes.first { $0.id == selectedEpisodeID }?.id
                    ?? episodes.first { $0.id == preferred?.id }?.id ?? preferredEpisode(in: episodes)?.id
            }
            isLoading = false
            let related = try? await store.relatedItems(for: loaded, useCache: true)
            guard !Task.isCancelled else { return }
            relatedItems = related?.filter { $0.id != loaded.id } ?? []
        } catch is CancellationError { return }
        catch { errorMessage = "Episodes could not load. Check your connection and try again." }
    }

    /// Shows a saved mark on the cards, the Play button and the menu. The selection and the focus stay where they are.
    private func showMarked() async {
        // A season still on its way may carry the state from before the mark.
        await seasonTask?.value
        seasonEpisodes.removeAll()
        // Without episodes there is nothing more to show, and loading them would disable the menu that has the focus.
        if !episodes.isEmpty { await load() }
    }

    private func selectSeason(_ season: MediaItem) {
        guard selectedSeasonID != season.id || episodes.isEmpty else { return }
        seasonTask?.cancel()
        returnEpisodeID = nil
        cancelPlaybackPreparation()
        if let cached = seasonEpisodes[season.id] {
            isLoadingSeason = false
            selectedSeasonID = season.id
            episodes = cached
            selectedEpisodeID = preferredEpisode(in: cached)?.id
            return
        }
        let generation = UUID()
        seasonGeneration = generation
        isLoadingSeason = true
        errorMessage = nil
        seasonTask = Task {
            defer { if seasonGeneration == generation { isLoadingSeason = false; seasonTask = nil } }
            do {
                let loaded = try await store.loadChildren(of: season, useCache: true)
                guard !Task.isCancelled, seasonGeneration == generation else { return }
                seasonEpisodes[season.id] = loaded
                selectedSeasonID = season.id
                episodes = loaded
                selectedEpisodeID = preferredEpisode(in: loaded)?.id
            } catch is CancellationError { return }
            catch {
                guard !Task.isCancelled, seasonGeneration == generation else { return }
                errorMessage = "This season could not load. Try again."
            }
        }
    }

    /// Shows the progress the player just saved and selects the episode to watch next.
    /// A viewer who has picked something else since opening the player keeps their choice.
    private func follow(_ playback: PlaybackRefresh) {
        guard playback.seriesID == item.id || episodes.contains(where: { $0.id == playback.itemID }) else { return }
        seasonEpisodes.removeAll()
        guard !isLoadingSeason else { return }
        seasonTask?.cancel()
        seasonTask = Task {
            guard var target = try? await store.libraryItem(id: playback.itemID, useCache: true) else { return }
            if target.userData?.played == true, let next = try? await store.nextEpisode(after: target),
               seasons.contains(where: { $0.id == next.seasonID }) {
                target = next
            }
            guard var season = seasons.first(where: { $0.id == target.seasonID }),
                  var loaded = try? await store.loadChildren(of: season, useCache: true), !Task.isCancelled else { return }
            let keepsChoice = selectedEpisodeID != playerEpisodeID
            if keepsChoice, season.id != selectedSeasonID {
                // The season on screen holds the episode just played. Picking another season cancels this task.
                guard let shown = seasons.first(where: { $0.id == selectedSeasonID }),
                      let fresh = try? await store.loadChildren(of: shown, useCache: true), !Task.isCancelled else { return }
                (season, loaded) = (shown, fresh)
            }
            seasonEpisodes[season.id] = loaded
            episodes = loaded
            episodeDetails.removeAll()
            detailRevision += 1
            guard !keepsChoice else { return }
            selectedSeasonID = season.id
            selectedEpisodeID = target.id
            playerEpisodeID = target.id
            // A card outside the rail's visible part cannot take focus until the rail has scrolled to it.
            railPosition.scrollTo(id: target.id)
            guard returnEpisodeID != nil else { return }
            returnEpisodeID = target.id
            if focusedAction == nil { movesFocusToSelection = true } else { focusedAction = .episode(target.id) }
        }
    }

    private func selectEpisode(_ episode: MediaItem) {
        selectedEpisodeID = episode.id
        detailRevision += 1
    }

    private func loadEpisodeDetail() async {
        guard let selectedEpisodeID, let episode = episodes.first(where: { $0.id == selectedEpisodeID }) else { return }
        guard episodeDetails[selectedEpisodeID] == nil else { return }
        // Focus can move rapidly; the keyed task cancels superseded detail work.
        guard let detail = try? await store.loadItem(episode, useCache: true), !Task.isCancelled,
              self.selectedEpisodeID == selectedEpisodeID else { return }
        episodeDetails[selectedEpisodeID] = detail
    }

    private func preparePlayback(forceTranscode: Bool) {
        guard let episode = selectedEpisode, !isPreparingPlayback, !isLoadingSeason else { return }
        // Cards are disabled while playback is prepared, so focus may have left the card by the time it is ready.
        let origin = focusedAction
        let preparationID = UUID()
        playbackPreparationID = preparationID
        isPreparingPlayback = true
        errorMessage = nil
        playbackPreparationTask = Task {
            defer { finishPlaybackPreparation(preparationID) }
            do {
                let request = try await store.preparePlayback(for: episode, forceTranscode: forceTranscode)
                guard !Task.isCancelled, playbackPreparationID == preparationID else { return }
                playerEpisodeID = selectedEpisodeID
                returnEpisodeID = if case let .episode(id)? = origin { id } else { nil }
                movesFocusToSelection = false
                onPlayback(request)
            } catch is CancellationError { return }
            catch {
                guard !Task.isCancelled, playbackPreparationID == preparationID else { return }
                errorMessage = tvPlaybackFailureMessage(error, store: store, otherwise: "Playback could not start. Try Convert for compatibility.")
            }
        }
    }

    private func finishPlaybackPreparation(_ id: UUID) {
        guard playbackPreparationID == id else { return }
        playbackPreparationTask = nil
        playbackPreparationID = nil
        isPreparingPlayback = false
    }

    private func cancelPlaybackPreparation() {
        playbackPreparationTask?.cancel()
        playbackPreparationTask = nil
        playbackPreparationID = nil
        isPreparingPlayback = false
    }
}

private extension MediaPerson {
    /// Server IDs are preferred; the name/type fallback remains stable for people without IDs.
    var detailIdentity: String { id ?? "\(type ?? "person")-\(name)" }

    var detailRole: String { role ?? type ?? "Cast" }
}

private struct TVEpisodeSynopsis: View {
    let title: String
    let overview: MediaOverview
    let previewHeight: CGFloat
    @State private var showsSynopsis = false

    var body: some View {
        if !overview.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Button {
                    showsSynopsis = true
                } label: {
                    Label(overview.synopsis.isEmpty ? "Source details" : "Synopsis",
                          systemImage: "chevron.right")
                        .font(TVTypography.metadata.weight(.semibold))
                }
                .buttonStyle(.borderless)
                .accessibilityIdentifier("collectionEpisodeSynopsisButton")
                .accessibilityHint("Opens the selected episode’s full details")

                if !overview.synopsis.isEmpty {
                    ZStack(alignment: .topLeading) {
                        if !showsSynopsis {
                            Text(overview.synopsis.map(\.text).joined(separator: "\n\n"))
                                .font(TVTypography.body)
                                .lineSpacing(3)
                                .lineLimit(3)
                                .accessibilityIdentifier("collectionEpisodeSynopsis")
                        }
                    }
                    .frame(height: previewHeight, alignment: .topLeading)
                }
            }
            .sheet(isPresented: $showsSynopsis) {
                VStack(alignment: .leading, spacing: 24) {
                    HStack {
                        Text(title)
                            .font(TVTypography.sectionTitle)
                            .accessibilityAddTraits(.isHeader)
                        Spacer()
                        Button("Done") { showsSynopsis = false }
                    }
                    ScrollView {
                        NativeVideoSynopsis(overview: overview, alwaysExpanded: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .focusSection()
                }
                .padding(60)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("collectionEpisodeSynopsisSheet")
            }
        }
    }
}

private struct TVDetailCastRail: View {
    let people: [MediaPerson]
    let store: LuminaStore

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Cast")
                .font(TVTypography.sectionTitle)
                .foregroundStyle(.white)
            HStack(alignment: .top, spacing: 24) {
                ForEach(people.prefix(8), id: \.detailIdentity) { person in
                    TVDetailCastMember(person: person, store: store)
                }
            }
            .accessibilityElement(children: .contain)
        }
        .accessibilityIdentifier("detailCastRail")
    }
}

private struct TVDetailCastMember: View {
    let person: MediaPerson
    let store: LuminaStore

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            portrait
                .frame(width: 148, height: 204)
                .clipShape(.rect(cornerRadius: 10))
                .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(.white.opacity(0.12)) }
            Text(person.name)
                .font(TVTypography.cardTitle.weight(.semibold))
                .foregroundStyle(.white)
                .lineLimit(2)
            Text(person.detailRole)
                .font(TVTypography.metadata)
                .foregroundStyle(.white.opacity(0.7))
                .lineLimit(2)
        }
        .frame(width: 164, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(person.name), \(person.detailRole)")
    }

    @ViewBuilder private var portrait: some View {
        if let url = store.personImageURL(for: person, maxWidth: 240) {
            CachedArtworkImage(url: url) { image in
                image.resizable().scaledToFill()
            } placeholder: {
                placeholder
            }
        } else {
            placeholder
        }
    }

    private var placeholder: some View {
        ZStack {
            Rectangle().fill(.white.opacity(0.06))
            LuminaIcon(glyph: .profile, size: 42)
                .foregroundStyle(.white.opacity(0.38))
        }
    }
}

private struct TVDetailRelatedRail: View {
    let items: [MediaItem]
    let store: LuminaStore
    let onOpen: (MediaItem) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("More like this")
                .font(TVTypography.sectionTitle)
                .foregroundStyle(.white)
            ScrollView(.horizontal) {
                LazyHStack(alignment: .top, spacing: 28) {
                    ForEach(items) { related in
                        TVMediaCard(item: related, store: store, poster: true) { onOpen(related) }
                            .frame(width: 220)
                            .accessibilityIdentifier("relatedTitle-\(related.id)")
                    }
                }
                .padding(.vertical, 6)
            }
            .scrollIndicators(.hidden)
            .scrollClipDisabled()
            .focusSection()
        }
        .accessibilityIdentifier("relatedTitlesRail")
    }
}

@MainActor
private struct TVWatchlistButton: View {
    let item: MediaItem
    let store: LuminaStore
    @State private var watchlist: LuminaWatchlist?
    @FocusState private var isFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                guard let watchlist else { return }
                Task { await watchlist.set(itemID: item.id, included: !watchlist.isIncluded) }
            } label: {
                Label(watchlist?.isIncluded == true ? "In watchlist" : "Add to watchlist",
                      glyph: .bookmark, variant: watchlist?.isIncluded == true ? .solid : .outline)
                    .frame(minWidth: 190)
            }
            .buttonStyle(TVDetailTextActionStyle())
            .tint(.white)
            .focused($isFocused)
            .controlSize(.large)
            .disabled(watchlist == nil || watchlist?.isLoading == true || watchlist?.isSaving == true || watchlist?.errorMessage != nil)
            .accessibilityIdentifier("videoWatchlistButton")
            .accessibilityValue(watchlist?.isIncluded == true ? "In watchlist" : "Not in watchlist")
            .accessibilityHint(watchlist?.isIncluded == true ? "Remove from your watchlist" : "Save to your watchlist")

            if let message = watchlist?.errorMessage {
                Label(message, glyph: .warning)
                    .font(TVTypography.metadata)
                    .foregroundStyle(LuminaTheme.accentInk)
            }
        }
        .task(id: item.id + (store.session?.accessToken ?? "")) {
            let model = LuminaWatchlist(session: store.session)
            watchlist = model
            await model.load(itemID: item.id)
        }
    }
}

@MainActor
private struct TVDetailOverflowActions: View {
    let item: MediaItem
    /// The episode selected on a show or season page.
    var episode: MediaItem?
    let store: LuminaStore
    let isLoading: Bool
    let onUpdated: (MediaItem) -> Void
    var onMarked: () async -> Void = {}
    let onCompatibilityPlayback: () -> Void

    @State private var lastUpdate: Task<Void, Never>?
    @State private var confirmsCollection = false
    /// Fixed when the question opens, so its text cannot change while it is on screen.
    @State private var marksCollectionWatched = true
    @FocusState private var isFocused: Bool
    @State private var errorMessage: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Menu {
                if let title = item.isCollection ? episode : item {
                    watchedButton(title, scope: item.isCollection ? "episode " : "") {
                        update(title, played: title.userData?.played != true)
                    }
                    .accessibilityIdentifier("videoWatchedButton")
                }
                if item.isCollection {
                    watchedButton(item, scope: item.type == "Season" ? "season " : "show ") {
                        marksCollectionWatched = item.userData?.played != true
                        confirmsCollection = true
                    }
                    .accessibilityIdentifier("collectionWatchedButton")
                }

                Button {
                    update(item, favorite: item.userData?.isFavorite != true)
                } label: {
                    Label(item.userData?.isFavorite == true ? "Remove favorite" : "Add favorite",
                          glyph: .favorite,
                          variant: item.userData?.isFavorite == true ? .solid : .outline)
                }
                .accessibilityIdentifier("videoFavoriteButton")

                if item.isPlayable {
                    Divider()
                    Button {
                        onCompatibilityPlayback()
                    } label: {
                        Label("Convert for compatibility", systemImage: "arrow.triangle.2.circlepath")
                    }
                    .accessibilityIdentifier("convertButton")
                }
            } label: {
                Label("More", glyph: .moreHorizontal)
                    .frame(minWidth: 132)
            }
            .buttonStyle(TVDetailTextActionStyle())
            .tint(.white)
            .focused($isFocused)
            .controlSize(.large)
            // Not disabled while saving: that drops the focus, and Back with nothing focused leaves the app.
            .disabled(isLoading)
            .accessibilityIdentifier("titleActionsMenu")
            .accessibilityHint("Mark watched, change favorite, or convert for compatibility")

            if let errorMessage {
                Label(errorMessage, glyph: .warning)
                    .font(TVTypography.metadata)
                    .foregroundStyle(LuminaTheme.accentInk)
                    .accessibilityIdentifier("videoStateError")
            }
        }
        .alert(marksCollectionWatched ? "Mark every episode watched?" : "Mark every episode unwatched?",
               isPresented: $confirmsCollection) {
            Button(marksCollectionWatched ? "Mark watched" : "Mark unwatched") {
                update(item, played: marksCollectionWatched)
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This clears your place in any episode you've started.")
        }
        // The library's white tint makes the focused button unreadable.
        .tint(nil)
        .onChange(of: confirmsCollection) { _, asking in
            // The question opens while the menu is still closing, so tvOS would return the focus to Play.
            if !asking { isFocused = true }
        }
    }

    private func watchedButton(_ title: MediaItem, scope: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label("Mark \(scope)\(title.userData?.played == true ? "unwatched" : "watched")", glyph: .check)
        }
    }

    private func update(_ title: MediaItem, played: Bool? = nil, favorite: Bool? = nil) {
        guard !isLoading else { return }
        errorMessage = nil
        // The menu stays in use while a change is saved, so the next change waits for it.
        let previous = lastUpdate
        lastUpdate = Task {
            await previous?.value
            do {
                let updated = try await store.updateItemState(item: title, played: played, favorite: favorite)
                if title.id == item.id { onUpdated(updated) }
                if played != nil { await onMarked() }
            } catch {
                errorMessage = (error as? LocalizedError)?.errorDescription ?? "Your activity could not be saved. Check your connection and try again."
            }
        }
    }
}

private func sourceFormatFacts(for item: MediaItem) -> [String] {
    var facts: [String] = []
    let streams = item.mediaStreams ?? []
    // These describe the source file, not the device's current HDMI/audio output.
    if let video = streams.first(where: { $0.type == "Video" }), let height = video.height, height > 0 {
        facts.append("\(height)\(video.isInterlaced == true ? "i" : "p")")
    }
    if let video = streams.first(where: { $0.type == "Video" }), let label = sourceHDRLabel(video.videoRangeType) {
        facts.append(label)
    }
    if let audio = streams.first(where: { $0.type == "Audio" && $0.isDefault == true })
        ?? streams.first(where: { $0.type == "Audio" }) {
        if let label = audio.displayTitle, !label.isEmpty { facts.append(label) }
        else if let codec = audio.codec { facts.append(codec.uppercased()) }
    }
    return facts
}

private func sourceHDRLabel(_ value: String?) -> String? {
    switch value?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() {
    case "HDR10": "HDR10"
    case "HDR10+", "HDR10PLUS": "HDR10+"
    case "HLG": "HLG"
    case "DOVI", "DOVIWITHHDR10", "DOLBYVISION", "DOLBY VISION": "Dolby Vision"
    default: nil
    }
}

/// Playback has a filled control; the underline distinguishes focus and season selection elsewhere.
private struct TVDetailTextActionStyle: ButtonStyle {
    var primary = false
    var selected = false
    @Environment(\.isFocused) private var isFocused
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(isFocused || primary || selected ? TVTypography.action : TVTypography.body)
            .padding(.horizontal, primary ? 20 : 4)
            .frame(minWidth: 64, minHeight: 64)
            .foregroundStyle(primary ? LuminaTheme.onPrimaryControl : .white.opacity(isFocused ? 1 : 0.82))
            .background {
                if primary {
                    RoundedRectangle(cornerRadius: 12).fill(isFocused ? .white : LuminaTheme.primaryControlFill)
                }
            }
            .overlay(alignment: .bottom) {
                if primary && isFocused {
                    RoundedRectangle(cornerRadius: 14)
                        .strokeBorder(.white, lineWidth: 2)
                        .padding(-5)
                } else if !primary {
                    Rectangle()
                        .fill(isFocused ? .white : selected ? LuminaTheme.brand : .clear)
                        .frame(height: isFocused ? 3 : 1)
                }
            }
            .opacity(isEnabled ? configuration.isPressed ? 0.65 : 1 : 0.4)
            .contentShape(.rect)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: isFocused)
    }
}
