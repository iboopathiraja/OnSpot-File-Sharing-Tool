// Synced from desktop/agent by build-agent.js --sync-android. Edit it there.
package com.beyondzero.onspot.desk;

import android.annotation.SuppressLint;
import android.graphics.Point;
import android.hardware.display.VirtualDisplay;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.media.MediaFormat;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Display;
import android.view.Surface;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;

/**
 * One virtual display and the hardware encoder that films it.
 *  - desktop / app displays: an empty display of their own (apps run on it), resizable at any time
 *    (the PC window was resized): a new encoder is made for the new size and swapped in;
 *  - mirror displays: a copy of the phone's own screen that turns when the phone turns.
 * The bit rate adapts to the link: when writes to the PC start to block, it is lowered, and it
 * climbs back towards the target while the link keeps up.
 *
 * Media link frames: u8 kind, u32 length, payload. Video payload = u64 pts (µs) + Annex-B data.
 */
@SuppressLint({"NewApi", "WrongConstant"})
final class DisplayStream {
    static final int FRAME_CONFIG = 10, FRAME_KEY = 11, FRAME_DELTA = 12, FRAME_FORMAT = 13;

    // DisplayManager.VIRTUAL_DISPLAY_FLAG_* (several are not public, values are stable since Android 10).
    static final int F_PUBLIC = 1, F_OWN_CONTENT_ONLY = 1 << 3, F_AUTO_MIRROR = 1 << 4, F_SUPPORTS_TOUCH = 1 << 6,
            F_DESTROY_CONTENT_ON_REMOVAL = 1 << 8, F_SHOW_SYSTEM_DECORATIONS = 1 << 9, F_TRUSTED = 1 << 10,
            F_OWN_DISPLAY_GROUP = 1 << 11, F_ALWAYS_UNLOCKED = 1 << 12, F_OWN_FOCUS = 1 << 14;
    private static final int MIN_BITRATE = 600_000;

    final int handle;
    final boolean decorations;
    final boolean mirror;
    private String mime;
    private VirtualDisplay display;
    private SurfaceMirror surfaceMirror; // mirror on phones that refuse an auto-mirror display
    private int shownFlags;
    private volatile Wallpapers.Layer wallpaper; // the home wallpaper beneath a desktop (see Wallpapers)
    private int width, height, dpi;
    private final int targetBitRate, fps;
    private int bitRate;
    private Encoder encoder;
    private OutputStream out;
    private byte[] lastConfig;
    private volatile boolean released;
    private long blockedNanos, windowStart = System.nanoTime();

    DisplayStream(int handle, int width, int height, int dpi, boolean decorations, boolean mirror, String codec, int bitRate, int fps) {
        this.handle = handle;
        this.width = width;
        this.height = height;
        this.dpi = dpi;
        this.decorations = decorations;
        this.mirror = mirror;
        this.mime = "h265".equals(codec) && hasEncoder(MediaFormat.MIMETYPE_VIDEO_HEVC) ? MediaFormat.MIMETYPE_VIDEO_HEVC : MediaFormat.MIMETYPE_VIDEO_AVC;
        this.targetBitRate = bitRate;
        this.bitRate = bitRate;
        this.fps = fps;
    }

    static boolean hasEncoder(String mime) {
        for (MediaCodecInfo info : new MediaCodecList(MediaCodecList.REGULAR_CODECS).getCodecInfos()) {
            if (!info.isEncoder()) continue;
            for (String t : info.getSupportedTypes()) if (t.equalsIgnoreCase(mime)) return true;
        }
        return false;
    }

    String codecName() { return MediaFormat.MIMETYPE_VIDEO_HEVC.equals(mime) ? "h265" : "h264"; }

    /** The phone's own screen size right now (it changes when the phone turns). */
    static Point mainSize() throws Exception {
        Display main = Sys.displays().getDisplay(Display.DEFAULT_DISPLAY);
        Point p = new Point();
        main.getRealSize(p);
        return p;
    }

    /** Mirror size: the phone screen's shape, no larger than `box` on its long side. */
    private static int[] mirrorSize(Point screen, int box) {
        double s = Math.min(1.0, (double) box / Math.max(screen.x, screen.y));
        return new int[]{(int) (screen.x * s), (int) (screen.y * s)};
    }

    synchronized void start() throws Exception {
        int[] attempts;
        if (mirror) {
            Point screen = mainSize();
            int[] m = mirrorSize(screen, Math.max(width, height));
            width = m[0];
            height = m[1];
            attempts = new int[]{F_PUBLIC | F_AUTO_MIRROR, F_AUTO_MIRROR};
        } else {
            int base = F_PUBLIC | F_OWN_CONTENT_ONLY | F_SUPPORTS_TOUCH | F_DESTROY_CONTENT_ON_REMOVAL;
            int trusted = F_TRUSTED | F_OWN_DISPLAY_GROUP | (decorations ? F_SHOW_SYSTEM_DECORATIONS : 0);
            // Richest first; drop what this phone does not allow us to ask for.
            attempts = new int[]{
                    base | trusted | F_ALWAYS_UNLOCKED | F_OWN_FOCUS,
                    base | trusted | F_OWN_FOCUS,
                    base | trusted,
                    base,
            };
        }
        int[] size = fitSize(mime, width, height);
        if (MediaFormat.MIMETYPE_VIDEO_HEVC.equals(mime)) {
            // Some phones only encode small HEVC pictures; then H.264 gives the sharper result.
            int[] avc = fitSize(MediaFormat.MIMETYPE_VIDEO_AVC, width, height);
            if ((long) size[0] * size[1] < 0.8 * avc[0] * avc[1]) { mime = MediaFormat.MIMETYPE_VIDEO_AVC; size = avc; }
        }
        width = size[0];
        height = size[1];
        encoder = new Encoder(width, height);
        Exception last = null;
        for (int flags : attempts) {
            if (Build.VERSION.SDK_INT < 33 && (flags & (F_ALWAYS_UNLOCKED | F_OWN_FOCUS)) != 0) continue;
            try {
                // An explicit callback + main-looper handler: some phones need one to create the display.
                display = Sys.displays().createVirtualDisplay("OnSpot Desk " + handle, width, height, dpi, encoder.surface, flags,
                        new VirtualDisplay.Callback() { }, new Handler(Looper.getMainLooper()));
                if (display != null) { shownFlags = flags; Log.i("display " + displayId() + " flags=" + Integer.toHexString(flags) + " " + codecName()); break; }
            } catch (Exception e) {
                last = e;
                Log.w("virtual display flags " + Integer.toHexString(flags) + " refused: " + Log.cause(e));
            }
        }
        if (display == null && mirror) {
            try {
                Point screen = mainSize();
                surfaceMirror = SurfaceMirror.create("OnSpot Mirror " + handle, encoder.surface, screen.x, screen.y, width, height);
                Log.i("mirror " + handle + " via SurfaceControl " + codecName());
            } catch (Exception e) {
                Log.w("SurfaceControl mirror refused: " + Log.cause(e));
            }
        }
        if (display == null && surfaceMirror == null) { encoder.release(); throw last != null ? last : new IllegalStateException("No virtual display"); }
        encoder.startDraining();
        if (mirror) startRotationWatch();
        // A desktop the phone draws its home screen on: put the home wallpaper beneath it, off this
        // thread (decoding the picture takes a moment and the PC is waiting for the display).
        int home = F_TRUSTED | F_SHOW_SYSTEM_DECORATIONS;
        if (!mirror && display != null && (shownFlags & home) == home) {
            final int id = displayId(), w = width, h = height;
            Thread t = new Thread(() -> {
                Wallpapers.Layer l = Wallpapers.Layer.under(id, w, h);
                synchronized (this) {
                    if (released || l == null) { if (l != null) l.release(); return; }
                    wallpaper = l;
                    if (width != w || height != h) l.draw(width, height);
                }
            }, "wallpaper-" + handle);
            t.setDaemon(true);
            t.start();
        }
    }

    /** Mirror: follow the phone when it turns between portrait and landscape. */
    private void startRotationWatch() {
        final int box = Math.max(width, height);
        Thread t = new Thread(() -> {
            Looper.prepare(); // resizing may create Handlers on some phones
            while (!released) {
                try {
                    Thread.sleep(400);
                    Point p = mainSize();
                    boolean landscape = p.x > p.y;
                    if (landscape != (width() > height())) {
                        int[] m = mirrorSize(p, box);
                        resize(m[0], m[1], dpi());
                    }
                } catch (Exception ignored) { }
            }
        }, "rotation-" + handle);
        t.setDaemon(true);
        t.start();
    }

    private final Point target = new Point();
    private long targetAt;

    /**
     * A point in the picture -> the same point on the display that input goes to.
     *  - mirror: the picture is the phone screen scaled down, input goes to the phone screen itself;
     *  - desktop / app: Android 10-12 turn a virtual display for an app that only runs in portrait (or
     *    landscape); the display then has the other shape and its picture is letterboxed in ours.
     */
    float[] toDisplay(float x, float y) {
        int w, h, tw, th;
        synchronized (this) {
            w = width;
            h = height;
            long now = System.nanoTime();
            if (now - targetAt > 250_000_000L) { // the size changes rarely; asking costs a call to the system
                try {
                    if (mirror) target.set(mainSize().x, mainSize().y);
                    else if (display != null) display.getDisplay().getRealSize(target);
                } catch (Exception ignored) { }
                targetAt = now;
            }
            tw = target.x;
            th = target.y;
        }
        if (tw <= 0 || th <= 0 || (tw == w && th == h)) return new float[]{x, y};
        double s = Math.min((double) w / tw, (double) h / th);
        double ox = (w - tw * s) / 2, oy = (h - th * s) / 2;
        float dx = (float) Math.max(0, Math.min(tw - 1, (x - ox) / s));
        float dy = (float) Math.max(0, Math.min(th - 1, (y - oy) / s));
        return new float[]{dx, dy};
    }

    int displayId() { return display == null ? -1 : display.getDisplay().getDisplayId(); }
    /** Where input for this stream goes: a mirror controls the phone's own screen. */
    int inputDisplayId() { return mirror ? Display.DEFAULT_DISPLAY : displayId(); }
    synchronized int width() { return width; }
    synchronized int height() { return height; }
    synchronized int dpi() { return dpi; }

    synchronized void attach(OutputStream os) {
        out = os;
        sendFormat();
        if (lastConfig != null) write(FRAME_CONFIG, 0, lastConfig, 0, lastConfig.length);
        requestKeyFrame();
    }

    synchronized void requestKeyFrame() {
        if (encoder != null) encoder.requestKeyFrame();
    }

    synchronized void resize(int w, int h, int newDpi) throws Exception {
        if (released) return;
        int[] size = fitSize(mime, w, h);
        if (size[0] == width && size[1] == height && newDpi == dpi) return;
        Encoder fresh = new Encoder(size[0], size[1]);
        Encoder old = encoder;
        width = size[0];
        height = size[1];
        dpi = newDpi;
        lastConfig = null;
        encoder = fresh;
        if (surfaceMirror != null) {
            Point screen = mainSize();
            surfaceMirror.set(fresh.surface, screen.x, screen.y, width, height);
        } else {
            display.setSurface(fresh.surface);
            display.resize(width, height, dpi);
            if (wallpaper != null) wallpaper.draw(width, height);
        }
        fresh.startDraining();
        old.release();
        sendFormat();
    }

    synchronized void release() {
        if (released) return;
        released = true;
        if (display != null) display.release();
        if (surfaceMirror != null) surfaceMirror.release();
        if (wallpaper != null) wallpaper.release();
        if (encoder != null) encoder.release();
        if (out != null) { try { out.close(); } catch (IOException ignored) { } }
    }

    private void sendFormat() {
        byte[] json = ("{\"w\":" + width + ",\"h\":" + height + ",\"dpi\":" + dpi + ",\"display\":" + displayId()
                + ",\"codec\":\"" + codecName() + "\",\"mirror\":" + mirror + ",\"bitrate\":" + bitRate + "}").getBytes();
        write(FRAME_FORMAT, -1, json, 0, json.length);
    }

    /** Called from encoder threads; frames from an encoder that was swapped out are dropped. */
    private synchronized void onFrame(Encoder from, int kind, long pts, byte[] data, int len) {
        if (from != encoder || released) return;
        if (kind == FRAME_CONFIG) lastConfig = java.util.Arrays.copyOf(data, len);
        write(kind, pts, data, 0, len);
        adaptBitRate();
    }

    /** Lower the bit rate when the PC link can't keep up; raise it again slowly when it can. */
    private void adaptBitRate() {
        long now = System.nanoTime();
        long elapsed = now - windowStart;
        if (elapsed < 1_000_000_000L) return;
        double blocked = (double) blockedNanos / elapsed;
        windowStart = now;
        blockedNanos = 0;
        int next = bitRate;
        if (blocked > 0.30) next = Math.max(MIN_BITRATE, (int) (bitRate * 0.7));
        else if (blocked < 0.05 && bitRate < targetBitRate) next = Math.min(targetBitRate, (int) (bitRate * 1.15));
        if (next != bitRate) {
            bitRate = next;
            encoder.setBitRate(next);
        }
    }

    private void write(int kind, long pts, byte[] data, int off, int len) {
        if (out == null) return;
        boolean video = kind != FRAME_FORMAT;
        int payload = len + (video ? 8 : 0);
        byte[] head = new byte[5 + (video ? 8 : 0)];
        head[0] = (byte) kind;
        head[1] = (byte) (payload >>> 24); head[2] = (byte) (payload >>> 16); head[3] = (byte) (payload >>> 8); head[4] = (byte) payload;
        if (video) for (int i = 0; i < 8; i++) head[5 + i] = (byte) (pts >>> (56 - 8 * i));
        long t0 = System.nanoTime();
        try {
            out.write(head);
            out.write(data, off, len);
            out.flush();
        } catch (IOException e) {
            out = null; // the PC window closed its media link; the display stays until released
        }
        blockedNanos += System.nanoTime() - t0;
    }

    /** Largest size the encoder accepts that keeps the requested shape (and is 8-aligned). */
    static int[] fitSize(String mime, int w, int h) {
        w = Math.max(64, w);
        h = Math.max(64, h);
        int maxW = 4096, maxH = 4096;
        try {
            MediaCodec probe = MediaCodec.createEncoderByType(mime);
            MediaCodecInfo.VideoCapabilities vc = probe.getCodecInfo().getCapabilitiesForType(mime).getVideoCapabilities();
            probe.release();
            if (!vc.isSizeSupported(w & ~7, h & ~7)) {
                maxW = vc.getSupportedWidths().getUpper();
                maxH = vc.getSupportedHeights().getUpper();
                // Many encoders accept 1920x1080 or 1080x1920 but not 1920x1920.
                int longSide = Math.max(maxW, maxH), shortSide = Math.min(maxW, maxH);
                if (w >= h) { maxW = longSide; maxH = shortSide; } else { maxW = shortSide; maxH = longSide; }
            }
        } catch (Exception ignored) { }
        double scale = Math.min(1.0, Math.min((double) maxW / w, (double) maxH / h));
        int fw = ((int) (w * scale)) & ~7;
        int fh = ((int) (h * scale)) & ~7;
        return new int[]{fw, fh};
    }

    /** A MediaCodec surface encoder plus the thread that drains it. */
    final class Encoder {
        final MediaCodec codec;
        final Surface surface;
        private volatile boolean stopped;
        private volatile boolean draining;

        Encoder(int w, int h) throws IOException {
            codec = MediaCodec.createEncoderByType(mime);
            MediaFormat f = MediaFormat.createVideoFormat(mime, w, h);
            f.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
            f.setInteger(MediaFormat.KEY_BIT_RATE, bitRate);
            f.setInteger(MediaFormat.KEY_FRAME_RATE, fps);
            f.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 5);
            // A still desktop produces no frames; repeat the last one so a new viewer gets a picture.
            f.setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 250_000);
            MediaFormat tuned = new MediaFormat(f);
            tuned.setInteger(MediaFormat.KEY_PRIORITY, 0); // realtime
            if (Build.VERSION.SDK_INT >= 29) tuned.setFloat(MediaFormat.KEY_MAX_FPS_TO_ENCODER, fps);
            if (Build.VERSION.SDK_INT >= 30) tuned.setInteger(MediaFormat.KEY_LATENCY, 1);
            try {
                codec.configure(tuned, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            } catch (Exception e) {
                Log.w("encoder rejected low-latency settings, using defaults: " + e);
                codec.reset();
                codec.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            }
            surface = codec.createInputSurface();
            codec.start();
        }

        void requestKeyFrame() {
            try {
                Bundle b = new Bundle();
                b.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
                codec.setParameters(b);
            } catch (Exception ignored) { }
        }

        void setBitRate(int bps) {
            try {
                Bundle b = new Bundle();
                b.putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, bps);
                codec.setParameters(b);
            } catch (Exception ignored) { }
        }

        void startDraining() {
            draining = true;
            Thread t = new Thread(this::drain, "encoder-" + handle);
            t.setDaemon(true);
            t.start();
        }

        private void drain() {
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            byte[] buf = new byte[1 << 16];
            while (!stopped) {
                int index;
                try {
                    index = codec.dequeueOutputBuffer(info, 100_000);
                } catch (IllegalStateException e) {
                    break; // released
                }
                if (index < 0) continue;
                try {
                    ByteBuffer bb = codec.getOutputBuffer(index);
                    if (bb != null && info.size > 0) {
                        if (buf.length < info.size) buf = new byte[info.size + (info.size >> 2)];
                        bb.position(info.offset);
                        bb.get(buf, 0, info.size);
                        int kind = (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0 ? FRAME_CONFIG
                                : (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0 ? FRAME_KEY : FRAME_DELTA;
                        onFrame(this, kind, info.presentationTimeUs, buf, info.size);
                    }
                    codec.releaseOutputBuffer(index, false);
                } catch (IllegalStateException e) {
                    break;
                }
            }
            free();
        }

        /** Stop: the drain thread frees the codec itself, so no thread uses it after it is freed. */
        void release() {
            stopped = true;
            if (!draining) free();
        }

        private synchronized void free() {
            if (codec == null) return;
            try { codec.stop(); } catch (Exception ignored) { }
            try { codec.release(); } catch (Exception ignored) { }
            surface.release();
        }
    }
}
