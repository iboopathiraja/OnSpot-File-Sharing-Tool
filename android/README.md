# OnSpot for Android

The Android half of [OnSpot](../README.md), built with Kotlin and Jetpack Compose.
Minimum Android 7.0 (API 24), target API 36. Speaks [protocol v2](../docs/PROTOCOL.md).

## Build

Requires JDK 17 and the Android SDK. Open this folder in Android Studio, or use Gradle directly:

```bash
./gradlew assembleDebug          # app/build/outputs/apk/debug/
./gradlew testDebugUnitTest      # JVM unit tests (Robolectric)
./gradlew assembleRelease        # app/build/outputs/apk/release/
```

### Signed release

Signing is configured entirely from the environment, so no secrets live in the repository.
Without `STORE_PASSWORD` the release APK is produced unsigned.

| Variable         | Meaning                                         |
|------------------|-------------------------------------------------|
| `KEYSTORE_PATH`  | path to the upload keystore (JKS or PKCS#12)    |
| `KEY_ALIAS`      | key alias (default `upload`)                    |
| `STORE_PASSWORD` | keystore password                               |
| `KEY_PASSWORD`   | key password (defaults to the keystore password) |

On Windows, the helper script asks for the passwords without echoing them, builds, verifies the
signature with `apksigner` and writes `dist/OnSpot-<version>.apk`:

```powershell
.\scripts\build-release.ps1 -Keystore path\to\upload-keystore
```

## Structure

```
app/src/main/java/com/beyondzero/onspot/
├── data/
│   ├── network/       NSD (mDNS) discovery, UDP LanScanner, network state
│   ├── security/      TLS identity, certificate pinning, pairing code
│   ├── transfer/      TLS server/client and the transfer queue
│   ├── notify/        rich progress and incoming-item notifications
│   ├── profile/       profile photos shared with other devices
│   ├── settings/      name, avatar, connection mode, paired devices
│   └── FlowshareCore.kt   long-lived core shared by the service and the UI
├── desk/              OnSpot Desk agent (synced from desktop/agent; started by the PC)
├── domain/model/      devices, transfers, clipboard and pairing models
├── presentation/      Compose screens: home, chat, incoming, onboarding, intro
├── service/           foreground service that keeps transfers alive
└── ui/theme/          colours, typography, brand
```

## Security

- The device identity (EC P-256 key and certificate) is created on first run in no-backup storage
  and never leaves the phone.
- Every transfer is mutual TLS; outgoing connections pin the receiver’s announced fingerprint.
- Only paired devices may send files, messages or clipboard. Clipboard sync is bound to the key it
  was approved with.

## Desk agent

`desk/` is not run by the app itself. The Windows app launches it with `app_process` as the adb
shell user; the APK carries it so the PC does not need to push a copy. Edit the sources in
`desktop/agent` and run `npm run build:agent -- --sync-android` from `desktop/` to update this copy.
Lint’s private-API checks are scoped off for this package in `app/lint.xml` for that reason.
