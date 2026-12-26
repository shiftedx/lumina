import SwiftUI
import UIKit
import CoreImage.CIFilterBuiltins
import LuminaCore


enum TVLibraryCategory: String, CaseIterable {
    case movies, tv, anime, music, streaming

    var title: String {
        switch self {
        case .movies: "Movies"
        case .tv: "Shows"
        case .anime: "Anime"
        case .music: "Music"
        case .streaming: "Saved Streaming"
        }
    }

    static let preferenceKey = "native.tv.defaultLibrary"

    @MainActor static func available(in store: LuminaStore) -> [Self] {
        allCases.filter {
            $0 == .streaming
                ? store.streamingAvailable || store.availableLibraryCategories.contains("youtube")
                : store.availableLibraryCategories.contains($0.rawValue)
        }
    }

    @MainActor func label(in store: LuminaStore) -> String {
        self == .streaming && store.streamingAvailable ? "Streaming" : title
    }

    var videoKind: VideoBrowseKind {
        switch self {
        case .tv: .shows
        case .anime: .anime
        default: .movies
        }
    }
}

enum TVLibraryHeaderFocus: Hashable {
    case destination(TVDestination)
    case category(TVLibraryCategory)
    case browse
    case search
    case account
}

struct TVLibraryView: View {
    let store: LuminaStore
    let isAtNavigationRoot: Bool
    /// A player or the resume choice is on screen.
    let isCovered: Bool
    let pageFocusRequest: Int
    @Binding var lastLibraryCategory: TVLibraryCategory?
    @Binding var videoBrowse: [TVLibraryCategory: TVVideoBrowseState]
    @Binding var audioBrowse: TVAudioBrowseState
    let streamingBrowse: TVStreamingBrowseState
    let onOpen: (MediaItem) -> Void
    let onPlayback: (PlaybackRequest) -> Void
    @State private var destination: TVDestination = .home
    @State private var requestsUnavailable = false
    @State private var homeLayout = LuminaHomeLayout()
    @State private var homeFeed = LuminaHomeFeed()
    @State private var requestsCatalog = LuminaRequests()
    @State private var homeSessionScope: TVHomeSessionScope?
    @State private var homeHeroID: String?
    @AppStorage(TVLibraryCategory.preferenceKey) private var defaultLibrary: TVLibraryCategory = .movies
    @State private var deviceSettingsPresented = false
    @State private var browsePresented = false
    @State private var browseRoute: TVVideoBrowseRoute?
    /// The header item used last. It takes the focus when the view that had it is gone: Home and the other places
    /// each have their own header, a category replaces the wall, and the filters replace both.
    @State private var lastHeaderFocus = TVLibraryHeaderFocus.destination(.home)
    @State private var contentFocusRequest = 0
    /// The viewer opened Library or a category and has not moved since: the title they left there takes the focus.
    @State private var restoresLibraryFocus = false
    @FocusState private var headerFocus: TVLibraryHeaderFocus?
    @FocusedValue(\.tvUsesUp) private var contentUsesUp

    private var libraryCategory: TVLibraryCategory { lastLibraryCategory ?? defaultLibrary }

    var body: some View {
        GeometryReader { geometry in
            ZStack(alignment: .top) {
                Group {
                    switch destination {
                    case .home:
                        if homeSessionScope == TVHomeSessionScope(store.session) {
                            TVHomeView(
                                store: store,
                                layout: homeLayout,
                                feed: homeFeed,
                                heroSelection: $homeHeroID,
                                onOpen: onOpen,
                                onPlayback: onPlayback,
                                focusRequest: contentFocusRequest,
                                isCovered: isCovered || !isAtNavigationRoot || deviceSettingsPresented,
                                pageFocusRequest: pageFocusRequest,
                                header: { navigationHeader(topInset: max(geometry.safeAreaInsets.top, geometry.frame(in: .global).minY)) }
                            )
                        } else {
                            ProgressView("Loading Home…")
                        }
                    case .library:
                        libraryContent
                            .modifier(TVPageFocus(request: pageFocusRequest))
                    case .requests:
                        if store.requestsAvailable, homeSessionScope == TVHomeSessionScope(store.session) {
                            TVRequestsView(
                                store: store,
                                catalog: requestsCatalog,
                                focusRequest: contentFocusRequest,
                                onOpen: onOpen,
                                onPlayback: onPlayback,
                                onOpenVault: { id in try await store.libraryItem(id: id) }
                            )
                            .modifier(TVPageFocus(request: pageFocusRequest))
                        }
                    }
                }
                .padding(.top, contentTopPadding)
                .disabled(browsePresented)
                .accessibilityHidden(browsePresented)
                if destination != .home && !browsePresented {
                    navigationHeader()
                }
                if browsePresented {
                    TVVideoBrowseSheet(
                        store: store,
                        browse: browseState(for: libraryCategory),
                        route: $browseRoute,
                        watchlistID: store.session.flatMap { LuminaWatchlist.libraryFilterID(userID: $0.userID) },
                        onClose: closeLibraryBrowse
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .modifier(TVPageFocus(request: pageFocusRequest))
                }
            }
        }
        .defaultFocus($headerFocus, lastHeaderFocus)
        .onChange(of: headerFocus) { _, focus in
            guard let focus else { return }
            if focus != lastHeaderFocus { restoresLibraryFocus = false }
            lastHeaderFocus = focus
        }
        .background(LuminaTheme.theater.ignoresSafeArea())
        .fullScreenCover(isPresented: $deviceSettingsPresented) {
            DeviceSettingsView(
                store: store,
                onSignOut: {
                    deviceSettingsPresented = false
                    Task { await store.signOut() }
                },
                onClose: {
                    deviceSettingsPresented = false
                    Task { await store.refreshNavigationCategories() }
                }
            )
            .background(LuminaTheme.theater.ignoresSafeArea())
            .preferredColorScheme(.dark)
        }
        .task(id: TVHomeSessionScope(store.session)) {
            homeLayout.configure(session: store.session)
            homeFeed.configure(session: store.session)
            requestsCatalog.configure(session: store.requestsAvailable ? store.session : nil)
            homeSessionScope = TVHomeSessionScope(store.session)
        }
        .task(id: destination) {
            if destination == .library, store.navigationLoadState != .loaded {
                await store.refreshNavigationCategories()
            }
        }
        .onChange(of: store.navigationLoadState) { _, state in
            if destination == .library, state == .loaded,
               !TVLibraryCategory.available(in: store).contains(libraryCategory) {
                lastLibraryCategory = TVLibraryCategory.available(in: store).first ?? libraryCategory
            }
        }
        .onChange(of: store.requestsAvailable) { _, available in
            requestsCatalog.configure(session: available ? store.session : nil)
            if !available, destination == .requests {
                selectDestination(.home)
                requestsUnavailable = true
            }
        }
        .alert("Requests unavailable", isPresented: $requestsUnavailable) {
            Button("OK") { headerFocus = .destination(destination) }
        } message: {
            Text(store.navigationLoadState == .failed
                 ? "Lumina couldn't check Requests access. Open Library to retry."
                 : "Requests is no longer available for this account.")
        }
        .tvRootBack(perform: backAction)
    }

    private func navigationHeader(topInset: CGFloat = 0) -> some View {
        header
            .focusedValue(\.tvHeroRegion, true)
            .padding(.horizontal, 80)
            .padding(.top, 12 + topInset)
            .padding(.bottom, 12)
            .background {
                LinearGradient(stops: [
                    .init(color: .black.opacity(0.75), location: 0),
                    .init(color: .black.opacity(0.5), location: 0.65),
                    .init(color: .clear, location: 1),
                ], startPoint: .top, endPoint: .bottom)
                    .padding(.bottom, -32)
                    .ignoresSafeArea(.container, edges: [.top, .horizontal])
                    .allowsHitTesting(false)
            }
            // Reserve Up for the rail, but allow Back to request header focus.
            .disabled(contentUsesUp == true && headerFocus == nil)
            .focusSection()
            .onMoveCommand { direction in
                restoresLibraryFocus = false
                if direction == .down { contentFocusRequest += 1 }
            }
            .ignoresSafeArea(.container, edges: .horizontal)
    }

    private var backAction: (() -> Void)? {
        guard isAtNavigationRoot else { return nil }
        if browsePresented {
            return {
                if browseRoute == nil { closeLibraryBrowse() }
                else { browseRoute = nil }
            }
        }
        if headerFocus == nil { return { headerFocus = .destination(destination) } }
        return destination == .home ? nil : { selectDestination(.home) }
    }

    private func closeLibraryBrowse() {
        guard browsePresented else { return }
        browseRoute = nil
        browsePresented = false
    }

    private var contentTopPadding: CGFloat {
        switch destination {
        case .home: 0
        case .library: 96
        case .requests: 112
        }
    }

    private func selectDestination(_ next: TVDestination) {
        destination = next
        lastHeaderFocus = .destination(next)
        if next == .library { openLibrary(libraryCategory) }
    }

    private func browseState(for category: TVLibraryCategory) -> Binding<TVVideoBrowseState> {
        Binding(
            get: { videoBrowse[category] ?? TVVideoBrowseState(kind: category.videoKind) },
            set: { videoBrowse[category] = $0 }
        )
    }

    private func openLibrary(_ category: TVLibraryCategory) {
        let available = TVLibraryCategory.available(in: store)
        lastLibraryCategory = available.isEmpty || available.contains(category) ? category : available[0]
        restoresLibraryFocus = true
    }

    private func isVideoLibraryCategory(_ category: TVLibraryCategory) -> Bool {
        switch category {
        case .movies, .tv, .anime: true
        case .music, .streaming: false
        }
    }

    private var libraryBrowseSummary: String? {
        let browse = videoBrowse[libraryCategory] ?? TVVideoBrowseState(kind: libraryCategory.videoKind)
        if !browse.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "Search"
        }
        if let collectionName = browse.filters.collectionName {
            return collectionName
        }
        if browse.filters.collectionID != nil {
            return "Watchlist"
        }
        var filters = browse.filters
        filters.collectionID = nil
        filters.collectionName = nil
        if filters != VideoFilters() { return "Active" }
        return browse.sort == .name ? nil : browse.sort.label
    }

    private var libraryContent: some View {
        Group {
            switch libraryCategory {
            case .streaming:
                TVStreamingView(store: store, onOpen: onOpen, savedOnly: !store.streamingAvailable,
                                browse: streamingBrowse, restoresFocus: $restoresLibraryFocus,
                                focusRequest: contentFocusRequest)
            case .music:
                TVAudioView(store: store, onOpen: onOpen, browse: $audioBrowse, restoresFocus: $restoresLibraryFocus)
            case .movies, .tv, .anime:
                TVVideoView(store: store, onOpen: onOpen, browse: browseState(for: libraryCategory),
                            restoresFocus: $restoresLibraryFocus, isAtNavigationRoot: isAtNavigationRoot)
                    .id(libraryCategory)
            }
        }
    }

    private var header: some View {
        HStack(spacing: 0) {
            destinationButton(.home, identifier: "homeNavigationButton")

            if destination == .library {
                libraryHeaderControls
                    .padding(.leading, 40)
                    .layoutPriority(1)
            }

            Spacer()
            HStack(spacing: 28) {
                destinationButton(.library, identifier: "libraryNavigationButton")
                if store.requestsAvailable {
                    destinationButton(.requests, identifier: "requestsButton")
                }
                NavigationLink(value: TVHomeSearchPage()) {
                    Label("Search", glyph: .search, size: 28).labelStyle(.iconOnly)
                }
                .buttonStyle(LuminaUnderlineTabStyle())
                .focusEffectDisabled()
                .focused($headerFocus, equals: .search)
                .accessibilityIdentifier("homeSearchButton")

                Button { deviceSettingsPresented = true } label: {
                    LuminaIcon(glyph: .userSettings,
                               variant: deviceSettingsPresented ? .solid : .outline, size: 28)
                }
                .buttonStyle(LuminaUnderlineTabStyle(selected: deviceSettingsPresented))
                .focusEffectDisabled()
                .focused($headerFocus, equals: .account)
                .accessibilityLabel("Account")
                .accessibilityValue(deviceSettingsPresented ? "Selected" : "")
                .accessibilityAddTraits(deviceSettingsPresented ? .isSelected : [])
                .accessibilityIdentifier("accountButton")
            }
        }
        .frame(height: 64)
    }

    private var libraryHeaderControls: some View {
        let available = TVLibraryCategory.available(in: store)
        let categories = available.isEmpty ? [libraryCategory] : available

        return HStack(spacing: 28) {
            ForEach(categories, id: \.self) { category in
                Button {
                    openLibrary(category)
                } label: {
                    Text(category.label(in: store))
                        .lineLimit(1)
                        .minimumScaleFactor(0.82)
                }
                .buttonStyle(LuminaUnderlineTabStyle(selected: category == libraryCategory))
                .focused($headerFocus, equals: .category(category))
                .accessibilityAddTraits(category == libraryCategory ? .isSelected : [])
                .accessibilityIdentifier("homeBrowse-\(category == .streaming && showsSavedStreaming ? "savedStreaming" : category.rawValue)")
            }

            if isVideoLibraryCategory(libraryCategory) {
                Button {
                    browsePresented = true
                } label: {
                    HStack(spacing: 4) {
                        Text("Filters")
                        if let libraryBrowseSummary {
                            Text("· \(libraryBrowseSummary)")
                                .font(TVTypography.metadata)
                                .opacity(0.75)
                                .lineLimit(1)
                        }
                    }
                }
                .buttonStyle(LuminaUnderlineTabStyle())
                .focused($headerFocus, equals: .browse)
                .accessibilityLabel("Filters")
                .accessibilityValue(libraryBrowseSummary ?? "All titles")
                .accessibilityIdentifier("videoBrowseButton")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("libraryCategoriesScreen")
    }

    private var showsSavedStreaming: Bool {
        !store.streamingAvailable && store.availableLibraryCategories.contains("youtube")
    }

    private func destinationButton(_ target: TVDestination, identifier: String) -> some View {
        let isSelected = destination == target
        return Button { selectDestination(target) } label: {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                if target == .home {
                    LuminaBrandMark()
                        .frame(width: 42, height: 26)
                        .luminaBrandMarkBaseline()
                        // The gold mark is too faint on the white fill.
                        .colorMultiply(headerFocus == .destination(.home) ? LuminaTheme.theater : .white)
                }
                Text(target.title)
            }
        }
        .buttonStyle(LuminaUnderlineTabStyle(selected: isSelected))
        .focused($headerFocus, equals: .destination(target))
        .accessibilityValue(isSelected ? "Selected" : "")
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier(identifier)
    }
}
