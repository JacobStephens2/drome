package day.drome.app

import android.app.Application
import androidx.lifecycle.viewModelScope
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import day.drome.app.account.DromeApi
import day.drome.core.DromeCoreClient
import day.drome.core.LogResult
import day.drome.core.MockDromeCore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class OfflineChallengeTest {
    @Test fun localLoggingDoesNotWaitForEmailVerification() = runBlocking {
        val verifyStarted = CountDownLatch(1)
        val finishVerification = CountDownLatch(1)
        val waterLogged = CountDownLatch(1)
        val delegate = MockDromeCore()
        val core = object : DromeCoreClient by delegate {
            override suspend fun logWater(ml: Long, effectiveDate: String?): LogResult {
                val result = delegate.logWater(ml, effectiveDate)
                waterLogged.countDown()
                return result
            }
        }
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            verifyStarted.countDown()
            check(finishVerification.await(10, TimeUnit.SECONDS))
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                .code(401).message("Fixture rejection").body("{}".toResponseBody()).build()
        }.build()
        val model = withContext(Dispatchers.Main) {
            val app = ApplicationProvider.getApplicationContext<Application>()
            AppViewModel(app, core, DromeApi("http://127.0.0.1:1", client))
        }
        try {
            withContext(Dispatchers.Main) { model.verifyEmailCode("fixture@example.test", "123456") }
            assertTrue("Mock verification did not begin", verifyStarted.await(5, TimeUnit.SECONDS))
            withContext(Dispatchers.Main) { model.logWater(100) }
            assertTrue("Pending verification blocked local logging", waterLogged.await(2, TimeUnit.SECONDS))
        } finally {
            finishVerification.countDown()
            withContext(Dispatchers.Main) { model.viewModelScope.cancel() }
        }
    }
}
