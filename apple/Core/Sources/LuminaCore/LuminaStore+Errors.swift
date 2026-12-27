import Foundation

extension LuminaStore {
    static func isAuthenticationFailure(_ error: Error) -> Bool {
        guard let failure = error as? LuminaError else { return false }
        return failure == .http(401) || failure == .http(403)
    }

    public static func isConnectionFailure(_ error: Error) -> Bool {
        let nsError = error as NSError
        guard nsError.domain == NSURLErrorDomain else { return false }
        switch URLError.Code(rawValue: nsError.code) {
        case .notConnectedToInternet, .networkConnectionLost, .cannotConnectToHost,
             .cannotFindHost, .dnsLookupFailed, .timedOut, .internationalRoamingOff,
             .dataNotAllowed, .callIsActive:
            return true
        default:
            return false
        }
    }

    static func message(for error: Error, signingIn: Bool) -> String {
        if let error = error as? LuminaError {
            switch error {
            case .http(404): return "The server returned HTTP 404 (not found). Check the server address and that Apps like Infuse is enabled in Lumina Settings."
            case .http(401): return signingIn ? "Sign-in failed. If this account uses two-factor authentication, use an app password from Lumina Settings → Connected apps." : "Your session expired. Sign in again."
            case .invalidOrigin: return "Enter a complete http:// or https:// server origin."
            case .unsafeURL: return "The server returned a URL outside the configured server origin."
            case .keychain: return "Secure credential storage is unavailable. Use a signed app build and try again."
            default: break
            }
        }
        return "Could not reach the Lumina server."
    }

    static func pairingMessage(for error: Error) -> String {
        if let error = error as? LuminaError, case .unsafeURL = error {
            return "This code belongs to a different server."
        }
        if error is URLError { return "Cannot reach this server. Check Wi-Fi or VPN." }
        return "That code is unavailable. Scan a new one."
    }
    func isCurrent(_ candidate: LuminaSession) -> Bool {
        session?.serverURL == candidate.serverURL && session?.accessToken == candidate.accessToken && session?.userID == candidate.userID
            && session?.deviceID == candidate.deviceID
    }
}
