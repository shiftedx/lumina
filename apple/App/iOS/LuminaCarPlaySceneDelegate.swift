#if os(iOS) && LUMINA_CARPLAY
import CarPlay
import Foundation
import LuminaCore
import UIKit

/// Minimal CarPlay audio browsing surface. This type is compiled and registered
/// only by the explicitly managed CarPlay build configurations.
@MainActor
final class LuminaCarPlaySceneDelegate: NSObject, CPTemplateApplicationSceneDelegate {
    private var interfaceController: CPInterfaceController?
    private var itemLookup = [String: MediaItem]()

    func templateApplicationScene(_ templateApplicationScene: CPTemplateApplicationScene,
                                  didConnect interfaceController: CPInterfaceController) {
        self.interfaceController = interfaceController
        interfaceController.prefersDarkUserInterfaceStyle = true
        let loading = listTemplate(title: "Lumina", items: [
            CPListItem(text: "Loading music…", detailText: nil),
        ])
        interfaceController.setRootTemplate(loading, animated: false, completion: nil)

        Task { @MainActor [weak self] in
            await self?.loadRoot()
        }
    }

    func templateApplicationScene(_ templateApplicationScene: CPTemplateApplicationScene,
                                  didDisconnectInterfaceController interfaceController: CPInterfaceController) {
        if self.interfaceController === interfaceController {
            self.interfaceController = nil
        }
    }

    private func loadRoot() async {
        do {
            _ = try await LuminaPhoneSystemSession.shared.requireExistingSession()
            showRoot()
        } catch {
            showSessionRequired()
        }
    }

    private func showRoot() {
        let items = [
            navigationItem(title: "Albums", detail: "Browse albums", kind: .albums),
            navigationItem(title: "Artists", detail: "Browse artists", kind: .artists),
            navigationItem(title: "Tracks", detail: "Browse tracks", kind: .tracks),
        ]
        let root = listTemplate(title: "Lumina Music", items: items)
        interfaceController?.setRootTemplate(root, animated: true, completion: nil)
    }

    private func showSessionRequired() {
        let item = CPListItem(
            text: "Open Lumina on iPhone",
            detailText: "Sign in on the iPhone before browsing CarPlay music."
        )
        item.isEnabled = false
        interfaceController?.setRootTemplate(listTemplate(title: "Lumina", items: [item]), animated: true, completion: nil)
    }

    private func navigationItem(title: String, detail: String, kind: MusicBrowseKind) -> CPListItem {
        let item = CPListItem(text: title, detailText: detail)
        item.handler = { [weak self] _, completion in
            Task { @MainActor [weak self] in
                await self?.showCollection(title: title, kind: kind)
                completion()
            }
        }
        return item
    }

    private func showCollection(title: String, kind: MusicBrowseKind) async {
        do {
            let items = try await LuminaPhoneSystemSession.shared.browse(kind: kind)
            let expectedType: String = switch kind {
            case .albums: "MusicAlbum"
            case .artists: "MusicArtist"
            case .tracks: "Audio"
            }
            let listItems = items
                .filter { $0.type == expectedType }
                .prefix(CPListTemplate.maximumItemCount)
                .map { mediaItem in
                    itemLookup[mediaItem.id] = mediaItem
                    return mediaItemItem(mediaItem)
                }
            let template = listTemplate(title: title, items: Array(listItems))
            interfaceController?.pushTemplate(template, animated: true, completion: nil)
        } catch {
            showUnavailable(title: title)
        }
    }

    private func mediaItemItem(_ item: MediaItem) -> CPListItem {
        let detail = item.displaySubtitle.isEmpty ? nil : item.displaySubtitle
        let listItem = CPListItem(text: item.name, detailText: detail)
        listItem.userInfo = item.id
        listItem.handler = { [weak self] selected, completion in
            Task { @MainActor [weak self] in
                await self?.select(selected, completion: completion)
            }
        }
        return listItem
    }

    private func select(_ selected: any CPSelectableListItem, completion: @escaping () -> Void) async {
        defer { completion() }
        guard let id = (selected as? CPListItem)?.userInfo as? String,
              let item = itemLookup[id] else { return }

        do {
            if item.isAudio {
                _ = try await LuminaPhoneSystemSession.shared.play(item: item)
                showNowPlaying()
            } else {
                let tracks = try await LuminaPhoneSystemSession.shared.tracks(for: item)
                showTracks(title: item.name, tracks: tracks)
            }
        } catch {
            showUnavailable(title: item.name)
        }
    }

    private func showTracks(title: String, tracks: [MusicTrack]) {
        let listItems = tracks.prefix(CPListTemplate.maximumItemCount).map { track in
            let item = track.mediaItem
            itemLookup[item.id] = item
            let detail = [track.artist, formatDuration(track.duration)].filter { !$0.isEmpty }.joined(separator: " · ")
            return mediaItemItemWithDetail(item, detail: detail)
        }
        interfaceController?.pushTemplate(
            listTemplate(title: title, items: Array(listItems)),
            animated: true,
            completion: nil
        )
    }

    private func mediaItemItemWithDetail(_ item: MediaItem, detail: String) -> CPListItem {
        let listItem = CPListItem(text: item.name, detailText: detail.isEmpty ? nil : detail)
        listItem.userInfo = item.id
        listItem.handler = { [weak self] selected, completion in
            Task { @MainActor [weak self] in
                await self?.select(selected, completion: completion)
            }
        }
        return listItem
    }

    private func showNowPlaying() {
        let nowPlaying = CPNowPlayingTemplate.shared
        nowPlaying.isUpNextButtonEnabled = false
        guard let interfaceController,
              interfaceController.topTemplate !== nowPlaying else { return }
        interfaceController.pushTemplate(nowPlaying, animated: true, completion: nil)
    }

    private func showUnavailable(title: String) {
        let item = CPListItem(text: title, detailText: "Music is temporarily unavailable.")
        item.isEnabled = false
        interfaceController?.pushTemplate(
            listTemplate(title: "Lumina Music", items: [item]),
            animated: true,
            completion: nil
        )
    }

    private func listTemplate(title: String, items: [CPListItem]) -> CPListTemplate {
        CPListTemplate(title: title, sections: [CPListSection(items: items)])
    }

    private func formatDuration(_ duration: Double?) -> String {
        guard let duration, duration.isFinite, duration >= 0 else { return "" }
        let total = Int(duration.rounded())
        return "\(total / 60):\(String(format: "%02d", total % 60))"
    }
}
#endif
