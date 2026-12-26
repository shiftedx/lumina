#if os(tvOS)
import Foundation
import XCTest

extension NativeProofJourney {
    func journeyTVBackRestoresLibraryHubFocus() throws {
        var completed = false
        defer { if !completed { captureScreenshot(succeeded: false) } }
        let fixture = try loadFixture()
        try launchAndResetSession()
        try signIn(using: fixture)
        let library = element("libraryNavigationButton")
        try activate(library)
        // The converted title sorts first in the disposable A–Z catalog.
        let movie = element("libraryItem-\(fixture.convertedItemID)")
        try waitForExistence(movie, timeout: 25, named: "Video title before nested Back")
        XCTAssertTrue(waitUntil(timeout: 8) { library.hasFocus || movie.hasFocus },
                      "Opening Library must focus Library or the first title.")
        if library.hasFocus { XCUIRemote.shared.press(.down) }
        XCTAssertTrue(waitUntil(timeout: 8) { movie.hasFocus }, "The wall must start on the first title.")
        var rows = [movie.identifier]
        for _ in 0..<2 {
            XCUIRemote.shared.press(.down)
            guard waitUntil(timeout: 8, condition: {
                guard let id = self.focusedElement()?.identifier else { return false }
                return id.hasPrefix("libraryItem-") && !rows.contains(id)
            }) else { throw ProofFailure.ui("Down must focus a new poster in the next row.") }
            rows.append(try XCTUnwrap(focusedElement()?.identifier))
        }
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(waitUntil(timeout: 8) { library.hasFocus }, "Back from the wall must focus Library.")
        XCUIRemote.shared.press(.down)
        XCTAssertTrue(waitUntil(timeout: 8) { self.focusedElement()?.identifier == rows.last }, "Down must return to the same title.")
        try backToTVHome(from: "Library")
        try activate(library)
        XCTAssertTrue(waitUntil(timeout: 25) { self.focusedElement()?.identifier == rows.last },
                      "Opening Library again must return to the last title.")
        for row in rows.dropLast().reversed() {
            XCUIRemote.shared.press(.up)
            XCTAssertTrue(waitUntil(timeout: 8) { self.focusedElement()?.identifier == row },
                          "Up must move one row and keep the column.")
        }
        XCUIRemote.shared.press(.up)
        XCTAssertTrue(waitUntil(timeout: 8) { self.tvHeaderHasFocus }, "Up from the first row must enter the header.")

        try activate(movie)
        try waitForExistence(element("detailScreen"), timeout: 15, named: "Video title detail")
        try activate(element("titleActionsMenu"))
        let favorite = element("videoFavoriteButton")
        try waitForExistence(favorite, timeout: 10, named: "More menu")
        XCUIRemote.shared.press(.menu)
        // Nothing has the focus while a native menu closes.
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(disappears(element("detailScreen"), timeout: 15), "The next Back must close the page.")
        XCTAssertEqual(application!.state, .runningForeground, "Back must not leave the app because nothing has the focus.")
        XCTAssertTrue(waitUntil(timeout: 10) { movie.hasFocus }, "Back from the page must return to its title.")
        completed = true
    }

    func journeyRemoteReachesCommonPlacesWithinBudget() async throws {
        var completed = false
        defer { captureScreenshot(succeeded: completed) }
        let fixture = try loadFixture()
        let origin = try localOrigin(from: fixture.serverURL)
        let session = makeTestAPISession(origin: origin)
        defer { session.invalidateAndCancel() }
        let api = ProofAPI(origin: origin, session: session)
        let identity = try await api.authenticate(username: fixture.username, password: fixture.password)
        try await api.seedProgress(identity: identity, itemID: fixture.directItemID, seconds: 12)
        try launchAndResetSession()
        try signIn(using: fixture)

        let app = try XCTUnwrap(application)
        let remote = XCUIRemote.shared
        let home = element("homeNavigationButton")
        let library = element("libraryNavigationButton")
        let resume = element("resumeItem-\(fixture.directItemID)")
        let play = element("playButton")
        let player = element("playbackScreen")

        func press(_ button: XCUIRemote.Button, expecting name: @autoclosure () -> String, _ matches: @escaping () -> Bool) throws {
            remote.press(button)
            guard waitUntil(timeout: 15, condition: matches), app.state == .runningForeground else {
                throw ProofFailure.ui("After \(button) expected \(name()), got \(focusedElement()?.identifier ?? "no focus").")
            }
        }
        func move(_ button: XCUIRemote.Button, to target: XCUIElement) throws {
            try press(button, expecting: target.description) { target.exists && target.hasFocus }
        }
        func containsFocus(_ container: XCUIElement) -> Bool {
            container.exists && (container.hasFocus || container.descendants(matching: .any)
                .matching(NSPredicate(format: "hasFocus == true")).firstMatch.exists)
        }
        func startVideo(from seconds: Double) throws {
            let time = element("playbackTime")
            remote.press(.select)
            // Sample the first positive position before waiting for AVKit focus.
            try waitForExistence(time, timeout: 15, named: "Playback time")
            let start = try waitForPlaybackValue(time, timeout: 10) { $0 > 0 }
            XCTAssertEqual(start, seconds, accuracy: 4, "Playback must begin at the expected position.")
            guard waitUntil(timeout: 15, condition: { containsFocus(player) }), app.state == .runningForeground else {
                throw ProofFailure.ui("After Select expected focus in the player, got \(focusedElement()?.identifier ?? "no focus").")
            }
            // Let AVKit hide the transport so Back closes playback in one press.
            _ = try waitForPlaybackValue(time, timeout: 25) { $0 >= start + 8 }
            try move(.menu, to: play)
        }

        try waitForExistence(resume, timeout: 30, named: "first Continue Watching movie")
        XCTAssertTrue(waitUntil(timeout: 10) { home.hasFocus })
        try move(.down, to: element("featuredPlayButton"))
        try move(.down, to: resume)
        try move(.select, to: play)
        try move(.select, to: element("resumePlaybackChoice").buttons["Resume"])
        try startVideo(from: 12)
        try move(.menu, to: resume)
        try move(.menu, to: home)

        try move(.right, to: library)
        let wall = element("libraryScreen")
        try press(.select, expecting: "Library or a movie") {
            self.hasVisibleFrame(wall) && (library.hasFocus || self.focusedElement()?.identifier.hasPrefix("libraryItem-") == true)
        }
        let posters = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'libraryItem-'"))
        try waitForExistence(posters.firstMatch, timeout: 25, named: "first movie")
        let first = element(posters.firstMatch.identifier)
        if library.hasFocus { try move(.down, to: first) }
        XCTAssertTrue(first.hasFocus, "Opening Library must enter the first movie or stay on Library.")

        // The fixture sorts three movies before the numbered films. The tvOS wall has six columns.
        func nextRow(_ row: Int) throws -> XCUIElement {
            let title = String(format: "ZZ Performance Catalogue Film %03d", (row - 1) * 6 - 2)
            let previous = try XCTUnwrap(focusedElement())
            try press(.down, expecting: title) {
                guard let next = self.focusedElement() else { return false }
                return next.identifier.hasPrefix("libraryItem-") && next.label.contains(title)
                    && abs(next.frame.midX - previous.frame.midX) < 10
            }
            return element(try XCTUnwrap(focusedElement()?.identifier))
        }
        let second = try nextRow(2)
        _ = try nextRow(3)
        try move(.up, to: second)
        try move(.up, to: first)
        try press(.up, expecting: "the header after three Ups") {
            guard let focus = self.focusedElement() else { return false }
            return abs(focus.frame.midY - home.frame.midY) < 10
        }
        try move(.down, to: first)
        // Row eleven starts at item 61, past the initial 50-item request.
        for row in 2...10 { _ = try nextRow(row) }
        let deep = try nextRow(11)
        try move(.select, to: play)
        try startVideo(from: 0)
        try move(.menu, to: deep)
        try move(.menu, to: library)
        try move(.down, to: deep)

        try move(.menu, to: library)
        try move(.right, to: element("requestsButton"))
        try move(.right, to: element("homeSearchButton"))
        let field = element("homeSearchField")
        try move(.select, to: field)
        try press(.select, expecting: "keyboard focus") {
            containsFocus(app.keyboards.firstMatch)
        }
        app.typeText(fixture.audioSecondTrackTitle + "\n")
        try move(.menu, to: field)
        let result = element("homeSearchResult-\(fixture.audioSecondTrackID)")
        try waitForExistence(result, timeout: 20, named: "second track search result")
        let track = element("musicItem-\(fixture.audioSecondTrackID)")
        try move(.down, to: result)
        try move(.select, to: track)
        try move(.menu, to: result)
        XCTAssertEqual(field.value as? String, fixture.audioSecondTrackTitle)

        // The selected track is the last row of this two-track album.
        try move(.select, to: track)
        let bar = element("nowPlayingBar")
        try press(.select, expecting: "playing track still focused") {
            bar.exists && bar.label.contains(fixture.audioSecondTrackTitle) && track.hasFocus
        }
        try move(.down, to: bar)
        try press(.menu, expecting: "focus back on the music page") {
            containsFocus(self.element("detailScreen")) && track.exists
        }
        completed = true
    }
}
#endif
