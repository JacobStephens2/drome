//
//  SyncEngine.swift
//  Drome
//
//  Drives the HTTP exchange between the shared store's prepare and apply calls
//  (docs/PHASE2.md). A reset during the request invalidates the response and
//  schedules a fresh round-trip. AccountSession handles token recovery.
//
//  Scheduling is opportunistic: a debounced trigger after logs and on
//  foreground, serialized so two round-trips can never overlap, and never
//  blocking the UI.
//

import Foundation
import Observation

/// What the account/sync surface shows (docs/PHASE2.md: quiet, honest).
enum SyncStatus: Equatable, Sendable {
    case idle
    case syncing
    case error(String)
}

@MainActor
@Observable
final class SyncEngine {

    // MARK: Observable status (read by AccountView)

    private(set) var status: SyncStatus = .idle
    private(set) var lastSyncedAt: Date?
    /// This phone's active challenge was archived in favour of the account's
    /// existing one. Surfaced as an honest banner; the user can dismiss it.
    var pendingConflict = false

    // MARK: Collaborators

    private let client: DromeCoreClient
    private let api: DromeAPI
    private let session: AccountSession
    private let sessionIdentity: AccountSession.Identity
    /// The sync watermark context — the account id string. Push/pull cursors
    /// are keyed by it, so switching accounts never crosses cursors.
    private let context: String
    private weak var appModel: AppModel?

    // MARK: Scheduling state (all main-actor, so no locks needed)

    private var isRunning = false
    private var queued = false
    private var debounceTask: Task<Void, Never>?
    /// Set once the engine is torn down (sign-out / delete). A dead engine
    /// starts no new work, so a lingering in-flight round-trip can never push
    /// this account's watermark under a newly signed-in account's token.
    private var dead = false

    /// Cap on events pushed per round-trip; steady state is far under this.
    private let pushBatchLimit: UInt32 = 500
    private let debounceNanos: UInt64 = 400_000_000 // 0.4s

    init?(
        client: DromeCoreClient,
        api: DromeAPI,
        session: AccountSession,
        appModel: AppModel
    ) {
        guard let account = session.account else { return nil }
        self.client = client
        self.api = api
        self.session = session
        self.sessionIdentity = session.identity
        self.context = String(account.id)
        self.appModel = appModel
    }

    // MARK: - Triggers

    /// Debounced opportunistic trigger (after a log/revoke/backfill/reset, or on
    /// foreground). Coalesces a burst of edits into one round-trip.
    func triggerSync() {
        guard !dead else { return }
        let delay = debounceNanos
        debounceTask?.cancel()
        debounceTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: delay)
            guard let self, !Task.isCancelled else { return }
            self.runSerialized()
        }
    }

    /// Immediate trigger (sign-in / launch), skipping the debounce.
    func syncNow() {
        guard !dead else { return }
        debounceTask?.cancel()
        runSerialized()
    }

    /// Tears the engine down: cancels the debounce and marks it dead so no new
    /// round-trip (nor a queued re-run) can start. Call from AppModel BEFORE
    /// dropping the reference, so an in-flight exchange cannot touch the store.
    func invalidate() {
        dead = true
        queued = false
        debounceTask?.cancel()
        debounceTask = nil
    }

    /// Serializes round-trips: if one is running, remember to run again after,
    /// so an edit during a sync never gets stranded and two never overlap.
    private func runSerialized() {
        guard !dead else { return }
        if isRunning {
            queued = true
            return
        }
        isRunning = true
        // Strong self on purpose: the round-trip must finish even if AppModel
        // drops its reference to this engine mid-flight (e.g. forced sign-out).
        Task {
            await self.performSyncLocked()
            self.isRunning = false
            if self.queued && !self.dead {
                self.queued = false
                self.runSerialized()
            }
        }
    }

    // MARK: - One serialized sync

    private var isCurrent: Bool {
        !dead && session.identity == sessionIdentity && appModel?.syncEngine === self
    }

    private func performSyncLocked() async {
        guard isCurrent else { return }
        status = .syncing
        do {
            let (prepared, response) = try await session.request(in: sessionIdentity) { token in
                let prepared = try self.client.prepareSync(context: self.context, limit: self.pushBatchLimit)
                let response = try await self.api.sync(prepared.request, accessToken: token)
                return (prepared, response)
            }
            guard isCurrent else { return }
            settle(try apply(response, prepared: prepared))
        } catch AccountSession.RequestError.rejected(let rejection, _) {
            guard isCurrent else { return }
            guard session.isCurrent(rejection) else {
                status = .idle
                return
            }
            appModel?.handleForcedSignOut(
                reason: "You've been signed out. Sign in again to resume syncing — "
                    + "your challenge and history on this phone are untouched."
            )
        } catch let error as DromeAPIError {
            guard isCurrent else { return }
            if case .notEntitled = error { appModel?.markEntitlementLapsed() }
            status = .error(error.userMessage)
        } catch {
            guard isCurrent else { return }
            // Core-side failures (validation, storage) land here too.
            status = .error("Sync failed. It'll try again.")
        }
    }

    // MARK: - The round-trip (reset-epoch invariant)

    private enum RoundTripOutcome {
        case completed(conflict: Bool, moreToPush: Bool, moreToPull: Bool)
        /// A reset landed mid-round-trip and the store discarded the response.
        case staleReset
    }

    private func apply(_ response: SyncResponse, prepared: PreparedSync) throws -> RoundTripOutcome {
        let outcome = try client.applySyncResponse(
            localContext: prepared.localContext,
            response: SyncResponseChanges(
                ackedUuids: response.ackedUuids,
                configJSON: response.configJSON,
                winnerChallengeId: response.activeChallengeConflict?.winnerChallengeId,
                events: response.events,
                newLastServerSeq: response.newLastServerSeq
            )
        )
        guard outcome == .applied else { return .staleReset }

        return .completed(
            conflict: response.activeChallengeConflict != nil,
            moreToPush: prepared.request.events.count >= Int(pushBatchLimit),
            moreToPull: response.moreToPull
        )
    }

    private func settle(_ outcome: RoundTripOutcome) {
        switch outcome {
        case .staleReset:
            // The round-trip aborted cleanly (nothing applied). A fresh sync
            // starts at cursor 0 and recovers full history — schedule it.
            status = .idle
            triggerSync()
        case .completed(let conflict, let moreToPush, let moreToPull):
            lastSyncedAt = Date()
            status = .idle
            if conflict {
                pendingConflict = true
                // Surface the board swap where it's visible, not only in the
                // Account screen banner.
                appModel?.noteConflictAdopted()
            }
            // Re-project on EVERY completed round-trip: a config-only pull (a
            // synced challenge, book, extra, or preset change) can populate the
            // board on a fresh device or change an existing board.
            appModel?.refreshAfterSync()
            // Converge after adopting a winner (pull its events/cursor), keep
            // draining a large push backlog, or fetch the next capped pull batch.
            if conflict || moreToPush || moreToPull {
                triggerSync()
            }
        }
    }
}
