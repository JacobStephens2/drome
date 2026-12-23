package day.drome.core

import java.time.LocalDate
import java.time.temporal.ChronoUnit.DAYS
import java.util.UUID

/** Deterministic demo fixture used by previews and JVM ViewModel tests. */
class MockDromeCore : DromeCoreClient {
    private object MockSyncContext : CoreSyncContext

    private val demoChallenge = Challenge(
        id = "demo-fixture",
        createdAt = LocalInstant(1_750_464_000, -14_400),
        ruleset = RulesetKind.FLEXIBLE,
        startDate = "2026-06-21",
        lengthDays = 75u,
        dayCutoffMinutes = 240u,
        wakingStartMinutes = 420u,
        wakingEndMinutes = 1320u,
        initialWaterGoalMl = 3_785,
        dietDescription = "Whole foods; no planned exceptions",
        currentBook = "The Boys in the Boat",
        active = true,
    )
    private val fixtureToday = LocalDate.parse("2026-07-04")
    private var challenge: Challenge? = demoChallenge
    private var demoHistory = true
    private var day = DayState(
        date = fixtureToday.toString(), dayIndex = 14, inRange = true, isBackfilled = false, isClosed = false,
        waterMl = 1_892, waterGoalMl = 3_785, waterDone = false,
        workouts = listOf(WorkoutEntry("fixture-workout", 45u, true, "Morning walk", null)),
        outdoorWorkoutDone = true, secondWorkoutDone = false,
        readingPages = 0u, readingDone = false, dietDone = true, noJunkDone = true, photoDone = false,
        extrasDone = emptyList(),
        revocable = RevocableTasks(diet = true, noJunk = true, photo = false, reading = false, extraIds = emptyList()),
        coreComplete = false,
    )
    private val presets = mutableListOf(
        ContainerPreset("small", "12 oz", 355, 0),
        ContainerPreset("bottle", "16 oz", 473, 1),
        ContainerPreset("large", "24 oz", 710, 2),
    )

    override suspend fun activeChallenge() = challenge
    override suspend fun createChallenge(draft: ChallengeDraft): Challenge {
        val created = demoChallenge.copy(
            ruleset = draft.ruleset,
            startDate = draft.startDate ?: fixtureToday.toString(),
            lengthDays = draft.lengthDays.toUInt(),
            dayCutoffMinutes = draft.dayCutoffMinutes.toUInt(),
            wakingStartMinutes = draft.wakingStartMinutes.toUInt(),
            wakingEndMinutes = draft.wakingEndMinutes.toUInt(),
            initialWaterGoalMl = draft.initialWaterGoalMl,
            dietDescription = draft.dietDescription,
            currentBook = draft.currentBook,
        )
        challenge = created
        demoHistory = false
        day = unloggedDay(fixtureToday, created)
        return created
    }
    override suspend fun containerPresets() = presets.sortedWith(compareBy({ it.sortOrder }, { it.id }))
    override suspend fun updatePresets(presets: List<ContainerPreset>) { this.presets.apply { clear(); addAll(presets) } }
    override suspend fun extraDefs() = emptyList<ExtraDef>()
    override suspend fun setExtraEnabled(id: String, enabled: Boolean) = Unit
    override suspend fun setCurrentBook(title: String) { challenge = challenge?.copy(currentBook = title) }
    override suspend fun setWaterGoal(ml: Long) { day = day.copy(waterGoalMl = ml); challenge = challenge?.copy(initialWaterGoalMl = ml) }
    override suspend fun setDietDescription(description: String) { challenge = challenge?.copy(dietDescription = description) }
    override suspend fun setWakingWindow(startMinutes: Int, endMinutes: Int) {
        challenge = challenge?.copy(wakingStartMinutes = startMinutes.toUInt(), wakingEndMinutes = endMinutes.toUInt())
    }
    override suspend fun setDayCutoff(minutes: Int) { challenge = challenge?.copy(dayCutoffMinutes = minutes.toUInt()) }
    override suspend fun setStartDate(startDate: String) { challenge = challenge?.copy(startDate = startDate) }

    override suspend fun dayBoardSnapshot(includeHistory: Boolean): DayBoardSnapshot? {
        val active = challenge ?: return null
        val today = projectToday(active)
        val history = challengeHistory(active)
        return DayBoardSnapshot(
            challenge = active,
            today = today,
            summary = projectSummary(active, today, history),
            presets = containerPresets(),
            previousDay = projectDay(fixtureToday.minusDays(1), active),
            extraUndoDates = emptyMap(),
            history = if (includeHistory) history else null,
        )
    }

    override suspend fun today() = projectToday(checkNotNull(challenge))

    private fun projectToday(active: Challenge): TodayState {
        val today = projectDay(fixtureToday, active)
        val index = today.dayIndex.coerceIn(1, active.lengthDays.toLong()).toUInt()
        return TodayState(today.date, index, !today.inRange, today, projectWater(today), emptyList())
    }

    override suspend fun summary(): ChallengeSummary {
        val active = checkNotNull(challenge)
        return projectSummary(active, projectToday(active), challengeHistory(active))
    }

    private fun projectSummary(active: Challenge, today: TodayState, history: List<DayBrief>): ChallengeSummary {
        val elapsed = history.takeWhile { it.date <= today.date }
        val runEnd = if (elapsed.lastOrNull()?.coreComplete == false) elapsed.dropLast(1) else elapsed
        return ChallengeSummary(
            daysCompleteCount = history.count { it.coreComplete }.toUInt(),
            currentRun = runEnd.asReversed().takeWhile { it.coreComplete }.size.toUInt(),
            todayDayIndex = today.dayIndex,
            todayOutOfRange = today.outOfRange,
            todayRawDayIndex = today.day.dayIndex,
            todayDate = today.date,
            totalWorkouts = (if (demoHistory) 26u else 0u) + today.day.workouts.size.toUInt(),
            totalOutdoorWorkouts = (if (demoHistory) 13u else 0u) + today.day.workouts.count { it.outdoor }.toUInt(),
            totalPages = (if (demoHistory) 120uL else 0uL) + today.day.readingPages.toULong(),
            totalWaterMl = (if (demoHistory) 45_108L else 0L) + today.water.totalMl,
            startDate = active.startDate,
            lengthDays = active.lengthDays,
        )
    }

    override suspend fun dayState(date: String) = projectDay(LocalDate.parse(date), checkNotNull(challenge))

    private fun projectDay(date: LocalDate, active: Challenge): DayState {
        val blank = unloggedDay(date, active)
        if (date == fixtureToday) {
            return day.copy(dayIndex = blank.dayIndex, inRange = blank.inRange)
        }
        val wasLived = demoHistory && date >= LocalDate.parse(demoChallenge.startDate) && date < fixtureToday
        val complete = wasLived && date < fixtureToday.minusDays(1)
        return blank.copy(
            isBackfilled = wasLived,
            isClosed = wasLived,
            waterDone = wasLived,
            outdoorWorkoutDone = wasLived,
            secondWorkoutDone = wasLived,
            readingDone = complete,
            dietDone = wasLived,
            noJunkDone = wasLived,
            photoDone = wasLived,
            coreComplete = complete,
        )
    }

    override suspend fun calendar(fromDate: String, toDate: String) =
        projectCalendar(checkNotNull(challenge), LocalDate.parse(fromDate), LocalDate.parse(toDate))

    private fun challengeHistory(active: Challenge): List<DayBrief> {
        val start = LocalDate.parse(active.startDate)
        return projectCalendar(active, start, start.plusDays(active.lengthDays.toLong() - 1))
    }

    private fun projectCalendar(active: Challenge, from: LocalDate, to: LocalDate): List<DayBrief> {
        val span = DAYS.between(from, to)
        return (0..span).map { offset ->
            val projected = projectDay(from.plusDays(offset), active)
            DayBrief(projected.date, projected.dayIndex, projected.inRange, projected.coreComplete, projected.isBackfilled, projected.isClosed)
        }
    }

    private fun unloggedDay(date: LocalDate, active: Challenge): DayState {
        val index = DAYS.between(LocalDate.parse(active.startDate), date) + 1
        return DayState(
            date = date.toString(), dayIndex = index, inRange = index in 1..active.lengthDays.toLong(),
            isBackfilled = false, isClosed = false, waterMl = 0, waterGoalMl = active.initialWaterGoalMl,
            waterDone = false, workouts = emptyList(), outdoorWorkoutDone = false, secondWorkoutDone = false,
            readingPages = 0u, readingDone = false, dietDone = false, noJunkDone = false, photoDone = false,
            extrasDone = emptyList(), revocable = RevocableTasks(false, false, false, false, emptyList()),
            coreComplete = false,
        )
    }
    override suspend fun waterState() = projectWater(day)

    private fun projectWater(day: DayState) =
        WaterState(day.waterMl, day.waterGoalMl, (day.waterGoalMl - day.waterMl).coerceAtLeast(0), 1_800, true, false, false)
    override suspend fun waterLog(date: String) = emptyList<WaterLogEntry>()

    override suspend fun logWater(ml: Long, effectiveDate: String?) = result(day.copy(waterMl = day.waterMl + ml).also { day = it })
    override suspend fun logExternalWater(commandId: String, ml: Long, loggedAtEpoch: Long, tzOffsetSecs: Int) = logWater(ml)
    override suspend fun adjustWater(negativeMl: Long, effectiveDate: String?) = result(day.copy(waterMl = (day.waterMl + negativeMl).coerceAtLeast(0)).also { day = it })
    override suspend fun logWorkout(durationMinutes: Int, outdoor: Boolean, note: String?, effectiveDate: String?): LogResult {
        val workouts = day.workouts + WorkoutEntry(UUID.randomUUID().toString(), durationMinutes.toUInt(), outdoor, note, null)
        day = day.copy(workouts = workouts, outdoorWorkoutDone = workouts.any { it.outdoor }, secondWorkoutDone = workouts.size >= 2)
        return result(day)
    }
    override suspend fun logReading(bookTitle: String, pages: Int, effectiveDate: String?) = result(day.copy(readingPages = day.readingPages + pages.toUInt(), readingDone = true, revocable = day.revocable.copy(reading = true)).also { day = it })
    override suspend fun logDiet(effectiveDate: String?) = result(day.copy(dietDone = true, revocable = day.revocable.copy(diet = true)).also { day = it })
    override suspend fun logNoJunk(effectiveDate: String?) = result(day.copy(noJunkDone = true, revocable = day.revocable.copy(noJunk = true)).also { day = it })
    override suspend fun logPhoto(photoRef: String?, effectiveDate: String?) = result(day.copy(photoDone = true, revocable = day.revocable.copy(photo = true)).also { day = it })
    override suspend fun logExtra(id: String, effectiveDate: String?) = result(day.copy(extrasDone = day.extrasDone + id).also { day = it })
    override suspend fun closeDay(date: String) = day.copy(isClosed = true).also { day = it }
    override suspend fun revokeEvent(uuid: String) = Unit
    override suspend fun revokeTask(date: String, task: RevocableTask): LogResult = result(day)
    override suspend fun backfill(days: List<BackfilledDay>) = Unit
    override suspend fun checkChug(addMl: Long) = ChugCheck(addMl > 1_500, 0, addMl, 1_500)
    override suspend fun shareCard(date: String) = ShareCardData(date, 14u, false, "Flexible", day.coreComplete, false, 12u, day.waterMl, day.waterGoalMl, day.waterDone, day.outdoorWorkoutDone, day.secondWorkoutDone, day.readingPages, day.readingDone, day.dietDone, day.noJunkDone, day.photoDone, day.workouts.map { ShareCardWorkout(it.durationMin, it.outdoor) })
    override suspend fun exportJson() = "{\"fixture\":\"demo\"}"
    override suspend fun exportCsv() = "date,day_index\n${day.date},14\n"
    override suspend fun importJson(snapshot: String) = Unit
    override suspend fun resetAllData() { challenge = null }
    override suspend fun prepareSync(context: String, limit: Int) = CoreSyncPreparation(
        localContext = MockSyncContext,
        request = SyncNetworkRequest("mock-device", 0, emptyList(), "{}"),
    )

    override suspend fun applySyncResponse(localContext: CoreSyncContext, response: CoreSyncResponse) =
        CoreSyncResult(SyncOutcome.APPLIED, response.events.size.toUInt())

    override fun close() = Unit

    private fun result(state: DayState) = LogResult(UUID.randomUUID().toString(), state, false, false, null, emptyList())
}
