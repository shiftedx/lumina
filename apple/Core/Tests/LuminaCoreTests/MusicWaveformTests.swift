import Foundation
import XCTest
@testable import LuminaCore

@MainActor
final class MusicWaveformTests: XCTestCase {
    override func setUp() {
        super.setUp()
        WaveformURLProtocol.handler = nil
    }

    func testWaveformUsesMemberEndpointAndCachesPresentAndAbsentResults() async throws {
        let requests = WaveformRequests()
        let library = library()
        library.configure(session: session())
        let peaks = Data((0..<MusicWaveform.peakCount).map(UInt8.init)).base64EncodedString()
        WaveformURLProtocol.handler = { transport in
            requests.append(transport.request)
            switch transport.request.url?.path {
            case "/Lumina/Music/tracks/waveform-track/waveform":
                transport.respond(["version": 1, "peaks": peaks])
            case "/Lumina/Music/tracks/missing-waveform/waveform":
                transport.respond(status: 204)
            default:
                transport.respond(status: 404)
            }
        }

        let waveform = try await library.waveform(for: item(id: "waveform-track"))
        XCTAssertEqual(waveform?.peaks.count, MusicWaveform.peakCount)
        XCTAssertEqual(waveform?.peaks.first, 0)
        XCTAssertEqual(waveform?.peaks.last, 255)
        let cached = try await library.waveform(for: item(id: "waveform-track"))
        XCTAssertEqual(cached, waveform)
        let missing = try await library.waveform(for: item(id: "missing-waveform"))
        XCTAssertNil(missing)
        let cachedMissing = try await library.waveform(for: item(id: "missing-waveform"))
        XCTAssertNil(cachedMissing)

        XCTAssertEqual(requests.all.map { $0.url?.path }, [
            "/Lumina/Music/tracks/waveform-track/waveform",
            "/Lumina/Music/tracks/missing-waveform/waveform",
        ])
        XCTAssertTrue(requests.all.allSatisfy {
            $0.value(forHTTPHeaderField: "Authorization")?.contains("Token=\"waveform-token\"") == true
        })
    }

    func testWaveformRejectsAResponseThatIsNotTheFixedPeakContract() async throws {
        let library = library()
        library.configure(session: session())
        WaveformURLProtocol.handler = { $0.respond(["version": 1, "peaks": Data(repeating: 8, count: 255).base64EncodedString()]) }

        do {
            _ = try await library.waveform(for: item(id: "malformed-waveform"))
            XCTFail("A non-256-point waveform must not render")
        } catch is DecodingError {
            // A malformed optional enhancement cannot affect playback.
        }
    }

    func testWaveformCacheDoesNotCrossMemberChanges() async throws {
        let requests = WaveformRequests()
        let library = library()
        library.configure(session: session())
        WaveformURLProtocol.handler = { transport in
            requests.append(transport.request)
            let token = transport.request.value(forHTTPHeaderField: "Authorization") ?? ""
            let peak = token.contains("Token=\"other-waveform-token\"") ? 9 : 3
            transport.respond(["version": 1, "peaks": Data(repeating: UInt8(peak), count: MusicWaveform.peakCount).base64EncodedString()])
        }

        let item = item(id: "same-track")
        let first = try await library.waveform(for: item)
        XCTAssertEqual(first?.peaks.first, 3)
        library.configure(session: session(user: "other", token: "other-waveform-token"))
        let second = try await library.waveform(for: item)
        XCTAssertEqual(second?.peaks.first, 9)
        XCTAssertEqual(requests.all.count, 2)
    }

    private func library() -> LuminaMusicLibrary {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [WaveformURLProtocol.self]
        return LuminaMusicLibrary(client: LuminaClient(configuration: configuration),
                                  root: FileManager.default.temporaryDirectory.appending(path: UUID().uuidString))
    }

    private func session(user: String = "member", token: String = "waveform-token") -> LuminaSession {
        LuminaSession(serverURL: URL(string: "https://waveform.example.test")!, accessToken: token,
                      userID: user, username: user, serverName: "Lumina", deviceID: "waveform-device")
    }

    private func item(id: String) -> MediaItem {
        MediaItem(id: id, name: "Waveform track", type: "Audio", overview: nil, productionYear: nil,
                  seriesName: nil, seriesID: nil, seasonID: nil, collectionType: nil, indexNumber: nil,
                  parentIndexNumber: nil, runTimeTicks: nil, userData: nil, imageTags: nil, backdropImageTags: nil,
                  parentBackdropItemID: nil, parentBackdropImageTags: nil, album: nil, albumID: nil,
                  albumPrimaryImageTag: nil, artists: nil, albumArtist: nil, childCount: nil, container: nil)
    }
}

private final class WaveformRequests: @unchecked Sendable {
    private let lock = NSLock()
    private var values = [URLRequest]()
    func append(_ request: URLRequest) { lock.withLock { values.append(request) } }
    var all: [URLRequest] { lock.withLock { values } }
}

private final class WaveformURLProtocol: URLProtocol {
    nonisolated(unsafe) static var handler: ((WaveformURLProtocol) -> Void)?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() { Self.handler?(self) }
    override func stopLoading() {}

    func respond(_ value: Any = [:], status: Int = 200) {
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil,
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if status != 204 { client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: value)) }
        client?.urlProtocolDidFinishLoading(self)
    }
}
