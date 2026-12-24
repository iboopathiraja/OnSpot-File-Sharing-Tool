// Synced from desktop/agent by build-agent.js --sync-android. Edit it there.
package com.beyondzero.onspot.desk;

import android.annotation.SuppressLint;
import android.graphics.Rect;
import android.os.Build;
import android.os.IBinder;
import android.view.Surface;

import java.lang.reflect.Method;

/**
 * A copy of the phone's own screen made with SurfaceControl (the way screen recorders work as the
 * shell user). Used for "show the phone's own screen" when the phone refuses an auto-mirror virtual
 * display, which needs CAPTURE_VIDEO_OUTPUT on some Android 10-12 phones (OPPO, Realme, ...).
 * It is not a logical display: no display id, and input goes to the phone's screen as usual.
 */
@SuppressLint({"PrivateApi", "DiscouragedPrivateApi", "BlockedPrivateApi"})
final class SurfaceMirror {
    private static Class<?> sc;
    private final IBinder token;
    private final int layerStack;

    private SurfaceMirror(IBinder token, int layerStack) {
        this.token = token;
        this.layerStack = layerStack;
    }

    private static synchronized Class<?> sc() throws ClassNotFoundException {
        if (sc == null) sc = Class.forName("android.view.SurfaceControl");
        return sc;
    }

    /** The phone screen's layer stack (what the main display shows); 0 on almost every phone. */
    private static int mainLayerStack() {
        try {
            Class<?> g = Class.forName("android.hardware.display.DisplayManagerGlobal");
            Object dmg = g.getMethod("getInstance").invoke(null);
            Object info = g.getMethod("getDisplayInfo", int.class).invoke(dmg, 0);
            return info.getClass().getField("layerStack").getInt(info);
        } catch (Throwable t) {
            return 0;
        }
    }

    static SurfaceMirror create(String name, Surface surface, int screenW, int screenH, int w, int h) throws Exception {
        // Secure displays (which also show secure windows) are allowed for the shell user up to Android 11.
        boolean secure = Build.VERSION.SDK_INT < 30 || (Build.VERSION.SDK_INT == 30 && !"S".equals(Build.VERSION.CODENAME));
        IBinder token = (IBinder) sc().getMethod("createDisplay", String.class, boolean.class).invoke(null, name, secure);
        SurfaceMirror m = new SurfaceMirror(token, mainLayerStack());
        try {
            m.set(surface, screenW, screenH, w, h);
        } catch (Exception e) {
            m.release();
            throw e;
        }
        return m;
    }

    /** Points the copy at a (new) encoder surface: the whole phone screen scaled to w x h. */
    void set(Surface surface, int screenW, int screenH, int w, int h) throws Exception {
        Class<?> c = sc();
        Method open = c.getMethod("openTransaction"), close = c.getMethod("closeTransaction");
        open.invoke(null);
        try {
            c.getMethod("setDisplaySurface", IBinder.class, Surface.class).invoke(null, token, surface);
            c.getMethod("setDisplayProjection", IBinder.class, int.class, Rect.class, Rect.class)
                    .invoke(null, token, 0, new Rect(0, 0, screenW, screenH), new Rect(0, 0, w, h));
            c.getMethod("setDisplayLayerStack", IBinder.class, int.class).invoke(null, token, layerStack);
        } finally {
            close.invoke(null);
        }
    }

    void release() {
        try { sc().getMethod("destroyDisplay", IBinder.class).invoke(null, token); } catch (Throwable ignored) { }
    }
}
