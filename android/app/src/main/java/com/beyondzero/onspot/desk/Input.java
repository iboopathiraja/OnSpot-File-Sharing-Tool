// Synced from desktop/agent by build-agent.js --sync-android. Edit it there.
package com.beyondzero.onspot.desk;

import android.os.SystemClock;
import android.view.InputDevice;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;

/**
 * Turns compact input messages from the PC into Android input events on one display.
 *
 * Message (big-endian): u8 type, u16 display handle, then
 *   1 TOUCH  u8 action(0 down,1 up,2 move,3 cancel) u8 pointer u8 tool(0 finger,1 mouse,2 pen)
 *            u16 x u16 y (0..65535 across the display) u16 pressure u8 buttons u8 actionButton
 *   2 HOVER  u16 x u16 y
 *   3 SCROLL u16 x u16 y i16 h i16 v (wheel notches × 256)
 *   4 KEY    u8 action(0 down,1 up) u16 keycode u32 meta u16 repeat
 *   5 TEXT   u16 length, UTF-8
 */
@android.annotation.SuppressLint("NewApi")
final class Input {
    static final int TOUCH = 1, HOVER = 2, SCROLL = 3, KEY = 4, TEXT = 5;
    private static final int MAX_POINTERS = 10;

    interface Displays { DisplayStream get(int handle); }

    private final Displays displays;
    private final Clipboard clipboard;
    // Touch pointers currently down (fingers / pens), shared by all displays: one PC, one hand.
    private final int[] ids = new int[MAX_POINTERS];
    private final MotionEvent.PointerProperties[] props = new MotionEvent.PointerProperties[MAX_POINTERS];
    private final MotionEvent.PointerCoords[] coords = new MotionEvent.PointerCoords[MAX_POINTERS];
    private int count;
    private long touchDown;
    private long mouseDown;
    private int mouseButtons;
    private KeyCharacterMap charMap;

    Input(Displays displays, Clipboard clipboard) {
        this.displays = displays;
        this.clipboard = clipboard;
        for (int i = 0; i < MAX_POINTERS; i++) {
            props[i] = new MotionEvent.PointerProperties();
            coords[i] = new MotionEvent.PointerCoords();
        }
    }

    void handle(ByteBuffer b) {
        int type = b.get() & 0xff;
        DisplayStream d = displays.get(b.getShort() & 0xffff);
        if (d == null) return;
        int display = d.inputDisplayId();
        switch (type) {
            case TOUCH: {
                int action = b.get(), pointer = b.get() & 0xff, tool = b.get();
                float[] p = d.toDisplay(px(b.getShort(), d.width()), px(b.getShort(), d.height()));
                float x = p[0], y = p[1];
                float pressure = (b.getShort() & 0xffff) / 65535f;
                int buttons = b.get() & 0xff, actionButton = b.get() & 0xff;
                if (tool == 1) mouse(display, action, x, y, buttons, actionButton);
                else touch(display, action, pointer, tool == 2, x, y, pressure);
                break;
            }
            case HOVER: {
                float[] p = d.toDisplay(px(b.getShort(), d.width()), px(b.getShort(), d.height()));
                float x = p[0], y = p[1];
                if (count > 0 || mouseButtons != 0) break;
                long now = SystemClock.uptimeMillis();
                inject(mouseEvent(now, now, MotionEvent.ACTION_HOVER_MOVE, x, y, 0, 0), display);
                break;
            }
            case SCROLL: {
                float[] p = d.toDisplay(px(b.getShort(), d.width()), px(b.getShort(), d.height()));
                float x = p[0], y = p[1];
                float h = b.getShort() / 256f, v = b.getShort() / 256f;
                long now = SystemClock.uptimeMillis();
                MotionEvent e = mouseEvent(now, now, MotionEvent.ACTION_SCROLL, x, y, 0, 0, h, v);
                inject(e, display);
                break;
            }
            case KEY: {
                int action = b.get(), code = b.getShort() & 0xffff, meta = b.getInt(), repeat = b.getShort() & 0xffff;
                long now = SystemClock.uptimeMillis();
                key(display, new KeyEvent(now, now, action == 0 ? KeyEvent.ACTION_DOWN : KeyEvent.ACTION_UP, code, repeat, meta,
                        KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD));
                break;
            }
            case TEXT: {
                byte[] utf8 = new byte[b.getShort() & 0xffff];
                b.get(utf8);
                text(display, new String(utf8, StandardCharsets.UTF_8));
                break;
            }
            default:
                break;
        }
    }

    private static float px(short v, int size) { return (v & 0xffff) / 65535f * (size - 1); }

    private void touch(int display, int action, int pointer, boolean pen, float x, float y, float pressure) {
        long now = SystemClock.uptimeMillis();
        int idx = indexOf(pointer);
        int act;
        if (action == 0) {
            if (idx < 0) {
                if (count == MAX_POINTERS) return;
                idx = count++;
                ids[idx] = pointer;
                props[idx].clear();
                props[idx].id = pointer;
                props[idx].toolType = pen ? MotionEvent.TOOL_TYPE_STYLUS : MotionEvent.TOOL_TYPE_FINGER;
            }
            if (count == 1) touchDown = now;
            act = count == 1 ? MotionEvent.ACTION_DOWN : MotionEvent.ACTION_POINTER_DOWN | (idx << MotionEvent.ACTION_POINTER_INDEX_SHIFT);
        } else if (idx < 0) {
            return;
        } else if (action == 1) {
            act = count == 1 ? MotionEvent.ACTION_UP : MotionEvent.ACTION_POINTER_UP | (idx << MotionEvent.ACTION_POINTER_INDEX_SHIFT);
        } else if (action == 3) {
            act = MotionEvent.ACTION_CANCEL;
        } else {
            act = MotionEvent.ACTION_MOVE;
        }
        coords[idx].clear();
        coords[idx].x = x;
        coords[idx].y = y;
        coords[idx].pressure = action == 1 ? 0f : (pressure > 0 ? pressure : 1f);
        coords[idx].size = 1f;
        MotionEvent e = MotionEvent.obtain(touchDown, now, act, count, props, coords, 0, 0, 1f, 1f, 0, 0,
                pen ? InputDevice.SOURCE_STYLUS : InputDevice.SOURCE_TOUCHSCREEN, 0);
        inject(e, display);
        if (action == 1) remove(idx);
        if (action == 3) count = 0;
    }

    private int indexOf(int pointer) {
        for (int i = 0; i < count; i++) if (ids[i] == pointer) return i;
        return -1;
    }

    private void remove(int idx) {
        for (int i = idx; i < count - 1; i++) {
            ids[i] = ids[i + 1];
            MotionEvent.PointerProperties p = props[i]; props[i] = props[i + 1]; props[i + 1] = p;
            MotionEvent.PointerCoords c = coords[i]; coords[i] = coords[i + 1]; coords[i + 1] = c;
        }
        count--;
    }

    /** A real mouse pointer: hover, right-click menus and text selection work like on a PC. */
    private void mouse(int display, int action, float x, float y, int buttons, int actionButton) {
        long now = SystemClock.uptimeMillis();
        if (action == 0) {
            boolean first = mouseButtons == 0;
            mouseButtons = buttons;
            if (first) {
                mouseDown = now;
                inject(mouseEvent(mouseDown, now, MotionEvent.ACTION_DOWN, x, y, buttons, 0), display);
            }
            inject(mouseEvent(mouseDown, now, MotionEvent.ACTION_BUTTON_PRESS, x, y, buttons, actionButton), display);
        } else if (action == 1) {
            mouseButtons = buttons;
            inject(mouseEvent(mouseDown, now, MotionEvent.ACTION_BUTTON_RELEASE, x, y, buttons, actionButton), display);
            if (buttons == 0) inject(mouseEvent(mouseDown, now, MotionEvent.ACTION_UP, x, y, 0, 0), display);
        } else if (mouseButtons != 0) {
            inject(mouseEvent(mouseDown, now, MotionEvent.ACTION_MOVE, x, y, mouseButtons, 0), display);
        }
    }

    private static MotionEvent mouseEvent(long down, long now, int action, float x, float y, int buttons, int actionButton) {
        return mouseEvent(down, now, action, x, y, buttons, actionButton, 0f, 0f);
    }

    private static MotionEvent mouseEvent(long down, long now, int action, float x, float y, int buttons, int actionButton, float h, float v) {
        MotionEvent.PointerProperties[] p = {new MotionEvent.PointerProperties()};
        p[0].id = 0;
        p[0].toolType = MotionEvent.TOOL_TYPE_MOUSE;
        MotionEvent.PointerCoords[] c = {new MotionEvent.PointerCoords()};
        c[0].x = x;
        c[0].y = y;
        c[0].pressure = buttons != 0 ? 1f : 0f;
        if (h != 0f) c[0].setAxisValue(MotionEvent.AXIS_HSCROLL, h);
        if (v != 0f) c[0].setAxisValue(MotionEvent.AXIS_VSCROLL, v);
        MotionEvent e = MotionEvent.obtain(down, now, action, 1, p, c, 0, buttons, 1f, 1f, 0, 0, InputDevice.SOURCE_MOUSE, 0);
        if (actionButton != 0) Sys.setActionButton(e, actionButton);
        return e;
    }

    private void key(int display, KeyEvent e) {
        Sys.inject(e, display);
    }

    /** Types text; characters the virtual keyboard can't produce (emoji, most scripts) are pasted. */
    private void text(int display, String s) {
        if (charMap == null) charMap = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD);
        KeyEvent[] events = charMap.getEvents(s.toCharArray());
        if (events != null) {
            for (KeyEvent e : events) Sys.inject(e, display);
            return;
        }
        if (clipboard != null && clipboard.set(s)) {
            long now = SystemClock.uptimeMillis();
            key(display, new KeyEvent(now, now, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_PASTE, 0, 0, KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD));
            key(display, new KeyEvent(now, now, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_PASTE, 0, 0, KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD));
        }
    }

    private static void inject(MotionEvent e, int display) {
        Sys.inject(e, display);
        e.recycle();
    }
}
