# Diligent Capture (Android — Slice P1)

Minimal Android capture companion app for [Diligent Communications](../README.md), implementing slice P1 (pairing and capture health check-ins only).

## Scope in P1

- **Pairing:** Enter the Diligent install `https://` origin and one-time pairing code (`dlp_...`) from **Settings > Capture** (`POST /api/capture_pair_finish`).
- **Sealed token storage:** Device tokens (`dld_...`) are sealed with an Android KeyStore AES-256-GCM key inside `noBackupFilesDir`, excluded from cloud backup and device transfer (`allowBackup="false"`).
- **Check-in health:** Periodic 15-minute `JobScheduler` floor and manual **Check in now** calling `POST /api/capture_report` with `Authorization: Bearer <token>`, no redirects followed, and truthful P1 health readings (`sms_permission: false`, `call_log_permission: false`, live battery setting and standby bucket).
- **Visible failure:** Immediate local notification on `switched_off` or `not_signed_in` refusal, stale warning after 3 hours without a noted check-in, offline retry state, clock-skew warning, and in-flight cancellation.
- **Minimal permissions:** Declares only `android.permission.INTERNET` and `android.permission.POST_NOTIFICATIONS`. Does not request SMS, contacts, call log, microphone, camera, or default SMS/dialer/call-screening roles.
- **Future text capture note:** Later text-capture slices target plain texts (SMS) and picture messages (MMS) only. Chat (RCS) messages are not promised.

## Building and testing locally

Requires JDK 17 and an Android SDK with `platforms;android-37.2` and `build-tools;37.0.0`. Point Gradle at the SDK with a gitignored `phone/local.properties` file (`sdk.dir=...`).

```sh
cd phone
./gradlew testDebugUnitTest assembleDebug
```

All unit and synthetic HTTP integration tests run on the local JVM with invented tokens and an in-process loopback HTTP server (`com.sun.net.httpserver.HttpServer`). No real phone, live install, or signing key is used.

## Documented contract gaps

1. **Scan-to-pair (QR):** Settings > Capture currently displays the install address and one-time pairing code as text without a shared QR payload format. P1 uses code entry and requests no camera permission.
2. **"Update available" indicator:** `capture_report` returns `now`, `kept_days`, and `doors`, with no release version or download pointer. P1 reports `app_version` truthfully and displays it on Status without inventing an update endpoint.

## Necessary Android CI coverage (deferred for workflow approval)

`.github/workflows/repository-map.yml` currently runs Node and Python repository checks only. Recommended path-filtered CI job on a standard GitHub-hosted `ubuntu-latest` runner when `phone/**` changes:

- Trigger: `pull_request` / `push` to `main` filtered to `phone/**`
- Runner: `ubuntu-latest` (standard GitHub-hosted runner, pre-installed JDK 17 + Android SDK)
- Steps:
  1. Checkout repository
  2. Install required SDK platform and build-tools matching `phone/app/build.gradle.kts`
  3. Run `./gradlew --no-daemon testDebugUnitTest assembleDebug` inside `phone/`
  4. Verify built APK permissions with `aapt2 dump permissions` to enforce no unapproved permissions

## Deferred signing, developer verification, and install prerequisites

Before distributing a signed release APK for direct install on a real phone, the owner completes:

1. **Release signing key:** Generate one release keystore once, retain an offline backup, and store signing secrets only in the release workflow's secrets store. Never commit keystores or passwords.
2. **Google developer verification (direct install):** Register the app identity with Google's free limited-distribution developer verification account (up to 50 devices, no government ID or registration fee required per Google's [Android developer verification](https://developer.android.com/developer-verification) page).
3. **Direct install and OS setup:** Download the signed release APK onto the phone, allow browser install, pair with a live one-time code, allow notifications, and set app battery usage to **Unrestricted**.
