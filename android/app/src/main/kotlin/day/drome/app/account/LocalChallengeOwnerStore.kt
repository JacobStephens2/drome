package day.drome.app.account

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal interface LocalChallengeOwnerStore {
    fun read(): Long?
    suspend fun write(accountId: Long?)
}

internal class LocalChallengeOwnerPreferences(context: Context) : LocalChallengeOwnerStore {
    // Android's backup rules exclude SharedPreferences. This opaque ID stays on the device.
    private val preferences = context.getSharedPreferences("local-challenge-owner", Context.MODE_PRIVATE)
    private val ownerKey = "account-id"

    override fun read(): Long? =
        if (preferences.contains(ownerKey)) preferences.getLong(ownerKey, 0) else null

    override suspend fun write(accountId: Long?) = withContext(Dispatchers.IO) {
        val edit = preferences.edit()
        if (accountId == null) edit.remove(ownerKey) else edit.putLong(ownerKey, accountId)
        check(edit.commit()) { "Couldn't save the local challenge owner. Please try again." }
    }
}
