// Synced from desktop/agent by build-agent.js --sync-android. Edit it there.
package com.beyondzero.onspot.desk;

import android.content.ClipData;
import android.content.ClipboardManager;

/** The phone clipboard: tells the PC when it changes, and takes text from the PC. */
@android.annotation.SuppressLint("NewApi")
final class Clipboard {
    interface Listener { void onText(String text); }

    private final ClipboardManager cm;
    private volatile String lastSet;

    Clipboard(ClipboardManager cm) { this.cm = cm; }

    static Clipboard open() {
        try { return new Clipboard(Sys.clipboard()); } catch (Throwable t) { Log.w("clipboard unavailable: " + Log.cause(t)); return null; }
    }

    void listen(final Listener listener) {
        try {
            cm.addPrimaryClipChangedListener(() -> {
                String t = get();
                if (t != null && !t.equals(lastSet)) listener.onText(t);
            });
        } catch (Throwable t) {
            Log.w("clipboard listener unavailable: " + t);
        }
    }

    String get() {
        try {
            ClipData clip = cm.getPrimaryClip();
            if (clip == null || clip.getItemCount() == 0) return null;
            CharSequence s = clip.getItemAt(0).coerceToText(Sys.context());
            return s == null ? null : s.toString();
        } catch (Throwable t) {
            return null;
        }
    }

    boolean set(String text) {
        try {
            lastSet = text;
            cm.setPrimaryClip(ClipData.newPlainText("OnSpot", text));
            return true;
        } catch (Throwable t) {
            Log.w("clipboard set failed: " + t);
            return false;
        }
    }
}
