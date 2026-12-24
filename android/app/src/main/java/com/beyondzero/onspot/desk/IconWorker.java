// Synced from desktop/agent by build-agent.js --sync-android. Edit it there.
package com.beyondzero.onspot.desk;

import android.os.Looper;

import org.json.JSONArray;

/**
 * Short-lived helper process that draws app icons for the agent (see Apps.icons):
 *   app_process / com.beyondzero.onspot.desk.IconWorker <size> <package>...
 * Prints "BEGIN pkg" before each icon and "OK pkg <base64>" or "ERR pkg" after it, so if drawing
 * one icon aborts this process, the agent knows exactly which app did it.
 */
public final class IconWorker {
    private IconWorker() {}

    public static void main(String[] args) throws Exception {
        Looper.prepareMainLooper();
        int size = Integer.parseInt(args[0]);
        JSONArray pkgs = new JSONArray();
        for (int i = 1; i < args.length; i++) pkgs.put(args[i]);
        final java.io.PrintStream out = System.out;
        Apps.iconsHere(pkgs, size, new Apps.IconSink() {
            @Override public void begin(String pkg) { out.println("BEGIN " + pkg); out.flush(); }
            @Override public void done(String pkg, String b64) { out.println(b64 != null ? "OK " + pkg + " " + b64 : "ERR " + pkg); out.flush(); }
        });
        System.exit(0);
    }
}
