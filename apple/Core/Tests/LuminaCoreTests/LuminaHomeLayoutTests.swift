import Foundation
import XCTest
@testable import LuminaCore

@MainActor
final class LuminaHomeLayoutTests: XCTestCase {
    override func setUp() {
        super.setUp()
        HomeLayoutProtocol.handler = nil
        HomeLayoutProtocol.responseDelay = 0
        HomeLayoutProtocol.onStart = nil
    }

    func testHomeFeedLoadsAllShelfKindsAndExplicitSourceHandoffs() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [HomeLayoutProtocol.self]
        let rows = HomeShelfID.allCases.map { id -> [String: Any] in
            ["id": id.rawValue, "shelf_id": id.rawValue, "title": id == .becauseYouWatched ? "Because you watched Example" : id.title, "shape": "still", "items": [],
             "external_items": [["id": "source", "title": "Example video", "subtitle": "Example channel",
                                 "url": "https://www.youtube.com/watch?v=example", "artwork_url": "https://i.ytimg.com/vi/example/default.jpg"]]]
        }
        let payload = try JSONSerialization.data(withJSONObject: [
            "rows": rows,
            "completed_shelf_ids": ["continue", "next_up", "new_in_library"],
        ])
        HomeLayoutProtocol.handler = { request in
            XCTAssertEqual(request.url?.path, "/Lumina/Home/rows")
            XCTAssertEqual(URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems,
                           [URLQueryItem(name: "include_external", value: "true")])
            XCTAssertNotNil(request.value(forHTTPHeaderField: "Authorization"))
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (response, payload)
        }
        let feed = LuminaHomeFeed(session: LuminaSession(serverURL: URL(string: "https://lumina.example")!, accessToken: "member-token", userID: "member", username: "Member", serverName: "Lumina", deviceID: "home-feed-device"), client: LuminaClient(configuration: configuration), includesExternalSources: true)
        await feed.load()
        XCTAssertNil(feed.errorMessage)
        XCTAssertTrue(feed.hasLoaded)
        XCTAssertEqual(feed.rows.map(\.shelfID), HomeShelfID.allCases)
        let recommendations = try XCTUnwrap(feed.rows.first { $0.shelfID == .becauseYouWatched })
        XCTAssertEqual(recommendations.displayTitle, "More for you")
        XCTAssertEqual(recommendations.title, "Because you watched Example")
        XCTAssertTrue(feed.rows.allSatisfy(\.hasItems))
        XCTAssertEqual(feed.rows.first?.externalItems?.first?.sourceURL?.host, "www.youtube.com")
        XCTAssertEqual(feed.completedShelfIDs, [.continueWatching, .nextUp, .newInLibrary])
    }

    func testHomeRefinementUsesLoadedCategoryGenreAndWatchlistFactsWithoutMutatingRows() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [HomeLayoutProtocol.self]
        let payload: [String: Any] = ["rows": [
            [
                "id": "watchlist", "shelf_id": "watchlist", "title": "Your watchlist", "shape": "still",
                "items": [["Id": "episode-1", "Name": "Episode", "Type": "Episode", "SeriesId": "show-1", "LuminaCategory": "shows", "Genres": ["Drama"]]],
                "external_items": [["id": "saved-source", "title": "Saved source", "subtitle": "", "url": "https://example.com/watch"]],
            ],
            [
                "id": "recommended", "shelf_id": "recommended", "title": "Recommended", "shape": "poster",
                "items": [
                    ["Id": "movie-1", "Name": "Movie", "Type": "Movie", "LuminaCategory": "movies", "Genres": ["drama"],
                     "LuminaReco": ["list_id": "1234567890abcdef", "key": "11111111-1111-1111-1111-111111111111",
                                     "position": 2, "slot": "exploit", "reason_code": "like_anchor", "reason": "Shared subject"]],
                    ["Id": "show-1", "Name": "Show", "Type": "Series", "LuminaCategory": "shows", "Genres": ["Drama"]],
                    ["Id": "anime-1", "Name": "Anime", "Type": "Series", "LuminaCategory": "anime", "Genres": ["Fantasy"]],
                ],
            ],
        ]]
        let data = try JSONSerialization.data(withJSONObject: payload)
        HomeLayoutProtocol.handler = { @Sendable request in
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (response, data)
        }
        let feed = LuminaHomeFeed(
            session: LuminaSession(serverURL: URL(string: "https://lumina.example")!, accessToken: "member-token", userID: "member", username: "Member", serverName: "Lumina", deviceID: "home-refinement-device"),
            client: LuminaClient(configuration: configuration)
        )
        await feed.load()
        XCTAssertNil(feed.completedShelfIDs, "Older servers omit completion facts and retain compatibility fallback.")
        XCTAssertEqual(feed.rows.last?.items.first?.luminaReco?.reason, "Shared subject")
        XCTAssertEqual(feed.rows.last?.items.first?.luminaReco?.position, 2)
        let heroes = try JSONDecoder().decode([MediaItem].self, from: JSONSerialization.data(withJSONObject: [
            ["Id": "show-1", "Name": "Show", "Type": "Series"],
            ["Id": "movie-1", "Name": "Movie", "Type": "Movie"],
            ["Id": "anime-1", "Name": "Anime", "Type": "Series"],
        ]))

        let watchlist = feed.refined(HomeRefinement(category: .watchlist), heroItems: [heroes[1]])
        XCTAssertEqual(watchlist.rows.map(\.id), ["watchlist", "recommended"])
        XCTAssertEqual(watchlist.rows[1].items.map(\.id), ["show-1"])
        XCTAssertEqual(watchlist.items.map(\.id), ["episode-1"], "Watchlist heroes must preserve saved entries without duplicating their related series cards.")
        XCTAssertEqual(watchlist.rows[0].externalItems?.map(\.id), ["saved-source"])

        let movies = feed.refined(HomeRefinement(category: .movies, genre: "Drama"), heroItems: heroes)
        XCTAssertEqual(movies.rows.map(\.id), ["recommended"])
        XCTAssertEqual(movies.rows[0].items.map(\.id), ["movie-1"])
        XCTAssertEqual(movies.items.map(\.id), ["movie-1"])
        XCTAssertNil(movies.rows[0].externalItems)

        let anime = feed.refined(HomeRefinement(category: .anime), heroItems: heroes)
        XCTAssertEqual(anime.rows.map(\.id), ["recommended"])
        XCTAssertEqual(anime.rows[0].items.map(\.id), ["anime-1"])
        XCTAssertEqual(anime.items.map(\.id), ["anime-1"])
        XCTAssertEqual(feed.availableGenres, ["Drama", "Fantasy"])
        XCTAssertEqual(feed.rows.flatMap(\.items).map(\.id), ["episode-1", "movie-1", "show-1", "anime-1"])
    }

    func testAuthenticatedLoadSaveResetAndFailuresRetainTheCurrentLayout() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [HomeLayoutProtocol.self]
        let layout = LuminaHomeLayout(
            session: LuminaSession(
                serverURL: URL(string: "https://lumina.example")!, accessToken: "member-token", userID: "member",
                username: "Member", serverName: "Lumina", deviceID: "home-layout-device"
            ),
            client: LuminaClient(configuration: configuration)
        )
        let recorder = HomeLayoutRequestRecorder()
        let replies = HomeLayoutReplies()
        HomeLayoutProtocol.handler = { request in
            let body = recorder.record(request)
            return replies.response(for: request, body: body)
        }

        XCTAssertEqual(HomeShelfID.allCases.count, 14)
        XCTAssertEqual(Array(HomeShelfID.allCases.prefix(3)), [.continueWatching, .nextUp, .live])
        XCTAssertEqual(HomeShelfID.becauseYouWatched.title, "More for you")
        XCTAssertFalse(layout.hasLoaded)
        XCTAssertTrue(layout.shelves.allSatisfy(\.visible))

        await layout.load()
        XCTAssertTrue(layout.hasLoaded)
        XCTAssertNil(layout.errorMessage)
        XCTAssertEqual(Array(layout.shelves.prefix(2)), [
            HomeShelfPreference(id: .newAnime, visible: false),
            HomeShelfPreference(id: .continueWatching, visible: true),
        ])
        XCTAssertEqual(layout.shelves.count, HomeShelfID.allCases.count)

        let custom = [
            HomeShelfPreference(id: .watchlist, visible: false),
            HomeShelfPreference(id: .recentMusic, visible: true),
        ]
        let didSaveCustom = await layout.save(custom)
        XCTAssertTrue(didSaveCustom)
        XCTAssertEqual(Array(layout.shelves.prefix(2)), custom)
        XCTAssertEqual(layout.shelves.count, HomeShelfID.allCases.count)
        XCTAssertTrue(layout.hasLoaded)

        let didReset = await layout.save(nil)
        XCTAssertTrue(didReset)
        XCTAssertEqual(layout.shelves.map(\.id), HomeShelfID.allCases)
        XCTAssertTrue(layout.shelves.allSatisfy(\.visible))

        let beforeFailure = layout.shelves
        await layout.load()
        XCTAssertEqual(layout.shelves, beforeFailure)
        XCTAssertTrue(layout.hasLoaded)
        XCTAssertNotNil(layout.errorMessage)

        let didSaveAfterFailure = await layout.save(custom)
        XCTAssertFalse(didSaveAfterFailure)
        XCTAssertEqual(layout.shelves, beforeFailure)
        XCTAssertNotNil(layout.errorMessage)

        let requests = recorder.requests
        XCTAssertEqual(requests.map { $0.request.httpMethod }, ["GET", "PUT", "PUT", "GET", "PUT"])
        for recorded in requests {
            XCTAssertEqual(recorded.request.url?.path, "/Lumina/Home/layout")
            XCTAssertTrue(recorded.request.value(forHTTPHeaderField: "Authorization")?.contains("Token=\"member-token\"") == true)
            XCTAssertFalse(recorded.request.url?.query?.lowercased().contains("token") == true)
        }
        XCTAssertEqual(try shelves(in: requests[1].body), custom)
        XCTAssertNil(try shelves(in: requests[2].body))
        let resetBody = try XCTUnwrap(requests[2].body)
        let resetObject = try XCTUnwrap(try JSONSerialization.jsonObject(with: resetBody) as? [String: Any])
        XCTAssertTrue(resetObject["shelves"] is NSNull)
    }

    func testHomeFeedRetainsLoadedRowsDuringRefreshAndClearsForAnotherMember() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [HomeLayoutProtocol.self]
        let replies = HomeFeedRefreshReplies()
        HomeLayoutProtocol.handler = { request in
            let response = replies.response(for: request)
            return response
        }
        let session = LuminaSession(
            serverURL: URL(string: "https://lumina.example")!, accessToken: "member-token", userID: "member-one",
            username: "Member one", serverName: "Lumina", deviceID: "home-refresh-device"
        )
        let feed = LuminaHomeFeed(session: session, client: LuminaClient(configuration: configuration), includesExternalSources: true)

        await feed.load()
        let displayedRows = feed.rows
        XCTAssertTrue(feed.hasLoaded)
        XCTAssertTrue(feed.lastLoadSucceeded)
        XCTAssertEqual(displayedRows.map(\.id), ["continue"])

        await feed.load()
        XCTAssertTrue(feed.hasLoaded)
        XCTAssertEqual(feed.rows.map(\.id), displayedRows.map(\.id))
        XCTAssertFalse(feed.lastLoadSucceeded, "A retained snapshot is renderable but cannot prove this refresh completed its shelves.")
        XCTAssertNil(feed.errorMessage, "One failed refresh must not add a warning over an already loaded Home.")

        feed.configure(session: LuminaSession(
            serverURL: session.serverURL, accessToken: session.accessToken, userID: "member-two",
            username: "Member two", serverName: session.serverName, deviceID: session.deviceID
        ))
        XCTAssertFalse(feed.hasLoaded)
        XCTAssertFalse(feed.lastLoadSucceeded)
        XCTAssertTrue(feed.rows.isEmpty)
        XCTAssertNil(feed.errorMessage)
    }

    func testCancelledRefreshRetainsHomeAndSubsequentRefreshWorks() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [HomeLayoutProtocol.self]
        let session = LuminaSession(
            serverURL: URL(string: "https://lumina.example")!, accessToken: "member-token", userID: "member",
            username: "Member", serverName: "Lumina", deviceID: "home-cancellation-device"
        )
        let layout = LuminaHomeLayout(session: session, client: LuminaClient(configuration: configuration))
        let feed = LuminaHomeFeed(session: session, client: LuminaClient(configuration: configuration))
        HomeLayoutProtocol.handler = { request in
            let body: [String: Any] = switch request.url?.path {
            case "/Lumina/Home/layout": ["shelves": [["id": "continue", "visible": false]]]
            case "/Lumina/Home/rows": ["rows": [[
                "id": "continue", "shelf_id": "continue", "title": "Continue watching", "shape": "poster", "items": []
            ]]]
            default: ["detail": "not_found"]
            }
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil,
                                           headerFields: ["Content-Type": "application/json"])!
            return (response, try JSONSerialization.data(withJSONObject: body))
        }

        await layout.load()
        await feed.load()
        let displayedShelves = layout.shelves
        let displayedRows = feed.rows

        let refreshStarted = expectation(description: "Home refresh requests start")
        refreshStarted.expectedFulfillmentCount = 2
        HomeLayoutProtocol.onStart = { request in
            if ["/Lumina/Home/layout", "/Lumina/Home/rows"].contains(request.url?.path) {
                refreshStarted.fulfill()
            }
        }
        HomeLayoutProtocol.responseDelay = 0.2
        let pendingLayout = Task { await layout.load() }
        let pendingFeed = Task { await feed.load() }
        await fulfillment(of: [refreshStarted], timeout: 10)
        pendingLayout.cancel()
        pendingFeed.cancel()
        await pendingLayout.value
        await pendingFeed.value
        try await Task.sleep(for: .milliseconds(250))

        XCTAssertEqual(layout.shelves, displayedShelves)
        XCTAssertEqual(feed.rows.map(\.id), displayedRows.map(\.id))
        XCTAssertTrue(layout.hasLoaded)
        XCTAssertTrue(feed.hasLoaded)
        XCTAssertNil(layout.errorMessage)
        XCTAssertNil(feed.errorMessage)

        HomeLayoutProtocol.onStart = nil
        HomeLayoutProtocol.responseDelay = 0
        await layout.load()
        await feed.load()
        XCTAssertEqual(layout.shelves, displayedShelves)
        XCTAssertEqual(feed.rows.map(\.id), displayedRows.map(\.id))
        XCTAssertNil(layout.errorMessage)
        XCTAssertNil(feed.errorMessage)
    }

    func testHomeBlipsStayQuietAfterSuccessWhileInitialAndActionableFailuresRemainVisible() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [HomeLayoutProtocol.self]
        let session = LuminaSession(serverURL: URL(string: "https://lumina.example")!, accessToken: "token",
                                    userID: "member", username: "Member", serverName: "Lumina", deviceID: "home-device")
        let feed = LuminaHomeFeed(session: session, client: LuminaClient(configuration: configuration))
        let data = try JSONSerialization.data(withJSONObject: ["rows": [[
            "id": "recent", "shelf_id": "new_in_library", "title": "New in your library", "shape": "poster",
            "items": [["Id": "movie", "Name": "Example film", "Type": "Movie"]]
        ]]])
        func respond(_ status: Int, body: Data? = nil) {
            HomeLayoutProtocol.handler = { request in
                (HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!, body ?? data)
            }
        }
        HomeLayoutProtocol.handler = { _ in throw URLError(.cancelled) }
        await feed.load()
        XCTAssertNil(feed.errorMessage)
        XCTAssertFalse(feed.hasLoaded)

        respond(503)
        await feed.load()
        XCTAssertFalse(feed.hasLoaded)
        XCTAssertNotNil(feed.errorMessage, "A first load without content needs a retry path.")

        respond(200)
        await feed.load()
        XCTAssertNil(feed.errorMessage)
        XCTAssertEqual(feed.rows.first?.items.first?.id, "movie")
        for code in [URLError.Code.timedOut, .networkConnectionLost, .notConnectedToInternet, .cancelled] {
            HomeLayoutProtocol.handler = { _ in throw URLError(code) }
            await feed.load()
            XCTAssertNil(feed.errorMessage, "A refresh blip should not alarm the member: \(code)")
            XCTAssertEqual(feed.rows.first?.items.first?.id, "movie")
        }
        for status in [408, 429, 500, 503] {
            respond(status)
            await feed.load()
            XCTAssertNil(feed.errorMessage)
            XCTAssertTrue(feed.hasLoaded)
        }
        for status in [401, 403, 404] {
            respond(status)
            await feed.load()
            XCTAssertNotNil(feed.errorMessage, "A permanent or authorization failure must remain actionable.")
            if status == 401 || status == 403 {
                XCTAssertTrue(feed.rows.isEmpty, "Do not retain Home content after authorization is rejected.")
                HomeLayoutProtocol.handler = { _ in throw URLError(.timedOut) }
                await feed.load()
                XCTAssertNotNil(feed.errorMessage, "A later timeout must not conceal an unresolved sign-in failure.")
            }
        }
        HomeLayoutProtocol.handler = { _ in throw URLError(.serverCertificateUntrusted) }
        await feed.load()
        XCTAssertNotNil(feed.errorMessage, "A trust failure must not be hidden as a refresh blip.")
        respond(200, body: Data("invalid".utf8))
        await feed.load()
        XCTAssertNotNil(feed.errorMessage, "Malformed server data is not a network blip.")
        respond(200)
        await feed.load()
        XCTAssertNil(feed.errorMessage)

        feed.configure(session: nil)
        feed.configure(session: session)
        HomeLayoutProtocol.handler = { _ in throw URLError(.cannotConnectToHost) }
        await feed.load()
        XCTAssertNotNil(feed.errorMessage)
        XCTAssertTrue(feed.rows.isEmpty)
    }

    func testOverlappingHomeLoadsCoalesceToOneRequestPerEndpoint() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [HomeLayoutProtocol.self]
        let recorder = HomeLayoutRequestRecorder()
        HomeLayoutProtocol.responseDelay = 0.05
        HomeLayoutProtocol.handler = { request in
            _ = recorder.record(request)
            let payload: [String: Any]
            switch request.url?.path {
            case "/Lumina/Home/layout":
                payload = ["shelves": []]
            case "/Lumina/Home/rows":
                payload = ["rows": []]
            default:
                payload = ["detail": "not_found"]
            }
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: request.url?.path == "/Lumina/Home/layout" || request.url?.path == "/Lumina/Home/rows" ? 200 : 404,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, try JSONSerialization.data(withJSONObject: payload))
        }
        let session = LuminaSession(
            serverURL: URL(string: "https://lumina.example")!, accessToken: "member-token", userID: "member",
            username: "Member", serverName: "Lumina", deviceID: "home-overlap-device"
        )
        let layout = LuminaHomeLayout(session: session, client: LuminaClient(configuration: configuration))
        let feed = LuminaHomeFeed(session: session, client: LuminaClient(configuration: configuration), includesExternalSources: true)

        async let firstLayout: Void = layout.load()
        async let secondLayout: Void = layout.load()
        async let firstFeed: Void = feed.load()
        async let secondFeed: Void = feed.load()
        _ = await (firstLayout, secondLayout, firstFeed, secondFeed)

        let paths = recorder.requests.compactMap { $0.request.url?.path }
        XCTAssertEqual(paths.filter { $0 == "/Lumina/Home/layout" }.count, 1)
        XCTAssertEqual(paths.filter { $0 == "/Lumina/Home/rows" }.count, 1)
        XCTAssertTrue(layout.hasLoaded)
        XCTAssertTrue(feed.hasLoaded)
    }

    func testRecommendationEventsHideUndoAndMemberSwitchUseNativeSession() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [HomeLayoutProtocol.self]
        let recorder = HomeLayoutRequestRecorder()
        let card: [String: Any] = ["Id": "movie-1", "Name": "Movie", "Type": "Movie",
            "LuminaReco": ["list_id": "1234567890abcdef", "key": "11111111-1111-1111-1111-111111111111",
                           "position": 0, "slot": "exploit", "reason_code": "like_anchor", "reason": "Shared subject"]]
        HomeLayoutProtocol.handler = { request in
            _ = recorder.record(request)
            let path = request.url!.path
            let status = path == "/Lumina/Home/reco/events" || request.httpMethod == "DELETE" ? 204 : 200
            let object: [String: Any] = path == "/Lumina/Home/rows"
                ? ["rows": [["id": "recommended", "shelf_id": "recommended", "title": "Recommended", "shape": "poster", "items": [card]]]]
                : ["id": "suppression-1"]
            return (HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!,
                    status == 204 ? Data() : try JSONSerialization.data(withJSONObject: object))
        }
        let session = LuminaSession(serverURL: URL(string: "https://lumina.example")!, accessToken: "member-token",
                                    userID: "member-one", username: "Member one", serverName: "Lumina", deviceID: "device")
        let feed = LuminaHomeFeed(session: session, client: LuminaClient(configuration: configuration))
        await feed.load()
        let item = try XCTUnwrap(feed.rows.first?.items.first)
        let recommendation = try XCTUnwrap(item.luminaReco)
        await feed.record("impression", recommendation: recommendation)
        await feed.record("impression", recommendation: recommendation)
        await feed.record("open", recommendation: recommendation)
        let eventRequests = recorder.requests.filter { $0.request.url?.path == "/Lumina/Home/reco/events" }
        XCTAssertEqual(eventRequests.count, 2)
        XCTAssertTrue(eventRequests.allSatisfy { $0.request.value(forHTTPHeaderField: "Authorization")?.contains("member-token") == true })
        let pendingLoadStarted = expectation(description: "A refresh begins before the title is hidden")
        HomeLayoutProtocol.onStart = { request in
            if request.url?.path == "/Lumina/Home/rows" { pendingLoadStarted.fulfill() }
        }
        HomeLayoutProtocol.responseDelay = 0.8
        let pendingLoad = Task { await feed.load() }
        await fulfillment(of: [pendingLoadStarted], timeout: 10)
        HomeLayoutProtocol.responseDelay = 0
        let hideResult = await feed.hide(item)
        let hidden = try XCTUnwrap(hideResult)
        XCTAssertTrue(feed.isLoading, "The earlier Home response must still be pending after feedback")
        XCTAssertTrue(feed.rows.isEmpty)
        await pendingLoad.value
        XCTAssertTrue(feed.rows.isEmpty, "An in-flight Home response cannot restore a suppressed title")
        HomeLayoutProtocol.onStart = nil
        await feed.undoHide(hidden)
        XCTAssertEqual(feed.rows.first?.items.first?.id, "movie-1")
        feed.configure(session: LuminaSession(serverURL: session.serverURL, accessToken: "second-token",
                                             userID: "member-two", username: "Member two", serverName: "Lumina", deviceID: "device"))
        let before = recorder.requests.count
        await feed.undoHide(hidden)
        XCTAssertEqual(recorder.requests.count, before)
        XCTAssertTrue(feed.rows.isEmpty)
    }
}

private final class HomeFeedRefreshReplies: @unchecked Sendable {
    private let lock = NSLock()
    private var attempts = 0

    func response(for request: URLRequest) -> (HTTPURLResponse, Data) {
        let attempt = lock.withLock {
            attempts += 1
            return attempts
        }
        let status = attempt == 1 ? 200 : 503
        let payload: [String: Any] = status == 200
            ? ["rows": [[
                "id": "continue", "shelf_id": "continue", "title": "Continue watching",
                "shape": "poster", "items": []
            ]]]
            : ["detail": "temporarily_unavailable"]
        let response = HTTPURLResponse(
            url: request.url!, statusCode: status, httpVersion: nil,
            headerFields: ["Content-Type": "application/json"]
        )!
        return (response, try! JSONSerialization.data(withJSONObject: payload))
    }
}

private final class HomeLayoutProtocol: URLProtocol {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?
    nonisolated(unsafe) static var responseDelay: TimeInterval = 0
    nonisolated(unsafe) static var onStart: ((URLRequest) -> Void)?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.onStart?(request)
        let complete = { [weak self] in
            guard let self else { return }
            do {
                guard let handler = Self.handler else { throw URLError(.badServerResponse) }
                let (response, data) = try handler(self.request)
                self.client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                self.client?.urlProtocol(self, didLoad: data)
                self.client?.urlProtocolDidFinishLoading(self)
            } catch {
                self.client?.urlProtocol(self, didFailWithError: error)
            }
        }
        if Self.responseDelay > 0 {
            DispatchQueue.global().asyncAfter(deadline: .now() + Self.responseDelay, execute: complete)
        } else {
            complete()
        }
    }

    override func stopLoading() {}
}

private final class HomeLayoutRequestRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var stored = [HomeLayoutRecordedRequest]()

    func record(_ request: URLRequest) -> Data? {
        let body = try? homeLayoutBody(request)
        lock.withLock { stored.append(HomeLayoutRecordedRequest(request: request, body: body)) }
        return body
    }

    var requests: [HomeLayoutRecordedRequest] { lock.withLock { stored } }
}

private struct HomeLayoutRecordedRequest {
    let request: URLRequest
    let body: Data?
}

private final class HomeLayoutReplies: @unchecked Sendable {
    private let lock = NSLock()
    private var getCount = 0
    private var putCount = 0

    func response(for request: URLRequest, body: Data?) -> (HTTPURLResponse, Data) {
        let status: Int
        var object: [String: Any]
        lock.lock()
        defer { lock.unlock() }
        switch request.httpMethod {
        case "GET":
            getCount += 1
            if getCount == 1 {
                status = 200
                object = ["shelves": [["id": "new_anime", "visible": false], ["id": "continue", "visible": true]]]
            } else {
                status = 503
                object = ["detail": "temporarily_unavailable"]
            }
        case "PUT":
            putCount += 1
            status = putCount <= 2 ? 200 : 500
            if let body,
               let payload = try? JSONSerialization.jsonObject(with: body),
               let requestLayout = payload as? [String: Any] {
                object = requestLayout
            } else {
                object = ["shelves": NSNull()]
            }
        default:
            status = 405
            object = ["detail": "method_not_allowed"]
        }
        let data = try! JSONSerialization.data(withJSONObject: object)
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        return (response, data)
    }
}

private func shelves(in data: Data?) throws -> [HomeShelfPreference]? {
    let data = try XCTUnwrap(data)
    return try JSONDecoder().decode(HomeLayoutPayload.self, from: data).shelves
}

private func homeLayoutBody(_ request: URLRequest) throws -> Data? {
    if let body = request.httpBody { return body }
    guard let stream = request.httpBodyStream else { return nil }
    stream.open()
    defer { stream.close() }
    var data = Data()
    let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: 4_096)
    defer { buffer.deallocate() }
    while stream.hasBytesAvailable {
        let count = stream.read(buffer, maxLength: 4_096)
        guard count >= 0 else { throw stream.streamError ?? URLError(.badServerResponse) }
        if count == 0 { break }
        data.append(buffer, count: count)
    }
    return data
}

private struct HomeLayoutPayload: Decodable {
    let shelves: [HomeShelfPreference]?
}
