package com.beyondzero.onspot

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import com.beyondzero.onspot.domain.model.TransferState
import com.beyondzero.onspot.presentation.home.ActivityRing
import com.beyondzero.onspot.presentation.home.FileBadge
import com.beyondzero.onspot.presentation.home.Outcome
import com.beyondzero.onspot.presentation.home.TransferProgress
import com.beyondzero.onspot.presentation.home.flowLight
import com.beyondzero.onspot.presentation.home.glide
import com.beyondzero.onspot.presentation.home.sendGlow
import com.github.takahirom.roborazzi.captureRoboImage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** The transfer animations: smooth progress, the finish sequence, and nothing shown for old items. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TransferMotionTest {
    @get:Rule val rule = createComposeRule()

    private fun frames(n: Int) = repeat(n) { rule.mainClock.advanceTimeByFrame() }

    @Test
    fun `progress reported in steps moves every frame, forwards only, at an even speed`() {
        var target by mutableFloatStateOf(0f)
        val seen = mutableListOf<Float>()
        rule.mainClock.autoAdvance = false
        rule.setContent { val v = glide(target); SideEffect { seen += v } }
        // Progress arrives every ~150 ms in 3% steps, like a real transfer.
        for (step in 1..20) {
            rule.runOnIdle { target = step * 0.03f }
            frames(9)
        }
        val moving = seen.drop(30).zipWithNext { a, b -> b - a }
        assertTrue("never goes backwards", moving.all { it >= -0.0001f })
        assertTrue("moves on (almost) every frame: ${moving.count { it > 0 }} of ${moving.size}", moving.count { it > 0 } > moving.size * 0.9)
        val max = moving.maxOrNull() ?: 0f
        assertTrue("no jumps: largest frame step $max", max < 0.012f)
    }

    @Test
    fun `a finished transfer fills, holds, then folds its bar away`() {
        var state by mutableStateOf(TransferState.PENDING)
        var progress by mutableFloatStateOf(0f)
        rule.mainClock.autoAdvance = false
        rule.setContent {
            Column(Modifier.width(300.dp).testTag("p")) { TransferProgress(state, progress) }
        }
        frames(20)
        assertTrue("waiting shows a bar", rule.onNodeWithTag("p").getBoundsInRoot().height.value > 4f)
        state = TransferState.TRANSFERRING
        for (i in 1..10) { progress = i / 10f; frames(9) }
        state = TransferState.COMPLETED
        frames(20)
        assertTrue("still visible right after finishing", rule.onNodeWithTag("p").getBoundsInRoot().height.value > 4f)
        frames(90) // 850 ms hold + fold
        assertEquals(0f, rule.onNodeWithTag("p").getBoundsInRoot().height.value, 0.5f)
    }

    @Test
    fun `items that were already done never show a bar`() {
        rule.setContent { Column(Modifier.width(300.dp).testTag("p")) { TransferProgress(TransferState.COMPLETED, 1f) } }
        rule.waitForIdle()
        assertEquals(0f, rule.onNodeWithTag("p").getBoundsInRoot().height.value, 0.5f)
    }

    /** Snapshots of a send in flight and right after it finished, for eyeballing (build/anim/…). */
    @Test
    fun `snapshots of a send`() {
        var state by mutableStateOf(TransferState.TRANSFERRING)
        var progress by mutableFloatStateOf(0f)
        var busy by mutableStateOf(true)
        var outcome by mutableStateOf<Outcome?>(null)
        rule.mainClock.autoAdvance = false
        rule.setContent {
            MaterialTheme {
                Column(Modifier.background(Color(0xFFF2F4F8)).padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.size(78.dp), contentAlignment = Alignment.Center) {
                            ActivityRing(busy, progress, outcome, Modifier.fillMaxSize(), track = Color(0xFFDDE3EC))
                            Box(Modifier.size(64.dp).clip(RoundedCornerShape(50)).background(Color(0xFFFFB86B)))
                        }
                        Spacer(Modifier.width(14.dp))
                        Text(if (busy) "Pixel 9 · ${(glide(progress) * 100).toInt()}%" else "Pixel 9 · Sent")
                    }
                    Column(
                        Modifier.width(280.dp).sendGlow(state == TransferState.TRANSFERRING, 20.dp)
                            .background(Color.White, RoundedCornerShape(20.dp)).padding(10.dp)
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Box(Modifier.clip(RoundedCornerShape(30)).flowLight(state == TransferState.TRANSFERRING, up = true)) { FileBadge("Project-Demo.mp4", size = 38.dp) }
                            Spacer(Modifier.width(10.dp))
                            Text("Project-Demo.mp4")
                        }
                        TransferProgress(state, progress)
                    }
                }
            }
        }
        for (i in 1..6) { progress = i * 0.07f; frames(9) }
        rule.onRoot().captureRoboImage("build/anim/1-sending.png")
        for (i in 7..14) { progress = i * 0.07f; frames(9) }
        progress = 1f; state = TransferState.COMPLETED; busy = false; outcome = Outcome.SENT
        frames(14)
        rule.onRoot().captureRoboImage("build/anim/2-just-done.png")
        frames(120)
        rule.onRoot().captureRoboImage("build/anim/3-settled.png")
    }
}
