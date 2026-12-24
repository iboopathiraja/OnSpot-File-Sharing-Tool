# OnSpot for Windows

The desktop half of [OnSpot](../README.md), built with Electron 33. It speaks
[protocol v2](../docs/PROTOCOL.md) with the Android app and hosts [OnSpot Desk](../docs/DESK.md).

```bash
npm ci
npm start              # run the app
npm test               # node:test suites in test/
npm run dist           # NSIS installer → dist/OnSpot-Setup-<version>.exe
npm run build:agent    # rebuild the Desk agent jar (JDK 17+, Android SDK)
npm run build:brand    # re-render icons and installer artwork
```

## Architecture

| Path                         | Responsibility                                                         |
|------------------------------|------------------------------------------------------------------------|
| `src/main.js`                | Window, tray, notifications, IPC, single-instance handling             |
| `src/core/identity.js`       | EC P-256 key, self-signed certificate, fingerprint, pairing code       |
| `src/core/protocol.js`       | Framing: `int32` type and Java `writeUTF` strings                      |
| `src/core/transfer.js`       | TLS server and client with fingerprint pinning, progress, cancel       |
| `src/core/discovery.js`      | mDNS browse/advertise, merged with the UDP scanner                     |
| `src/core/lan.js`            | UDP probe/announce on port 45454                                       |
| `src/core/engine.js`         | Queue, pairing, clipboard sync, history, avatars                       |
| `src/core/files.js`          | Safe names, unique paths, free-space checks                            |
| `src/core/adb.js`            | Locates `adb`; devices, wireless pairing, push, forward, install       |
| `src/core/desk-protocol.js`  | ODP/1 framing, input encoding, keymap, H.264/HEVC codec strings        |
| `src/core/desk-session.js`   | Per-phone Desk session: control and media links, reconnects            |
| `src/desk/`                  | Desk window manager and its isolated preload                           |
| `src/renderer/`              | UI in vanilla JS and CSS; WebCodecs decoding for Desk                  |
| `agent/`                     | Phone-side Desk agent (Java, no dependencies) and its build script     |
| `build/`                     | NSIS script, installer artwork, icons, `after-pack.js`                 |

Everything in `src/core` is plain Node with no Electron dependency, so it is covered by unit tests,
including a Desk session driven against a fake agent.

## Security notes

- The renderer runs with context isolation; it can open received files only by transfer id, never
  by arbitrary path, and asks before opening executables or scripts.
- Stalled connections are dropped after 30 s and partial files removed.
- Received files are refused if they would leave less than 256 MB free.

## Firewall

On first run, allow OnSpot on **Private** networks. Without it, other devices cannot find this PC
or send files to it.
