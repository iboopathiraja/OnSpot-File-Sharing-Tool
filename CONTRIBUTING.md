# Contributing to OnSpot

Thanks for helping. This guide covers setup, the checks a change must pass, and how to report
problems.

## Setup

| App     | Folder     | Tools                          | Run                            |
|---------|------------|--------------------------------|--------------------------------|
| Windows | `desktop/` | Node.js 20+                    | `npm ci && npm start`          |
| Android | `android/` | JDK 17, Android SDK (API 36)   | open in Android Studio, run `app` |

To test end to end, put the phone and the PC on the same Wi-Fi, or connect the PC to the phone’s
hotspot. OnSpot Desk additionally needs USB debugging or Wireless debugging enabled on the phone.

## Before opening a pull request

- **Protocol changes** need an issue first. Both apps must stay interoperable; update
  [docs/PROTOCOL.md](docs/PROTOCOL.md) (or the ODP/1 section of [docs/DESK.md](docs/DESK.md)) in
  the same PR.
- **Desktop:** `npm test` in `desktop/` must pass. New logic in `src/core/` comes with a test.
- **Android:** `./gradlew testDebugUnitTest assembleRelease` must pass, including lint.
- **Desk agent:** edit `desktop/agent/src`, never the synced copy under `android/.../desk/`, then
  run `npm run build:agent -- --sync-android`.
- Keep pull requests focused: one fix or feature each.
- Follow the surrounding style. Comments explain *why*, not *what*.

CI runs both test suites on every push and pull request.

## Commit messages

Use the imperative mood and a short summary line (≤ 72 characters), for example
`Pin receiver fingerprint before writing the header`. Add a body when the reason isn’t obvious.

## License

OnSpot is licensed under the [GNU GPL v3.0](LICENSE). By contributing, you agree that your
contribution is licensed under the same terms.

## Reporting bugs

Please include:

- app versions and devices (for example *Android 3.1.0 on a Pixel 8, Windows 2.4.0*)
- the network: home Wi-Fi, hotspot, office network, VPN on or off
- what you expected and what happened
- for Android crashes, the `FATAL EXCEPTION` block from Logcat; for Windows, the steps to reproduce

## Security issues

Please do not open public issues for vulnerabilities. See [SECURITY.md](SECURITY.md).
