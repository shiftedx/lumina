import Foundation

extension LuminaStore {
    public func prepareChromecast(itemID: String, positionSeconds: Double, audioIndex: Int? = nil,
                                  subtitle: String? = nil) async throws -> ChromecastTicket {
        guard !isOffline, let active = session else { throw LuminaError.notSignedIn }
        let ticket = try await client.prepareChromecast(origin: active.serverURL, token: active.accessToken,
                                                        deviceID: active.deviceID, itemID: itemID,
                                                        positionSeconds: positionSeconds, audioIndex: audioIndex,
                                                        subtitle: subtitle)
        guard isCurrent(active) else {
            try? await client.revokeChromecast(origin: active.serverURL, token: active.accessToken,
                                                deviceID: active.deviceID, ticketID: ticket.ticketID)
            throw LuminaError.notSignedIn
        }
        issuedChromecastTicketIDs.insert(ticket.ticketID)
        return ticket
    }

    public func renewChromecast(ticketID: UUID) async throws {
        guard !isOffline, let active = session else { throw LuminaError.notSignedIn }
        try await client.renewChromecast(origin: active.serverURL, token: active.accessToken,
                                         deviceID: active.deviceID, ticketID: ticketID)
        guard isCurrent(active) else { throw LuminaError.notSignedIn }
    }

    public func revokeChromecast(ticketID: UUID) async throws {
        guard !isOffline, let active = session else { throw LuminaError.notSignedIn }
        try await client.revokeChromecast(origin: active.serverURL, token: active.accessToken,
                                          deviceID: active.deviceID, ticketID: ticketID)
        guard isCurrent(active) else { throw LuminaError.notSignedIn }
        issuedChromecastTicketIDs.remove(ticketID)
    }

    /// Mints a short-lived receiver capability for an AAC-compatible music track.
    public func prepareMusicReceiver(itemIDs: [String], currentIndex: Int,
                                     positionSeconds: Double) async throws -> MusicReceiverTicket {
        guard !isOffline, let active = session else { throw LuminaError.notSignedIn }
        let ticket = try await client.prepareMusicReceiver(origin: active.serverURL, token: active.accessToken,
                                                           deviceID: active.deviceID, itemIDs: itemIDs, currentIndex: currentIndex,
                                                           positionSeconds: positionSeconds)
        guard isCurrent(active) else {
            try? await client.revokeMusicReceiver(origin: active.serverURL, token: active.accessToken,
                                                   deviceID: active.deviceID, ticketID: ticket.ticket.ticketID)
            throw LuminaError.notSignedIn
        }
        issuedMusicReceiverTicketIDs.insert(ticket.ticket.ticketID)
        return ticket
    }

    public func renewMusicReceiver(ticketID: UUID) async throws {
        guard !isOffline, let active = session else { throw LuminaError.notSignedIn }
        try await client.renewMusicReceiver(origin: active.serverURL, token: active.accessToken,
                                            deviceID: active.deviceID, ticketID: ticketID)
        guard isCurrent(active) else { throw LuminaError.notSignedIn }
    }

    public func revokeMusicReceiver(ticketID: UUID) async throws {
        guard !isOffline, let active = session else { throw LuminaError.notSignedIn }
        try await client.revokeMusicReceiver(origin: active.serverURL, token: active.accessToken,
                                             deviceID: active.deviceID, ticketID: ticketID)
        guard isCurrent(active) else { throw LuminaError.notSignedIn }
        issuedMusicReceiverTicketIDs.remove(ticketID)
    }
}
