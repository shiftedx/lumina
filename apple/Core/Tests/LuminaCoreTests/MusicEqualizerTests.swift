import AVFoundation
import XCTest
@testable import LuminaCore

@MainActor
final class MusicEqualizerTests: XCTestCase {
    func testDefaultSettingIsFlatTenBandAndBypassed() {
        let settings = MusicEqualizer()

        XCTAssertFalse(settings.isActive)
        XCTAssertEqual(settings.bands.count, MusicEqualizer.bandCount)
        XCTAssertEqual(settings.bands.map(\.frequency), MusicEqualizer.defaultBandFrequencies)
        XCTAssertTrue(settings.bands.allSatisfy { $0.gain == 0 && $0.q == 1 })
        XCTAssertEqual(settings.preamp, 0)
        XCTAssertEqual(settings.bass, 0)
        XCTAssertEqual(settings.presence, 0)

        let unit = AVAudioUnitEQ(numberOfBands: MusicEqualizer.bandCount)
        settings.apply(to: unit)
        XCTAssertTrue(unit.bypass)
        XCTAssertEqual(unit.bands.count, MusicEqualizer.bandCount)
        XCTAssertTrue(unit.bands.allSatisfy { $0.bypass })
    }

    func testApplyConfiguresParametricBandsToneOffsetsAndNegativePreamp() {
        var settings = MusicEqualizer()
        settings.isActive = true
        settings.preamp = -6
        settings.bass = 2
        settings.presence = 3
        settings.bands[0].frequency = 45
        settings.bands[0].gain = 4
        settings.bands[0].q = 1.4
        settings.bands[6].gain = 1

        let unit = AVAudioUnitEQ(numberOfBands: MusicEqualizer.bandCount)
        settings.apply(to: unit)

        XCTAssertFalse(unit.bypass)
        XCTAssertEqual(unit.globalGain, -6, accuracy: 0.001)
        XCTAssertEqual(unit.bands[0].filterType, .parametric)
        XCTAssertEqual(unit.bands[0].frequency, 45, accuracy: 0.001)
        XCTAssertEqual(unit.bands[0].gain, 6, accuracy: 0.001)
        XCTAssertEqual(unit.bands[0].bandwidth, 1.01, accuracy: 0.01)
        XCTAssertEqual(unit.bands[6].gain, 4, accuracy: 0.001)
        XCTAssertTrue(unit.bands[0...].allSatisfy { !$0.bypass })
    }

    func testProfilesAndEncodedPersistenceRestoreTheCurrentCurve() throws {
        var settings = MusicEqualizer()
        settings.isActive = true
        settings.preamp = -4
        settings.bands[7].gain = 5
        settings.bands[7].q = 2.2
        settings.bass = 1.5
        settings.presence = -1

        let profile = try XCTUnwrap(settings.saveProfile(named: "  Night headphones  "))
        XCTAssertEqual(profile.name, "Night headphones")
        XCTAssertEqual(settings.selectedProfileID, profile.id)

        settings.bands[7].gain = -8
        settings.preamp = 0
        XCTAssertTrue(settings.loadProfile(profile.id))
        XCTAssertEqual(settings.bands[7].gain, 5)
        XCTAssertEqual(settings.bands[7].q, 2.2)
        XCTAssertEqual(settings.preamp, -4)
        XCTAssertEqual(settings.bass, 1.5)
        XCTAssertEqual(settings.presence, -1)

        let restored = MusicEqualizer(encodedString: settings.encodedString)
        XCTAssertEqual(restored, settings)
        XCTAssertEqual(MusicEqualizer(data: settings.encodedString.data(using: .utf8)), settings)
    }

    func testInvalidPersistedValueFallsBackToFlatBypassedSetting() {
        XCTAssertEqual(MusicEqualizer(encodedString: "not-json"), MusicEqualizer())
        XCTAssertEqual(MusicEqualizer(data: Data("not-json".utf8)), MusicEqualizer())
    }

    func testOutOfRangeValuesAreClampedAndMismatchedUnitIsBypassed() {
        var settings = MusicEqualizer()
        settings.isActive = true
        settings.preamp = 4
        settings.bands[0].frequency = 1
        settings.bands[0].gain = 100
        settings.bands[0].q = 100

        XCTAssertEqual(settings.preamp, MusicEqualizer.preampRange.upperBound)
        XCTAssertEqual(settings.bands[0].frequency, MusicEqualizer.frequencyRange.lowerBound)
        XCTAssertEqual(settings.bands[0].gain, MusicEqualizer.gainRange.upperBound)
        XCTAssertEqual(settings.bands[0].q, MusicEqualizer.qRange.upperBound)

        let unit = AVAudioUnitEQ(numberOfBands: MusicEqualizer.bandCount - 1)
        settings.apply(to: unit)
        XCTAssertTrue(unit.bypass)
    }
}
