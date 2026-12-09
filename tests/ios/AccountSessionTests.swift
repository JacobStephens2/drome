import Dispatch
import Foundation

private enum Failure: Error, Equatable {
    case unauthorized, offline, rateLimited, server, storage
}

@MainActor
private final class MemoryStore: SessionStore {
    var tokens: SessionTokens?
    var failWrites = false
    var saves: [SessionTokens] = []

    func load() -> SessionTokens? { tokens }

    func save(_ tokens: SessionTokens) throws {
        if failWrites { throw Failure.storage }
        self.tokens = tokens
        saves.append(tokens)
    }

    func clear() { tokens = nil }
}

@MainActor
private final class Checkpoint<Value> {
    private var values: [Value] = []
    private var waiter: CheckedContinuation<Value, Never>?

    func record(_ value: Value) {
        if let waiter {
            self.waiter = nil
            waiter.resume(returning: value)
        } else {
            values.append(value)
        }
    }

    func next() async -> Value {
        if !values.isEmpty { return values.removeFirst() }
        return await withCheckedContinuation { waiter = $0 }
    }
}

@MainActor
private final class ScriptedCall<Input, Output> {
    struct Call {
        let input: Input
        let reply: CheckedContinuation<Output, Error>
    }

    private let calls = Checkpoint<Call>()
    private(set) var inputs: [Input] = []

    func send(_ input: Input) async throws -> Output {
        inputs.append(input)
        return try await withCheckedThrowingContinuation { reply in
            calls.record(Call(input: input, reply: reply))
        }
    }

    func next() async -> Call { await calls.next() }
}

@MainActor
private struct Fixture {
    let initial = SessionTokens(accountId: 7, accessToken: "a1", refreshToken: "r1", label: "Example")
    let rotated = SessionTokens(accountId: 7, accessToken: "a2", refreshToken: "r2", label: nil)
    let later = SessionTokens(accountId: 7, accessToken: "a3", refreshToken: "r3", label: nil)
    let store = MemoryStore()
    let refresh = ScriptedCall<String, SessionTokens>()
    let session: AccountSession

    init() throws {
        session = AccountSession(store: store, refresh: refresh.send) { error in
            (error as? Failure) == .unauthorized
        }
        try session.install(initial)
    }

    func startRecovery(rejecting token: String = "a1") -> Task<String, Error> {
        let identity = session.identity
        return Task {
            try await session.request(in: identity) { accessToken in
                if accessToken == token { throw Failure.unauthorized }
                return accessToken
            }
        }
    }
}

private func expect(_ condition: Bool, _ message: String) {
    guard condition else { fatalError(message) }
}

private func failure<Value>(of task: Task<Value, Error>) async -> Error {
    switch await task.result {
    case .success: fatalError("expected the request to fail")
    case .failure(let error): return error
    }
}

@main
@MainActor
private enum AccountSessionTests {
    static func main() async throws {
        // Bound a hung checkpoint if a regression prevents an expected call.
        DispatchQueue.global().asyncAfter(deadline: .now() + 15) {
            fatalError("Timed out waiting for a scripted session call")
        }
        let tests: [(String, @MainActor () async throws -> Void)] = [
            ("shared rotation", sharesRotation),
            ("delayed 401 reuses a newer token", reusesNewerToken),
            ("failed rotation save preserves credentials for another caller", keepsRotationInMemory),
            ("transient errors preserve the session", preservesSessionOnTransientErrors),
            ("definitive rejection is tied to its credential revision", tiesRejectionToRevision),
            ("retry stops after one attempt", retriesOnce),
            ("rejection of a superseded retry token is transient", ignoresRejectionOfReplacedToken),
            ("mismatched refresh account is discarded", rejectsRefreshFromAnotherAccount),
            ("clearing or replacing during refresh discards the result", discardsOldRefresh),
            ("clearing or replacing during a request discards the result", discardsOldRequest),
            ("cancelling a refresh waiter preserves recovery for other callers", cancelsOnlyTheWaiter),
            ("restore, failed install, and clear", restoresAndInstalls),
        ]
        for (name, test) in tests {
            try await test()
            print("PASS \(name)")
        }
    }

    static func sharesRotation() async throws {
        let f = try Fixture()
        let identity = f.session.identity
        let secondRejected = Checkpoint<Void>()
        let first = f.startRecovery()
        let rotation = await f.refresh.next()
        expect(rotation.input == "r1", "first 401 must refresh the original token")

        let second = Task {
            try await f.session.request(in: identity) { token in
                if token == "a1" {
                    secondRejected.record(())
                    throw Failure.unauthorized
                }
                return token
            }
        }
        await secondRejected.next()
        expect(f.refresh.inputs == ["r1"], "both 401s must share one refresh")

        let unrelated = try await f.session.request(in: identity) { $0 }
        expect(unrelated == "a1", "a successful request must complete during the refresh")
        rotation.reply.resume(returning: f.rotated)

        let firstToken = try await first.value
        let secondToken = try await second.value
        expect(firstToken == "a2" && secondToken == "a2", "both callers must retry with the rotated token")
        expect(f.store.saves.count == 2, "rotation must be saved only once")
        expect(f.store.tokens?.label == "Example", "rotation must keep the stored display label")
        expect(f.session.account?.label == "Example", "rotation must keep the published display label")
    }

    static func reusesNewerToken() async throws {
        let f = try Fixture()
        let request = ScriptedCall<String, String>()
        let identity = f.session.identity
        let slow = Task { try await f.session.request(in: identity, request.send) }
        let initial = await request.next()
        expect(initial.input == "a1", "the slow request must begin before rotation")

        let fast = f.startRecovery()
        let rotation = await f.refresh.next()
        rotation.reply.resume(returning: f.rotated)
        _ = try await fast.value

        initial.reply.resume(throwing: Failure.unauthorized)
        let retry = await request.next()
        expect(retry.input == "a2", "a delayed 401 must reuse the newer token")
        retry.reply.resume(returning: "response")
        let value = try await slow.value
        expect(value == "response", "the caller must receive the retry result")
        expect(f.refresh.inputs == ["r1"], "a delayed 401 must not refresh again")
    }

    static func keepsRotationInMemory() async throws {
        let f = try Fixture()
        f.store.failWrites = true
        let recovery = f.startRecovery()
        let rotation = await f.refresh.next()
        rotation.reply.resume(returning: f.rotated)
        let recovered = try await recovery.value
        expect(recovered == "a2", "the retry must use the rotation despite the save error")
        expect(f.store.tokens == f.initial, "the failed save must leave the old item in this adapter")

        let otherCaller = try await f.session.request(in: f.session.identity) { $0 }
        expect(otherCaller == "a2", "a separate caller must use the in-memory credentials")
        expect(f.session.account?.label == "Example", "the in-memory label must survive the save error")

        let next = f.startRecovery(rejecting: "a2")
        let nextRotation = await f.refresh.next()
        expect(nextRotation.input == "r2", "subsequent recovery must also use the new refresh token")
        nextRotation.reply.resume(returning: f.later)
        _ = try await next.value
    }

    static func preservesSessionOnTransientErrors() async throws {
        let f = try Fixture()
        let identity = f.session.identity
        for expected in [Failure.offline, .rateLimited, .server, .storage] {
            let request = Task {
                try await f.session.request(in: identity) { _ in throw expected }
            }
            let requestError = await failure(of: request)
            expect(requestError as? Failure == expected, "an ordinary request failure must propagate")

            let recovery = f.startRecovery()
            let rotation = await f.refresh.next()
            rotation.reply.resume(throwing: expected)
            let refreshError = await failure(of: recovery)
            expect(refreshError as? Failure == expected, "a transient refresh failure must propagate")
            let token = try await f.session.request(in: identity) { $0 }
            expect(token == "a1" && f.store.tokens == f.initial, "transient failures must preserve credentials")
        }
    }

    static func tiesRejectionToRevision() async throws {
        let f = try Fixture()
        let rejected = f.startRecovery()
        let refresh = await f.refresh.next()
        refresh.reply.resume(throwing: Failure.unauthorized)
        let error = await failure(of: rejected)
        guard case AccountSession.RequestError.rejected(let rejection, let underlying) = error else {
            fatalError("a rejected refresh must return a definitive rejection")
        }
        expect(underlying as? Failure == .unauthorized, "callers must retain the original failure for display")
        expect(f.session.isCurrent(rejection), "the rejection must identify the still-current revision")
        expect(f.session.account?.id == 7, "sign-out is a caller decision")

        let recovered = f.startRecovery()
        let nextRefresh = await f.refresh.next()
        nextRefresh.reply.resume(returning: f.rotated)
        _ = try await recovered.value
        expect(!f.session.isCurrent(rejection), "the old rejection must not clear newly rotated credentials")
    }

    static func retriesOnce() async throws {
        let f = try Fixture()
        let request = ScriptedCall<String, String>()
        let identity = f.session.identity
        let pending = Task { try await f.session.request(in: identity, request.send) }
        let initial = await request.next()
        initial.reply.resume(throwing: Failure.unauthorized)
        let rotation = await f.refresh.next()
        rotation.reply.resume(returning: f.rotated)
        let retry = await request.next()
        retry.reply.resume(throwing: Failure.unauthorized)

        let error = await failure(of: pending)
        guard case AccountSession.RequestError.rejected(let rejection, _) = error else {
            fatalError("a rejected retry with the current token must be definitive")
        }
        expect(f.session.isCurrent(rejection), "the rejected retry used the current token")
        expect(request.inputs == ["a1", "a2"], "a request must retry at most once")
        expect(f.refresh.inputs == ["r1"], "a rejected retry must not refresh again")
    }

    static func ignoresRejectionOfReplacedToken() async throws {
        let f = try Fixture()
        let request = ScriptedCall<String, String>()
        let identity = f.session.identity
        let pending = Task { try await f.session.request(in: identity, request.send) }
        let initial = await request.next()
        initial.reply.resume(throwing: Failure.unauthorized)
        let firstRefresh = await f.refresh.next()
        firstRefresh.reply.resume(returning: f.rotated)
        let retry = await request.next()

        let otherCaller = f.startRecovery(rejecting: "a2")
        let secondRefresh = await f.refresh.next()
        secondRefresh.reply.resume(returning: f.later)
        _ = try await otherCaller.value

        retry.reply.resume(throwing: Failure.unauthorized)
        let error = await failure(of: pending)
        expect(error as? Failure == .unauthorized, "a stale retry's rejection must not be definitive")
        expect(request.inputs == ["a1", "a2"], "a stale retry must not start a third attempt")
        expect(f.store.tokens?.accessToken == "a3", "credentials from the other caller must remain installed")
    }

    static func rejectsRefreshFromAnotherAccount() async throws {
        let f = try Fixture()
        let pending = f.startRecovery()
        let rotation = await f.refresh.next()
        var wrongAccount = f.rotated
        wrongAccount.accountId = 9
        rotation.reply.resume(returning: wrongAccount)

        let error = await failure(of: pending)
        guard case AccountSession.RequestError.unexpectedAccount = error else {
            fatalError("a refresh for a different account must be rejected")
        }
        expect(f.store.saves == [f.initial], "a mismatched account's tokens must never be stored")
        let token = try await f.session.request(in: f.session.identity) { $0 }
        expect(token == "a1" && f.session.account?.id == 7, "the original account must stay installed")
    }

    static func discardsOldRefresh() async throws {
        for replace in [false, true] {
            let f = try Fixture()
            let oldIdentity = f.session.identity
            let pending = f.startRecovery()
            let oldRefresh = await f.refresh.next()
            if replace {
                try f.session.install(f.later)
            } else {
                f.session.clear()
            }
            expect(f.session.identity != oldIdentity, "the session identity must change")

            // This adapter deliberately finishes despite the refresh task's cancellation.
            oldRefresh.reply.resume(returning: f.rotated)
            let error = await failure(of: pending)
            guard case AccountSession.RequestError.superseded = error else {
                fatalError("the old refresh must stop without a retry")
            }
            expect(f.store.tokens == (replace ? f.later : nil), "an old refresh must never overwrite the store")
            expect(f.store.saves == (replace ? [f.initial, f.later] : [f.initial]), "the old rotation must not save")
        }
    }

    static func discardsOldRequest() async throws {
        for replace in [false, true] {
            let f = try Fixture()
            let request = ScriptedCall<String, String>()
            let oldIdentity = f.session.identity
            let pending = Task { try await f.session.request(in: oldIdentity, request.send) }
            let initial = await request.next()
            if replace {
                try f.session.install(f.later)
                initial.reply.resume(throwing: Failure.unauthorized)
            } else {
                f.session.clear()
                initial.reply.resume(returning: "old response")
            }
            let error = await failure(of: pending)
            guard case AccountSession.RequestError.superseded = error else {
                fatalError("an old response or 401 must be discarded")
            }
            expect(request.inputs == ["a1"], "the old request must not retry in another session")
            expect(f.refresh.inputs.isEmpty, "the old request must not refresh credentials")
        }
    }

    static func cancelsOnlyTheWaiter() async throws {
        let f = try Fixture()
        let identity = f.session.identity
        let cancelled = f.startRecovery()
        let rotation = await f.refresh.next()
        let activeRejected = Checkpoint<Void>()
        let active = Task {
            try await f.session.request(in: identity) { token in
                if token == "a1" {
                    activeRejected.record(())
                    throw Failure.unauthorized
                }
                return token
            }
        }
        await activeRejected.next()
        cancelled.cancel()
        rotation.reply.resume(returning: f.rotated)

        let error = await failure(of: cancelled)
        expect(error is CancellationError, "a cancelled waiter must stop before retrying")
        let token = try await active.value
        expect(token == "a2", "the refresh must still serve other callers")
        expect(f.refresh.inputs == ["r1"], "the other caller must not need its own refresh")
    }

    static func restoresAndInstalls() async throws {
        let f = try Fixture()
        let restored = AccountSession(store: f.store, refresh: f.refresh.send) { _ in false }
        let signedOutIdentity = restored.identity
        restored.restore()
        expect(restored.identity != signedOutIdentity, "restoring credentials starts a session")
        expect(restored.account?.id == 7 && restored.account?.label == "Example", "restore keeps account metadata")
        let restoredIdentity = restored.identity
        f.store.failWrites = true
        do {
            try restored.install(f.later)
            fatalError("the failed installation must propagate the save error")
        } catch Failure.storage {}
        let token = try await restored.request(in: restoredIdentity) { $0 }
        expect(token == "a1", "a failed install must retain the prior session")

        restored.clear()
        expect(restored.account == nil && f.store.tokens == nil, "clear removes both memory and persisted state")
        do {
            _ = try await restored.request(in: restored.identity) { _ in "unexpected request" }
            fatalError("a signed-out request must report no session")
        } catch AccountSession.RequestError.noSession {}
    }
}
