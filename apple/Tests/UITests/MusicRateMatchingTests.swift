#if os(iOS)
import AVFoundation
import XCTest

@MainActor
final class MusicRateMatchingTests: XCTestCase {
    func testRequestsSourceRateForCompatibleWiredOutput() {
        let session = TestAudioSession(outputPorts: [.headphones], sampleRate: 44_100)
        let matcher = MusicRateMatching(audioSession: session, notificationCenter: NotificationCenter())

        matcher.update(enabled: true, sampleRate: 44_100, remote: false)

        XCTAssertEqual(session.requests, [44_100])
        XCTAssertTrue(matcher.status.contains("Requested"))
        XCTAssertTrue(matcher.status.contains("output"))
        matcher.stop()
    }

    func testRemoteAndNonWiredRoutesDoNotReceiveARequest() {
        let remoteSession = TestAudioSession(outputPorts: [.headphones], sampleRate: 48_000)
        let remoteMatcher = MusicRateMatching(audioSession: remoteSession, notificationCenter: NotificationCenter())
        remoteMatcher.update(enabled: true, sampleRate: 44_100, remote: true)

        XCTAssertTrue(remoteSession.requests.isEmpty)
        XCTAssertTrue(remoteMatcher.status.contains("Remote output"))
        remoteMatcher.stop()

        let localSession = TestAudioSession(outputPorts: [.builtInSpeaker], sampleRate: 48_000)
        let localMatcher = MusicRateMatching(audioSession: localSession, notificationCenter: NotificationCenter())
        localMatcher.update(enabled: true, sampleRate: 44_100, remote: false)

        XCTAssertTrue(localSession.requests.isEmpty)
        XCTAssertTrue(localMatcher.status.contains("No compatible wired output"))
        localMatcher.stop()
    }

    func testRouteChangesReevaluateTheRequest() async {
        let center = NotificationCenter()
        let session = TestAudioSession(outputPorts: [.headphones], sampleRate: 44_100)
        let matcher = MusicRateMatching(audioSession: session, notificationCenter: center)
        matcher.update(enabled: true, sampleRate: 44_100, remote: false)
        XCTAssertEqual(session.requests, [44_100])

        session.outputPortTypes = [.builtInSpeaker]
        center.post(name: AVAudioSession.routeChangeNotification, object: session)
        await settleRouteChange()
        XCTAssertEqual(session.requests, [44_100])
        XCTAssertTrue(matcher.status.contains("No compatible wired output"))

        session.outputPortTypes = [.usbAudio]
        center.post(name: AVAudioSession.routeChangeNotification, object: session)
        await settleRouteChange()
        XCTAssertEqual(session.requests, [44_100, 44_100])
        matcher.stop()
    }

    func testRejectedRequestReportsSystemRateFallback() {
        let session = TestAudioSession(outputPorts: [.usbAudio], sampleRate: 48_000)
        session.error = TestAudioSessionError.rejected
        let matcher = MusicRateMatching(audioSession: session, notificationCenter: NotificationCenter())

        matcher.update(enabled: true, sampleRate: 44_100, remote: false)

        XCTAssertEqual(session.requests, [44_100])
        XCTAssertTrue(matcher.status.contains("Fallback"))
        XCTAssertTrue(matcher.status.contains("48"))
        matcher.stop()
    }

    func testReportsActualRateWhenTheSystemDoesNotHonorTheRequest() {
        let session = TestAudioSession(outputPorts: [.headphones], sampleRate: 48_000)
        let matcher = MusicRateMatching(audioSession: session, notificationCenter: NotificationCenter())

        matcher.update(enabled: true, sampleRate: 44_100, remote: false)

        XCTAssertEqual(session.requests, [44_100])
        XCTAssertTrue(matcher.status.contains("system conversion may apply"))
        matcher.stop()
    }

    func testStopRestoresOnlyThePreferenceItStillOwns() {
        let session = TestAudioSession(outputPorts: [.headphones], sampleRate: 44_100, preferredSampleRate: 48_000)
        let matcher = MusicRateMatching(audioSession: session, notificationCenter: NotificationCenter())
        matcher.update(enabled: true, sampleRate: 44_100, remote: false)

        matcher.stop()

        XCTAssertEqual(session.requests, [44_100, 48_000])
        XCTAssertEqual(session.preferredSampleRate, 48_000)

        let changedSession = TestAudioSession(outputPorts: [.headphones], sampleRate: 44_100, preferredSampleRate: 48_000)
        let changedMatcher = MusicRateMatching(audioSession: changedSession, notificationCenter: NotificationCenter())
        changedMatcher.update(enabled: true, sampleRate: 44_100, remote: false)
        changedSession.preferredSampleRate = 96_000
        changedMatcher.stop()

        XCTAssertEqual(changedSession.requests, [44_100])
        XCTAssertEqual(changedSession.preferredSampleRate, 96_000)
    }

    private func settleRouteChange() async {
        for _ in 0..<4 {
            await Task.yield()
        }
    }
}

@MainActor
private final class TestAudioSession: MusicRateMatchingAudioSession {
    var outputPortTypes: [AVAudioSession.Port]
    var sampleRate: Double
    var preferredSampleRate: Double
    var requests: [Double] = []
    var error: Error?

    init(outputPorts: [AVAudioSession.Port], sampleRate: Double, preferredSampleRate: Double = 0) {
        self.outputPortTypes = outputPorts
        self.sampleRate = sampleRate
        self.preferredSampleRate = preferredSampleRate
    }

    func setPreferredSampleRate(_ sampleRate: Double) throws {
        requests.append(sampleRate)
        if let error { throw error }
        preferredSampleRate = sampleRate
    }
}

private enum TestAudioSessionError: Error {
    case rejected
}
#endif
