package day.drome.app.account

import day.drome.core.CoreSyncPreparation
import day.drome.core.DromeCoreClient
import day.drome.core.MockDromeCore
import day.drome.core.SyncEngine
import day.drome.core.SyncTransport
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class AccountRepositoryTest {
    private val server = MockWebServer()
    private val expired = SessionTokens(1L, "old-access", "old-refresh", 0L)

    @Before fun startServer() = server.start()
    @After fun stopServer() = server.shutdown()

    @Test fun signInKeepsTheLocalChallengeOwnerAfterSignOut() = runTest {
        val owner = MemoryOwnerStore()
        val account = repo(MemoryStore(), owner)
        enqueueSession(1L)

        assertEquals(1L, account.verify("owner@example.test", "123456").accountId)
        account.signOut()

        assertNull(account.current())
        assertEquals(1L, owner.read())
    }

    @Test fun differentAccountCannotKeepASessionForAnOwnedChallenge() = runTest {
        val owner = MemoryOwnerStore(1L)
        val core = MockDromeCore()
        val account = repo(MemoryStore(), owner, core)
        enqueueSession(2L)

        val failure = runCatching { account.verify("other@example.test", "123456") }.exceptionOrNull()

        assertTrue(failure is AccountRepository.LocalChallengeAccountMismatch)
        assertNull(account.current())
        assertNull(account.validAccessToken())
        assertNotNull(core.activeChallenge())
        assertEquals(1L, owner.read())

        enqueueSession(1L)
        assertEquals(1L, account.verify("owner@example.test", "123456").accountId)
        assertEquals("test-access", account.validAccessToken())
    }

    @Test fun accountLinkChecksTheChallengeOwnerBeforeKeepingTheSession() = runTest {
        val owner = MemoryOwnerStore(1L)
        val account = repo(MemoryStore(), owner)
        enqueueSession(2L)

        val failure = runCatching { account.attach("LINKCODE", "other@example.test", "123456") }.exceptionOrNull()

        assertTrue(failure is AccountRepository.LocalChallengeAccountMismatch)
        assertNull(account.current())
        assertEquals(1L, owner.read())
    }

    @Test fun signOutThenAnotherEmailVerificationDoesNotStartASyncRoundTrip() = runTest {
        val owner = MemoryOwnerStore()
        val core = coreThatRefusesToPrepareSync()
        val account = repo(MemoryStore(), owner, core)
        enqueueSession(1L)

        assertEquals(1L, account.verify("owner@example.test", "123456").accountId)
        account.signOut()
        enqueueSession(2L)
        val failure = runCatching { account.verify("other@example.test", "654321") }.exceptionOrNull()

        assertTrue(failure is AccountRepository.LocalChallengeAccountMismatch)
        assertFalse(syncRoundTrip(core, account, "account:2"))
        assertNull(account.current())
        assertNull(account.validAccessToken())
        assertEquals(1L, owner.read())
        assertNotNull(core.activeChallenge())
        assertEquals(
            listOf("/v1/auth/email/verify", "/v1/auth/email/verify"),
            (0 until server.requestCount).map { server.takeRequest().path },
        )
    }

    @Test fun signOutThenAccountLinkAttachDoesNotStartASyncRoundTrip() = runTest {
        val owner = MemoryOwnerStore()
        val core = coreThatRefusesToPrepareSync()
        val account = repo(MemoryStore(), owner, core)
        enqueueSession(1L)

        assertEquals(1L, account.verify("owner@example.test", "123456").accountId)
        account.signOut()
        enqueueSession(2L)
        val failure = runCatching { account.attach("LINKCODE", "other@example.test", "654321") }.exceptionOrNull()

        assertTrue(failure is AccountRepository.LocalChallengeAccountMismatch)
        assertFalse(syncRoundTrip(core, account, "account:2"))
        assertNull(account.current())
        assertNull(account.validAccessToken())
        assertEquals(1L, owner.read())
        assertNotNull(core.activeChallenge())
        assertEquals(
            listOf("/v1/auth/email/verify", "/v1/account/link"),
            (0 until server.requestCount).map { server.takeRequest().path },
        )
    }

    @Test fun existingSessionRecordsTheOwnerOnRestore() = runTest {
        val owner = MemoryOwnerStore()
        val account = repo(MemoryStore(expired), owner)

        assertEquals(expired, account.current())
        assertEquals(expired.accountId, owner.read())
    }

    @Test fun failedSessionSaveLeavesAnUnownedChallengeUnowned() = runTest {
        val owner = MemoryOwnerStore()
        val core = MockDromeCore()
        val vault = object : SessionStore {
            override suspend fun read(): SessionTokens? = null
            override suspend fun replace(tokens: SessionTokens) { error("Keystore write failed") }
            override suspend fun clear() = Unit
        }
        val account = AccountRepository(DromeApi(server.url("/").toString()), vault, owner, core)
        enqueueSession(1L)
        val failure = runCatching { account.verify("fixture@example.test", "123456") }.exceptionOrNull()
        assertEquals("Keystore write failed", failure?.message)
        assertNull(account.current())
        assertNotNull(core.activeChallenge())
        assertNull(owner.read())
    }

    @Test fun failedSessionPersistenceDoesNotClaimTheLocalChallenge() = runTest {
        val owner = object : LocalChallengeOwnerStore {
            private var accountId: Long? = null

            override fun read() = accountId
            override suspend fun write(accountId: Long?) {
                this.accountId = accountId
                if (accountId != null) error("Owner storage failed")
            }
        }
        val core = MockDromeCore()
        val account = AccountRepository(DromeApi(server.url("/").toString()), MemoryStore(), owner, core)
        enqueueSession(2L)

        val failure = runCatching { account.verify("first@example.test", "123456") }.exceptionOrNull()

        assertEquals("Owner storage failed", failure?.message)
        assertNull(account.current())
        assertNotNull(core.activeChallenge())
        assertNull(owner.read())
    }

    @Test fun signedOutStartOverReleasesTheOwnerAfterWipingTheChallenge() = runTest {
        val owner = MemoryOwnerStore(1L)
        val core = MockDromeCore()
        val account = repo(MemoryStore(), owner, core)

        account.resetLocalData()

        assertNull(core.activeChallenge())
        assertNull(owner.read())

        enqueueSession(2L)
        assertEquals(2L, account.verify("new@example.test", "123456").accountId)
        assertEquals(2L, owner.read())
    }

    @Test fun signedInStartOverKeepsTheOwner() = runTest {
        val owner = MemoryOwnerStore(1L)
        val core = MockDromeCore()
        val account = repo(MemoryStore(expired), owner, core)

        account.resetLocalData()

        assertNull(core.activeChallenge())
        assertEquals(1L, owner.read())
        assertEquals(expired, account.current())
    }

    @Test fun failedStartOverKeepsTheOwner() = runTest {
        val owner = MemoryOwnerStore(1L)
        val core = object : DromeCoreClient by MockDromeCore() {
            override suspend fun resetAllData() = error("Reset failed")
        }
        val account = repo(MemoryStore(), owner, core)

        val failure = runCatching { account.resetLocalData() }.exceptionOrNull()

        assertEquals("Reset failed", failure?.message)
        assertNotNull(core.activeChallenge())
        assertEquals(1L, owner.read())
    }

    @Test fun transientRefreshFailureDoesNotSignOut() = runTest {
        server.enqueue(
            MockResponse()
                .setResponseCode(500)
                .setBody("""{"error":"internal","message":"internal server error"}"""),
        )
        val store = MemoryStore(expired)
        val token = repo(store).validAccessToken()

        assertNull(token)
        assertEquals(expired, store.session)
    }

    @Test fun rejectedRefreshSignsOutLocally() = runTest {
        server.enqueue(
            MockResponse()
                .setResponseCode(401)
                .setBody("""{"error":"bad_refresh","message":"unknown or expired refresh token"}"""),
        )
        val store = MemoryStore(expired)
        val token = repo(store).validAccessToken()

        assertNull(token)
        assertNull(store.session)
    }

    @Test fun invalidGrantRefreshSignsOutLocally() = runTest {
        server.enqueue(
            MockResponse()
                .setResponseCode(400)
                .setBody("""{"error":"invalid_grant","message":"refresh token rejected"}"""),
        )
        val store = MemoryStore(expired)
        val token = repo(store).validAccessToken()

        assertNull(token)
        assertNull(store.session)
    }

    @Test fun offlineRefreshLeavesTheSession() = runTest {
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START))
        val store = MemoryStore(expired)
        val token = repo(store).validAccessToken()

        assertNull(token)
        assertEquals(expired, store.session)
    }

    @Test fun rateLimitedRefreshLeavesTheSession() = runTest {
        server.enqueue(
            MockResponse()
                .setResponseCode(429)
                .setBody("""{"error":"rate_limited","message":"too many requests"}"""),
        )
        val store = MemoryStore(expired)
        val token = repo(store).validAccessToken()

        assertNull(token)
        assertEquals(expired, store.session)
    }

    @Test fun successfulRefreshReplacesTheSession() = runTest {
        server.enqueue(
            MockResponse().setBody(
                """{"account_id":1,"access_token":"new-access","refresh_token":"new-refresh","expires_at_epoch":4102444800}""",
            ),
        )
        val store = MemoryStore(expired)
        val token = repo(store).validAccessToken()

        assertEquals("new-access", token)
        assertEquals(SessionTokens(1L, "new-access", "new-refresh", 4102444800L), store.session)
    }

    @Test fun unexpiredAccessTokenSkipsRefresh() = runTest {
        val live = SessionTokens(1L, "live-access", "live-refresh", Long.MAX_VALUE / 2)
        val store = MemoryStore(live)

        assertEquals("live-access", repo(store).validAccessToken())
        assertEquals(0, server.requestCount)
        assertEquals(live, store.session)
    }

    private fun enqueueSession(accountId: Long) {
        server.enqueue(
            MockResponse().setBody(
                """{"account_id":$accountId,"access_token":"test-access","refresh_token":"test-refresh","expires_at_epoch":4102444800}""",
            ),
        )
    }

    private fun repo(
        store: MemoryStore,
        owner: MemoryOwnerStore = MemoryOwnerStore(),
        core: DromeCoreClient = MockDromeCore(),
    ) = AccountRepository(DromeApi(server.url("/").toString()), store, owner, core)

    private fun coreThatRefusesToPrepareSync() = object : DromeCoreClient by MockDromeCore() {
        override suspend fun prepareSync(context: String, limit: Int): CoreSyncPreparation =
            error("sync round-trip started for $context")
    }

    private suspend fun syncRoundTrip(core: DromeCoreClient, account: AccountRepository, context: String) =
        SyncEngine(core, SyncTransport { _, _ -> error("sync round-trip started") }, account).syncNow(context)
}

private class MemoryStore(var session: SessionTokens? = null) : SessionStore {
    override suspend fun read() = session
    override suspend fun replace(tokens: SessionTokens) {
        session = tokens
    }
    override suspend fun clear() {
        session = null
    }
}

private class MemoryOwnerStore(private var accountId: Long? = null) : LocalChallengeOwnerStore {
    override fun read() = accountId
    override suspend fun write(accountId: Long?) {
        this.accountId = accountId
    }
}
