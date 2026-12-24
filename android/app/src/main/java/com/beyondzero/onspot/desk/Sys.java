// Synced from desktop/agent by build-agent.js --sync-android. Edit it there.
package com.beyondzero.onspot.desk;

import android.content.AttributionSource;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.ContextWrapper;
import android.hardware.display.DisplayManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.view.InputEvent;
import android.view.MotionEvent;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;

/**
 * Access to Android system services from a plain app_process program running as the shell user.
 * There is no app here, so we build a minimal Context that identifies itself as the shell package
 * (the only package the shell uid may claim), and reach the few non-public calls by reflection.
 */
@android.annotation.SuppressLint({"NewApi", "PrivateApi", "DiscouragedPrivateApi", "SoonBlockedPrivateApi"})
final class Sys {
    static final String SHELL_PACKAGE = "com.android.shell";
    static final int SHELL_UID = 2000;

    private static Context context;
    private static DisplayManager displayManager;
    private static ClipboardManager clipboard;
    private static Object inputManager;
    private static Method injectMethod;
    private static Method setDisplayIdMethod;
    private static Method setActionButtonMethod;

    private Sys() {}

    /** A Context that speaks for com.android.shell, built on the framework's system context. */
    static final class ShellContext extends ContextWrapper {
        ShellContext(Context base) { super(base); }
        @Override public String getPackageName() { return SHELL_PACKAGE; }
        @Override public String getOpPackageName() { return SHELL_PACKAGE; }
        @Override public Context getApplicationContext() { return this; }
        @Override public AttributionSource getAttributionSource() {
            if (Build.VERSION.SDK_INT >= 31) {
                return new AttributionSource.Builder(SHELL_UID).setPackageName(SHELL_PACKAGE).build();
            }
            return super.getAttributionSource();
        }
    }

    static synchronized Context context() throws Exception {
        if (context != null) return context;
        Class<?> at = Class.forName("android.app.ActivityThread");
        // A bare framework thread (not ActivityThread.systemMain(): that also starts Android's font
        // engine, and drawing app icons later starts it again, which aborts the process on some
        // phones). Must run on a thread with a Looper (main).
        Object thread;
        try {
            Constructor<?> c = at.getDeclaredConstructor();
            c.setAccessible(true);
            thread = c.newInstance();
            Field cur = at.getDeclaredField("sCurrentActivityThread");
            cur.setAccessible(true);
            cur.set(null, thread);
            giveConfiguration(at, thread);
        } catch (Throwable t) {
            Log.w("bare framework thread unavailable, using systemMain: " + Log.cause(t));
            thread = at.getMethod("systemMain").invoke(null);
        }
        Context system = (Context) at.getMethod("getSystemContext").invoke(thread);
        context = new ShellContext(system);
        giveApplication(at, thread, context);
        return context;
    }

    /**
     * Some phones' framework code asks for the running app (ActivityThread.currentApplication()), which a
     * shell program doesn't have: OPPO / Realme / OnePlus (ColorOS) icon theming and resource loading do
     * this for every third-party app icon and fail. A stand-in Application on our context fixes that.
     */
    private static void giveApplication(Class<?> at, Object thread, Context base) {
        try {
            android.app.Application app = new android.app.Application();
            Method attach = android.content.ContextWrapper.class.getDeclaredMethod("attachBaseContext", Context.class);
            attach.setAccessible(true);
            attach.invoke(app, base);
            Field f = at.getDeclaredField("mInitialApplication");
            f.setAccessible(true);
            if (f.get(thread) == null) f.set(thread, app);
        } catch (Throwable t) {
            Log.w("no stand-in application: " + Log.cause(t));
        }
    }

    /**
     * Some phones' services (Samsung One UI) read the current configuration from the framework thread
     * when they are created. A bare thread has none, so give it one: the system's own configuration.
     */
    private static void giveConfiguration(Class<?> at, Object thread) {
        try {
            Field f = at.getDeclaredField("mConfigurationController");
            f.setAccessible(true);
            Object controller = f.get(thread);
            if (controller == null) {
                Class<?> cc = Class.forName("android.app.ConfigurationController");
                Constructor<?> make = cc.getDeclaredConstructors()[0];
                make.setAccessible(true);
                controller = make.newInstance(thread);
                f.set(thread, controller);
            }
            android.content.res.Configuration config = new android.content.res.Configuration(android.content.res.Resources.getSystem().getConfiguration());
            for (Class<?> k = controller.getClass(); k != null; k = k.getSuperclass()) {
                for (Field cf : k.getDeclaredFields()) {
                    if (cf.getType() == android.content.res.Configuration.class && cf.getName().equals("mConfiguration")) {
                        cf.setAccessible(true);
                        if (cf.get(controller) == null) cf.set(controller, config);
                    }
                }
            }
        } catch (NoSuchFieldException e) {
            // Older Android keeps the configuration elsewhere and does not need this.
        } catch (Throwable t) {
            Log.w("configuration: " + Log.cause(t));
        }
    }

    private static Boolean fontsOk;

    /**
     * Give this process a default font. Apps get the system fonts when they start; a shell program
     * does not, and drawing any text (some icons draw it, like a calendar's date) without a default
     * font aborts the whole process. Returns false if no default font could be set; then the caller
     * must not draw anything that might draw text.
     */
    static synchronized boolean ensureFonts() {
        if (fontsOk != null) return fontsOk;
        fontsOk = false;
        if (Build.VERSION.SDK_INT < 31) { fontsOk = true; return true; } // fonts load with Typeface itself
        try {
            Method m = android.graphics.Typeface.class.getDeclaredMethod("loadPreinstalledSystemFontMap");
            m.setAccessible(true);
            m.invoke(null);
            fontsOk = true;
            Log.i("system fonts loaded");
            return true;
        } catch (Throwable t) {
            Log.w("system font map unavailable (" + Log.cause(t) + "), setting a default font directly");
        }
        // Fallback (Samsung): build a font from /system/fonts and make it the native default.
        String[] names = {"Roboto-Regular.ttf", "RobotoStatic-Regular.ttf", "NotoSans-Regular.ttf", "DroidSans.ttf"};
        for (String n : names) {
            java.io.File f = new java.io.File("/system/fonts", n);
            if (!f.isFile()) continue;
            try {
                android.graphics.Typeface face = new android.graphics.Typeface.Builder(f).build();
                if (face == null) continue;
                Method setDefault = android.graphics.Typeface.class.getDeclaredMethod("setDefault", android.graphics.Typeface.class);
                setDefault.setAccessible(true);
                setDefault.invoke(null, face);
                fontsOk = true;
                Log.i("default font set from " + n);
                return true;
            } catch (Throwable t) {
                Log.w("default font " + n + ": " + Log.cause(t));
            }
        }
        return false;
    }

    static synchronized DisplayManager displays() throws Exception {
        if (displayManager == null) {
            Constructor<DisplayManager> c = DisplayManager.class.getDeclaredConstructor(Context.class);
            c.setAccessible(true);
            displayManager = c.newInstance(context());
        }
        return displayManager;
    }

    static synchronized ClipboardManager clipboard() throws Exception {
        if (clipboard == null) {
            Constructor<ClipboardManager> c = ClipboardManager.class.getDeclaredConstructor(Context.class, Handler.class);
            c.setAccessible(true);
            clipboard = c.newInstance(context(), new Handler(Looper.getMainLooper()));
        }
        return clipboard;
    }

    /** Injects an input event into a display (asynchronously, like a real device would). */
    static boolean inject(InputEvent event, int displayId) {
        try {
            synchronized (Sys.class) {
                if (injectMethod == null) {
                    Object im = null;
                    try {
                        Class<?> g = Class.forName("android.hardware.input.InputManagerGlobal");
                        im = g.getMethod("getInstance").invoke(null);
                    } catch (Throwable ignored) {
                        Class<?> m = Class.forName("android.hardware.input.InputManager");
                        im = m.getMethod("getInstance").invoke(null);
                    }
                    inputManager = im;
                    injectMethod = im.getClass().getMethod("injectInputEvent", InputEvent.class, int.class);
                    setDisplayIdMethod = InputEvent.class.getMethod("setDisplayId", int.class);
                }
            }
            if (displayId != 0) setDisplayIdMethod.invoke(event, displayId);
            return (Boolean) injectMethod.invoke(inputManager, event, 0 /* async */);
        } catch (Throwable t) {
            Log.w("inject failed: " + t);
            return false;
        }
    }

    static void setActionButton(MotionEvent e, int button) {
        try {
            if (setActionButtonMethod == null) setActionButtonMethod = MotionEvent.class.getMethod("setActionButton", int.class);
            setActionButtonMethod.invoke(e, button);
        } catch (Throwable ignored) { /* older Android: buttons still work via buttonState */ }
    }

    /** Runs a shell command (we are the shell user) and returns its output, or "" on failure. */
    static String exec(String... cmd) {
        try {
            Process p = new ProcessBuilder(cmd).redirectErrorStream(true).start();
            StringBuilder sb = new StringBuilder();
            try (BufferedReader r = new BufferedReader(new InputStreamReader(p.getInputStream()))) {
                String line;
                while ((line = r.readLine()) != null) sb.append(line).append('\n');
            }
            p.waitFor();
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
    }
}
