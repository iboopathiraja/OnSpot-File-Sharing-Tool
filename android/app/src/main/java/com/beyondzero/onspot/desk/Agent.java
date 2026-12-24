// Synced from desktop/agent by build-agent.js --sync-android. Edit it there.
package com.beyondzero.onspot.desk;

import android.annotation.SuppressLint;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.util.DisplayMetrics;
import android.view.Display;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.Closeable;
import java.io.DataInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * OnSpot Desk agent: started by the PC over adb as
 *   CLASSPATH=<jar or OnSpot apk> app_process / com.beyondzero.onspot.desk.Agent <socket-name> <token-hex>
 * It listens on an abstract local socket (reachable only through adb) and, if the PC asks, on an
 * encrypted direct Wi-Fi socket. Every link must start with the session token. The agent lives
 * exactly as long as the PC's control link, and undoes its phone settings when it ends.
 *
 * Every link starts with: 32-byte token, u8 link type (0 control, 1 video, 2 audio); video adds
 * u16 display handle. Control link frames: u8 kind, u32 length, payload.
 * Kind 1 = JSON (both ways), 2 = input (to the phone).
 */
@SuppressLint("NewApi")
public final class Agent {
    static final String VERSION = "8"; // bump on every agent change: the PC uses the OnSpot app's copy only when it matches
    private static final Pattern VIEW_URL = Pattern.compile("^(https://|market://search\\?q=)[^\\s'\"`<>]{1,800}$");
    static final int KIND_JSON = 1, KIND_INPUT = 2;
    static final int LINK_CONTROL = 0, LINK_VIDEO = 1, LINK_AUDIO = 2;
    private static final int MAX_FRAME = 4 << 20;

    private final byte[] token;
    private final Map<Integer, DisplayStream> displays = new ConcurrentHashMap<>();
    // Requests run one at a time on a thread with its own message loop: some phones (Samsung One UI)
    // create Android Handlers inside display and media calls, which needs a Looper on that thread.
    private final Handler ops;
    private final Clipboard clipboard;
    private final Input input;
    private volatile OutputStream control;
    private volatile AudioCapture audio;
    private volatile boolean audioOpus = true;
    private DirectLink direct;
    private int nextHandle = 1;

    private Agent(byte[] token) {
        this.token = token;
        this.clipboard = Clipboard.open();
        this.input = new Input(displays::get, clipboard);
        HandlerThread t = new HandlerThread("ops");
        t.start();
        this.ops = new Handler(t.getLooper());
    }

    public static void main(String[] args) throws Exception {
        if (args.length < 2) { System.err.println("usage: Agent <socket> <token-hex>"); System.exit(2); }
        Looper.prepareMainLooper();
        try { Sys.context(); } catch (Throwable t) { Log.w("framework context: " + Log.cause(t)); } // on the main thread
        final Agent agent = new Agent(hex(args[1]));
        final LocalServerSocket server = new LocalServerSocket(args[0]);
        Thread accept = new Thread(() -> agent.acceptLoop(server), "accept");
        accept.setDaemon(true);
        accept.start();
        // Nobody connected in time (the PC gave up): leave nothing behind.
        Thread watchdog = new Thread(() -> {
            try { Thread.sleep(20_000); } catch (InterruptedException ignored) { }
            if (agent.control == null) { Log.w("no PC connected, exiting"); System.exit(0); }
        }, "watchdog");
        watchdog.setDaemon(true);
        watchdog.start();
        Runtime.getRuntime().addShutdownHook(new Thread(Device::restore));
        Log.status("READY " + VERSION);
        Looper.loop(); // clipboard callbacks arrive here
    }

    private void acceptLoop(LocalServerSocket server) {
        while (true) {
            try {
                final LocalSocket s = server.accept();
                Thread t = new Thread(() -> {
                    try { link(s.getInputStream(), s.getOutputStream(), s); } catch (IOException ignored) { }
                }, "link");
                t.setDaemon(true);
                t.start();
            } catch (IOException e) {
                Log.w("accept: " + e);
                return;
            }
        }
    }

    private void link(InputStream raw, OutputStream out, Closeable socket) {
        if (Looper.myLooper() == null) Looper.prepare(); // audio capture may create Handlers
        try {
            DataInputStream in = new DataInputStream(raw);
            byte[] got = new byte[32];
            in.readFully(got);
            if (!MessageDigest.isEqual(got, token)) { socket.close(); return; }
            int type = in.readUnsignedByte();
            if (type == LINK_CONTROL) {
                if (control != null) { socket.close(); return; } // one PC per agent
                control = out;
                if (clipboard != null) clipboard.listen(text -> event("clipboard", "text", text));
                controlLoop(in);
            } else if (type == LINK_VIDEO) {
                DisplayStream d = displays.get(in.readUnsignedShort());
                if (d == null) { socket.close(); return; }
                d.attach(out);
                // Keep the socket open; a read returning -1 means the window went away.
                while (in.read() >= 0) { /* the PC sends nothing on media links */ }
            } else if (type == LINK_AUDIO) {
                AudioCapture old = audio;
                if (old != null) old.stop();
                AudioCapture a = new AudioCapture(out, audioOpus);
                audio = a;
                try {
                    a.start();
                } catch (Exception e) {
                    Log.w("audio unavailable: " + e);
                    event("audio", "error", String.valueOf(e.getMessage()));
                    socket.close();
                    return;
                }
                while (in.read() >= 0) { /* nothing comes from the PC */ }
                a.stop(); // the PC stopped listening: give the sound back to the phone
                if (audio == a) audio = null;
            }
        } catch (Exception e) {
            if (!(e instanceof IOException)) Log.w("link: " + e);
        }
    }

    private void controlLoop(DataInputStream in) {
        try {
            while (true) {
                int kind = in.readUnsignedByte();
                int len = in.readInt();
                if (len < 0 || len > MAX_FRAME) throw new IOException("frame too large");
                byte[] payload = new byte[len];
                in.readFully(payload);
                if (kind == KIND_INPUT) {
                    try { input.handle(ByteBuffer.wrap(payload)); } catch (RuntimeException e) { Log.w("input: " + e); }
                } else if (kind == KIND_JSON) {
                    final String json = new String(payload, StandardCharsets.UTF_8);
                    ops.post(() -> request(json));
                }
            }
        } catch (IOException e) {
            shutdown();
        }
    }

    private void shutdown() {
        for (DisplayStream d : displays.values()) d.release();
        displays.clear();
        AudioCapture a = audio;
        if (a != null) a.stop();
        if (direct != null) direct.close();
        Device.restore();
        Log.status("BYE");
        System.exit(0);
    }

    private void request(String json) {
        Object id = null;
        try {
            JSONObject req = new JSONObject(json);
            id = req.opt("id");
            Object result = run(req.getString("op"), req);
            JSONObject res = new JSONObject().put("id", id).put("ok", true);
            if (result != null) res.put("result", result);
            send(res);
        } catch (Throwable t) {
            Throwable cause = t.getCause() != null && t instanceof java.lang.reflect.InvocationTargetException ? t.getCause() : t;
            try { send(new JSONObject().put("id", id).put("ok", false).put("error", String.valueOf(cause.getMessage() != null ? cause.getMessage() : cause))); }
            catch (Exception ignored) { }
        }
    }

    private Object run(String op, JSONObject r) throws Exception {
        switch (op) {
            case "hello": return hello();
            case "display.create": {
                int w = r.getInt("w"), h = r.getInt("h"), dpi = clamp(r.optInt("dpi", 160), 72, 640);
                int handle;
                synchronized (this) { handle = nextHandle++; }
                DisplayStream d = new DisplayStream(handle, clamp(w, 64, 4096), clamp(h, 64, 4096), dpi,
                        r.optBoolean("decorations", true), r.optBoolean("mirror", false), r.optString("codec", "h264"),
                        clamp(r.optInt("bitrate", 8_000_000), 500_000, 60_000_000), clamp(r.optInt("fps", 60), 10, 120));
                d.start();
                displays.put(handle, d);
                return describe(d);
            }
            case "display.resize": {
                DisplayStream d = display(r);
                if (!d.mirror) d.resize(clamp(r.getInt("w"), 64, 4096), clamp(r.getInt("h"), 64, 4096), clamp(r.optInt("dpi", d.dpi()), 72, 640));
                return describe(d);
            }
            case "display.release": {
                DisplayStream d = displays.remove(r.getInt("handle"));
                if (d != null) d.release();
                return null;
            }
            case "display.keyframe": display(r).requestKeyFrame(); return null;
            case "apps.list": return Apps.list();
            case "apps.icons": return Apps.icons(r.getJSONArray("packages"), r.optInt("size", 96));
            case "app.start": {
                DisplayStream d = display(r);
                return Apps.start(r.getString("pkg"), r.has("activity") ? r.getString("activity") : null, d.displayId(), r.optBoolean("freeform"));
            }
            case "view": {
                // Open a web page or a Play Store search on a display (Start menu search).
                String url = r.getString("url");
                if (!VIEW_URL.matcher(url).matches()) throw new IllegalArgumentException("Only web and Play Store links can be opened");
                return Sys.exec("am", "start", "--display", String.valueOf(display(r).displayId()), "-a", "android.intent.action.VIEW", "-d", url, "-f", "0x10000000");
            }
            case "tasks.list": return Tasks.list();
            case "task.front": Tasks.front(r.getInt("task")); return null;
            case "task.close": Tasks.close(r.getInt("task")); return null;
            case "task.move": Tasks.move(r.getInt("task"), display(r).displayId()); return null;
            case "clipboard.set": {
                if (clipboard == null || !clipboard.set(r.getString("text"))) throw new IllegalStateException("clipboard unavailable");
                return null;
            }
            case "clipboard.get": return clipboard == null ? null : clipboard.get();
            case "device.status": return status();
            case "notifications.dump": return Device.notifications();
            case "screen": Device.screen(r.optBoolean("on", true)); return null;
            case "awake": Device.keepAwake(r.optBoolean("on", true)); return null;
            case "rotate": {
                // Turn the phone's own screen a quarter turn (auto-rotate is switched off to keep it).
                String cur = Sys.exec("settings", "get", "system", "user_rotation").trim();
                int next = ((cur.matches("\\d") ? Integer.parseInt(cur) : 0) + 1) % 4;
                Sys.exec("settings", "put", "system", "accelerometer_rotation", "0");
                Sys.exec("settings", "put", "system", "user_rotation", String.valueOf(next));
                return next;
            }
            case "audio.codec": audioOpus = !"pcm".equals(r.optString("codec")); return null;
            case "direct.listen": {
                if (direct != null) direct.close();
                direct = new DirectLink();
                int port = direct.listen(r.getString("cert"), r.getString("key"), s -> {
                    try { link(s.getInputStream(), s.getOutputStream(), s); } catch (IOException ignored) { }
                });
                return new JSONObject().put("port", port).put("addresses", new JSONArray(Device.lanAddresses()));
            }
            case "freeform.set": {
                String v = r.optBoolean("on") ? "1" : "0";
                Sys.exec("settings", "put", "global", "enable_freeform_support", v);
                Sys.exec("settings", "put", "global", "force_resizable_activities", v);
                // Android's own desktop mode on extra displays (where the phone has it).
                Sys.exec("settings", "put", "global", "force_desktop_mode_on_external_displays", v);
                return null;
            }
            case "panel": {
                String which = r.optString("which");
                String arg = "settings".equals(which) ? "expand-settings" : "collapse".equals(which) ? "collapse" : "expand-notifications";
                Sys.exec("cmd", "statusbar", arg);
                return null;
            }
            default: throw new IllegalArgumentException("unknown op " + op);
        }
    }

    private DisplayStream display(JSONObject r) throws Exception {
        DisplayStream d = displays.get(r.getInt("handle"));
        if (d == null) throw new IllegalArgumentException("no such display");
        return d;
    }

    private static JSONObject describe(DisplayStream d) throws Exception {
        return new JSONObject().put("handle", d.handle).put("display", d.displayId()).put("w", d.width()).put("h", d.height())
                .put("dpi", d.dpi()).put("codec", d.codecName()).put("mirror", d.mirror);
    }

    private JSONObject hello() throws Exception {
        JSONObject o = new JSONObject()
                .put("agent", VERSION)
                .put("manufacturer", Build.MANUFACTURER)
                .put("model", Build.MODEL)
                .put("sdk", Build.VERSION.SDK_INT)
                .put("release", Build.VERSION.RELEASE);
        try {
            Display main = Sys.displays().getDisplay(Display.DEFAULT_DISPLAY);
            DisplayMetrics m = new DisplayMetrics();
            main.getRealMetrics(m);
            o.put("screen", new JSONObject().put("w", m.widthPixels).put("h", m.heightPixels).put("dpi", m.densityDpi));
        } catch (Throwable ignored) { }
        JSONObject caps = new JSONObject()
                .put("virtualDisplay", Build.VERSION.SDK_INT >= 29)
                .put("clipboard", clipboard != null)
                .put("ownFocus", Build.VERSION.SDK_INT >= 33)
                .put("audio", Build.VERSION.SDK_INT >= 29)
                .put("hevc", DisplayStream.hasEncoder(android.media.MediaFormat.MIMETYPE_VIDEO_HEVC));
        String freeform = Sys.exec("settings", "get", "global", "enable_freeform_support").trim();
        caps.put("freeform", "1".equals(freeform));
        o.put("caps", caps);
        o.put("status", status());
        return o;
    }

    private static final Pattern LEVEL = Pattern.compile("(?m)^\\s*level: (\\d+)");
    private static final Pattern STATUS = Pattern.compile("(?m)^\\s*status: (\\d+)");

    private static JSONObject status() throws Exception {
        String b = Sys.exec("dumpsys", "battery");
        JSONObject o = new JSONObject();
        Matcher m = LEVEL.matcher(b);
        if (m.find()) o.put("battery", Integer.parseInt(m.group(1)));
        m = STATUS.matcher(b);
        if (m.find()) o.put("charging", "2".equals(m.group(1)) || "5".equals(m.group(1)));
        return o;
    }

    private void event(String name, String key, Object value) {
        try { send(new JSONObject().put("event", name).put(key, value)); } catch (Exception ignored) { }
    }

    private void send(JSONObject o) throws IOException {
        byte[] body = o.toString().getBytes(StandardCharsets.UTF_8);
        byte[] head = {KIND_JSON, (byte) (body.length >>> 24), (byte) (body.length >>> 16), (byte) (body.length >>> 8), (byte) body.length};
        OutputStream out = control;
        if (out == null) return;
        synchronized (out) {
            out.write(head);
            out.write(body);
            out.flush();
        }
    }

    private static int clamp(int v, int lo, int hi) { return Math.max(lo, Math.min(hi, v)); }

    private static byte[] hex(String s) {
        if (s.length() != 64) throw new IllegalArgumentException("token must be 32 bytes");
        byte[] b = new byte[32];
        for (int i = 0; i < 32; i++) b[i] = (byte) Integer.parseInt(s.substring(2 * i, 2 * i + 2), 16);
        return b;
    }

}
