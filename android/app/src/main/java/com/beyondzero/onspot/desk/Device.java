// Synced from desktop/agent by build-agent.js --sync-android. Edit it there.
package com.beyondzero.onspot.desk;

import android.annotation.SuppressLint;
import android.content.Context;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/** Phone-wide things: screen power, staying awake, notifications, the phone's Wi-Fi addresses. */
@SuppressLint({"NewApi", "WakelockTimeout", "InvalidWakeLockTag"})
final class Device {
    private static PowerManager.WakeLock wakeLock;
    private static String savedStayOn;

    private Device() {}

    /** Turn the phone's own screen off or on. Virtual displays keep running (Android 13+). */
    static void screen(boolean on) {
        int code = on ? KeyEvent.KEYCODE_WAKEUP : KeyEvent.KEYCODE_SLEEP;
        long now = SystemClock.uptimeMillis();
        Sys.inject(new KeyEvent(now, now, KeyEvent.ACTION_DOWN, code, 0, 0, KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD), 0);
        Sys.inject(new KeyEvent(now, now, KeyEvent.ACTION_UP, code, 0, 0, KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD), 0);
    }

    /**
     * Keep the phone working while the PC uses it: a partial wake lock (the CPU keeps running with the
     * screen off) and "stay awake while charging". Both are undone when the PC disconnects.
     */
    static synchronized void keepAwake(boolean on) {
        try {
            if (on && wakeLock == null) {
                PowerManager pm = (PowerManager) Sys.context().getSystemService(Context.POWER_SERVICE);
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "OnSpot:desk");
                wakeLock.acquire();
            } else if (!on && wakeLock != null) {
                if (wakeLock.isHeld()) wakeLock.release();
                wakeLock = null;
            }
        } catch (Throwable t) {
            Log.w("wake lock: " + t);
        }
        if (on && savedStayOn == null) {
            savedStayOn = Sys.exec("settings", "get", "global", "stay_on_while_plugged_in").trim();
            Sys.exec("settings", "put", "global", "stay_on_while_plugged_in", "7");
        } else if (!on && savedStayOn != null) {
            Sys.exec("settings", "put", "global", "stay_on_while_plugged_in", savedStayOn.matches("\\d+") ? savedStayOn : "0");
            savedStayOn = null;
        }
    }

    /**
     * The interesting lines of the notification list (records, flags, time, title and text). The PC
     * parses them; the dump is used because the shell user may read it but may not listen.
     */
    static String notifications() {
        StringBuilder sb = new StringBuilder();
        try {
            Process p = new ProcessBuilder("dumpsys", "notification", "--noredact").redirectErrorStream(true).start();
            try (BufferedReader r = new BufferedReader(new InputStreamReader(p.getInputStream()))) {
                String line;
                boolean inList = false;
                while ((line = r.readLine()) != null) {
                    String t = line.trim();
                    if (t.startsWith("Notification List:")) { inList = true; continue; }
                    if (!inList) continue;
                    if (!line.startsWith("    ") && !t.isEmpty() && !t.startsWith("NotificationRecord(")) break; // next section
                    if (t.startsWith("NotificationRecord(") || t.startsWith("flags=") || t.startsWith("when=")
                            || t.startsWith("android.title=") || t.startsWith("android.text=") || t.startsWith("android.bigText=")
                            || t.startsWith("android.subText=") || t.startsWith("android.conversationTitle=")) {
                        sb.append(t).append('\n');
                        if (sb.length() > 400_000) break;
                    }
                }
            }
            p.destroy();
        } catch (Exception e) {
            Log.w("notifications: " + e);
        }
        return sb.toString();
    }

    /** IPv4 addresses of the phone's Wi-Fi (and Ethernet) interfaces. */
    static List<String> lanAddresses() {
        List<String> out = new ArrayList<>();
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                String n = ni.getName();
                if (!(n.startsWith("wlan") || n.startsWith("eth") || n.startsWith("ap") || n.startsWith("swlan"))) continue;
                for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                    if (a instanceof Inet4Address && !a.isLoopbackAddress()) out.add(a.getHostAddress());
                }
            }
        } catch (Exception ignored) { }
        return out;
    }

    static void restore() {
        keepAwake(false);
    }
}
