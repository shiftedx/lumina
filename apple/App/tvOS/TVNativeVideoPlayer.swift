import AVKit
import LuminaCore
import SwiftUI

/// AVKit owns transport focus, clicks and paused scrubbing. A touch-only pan seeks while watching.
struct TVNativeVideoPlayer: UIViewControllerRepresentable {
    let playback: PlaybackModel
    let swipeEnabled: Bool
    let videoGravity: AVLayerVideoGravity
    let onSettings: () -> Void
    let onDismiss: () -> Void
    let onMediaSelection: (AVMediaSelectionOption?, AVMediaSelectionGroup) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let controller = AVPlayerViewController()
        controller.player = playback.player
        controller.delegate = context.coordinator
        controller.allowsPictureInPicturePlayback = false
        controller.appliesPreferredDisplayCriteriaAutomatically = true
        // Lumina's speed choices retain their capability checks and stream-change policy.
        controller.speeds = []
        context.coordinator.settingsAction = UIAction(
            title: "Playback settings", image: UIImage(systemName: "slider.horizontal.3"),
            identifier: UIAction.Identifier("videoSettingsButton")
        ) { [weak coordinator = context.coordinator] _ in
            coordinator?.parent.onSettings()
        }
        context.coordinator.nextEpisodeAction = UIAction(
            title: "Next episode", image: UIImage(systemName: "forward.end.fill"),
            identifier: UIAction.Identifier("nextEpisodeTransportButton")
        ) { [weak coordinator = context.coordinator] _ in
            guard let playback = coordinator?.parent.playback else { return }
            Task { await playback.playNextEpisode() }
        }
        context.coordinator.installSwipe(on: controller)
        updateUIViewController(controller, context: context)
        return controller
    }

    func updateUIViewController(_ controller: AVPlayerViewController, context: Context) {
        context.coordinator.parent = self
        if !swipeEnabled || !playback.isPlaying || !playback.canUseVideoActions || playback.isCommittingVideoStream
            || context.coordinator.metadataItem !== playback.player.currentItem {
            context.coordinator.cancelSwipe()
        }
        if controller.videoGravity != videoGravity { controller.videoGravity = videoGravity }
        let requiresLinearPlayback = playback.isSwitchingVideoStream || playback.isSeekingChapter || playback.isReplaying
        if controller.requiresLinearPlayback != requiresLinearPlayback {
            controller.requiresLinearPlayback = requiresLinearPlayback
        }
        // Next episode installs its candidate before committing the matching request.
        if !playback.isCommittingVideoStream, context.coordinator.metadataItem !== playback.player.currentItem {
            context.coordinator.metadataItem = playback.player.currentItem
            let title = AVMutableMetadataItem()
            title.identifier = .commonIdentifierTitle
            title.value = playback.request.item.name as NSString
            title.extendedLanguageTag = "und"
            playback.player.currentItem?.externalMetadata = [title]
        }
        let state = ActionState(intro: playback.activeIntro, credits: playback.activeCredits,
                                nextID: playback.nextEpisode?.id,
                                enabled: playback.canUseVideoActions)
        guard state != context.coordinator.actionState else { return }
        if state.nextID != context.coordinator.actionState?.nextID
            || state.enabled != context.coordinator.actionState?.enabled {
            context.coordinator.nextEpisodeAction?.attributes = state.enabled ? [] : [.disabled]
            controller.transportBarCustomMenuItems = [context.coordinator.settingsAction,
                state.nextID == nil ? nil : context.coordinator.nextEpisodeAction].compactMap { $0 }
        }
        context.coordinator.actionState = state
        var actions: [UIAction] = []
        if let intro = state.intro {
            actions.append(UIAction(title: "Skip intro", identifier: UIAction.Identifier("skipIntroButton")) { _ in
                Task { await playback.skip(intro) }
            })
        }
        if let credits = state.credits {
            actions.append(UIAction(title: "Skip credits", identifier: UIAction.Identifier("skipCreditsButton")) { _ in
                Task { await playback.skip(credits) }
            })
        }
        if state.nextID != nil, state.credits != nil {
            actions.append(UIAction(title: "Next episode", identifier: UIAction.Identifier("nextEpisodeButton")) { _ in
                Task { await playback.playNextEpisode() }
            })
        }
        for action in actions { action.attributes = state.enabled ? [] : [.disabled] }
        controller.contextualActions = actions
    }

    static func dismantleUIViewController(_ controller: AVPlayerViewController, coordinator: Coordinator) {
        coordinator.detachSwipe()
        controller.delegate = nil
        controller.player = nil
    }

    struct ActionState: Equatable {
        let intro: PlaybackMarker?
        let credits: PlaybackMarker?
        let nextID: String?
        let enabled: Bool
    }

    final class Coordinator: NSObject, @MainActor AVPlayerViewControllerDelegate, UIGestureRecognizerDelegate {
        var parent: TVNativeVideoPlayer
        weak var metadataItem: AVPlayerItem?
        var actionState: ActionState?
        var settingsAction: UIAction?
        var nextEpisodeAction: UIAction?

        init(_ parent: TVNativeVideoPlayer) { self.parent = parent }

        private weak var controller: AVPlayerViewController?
        private weak var swipeItem: AVPlayerItem?
        private var scrub: TVVideoScrub?
        private var transportVisible = false
        private let preview = UILabel()
        private lazy var pan = UIPanGestureRecognizer(target: self, action: #selector(scrubVideo(_:)))

        func installSwipe(on controller: AVPlayerViewController) {
            self.controller = controller
            pan.delegate = self
            pan.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.indirect.rawValue)]
            // Let the delegate observe clicks and immediately return them to AVKit.
            pan.allowedPressTypes = [UIPress.PressType.select, .leftArrow, .rightArrow, .upArrow, .downArrow,
                                     .playPause, .menu].map { NSNumber(value: $0.rawValue) }
            controller.view.addGestureRecognizer(pan)

            guard let overlay = controller.contentOverlayView else { return }
            preview.isUserInteractionEnabled = false
            preview.isAccessibilityElement = false
            preview.isHidden = true
            preview.font = .monospacedDigitSystemFont(ofSize: 38, weight: .semibold)
            preview.textColor = .white
            preview.textAlignment = .center
            preview.backgroundColor = UIColor.black.withAlphaComponent(0.8)
            preview.layer.cornerRadius = 18
            preview.clipsToBounds = true
            preview.translatesAutoresizingMaskIntoConstraints = false
            overlay.addSubview(preview)
            NSLayoutConstraint.activate([
                preview.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
                preview.centerYAnchor.constraint(equalTo: overlay.centerYAnchor),
                preview.widthAnchor.constraint(equalToConstant: 440),
                preview.heightAnchor.constraint(equalToConstant: 88),
            ])
        }

        func detachSwipe() {
            cancelSwipe()
            pan.view?.removeGestureRecognizer(pan)
            preview.removeFromSuperview()
            controller = nil
        }

        func cancelSwipe() {
            scrub = nil
            swipeItem = nil
            preview.isHidden = true
        }

        func playerViewController(_ playerViewController: AVPlayerViewController,
                                  willTransitionToVisibilityOfTransportBar visible: Bool,
                                  with coordinator: AVPlayerViewControllerAnimationCoordinator) {
            transportVisible = visible
        }

        private var canSwipe: Bool {
            let playback = parent.playback
            return parent.swipeEnabled && playback.canUseVideoActions && playback.isActive
                && !playback.isCommittingVideoStream && !playback.hasFinished
                && playback.player.timeControlStatus == .playing
                && controller?.player === playback.player && controller?.presentedViewController == nil
                && controller?.viewIfLoaded?.window != nil && !UIAccessibility.isVoiceOverRunning
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive press: UIPress) -> Bool {
            cancelSwipe()
            return false
        }

        // Decide on touch-down. AVKit can reveal its controls during this same touch.
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard canSwipe, !transportVisible, let item = parent.playback.player.currentItem else { return false }
            swipeItem = item
            return true
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            let movement = pan.translation(in: pan.view)
            let playback = parent.playback
            guard canSwipe, swipeItem != nil, swipeItem === playback.player.currentItem,
                  TVVideoScrub.accepts(horizontal: movement.x, vertical: movement.y) else { return false }
            scrub = TVVideoScrub(origin: playback.gestureSeekTime, ranges: playback.currentVideoSeekRanges())
            return scrub != nil
        }

        @objc private func scrubVideo(_ recognizer: UIPanGestureRecognizer) {
            guard canSwipe, let scrub, let view = recognizer.view,
                  swipeItem === parent.playback.player.currentItem,
                  let target = scrub.target(horizontal: recognizer.translation(in: view).x, width: view.bounds.width)
            else { cancelSwipe(); return }
            switch recognizer.state {
            case .began, .changed:
                let delta = Int((target - scrub.origin).rounded())
                let timestamp = Duration.seconds(target).formatted(.time(pattern: .hourMinuteSecond))
                let text = "\(timestamp)    \(delta > 0 ? "+" : "")\(delta)s"
                if preview.text != text { preview.text = text }
                preview.isHidden = false
            case .ended:
                cancelSwipe()
                if abs(target - scrub.origin) >= 0.5 { parent.playback.seek(to: target) }
            default:
                cancelSwipe()
            }
        }

        func playerViewControllerShouldDismiss(_ playerViewController: AVPlayerViewController) -> Bool {
            // The controller is embedded in SwiftUI's full-screen presentation.
            parent.onDismiss()
            return false
        }

        func playerViewController(_ playerViewController: AVPlayerViewController,
                                  didSelect mediaSelectionOption: AVMediaSelectionOption?,
                                  in mediaSelectionGroup: AVMediaSelectionGroup) {
            parent.onMediaSelection(mediaSelectionOption, mediaSelectionGroup)
        }
    }
}

extension PlaybackScreen {
    // The completed stream has been removed. AVKit would show its loading indicator indefinitely.
    var finishedVideo: some View {
        let busy = playback.isReplaying || playback.isSwitchingVideoStream
        return VStack(spacing: 36) {
            Text(playback.request.item.name).font(.title)
            if let error = playback.videoStreamError {
                Text(error)
            }
            // Keep the preparing button focusable for Back, but ignore repeat presses.
            HStack(spacing: 32) {
                Button(playback.isReplaying ? "Preparing…" : "Replay") {
                    guard !busy else { return }
                    Task { await playback.replay() }
                }
                .disabled(playback.isSwitchingVideoStream)
                .accessibilityIdentifier("replayButton")
                .focused($focusedVideoControl, equals: "replayButton")
                if playback.nextEpisode != nil {
                    Button(playback.isSwitchingVideoStream ? "Preparing…" : "Next episode") {
                        guard !busy else { return }
                        Task { await playback.playNextEpisode() }
                    }
                    .disabled(playback.isReplaying)
                    .accessibilityIdentifier("nextEpisodeButton")
                }
            }
        }
        .defaultFocus($focusedVideoControl, "replayButton")
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
