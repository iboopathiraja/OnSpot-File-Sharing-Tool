package com.beyondzero.onspot.presentation.home

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.beyondzero.onspot.domain.model.TransferState
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/*
 * Motion for files on the move. Progress arrives every ~150 ms; everything here turns those steps
 * into one continuous movement (a critically damped spring keeps both position and speed smooth),
 * shows that bytes are flowing while they are, and gives the end of a transfer a moment of its own
 * (fill, turn green, fold away) instead of things just disappearing.
 */

val FlowStart = Color(0xFF2563EB)
val FlowEnd = Color(0xFF38BDF8)
private val FlowBrushColors = listOf(FlowStart, FlowEnd)

/** [target] (0..1), gliding: steps every 150 ms become a steady movement. */
@Composable
fun glide(target: Float, label: String = "glide"): Float =
    animateFloatAsState(target.coerceIn(0f, 1f), spring(dampingRatio = 1f, stiffness = 90f), label = label).value.coerceIn(0f, 1f)

/**
 * A slim bar: blue→cyan fill with a sheen running along it while bytes move, a sweeping segment
 * while waiting, and a solid [finish] colour (green / red) blended in when the transfer ends.
 */
@Composable
fun FlowBar(progress: Float, modifier: Modifier = Modifier, waiting: Boolean = false, finish: Color? = null) {
    val p = glide(progress, "bar")
    val track = MaterialTheme.colorScheme.outlineVariant
    var lastFinish by remember { mutableStateOf(Color.Transparent) }
    if (finish != null) lastFinish = finish
    val finishAlpha by animateFloatAsState(if (finish != null) 1f else 0f, tween(280), label = "finish")
    val moving = finish == null
    val inf = rememberInfiniteTransition(label = "flow")
    val phase by inf.animateFloat(0f, 1f, infiniteRepeatable(tween(if (waiting) 1500 else 1400, easing = FastOutSlowInEasing)), label = "phase")
    Canvas(modifier.fillMaxWidth().height(5.dp)) {
        val h = size.height
        val r = CornerRadius(h / 2)
        drawRoundRect(track, cornerRadius = r)
        if (waiting && moving) {
            val w = size.width * 0.3f
            val x = -w + (size.width + w) * phase
            clipRect { drawRoundRect(Brush.horizontalGradient(FlowBrushColors, startX = x, endX = x + w), Offset(x, 0f), Size(w, h), r) }
            return@Canvas
        }
        val w = (size.width * p).coerceAtLeast(h)
        drawRoundRect(Brush.horizontalGradient(FlowBrushColors, endX = size.width), size = Size(w, h), cornerRadius = r)
        if (finishAlpha > 0f) drawRoundRect(lastFinish.copy(alpha = finishAlpha), size = Size(w, h), cornerRadius = r)
        if (moving) {
            val bw = size.width * 0.35f
            val x = -bw + (size.width + bw) * phase
            clipRect(right = w) {
                drawRect(
                    Brush.horizontalGradient(listOf(Color.Transparent, Color.White.copy(alpha = 0.55f), Color.Transparent), startX = x, endX = x + bw),
                    Offset(x, 0f), Size(bw, h)
                )
            }
        }
    }
}

/**
 * The progress bar of one transfer (or batch): shown while it is waiting or moving; when it ends
 * it fills, turns green (or red), holds for a beat, then folds away. Already-finished items never
 * show it.
 */
@Composable
fun TransferProgress(state: TransferState, progress: Float, modifier: Modifier = Modifier) {
    val active = state == TransferState.PENDING || state == TransferState.TRANSFERRING
    var shown by remember { mutableStateOf(active) }
    LaunchedEffect(active, state) {
        if (active) shown = true
        else if (shown) { delay(if (state == TransferState.COMPLETED) 850 else 1500); shown = false }
    }
    AnimatedVisibility(
        shown, modifier,
        enter = fadeIn(tween(200)) + expandVertically(tween(220)),
        exit = shrinkVertically(tween(320)) + fadeOut(tween(260))
    ) {
        FlowBar(
            if (state == TransferState.COMPLETED) 1f else progress,
            Modifier.padding(top = 6.dp),
            waiting = state == TransferState.PENDING,
            finish = when (state) {
                TransferState.COMPLETED -> Ui.Green
                TransferState.FAILED, TransferState.CANCELLED -> Ui.Red
                else -> null
            }
        )
    }
}

/**
 * A progress ring around a device picture. While [busy] the gradient arc glides with the run and a
 * comet orbits it; when the run ends the arc closes the circle (or turns red), a ring bursts outward
 * and everything fades.
 */
@Composable
fun ActivityRing(busy: Boolean, progress: Float, outcome: Outcome?, modifier: Modifier = Modifier, stroke: Dp = 3.dp, track: Color = Color.Transparent) {
    var wasBusy by remember { mutableStateOf(busy) }
    var last by remember { mutableFloatStateOf(0f) }
    if (busy) last = maxOf(0.03f, progress)
    val fade = remember { Animatable(if (busy) 1f else 0f) }
    val burst = remember { Animatable(0f) }
    val failed = outcome == Outcome.FAILED
    LaunchedEffect(busy) {
        if (busy) { fade.snapTo(1f); burst.snapTo(0f); wasBusy = true }
        else if (wasBusy) {
            wasBusy = false
            launch { burst.snapTo(0.001f); burst.animateTo(1f, tween(800, easing = FastOutSlowInEasing)) }
            delay(480)
            fade.animateTo(0f, tween(420))
        }
    }
    val target = if (!busy && !failed && outcome != null) 1f else last
    val p = glide(target, "ring")
    if (fade.value <= 0f && burst.value !in 0.001f..0.999f) return
    androidx.compose.foundation.layout.Box(modifier) {
        Canvas(Modifier.fillMaxSize()) {
            val w = stroke.toPx()
            val d = size.minDimension - w
            val tl = Offset((size.width - d) / 2, (size.height - d) / 2)
            val a = fade.value
            if (a > 0f) {
                if (track != Color.Transparent) drawArc(track.copy(alpha = track.alpha * a), 0f, 360f, false, tl, Size(d, d), style = Stroke(w))
                rotate(-90f) {
                    val brush = if (failed && !busy) Brush.sweepGradient(listOf(Ui.Red, Ui.Red)) else Brush.sweepGradient(listOf(FlowStart, FlowEnd, FlowStart))
                    drawArc(brush, 0f, 360f * p, false, tl, Size(d, d), alpha = a, style = Stroke(w, cap = StrokeCap.Round))
                }
            }
            val b = burst.value
            if (b in 0.001f..0.999f) {
                drawCircle((if (failed) Ui.Red else Ui.Green).copy(alpha = (1f - b) * 0.9f), radius = d / 2 * (0.9f + 0.5f * b), style = Stroke(w * (1.2f - 0.6f * b)))
            }
        }
        if (busy) RingLife(Modifier.fillMaxSize(), stroke)
    }
}

/** The moving parts of a busy ring: a comet orbiting the arc and a soft ping outward. */
@Composable
private fun RingLife(modifier: Modifier, stroke: Dp) {
    val inf = rememberInfiniteTransition(label = "ringLife")
    val angle by inf.animateFloat(0f, 360f, infiniteRepeatable(tween(1150, easing = LinearEasing)), label = "comet")
    val ping by inf.animateFloat(0f, 1f, infiniteRepeatable(tween(1800, easing = FastOutSlowInEasing), RepeatMode.Restart), label = "ping")
    Canvas(modifier) {
        val w = stroke.toPx()
        val d = size.minDimension - w
        val tl = Offset((size.width - d) / 2, (size.height - d) / 2)
        drawArc(FlowEnd.copy(alpha = 0.9f), angle - 90f, 26f, false, tl, Size(d, d), style = Stroke(w, cap = StrokeCap.Round))
        drawCircle(FlowStart.copy(alpha = (1f - ping) * 0.35f), radius = d / 2 * (1f + 0.28f * ping), style = Stroke(2.dp.toPx()))
    }
}

/** New items (sent or received in the last few seconds) spring into place from their side. */
@Composable
fun Modifier.arrive(key: String, timestamp: Long, fromEnd: Boolean): Modifier {
    val anim = remember(key) { Animatable(if (System.currentTimeMillis() - timestamp < 5000) 0f else 1f) }
    LaunchedEffect(key) { if (anim.value < 1f) anim.animateTo(1f, spring(dampingRatio = 0.62f, stiffness = 300f)) }
    return graphicsLayer {
        val v = anim.value
        alpha = v.coerceIn(0f, 1f)
        val s = 0.86f + 0.14f * v
        scaleX = s; scaleY = s
        translationX = (1f - v) * (if (fromEnd) 28.dp.toPx() else -28.dp.toPx())
        translationY = (1f - v) * 20.dp.toPx()
        transformOrigin = TransformOrigin(if (fromEnd) 1f else 0f, 1f)
    }
}

/** A quick, springy bump the moment [done] turns true (not for items that were already done). */
@Composable
fun Modifier.doneBounce(done: Boolean, amount: Float = 0.04f): Modifier {
    var was by remember { mutableStateOf(done) }
    val s = remember { Animatable(1f) }
    LaunchedEffect(done) {
        if (done && !was) {
            s.animateTo(1f + amount, tween(130))
            s.animateTo(1f, spring(dampingRatio = 0.4f, stiffness = 420f))
        }
        was = done
    }
    return graphicsLayer { scaleX = s.value; scaleY = s.value }
}

/** A soft pulsing halo behind a card while its file is being sent. */
@Composable
fun Modifier.sendGlow(active: Boolean, corner: Dp): Modifier {
    if (!active) return this
    val inf = rememberInfiniteTransition(label = "glow")
    val g by inf.animateFloat(0f, 1f, infiniteRepeatable(tween(900, easing = FastOutSlowInEasing), RepeatMode.Reverse), label = "g")
    return drawBehind {
        val s = 5.dp.toPx() * g
        drawRoundRect(
            FlowStart.copy(alpha = 0.16f * g), Offset(-s, -s), Size(size.width + 2 * s, size.height + 2 * s),
            CornerRadius(corner.toPx() + s)
        )
    }
}

/** A band of light running through a (clipped) file icon: upward when sending, downward when receiving. */
@Composable
fun Modifier.flowLight(active: Boolean, up: Boolean): Modifier {
    if (!active) return this
    val inf = rememberInfiniteTransition(label = "light")
    val t by inf.animateFloat(0f, 1f, infiniteRepeatable(tween(1300, easing = FastOutSlowInEasing)), label = "t")
    return drawWithContent {
        drawContent()
        val band = size.height * 0.6f
        val y = if (up) size.height - (size.height + band) * t else -band + (size.height + band) * t
        drawRect(
            Brush.verticalGradient(listOf(Color.Transparent, Color.White.copy(alpha = 0.5f), Color.Transparent), startY = y, endY = y + band),
            Offset(0f, y), Size(size.width, band)
        )
    }
}
