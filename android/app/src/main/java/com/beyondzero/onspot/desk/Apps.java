// Synced from desktop/agent by build-agent.js --sync-android. Edit it there.
package com.beyondzero.onspot.desk;

import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.util.List;
import java.util.regex.Pattern;

/** Launchable apps with their real names and icons, and starting an app on a given display. */
@android.annotation.SuppressLint({"NewApi", "QueryPermissionsNeeded"})
final class Apps {
    private static final Pattern NAME = Pattern.compile("[A-Za-z0-9_.$]{1,200}");

    private Apps() {}

    static JSONArray list() throws Exception {
        PackageManager pm = Sys.context().getPackageManager();
        Intent i = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        List<ResolveInfo> found = pm.queryIntentActivities(i, 0);
        JSONArray out = new JSONArray();
        for (ResolveInfo ri : found) {
            if (ri.activityInfo == null) continue;
            JSONObject o = new JSONObject();
            o.put("pkg", ri.activityInfo.packageName);
            o.put("activity", ri.activityInfo.name);
            CharSequence label = ri.loadLabel(pm);
            o.put("label", label == null ? ri.activityInfo.packageName : label.toString());
            ApplicationInfo ai = ri.activityInfo.applicationInfo;
            o.put("system", ai != null && (ai.flags & ApplicationInfo.FLAG_SYSTEM) != 0);
            try { o.put("version", pm.getPackageInfo(ri.activityInfo.packageName, 0).getLongVersionCode()); } catch (Exception ignored) { }
            out.put(o);
        }
        return out;
    }

    /**
     * PNG icons, base64, keyed by package, drawn in a separate helper process (IconWorker).
     * Some phones build certain icons in ways that abort a shell process (Samsung's Calendar icon
     * draws today's date, which needs fonts a shell program doesn't have). If the helper dies, the
     * agent stays up: the package it was on is skipped and a fresh helper does the rest.
     */
    static JSONObject icons(JSONArray packages, int size) throws Exception {
        java.util.List<String> todo = new java.util.ArrayList<>();
        for (int i = 0; i < packages.length() && i < 400; i++) {
            String p = packages.optString(i);
            if (NAME.matcher(p).matches()) todo.add(p);
        }
        JSONObject out = new JSONObject();
        String classpath = System.getProperty("java.class.path");
        int restarts = 0;
        while (!todo.isEmpty() && restarts < 12) {
            java.util.List<String> cmd = new java.util.ArrayList<>();
            java.util.Collections.addAll(cmd, "app_process", "/", IconWorker.class.getName(), String.valueOf(size));
            cmd.addAll(todo);
            ProcessBuilder pb = new ProcessBuilder(cmd).redirectErrorStream(true);
            pb.environment().put("CLASSPATH", classpath);
            Process p = pb.start();
            String current = null; // the package the helper is drawing right now
            try (java.io.BufferedReader r = new java.io.BufferedReader(new java.io.InputStreamReader(p.getInputStream()))) {
                String line;
                while ((line = r.readLine()) != null) {
                    if (line.startsWith("BEGIN ")) { current = line.substring(6).trim(); continue; }
                    String[] parts = line.split(" ", 3);
                    if (parts.length >= 2 && (parts[0].equals("OK") || parts[0].equals("ERR"))) {
                        if (parts[0].equals("OK") && parts.length == 3) out.put(parts[1], parts[2]);
                        todo.remove(parts[1]);
                        current = null;
                    }
                }
            }
            int code = p.waitFor();
            if (todo.isEmpty()) break;
            // The helper died part-way: skip the package that took it down, carry on with the rest.
            String culprit = current != null && todo.contains(current) ? current : todo.get(0);
            Log.w("icon helper stopped on " + culprit + " (exit " + code + "), skipping it");
            todo.remove(culprit);
            restarts++;
        }
        return out;
    }

    /** Draws icons in this process (used by IconWorker, never by the agent itself). */
    static JSONObject iconsHere(JSONArray packages, int size, IconSink sink) throws Exception {
        boolean fonts = Sys.ensureFonts(); // some icons draw text: that needs a default font
        PackageManager pm = Sys.context().getPackageManager();
        size = Math.max(32, Math.min(256, size));
        JSONObject out = new JSONObject();
        for (int i = 0; i < packages.length() && i < 400; i++) {
            String pkg = packages.optString(i);
            if (!NAME.matcher(pkg).matches()) continue;
            if (sink != null) sink.begin(pkg);
            try {
                Intent launch = pm.getLaunchIntentForPackage(pkg);
                ResolveInfo ri = launch != null ? pm.resolveActivity(launch, 0) : null;
                Drawable d;
                try {
                    d = ri != null ? ri.loadIcon(pm) : pm.getApplicationIcon(pkg);
                } catch (Throwable t) {
                    // OPPO / Realme / OnePlus theme third-party icons with code that needs a running app
                    // (Application.getResources()), which a shell program doesn't have: use the app's own icon.
                    d = rawIcon(pm, pkg, ri);
                }
                if (!fonts && !textFree(d)) { if (sink != null) sink.done(pkg, null); continue; }
                Bitmap b = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
                Canvas c = new Canvas(b);
                d.setBounds(0, 0, size, size);
                d.draw(c);
                ByteArrayOutputStream png = new ByteArrayOutputStream();
                b.compress(Bitmap.CompressFormat.PNG, 100, png);
                b.recycle();
                String b64 = Base64.encodeToString(png.toByteArray(), Base64.NO_WRAP);
                out.put(pkg, b64);
                if (sink != null) sink.done(pkg, b64);
            } catch (Throwable t) {
                Log.w("icon " + pkg + ": " + Log.cause(t));
                if (sink != null) sink.done(pkg, null);
            }
        }
        return out;
    }

    interface IconSink { void begin(String pkg); void done(String pkg, String base64OrNull); }

    /** The icon straight from the app's resources, skipping the phone's icon theming. */
    private static Drawable rawIcon(PackageManager pm, String pkg, ResolveInfo ri) throws Exception {
        ApplicationInfo ai = pm.getApplicationInfo(pkg, 0);
        int res = ri != null && ri.activityInfo != null ? ri.activityInfo.getIconResource() : 0;
        if (res == 0) res = ai.icon;
        if (res == 0) throw new IllegalStateException("no icon");
        android.content.res.Resources r = pm.getResourcesForApplication(ai);
        Drawable d = r.getDrawableForDensity(res, android.util.DisplayMetrics.DENSITY_XXXHIGH, null);
        if (d == null) throw new IllegalStateException("no icon");
        return d;
    }

    /**
     * True when drawing `d` certainly draws no text: pictures, vectors, colours, shapes and the
     * standard containers of those. Anything else (like a calendar icon that draws today's date)
     * might, and drawing text without a default font would abort the process.
     */
    static boolean textFree(Drawable d) {
        if (d == null) return true;
        if (d instanceof android.graphics.drawable.BitmapDrawable || d instanceof android.graphics.drawable.ColorDrawable
                || d instanceof android.graphics.drawable.GradientDrawable || d instanceof android.graphics.drawable.VectorDrawable
                || d instanceof android.graphics.drawable.NinePatchDrawable || d instanceof android.graphics.drawable.ShapeDrawable) return true;
        if (d instanceof android.graphics.drawable.AdaptiveIconDrawable) {
            android.graphics.drawable.AdaptiveIconDrawable a = (android.graphics.drawable.AdaptiveIconDrawable) d;
            return textFree(a.getBackground()) && textFree(a.getForeground()) && (android.os.Build.VERSION.SDK_INT < 33 || textFree(a.getMonochrome()));
        }
        if (d instanceof android.graphics.drawable.LayerDrawable) {
            android.graphics.drawable.LayerDrawable l = (android.graphics.drawable.LayerDrawable) d;
            for (int i = 0; i < l.getNumberOfLayers(); i++) if (!textFree(l.getDrawable(i))) return false;
            return true;
        }
        if (d instanceof android.graphics.drawable.DrawableWrapper) return textFree(((android.graphics.drawable.DrawableWrapper) d).getDrawable());
        if (d instanceof android.graphics.drawable.DrawableContainer) return textFree(d.getCurrent());
        return false;
    }

    /** Starts an app's launcher activity on a display (freeform window if asked and supported). */
    static String start(String pkg, String activity, int displayId, boolean freeform) {
        if (!NAME.matcher(pkg).matches() || (activity != null && !NAME.matcher(activity).matches())) {
            throw new IllegalArgumentException("bad app name");
        }
        String component = activity != null ? pkg + "/" + activity : null;
        if (component == null) {
            String resolved = Sys.exec("cmd", "package", "resolve-activity", "--brief", "-c", "android.intent.category.LAUNCHER", pkg).trim();
            String[] lines = resolved.split("\n");
            component = lines[lines.length - 1].trim();
            if (!component.contains("/")) throw new IllegalArgumentException("app has no launcher screen");
        }
        java.util.ArrayList<String> cmd = new java.util.ArrayList<>();
        java.util.Collections.addAll(cmd, "am", "start", "--display", String.valueOf(displayId),
                "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "-f", "0x10200000");
        if (freeform) java.util.Collections.addAll(cmd, "--windowingMode", "5");
        java.util.Collections.addAll(cmd, "-n", component);
        return Sys.exec(cmd.toArray(new String[0]));
    }
}
