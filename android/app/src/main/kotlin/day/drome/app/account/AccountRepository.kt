package day.drome.app.account

import day.drome.core.AccessTokenProvider
import day.drome.core.DromeCoreClient
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.time.Instant

class AccountRepository internal constructor(
    private val api: DromeApi,
    private val vault: SessionStore,
    private val owner: LocalChallengeOwnerStore,
    private val core: DromeCoreClient,
    private val challengeMutationGate: Mutex = Mutex(),
) : AccessTokenProvider {
    private val sessionGate = Mutex()

    internal class LocalChallengeAccountMismatch : Exception(
        "This phone has challenge data linked to a different account. " +
            "Sign in with that account, or use Start over in Settings.",
    )

    suspend fun current(): SessionTokens? {
        val session = vault.read() ?: return null
        if (owner.read() != null) return session
        return sessionGate.withLock { readSessionAndRecordOwner() }
    }

    suspend fun requestCode(email: String) = api.requestEmailCode(email.trim())

    suspend fun verify(email: String, code: String): SessionTokens =
        keepSession(api.verifyEmailCode(email.trim(), code.trim()))

    suspend fun attach(linkCode: String, email: String, code: String): SessionTokens =
        keepSession(api.attachEmail(linkCode, email.trim(), code.trim()))

    private suspend fun keepSession(session: SessionTokens): SessionTokens = challengeMutationGate.withLock {
        sessionGate.withLock {
            val ownerId = owner.read() ?: readSessionAndRecordOwner()?.accountId
            if (ownerId != null && ownerId != session.accountId && core.activeChallenge() != null) {
                throw LocalChallengeAccountMismatch()
            }
            val ownerChanged = ownerId != session.accountId
            try {
                // Bind the challenge before sync or any other caller can use the new session.
                if (ownerChanged) owner.write(session.accountId)
                vault.replace(session)
            } catch (error: Exception) {
                if (ownerChanged) withContext(NonCancellable) {
                    runCatching { owner.write(ownerId) }.onFailure(error::addSuppressed)
                }
                throw error
            }
            session
        }
    }

    suspend fun issueLinkCode(): String =
        api.issueLinkCode(checkNotNull(validAccessToken()) { "Sign in before issuing a link code" })

    override suspend fun validAccessToken(): String? = sessionGate.withLock {
        val current = readSessionAndRecordOwner() ?: return@withLock null
        if (current.expiresAtEpoch > Instant.now().epochSecond + 60) return@withLock current.accessToken
        try {
            val rotated = api.refresh(current.refreshToken)
            vault.replace(rotated)
            rotated.accessToken
        } catch (error: CancellationException) {
            throw error
        } catch (error: DromeApiException.Unauthorized) {
            vault.clear()
            null
        } catch (_: Exception) {
            null
        }
    }

    suspend fun signOut() = sessionGate.withLock {
        readSessionAndRecordOwner()
        vault.clear()
    }

    internal suspend fun resetLocalData() = sessionGate.withLock {
        val session = readSessionAndRecordOwner()
        core.resetAllData()
        // A signed-in reset can recover the account's history on the next sync.
        if (session == null && owner.read() != null) owner.write(null)
    }

    private suspend fun readSessionAndRecordOwner(): SessionTokens? = vault.read()?.also { session ->
        // Sessions from earlier builds already own this device's challenge.
        if (owner.read() == null) owner.write(session.accountId)
    }
}
