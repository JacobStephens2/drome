//
//  KeychainSessionStore.swift
//  Drome
//
//  The ONLY place bearer/refresh tokens live at rest (docs/PHASE2.md "Auth").
//  Stored as one `kSecClassGenericPassword` item, this-device-only (never
//  synced to iCloud, never in a backup restored to another device). Tokens are
//  NEVER written to UserDefaults or logged. The display label, which can be an
//  email address, is stored in the same item.
//

import Foundation
import Security

/// Loads/saves/clears the session in the Keychain. All operations are
/// synchronous and cheap; failures are non-fatal (a missing item just reads as
/// "signed out").
final class KeychainSessionStore: SessionStore {

    /// Distinct service so the item can't collide with anything else the app
    /// might store; a single fixed account key means one session at a time.
    private let service: String
    private let account = "session"
    private var pendingClearKey: String { "\(service).pendingClear" }

    init(service: String = "day.drome.app.session") {
        self.service = service
    }

    /// Persists the session, replacing any existing one. Accessible after first
    /// unlock (so a background sync can read it) but NEVER off-device.
    func save(_ tokens: SessionTokens) throws {
        let data = try JSONEncoder().encode(StoredSession(tokens))
        let values: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        // Preserve the prior item if a replacement fails to save.
        var status = SecItemUpdate(baseQuery as CFDictionary, values as CFDictionary)
        if status == errSecItemNotFound {
            let attributes = baseQuery.merging(values) { _, value in value }
            status = SecItemAdd(attributes as CFDictionary, nil)
        }
        guard status == errSecSuccess else {
            throw KeychainError.unexpectedStatus(status)
        }
        UserDefaults.standard.removeObject(forKey: pendingClearKey)
    }

    /// The stored session, or nil when signed out (or on any read failure —
    /// a corrupt/unreadable item is treated as no session, never a crash).
    func load() -> SessionTokens? {
        if UserDefaults.standard.bool(forKey: pendingClearKey) {
            clear()
            return nil
        }
        var query = baseQuery
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess,
              let data = item as? Data,
              let stored = try? JSONDecoder().decode(StoredSession.self, from: data)
        else { return nil }
        return stored.tokens
    }

    /// Removes the session (sign out / delete account). Idempotent.
    func clear() {
        // Remember the sign-out if the Keychain is temporarily unavailable.
        // The flag has no credentials or account metadata. Restore will retry
        // the removal without returning the old item.
        UserDefaults.standard.set(true, forKey: pendingClearKey)
        let status = SecItemDelete(baseQuery as CFDictionary)
        if status == errSecSuccess || status == errSecItemNotFound {
            UserDefaults.standard.removeObject(forKey: pendingClearKey)
        }
    }

    private var baseQuery: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }
}

enum KeychainError: Error {
    case unexpectedStatus(OSStatus)
}

/// On-disk shape (Codable so the item is a self-describing blob, versioned for
/// forward compatibility).
private struct StoredSession: Codable {
    var version: Int
    var accountId: Int64
    var accessToken: String
    var refreshToken: String
    /// Optional so a v1 item written before the label lived here still decodes
    /// (Codable reads a missing optional as nil).
    var label: String?

    init(_ tokens: SessionTokens) {
        version = 2
        accountId = tokens.accountId
        accessToken = tokens.accessToken
        refreshToken = tokens.refreshToken
        label = tokens.label
    }

    var tokens: SessionTokens {
        SessionTokens(
            accountId: accountId,
            accessToken: accessToken,
            refreshToken: refreshToken,
            label: label
        )
    }
}
