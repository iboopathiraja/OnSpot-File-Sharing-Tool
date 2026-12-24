package com.beyondzero.onspot.presentation.intro

import android.graphics.BitmapFactory
import androidx.annotation.DrawableRes
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.beyondzero.onspot.R
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// The icon's own colours: the tile runs from TileTop to TileBottom; Brand is the "Spot" of the wordmark.
private val TileTop = Color(0xFF3A93FF)
private val TileBottom = Color(0xFF1240D8)
private val Brand = Color(0xFF1D5BFF)

// The icon's geometry on its 1024 canvas (see OnSpotLaptop/build/brand/taskbar.js, "Blue tile").
private const val DOT_R = 96f / 1024f
private const val RING_R = 158f / 1024f
private const val RING_W = 30f / 1024f

/**
 * The opening animation, played once each time the app starts (about 1.9 s, tap to skip). It puts
 * the app icon together from its parts, the way OnSpot connects things:
 *  1. the blue tile springs in,
 *  2. the spot drops onto it and pings: its ring settles while two soft rings spread past the tile,
 *  3. the two arrows swing round the spot into place, completing the icon,
 *  4. "OnSpot" rises letter by letter with the tagline under it,
 *  5. everything lifts and fades away while the home screen slides in underneath ([onReveal]).
 */
@Composable
fun IntroOverlay(onReveal: () -> Unit, onFinished: () -> Unit) {
    val tile = remember { Animatable(0f) }
    val spot = remember { Animatable(0f) }
    val ping = remember { Animatable(0f) }
    val arrows = remember { Animatable(0f) }
    val text = remember { Animatable(0f) }
    val exit = remember { Animatable(0f) }
    val scope = rememberCoroutineScope()
    var revealed by remember { mutableStateOf(false) }
    var finished by remember { mutableStateOf(false) }

    fun reveal() { if (!revealed) { revealed = true; onReveal() } }
    fun finish() { if (!finished) { finished = true; onFinished() } }

    LaunchedEffect(Unit) {
        launch { tile.animateTo(1f, spring(dampingRatio = 0.62f, stiffness = 300f)) }
        delay(140)
        launch { spot.animateTo(1f, spring(dampingRatio = 0.45f, stiffness = 420f)) }
        delay(90)
        launch { ping.animateTo(1f, tween(1150, easing = LinearOutSlowInEasing)) }
        launch { arrows.animateTo(1f, spring(dampingRatio = 0.7f, stiffness = 140f)) }
        delay(420)
        text.animateTo(1f, tween(600, easing = FastOutSlowInEasing))
        delay(360)
        reveal()
        exit.animateTo(1f, tween(460, easing = FastOutSlowInEasing))
        finish()
    }

    val bg = MaterialTheme.colorScheme.background
    val tileImage = rememberLayer(R.drawable.intro_tile)
    val arrowsImage = rememberLayer(R.drawable.intro_arrows)
    val iconSize = 132.dp

    Box(
        Modifier
            .fillMaxSize()
            .graphicsLayer { alpha = 1f - exit.value }
            .background(bg)
            .pointerInput(Unit) {
                detectTapGestures {
                    scope.launch {
                        reveal()
                        exit.animateTo(1f, tween(260))
                        finish()
                    }
                }
            },
        contentAlignment = Alignment.Center
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            modifier = Modifier.graphicsLayer {
                translationY = -exit.value * 60.dp.toPx()
                val s = 1f + exit.value * 0.08f
                scaleX = s; scaleY = s
            }
        ) {
            Box(Modifier.size(iconSize), contentAlignment = Alignment.Center) {
                // The ping: two soft rings spreading out from the spot, past the tile.
                Canvas(Modifier.size(iconSize * 2.6f)) {
                    val start = iconSize.toPx() * 0.42f
                    val end = size.minDimension / 2
                    for (i in 0 until 2) {
                        val p = (ping.value * 1.3f - i * 0.28f).coerceIn(0f, 1f)
                        if (p > 0f && p < 1f) {
                            drawCircle(
                                Brand.copy(alpha = (1f - p) * 0.32f),
                                radius = start + (end - start) * p,
                                style = Stroke((3f - p * 2f).dp.toPx())
                            )
                        }
                    }
                }

                // 1. The tile.
                Box(
                    Modifier.size(iconSize).graphicsLayer {
                        val v = tile.value
                        val s = 0.55f + 0.45f * v
                        scaleX = s; scaleY = s
                        alpha = v.coerceIn(0f, 1f)
                    }
                ) {
                    if (tileImage != null) {
                        Image(tileImage, contentDescription = null, modifier = Modifier.fillMaxSize())
                    } else {
                        Box(Modifier.fillMaxSize().background(Brush.linearGradient(listOf(TileTop, TileBottom)), CircleShape))
                    }
                }

                // 2. The spot and its ring (drawn here so the ring can settle as it pings).
                Canvas(Modifier.size(iconSize)) {
                    val u = size.minDimension
                    val s = spot.value
                    if (s > 0f) {
                        val ringR = (DOT_R + (RING_R - DOT_R) * minOf(1f, ping.value * 1.6f)) * u
                        drawCircle(Color.White.copy(alpha = 0.35f * s.coerceIn(0f, 1f)), ringR, style = Stroke(RING_W * u))
                        drawCircle(Color(0x33061B66), DOT_R * u * s, center + Offset(0f, u * 0.012f)) // soft shadow
                        drawCircle(Color.White, DOT_R * u * s)
                    }
                }

                // 3. The arrows swing round the spot into place.
                if (arrowsImage != null) {
                    Image(
                        arrowsImage,
                        contentDescription = "OnSpot",
                        modifier = Modifier.size(iconSize).graphicsLayer {
                            val a = arrows.value
                            rotationZ = (1f - a) * -200f
                            val s = 0.7f + 0.3f * a
                            scaleX = s; scaleY = s
                            alpha = (a * 1.8f).coerceIn(0f, 1f)
                            transformOrigin = TransformOrigin.Center
                        }
                    )
                }
            }

            Spacer(Modifier.height(30.dp))
            // The wordmark as on the PC: heavy italic, "On" in ink, "Spot" in OnSpot blue.
            val wordmark = MaterialTheme.typography.headlineLarge.merge(TextStyle(fontWeight = FontWeight.Black, fontStyle = FontStyle.Italic))
            Row {
                "OnSpot".forEachIndexed { i, ch ->
                    val p = (text.value * 1.7f - i * 0.12f).coerceIn(0f, 1f)
                    Text(
                        ch.toString(),
                        style = wordmark,
                        color = if (i < 2) MaterialTheme.colorScheme.onBackground else Brand,
                        modifier = Modifier.graphicsLayer {
                            alpha = p
                            translationY = (1f - p) * 22.dp.toPx()
                        }
                    )
                }
            }
            Spacer(Modifier.height(6.dp))
            Text(
                "Share between your devices",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.graphicsLayer {
                    val p = ((text.value - 0.45f) / 0.55f).coerceIn(0f, 1f)
                    alpha = p
                    translationY = (1f - p) * 10.dp.toPx()
                }
            )
        }

        // A thin loading line along the bottom that fills while the intro plays.
        Box(
            Modifier.align(Alignment.BottomCenter).offset(y = (-72).dp).size(width = 64.dp, height = 4.dp)
                .graphicsLayer { alpha = text.value * (1f - exit.value) }
                .background(Brand.copy(alpha = 0.15f), CircleShape)
        ) {
            Box(
                Modifier.fillMaxSize().graphicsLayer {
                    scaleX = ping.value
                    transformOrigin = TransformOrigin(0f, 0.5f)
                }.background(Brush.horizontalGradient(listOf(TileTop, TileBottom)), CircleShape)
            )
        }
    }
}

/** One of the icon's layers (576 px, in drawable-nodpi so Android doesn't scale it up), or null. */
@Composable
private fun rememberLayer(@DrawableRes id: Int): ImageBitmap? {
    val context = LocalContext.current
    return remember(id) {
        try {
            BitmapFactory.decodeResource(context.resources, id, BitmapFactory.Options().apply { inScaled = false })?.asImageBitmap()
        } catch (_: Throwable) { null }
    }
}
