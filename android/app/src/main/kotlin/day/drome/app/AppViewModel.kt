package day.drome.app

import android.app.Application
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import day.drome.core.Challenge
import day.drome.core.ChallengeDraft
import day.drome.core.ChallengeSummary
import day.drome.core.ChugCheck
import day.drome.core.ContainerPreset
import day.drome.core.DayBrief
import day.drome.core.BackfilledDay
import day.drome.core.RevocableTask
import day.drome.core.DromeCoreClient
import day.drome.core.LogResult
import day.drome.core.ShareCardData
import day.drome.core.TodayState
import day.drome.app.account.AccountRepository
import day.drome.app.account.DromeApi
import day.drome.app.account.GroupSummary
import day.drome.app.account.GroupsRepository
import day.drome.app.account.GroupDetail
import day.drome.app.account.LocalChallengeOwnerPreferences
import day.drome.app.account.LocalChallengeOwnerStore
import day.drome.app.account.PendingNudge
import day.drome.app.account.SessionStore
import day.drome.app.account.TokenVault
import day.drome.core.SyncEngine
import day.drome.app.reminders.ReminderScheduler
import day.drome.app.widget.DromeWidget
import androidx.glance.appwidget.updateAll
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

data class AppUiState(
    val loading: Boolean = true,
    val challenge: Challenge? = null,
    val today: TodayState? = null,
    val summary: ChallengeSummary? = null,
    val presets: List<ContainerPreset> = emptyList(),
    val history: List<DayBrief> = emptyList(),
    val accountId: Long? = null,
    val codeRequestedFor: String? = null,
    val groups: List<GroupSummary> = emptyList(),
    val accountLinkCode: String? = null,
    val selectedGroup: GroupDetail? = null,
    val nudges: List<PendingNudge> = emptyList(),
    val error: String? = null,
)

sealed interface AppEvent {
    data class DayCompleted(val date: String) : AppEvent
    data class ChugWarning(val check: ChugCheck) : AppEvent
    data class Message(val text: String) : AppEvent
}

/** UI command surface kept independent from Android lifecycle state for previews and snapshots. */
interface DromeActions {
    fun createChallenge(draft: ChallengeDraft): Any? = null
    fun logWater(ml: Long, confirmChug: Boolean = false): Any? = null
    fun correctWater(ml: Long): Any? = null
    fun logWorkout(minutes: Int, outdoor: Boolean, note: String?): Any? = null
    fun logReading(book: String, pages: Int): Any? = null
    fun logDiet(): Any? = null
    fun logNoJunk(): Any? = null
    fun logPhoto(ref: String?): Any? = null
    fun logExtra(id: String): Any? = null
    fun revokeTask(task: RevocableTask): Any? = null
    fun backfill(day: BackfilledDay): Any? = null
    fun requestEmailCode(email: String): Any? = null
    fun verifyEmailCode(email: String, code: String, linkCode: String? = null): Any? = null
    fun refreshGroups(): Any? = null
    fun createGroup(name: String, displayName: String): Any? = null
    fun joinGroup(code: String, displayName: String): Any? = null
    fun openGroup(id: String): Any? = null
    fun issueAccountLinkCode(): Any? = null
    fun nudge(groupId: String, memberHandle: String): Any? = null
    fun leaveGroup(id: String): Any? = null
    fun signOut(): Any? = null
    suspend fun exportJson(): String = error("Export is unavailable")
    suspend fun shareCard(): ShareCardData = error("Share card is unavailable")
    fun importJson(snapshot: String): Any? = null
    fun resetAllData(): Any? = null
}

class AppViewModel internal constructor(
    private val core: DromeCoreClient,
    private val api: DromeApi,
    sessionStore: SessionStore,
    challengeOwner: LocalChallengeOwnerStore,
    private val onLocalDataChanged: suspend () -> Unit,
) : ViewModel(), DromeActions {
    @JvmOverloads constructor(
        application: Application,
        core: DromeCoreClient = DromeCoreProvider.get(application),
    ) : this(application, core, DromeApi("https://drome.day"))

    internal constructor(application: Application, core: DromeCoreClient, api: DromeApi) : this(
        core, api, TokenVault(application), LocalChallengeOwnerPreferences(application),
        onLocalDataChanged = {
            ReminderScheduler.reschedule(application)
            DromeWidget().updateAll(application)
        },
    )

    private val mutationQueue = Mutex()
    private val account = AccountRepository(api, sessionStore, challengeOwner, core, mutationQueue)
    private val groups = GroupsRepository(api, account)
    private val sync = SyncEngine(core, api, account)
    // Keep each sync in the session that selected its account context.
    private val accountSyncGate = Mutex()
    private var accountActions = SupervisorJob(viewModelScope.coroutineContext[Job])
    private val _state = MutableStateFlow(AppUiState())
    val state = _state.asStateFlow()
    private val _events = MutableSharedFlow<AppEvent>(extraBufferCapacity = 8)
    val events = _events.asSharedFlow()

    private val errors = CoroutineExceptionHandler { _, throwable -> showError(throwable) }

    private fun showError(throwable: Throwable) {
        _state.value = _state.value.copy(loading = false, error = throwable.message ?: "Something went wrong")
    }

    init { refresh() }

    fun refresh() = viewModelScope.launch(errors) {
        mutationQueue.withLock { reload() }
    }

    override fun createChallenge(draft: ChallengeDraft) = mutate {
        core.createChallenge(draft)
        _events.emit(AppEvent.Message("Your challenge is ready."))
    }

    override fun logWater(ml: Long, confirmChug: Boolean) = mutate {
        val check = core.checkChug(ml)
        if (check.warn && !confirmChug) {
            _events.emit(AppEvent.ChugWarning(check))
            return@mutate
        }
        publish(core.logWater(ml), suppressChug = confirmChug)
    }

    override fun correctWater(ml: Long) = mutate { publish(core.adjustWater(-ml.coerceAtLeast(1))) }
    override fun logWorkout(minutes: Int, outdoor: Boolean, note: String?) = mutate {
        publish(core.logWorkout(minutes, outdoor, note))
    }
    override fun logReading(book: String, pages: Int) = mutate { publish(core.logReading(book, pages)) }
    override fun logDiet() = mutate { publish(core.logDiet()) }
    override fun logNoJunk() = mutate { publish(core.logNoJunk()) }
    override fun logPhoto(ref: String?) = mutate { publish(core.logPhoto(ref)) }
    override fun logExtra(id: String) = mutate { publish(core.logExtra(id)) }
    override fun revokeTask(task: RevocableTask) = mutate {
        val result = core.revokeTask(checkNotNull(core.today().date), task)
        publish(result)
    }
    override fun backfill(day: BackfilledDay) = mutate { core.backfill(listOf(day)) }
    fun updateWaterGoal(ml: Long) = mutate { core.setWaterGoal(ml) }
    fun updateBook(book: String) = mutate { core.setCurrentBook(book) }
    fun updateDiet(description: String) = mutate { core.setDietDescription(description) }

    override fun requestEmailCode(email: String) = viewModelScope.launch(errors) {
        account.requestCode(email)
        _state.value = _state.value.copy(codeRequestedFor = email.trim(), error = null)
        _events.emit(AppEvent.Message("Check your email for a six-digit code."))
    }

    override fun verifyEmailCode(email: String, code: String, linkCode: String?) = viewModelScope.launch(errors) {
        accountSyncGate.withLock {
            val session = try {
                if (linkCode.isNullOrBlank()) account.verify(email, code) else account.attach(linkCode, email, code)
            } catch (error: AccountRepository.LocalChallengeAccountMismatch) {
                // The code was consumed. Return to email entry so the owner can sign in.
                mutationQueue.withLock {
                    _state.value = _state.value.copy(codeRequestedFor = null, error = error.message)
                }
                return@withLock
            }
            setAccount(session.accountId, replaceSession = true)
            syncAndRefresh(session.accountId, signingIn = true)
        }
    }

    override fun issueAccountLinkCode() = accountAction {
        val linkCode = account.issueLinkCode()
        _state.value = _state.value.copy(accountLinkCode = linkCode)
    }

    override fun signOut() = viewModelScope.launch(errors) {
        accountSyncGate.withLock {
            mutationQueue.withLock {
                account.signOut()
                setAccount(null, replaceSession = true)
            }
        }
    }

    override fun refreshGroups() = accountAction {
        val groupList = groups.list()
        val nudges = groups.pendingNudges()
        _state.value = _state.value.copy(groups = groupList, nudges = nudges)
    }

    override fun createGroup(name: String, displayName: String) = accountAction {
        groups.create(name, displayName)
        val groupList = groups.list()
        _state.value = _state.value.copy(groups = groupList)
    }

    override fun joinGroup(code: String, displayName: String) = accountAction {
        groups.join(code, displayName)
        val groupList = groups.list()
        _state.value = _state.value.copy(groups = groupList)
    }

    override fun openGroup(id: String) = accountAction {
        val group = groups.detail(id)
        _state.value = _state.value.copy(selectedGroup = group)
    }

    override fun nudge(groupId: String, memberHandle: String) = accountAction {
        groups.nudge(groupId, memberHandle)
        _events.emit(AppEvent.Message("Supportive nudge sent."))
    }

    override fun leaveGroup(id: String) = accountAction {
        groups.leave(id)
        val groupList = groups.list()
        _state.value = _state.value.copy(groups = groupList, selectedGroup = null)
    }

    override suspend fun exportJson(): String = mutationQueue.withLock { core.exportJson() }
    suspend fun exportCsv(): String = mutationQueue.withLock { core.exportCsv() }
    override suspend fun shareCard() = mutationQueue.withLock {
        val date = core.today().date
        core.shareCard(date)
    }
    override fun importJson(snapshot: String) = mutate {
        core.importJson(snapshot)
        _events.emit(AppEvent.Message("Backup restored."))
    }
    override fun resetAllData() = mutate {
        account.resetLocalData()
        _events.emit(AppEvent.Message("Local data reset."))
    }

    private fun accountAction(block: suspend () -> Unit) = viewModelScope.launch(accountActions + errors) {
        if (_state.value.accountId == null) return@launch
        try {
            block()
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            ensureActive()
            val session = account.current()
            ensureActive()
            if (session == null) setAccount(null) else throw error
        }
    }

    private fun setAccount(accountId: Long?, replaceSession: Boolean = false) {
        val current = _state.value
        val accountChanged = current.accountId != accountId
        if (!replaceSession && !accountChanged) return
        // A new sign-in can replace a session even when the account ID stays the same.
        accountActions.cancel()
        accountActions = SupervisorJob(viewModelScope.coroutineContext[Job])
        val screenState = if (accountChanged) {
            current.copy(
                groups = emptyList(),
                accountLinkCode = null,
                selectedGroup = null,
                nudges = emptyList(),
            )
        } else current
        _state.value = screenState.copy(accountId = accountId, codeRequestedFor = null, error = null)
    }

    private fun mutate(block: suspend () -> Unit) = viewModelScope.launch(errors) {
        mutationQueue.withLock {
            block()
            reload()
        }
        onLocalDataChanged()
        accountSyncGate.withLock {
            val session = account.current()
            if (session == null) setAccount(null) else syncAndRefresh(session.accountId, signingIn = false)
        }
    }

    // Both callers hold accountSyncGate. Keep the network exchange outside mutationQueue.
    private suspend fun syncAndRefresh(accountId: Long, signingIn: Boolean) {
        var applied = false
        val syncFailure = failureOf {
            sync.syncNow("account:$accountId") { applied = true }
        }
        currentCoroutineContext().ensureActive()
        setAccount(account.current()?.accountId)
        val signInFailure = syncFailure.takeIf { signingIn }
        val signedInNormally = signingIn && syncFailure == null
        if (signedInNormally) refreshGroups()

        // Publish read failures in order too. A newer edit or refresh can finish during notification.
        val readFailure = if (applied || signedInNormally) {
            mutationQueue.withLock {
                failureOf { reload(foreground = signingIn) }?.also(::showError)
            }
        } else null
        signInFailure?.let(::showError)
        if (applied) {
            currentCoroutineContext().ensureActive()
            val notificationFailure = failureOf { onLocalDataChanged() }
            if (notificationFailure != null) {
                val primary = readFailure ?: signInFailure ?: throw notificationFailure
                primary.addSuppressed(notificationFailure)
            }
        }
    }

    private inline fun failureOf(block: () -> Unit): Exception? = try {
        block()
        null
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (error: Exception) {
        error
    }

    private suspend fun publish(result: LogResult, suppressChug: Boolean = false) {
        result.revokedPhotoRefs.forEach { ref -> runCatching { java.io.File(ref).delete() } }
        if (!suppressChug) result.chugWarning?.let { _events.emit(AppEvent.ChugWarning(it)) }
        if (result.dayBecameComplete) _events.emit(AppEvent.DayCompleted(result.dayState.date))
    }

    private suspend fun reload(foreground: Boolean = true) {
        if (foreground) _state.value = _state.value.copy(loading = true, error = null)
        val board = core.dayBoardSnapshot(includeHistory = true)
        setAccount(account.current()?.accountId)
        _state.value = _state.value.copy(
            loading = false,
            challenge = board?.challenge,
            today = board?.today,
            summary = board?.summary,
            presets = board?.presets.orEmpty(),
            history = board?.history.orEmpty(),
        )
    }
}
