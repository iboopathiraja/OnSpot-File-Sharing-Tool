<div align="center">

<img src="docs/images/wordmark.png" alt="OnSpot" width="380">

**Encrypted file, text and clipboard sharing between Android and Windows, over your own network.**<br>
No cloud, no account, no size limit. Plus a full desktop for your phone, right on the PC.

[![Release](https://img.shields.io/github/v/release/iboopathiraja/OnSpot-File-Sharing-Tool?color=1d5bff&label=release)](https://github.com/iboopathiraja/OnSpot-File-Sharing-Tool/releases/latest)
[![Desktop CI](https://github.com/iboopathiraja/OnSpot-File-Sharing-Tool/actions/workflows/desktop.yml/badge.svg)](https://github.com/iboopathiraja/OnSpot-File-Sharing-Tool/actions/workflows/desktop.yml)
[![Android CI](https://github.com/iboopathiraja/OnSpot-File-Sharing-Tool/actions/workflows/android.yml/badge.svg)](https://github.com/iboopathiraja/OnSpot-File-Sharing-Tool/actions/workflows/android.yml)
[![License: GPL v3](https://img.shields.io/badge/license-GPLv3-2563eb.svg)](LICENSE)
<br>
![Android](https://img.shields.io/badge/Android-7.0%2B-3ddc84?logo=android&logoColor=white)
![Windows](https://img.shields.io/badge/Windows-10%20%7C%2011-0078d4?logo=windows&logoColor=white)
![Kotlin](https://img.shields.io/badge/Kotlin-Jetpack%20Compose-7f52ff?logo=kotlin&logoColor=white)
![Electron](https://img.shields.io/badge/Electron-33-47848f?logo=electron&logoColor=white)

<img src="docs/images/onspot-windows-2.4.png" alt="OnSpot for Windows" width="860">

</div>

## Download

| Platform    | Package                                                                                                                     | Requirements          |
|-------------|-----------------------------------------------------------------------------------------------------------------------------|-----------------------|
| **Windows** | [**OnSpot-Setup.exe**](https://github.com/iboopathiraja/OnSpot-File-Sharing-Tool/releases/latest/download/OnSpot-Setup.exe) | Windows 10 / 11, x64  |
| **Android** | [**OnSpot.apk**](https://github.com/iboopathiraja/OnSpot-File-Sharing-Tool/releases/latest/download/OnSpot.apk)             | Android 7.0 (API 24)+ |

Release notes and SHA-256 checksums are on the [Releases](https://github.com/iboopathiraja/OnSpot-File-Sharing-Tool/releases) page.

> [!NOTE]
> The Windows installer is not code-signed yet, so SmartScreen may show *“Windows protected your
> PC”*. Choose **More info → Run anyway**. On Android, allow your browser or file manager to
> *install unknown apps*.

> [!IMPORTANT]
> This release uses **protocol v2** (TLS and pairing). Update both apps together: version 2.1.x
> and older show up as *needs update* and cannot connect.

## Features

**Sharing**
- Automatic discovery over mDNS (`_onspot._tcp`), with a UDP fallback for routers and hotspots that block multicast.
- Files of any size, photos, links and text messages, in a chat-style conversation per device.
- Clipboard sync behind an explicit request/approve handshake; content that password managers mark as sensitive is never sent.
- Works on any shared Wi-Fi, or directly over one device’s mobile hotspot.
- Live progress, cancel and retry, searchable history, and rich notifications on both platforms.

**Security**
- Mutual TLS on every connection; each device has its own EC P-256 identity, created on first run.
- Devices pair once by comparing a 6-digit code derived from both certificates.
- Only paired devices can send anything. Receivers enforce safe file names, never overwrite, and check free disk space before writing.

**OnSpot Desk** *(Windows, Android 10+)*
- Your phone as a full desktop in a window, any phone app in its own resizable Windows window, or a plain mirror.
- Mouse, touch, pen and keyboard with any layout or IME; phone audio on the PC; phone notifications as Windows toasts.
- Drag-and-drop files and APK install, screenshots and screen recording, shared clipboard.
- Runs over USB or Wireless debugging using Google’s `adb`. Nothing is installed on the phone and nothing touches the cloud.

## How it works

```mermaid
flowchart LR
    subgraph Phone[Android]
        A[OnSpot app]
        G[Desk agent<br/>app_process, shell user]
    end
    subgraph PC[Windows]
        B[OnSpot desktop]
    end
    A <-- "discovery: mDNS + UDP 45454" --> B
    A <-- "mutual TLS, pinned fingerprints" --> B
    G <-- "ODP/1 over adb: video, audio, input" --> B
```

| Document                             | Contents                                                       |
|--------------------------------------|----------------------------------------------------------------|
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | Discovery, TLS identity, framing, pairing and clipboard (v2)   |
| [docs/DESK.md](docs/DESK.md)         | OnSpot Desk architecture, the ODP/1 protocol and design notes  |
| [SECURITY.md](SECURITY.md)           | Threat model and how to report a vulnerability                 |
| [CHANGELOG.md](CHANGELOG.md)         | Release history                                                |

## Building from source

### Windows app · `desktop/`

Requires Node.js 20+.

```bash
cd desktop
npm ci
npm start            # run in development
npm test             # unit tests: protocol, transfer, discovery, desk session
npm run dist         # NSIS installer → desktop/dist/OnSpot-Setup-<version>.exe
```

Allow OnSpot through Windows Firewall on **Private** networks when asked; discovery and incoming
transfers need it.

### Android app · `android/`

Requires JDK 17 and the Android SDK (API 36). Android Studio Ladybug or newer works out of the box.

```bash
cd android
./gradlew assembleDebug          # debug build
./gradlew testDebugUnitTest      # JVM unit tests (Robolectric)
./gradlew assembleRelease        # release build (unsigned unless a keystore is configured)
```

Signed builds read the keystore from the environment (`KEYSTORE_PATH`, `KEY_ALIAS`,
`STORE_PASSWORD`, `KEY_PASSWORD`). On Windows, [`android/scripts/build-release.ps1`](android/scripts/build-release.ps1)
prompts for the passwords, builds, verifies the signature and prints the SHA-256.

## Repository layout

```
.
├── android/                 Android app (Kotlin, Jetpack Compose)
│   └── app/src/main/java/com/beyondzero/onspot/
│       ├── data/            discovery, TLS identity, transfers, settings, notifications
│       ├── desk/            Desk agent (synced from desktop/agent; started by the PC)
│       ├── presentation/    Compose UI: home, chat, devices, onboarding
│       └── service/         foreground service for background transfers
├── desktop/                 Windows app (Electron)
│   ├── agent/               Desk agent sources (Java) and build script
│   ├── build/               installer script, icons, brand renderer
│   ├── src/core/            protocol, transfer engine, discovery, adb, desk session
│   ├── src/desk/            Desk window manager
│   ├── src/renderer/        UI (vanilla JS and CSS, Fluent design)
│   └── test/
└── docs/                    protocol specs and design notes
```

`desktop/src/core` has no Electron dependency, so it runs and is tested in plain Node.

## Roadmap

- [x] Pairing and encrypted transfers (protocol v2)
- [x] OnSpot Desk: phone desktop and per-app windows on Windows
- [ ] Resume interrupted transfers
- [ ] “Send to → OnSpot” in the Explorer context menu
- [ ] Code-signed Windows installer
- [ ] macOS and Linux builds of the desktop app

## Contributing

Issues and pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) first, and
open an issue before large changes, especially anything that touches the wire protocol.

## License

Copyright © 2026 BoopathiRaja Kannan. Licensed under the [GNU General Public License v3.0](LICENSE).
Releases up to Android 3.1.0 and Windows 2.4.0 were published under the MIT License.
