import SwiftUI
import UIKit
import CoreImage.CIFilterBuiltins
import LuminaCore

/// Takes the focus back into the content below a header when the now-playing bar asks.
struct TVPageFocus: ViewModifier {
    let request: Int
    @FocusState private var hasFocus: Bool

    func body(content: Content) -> some View {
        content.focused($hasFocus).onChange(of: request) { hasFocus = true }
    }
}

@MainActor private var tvWindow: UIWindow? {
    UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first?.keyWindow
}

/// Lets tvOS choose the focus again. On a page with a header it would choose the header.
/// A page with nothing to choose closes instead.
@MainActor func tvResetFocus() {
    guard let window = tvWindow, let system = UIFocusSystem.focusSystem(for: window) else { return }
    let previous = system.focusedItem
    system.requestFocusUpdate(to: window)
    system.updateFocusIfNeeded()
    if let previous, system.focusedItem === previous { NotificationCenter.default.post(name: .tvNothingToFocus, object: nil) }
}

extension Notification.Name {
    static let tvNothingToFocus = Notification.Name("tvNothingToFocus")
    static let tvUnfocusedBack = Notification.Name("tvUnfocusedBack")
}

/// Every loading page shows a `ProgressView`, so its style is the one place that can close them all.
private struct TVLoadingStyle: ProgressViewStyle {
    @Environment(\.dismiss) private var dismiss

    @ViewBuilder func makeBody(configuration: Configuration) -> some View {
        if configuration.fractionCompleted == nil {
            ProgressView(configuration)
                .onReceive(NotificationCenter.default.publisher(for: .tvNothingToFocus)) { _ in dismiss() }
        } else {
            ProgressView(configuration)
        }
    }
}

/// Back goes to the focused view. With nothing focused, for example while a menu closes, it would leave the app.
/// This takes only that press and closes the front page with it.
private final class TVUnfocusedBack: UITapGestureRecognizer {
    init() {
        super.init(target: nil, action: nil)
        allowedPressTypes = [UIPress.PressType.menu.rawValue as NSNumber]
        addTarget(self, action: #selector(goBack))
    }

    override func shouldReceive(_ event: UIEvent) -> Bool {
        (event as? UIPressesEvent)?.allPresses.contains { $0.type == .menu && $0.responder is UIWindow } == true
    }

    @objc private func goBack() {
        guard var page = (view as? UIWindow)?.rootViewController else { return }
        while let next = page.presentedViewController, !next.isBeingDismissed { page = next }
        if let stack = page.tvNavigationStack, stack.viewControllers.count > 1 {
            stack.popViewController(animated: true)
        } else if page.presentingViewController != nil {
            page.dismiss(animated: true)
        } else {
            NotificationCenter.default.post(name: .tvUnfocusedBack, object: nil)
        }
    }
}

private extension UIViewController {
    var tvNavigationStack: UINavigationController? {
        self as? UINavigationController ?? children.lazy.compactMap(\.tvNavigationStack).first
    }
}

extension View {
    /// `onExitCommand` for a first page, which also gets a Back that came while nothing had the focus.
    func tvRootBack(perform action: (() -> Void)?) -> some View {
        onExitCommand(perform: action)
            .onReceive(NotificationCenter.default.publisher(for: .tvUnfocusedBack)) { _ in action?() }
    }
}

/// The living-room client: a small native shell over the shared Lumina session and library store.
public struct TVRootView: View {
    private let store: LuminaStore
    @State private var path = NavigationPath()
    @State private var playbackRequest: PlaybackRequest?
    @State private var presentedPlaybackRequest: PlaybackRequest?
    @State private var audioPlayerPresented = false
    @State private var libraryGeneration = 0
    /// The category last used. The setting only decides the first one after launch.
    @State private var lastLibraryCategory: TVLibraryCategory?
    @State private var videoBrowse: [TVLibraryCategory: TVVideoBrowseState] = [:]
    @State private var streamingBrowse = TVStreamingBrowseState()
    @State private var audioBrowse = TVAudioBrowseState()
    @State private var isStandby = false
    @AppStorage("lumina.tv.lastSuccessfulServerOrigin") private var lastSuccessfulServerOrigin = ""
    @State private var audioSession = NativeAudioSession()
    @Environment(\.scenePhase) private var scenePhase
    @State private var pageFocusRequest = 0
    @State private var unfocusedBack = TVUnfocusedBack()

    public init(store: LuminaStore) {
        self.store = store
    }

    public var body: some View {
        NavigationStack(path: $path) {
            Group {
                if store.session == nil {
                    TVConnectionView(store: store)
                } else {
                    TVLibraryView(store: store, isAtNavigationRoot: path.isEmpty,
                                  isCovered: playbackRequest != nil || audioPlayerPresented, pageFocusRequest: pageFocusRequest,
                                  lastLibraryCategory: $lastLibraryCategory, videoBrowse: $videoBrowse,
                                  audioBrowse: $audioBrowse, streamingBrowse: streamingBrowse) { item in
                        path.append(item)
                    } onPlayback: { request in
                        playbackRequest = request
                    }
                    .id(libraryGeneration)
                }
            }
            .onPlayPauseCommand(perform: toggleAudioPlayback)
            .navigationDestination(for: TVHomeSearchPage.self) { _ in
                TVHomeSearchView(store: store) { path.append($0) }
                    .onPlayPauseCommand(perform: toggleAudioPlayback)
            }
            .navigationDestination(for: MediaItem.self) { item in
                if item.isAudio || item.type == "MusicAlbum" || item.type == "MusicArtist" {
                    TVMusicDetailView(item: item, store: store) { path.append($0) }
                } else if item.type == "Episode" {
                    TVEpisodeCollectionDestination(
                        item: item,
                        store: store,
                        onOpen: { path.append($0) },
                        onPlayback: { playbackRequest = $0 }
                    )
                        .onPlayPauseCommand(perform: toggleAudioPlayback)
                } else if item.type == "BoxSet" || item.type == "Playlist" {
                    TVMovieCollectionView(item: item, store: store, onOpen: { path.append($0) })
                        .onPlayPauseCommand(perform: toggleAudioPlayback)
                } else if item.isCollection {
                    TVVideoCollectionView(item: item, store: store, onOpen: { path.append($0) }, onPlayback: { playbackRequest = $0 })
                        .onPlayPauseCommand(perform: toggleAudioPlayback)
                } else {
                    TVDetailView(item: item, store: store, onOpen: { path.append($0) }) { request in
                        playbackRequest = request
                    }
                    .onPlayPauseCommand(perform: toggleAudioPlayback)
                }
            }
        }
        .progressViewStyle(TVLoadingStyle())
        .onAppear { tvWindow?.addGestureRecognizer(unfocusedBack) }
        .preferredColorScheme(.dark)
        .onChange(of: store.session?.accessToken) { _, token in
            isStandby = false
            if token == nil {
                path = NavigationPath()
                audioSession.stop()
                audioPlayerPresented = false
            }
        }
        .task(id: store.session?.accessToken) {
            if store.session != nil { audioSession.restoreFromRoot(store: store) }
        }
        .onChange(of: store.session?.serverURL) { _, origin in
            isStandby = false
            if let origin { lastSuccessfulServerOrigin = origin.absoluteString }
        }
        .onChange(of: TVHomeSessionScope(store.session)) { _, _ in
            isStandby = false
            lastLibraryCategory = nil
            videoBrowse = [:]
            audioBrowse = TVAudioBrowseState()
            streamingBrowse = TVStreamingBrowseState()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                ArtworkImageCache.shared.setBackgrounded(false)
                store.setCatalogBackgrounded(false)
                audioSession.resumeAfterActivation()
                Task {
                    // Only while offline: the check ends in a full refresh that loses the viewer's place.
                    if store.isOffline { await store.refreshConnectivity() }
                    await store.refreshNavigationCategories()
                    await audioSession.refreshSharedQueue()
                }
            } else if phase == .background {
                ArtworkImageCache.shared.setBackgrounded(true)
                store.setCatalogBackgrounded(true)
                audioSession.enterBackground()
                Task { await audioSession.flushCheckpoint() }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
            ArtworkImageCache.shared.trimMemory()
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if store.session != nil {
                VStack(spacing: 0) {
                    if isSignedInOffline {
                        Text(Self.offlineStatus)
                            .font(TVTypography.body)
                            .foregroundStyle(LuminaTheme.ink)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 12)
                            .background(LuminaTheme.theater)
                    }
                    NativeNowPlayingBar(store: store, isPlayerPresented: $audioPlayerPresented) {
                        tvResetFocus()
                        pageFocusRequest += 1
                    }
                }
            }
        }
        .onChange(of: isSignedInOffline) { _, offline in
            if offline { AccessibilityNotification.Announcement(Self.offlineStatus).post() }
        }
        .nativeVideoResumeChoice(request: $playbackRequest, store: store, onReady: { presentedPlaybackRequest = $0 })
        .fullScreenCover(item: $presentedPlaybackRequest, onDismiss: {
            playbackRequest = nil
        }) { request in
            PlaybackScreen(request: request, store: store, onReturnHome: {
                path = NavigationPath()
                libraryGeneration += 1
            }, onAutoplayStandby: {
                audioSession.stop()
                path = NavigationPath()
                libraryGeneration += 1
                isStandby = true
            })
        }
        .accessibilityHidden(isStandby)
        .overlay {
            if isStandby, store.session != nil, presentedPlaybackRequest == nil {
                TVStandbyArtworkView(store: store) { isStandby = false }
            }
        }
        .environment(audioSession)
    }

    private static let offlineStatus = "Can't reach your server. Trying again…"

    private var isSignedInOffline: Bool { store.session != nil && store.isOffline }

    private func toggleAudioPlayback() {
        // Keep background music reachable without intercepting a music detail's
        // command to start its album when no session exists yet.
        guard playbackRequest == nil else {
            #if LUMINA_UI_TESTING
            audioSession.recordTVRestoreRemoteOutcome("root-cover-present")
            #endif
            return
        }
        let isAtNavigationRoot = path.isEmpty
        Task {
            if isAtNavigationRoot {
                if await audioSession.toggleTVPausedRestoreIfNeeded() {
                    #if LUMINA_UI_TESTING
                    audioSession.recordTVRestoreRemoteOutcome("root-restore-handled")
                    #endif
                    return
                }
            }
            guard audioSession.playback != nil else {
                #if LUMINA_UI_TESTING
                audioSession.recordTVRestoreRemoteOutcome("root-no-playback")
                #endif
                return
            }
            #if LUMINA_UI_TESTING
            audioSession.recordTVRestoreRemoteOutcome("root-toggle")
            #endif
            await audioSession.toggle()
            #if LUMINA_UI_TESTING
            audioSession.recordTVRestoreRemoteOutcome("root-toggle-finished")
            #endif
        }
    }
}
