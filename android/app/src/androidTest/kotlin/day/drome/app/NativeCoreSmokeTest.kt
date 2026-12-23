package day.drome.app

import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import day.drome.core.AccessTokenProvider
import day.drome.core.ChallengeDraft
import day.drome.core.ContainerPreset
import day.drome.core.DromeException
import day.drome.core.LiveDromeCore
import day.drome.core.SyncEngine
import day.drome.core.SyncNetworkResponse
import day.drome.core.SyncTransport
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.nio.file.Files

@RunWith(AndroidJUnit4::class)
class NativeCoreSmokeTest {
    @Test fun mainActivityLaunches() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            assertEquals(Lifecycle.State.RESUMED, scenario.state)
        }
    }

    @Test fun realSoOpensLogsProjectsAndExports() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        val db = File(context.cacheDir, "native-smoke-${System.nanoTime()}.sqlite")
        LiveDromeCore.open(db.absolutePath).use { core ->
            core.createChallenge(ChallengeDraft(startDate = "2026-07-20"))
            val result = core.logWater(473)
            assertEquals(473, result.dayState.waterMl)
            assertNotNull(core.today())
            assertTrue(core.exportJson().contains("challenge"))
        }
    }

    @Test fun dayBoardSnapshotReadsTheRealStoreAndClearsAfterReset() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        val directory = Files.createTempDirectory(context.cacheDir.toPath(), "native-board-").toFile()
        try {
            LiveDromeCore.open(directory.resolve("board.sqlite").absolutePath).use { core ->
                assertNull(core.dayBoardSnapshot(includeHistory = true))
                val challenge = core.createChallenge(ChallengeDraft(startDate = "2026-07-20", lengthDays = 3))
                val preset = ContainerPreset("bottle", "Bottle", 473, 0)
                core.updatePresets(listOf(preset))
                core.setDayCutoff(180)
                val loggedDate = checkNotNull(core.dayBoardSnapshot(includeHistory = false)).today.date
                core.logWater(473, effectiveDate = loggedDate)
                core.logDiet(effectiveDate = loggedDate)

                val board = checkNotNull(core.dayBoardSnapshot(includeHistory = true))
                assertEquals(challenge.id, board.challenge.id)
                assertEquals(180u, board.challenge.dayCutoffMinutes)
                assertEquals(listOf(preset), board.presets)
                val loggedToday = board.today.date == loggedDate
                assertEquals(if (loggedToday) 473L else 0L, board.today.day.waterMl)
                assertEquals(board.today.day.waterMl, board.today.water.totalMl)
                assertEquals(loggedToday, board.today.day.dietDone)
                assertEquals(board.today.date, board.summary.todayDate)
                assertEquals(473L, board.summary.totalWaterMl)
                assertNotNull(board.previousDay)
                assertTrue(board.extraUndoDates.isEmpty())
                assertEquals(
                    listOf("2026-07-20", "2026-07-21", "2026-07-22"),
                    board.history?.map { it.date },
                )
                assertNull(checkNotNull(core.dayBoardSnapshot(includeHistory = false)).history)

                core.resetAllData()
                assertNull(core.dayBoardSnapshot(includeHistory = true))
            }
        } finally {
            directory.deleteRecursively()
        }
    }

    @Test fun emptyStoreAppliesConfigAndHistoryInOneResponse() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        val directory = Files.createTempDirectory(context.cacheDir.toPath(), "native-sync-").toFile()
        val account = "account:1"
        try {
            LiveDromeCore.open(directory.resolve("source.sqlite").absolutePath).use { source ->
                val challenge = source.createChallenge(ChallengeDraft(currentBook = "Example book"))
                val logged = source.logWater(473).dayState
                val prepared = source.prepareSync(account)
                LiveDromeCore.open(directory.resolve("fresh.sqlite").absolutePath).use { fresh ->
                    assertNull(fresh.activeChallenge())
                    var configJson = "malformed config"
                    val engine = SyncEngine(
                        fresh,
                        SyncTransport { request, _ ->
                            assertEquals(0L, request.lastServerSeq)
                            assertTrue(request.events.isEmpty())
                            SyncNetworkResponse(emptyList(), prepared.request.events, 7, false, configJson, null)
                        },
                        AccessTokenProvider { "test-token" },
                    )

                    assertTrue(runCatching { engine.syncNow(account) }.exceptionOrNull() is DromeException)
                    assertEquals("Failed response advanced the pull cursor", 0L, fresh.prepareSync(account).request.lastServerSeq)
                    assertNull(fresh.activeChallenge())

                    configJson = prepared.request.configJson
                    assertTrue(engine.syncNow(account))
                    assertEquals(challenge, fresh.activeChallenge())
                    assertEquals(473L, fresh.dayState(logged.date).waterMl)
                    val next = fresh.prepareSync(account).request
                    assertEquals(7L, next.lastServerSeq)
                    assertTrue(next.events.isEmpty())
                }
            }
        } finally {
            directory.deleteRecursively()
        }
    }
}
