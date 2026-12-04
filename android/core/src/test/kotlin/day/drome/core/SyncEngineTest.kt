package day.drome.core

import day.drome.core.generated.PreparedSync
import day.drome.core.generated.PullResult
import day.drome.core.generated.SyncContext
import day.drome.core.generated.SyncResponseChanges
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class SyncEngineTest {
    @Test fun signedOutIsAQuietNoOp() = runTest {
        val core = object : DromeCoreClient by MockDromeCore() {
            override suspend fun prepareSync(context: String, limit: Int): CoreSyncPreparation =
                error("Signed-out sync must not prepare a request")
        }
        val engine = SyncEngine(
            core,
            SyncTransport { _, _ -> error("Signed-out sync must not contact the server") },
            AccessTokenProvider { null },
        )
        assertFalse(engine.syncNow("account:1"))
    }

    @Test fun signedInRoundTripUsesCoreOwnedMerge() = runTest {
        val account = "account:1"
        val push = waterEvent("push", "local-challenge", 350)
        val pull = waterEvent("pull", "winner", 475)
        val start = CoreSyncPreparation(object : CoreSyncContext {}, "mock-device", listOf(push), 10, """{"challenge":{}}""")
        val continuation = CoreSyncPreparation(object : CoreSyncContext {}, "mock-device", emptyList(), 11, "{}")
        val firstResponse = SyncNetworkResponse(
            ackedUuids = listOf("push"),
            events = listOf(pull),
            newLastServerSeq = 11,
            more = true,
            configJson = """{"challenge":{"id":"winner"}}""",
            conflict = ActiveChallengeConflict("local-challenge", "winner"),
        )
        val lastResponse = SyncNetworkResponse(emptyList(), emptyList(), 12, false, "{}", null)
        val exchanges = mutableListOf<String>()
        val preparations = listOf(start, continuation).iterator()
        val contexts = listOf(start.localContext, continuation.localContext).iterator()
        val expectedChanges = listOf(
            CoreSyncResponse(listOf("push"), """{"challenge":{"id":"winner"}}""", "winner", listOf(pull), 11),
            CoreSyncResponse(emptyList(), "{}", null, emptyList(), 12),
        ).iterator()
        val core = object : DromeCoreClient by MockDromeCore() {
            override suspend fun prepareSync(context: String, limit: Int): CoreSyncPreparation {
                exchanges += "prepare"
                assertEquals(account, context)
                assertEquals(500, limit)
                return preparations.next()
            }

            override suspend fun applySyncResponse(localContext: CoreSyncContext, response: CoreSyncResponse): CoreSyncResult {
                exchanges += "apply"
                assertSame(contexts.next(), localContext)
                assertEquals(expectedChanges.next(), response)
                return CoreSyncResult(SyncOutcome.APPLIED, response.events.size.toUInt())
            }
        }
        val requests = mutableListOf<SyncNetworkRequest>()
        val responses = listOf(firstResponse, lastResponse).iterator()
        val engine = SyncEngine(
            core,
            SyncTransport { request, token ->
                exchanges += "exchange"
                assertEquals("token", token)
                requests += request
                responses.next()
            },
            AccessTokenProvider { "token" },
        )

        assertTrue(engine.syncNow(account))
        assertEquals(listOf("prepare", "exchange", "apply", "prepare", "exchange", "apply"), exchanges)
        assertEquals(
            listOf(
                SyncNetworkRequest("mock-device", 10, listOf(push), """{"challenge":{}}"""),
                SyncNetworkRequest("mock-device", 11, emptyList(), "{}"),
            ),
            requests,
        )
    }

    @Test fun staleResponseStopsPullContinuation() = runTest {
        var calls = 0
        val core = object : DromeCoreClient by MockDromeCore() {
            override suspend fun applySyncResponse(localContext: CoreSyncContext, response: CoreSyncResponse) =
                CoreSyncResult(SyncOutcome.STALE_RESET, 0u)
        }
        val engine = SyncEngine(
            core,
            SyncTransport { _, _ ->
                calls++
                SyncNetworkResponse(emptyList(), emptyList(), 1, true, "{}", null)
            },
            AccessTokenProvider { "token" },
        )
        assertFalse(engine.syncNow("account:1"))
        assertEquals(1, calls)
    }

    @Test fun liveBindingPreservesPreparationAndOriginalContext() {
        val context = SyncContext("account:1", 5)
        val events = listOf(waterEvent("push", "challenge", 350))
        val prepared = PreparedSync(context, "phone", events, 12, """{"challenge":{}}""").toCoreSyncPreparation()

        assertSame(context, prepared.localContext.toStoreSyncContext())
        assertEquals("phone", prepared.deviceId)
        assertEquals(events, prepared.events)
        assertEquals(12L, prepared.lastServerSeq)
        assertEquals("""{"challenge":{}}""", prepared.configJson)
    }

    @Test fun liveBindingPreservesResponseChangesAndResult() {
        val events = listOf(waterEvent("pull", "winner", 475))
        val response = CoreSyncResponse(listOf("push"), """{"challenge":{"id":"winner"}}""", "winner", events, 13)

        assertEquals(
            SyncResponseChanges(listOf("push"), """{"challenge":{"id":"winner"}}""", "winner", events, 13),
            response.toStoreSyncResponse(),
        )
        assertNull(response.copy(winnerChallengeId = null).toStoreSyncResponse().winnerChallengeId)
        assertEquals(CoreSyncResult(SyncOutcome.APPLIED, 1u), PullResult(SyncOutcome.APPLIED, 1u).toCoreSyncResult())
        assertEquals(CoreSyncResult(SyncOutcome.STALE_RESET, 0u), PullResult(SyncOutcome.STALE_RESET, 0u).toCoreSyncResult())
    }

    private fun waterEvent(uuid: String, challengeId: String, ml: Int) = WireEvent(
        uuid = uuid,
        challengeId = challengeId,
        loggedAtEpoch = 1_783_209_600,
        tzOffsetSecs = 0,
        effectiveDate = "2026-07-04",
        kind = "water_add",
        payloadJson = """{"ml":$ml}""",
        schemaVersion = 1,
    )

    @Test fun waterUnitRoundTripIsWithinOneMilliliter() {
        val ml = WaterUnits.millilitersFromOunces(16.0)
        assertTrue(kotlin.math.abs(WaterUnits.ouncesFromMilliliters(ml) - 16.0) < .04)
    }
}
