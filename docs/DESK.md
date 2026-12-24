# OnSpot Desk · design notes

> **Status:** phases 1–3 implemented and verified on an Android 17 emulator. Testing on a wider range
> of physical phones (USB and Wi-Fi) is ongoing; please report device-specific issues.

Goal: a DeX-style desktop of your Android phone on the PC (a large desktop-sized Android display in a
window, with mouse, keyboard, clipboard, files and sound), and go further than DeX: every Android app
can also be its **own Windows window**, with its own taskbar button, live resizing and snapping.

Ground rules:
- **Free only.** Everything runs locally, between the PC and the phone. No cloud, no paid APIs, no accounts.
- **Our own code.** The projects below are studied for *what* they offer and what users complain about.
  No code, binaries, protocols or assets are taken from them. The phone component and the wire protocol
  are designed and written from scratch for OnSpot.
- The only outside tool used is Google's official, free **adb** (Android platform-tools). It is how any
  PC program is allowed to start privileged code on an unrooted phone. OnSpot locates it automatically.

---

## 1. Research: what exists today

| Product / project | How it works | Strengths | Gaps we can beat |
|---|---|---|---|
| **Samsung DeX for PC** | Samsung's own phone service plus a PC app | A real desktop, freeform windows | **Discontinued**: not supported from One UI 7. Samsung only, and the USB connection is gone |
| **Microsoft Phone Link / Link to Windows** | A vendor app on the phone mirrors app windows over Wi-Fi | Apps open as separate PC windows | Mirrors the phone screen (the app also takes over the phone). **Max 5 apps**, mostly Samsung/Honor, needs a Microsoft account, no work profiles |
| **scrcpy** (open source) | Pushes a helper program over adb. It runs with shell rights and streams H.264/H.265 | Fast, free. v3.0 added virtual displays (`--new-display`), v4.0 resizable "flex" displays, v5.0 hardware decoding | Command-line only: no launcher, no app icons, no window management, one display per process |
| **escrcpy, QtScrcpy, scrcpy-GUI** (open source) | Graphical shells around scrcpy | Device lists, wireless pairing, file push, batch work | Still mirroring. No desktop shell, no per-app windows, no app icons |
| **Tango / ya-webadb** (open source) | adb + scrcpy client written in JavaScript, video decoded in the browser with WebCodecs | Shows that Chromium's WebCodecs can decode phone video with low latency | Developer tool, not a desktop experience |
| **DroidOS, Dextop, Smart Dock, Taskbar** (open source Android apps) | Desktop launchers and tiling window managers **on the phone**, with Shizuku for rights | Freeform windows, a taskbar, app drawer on external or virtual displays | Need an external monitor or an on-phone viewer. Nothing on the Windows side |
| **Android 16 QPR3 connected displays** | Native Android desktop windowing when a phone is plugged into a monitor | Real Android desktop windows | Only some Pixel/Samsung phones, and only with a physical monitor |
| **KDE Connect** | Notifications, files, clipboard, remote input | Wide integration | No screen at all |

### What we learned
1. **Virtual displays are the key.** A program running with adb shell rights can create a desktop-sized
   Android display that the phone screen does not show, start apps on it, and send input to it. The phone
   stays usable, and nothing needs root. (Android 10+ for apps on a virtual display.)
2. **Resizable displays make app windows feel native.** scrcpy only got resizing in 4.0. We control our own
   displays, so we design resizing in from day one: drag a Windows window and the Android app reflows.
3. **Nobody combines a real desktop shell with per-app Windows windows.** Phone Link has app windows but
   no desktop, and caps them at 5. DeX had a desktop but is gone. The open-source tools have neither.
4. **App icons and names make it usable.** The GUI wrappers show package names. Our phone component can
   read real app labels and icons, so we can build a proper Start menu.
5. **Hardware decoding matters** (scrcpy 5.0 says CPU use dropped about 10×). Electron's Chromium gives us
   hardware decoding through WebCodecs for free.
6. **Common complaints:** wireless pairing is confusing, the app list is slow, Xiaomi phones block input
   ("USB debugging (Security settings)"), DRM apps show black, and connections drop silently. The plan
   handles each one (see §6).

---

## 2. Architecture

```
 ┌──────────────────────────── Windows PC (Electron) ─────────────────────────────┐
 │  Main window ─ "Phone desktop" page: devices, connect/pair, options, app grid   │
 │                                                                                 │
 │  main process                                                                   │
 │   ├─ AdbBridge      find adb · list devices · wireless pair/connect · push ·    │
 │   │                 forward · start the agent · install APK                     │
 │   ├─ DeskSession    one per phone: control link + media links, reconnects       │
 │   ├─ DisplayHost    one per window: virtual display id ↔ BrowserWindow          │
 │   └─ ClipboardSync, FileDrop, Screenshot/Record, Notifications → Windows toasts │
 │                                                                                 │
 │  renderer windows (sandboxed, own preload)                                      │
 │   ├─ Desktop window   full Android desktop + OnSpot taskbar + Start menu        │
 │   ├─ App windows      one Android app each, live resize, own taskbar button     │
 │   └─ Mirror window    the phone's real screen                                   │
 │      each: WebCodecs VideoDecoder → canvas · AudioDecoder → WebAudio ·          │
 │            mouse / touch / pen / keyboard → input events                        │
 └──────────────────────────────▲──────────────────────────────────────────────────┘
                                 │ adb (USB, or Wi-Fi with wireless debugging)
                                 │ Phase 3: direct TLS over Wi-Fi with OnSpot's pairing keys
 ┌──────────────────────────────▼──────── Android phone ───────────────────────────┐
 │  OnSpot Desk Agent  (our own Java program, started with app_process as the       │
 │  shell user · lives only while the PC is connected · nothing installed)          │
 │   ├─ DisplayManagerX  create / resize / release virtual displays (trusted,       │
 │   │                   with system decorations when the phone supports it)        │
 │   ├─ Encoder          MediaCodec H.264 (HEVC when both sides support it),        │
 │   │                   per display, low-latency, sends a keyframe when asked      │
 │   ├─ AudioTap         playback capture (Android 11+), Opus via MediaCodec        │
 │   ├─ Input            injects key / touch / mouse / scroll events per display    │
 │   ├─ Apps             launchable apps with labels + PNG icons, start an app on   │
 │   │                   a display, list and close tasks per display                │
 │   ├─ Clipboard        watches and sets the phone clipboard                       │
 │   └─ Device           battery, model, Android version, screen power              │
 └──────────────────────────────────────────────────────────────────────────────────┘
```

### 2.1 Why a phone-side agent rather than only the OnSpot Android app
An ordinary app (MediaProjection plus an AccessibilityService) **cannot** start other apps on a virtual
display, and its input injection is limited and slow. Code started over adb runs as the `shell` user. That
user may create trusted virtual displays, inject input and read the app list. So the agent is a small,
plain Java program (no UI). The PC pushes it to `/data/local/tmp` and starts it with Android's
`app_process`. Nothing gets installed, and it exits when the PC disconnects. Later, the OnSpot app can
carry the same agent inside its APK, so the PC doesn't need to push it.

### 2.2 OnSpot Desk Protocol (ODP/1), designed for this project
- **Links:** one *control* link per phone, plus one *media* link per display. Each display has its own
  link, so a big video frame never delays a mouse click or another window.
- **Transport:** `adb forward tcp:<port> localabstract:onspot-desk-<random>`. The agent only listens on a
  local abstract socket, so nothing is open on the phone's network. Every link starts with a 32-byte random
  session token. The PC gives the token to the agent on its command line, and the agent drops any
  connection without it.
- **Framing (all links):** `u8 kind · u32 length · payload`, big-endian.
- **Control messages** are small JSON objects, for example `{"op":"display.create","w":1920,"h":1080,"dpi":160}`
  or `{"op":"app.start","pkg":"…","display":7}`. Easy to extend and debug, and they are rare.
- **Input** gets its own compact binary messages, because there are many of them:
  `touch(display, pointer, action, x, y, pressure, buttons)`, `scroll`, `key(display, action, keycode,
  meta, repeat)`, `text(display, utf8)`.
- **Media frames:** `kind=video|audio · flags (config|key) · u64 pts µs · data`. Video is H.264 Annex-B,
  and the PC builds the WebCodecs codec string from the SPS. Audio is Opus.
- **Flow control:** the PC reports decode-queue depth. The agent lowers bitrate/fps when the PC falls behind
  and requests a keyframe after a decoder error.

### 2.3 Windows side
- **Decoding:** `VideoDecoder` (hardware preferred, `optimizeForLatency`), drawing only the newest frame on
  each animation frame. `AudioDecoder` (Opus) into WebAudio with a ~40 ms jitter buffer.
- **Input mapping:** mouse = Android mouse pointer (hover works in desktop apps). Right-click = Back
  (setting: or context menu). Middle = Home. Wheel = smooth scroll. Touch-screen laptops send real
  multi-touch, and pens send pressure. Ctrl+drag = pinch. Keyboard: text keys are sent as text (works with
  any layout, AltGr and IME composition), shortcuts and special keys as Android keycodes with modifiers.
- **Windows integration:** each app window gets the app's icon and name, so it appears in the taskbar and
  Alt+Tab, and works with Snap layouts. Resizing a window resizes its virtual display (debounced), so the
  app reflows instead of letterboxing.
- **Security in Electron:** sandboxed renderers with context isolation. Phone windows get their own preload
  and may only drive their own display. All adb calls use argument arrays (no shell strings), and every
  serial, package name, address and pairing code is validated.

---

## 3. Feature plan by phase

### Phase 1: Desktop mode (first delivery)
- [x] Find adb (Android SDK, PATH, a user-chosen file) and list devices: USB / Wi-Fi, unauthorized, offline
- [x] Wireless setup: Android 11+ "Pair with code" and connect (mDNS discovery of phones that are in
      pairing mode), plus "Switch this USB phone to Wi-Fi" in one click
- [x] Build the agent (`npm run build:agent`: `javac` + `d8` from the local Android SDK, all free), push and start it
- [x] Desktop window: a virtual display sized to the PC monitor (resolution and DPI presets), H.264 →
      WebCodecs, mouse / keyboard / scroll
- [x] OnSpot taskbar: Start menu with **real app icons and names**, search, pinned apps, Back / Home /
      Recents, notification shade, battery and clock
- [x] Two-way clipboard, drag-and-drop files (→ Download folder) and APKs (→ install), screenshot to PNG
- [x] "Phone desktop" page in the main window: devices, connect, options, start buttons

### Phase 2: Beyond DeX
- [x] **Each app in its own Windows window** (own virtual display, live resize, icon and title, no 5-app limit). Done early, in Phase 1
- [x] Running-apps list per display, close an app, move an app between the desktop and its own window
- [x] Sound from the phone on the PC (Android 11+). Built for Android 10+, Opus or PCM
- [x] Mirror window for the real phone screen (rotation, screen on/off)
- [x] Screen recording (canvas + audio → WebM, using the browser's free MediaRecorder)
- [x] Phone notifications as Windows toasts (OnSpot Android app adds a notification listener). Done without changing the app: the agent reads the phone's notification list

### Phase 3: Polish and wireless freedom
- [x] **Direct Wi-Fi link** after the first start: the agent opens an OnSpot TLS socket pinned to the
      paired PC's certificate (the trust OnSpot already has), so adb is only needed to start it.
      Built as a per-session throw-away certificate handed over the adb control link and pinned by the PC;
      video and sound go direct, control stays on adb
- [x] Turn the phone's own screen off while the desktop runs; keep-awake
- [x] Adaptive bitrate, HEVC, 90/120 fps, multi-monitor (a desktop per monitor)
- [x] Use the phone's native Android 16 desktop session where the phone supports it: desktop displays ask for system decorations, so Android draws its own desktop taskbar, and the "Android desktop mode" option turns on freeform/desktop settings
- [x] The OnSpot Android app carries the agent, so the PC doesn't need to push it (`npm run build:agent -- --sync-android`; the PC uses it when the versions match)

---

## 4. Files

```
desktop/
  agent/                       phone-side agent (Java, no dependencies)
    src/com/beyondzero/onspot/desk/*.java
    build-agent.js             javac + d8 → src/desk/agent/onspot-desk-agent.jar
  src/core/adb.js              AdbBridge: devices, mDNS, push, forward, install
  src/core/desk-protocol.js    ODP/1 framing, input encoders, keymap, SPS → codec string
  src/core/desk-session.js     per-phone session: control + media links, reconnect
  src/core/desk-notify.js      phone notification parsing and change tracking
  src/desk/manager.js          Electron windows and IPC for desk windows
  src/desk/preload.js          bridge exposed to desk windows only
  src/renderer/desk/           decoder, input, taskbar and Start menu
  src/renderer/phone-hub.js    "Phone desktop" page in the main window
  test/desk.test.js            protocol, parsers, keymap, session against a fake agent
```

## 5. Testing
- Unit tests (`node --test`): framing round-trips, input encoders, keymap, adb output parsers, SPS → codec
  string, and the session against a **fake agent** (a local TCP server that speaks ODP/1).
- Agent: compiled against `android.jar` (API 36) and run on a real phone over adb.
- End to end on a device: desktop opens, apps launch with icons, typing/clipboard/files work, and a window
  resize reflows the app.

## 6. Risks and how we handle them
| Risk | Handling |
|---|---|
| Hidden Android APIs differ between versions and OEMs | Each call is wrapped with reflection and fallbacks, and the agent reports its capabilities so the UI hides what won't work |
| Xiaomi/MIUI blocks input injection | Detect it and show "Turn on *USB debugging (Security settings)*" with steps |
| DRM / secure apps (banking, Netflix) show black | Expected on every tool like this. Show a hint instead of a black window |
| Android 9 and older | Mirror mode only (virtual-display desktop needs Android 10+) |
| Wi-Fi latency | Adaptive bitrate. Recommend USB or 5 GHz Wi-Fi |
| adb not installed | Find it automatically. Otherwise explain how to get Google's free platform-tools, and offer a download only after you agree |

## Sources (reference only)
- scrcpy virtual display docs: https://sources.debian.org/src/scrcpy/3.3.4-1/doc/virtual_display.md
- scrcpy 4.0 (flex display) and 5.0 (hardware decoding) releases: https://github.com/Genymobile/scrcpy/releases
- Android Authority on scrcpy 4.0: https://www.androidauthority.com/scrcpy-4-0-update-flex-display-3667375/
- escrcpy: https://github.com/viarotel-org/escrcpy
- Tango WebCodecs docs: https://docs.tangoapp.dev/scrcpy/video/web-codecs
- Phone Link apps: https://support.microsoft.com/en-gb/windows/apps/phonelink/setting-up-apps-in-the-phone-link
- Samsung on DeX for PC ending: https://www.samsung.com/au/support/apps-services//changes-connecting-mobile-devices-to-pc/
- DroidOS: https://alternativeto.net/software/droidos/about · Dextop: https://raw.githubusercontent.com/NarYuki/Dextop/master/README.md
- Android 16 connected displays: https://android-developers.googleblog.com/2026/03/android-devices-extend-seamlessly-to.html
