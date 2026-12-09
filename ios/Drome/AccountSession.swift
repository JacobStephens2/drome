import Foundation
import Observation

/// The display label can contain an email address. It lives with the tokens
/// in memory and in the this-device Keychain item.
struct SessionTokens: Equatable, Sendable {
    var accountId: Int64
    var accessToken: String
    var refreshToken: String
    var label: String?
}

@MainActor
protocol SessionStore {
    func load() -> SessionTokens?
    func save(_ tokens: SessionTokens) throws
    func clear()
}

@MainActor
@Observable
final class AccountSession {
    struct Identity: Hashable, Sendable {
        fileprivate let value = UUID()
    }

    struct Account {
        let id: Int64
        let label: String?
    }

    struct Rejection: Sendable {
        fileprivate let identity: Identity
        fileprivate let revision: UUID
    }

    enum RequestError: Error {
        case noSession
        case superseded
        case rejected(Rejection, underlying: Error)
        case unexpectedAccount
    }

    private let store: SessionStore
    private let refresh: @MainActor (String) async throws -> SessionTokens
    private let isUnauthorized: (Error) -> Bool

    private(set) var identity = Identity()
    private var credentials: SessionTokens?
    @ObservationIgnored private var revision = UUID()
    @ObservationIgnored private var refreshTask: Task<Void, Error>?

    var account: Account? {
        credentials.map { Account(id: $0.accountId, label: $0.label) }
    }

    init(
        store: SessionStore,
        refresh: @escaping @MainActor (String) async throws -> SessionTokens,
        isUnauthorized: @escaping (Error) -> Bool
    ) {
        self.store = store
        self.refresh = refresh
        self.isUnauthorized = isUnauthorized
    }

    func restore() {
        guard credentials == nil, let stored = store.load() else { return }
        replace(with: stored)
    }

    func install(_ tokens: SessionTokens) throws {
        try store.save(tokens)
        replace(with: tokens)
    }

    func clear() {
        store.clear()
        replace(with: nil)
    }

    func isCurrent(_ rejection: Rejection) -> Bool {
        identity == rejection.identity && revision == rejection.revision
    }

    /// Captured identities let a caller carry one session across follow-up work.
    /// A request gets at most one retry, regardless of how many rotations occur.
    func request<Value>(
        in expected: Identity,
        _ operation: @MainActor (String) async throws -> Value
    ) async throws -> Value {
        let initial = try currentCredentials(in: expected)
        let initialRevision = revision
        do {
            return try await attempt(in: expected, token: initial.accessToken, operation)
        } catch where isUnauthorized(error) {
            _ = try currentCredentials(in: expected)
            if revision == initialRevision {
                do {
                    try await rotation(in: expected, using: initial).value
                } catch {
                    _ = try currentCredentials(in: expected)
                    throw error
                }
            }
        }

        let retry = try currentCredentials(in: expected)
        let retryRevision = revision
        do {
            return try await attempt(in: expected, token: retry.accessToken, operation)
        } catch where isUnauthorized(error) && revision == retryRevision {
            throw RequestError.rejected(
                Rejection(identity: expected, revision: retryRevision), underlying: error
            )
        }
    }

    private func attempt<Value>(
        in expected: Identity,
        token: String,
        _ operation: @MainActor (String) async throws -> Value
    ) async throws -> Value {
        let result: Value
        do {
            result = try await operation(token)
        } catch {
            _ = try currentCredentials(in: expected)
            throw error
        }
        _ = try currentCredentials(in: expected)
        return result
    }

    private func rotation(in expected: Identity, using old: SessionTokens) -> Task<Void, Error> {
        if let refreshTask { return refreshTask }
        let task = Task {
            defer {
                if identity == expected { refreshTask = nil }
            }
            _ = try currentCredentials(in: expected)

            var rotated: SessionTokens
            do {
                rotated = try await refresh(old.refreshToken)
            } catch {
                _ = try currentCredentials(in: expected)
                if isUnauthorized(error) {
                    throw RequestError.rejected(
                        Rejection(identity: expected, revision: revision), underlying: error
                    )
                }
                throw error
            }

            _ = try currentCredentials(in: expected)
            guard rotated.accountId == old.accountId else { throw RequestError.unexpectedAccount }
            rotated.label = old.label
            // The server has already rotated the credentials. Every in-process
            // caller needs the new pair even if writing to the Keychain fails.
            try? store.save(rotated)
            credentials = rotated
            revision = UUID()
        }
        refreshTask = task
        return task
    }

    private func currentCredentials(in expected: Identity) throws -> SessionTokens {
        guard identity == expected else { throw RequestError.superseded }
        try Task.checkCancellation()
        guard let credentials else { throw RequestError.noSession }
        return credentials
    }

    private func replace(with tokens: SessionTokens?) {
        refreshTask?.cancel()
        refreshTask = nil
        identity = Identity()
        credentials = tokens
    }
}
