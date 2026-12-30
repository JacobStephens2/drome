package day.drome.app

import androidx.lifecycle.viewModelScope
import day.drome.app.account.DromeApi
import day.drome.app.account.LocalChallengeOwnerStore
import day.drome.app.account.SessionStore
import day.drome.app.account.SessionTokens
import day.drome.core.ChallengeDraft
import day.drome.core.CoreSyncContext
import day.drome.core.CoreSyncResponse
import day.drome.core.CoreSyncResult
import day.drome.core.DayBoardSnapshot
import day.drome.core.DromeCoreClient
import day.drome.core.MockDromeCore
import day.drome.core.SyncOutcome
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class AccountScreenStateTest {
    @Test fun successfulRefreshSupersedesAnEarlierFailedPullRead() {
        val notifying = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val core = failingPullRead()
        var changes = 0
        withModel(store = signedInStore(), core = core, onLocalDataChanged = {
            if (++changes == 2) {
                notifying.complete(Unit)
                release.await()
            }
        }) { model ->
            model.state.first { !it.loading }
            val edit = model.logWater(200)
            notifying.await()
            model.refresh().join()
            assertNull(model.state.value.error)
            release.complete(Unit)
            edit.join()
            assertNull(model.state.value.error)
        }
    }

    @Test fun notificationFailurePreservesTheBoardReadError() {
        val core = failingPullRead()
        var changes = 0
        withModel(store = signedInStore(), core = core, onLocalDataChanged = {
            if (++changes == 2) error("Widget update failed")
        }) { model ->
            model.state.first { !it.loading }
            model.logWater(200).join()
            assertEquals("Pull read failed", model.state.value.error)
        }
    }

    @Test fun boardReadErrorSurvivesNotificationFailure() {
        val core = failingPullRead()
        var changes = 0
        withModel(store = signedInStore(), core = core, onLocalDataChanged = {
            if (++changes == 2) error("Widget update failed")
        }) { model ->
            model.state.first { !it.loading }
            model.logWater(200).join()
            assertEquals(2, changes)
            assertTrue(model.state.value.error.orEmpty().contains("Pull read failed"))
        }
    }

    @Test fun settingsOnlyPullAfterWaterLogUpdatesTheBoardAndHistory() {
        val core = SyncFixture { response ->
            assertTrue(response.events.isEmpty())
            applyStartDateChange()
        }
        var changes = 0
        withModel(store = signedInStore(), core = core, onLocalDataChanged = { changes++ }) { model ->
            val loaded = model.state.first { !it.loading }
            assertEquals("2026-06-21", loaded.challenge?.startDate)
            model.logWater(200).join()

            val pulled = model.state.value
            assertEquals("2026-07-04", pulled.challenge?.startDate)
            assertEquals("2026-07-04", pulled.summary?.startDate)
            assertEquals("2026-07-04", pulled.history.first().date)
            assertEquals(2_092L, pulled.today?.water?.totalMl)
            assertEquals(3, core.reads)
            assertEquals(2, changes)
        }
    }

    @Test fun interruptedPullPublishesCommittedPagesOnceAndKeepsEditSyncQuiet() {
        var page = 0
        val core = SyncFixture { response ->
            when (++page) {
                1 -> setStartDate("2026-07-04")
                2 -> {
                    assertEquals("pull", response.events.single().uuid)
                    logWater(400)
                }
                else -> error("Interrupted pull")
            }
            CoreSyncResult(SyncOutcome.APPLIED, if (page == 1) 0u else 1u)
        }
        var changes = 0
        val event = """{"uuid":"pull","challenge_id":"demo-fixture","logged_at_epoch":1783209600,
            "tz_offset_secs":0,"kind":"water_add","payload_json":"{\"ml\":400}","schema_version":1}"""
        val pages = listOf(syncPage(more = true), syncPage(more = true, events = "[$event]"), syncPage()).iterator()
        withModel(
            store = signedInStore(),
            core = core,
            syncResponse = { pages.next() },
            onLocalDataChanged = { changes++ },
        ) { model ->
            model.state.first { !it.loading }
            model.logWater(200).join()

            val pulled = model.state.value
            assertEquals(3, page)
            assertEquals("2026-07-04", pulled.history.first().date)
            assertEquals(2_492L, pulled.today?.water?.totalMl)
            assertNull(pulled.error)
            assertEquals(3, core.reads)
            assertEquals(2, changes)
        }
    }

    @Test fun signInPublishesTheWinnerBeforeReportingALaterFailure() {
        val core = SyncFixture { response ->
            check(response.winnerChallengeId == "demo-fixture")
            createChallenge(ChallengeDraft(startDate = "2026-07-04"))
            CoreSyncResult(SyncOutcome.APPLIED, 0u)
        }
        var changes = 0
        val responses = listOf(
            """{"acked_uuids":[],"events":[],"new_last_server_seq":1,"more":true,"config":null,
                "active_challenge_conflict":{"archived_challenge_id":"local","winner_challenge_id":"demo-fixture"}}""",
            "{}",
        ).iterator()
        withModel(core = core, syncResponse = { responses.next() }, onLocalDataChanged = { changes++ }) { model ->
            model.state.first { !it.loading }
            model.resetAllData().join()
            assertNull(model.state.value.challenge)
            changes = 0
            model.verifyEmailCode("first@example.test", "123456").join()

            val signedIn = model.state.value
            assertEquals(1L, signedIn.accountId)
            assertEquals("demo-fixture", signedIn.challenge?.id)
            assertEquals("2026-07-04", signedIn.history.first().date)
            assertFalse(signedIn.loading)
            assertNotNull(signedIn.error)
            assertEquals(3, core.reads)
            assertEquals(1, changes)
        }
    }

    @Test fun signInReloadsOnceAndRefreshesGroupsEvenWhenTheFirstResponseIsStale() {
        val core = SyncFixture { CoreSyncResult(SyncOutcome.STALE_RESET, 0u) }
        var changes = 0
        withModel(core = core, onLocalDataChanged = { changes++ }) { model ->
            model.state.first { !it.loading }
            model.signIn()
            assertEquals(1L, model.state.value.accountId)
            assertTrue(model.state.value.groups.isNotEmpty())
            assertEquals(2, core.reads)
            assertEquals(0, changes)
        }
    }

    @Test fun linkingAnAccountReloadsOnceAndNotifiesForTheAppliedBatch() {
        val core = SyncFixture { applyStartDateChange() }
        var changes = 0
        withModel(core = core, onLocalDataChanged = { changes++ }) { model ->
            model.state.first { !it.loading }
            model.verifyEmailCode("first@example.test", "123456", "SAMPLE7").join()
            val linked = model.state.first { it.groups.isNotEmpty() }
            assertEquals(1L, linked.accountId)
            assertEquals("2026-07-04", linked.history.first().date)
            assertEquals(2, core.reads)
            assertEquals(1, changes)
        }
    }

    @Test fun editsWithoutAnAppliedPageOnlyPublishTheLocalChange() {
        val core = SyncFixture { CoreSyncResult(SyncOutcome.STALE_RESET, 0u) }
        val responses = listOf(syncPage(), "{}").iterator()
        var changes = 0
        withModel(
            store = signedInStore(),
            core = core,
            syncResponse = { responses.next() },
            onLocalDataChanged = { changes++ },
        ) { model ->
            model.state.first { !it.loading }
            model.logWater(100).join() // Stale reset
            model.logWater(100).join() // Malformed response
            model.signOut().join()
            model.logWater(100).join()
            assertEquals(4, core.reads)
            assertEquals(3, changes)
            assertNull(model.state.value.error)
            assertNull(model.state.value.accountId)
        }
    }

    @Test fun stalePageAfterConcurrentResetPublishesTheEmptyStore() {
        val waiting = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        var page = 0
        val core = SyncFixture {
            if (++page == 1) {
                applyStartDateChange()
            } else {
                waiting.complete(Unit)
                release.await()
                CoreSyncResult(SyncOutcome.STALE_RESET, 0u)
            }
        }
        var changes = 0
        withModel(
            store = signedInStore(),
            core = core,
            syncResponse = { syncPage(more = true) },
            onLocalDataChanged = { changes++ },
        ) { model ->
            assertNotNull(model.state.first { !it.loading }.today)
            val edit = model.logWater(200)
            waiting.await()
            val reset = model.resetAllData()
            model.state.first { !it.loading && it.challenge == null }
            release.complete(Unit)
            edit.join()
            reset.join()
            assertEquals(AppUiState(loading = false, accountId = 1L), model.state.value)
            assertEquals(4, core.reads)
            assertEquals(3, changes)
        }
    }

    @Test fun failedBackgroundReadKeepsTheLocalBoardAndStillNotifiesUntilRefreshRecovers() {
        val reading = CompletableDeferred<Unit>()
        val resume = CompletableDeferred<Unit>()
        val core = SyncFixture(beforeRead = { read ->
            if (read == 3) {
                reading.complete(Unit)
                resume.await()
                error("Pull read failed")
            }
        }) {
            applyStartDateChange()
        }
        var changes = 0
        withModel(store = signedInStore(), core = core, onLocalDataChanged = { changes++ }) { model ->
            model.state.first { !it.loading }
            val edit = model.logWater(200)
            reading.await()
            val local = model.state.value
            assertFalse(local.loading)
            assertEquals(2_092L, local.today?.water?.totalMl)
            assertEquals("2026-06-21", local.history.first().date)
            resume.complete(Unit)
            edit.join()

            assertEquals(local.copy(error = "Pull read failed"), model.state.value)
            assertEquals(2, changes)
            model.refresh().join()
            assertNull(model.state.value.error)
            assertEquals("2026-07-04", model.state.value.history.first().date)
        }
    }

    @Test fun pendingPullAllowsAnotherEditAndPublishesTheLatestBoard() {
        val waiting = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val core = SyncFixture {
            waiting.complete(Unit)
            release.await()
            applyStartDateChange()
        }
        val changes = mutableListOf<Long?>()
        withModel(store = signedInStore(), core = core, onLocalDataChanged = {
            changes.add(core.today().water.totalMl)
        }) { model ->
            model.state.first { !it.loading }
            val first = model.logWater(200)
            waiting.await()
            assertEquals(listOf(2_092L), changes)
            val second = model.logWater(300)
            model.state.first { !it.loading && it.today?.water?.totalMl == 2_392L }
            release.complete(Unit)
            first.join()
            second.join()

            assertEquals(listOf(2_092L, 2_392L, 2_392L, 2_392L), changes)
            assertEquals("2026-07-04", model.state.value.history.first().date)
            assertEquals(2_392L, model.state.value.today?.water?.totalMl)
        }
    }

    @Test fun boardRefreshPublishesWaterAndInclusiveHistoryAndResetClearsIt() {
        val fixture = MockDromeCore()
        val core = object : DromeCoreClient by fixture {
            override suspend fun activeChallenge() = error("Board refresh must use the snapshot")
            override suspend fun today() = error("Board refresh must use the snapshot")
            override suspend fun summary() = error("Board refresh must use the snapshot")
            override suspend fun containerPresets() = error("Board refresh must use the snapshot")
            override suspend fun calendar(fromDate: String, toDate: String) = error("Board refresh must use the snapshot")
        }
        withModel(core = core) { model ->
            val loaded = model.state.first { !it.loading }
            assertNull(loaded.error)
            assertEquals("2026-06-21", loaded.challenge?.startDate)
            assertEquals("2026-07-04", loaded.today?.date)
            assertEquals(1_892L, loaded.today?.water?.totalMl)
            assertEquals(loaded.today?.date, loaded.summary?.todayDate)
            assertEquals("small", loaded.presets.first().id)
            assertEquals(75, loaded.history.size)
            assertEquals("2026-06-21", loaded.history.first().date)
            assertEquals("2026-09-03", loaded.history.last().date)

            model.logWater(200).join()
            val updated = model.state.value
            assertFalse(updated.loading)
            assertNull(updated.error)
            assertEquals(2_092L, updated.today?.day?.waterMl)
            assertEquals(2_092L, updated.today?.water?.totalMl)
            assertEquals(47_200L, updated.summary?.totalWaterMl)

            model.resetAllData().join()
            assertEquals(AppUiState(loading = false), model.state.value)
        }
    }

    @Test fun boardReadFailureKeepsTheLastBoardAndShowsTheError() {
        val fixture = MockDromeCore()
        var failRead = false
        val core = object : DromeCoreClient by fixture {
            override suspend fun dayBoardSnapshot(includeHistory: Boolean): DayBoardSnapshot? {
                check(!failRead) { "Board read failed" }
                return fixture.dayBoardSnapshot(includeHistory)
            }
        }
        withModel(core = core) { model ->
            val loaded = model.state.first { !it.loading }
            assertNotNull(loaded.today)

            failRead = true
            model.refresh().join()

            assertEquals(loaded.copy(error = "Board read failed"), model.state.value)
        }
    }

    @Test fun boardSummaryUsesTheSameHistoryAfterTheStartDateChanges() {
        val core = MockDromeCore()
        withModel(core = core) { model ->
            val demo = model.state.first { !it.loading }
            assertEquals(12u, demo.summary?.daysCompleteCount)
            assertEquals(0u, demo.summary?.currentRun)

            core.setStartDate("2026-07-04")
            model.refresh().join()

            val updated = model.state.value
            assertEquals("2026-07-04", updated.history.first().date)
            assertEquals(0, updated.history.count { it.coreComplete })
            assertEquals(0u, updated.summary?.daysCompleteCount)
            assertEquals(0u, updated.summary?.currentRun)
        }
    }

    @Test fun signOutClearsAccountScreenState() = withModel { model ->
        model.showFirstAccount()

        model.signOut().join()

        assertNull(model.state.value.accountId)
        assertAccountScreenCleared(model.state.value)
    }

    @Test fun differentAccountClearsAccountScreenState() = withModel { model ->
        model.showFirstAccount()

        model.signIn("second@example.test")

        assertEquals(2L, model.state.value.accountId)
        assertAccountScreenCleared(model.state.value)
    }

    @Test fun refreshKeepsOpenGroupInTheSameSession() = withModel { model ->
        model.showFirstAccount()
        val openGroup = model.state.value.selectedGroup

        model.refresh().join()
        model.refreshGroups().join()

        assertEquals(openGroup, model.state.value.selectedGroup)
    }

    @Test fun lateGroupResponseIsIgnoredAfterSigningBackIn() {
        val requestStarted = CountDownLatch(1)
        val releaseResponse = CountDownLatch(1)
        withModel(beforeGroupResponse = {
            requestStarted.countDown()
            check(releaseResponse.await(10, TimeUnit.SECONDS))
        }) { model ->
            model.signIn()
            val pendingGroup = model.openGroup("sample-group")
            try {
                assertTrue("Fixture group request did not begin", requestStarted.await(5, TimeUnit.SECONDS))
                model.signOut().join()
                model.signIn()
            } finally {
                releaseResponse.countDown()
            }
            pendingGroup.join()

            assertEquals(1L, model.state.value.accountId)
            assertNull("An earlier session opened a group", model.state.value.selectedGroup)
        }
    }

    @Test fun rejectedSyncRefreshClearsAccountScreenState() {
        val store = MemorySessionStore()
        withModel(store = store) { model ->
            model.showFirstAccount()
            store.replace(SessionTokens(1L, "fixture-access-1", "fixture-refresh-1", 0L))
            model.updateBook("Fixture book").join()
            assertNull("The rejected refresh should clear the installed session", store.read())
            assertNull("The signed-out screen should clear the previous account", model.state.value.accountId)
            assertAccountScreenCleared(model.state.value)
        }
    }

    private suspend fun AppViewModel.signIn(email: String = "first@example.test") {
        verifyEmailCode(email, "123456", null).join()
        check(state.value.error == null) { "Fixture sign-in failed: ${state.value.error}" }
        // verifyEmailCode launches an independent refresh. Wait for its completed result.
        if (email == "first@example.test") {
            withTimeout(5_000) { state.first { it.nudges.isNotEmpty() } }
        }
    }

    private suspend fun AppViewModel.showFirstAccount() {
        signIn()
        issueAccountLinkCode().join()
        openGroup("sample-group").join()
        val populated = state.value
        assertEquals(1L, populated.accountId)
        assertEquals("SAMPLE7", populated.accountLinkCode)
        assertNotNull(populated.selectedGroup)
        assertTrue(populated.groups.isNotEmpty())
        assertTrue(populated.nudges.isNotEmpty())
    }

    private fun assertAccountScreenCleared(state: AppUiState) {
        assertEquals(AppUiState(loading = false, accountId = state.accountId), state)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    private fun withModel(
        store: SessionStore = MemorySessionStore(),
        core: DromeCoreClient? = null,
        onLocalDataChanged: suspend () -> Unit = {},
        syncResponse: () -> String = { syncPage() },
        beforeGroupResponse: () -> Unit = {},
        block: suspend (AppViewModel) -> Unit,
    ) = Executors.newSingleThreadExecutor().asCoroutineDispatcher().use { main ->
        Dispatchers.setMain(main)
        try {
            runBlocking {
                val localCore = core ?: MockDromeCore().apply { resetAllData() }
                val owner = object : LocalChallengeOwnerStore {
                    private var id: Long? = null
                    override fun read() = id
                    override suspend fun write(accountId: Long?) { id = accountId }
                }
                val model = withContext(Dispatchers.Main) {
                    val api = DromeApi("http://127.0.0.1:1", fixtureClient(beforeGroupResponse, syncResponse))
                    AppViewModel(localCore, api, store, owner, onLocalDataChanged)
                }
                try {
                    withTimeout(20_000) { block(model) }
                } finally {
                    model.viewModelScope.coroutineContext[Job]?.cancelAndJoin()
                }
            }
        } finally {
            Dispatchers.resetMain()
        }
    }

    private fun failingPullRead() = SyncFixture(beforeRead = { read ->
        // Initial load and local edit succeed before the post-sync read.
        if (read == 3) error("Pull read failed")
    }) { applyStartDateChange() }

    private suspend fun MockDromeCore.applyStartDateChange(): CoreSyncResult {
        setStartDate("2026-07-04")
        return CoreSyncResult(SyncOutcome.APPLIED, 0u)
    }

    private class SyncFixture(
        private val fixture: MockDromeCore = MockDromeCore(),
        private val beforeRead: suspend (Int) -> Unit = {},
        private val applyPage: suspend MockDromeCore.(CoreSyncResponse) -> CoreSyncResult,
    ) : DromeCoreClient by fixture {
        var reads = 0
        override suspend fun dayBoardSnapshot(includeHistory: Boolean): DayBoardSnapshot? {
            reads++
            beforeRead(reads)
            return fixture.dayBoardSnapshot(includeHistory)
        }

        override suspend fun applySyncResponse(localContext: CoreSyncContext, response: CoreSyncResponse) =
            fixture.applyPage(response)
    }

    private fun signedInStore() = MemorySessionStore(SessionTokens(1L, "fixture-access-1", "fixture-refresh-1", 4102444800))

    private class MemorySessionStore(private var session: SessionTokens? = null) : SessionStore {
        override suspend fun read() = session
        override suspend fun replace(tokens: SessionTokens) { session = tokens }
        override suspend fun clear() { session = null }
    }

    private fun syncPage(more: Boolean = false, events: String = "[]") =
        """{"acked_uuids":[],"events":$events,"new_last_server_seq":0,"config":null,"more":$more}"""

    private fun fixtureClient(beforeGroupResponse: () -> Unit, syncResponse: () -> String): OkHttpClient =
        OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            val firstAccount = request.header("Authorization") == "Bearer fixture-access-1"
            val body = when (request.url.encodedPath) {
                "/v1/auth/email/verify", "/v1/account/link" -> {
                    val payload = Buffer().apply { checkNotNull(request.body).writeTo(this) }.readUtf8()
                    val id = if ("second@example.test" in payload) 2 else 1
                    """{"account_id":$id,"access_token":"fixture-access-$id","refresh_token":"fixture-refresh-$id","expires_at_epoch":4102444800}"""
                }
                "/v1/auth/refresh" -> return@addInterceptor Response.Builder()
                    .request(request).protocol(Protocol.HTTP_1_1)
                    .code(401).message("Fixture refresh rejected")
                    .body("""{"error":"bad_refresh","message":"Fixture refresh expired"}""".toResponseBody())
                    .build()
                "/v1/sync" -> syncResponse()
                "/v1/account/link/code" -> """{"link_code":"SAMPLE7"}"""
                "/v1/groups" -> if (firstAccount) {
                    """{"groups":[{"id":"sample-group","name":"Hiking Club","invite_code":"WALK123","member_count":1}]}"""
                } else """{"groups":[]}"""
                "/v1/groups/sample-group" -> {
                    beforeGroupResponse()
                    """{"id":"sample-group","name":"Hiking Club","invite_code":"WALK123","members":[]}"""
                }
                "/v1/nudges" -> if (firstAccount) {
                    """{"nudges":[{"from_display_name":"Sam","group_name":"Hiking Club"}]}"""
                } else """{"nudges":[]}"""
                else -> error("Unexpected fixture path ${request.url.encodedPath}")
            }
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
                .code(200).message("Fixture response").body(body.toResponseBody()).build()
        }.build()
}
