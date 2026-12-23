package day.drome.core

import day.drome.core.generated.DayBoardSnapshot as StoreDayBoardSnapshot
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

class DayBoardMappingTest {
    @Test fun mapsAnUndoDateAndAnAbsentPreviousDay() = runBlocking {
        val fixture = checkNotNull(MockDromeCore().dayBoardSnapshot(includeHistory = true))
        val undoDates = mapOf("job_application" to fixture.today.date)
        val storeBoard = StoreDayBoardSnapshot(
            challenge = fixture.challenge,
            today = fixture.today,
            summary = fixture.summary,
            presets = fixture.presets,
            previousDay = null,
            extraUndoDates = undoDates,
            history = fixture.history,
        )

        assertEquals(
            fixture.copy(previousDay = null, extraUndoDates = undoDates),
            storeBoard.toCoreDayBoardSnapshot(),
        )
    }
}
