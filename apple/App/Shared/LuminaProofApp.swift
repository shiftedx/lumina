import SwiftUI
import LuminaCore
#if os(iOS) && LUMINA_UI_TESTING
import UIKit
#endif

@main
@MainActor
struct LuminaProofApp: App {
    #if os(iOS)
    private static let initialStore = makeStore()
    #endif

    init() {
        #if os(iOS)
        LuminaPhoneSystemSession.shared.configure(store: Self.initialStore)
        NativeVideoCasting.configure()
        #if LUMINA_UI_TESTING
        if Self.usesStaticTestAnimations { UIView.setAnimationsEnabled(false) }
        #endif
        #endif
    }

    @State private var store: LuminaStore = {
        #if os(iOS)
        Self.initialStore
        #else
        makeStore()
        #endif
    }()
    @State private var restorationStarted = false
    @State private var isRestoring = true

    #if os(iOS) && LUMINA_UI_TESTING
    private static var usesStaticTestAnimations: Bool {
        ProcessInfo.processInfo.arguments.contains("--ui-testing-static-animations")
    }
    #endif

    private static func makeStore() -> LuminaStore {
        #if LUMINA_UI_TESTING
        if ProcessInfo.processInfo.arguments.contains("--ui-testing-offline") {
            return LuminaStore(playbackPreferences: NativePlaybackPreferences(defaults: LuminaPreferences.defaults),
                               connectivity: LuminaConnectivity(status: .offline, monitoringEnabled: false))
        }
        #endif
        return LuminaStore(playbackPreferences: NativePlaybackPreferences(defaults: LuminaPreferences.defaults))
    }

    var body: some Scene {
        WindowGroup {
            Group {
                #if os(tvOS)
                TVRootView(store: store)
                #else
                #if LUMINA_UI_TESTING
                if ProcessInfo.processInfo.arguments.contains("--ui-testing-category-motion-proof") {
                    CategoryScrollMotionProof()
                } else {
                    MobileRootView(store: store, isRestoring: isRestoring)
                }
                #else
                MobileRootView(store: store, isRestoring: isRestoring)
                #endif
                #endif
            }
            #if os(iOS) && LUMINA_UI_TESTING
            .transaction { transaction in
                if Self.usesStaticTestAnimations {
                    transaction.animation = nil
                    transaction.disablesAnimations = true
                }
            }
            #endif
            .defaultAppStorage(LuminaPreferences.defaults)
            .task {
                guard !restorationStarted else { return }
                restorationStarted = true
                #if os(iOS)
                await LuminaPhoneSystemSession.shared.restoreExistingSession()
                #else
                await store.restore()
                #endif
                #if os(tvOS) && LUMINA_UI_TESTING
                if ProcessInfo.processInfo.arguments.contains("--ui-testing-purge-current-audio"),
                   let namespace = ProcessInfo.processInfo.environment["LUMINA_UI_TEST_NAMESPACE"],
                   UUID(uuidString: namespace) != nil {
                    await store.music.waitForPersistentCache()
                    if let snapshot = store.music.cachedSession, let index = snapshot.currentIndex,
                       snapshot.queue.indices.contains(index),
                       let url = store.offline.localURL(for: snapshot.queue[index].nativeID) {
                        try? FileManager.default.removeItem(at: url)
                        store.offline.refresh()
                        await store.music.refreshOfflineHome(isDownloaded: { store.offline.localURL(for: $0) != nil })
                    }
                }
                #endif
                isRestoring = false
            }
        }
    }
}

#if os(iOS) && LUMINA_UI_TESTING
private struct CategoryScrollMotionProof: View {
    @State private var selection = "Home"
    private let categories = ["Home", "Movies", "Shows", "Music", "Books", "Watchlist", "Account"]

    var body: some View {
        VStack(spacing: 24) {
            LuminaCategoryBar(selection: selection) {
                ForEach(categories, id: \.self) { category in
                    Button(category) { selection = category }
                        .buttonStyle(LuminaUnderlineTabStyle(selected: selection == category))
                        .id(category)
                }
            }
            .frame(width: 240)
            .accessibilityIdentifier("motionProofCategories")
            Text("Selected: \(selection)").accessibilityIdentifier("motionProofSelection")
        }
        .padding()
    }
}
#endif

/// Licenses are bundled with the app, including transitive native-library notices.
struct PlaybackLicensesView: View {
    @Environment(\.dismiss) private var dismiss
    private let licenses = ["PrismCoreLicense", "MPVKitLicense", "GoogleCastNotices"].compactMap { name in
        Bundle.main.url(forResource: name, withExtension: "txt").flatMap { try? String(contentsOf: $0, encoding: .utf8) }
    }.joined(separator: "\n\n")

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Text("Playback includes PrismCore, MPVKit and FFmpeg. Complete transitive notices are included in PlaybackNotices.txt in the app bundle.")
                    Link("PrismCore source", destination: URL(string: "https://github.com/shiftedx/PrismCore/tree/db42eb269ee629fe8ea81614b187fe290d2ec2d0")!)
                    Link("MPVKit and FFmpeg source and build recipes", destination: URL(string: "https://github.com/Wenzlik/MPVKit/tree/1.0.1")!)
                    Text(licenses).font(.footnote)
                }.padding()
            }
            .navigationTitle("Open-source licenses")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
            }
        }
    }
}

@MainActor
enum LuminaPreferences {
    static let defaults: UserDefaults = {
        #if DEBUG || LUMINA_UI_TESTING
        if let namespace = ProcessInfo.processInfo.environment["LUMINA_UI_TEST_NAMESPACE"],
           UUID(uuidString: namespace) != nil {
            return UserDefaults(suiteName: "dev.lumina.ui-test.\(namespace)")!
        }
        #endif
        return .standard
    }()
}
