package day.drome.core

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertTrue
import org.junit.Test

class DayBoardFixtureContractTest {
    @Test fun historyLabelsDaysCompletedByBackfill() = runBlocking {
        val board = checkNotNull(MockDromeCore().dayBoardSnapshot(includeHistory = true))
        val previous = checkNotNull(board.previousDay)
        assertTrue(
            "Day 13 has 0 ml but water is done, so it must be marked backfilled",
            !previous.waterDone || previous.waterMl >= previous.waterGoalMl || previous.isBackfilled,
        )
        assertTrue(
            "The sample's first 12 completed days are backfilled",
            checkNotNull(board.history).take(12).all { it.coreComplete && it.isBackfilled },
        )
    }
}
