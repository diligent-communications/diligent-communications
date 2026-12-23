# Diligent Capture (Android — Slices P1 and P2)

Minimal Android capture companion app for [Diligent Communications](../README.md), implementing slice P1 (pairing and capture health check-ins) and slice P2 (SMS capture).

## Scope in P1

- **Pairing:** Enter the Diligent install `https://` origin and one-time pairing code (`dlp_...`) from **Settings > Capture** (`POST /api/capture_pair_finish`).
- **Sealed token storage:** Device tokens (`dld_...`) are sealed with an Android KeyStore AES-256-GCM key inside `noBackupFilesDir`, excluded from cloud backup and device transfer (`allowBackup="false"`).
- **Check-in health:** Periodic 15-minute `JobScheduler` floor and manual **Check in now** calling `POST /api/capture_report` with `Authorization: Bearer <token>`, no redirects followed, and truthful P1 health readings (`sms_permission: false`, `call_log_permission: false`, live battery setting and standby bucket).
- **Visible failure:** Immediate local notification on `switched_off` or `not_signed_in` refusal, stale warning after 3 hours without a noted check-in, offline retry state, clock-skew warning, and in-flight cancellation.
- **Minimal permissions:** Declares `android.permission.INTERNET`, `android.permission.POST_NOTIFICATIONS`, `android.permission.ACCESS_NETWORK_STATE` and `android.permission.RECEIVE_BOOT_COMPLETED` (both for the scheduled jobs, granted at install), `android.permission.READ_SMS` for P2 and `android.permission.SEND_SMS` for P3. Does not request any other SMS or MMS permission, contacts, call log, microphone, camera, or default SMS/dialer/call-screening roles.

## Scope in P2

- **Texts capture (SMS):** After the person turns texts capture on in the app and Android grants [`READ_SMS`](https://developer.android.com/reference/android/Manifest.permission#READ_SMS), new finished received and sent texts are read from [`Telephony.Sms`](https://developer.android.com/reference/android/provider/Telephony.Sms) and each is sent once through `POST /api/text_add`. Texts already on the phone are not sent. No [`RECEIVE_SMS`](https://developer.android.com/reference/android/Manifest.permission#RECEIVE_SMS): a content trigger on the SMS store catches both directions.
- **Three separate gates:** `READ_SMS` is hard restricted, so it cannot be held until the installer on record allowlists it ([`setWhitelistedRestrictedPermissions`](https://developer.android.com/reference/android/content/pm/PackageInstaller.SessionParams#setWhitelistedRestrictedPermissions(java.util.Set))). Android's runtime permission prompt and the person's capture consent in the app are separate from that and from each other. The app works around none of them; when Android will not ask, it opens App info to allow SMS under Permissions.
- **After a reboot:** capture that was on carries on after the first unlock without opening the app, from the same bookmarks; nothing older is sent.
- **Texts door:** texts are read and sent only after a check-in Diligent noted for the current pairing says the Texts door is on.
- **Not in P2:** picture messages (MMS) and the daily count (P3), chat (RCS), calls, people, sending texts and the default SMS role.

See [CONTEXT.md](CONTEXT.md) for the bookmark, retry and state rules.

## Scope in P3

- **Approved outbound sending:** after the person approves one text in Diligent and grants `SEND_SMS`, the phone reserves the install's job, saves it and every file, acknowledges the exact saved payload, claims the submission, hands it to Android once, and reports what Android proved for each part. A restart after the handoff never sends again.
- **PDF payloads:** up to two PDFs travel with one text, in order, each checked against its MIME, size, count and SHA-256 before it is saved. They are deleted when the install settles or discards the attempt.
- **Picture texts are refused whole:** this build has no qualified MMS transport, so a job with a PDF is reported not sent. Nothing is dropped, converted to a link or sent as words alone.

See [CONTEXT.md](CONTEXT.md) for the outbound lifecycle rules.

## Building and testing locally

Requires JDK 17 and an Android SDK with `platforms;android-37.2` and `build-tools;37.0.0`. Point Gradle at the SDK with a gitignored `phone/local.properties` file (`sdk.dir=...`).

```sh
cd phone
./gradlew testDebugUnitTest assembleDebug
```

All unit and synthetic HTTP integration tests run on the local JVM with invented tokens and an in-process loopback HTTP server (`com.sun.net.httpserver.HttpServer`). The text tests also use an in-memory SMS store with invented rows. No real phone, real messages, live install, or signing key is used.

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
