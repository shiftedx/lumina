import AVFoundation
import Foundation
import Observation

/// The small AVAudioSession surface needed by `MusicRateMatching`.
///
/// The protocol keeps the route policy testable without creating or changing a
/// real hardware route. `AVAudioSession` is the production implementation.
@MainActor
protocol MusicRateMatchingAudioSession: AnyObject {
    var outputPortTypes: [AVAudioSession.Port] { get }
    var sampleRate: Double { get }
    var preferredSampleRate: Double { get }
    func setPreferredSampleRate(_ sampleRate: Double) throws
}

extension AVAudioSession: MusicRateMatchingAudioSession {
    var outputPortTypes: [AVAudioSession.Port] {
        currentRoute.outputs.map(\.portType)
    }
}

/// Requests the source rate from iOS when the active output is a compatible
/// local wired device.
///
/// `AVAudioSession` treats this as a preference, not a guarantee. The actual
/// session rate is always reported separately, and this type never changes the
/// session category or active state owned by the playback stack.
@MainActor @Observable
final class MusicRateMatching {
    private struct OwnedPreference {
        let previous: Double?
        var requested: Double
    }

    private static let compatibleWiredPorts: [AVAudioSession.Port] = [
        .headphones,
        .headsetMic,
        .lineOut,
        .usbAudio,
    ]

    private let audioSession: any MusicRateMatchingAudioSession
    private let notificationCenter: NotificationCenter
    @ObservationIgnored nonisolated(unsafe) private var routeObserver: NSObjectProtocol?
    private var enabled = false
    private var remote = false
    private var targetSampleRate: Double?
    private var ownedPreference: OwnedPreference?
    private var lastRequestedSampleRate: Double?
    private var lastRequestedOutputPorts: [AVAudioSession.Port]?

    private(set) var status = "Off"

    init() {
        self.audioSession = AVAudioSession.sharedInstance()
        self.notificationCenter = .default
        installRouteObserver()
    }

    /// Internal injection is used by focused tests; production callers use `init()`.
    init(audioSession: any MusicRateMatchingAudioSession,
         notificationCenter: NotificationCenter = .default) {
        self.audioSession = audioSession
        self.notificationCenter = notificationCenter
        installRouteObserver()
    }

    deinit {
        if let routeObserver {
            notificationCenter.removeObserver(routeObserver)
        }
    }

    func update(enabled: Bool, sampleRate: Double?, remote: Bool) {
        installRouteObserver()
        self.enabled = enabled
        self.targetSampleRate = sampleRate
        self.remote = remote
        apply()
    }

    func stop() {
        removeRouteObserver()
        enabled = false
        remote = false
        targetSampleRate = nil
        lastRequestedSampleRate = nil
        lastRequestedOutputPorts = nil
        releaseOwnedPreference()
        status = "Off"
    }

    private func installRouteObserver() {
        guard routeObserver == nil else { return }
        routeObserver = notificationCenter.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: audioSession,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleRouteChange()
            }
        }
    }

    private func removeRouteObserver() {
        guard let routeObserver else { return }
        notificationCenter.removeObserver(routeObserver)
        self.routeObserver = nil
    }

    private func handleRouteChange() {
        // A route can keep the same port type while changing hardware. Reissue
        // the preference instead of trusting the prior request in that case.
        lastRequestedSampleRate = nil
        lastRequestedOutputPorts = nil
        apply()
    }

    private func apply() {
        guard enabled else {
            releaseOwnedPreference()
            status = "Off"
            return
        }

        guard !remote else {
            releaseOwnedPreference()
            status = "Remote output · sample-rate matching unavailable"
            return
        }

        guard let targetSampleRate else {
            releaseOwnedPreference()
            status = "Source sample rate unavailable · \(systemRateSummary)"
            return
        }
        guard Self.isUsableRate(targetSampleRate) else {
            releaseOwnedPreference()
            status = "Invalid source sample rate · \(systemRateSummary)"
            return
        }

        let outputPorts = audioSession.outputPortTypes
        guard outputPorts.count == 1,
              let outputPort = outputPorts.first,
              Self.compatibleWiredPorts.contains(outputPort) else {
            releaseOwnedPreference()
            status = "No compatible wired output · \(systemRateSummary)"
            return
        }

        let needsRequest = lastRequestedSampleRate.map {
            !Self.ratesMatch($0, targetSampleRate)
        } ?? true
            || lastRequestedOutputPorts != outputPorts

        if needsRequest {
            let previous = Self.isUsableRate(audioSession.preferredSampleRate)
                ? audioSession.preferredSampleRate
                : nil
            do {
                try audioSession.setPreferredSampleRate(targetSampleRate)
                if ownedPreference == nil {
                    ownedPreference = OwnedPreference(previous: previous, requested: targetSampleRate)
                } else {
                    ownedPreference?.requested = targetSampleRate
                }
                lastRequestedSampleRate = targetSampleRate
                lastRequestedOutputPorts = outputPorts
            } catch {
                lastRequestedSampleRate = nil
                lastRequestedOutputPorts = nil
                releaseOwnedPreference()
                status = "Fallback · using system output \(systemRateSummary)"
                return
            }
        }

        let requested = formatRate(targetSampleRate)
        guard Self.isUsableRate(audioSession.sampleRate) else {
            status = "Requested \(requested) · output rate unavailable"
            return
        }

        let actual = formatRate(audioSession.sampleRate)
        if Self.ratesMatch(audioSession.sampleRate, targetSampleRate) {
            status = "Requested \(requested) · output \(actual)"
        } else {
            status = "Requested \(requested) · output \(actual) (system conversion may apply)"
        }
    }

    private func releaseOwnedPreference() {
        guard let ownedPreference else { return }
        self.ownedPreference = nil

        // Never overwrite a newer preference made by another owner of the
        // shared session. A zero preferred rate means that there was no
        // previous preference; iOS has no documented clear-preference API.
        guard Self.isUsableRate(audioSession.preferredSampleRate),
              Self.ratesMatch(audioSession.preferredSampleRate, ownedPreference.requested),
              let previous = ownedPreference.previous,
              !Self.ratesMatch(previous, ownedPreference.requested) else { return }
        try? audioSession.setPreferredSampleRate(previous)
    }

    private var systemRateSummary: String {
        guard Self.isUsableRate(audioSession.sampleRate) else {
            return "system output rate unavailable"
        }
        return "system output \(formatRate(audioSession.sampleRate))"
    }

    private static func isUsableRate(_ sampleRate: Double) -> Bool {
        sampleRate.isFinite && sampleRate > 0
    }

    private static func ratesMatch(_ lhs: Double, _ rhs: Double) -> Bool {
        abs(lhs - rhs) <= 1
    }

    private func formatRate(_ sampleRate: Double) -> String {
        "\((sampleRate / 1_000).formatted(.number.precision(.fractionLength(0...2)))) kHz"
    }
}
