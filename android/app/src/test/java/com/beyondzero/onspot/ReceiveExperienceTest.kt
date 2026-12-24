package com.beyondzero.onspot

import android.Manifest
import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.printToString
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import com.beyondzero.onspot.data.notify.RichNotifications
import com.beyondzero.onspot.domain.model.Device
import com.beyondzero.onspot.domain.model.TransferRecord
import com.beyondzero.onspot.domain.model.TransferState
import com.beyondzero.onspot.domain.model.TransferType
import com.beyondzero.onspot.presentation.home.IncomingBanner
import com.github.takahirom.roborazzi.captureRoboImage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Receiving: the in-app banner's arrive → land → leave cycle, and what the notifications contain. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ReceiveExperienceTest {
    @get:Rule val rule = createComposeRule()
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val pixel = Device("10.0.0.9", "Pixel 9", true, avatarIndex = 5)

    @Before fun grant() { org.robolectric.shadows.ShadowLog.stream = System.out; shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS) }

    private fun rec(id: String, name: String, state: TransferState, bytes: Long = 0, size: Long = 8_000_000, type: TransferType = TransferType.FILE, text: String? = null) =
        TransferRecord(
            id = id, deviceId = pixel.id, deviceName = pixel.name, fileName = name, sizeInBytes = size, state = state,
            isIncoming = true, progress = if (size > 0) bytes.toFloat() / size else 0f, bytes = bytes, type = type, textContent = text,
            localUri = if (state == TransferState.COMPLETED && type == TransferType.FILE) "content://media/external/file/$id" else null,
            timestamp = System.currentTimeMillis() + 1000
        )

    private fun frames(n: Int) = repeat(n) { rule.mainClock.advanceTimeByFrame(); rule.waitForIdle() }

    @Test
    fun `banner drops in while files arrive, lands with a tick, then leaves`() {
        var list by mutableStateOf(listOf<TransferRecord>())
        rule.mainClock.autoAdvance = false
        rule.setContent {
            MaterialTheme {
                Box(Modifier.width(380.dp).height(130.dp).background(Color(0xFFF2F4F8)).padding(12.dp)) {
                    IncomingBanner(list, listOf(pixel), viewingPeer = null, onCopy = {}, onOpenFile = {}, onOpen = {}, modifier = Modifier.fillMaxWidth())
                }
            }
        }
        frames(5)
        rule.runOnIdle { list = listOf(rec("a", "IMG_0412.jpg", TransferState.TRANSFERRING, 1_000_000), rec("b", "IMG_0413.jpg", TransferState.PENDING)) }
        frames(30)
        rule.runOnIdle { list = listOf(rec("a", "IMG_0412.jpg", TransferState.COMPLETED, 8_000_000), rec("b", "IMG_0413.jpg", TransferState.TRANSFERRING, 3_000_000)) }
        frames(30)
        rule.onNodeWithText("Pixel 9 is sending you 2 files").assertExists()
        rule.onRoot().captureRoboImage("build/anim/r1-receiving.png")
        rule.runOnIdle { list = listOf(rec("a", "IMG_0412.jpg", TransferState.COMPLETED, 8_000_000), rec("b", "IMG_0413.jpg", TransferState.COMPLETED, 8_000_000)) }
        frames(30)
        rule.onNodeWithText("Received from Pixel 9").assertExists()
        rule.onRoot().captureRoboImage("build/anim/r2-received.png")
        frames(300) // 4 s hold + slide away
        rule.onNodeWithText("Received from Pixel 9").assertDoesNotExist()
    }

    @Test
    fun `a message shows as a banner with its text`() {
        var list by mutableStateOf(listOf<TransferRecord>())
        rule.mainClock.autoAdvance = false
        rule.setContent {
            MaterialTheme {
                Box(Modifier.width(380.dp).height(120.dp).background(Color(0xFFF2F4F8)).padding(12.dp)) {
                    IncomingBanner(list, listOf(pixel), viewingPeer = null, onCopy = {}, onOpenFile = {}, onOpen = {}, modifier = Modifier.fillMaxWidth())
                }
            }
        }
        frames(5)
        rule.runOnIdle { list = listOf(rec("m", "Message", TransferState.COMPLETED, type = TransferType.TEXT, text = "Meeting moved to 4:30 — bring the prototype!", size = 44)) }
        frames(40)
        rule.onNodeWithText("Meeting moved to 4:30 — bring the prototype!").assertExists()
        rule.onRoot().captureRoboImage("build/anim/r3-message.png")
    }

    @Test
    fun `no banner for the chat you are already looking at`() {
        rule.setContent {
            IncomingBanner(listOf(rec("a", "a.pdf", TransferState.TRANSFERRING, 10)), listOf(pixel), viewingPeer = "Pixel 9", onCopy = {}, onOpenFile = {}, onOpen = {})
        }
        rule.waitForIdle()
        rule.onNodeWithText("Pixel 9 is sending you a file").assertDoesNotExist()
    }

    private fun posted(): List<Notification> = shadowOf(context.getSystemService(NotificationManager::class.java)).allNotifications

    @Test
    fun `files from one device collect into one notification with the sender's picture`() {
        RichNotifications.fileReceived(context, rec("f1", "report.pdf", TransferState.COMPLETED, 8_000_000), pixel)
        var n = posted().single()
        assertEquals("Pixel 9 sent you a file", n.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertNotNull("sender picture", n.getLargeIcon())
        assertEquals(listOf("Open", "Share"), n.actions.map { it.title.toString() })

        RichNotifications.fileReceived(context, rec("f2", "notes.txt", TransferState.COMPLETED, 1000, 1000), pixel)
        RichNotifications.fileReceived(context, rec("f3", "photo.jpg", TransferState.COMPLETED, 2000, 2000), pixel)
        n = posted().single() // updated in place, not three notifications
        assertEquals("Pixel 9 sent you 3 files", n.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        val lines = n.extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)!!.map { it.toString() }
        assertTrue(lines.toString(), lines.first().startsWith("photo.jpg") && lines.any { it.startsWith("report.pdf") })
    }

    @Test
    fun `messages read like a chat, with a Copy button`() {
        RichNotifications.messageReceived(context, rec("t1", "Message", TransferState.COMPLETED, type = TransferType.TEXT, text = "Hi!", size = 3), pixel, "My Phone")
        RichNotifications.messageReceived(context, rec("t2", "Message", TransferState.COMPLETED, type = TransferType.TEXT, text = "Are you there?", size = 14), pixel, "My Phone")
        val n = posted().single()
        val msgs = n.extras.getParcelableArray(Notification.EXTRA_MESSAGES)!!
        assertEquals(2, msgs.size)
        assertEquals("Copy", n.actions.single().title.toString())
        assertEquals(Notification.MessagingStyle::class.java.name, n.extras.getString(Notification.EXTRA_TEMPLATE))
    }

    @Test
    fun `pairing shows the code big, with the requester's picture`() {
        RichNotifications.pairRequest(context, "Office PC", "482913", null, 77)
        val n = posted().single()
        assertTrue(n.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString().contains("482 913"))
        assertNotNull(n.getLargeIcon())
    }
}
