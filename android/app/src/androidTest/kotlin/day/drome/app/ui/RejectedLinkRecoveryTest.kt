package day.drome.app.ui

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import day.drome.app.AppUiState
import day.drome.app.DromeActions
import day.drome.app.DromeTheme
import org.junit.Rule
import org.junit.Test

class RejectedLinkRecoveryTest {
    @get:Rule val compose = createComposeRule()

    @Test fun aNewEmailAttemptStartsWithoutConsumedCodes() {
        val state = mutableStateOf(AppUiState(codeRequestedFor = "other@example.test"))
        val model = object : DromeActions {
            override fun verifyEmailCode(email: String, code: String, linkCode: String?) {
                state.value = state.value.copy(codeRequestedFor = null, error = "Sign in with the owning account.")
            }
            override fun requestEmailCode(email: String) {
                state.value = state.value.copy(codeRequestedFor = email, error = null)
            }
        }
        compose.setContent { DromeTheme { GroupsScreen(state.value, model) } }
        compose.onAllNodes(hasSetTextAction())[1].performTextInput("123456")
        compose.onAllNodes(hasSetTextAction())[2].performTextInput("LINK123")
        compose.onNodeWithText("Attach and sync").performClick()
        compose.onAllNodes(hasSetTextAction())[0].performTextInput("owner@example.test")
        compose.onNodeWithText("Email me a code").performClick()
        compose.onNodeWithText("Attach and sync").assertDoesNotExist()
        compose.onNodeWithText("Verify and sync").assertIsNotEnabled()
    }
}
