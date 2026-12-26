import SwiftUI
import UIKit
import CoreImage.CIFilterBuiltins
import LuminaCore


@MainActor @Observable final class TVStreamingBrowseState {
    var savedLibrary = LuminaStreamingLibrary()
    let remoteFeed = LuminaHomeFeed(includesExternalSources: true)
    var tab: TVStreamingTab?
    var focusedItemID: String?
}

struct TVStreamingView: View {
    let store: LuminaStore
    let onOpen: (MediaItem) -> Void
    let savedOnly: Bool
    let browse: TVStreamingBrowseState
    @Binding var restoresFocus: Bool
    let focusRequest: Int
    @Environment(\.scenePhase) private var scenePhase
    @State private var selectedRemote: HomeExternalItem?
    @State private var pendingFocusID: String?
    @State private var mountedItemIDs = Set<String>()
    @FocusState private var focusedItemID: String?
    @FocusState private var focusedTab: TVStreamingTab?

    private var savedLibrary: LuminaStreamingLibrary { browse.savedLibrary }
    private var remoteFeed: LuminaHomeFeed { browse.remoteFeed }
    private var selectedTab: TVStreamingTab {
        savedOnly ? .saved : browse.tab ?? (remoteAvailable ? .recommendations : .saved)
    }

    private var remoteAvailable: Bool { store.nativeStreamingCapabilities?.remote.available == true }
    private var remoteLiveAvailable: Bool { store.nativeStreamingCapabilities?.remote.liveAvailable == true }
    private var recommendationItems: [HomeExternalItem] {
        deduplicated(remoteFeed.rows
            .filter { $0.shelfID != .live }
            .flatMap { $0.externalItems ?? [] })
    }
    private var liveItems: [HomeExternalItem] {
        deduplicated(remoteFeed.rows
            .filter { $0.shelfID == .live }
            .flatMap { $0.externalItems ?? [] })
    }

    private var restorableItemID: String? {
        guard let id = browse.focusedItemID, browse.tab == selectedTab else { return nil }
        switch selectedTab {
        case .saved: return savedLibrary.items.contains { $0.id == id } ? id : nil
        case .recommendations: return recommendationItems.contains { $0.id == id } ? id : nil
        case .live: return liveItems.contains { $0.id == id } ? id : nil
        }
    }

    var body: some View {
        ScrollViewReader { proxy in
            content
                .onChange(of: restoresFocus, initial: true) { _, restore in
                    // Only restore cards already loaded when Library was opened.
                    pendingFocusID = restore ? restorableItemID : nil
                    guard let id = pendingFocusID else { return }
                    proxy.scrollTo(id, anchor: .center)
                    if mountedItemIDs.contains(id) { focusedItemID = id }
                }
                .onChange(of: focusRequest) {
                    if let id = restorableItemID { focusedItemID = id }
                }
                .onChange(of: focusedItemID) { _, id in
                    guard let id else { return }
                    restoresFocus = false
                    browse.tab = selectedTab
                    browse.focusedItemID = id
                }
        }
    }

    private var content: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 34) {
                if savedOnly {
                    savedContent
                } else {
                    HStack(spacing: 28) {
                        streamingTab("Saved", tab: .saved, identifier: "streamingDownloadedTab")
                        if remoteAvailable {
                            streamingTab("For you", tab: .recommendations, identifier: "streamingRecommendationsTab")
                        }
                        if remoteAvailable && remoteLiveAvailable {
                            streamingTab("Live", tab: .live, identifier: "streamingLiveTab")
                        }
                        Spacer()
                        Button("Refresh") { Task { await load() } }
                            .buttonStyle(LuminaUnderlineTabStyle())
                            .disabled(savedLibrary.isBusy || remoteFeed.isLoading)
                    }
                    .focusSection()

                    Group {
                        switch selectedTab {
                        case .saved:
                            savedContent
                        case .recommendations:
                            remoteContent(items: recommendationItems, emptyTitle: "Nothing recommended yet", emptyMessage: "Try again once your server has new recommendations.")
                        case .live:
                            remoteContent(items: liveItems, emptyTitle: "No live streams right now", emptyMessage: "Live sources will appear here when they are available.")
                        }
                    }
                }
            }
            .padding(.horizontal, 80)
            .padding(.top, 28)
            .padding(.bottom, 80)
        }
        .background(LuminaTheme.theater)
        .accessibilityIdentifier(savedOnly ? "savedStreamingLibrary" : "streamingScreen")
        .task(id: TVHomeSessionScope(store.session)) {
            await load()
        }
        .onChange(of: scenePhase) { _, phase in
            guard phase == .active else { return }
            Task { await load() }
        }
        .fullScreenCover(item: $selectedRemote) { item in
            NativeRemotePlayer(store: store, item: item)
        }
    }

    private func streamingTab(_ title: String, tab: TVStreamingTab, identifier: String) -> some View {
        Button {
            restoresFocus = false
            if selectedTab != tab { browse.focusedItemID = nil }
            browse.tab = tab
        } label: { Text(title) }
            .buttonStyle(LuminaUnderlineTabStyle(selected: selectedTab == tab))
            .focused($focusedTab, equals: tab)
            .accessibilityValue(selectedTab == tab ? "Selected" : "")
            .accessibilityAddTraits(selectedTab == tab ? .isSelected : [])
            .accessibilityIdentifier(identifier)
    }

    private func streamingCard(_ id: String, @ViewBuilder content: () -> some View) -> some View {
        content()
            .id(id)
            .focused($focusedItemID, equals: id)
            .onAppear {
                mountedItemIDs.insert(id)
                if restoresFocus, pendingFocusID == id { focusedItemID = id }
            }
            .onDisappear { mountedItemIDs.remove(id) }
    }

    @ViewBuilder private var savedContent: some View {
        if savedLibrary.isBusy && savedLibrary.items.isEmpty {
            ProgressView("Loading saved videos…")
                .frame(maxWidth: .infinity, minHeight: 360)
        } else if savedLibrary.items.isEmpty {
            TVMessageView(
                title: "No saved streaming videos",
                message: savedLibrary.errorMessage ?? "Videos you download from supported sources will appear here.",
                actionTitle: "Refresh"
            ) { Task { await savedLibrary.load() } }
        } else {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 300, maximum: 440), spacing: 30, alignment: .top)], spacing: 42) {
                ForEach(savedLibrary.items) { item in
                    streamingCard(item.id) {
                        TVMediaCard(item: item, store: store, poster: false, artworkWidth: 760) { onOpen(item) }
                            .accessibilityValue(item.userData?.played == true ? "Watched" : "Unwatched")
                    }
                    .accessibilityIdentifier("streamingSaved-\(item.id)")
                }
            }
            .focusSection()
            if savedLibrary.hasMore {
                Button("Load more") { Task { await savedLibrary.loadMore() } }
                    .buttonStyle(LuminaQuietActionStyle())
                    .disabled(savedLibrary.isBusy)
            }
        }
    }

    @ViewBuilder private func remoteContent(items: [HomeExternalItem], emptyTitle: String, emptyMessage: String) -> some View {
        if remoteFeed.isLoading && items.isEmpty {
            ProgressView("Loading streaming…")
                .frame(maxWidth: .infinity, minHeight: 360)
        } else if items.isEmpty {
            TVMessageView(title: emptyTitle, message: remoteFeed.errorMessage ?? emptyMessage, actionTitle: "Refresh") {
                Task { await load() }
            }
        } else {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 340, maximum: 480), spacing: 30, alignment: .top)], spacing: 42) {
                ForEach(items) { item in
                    streamingCard(item.id) {
                        TVStreamingRemoteCard(item: item) { selectedRemote = item }
                    }
                    .accessibilityIdentifier("streamingRemote-\(item.id)")
                }
            }
            .focusSection()
        }
    }

    private func reloadSaved() async {
        let current = savedLibrary
        current.configure(session: store.session)
        guard !current.items.isEmpty else {
            await current.load()
            return
        }

        // Keep the mounted grid intact until the whole visible range is ready.
        let session = store.session
        let refreshed = LuminaStreamingLibrary(session: session)
        await refreshed.load()
        while refreshed.hasMore && refreshed.items.count < current.items.count {
            let count = refreshed.items.count
            await refreshed.loadMore()
            guard refreshed.items.count > count else { return }
        }
        guard !Task.isCancelled, refreshed.errorMessage == nil,
              TVHomeSessionScope(session) == TVHomeSessionScope(store.session),
              savedLibrary === current, !current.isBusy else { return }
        browse.savedLibrary = refreshed
    }

    private func load() async {
        if savedOnly {
            await reloadSaved()
            return
        }
        remoteFeed.configure(session: store.session)
        async let saved: Void = reloadSaved()
        let capabilities = await store.loadNativeStreamingCapabilities()
        guard !Task.isCancelled else { return }
        if let remote = capabilities?.remote, remote.available {
            if selectedTab == .live, !remote.liveAvailable {
                browse.tab = .recommendations
                browse.focusedItemID = nil
            }
            await remoteFeed.load()
        } else if let tab = browse.tab, tab != .saved {
            browse.tab = nil
            browse.focusedItemID = nil
        }
        await saved
    }

    private func deduplicated(_ items: [HomeExternalItem]) -> [HomeExternalItem] {
        var itemIDs = Set<String>()
        return items.filter { itemIDs.insert($0.id).inserted }
    }
}

private struct TVStreamingRemoteCard: View {
    let item: HomeExternalItem
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 12) {
                Color.clear.aspectRatio(16 / 9, contentMode: .fit).overlay {
                    AsyncImage(url: item.artworkURL) { phase in
                        switch phase {
                        case let .success(image):
                            image.resizable().scaledToFill()
                        default:
                            Rectangle().fill(.white.opacity(0.08))
                                .overlay { LuminaIcon(glyph: .play, size: 42).foregroundStyle(LuminaTheme.muted) }
                        }
                    }
                }
                .clipShape(.rect(cornerRadius: 4))

                Text(item.title)
                    .font(TVTypography.cardTitle.weight(.semibold))
                    .foregroundStyle(LuminaTheme.ink)
                    .lineLimit(2)
                Text(item.subtitle)
                    .font(TVTypography.metadata)
                    .foregroundStyle(LuminaTheme.muted)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(TVArtworkButtonStyle(aspect: 16 / 9))
        .accessibilityLabel("\(item.title), \(item.subtitle)")
    }
}

struct TVCollectionGrid: View {
    let title: String?
    let items: [MediaItem]
    let store: LuminaStore
    let focusedItemID: FocusState<String?>.Binding
    let onOpen: (MediaItem) -> Void
    let onItemDidAppear: (MediaItem) -> Void

    var body: some View {
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 24) {
                if let title {
                    Text(title)
                        .font(TVTypography.sectionTitle)
                        .foregroundStyle(LuminaTheme.ink)
                        .accessibilityAddTraits(.isHeader)
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 220, maximum: 260), spacing: 32, alignment: .top)], spacing: 52) {
                    ForEach(items) { item in
                        TVMediaCard(item: item, store: store, poster: true, showsCaption: false, artworkWidth: 480) { onOpen(item) }
                            .focused(focusedItemID, equals: item.id)
                            .id(item.id)
                            .accessibilityIdentifier("libraryItem-\(item.id)")
                            .onAppear { onItemDidAppear(item) }
                    }
                }
            }
        }
    }
}

struct TVVideoFiltersView: View {
    let filters: VideoFilters
    let onApply: (VideoFilters) -> Void
    let onClose: () -> Void
    @State private var genre = ""
    @State private var year = ""
    @State private var unwatchedOnly = false
    @State private var favoritesOnly = false

    private var validYear: Bool { year.isEmpty || (Int(year).map { (1...9999).contains($0) } ?? false) }

    var body: some View {
        Form {
            Section("Video filters") {
                TextField("Genre", text: $genre)
                    .font(TVTypography.body)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("videoGenreField")
                TextField("Year", text: $year)
                    .font(TVTypography.body)
                    .accessibilityIdentifier("videoYearField")
                if !validYear { Text("Enter a year, or leave it blank for all years.").foregroundStyle(LuminaTheme.accentInk) }
                Toggle("Unwatched only", isOn: $unwatchedOnly)
                    .accessibilityIdentifier("videoUnwatchedToggle")
                Toggle("Favorites only", isOn: $favoritesOnly)
                    .accessibilityIdentifier("videoFavoritesToggle")
            }
            Section {
                Button("Apply filters") {
                    var updated = filters
                    updated.genre = genre.trimmingCharacters(in: .whitespacesAndNewlines)
                    updated.year = Int(year)
                    updated.unwatchedOnly = unwatchedOnly
                    updated.favoritesOnly = favoritesOnly
                    onApply(updated)
                    onClose()
                }
                .disabled(!validYear)
                .accessibilityIdentifier("videoApplyFiltersButton")
                Button("Reset filters") {
                    genre = ""; year = ""; unwatchedOnly = false; favoritesOnly = false
                }
                Button("Cancel", role: .cancel) { onClose() }
                    .accessibilityIdentifier("videoCancelFiltersButton")
            }
        }
        .onAppear {
            genre = filters.genre
            year = filters.year.map(String.init) ?? ""
            unwatchedOnly = filters.unwatchedOnly
            favoritesOnly = filters.favoritesOnly
        }
    }
}
