//
//  Models.swift
//  DromeShared
//
//  Swift-native mirrors of the drome-core records pinned in docs/ARCHITECTURE.md
//  ("Core public API"). Views use ONLY these types. The bindings stage's
//  LiveDromeCore.swift maps UniFFI-generated types to/from these; nothing else
//  may import the generated bindings.
//

import Foundation

/// A calendar date in "YYYY-MM-DD" form, exactly as the core API uses it.
/// Day attribution (cutoff math, closed-day rollover) lives in the core; the
/// Swift layer treats these as opaque, ordered strings.
typealias DayDate = String

// MARK: - Units

/// Canonical water unit is milliliters; UI may display fluid ounces.
enum WaterUnits {
    static let mlPerFlOz: Double = 29.5735
    /// One gallon, per the contract's rounding (3785 ml).
    static let mlPerGallon: Int64 = 3785

    static func flOz(fromMl ml: Int64) -> Double {
        Double(ml) / mlPerFlOz
    }

    /// Upper bound for a single fl-oz → ml conversion (~50 L), far beyond any
    /// sane goal or single log. Keeps the Double → Int64 conversion total.
    static let maxFlOz: Double = 1700

    static func ml(fromFlOz oz: Double) -> Int64 {
        // `oz` can arrive straight from unbounded text fields: clamp NaN/∞/huge
        // values instead of trapping on the Int64 conversion.
        guard oz.isFinite else { return 0 }
        let clamped = min(max(oz, 0), maxFlOz)
        return Int64((clamped * mlPerFlOz).rounded())
    }
}

// MARK: - Ruleset & challenge config

enum Ruleset: String, Codable, Sendable, CaseIterable {
    /// Default. Missing a day never resets anything.
    case flexible
    /// Rules-as-written. Implemented in the core where cheap; NO UI in Phase 1.
    case purist

    /// Honest label for share cards.
    var label: String {
        switch self {
        case .flexible: return "Flexible"
        case .purist: return "Purist"
        }
    }
}

struct Challenge: Identifiable, Sendable, Hashable, Codable {
    var id: String
    var ruleset: Ruleset
    var startDate: DayDate
    var lengthDays: Int
    /// Minutes after midnight where the day boundary sits (default 240 = 4:00 AM).
    var dayCutoffMinutes: Int
    /// Waking window (minutes after midnight), used for water pacing only.
    var wakingStartMinutes: Int
    var wakingEndMinutes: Int
    var initialWaterGoalMl: Int64
    var dietDescription: String
    var currentBook: String
    var active: Bool
}

/// Config for `createChallenge`. `startDate` may be a past date (backfill flow).
struct NewChallenge: Sendable, Hashable, Codable {
    var startDate: DayDate?
    var ruleset: Ruleset = .flexible
    var lengthDays: Int = 75
    var dayCutoffMinutes: Int = 240
    var wakingStartMinutes: Int = 420
    var wakingEndMinutes: Int = 1320
    var initialWaterGoalMl: Int64 = WaterUnits.mlPerGallon
    var dietDescription: String = ""
    var currentBook: String = ""
}

struct ContainerPreset: Identifiable, Sendable, Hashable, Codable {
    var id: String
    var name: String
    var ml: Int64
    var sortOrder: Int
}

enum ExtraCadence: String, Codable, Sendable {
    case daily
    case weekly
}

struct ExtraDef: Identifiable, Sendable, Hashable, Codable {
    var id: String
    var name: String
    var cadence: ExtraCadence
    var enabled: Bool
}

// MARK: - Core tasks & day state

/// The tiles/slots of a flexible-mode day. Weekly extras are NOT core tasks
/// and never gate `coreComplete`.
/// NOTE: the "No Junk or Alcohol" attestation (DayState.noJunkDone) is a
/// sixth core task in the core engine but is deliberately NOT a case here
/// yet — adding it changes every exhaustive switch and the day-board tile
/// layout, which the UI stage owns.
enum CoreTask: String, CaseIterable, Identifiable, Sendable {
    case water
    case outdoorWorkout
    case secondWorkout
    case reading
    case diet
    case photo

    var id: String { rawValue }

    var title: String {
        switch self {
        case .water: return "Water"
        case .outdoorWorkout: return "Outdoor workout"
        case .secondWorkout: return "Indoor or Outdoor"
        case .reading: return "Reading"
        case .diet: return "Diet"
        case .photo: return "Progress photo"
        }
    }
}

/// A core task `revokeTask` can un-complete — the Swift-native mirror of the
/// core's `RevocableTask`. Water and workouts are deliberately absent: they
/// already revoke entry-by-entry (`WaterLogEntry.id` / `WorkoutEntry.id` +
/// `revokeEvent`), so every task has exactly one un-complete path.
enum RevocableTask: Sendable, Hashable {
    case diet
    case noJunk
    case photo
    case reading
    case extra(id: String)
}

/// Per-task revocability of a day, for toggle affordances. A flag is `true`
/// exactly when a live (non-revoked) event of that kind is attributed to the
/// date — i.e. exactly when `revokeTask` would succeed for it. Tasks
/// satisfied only by a backfill flag read `false` (a flag is not a peelable
/// event). `extraIds` lists extras with a live event on the date; backfill-
/// only extras are likewise excluded.
struct RevocableTasks: Sendable, Hashable {
    var diet: Bool
    var noJunk: Bool
    var photo: Bool
    var reading: Bool
    var extraIds: [String]

    /// Nothing revocable (empty/backfill-only days).
    static let none = RevocableTasks(
        diet: false, noJunk: false, photo: false, reading: false, extraIds: []
    )
}

struct WorkoutEntry: Identifiable, Sendable, Hashable, Codable {
    /// Event UUID (usable with `revokeEvent`).
    var id: String
    var durationMin: Int
    var outdoor: Bool
    var note: String?
}

/// Projection of a single day. Always computed, never stored authoritatively.
struct DayState: Identifiable, Sendable, Hashable {
    var date: DayDate
    /// Days since start_date + 1; day 1 = start_date.
    var dayIndex: Int
    /// True when `dayIndex` falls outside [1, lengthDays].
    var outOfRange: Bool

    var waterTotalMl: Int64
    /// Goal as of this day (goal changes never rewrite the past).
    var waterGoalMl: Int64
    var waterDone: Bool
    var outdoorWorkoutDone: Bool
    var secondWorkoutDone: Bool
    var workouts: [WorkoutEntry]
    var pagesRead: Int
    var readingDone: Bool
    var dietDone: Bool
    /// "No Junk or Alcohol" attestation — the sixth core task, a peer of diet
    /// (the sheet tracks them as separate columns). Gates `coreComplete`.
    /// Defaulted for source compatibility with existing construction sites;
    /// always set it explicitly in new code.
    var noJunkDone: Bool = false
    var photoDone: Bool
    /// IDs of extras completed on this date (informational; extras never gate).
    var extrasDone: [String]
    /// Which tasks `revokeTask` can currently un-complete on this date
    /// (true = a live event of that kind exists; tasks done only via a
    /// backfill flag read false). Defaulted for source compatibility with
    /// existing construction sites; always set it explicitly in new code.
    var revocable: RevocableTasks = .none

    /// All seven core slots done (water, both workouts, reading, diet,
    /// no-junk, photo).
    var coreComplete: Bool
    var isClosed: Bool
    var isBackfilled: Bool

    var id: DayDate { date }

    func isDone(_ task: CoreTask) -> Bool {
        switch task {
        case .water: return waterDone
        case .outdoorWorkout: return outdoorWorkoutDone
        case .secondWorkout: return secondWorkoutDone
        case .reading: return readingDone
        case .diet: return dietDone
        case .photo: return photoDone
        }
    }
}

// MARK: - Workout slot -> entry mapping (single shared implementation)

/// Maps a day's logged workouts onto the two workout slots ("Outdoor" /
/// "Second"). This is THE one mapping shared by every surface that both
/// displays a slot's backing entry and revokes it on undo (the day board's
/// workout tile, WorkoutView's slot rows) — so a tap on a checked slot always
/// revokes exactly the entry that slot shows. Do NOT hand-roll a second copy:
/// two divergent copies is precisely how a display-vs-revoke cross-wiring bug
/// happened before.
///
/// Semantics (`workouts` is oldest-first, straight from the event log):
/// - Outdoor slot: the first (oldest) entry with `outdoor == true`.
/// - Second slot: the first (oldest) entry NOT backing the outdoor slot —
///   outdoor or indoor.
/// Either is `nil` when no logged entry backs the slot; a slot can still be
/// done via a backfill flag, in which case there is nothing to revoke.
extension DayState {
    /// Duration (minutes) logged when a user taps an open workout slot — the
    /// ONE value behind every slot surface (the day board tile's slot rows,
    /// WorkoutView's slot cards) and WorkoutView's form default. Kept beside
    /// the shared slot mapping for the same reason: two copies is how the
    /// surfaces silently fork.
    static let slotDefaultDurationMin = 45

    /// The logged workout backing the "Outdoor" slot, or nil (unfilled, or
    /// backfill-flag-only). See the extension doc for the shared contract.
    var outdoorSlotEntry: WorkoutEntry? {
        workouts.first { $0.outdoor }
    }

    /// The logged workout backing the "Second" slot: the oldest entry not
    /// already backing the outdoor slot. Nil when unfilled or
    /// backfill-flag-only. See the extension doc for the shared contract.
    var secondSlotEntry: WorkoutEntry? {
        guard let outdoorId = outdoorSlotEntry?.id else { return workouts.first }
        return workouts.first { $0.id != outdoorId }
    }
}

// MARK: - Today / summary / history

/// State of a weekly extra within the current 7-day block (week 1 = days 1–7).
struct WeekExtraState: Identifiable, Sendable, Hashable {
    var extra: ExtraDef
    var doneThisWeek: Bool
    /// Date whose completion satisfies it, when done. The core prefers a
    /// date backed by a live event (revocable) over a backfill-flag date.
    var doneOnDate: DayDate?

    var id: String { extra.id }
}

struct TodayState: Sendable, Hashable {
    var date: DayDate
    var dayIndex: Int
    /// 1-based 7-day block index (week 1 = days 1–7).
    var weekIndex: Int
    var day: DayState
    var water: WaterState
    var weekExtras: [WeekExtraState]
}

struct ChallengeSummary: Sendable, Hashable {
    var challengeId: String
    var ruleset: Ruleset
    var startDate: DayDate
    var lengthDays: Int
    /// Clamped to [1, lengthDays] — the display index ("Day 75 of 75").
    var todayDayIndex: Int
    /// UNCLAMPED 1-based day number for today: below 1 before the start
    /// date, above lengthDays once the challenge window is over.
    /// Out-of-range days still attribute and hold live events, so
    /// destructive-flow copy (ResetSheet's "N days will be deleted") must
    /// use this honest figure; `todayDayIndex` is for display only.
    var todayRawDayIndex: Int
    var daysCompleteCount: Int
    /// Consecutive complete days ending at today-if-complete, else yesterday.
    var currentRun: Int
}

struct DayBoardSnapshot: Sendable {
    var challenge: Challenge
    var today: TodayState
    var summary: ChallengeSummary
    var presets: [ContainerPreset]
    var previousDay: DayState?
    var extraUndoDates: [String: DayDate]
}

/// Compact per-day row for the backfill grid and history calendar.
struct DayBrief: Identifiable, Sendable, Hashable {
    var date: DayDate
    var dayIndex: Int
    var coreComplete: Bool
    var isBackfilled: Bool
    var isClosed: Bool
    var outOfRange: Bool

    var id: DayDate { date }
}

/// One non-revoked water pour OR signed correction attributed to a day — the
/// per-day pour ledger backing "correct an over-recorded pour". Pours carry
/// positive `ml`, corrections (logWaterAdjustment) negative. Entries sum to
/// the day's raw signed total; `DayState.waterTotalMl` is that sum floored at
/// 0 (they only diverge after a revoke reorders history). Backfill flags
/// carry no quantity and never appear.
struct WaterLogEntry: Identifiable, Sendable, Hashable {
    /// Event UUID (usable with `revokeEvent`).
    var id: String
    /// Positive for a pour, negative for a correction.
    var ml: Int64
    /// The absolute moment the pour was logged.
    var loggedAt: Date
    /// UTC offset in effect where/when it was logged, so the row can show the
    /// wall-clock time the user actually saw.
    var tzOffsetSecs: Int
    /// True when the pour carried an explicit effective date (retroactive
    /// logging / "edit yesterday"), not live attribution.
    var retro: Bool
}

// MARK: - Water pacing & safety

struct WaterState: Sendable, Hashable {
    var totalMl: Int64
    var goalMl: Int64
    var remainingMl: Int64
    /// Goal × elapsed fraction of the waking window, clamped to [0, goal].
    var paceTargetMl: Int64
    /// total ≥ paceTarget − 250 ml.
    var onPace: Bool
    /// 0 < remaining ≤ 150 ml — the "drink that final ounce" nudge.
    var finalOunce: Bool
    /// Within 90 min of waking_end AND remaining > 1000 ml. UI must show the
    /// anti-chug message and never cheer late-night catch-up.
    var discourageCatchUp: Bool
}

/// Anti-chug guard result. Ships in every mode; not configurable off.
struct ChugCheck: Sendable, Hashable {
    /// True when trailing-hour intake + the pending add exceeds `limitMl`.
    var shouldWarn: Bool
    /// Milliliters logged in the trailing 60 minutes.
    var trailingHourMl: Int64
    /// The add being evaluated.
    var addMl: Int64
    /// The safety threshold (1000 ml per trailing hour).
    var limitMl: Int64
}

// MARK: - Log results & sharing

struct LogResult: Sendable, Hashable {
    var eventUuid: String
    var dayState: DayState
    /// Fires the completion moment exactly once (core compares pre/post state).
    /// Always false on a `revokeTask` result — but the moment fires AGAIN,
    /// intentionally, on the log that re-completes the day (a genuine flip).
    var dayBecameComplete: Bool
    var weekExtraBecameComplete: Bool
    var chugWarning: ChugCheck?
    /// Set only by `revokeTask(.photo, ...)`: the photoRefs of every revoked
    /// photo event that carried one (a date can hold several live photo
    /// events — e.g. "mark taken" then attach), so the app layer can delete
    /// the now-orphaned image files. Defaulted for source compatibility;
    /// empty on plain logs and non-photo revocations.
    var revokedPhotoRefs: [String] = []
}

/// A workout as it appears on a share card: duration + outdoor flag ONLY.
/// Workout notes are private and never leave the device on a card.
struct ShareWorkout: Identifiable, Sendable, Hashable {
    /// Stable per-card id (synthesized by the mappings; cards carry no UUIDs).
    var id: String
    var durationMin: Int
    var outdoor: Bool
}

/// Everything a share card renders. Never contains photo refs or workout
/// notes. Per-task done flags come straight from the core so backfilled days
/// (whose flags carry no quantities) still render honestly.
struct ShareCardData: Sendable, Hashable {
    var date: DayDate
    /// Clamped to [1, lengthDays] by the core; `outOfRange` carries the truth.
    var dayIndex: Int
    var lengthDays: Int
    /// True when the date falls outside the challenge window — the card must
    /// say so rather than masquerade as an in-challenge day.
    var outOfRange: Bool
    /// Honest ruleset label ("Flexible" / "Purist").
    var rulesetLabel: String
    var coreComplete: Bool
    var currentRun: Int
    var waterTotalMl: Int64
    var waterGoalMl: Int64
    var waterDone: Bool
    var outdoorWorkoutDone: Bool
    var secondWorkoutDone: Bool
    var pagesRead: Int
    var readingDone: Bool
    var dietDone: Bool
    /// "No Junk or Alcohol" attestation state, straight from the core.
    /// Defaulted for source compatibility; always set it explicitly.
    var noJunkDone: Bool = false
    var photoDone: Bool
    var workouts: [ShareWorkout]
    var isBackfilled: Bool
}

// MARK: - Backfill

/// One backfilled day; flags mark tasks complete directly.
struct BackfilledDay: Sendable, Hashable, Codable {
    var date: DayDate
    var water: Bool
    var outdoorWorkout: Bool
    var secondWorkout: Bool
    var reading: Bool
    var diet: Bool
    /// "No Junk or Alcohol" — sixth core task, a peer of diet. Defaulted to
    /// `false` ONLY for source compatibility with existing construction
    /// sites; a backfill UI must set it explicitly (a full day backfilled
    /// with the default `false` will never read as complete). Legacy
    /// *stored* payloads missing the flag default to `diet` in the core.
    var noJunk: Bool = false
    var photo: Bool
    var extraIds: [String]
}

// MARK: - Sync (Phase 2)

/// The local account and reset generation captured by the store.
struct SyncContext: Sendable {
    let accountContext: String
    let resetEpoch: Int64
}

struct PreparedSync: Sendable {
    let localContext: SyncContext
    let request: SyncRequest
}

/// The HTTP payload prepared from one store snapshot, with config as raw JSON.
struct SyncRequest: Sendable {
    let deviceId: String
    let lastServerSeq: Int64
    let events: [WireEvent]
    let configJSON: String
}

/// The part of the HTTP response committed by the store.
struct SyncResponseChanges: Sendable {
    let ackedUuids: [String]
    let configJSON: String
    let winnerChallengeId: String?
    let events: [WireEvent]
    let newLastServerSeq: Int64
}

enum SyncOutcome: Sendable {
    case applied
    case staleReset
}

/// One event serialized for the wire (docs/PHASE2.md "Sync protocol") — a
/// client event row minus the local rowid. `payloadJson` is the event payload
/// as JSON text; `photo_done` events cross the wire with `photo_ref` already
/// stripped (photos never sync in Phase 2).
struct WireEvent: Sendable, Hashable, Codable {
    var uuid: String
    var challengeId: String
    var loggedAtEpoch: Int64
    var tzOffsetSecs: Int32
    var effectiveDate: DayDate?
    var kind: String
    var payloadJson: String
    var schemaVersion: Int64
}

// MARK: - Errors

/// Swift-side mirror of the core's `DromeError`.
enum DromeError: Error, Sendable, Equatable {
    case noActiveChallenge
    case challengeAlreadyActive
    case invalidDate(String)
    case invalidArgument(String)
    case notFound(String)
    /// `revokeTask` found no live event satisfying the task on that date
    /// (e.g. done only via a backfill flag, or nothing logged).
    case taskNotRevocable(String)
    case storage(String)
}
