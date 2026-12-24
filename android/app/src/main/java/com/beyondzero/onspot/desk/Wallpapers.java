// Synced from desktop/agent by build-agent.js --sync-android. Edit it there.
package com.beyondzero.onspot.desk;

import android.annotation.SuppressLint;
import android.app.WallpaperManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.drawable.BitmapDrawable;
import android.graphics.drawable.Drawable;
import android.os.ParcelFileDescriptor;
import android.view.Surface;
import android.view.SurfaceControl;

import java.lang.reflect.Method;

/**
 * The phone's home-screen wallpaper under a PC desktop.
 *
 * Phones only attach their wallpaper to displays they treat as desktops of their own: Samsung only
 * to DeX displays, so on phones without DeX (Galaxy A series) the desktop launcher's see-through
 * background shows black. The agent made the display, so it puts the home wallpaper in a layer
 * beneath everything on it. If the phone does attach its own wallpaper, that one draws on top.
 * Nothing on the phone is changed.
 */
@SuppressLint({"NewApi", "MissingPermission", "PrivateApi", "DiscouragedPrivateApi"})
final class Wallpapers {
    private static final int FLAG_SYSTEM = 1;
    private static Bitmap home; // decoded once per agent
    private static boolean tried;

    private Wallpapers() {}

    /**
     * A WallpaperManager that speaks for com.android.shell. getInstance() would hand back one made on
     * the framework's system context (package "android"), which the wallpaper service refuses for uid 2000.
     */
    private static WallpaperManager manager() throws Exception {
        Object binder = Class.forName("android.os.ServiceManager").getMethod("getService", String.class).invoke(null, "wallpaper");
        Class<?> stub = Class.forName("android.app.IWallpaperManager$Stub");
        Object service = stub.getMethod("asInterface", android.os.IBinder.class).invoke(null, binder);
        Class<?> iface = Class.forName("android.app.IWallpaperManager");
        java.lang.reflect.Constructor<WallpaperManager> c =
                WallpaperManager.class.getDeclaredConstructor(iface, android.content.Context.class, android.os.Handler.class);
        c.setAccessible(true);
        return c.newInstance(service, Sys.context(), new android.os.Handler(android.os.Looper.getMainLooper()));
    }

    /** The home wallpaper picture, at most ~2560 px on its long side, or null (live wallpaper, none). */
    static synchronized Bitmap home() {
        if (tried) return home;
        tried = true;
        try {
            WallpaperManager wm = manager();
            try (ParcelFileDescriptor fd = wm.getWallpaperFile(FLAG_SYSTEM)) {
                if (fd != null) {
                    BitmapFactory.Options o = new BitmapFactory.Options();
                    o.inJustDecodeBounds = true;
                    BitmapFactory.decodeFileDescriptor(fd.getFileDescriptor(), null, o);
                    int sample = 1;
                    while (Math.max(o.outWidth, o.outHeight) / (sample * 2) >= 2560) sample *= 2;
                    try (ParcelFileDescriptor again = wm.getWallpaperFile(FLAG_SYSTEM)) {
                        BitmapFactory.Options d = new BitmapFactory.Options();
                        d.inSampleSize = sample;
                        home = BitmapFactory.decodeFileDescriptor(again.getFileDescriptor(), null, d);
                    }
                }
            } catch (Exception e) {
                Log.w("home wallpaper file: " + Log.cause(e));
            }
            if (home == null) {
                Drawable dr = wm.getDrawable();
                if (dr instanceof BitmapDrawable) home = ((BitmapDrawable) dr).getBitmap();
            }
            if (home != null) Log.i("home wallpaper " + home.getWidth() + "x" + home.getHeight());
        } catch (Throwable t) {
            Log.w("home wallpaper: " + Log.cause(t));
        }
        return home;
    }

    /** The layer-stack a display shows (what goes on it), from the framework's display info. */
    static int layerStack(int displayId) {
        try {
            Class<?> g = Class.forName("android.hardware.display.DisplayManagerGlobal");
            Object dmg = g.getMethod("getInstance").invoke(null);
            Object info = g.getMethod("getDisplayInfo", int.class).invoke(dmg, displayId);
            return info.getClass().getField("layerStack").getInt(info);
        } catch (Throwable t) {
            return -1;
        }
    }

    /** One wallpaper layer under one display. */
    static final class Layer {
        private final SurfaceControl sc;
        private final Bitmap picture;
        private int w, h;

        private Layer(SurfaceControl sc, Bitmap picture) { this.sc = sc; this.picture = picture; }

        /** Null when there is no wallpaper picture or the phone does not allow the layer. */
        static Layer under(int displayId, int w, int h) {
            Bitmap pic = home();
            int stack = layerStack(displayId);
            if (pic == null || stack < 0) return null;
            try {
                SurfaceControl sc = new SurfaceControl.Builder().setName("OnSpot Desk wallpaper " + displayId)
                        .setBufferSize(w, h).setFormat(PixelFormat.OPAQUE).setOpaque(true).build();
                SurfaceControl.Transaction t = new SurfaceControl.Transaction();
                Method setStack = SurfaceControl.Transaction.class.getMethod("setLayerStack", SurfaceControl.class, int.class);
                setStack.invoke(t, sc, stack);
                t.setLayer(sc, -1_000_000); // beneath the display's own content
                t.setVisibility(sc, true);
                t.apply();
                Layer l = new Layer(sc, pic);
                l.draw(w, h);
                Log.i("wallpaper under display " + displayId);
                return l;
            } catch (Throwable e) {
                Throwable c = e instanceof java.lang.reflect.InvocationTargetException && e.getCause() != null ? e.getCause() : e;
                Log.w("wallpaper layer: " + Log.cause(c));
                return null;
            }
        }

        /** Draws the picture filling w x h (cropped to keep its shape, like a home screen). */
        synchronized void draw(int nw, int nh) {
            try {
                if (nw != w || nh != h) {
                    SurfaceControl.Transaction t = new SurfaceControl.Transaction();
                    t.setBufferSize(sc, nw, nh);
                    t.apply();
                    w = nw;
                    h = nh;
                }
                Surface s = new Surface(sc);
                Canvas c = s.lockHardwareCanvas();
                try {
                    float scale = Math.max((float) w / picture.getWidth(), (float) h / picture.getHeight());
                    int cw = Math.round(w / scale), ch = Math.round(h / scale);
                    int cx = (picture.getWidth() - cw) / 2, cy = (picture.getHeight() - ch) / 2;
                    c.drawColor(0xff000000);
                    c.drawBitmap(picture, new Rect(cx, cy, cx + cw, cy + ch), new Rect(0, 0, w, h), new Paint(Paint.FILTER_BITMAP_FLAG));
                } finally {
                    s.unlockCanvasAndPost(c);
                    s.release();
                }
            } catch (Throwable t) {
                Log.w("wallpaper draw: " + Log.cause(t));
            }
        }

        void release() {
            try {
                SurfaceControl.Transaction t = new SurfaceControl.Transaction();
                t.setVisibility(sc, false);
                t.reparent(sc, null);
                t.apply();
                sc.release();
            } catch (Throwable ignored) { }
        }
    }
}
