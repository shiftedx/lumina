import XCTest
@testable import LuminaCore

final class VideoPlaybackGestureStateTests: XCTestCase {
    private let range = VideoSeekRange(0, 180)!

    func testTVScrubStartsOnlyForDeliberateHorizontalMotion() {
        for x in [-24.0, 24.0] {
            XCTAssertTrue(TVVideoScrub.accepts(horizontal: x, vertical: -8))
            XCTAssertFalse(TVVideoScrub.accepts(horizontal: x, vertical: 22))
            XCTAssertFalse(TVVideoScrub.accepts(horizontal: x, vertical: -48))
        }
        XCTAssertFalse(TVVideoScrub.accepts(horizontal: 3, vertical: 0))
        XCTAssertFalse(TVVideoScrub.accepts(horizontal: .infinity, vertical: 0))
        XCTAssertFalse(TVVideoScrub.accepts(horizontal: 20, vertical: .nan))
    }

    func testTVScrubAcceleratesAndReversesAroundFixedOrigin() throws {
        let scrub = try XCTUnwrap(TVVideoScrub(origin: 90, ranges: [range]))
        XCTAssertEqual(scrub.target(horizontal: 25, width: 100), 101.25)
        XCTAssertEqual(scrub.target(horizontal: 50, width: 100), 135)
        XCTAssertEqual(scrub.target(horizontal: 0, width: 100), scrub.origin)
        XCTAssertEqual(scrub.target(horizontal: -100, width: 200), 45)
    }

    func testTVScrubScalesToShortClipsAndCapsLongSwipes() throws {
        let short = try XCTUnwrap(TVVideoScrub(origin: 8, ranges: [VideoSeekRange(10, 18)!]))
        XCTAssertEqual(short.origin, 10)
        XCTAssertEqual(short.target(horizontal: 50, width: 100), 12)
        XCTAssertEqual(short.target(horizontal: 150, width: 100), 18)
        XCTAssertEqual(short.target(horizontal: -50, width: 100), 10)
        let long = try XCTUnwrap(TVVideoScrub(origin: 3600, ranges: [VideoSeekRange(0, 7200)!]))
        XCTAssertEqual(long.target(horizontal: 200, width: 100), 3900)
        XCTAssertEqual(long.target(horizontal: -200, width: 100), 3300)
    }

    func testTVScrubProjectsGapMidpointInPanDirection() throws {
        let ranges = [VideoSeekRange(40, 60)!, VideoSeekRange(0, 20)!]
        let forward = try XCTUnwrap(TVVideoScrub(origin: 15, ranges: ranges))
        let backward = try XCTUnwrap(TVVideoScrub(origin: 45, ranges: ranges))
        XCTAssertEqual(forward.target(horizontal: 50, width: 100), 40)
        XCTAssertEqual(backward.target(horizontal: -50, width: 100), 20)
    }

    func testTVScrubRejectsUnavailablePlaybackAndInvalidGeometry() throws {
        XCTAssertNil(TVVideoScrub(origin: .nan, ranges: [range]))
        XCTAssertNil(TVVideoScrub(origin: 0, ranges: []))
        XCTAssertNil(TVVideoScrub(origin: 5, ranges: [VideoSeekRange(5, 5)!]))
        let scrub = try XCTUnwrap(TVVideoScrub(origin: 30, ranges: [range]))
        XCTAssertNil(scrub.target(horizontal: .nan, width: 100))
        for width in [0, -1, Double.infinity, .nan] {
            XCTAssertNil(scrub.target(horizontal: 20, width: width))
        }
    }

    func testSeekAuthorityImmediatelySupersedesRelativeTargetsFromOptimisticTime() {
        var authority = VideoSeekAuthority()
        let first = try! XCTUnwrap(authority.request(target: 70, ranges: [range], direction: .forward))
        XCTAssertEqual(authority.optimisticTarget, 70)
        let middle = try! XCTUnwrap(authority.request(target: 80, ranges: [range], direction: .forward))
        let latest = try! XCTUnwrap(authority.request(target: 90, ranges: [range], direction: .forward))
        XCTAssertEqual(authority.complete(first, actualTime: 70), .ignored)
        XCTAssertEqual(authority.complete(middle, actualTime: 80), .ignored)
        XCTAssertNil(authority.revalidatedSubmission(first, ranges: [range], direction: .forward))
        XCTAssertNil(authority.request(target: .nan, ranges: [range], direction: .forward))
        XCTAssertEqual(latest.target, 90)
        XCTAssertEqual(authority.optimisticTarget, 90)
        XCTAssertEqual(authority.complete(latest, actualTime: 90), .settled(90))
        XCTAssertNil(authority.optimisticTarget)
    }

    func testSeekAuthorityIgnoresCompletionFromReplacedItem() {
        var authority = VideoSeekAuthority()
        let stale = try! XCTUnwrap(authority.request(target: 40, ranges: [range], direction: .forward))
        authority.invalidate()
        let fresh = try! XCTUnwrap(authority.request(target: 120, ranges: [range], direction: .forward))

        XCTAssertEqual(authority.complete(stale, actualTime: 40), .ignored)
        XCTAssertEqual(authority.optimisticTarget, 120)
        XCTAssertEqual(authority.complete(fresh, actualTime: 120), .settled(120))
    }

    func testRevalidationClampsLatestDVRTargetAndIgnoresPreRevalidatedCompletion() {
        var authority = VideoSeekAuthority()
        let first = try! XCTUnwrap(authority.request(target: 40, ranges: [VideoSeekRange(0, 100)!], direction: .forward))
        let latest = try! XCTUnwrap(authority.request(target: 90, ranges: [VideoSeekRange(0, 100)!], direction: .forward))
        XCTAssertEqual(authority.complete(first, actualTime: 40), .ignored)

        let revalidated = try! XCTUnwrap(authority.revalidatedSubmission(
            latest, ranges: [VideoSeekRange(50, 80)!], direction: .backward
        ))
        XCTAssertEqual(revalidated.operationID, latest.operationID)
        XCTAssertEqual(revalidated.generation, latest.generation)
        XCTAssertEqual(revalidated.revision, latest.revision)
        XCTAssertEqual(revalidated.target, 80)
        XCTAssertEqual(authority.optimisticTarget, 80)

        XCTAssertEqual(authority.complete(latest, actualTime: 40), .ignored)
        XCTAssertEqual(authority.optimisticTarget, 80)
        XCTAssertEqual(authority.complete(revalidated, actualTime: 80), .settled(80))
    }

    func testRevalidationWithoutCurrentRangesInvalidatesObsoleteWork() {
        var authority = VideoSeekAuthority()
        let submission = try! XCTUnwrap(authority.request(target: 40, ranges: [range], direction: .forward))

        XCTAssertNil(authority.revalidatedSubmission(submission, ranges: [], direction: .forward))
        XCTAssertNil(authority.optimisticTarget)
        XCTAssertEqual(authority.complete(submission, actualTime: 40), .ignored)
        XCTAssertNotNil(authority.request(target: 70, ranges: [range], direction: .forward))
    }

    func testProjectionClampsGapsAndUsesDirectionForDistanceTie() {
        let lower = VideoSeekRange(0, 20)!
        let upper = VideoSeekRange(40, 60)!
        XCTAssertEqual(VideoSeekAuthority.project(-5, into: [lower, upper], direction: .backward), 0)
        XCTAssertEqual(VideoSeekAuthority.project(80, into: [lower, upper], direction: .forward), 60)
        XCTAssertEqual(VideoSeekAuthority.project(30, into: [lower, upper], direction: .backward), 20)
        XCTAssertEqual(VideoSeekAuthority.project(30, into: [lower, upper], direction: .forward), 40)
    }

    func testTemporaryRateLeaseNeverProducesRateForPausedIntentAndNormalRateWins() {
        var lease = VideoTemporaryRateLease(preferredRate: 1.25)
        let token = try! XCTUnwrap(lease.begin(isEligible: true))
        XCTAssertEqual(lease.effectiveRate, 2)
        XCTAssertNil(lease.rateToApply(isPlaybackAllowed: false))

        lease.setPreferredRate(1.5)
        XCTAssertEqual(lease.effectiveRate, 1.5)
        XCTAssertFalse(lease.end(token), "A normal rate change must revoke the old temporary token")
        XCTAssertEqual(lease.rateToApply(isPlaybackAllowed: true), 1.5)
    }
}
