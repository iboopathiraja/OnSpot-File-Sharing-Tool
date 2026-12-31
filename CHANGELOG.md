# Changelog

All notable changes are listed here. Android and Windows are versioned separately; each release
names the versions it ships.

## Unreleased

### Changed
- OnSpot is now licensed under the GNU GPL v3.0. Earlier releases remain available under the MIT
  License.

## 2026-12-24 · Android 3.1.0 · Windows 2.4.0

Breaking: introduces **protocol v2**. Both apps must be updated; older versions are shown as
*needs update* and cannot connect.

### Added
- Mutual TLS on every connection, with a per-device EC P-256 identity and fingerprint pinning.
- Pairing with a 6-digit verification code; only paired devices can send content.
- **OnSpot Desk** (Windows): the phone as a desktop in a window, phone apps as individual
  resizable Windows windows, or a mirror; keyboard, mouse, touch and pen input; phone audio;
  phone notifications as Windows toasts; drag-and-drop files and APK install; screenshots and
  screen recording. Works over USB or Wireless debugging.
- Chat-style conversation per device on both platforms.
- Custom profile photos, shared with paired devices.
- Rich progress and incoming-item notifications on Android.
- Optional clipboard image sync; clipboard entries marked sensitive are never sent.
- Global search across files, messages and devices (Windows).
- Redesigned installer with high-DPI artwork.

### Changed
- New app icon and wordmark on both platforms.
- Release APK signing is configured from the environment; unsigned builds work without a keystore.

### Security
- Stalled connections are dropped after 30 s and partial files deleted.
- Clipboard approval is bound to the paired key it was granted to; unpairing revokes it.

## 2026-11-11 · Android 2.1.1 · Windows 2.1.1

- First public release: discovery over mDNS and UDP, file and text transfer, clipboard sync,
  per-device progress, activity history, profiles.
