---
status: draft
consumes: ["../modules/access/CONTEXT.md", "../modules/sources/CONTEXT.md", "../modules/host/CONTEXT.md"]
produces: ["The Android capture app (P1: pairing, sealed device token, check-in health, Status and Set-up screens)"]
---
# phone — The Android capture app

One job: pair a phone with a Diligent install and keep capture health visible, without holding mail or reading what a door has not opened.

## What it owns

The Android application in `phone/`: pairing with a one-time code and install address, sealing the device token in app-private no-backup storage, scheduled and manual health check-ins through `capture_report`, immediate refusal alerts, and the Pair, Status and Set-up screens.

## What it never does

In slice P1 it reads no SMS, MMS, call log, contacts, microphone, camera or phone role. It never stores a pairing code, never logs a token, never follows HTTP redirects, and never calls an agent or mail operation.

## Texts and calls slice P1: pairing and check-in (draft)

### Inputs

- Working: `settings.gradle.kts`, `build.gradle.kts`, `gradle.properties`, `app/build.gradle.kts`, `app/src/main/AndroidManifest.xml`, `app/src/main/kotlin/com/diligentcommunications/phone/wire/JsonCodec.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/wire/CaptureContracts.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/wire/CaptureHttpClient.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/storage/TokenCipher.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/storage/AppPrivateStore.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/health/DeviceHealthSnapshot.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/checkin/RefusalNotifier.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/checkin/CheckInScheduler.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/checkin/CaptureCoordinator.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/ui/DiligentTheme.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/ui/CaptureUiState.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/ui/CaptureScreens.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/MainActivity.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/DiligentPhoneApplication.kt`
- Reference: [access](../modules/access/CONTEXT.md)
- Reference: [sources](../modules/sources/CONTEXT.md)
- Reference: [host](../modules/host/CONTEXT.md)

### Process

1. **Pairing.** The person creates a one-time pairing code in Diligent Settings > Capture and enters the install `https://` origin and code (`dlp_...`) in the app. The app sends `POST /api/capture_pair_finish` with `{"code":"..."}`, no `Authorization` header, no redirects followed, and a 65,536-byte cap. On `paired`, the device token (`dld_...`) is sealed with an Android KeyStore AES-256-GCM key into `noBackupFilesDir/diligent_device_token.bin`, non-secret pairing metadata is written atomically to `noBackupFilesDir/diligent_device_state.json`, the 15-minute `JobScheduler` floor is armed, and an immediate check-in runs. The code field is held only on screen (never in saved instance state), uses password entry so the keyboard does not learn it, and is cleared once the code may have been used. A pairing request is sent once: the phone never resends it on its own.
2. **Interrupted re-pair.** Before a re-pair request leaves the phone, the saved state is marked `pairing_uncertain_since_epoch_ms`. The sealed token is replaced only by an acknowledged `paired` answer that is sealed and saved. A definite answer (`refused`, `invalid_input`, a refused redirect) removes that attempt's mark: the code did not land, so the existing token is as it was. Once a request may have reached the install, a cancellation, a lost, 5xx or unreadable answer, a late or superseded reply, or a token that could not be sealed leaves the existing token on the phone and the mark in place: a landed re-pair of the same device stops the old token in that landing, so the phone does not promise it still works. Status and Set-up show "Pairing result unknown" with Pair again, across restarts, until a new code pairs, or a check-in sent with the existing token after the interruption is noted. A late `paired` reply is discarded and its token never saved, and the one-time code is never sent again; recovery is Pair again in Diligent Settings > Capture with a new code. A check-in still out with a replaced token is discarded, and every state write is a locked read-change-write on the same pairing record.
3. **Check-in.** On pairing, on manual tap, and on the 15-minute periodic `JobScheduler` floor, the app sends `POST /api/capture_report` with `Authorization: Bearer <token>`, omitting `device`, sending `app_version`, `queue`, `repaired`, truthful `sms_permission: false`, `call_log_permission: false`, and live Android `battery` and `standby` readings. On `noted`, last successful check-in moves only when `queue == 0`, server `now`, `kept_days`, and `doors` are stored, clock skew above 5 minutes is flagged, and any refusal alert clears.
4. **Refusal, offline, stale and cancellation.** `switched_off` and `not_signed_in` (and `unknown_device` / `not_allowed` / `invalid_input`) post an immediate high-priority notification once per refusal episode and surface the state on Status and Set-up. `switched_off` keeps the sealed token so switching the device back on in Diligent recovers without re-pairing. Offline / 5xx / `unavailable` errors preserve the last successful check-in and recover automatically without firing a false refusal alert. More than three hours without a noted check-in marks the phone stale. Cancelling an in-flight pairing or check-in cancels the OkHttp call and discards any late reply.
5. **Permissions and backups.** The manifest declares only `INTERNET` and `POST_NOTIFICATIONS`, sets `allowBackup="false"`, excludes all domains in backup and data-extraction rules, and disables cleartext traffic in `network_security_config.xml`. No SMS, contacts, call log, microphone, camera, or phone roles are requested.

### Outputs

- The Android capture app (P1: pairing, sealed device token, check-in health, Status and Set-up screens)

### Check

From `phone/`:

- `./gradlew testDebugUnitTest` passes with synthetic local loopback HTTP transport and invented tokens covering success, refusal (`refused`, `switched_off`, `not_signed_in`), offline/stale recovery, redirect refusal, cancellation, interrupted re-pair (landed, lost and superseded answers, no code replay), app restart, one-time code field policy, AES-256-GCM sealing, secret redaction, manifest permission policy, and WCAG contrast.
- `./gradlew assembleDebug` produces the debug APK, and `aapt2 dump permissions` on the built APK proves no SMS, contacts, call log, microphone, camera, or phone role permissions are requested.

### Open

- **Scan-to-pair (QR) contract gap:** Settings > Capture currently shows install address and one-time code as copyable text with no QR payload format or scan endpoint. P1 uses code entry and requests no camera permission until a shared QR payload contract is defined.
- **Update-available contract gap:** `capture_report` returns `now`, `kept_days`, and `doors` with no latest app version or download URL. P1 sends `app_version` truthfully and displays it locally without inventing an update endpoint.
- **Android CI coverage:** Repository CI (`.github/workflows/repository-map.yml`) runs Node and Python checks only and does not yet build or test `phone/`. Adding a path-filtered GitHub-hosted `ubuntu-latest` Android check workflow (`phone/**`) is documented in [phone/README.md](README.md) for maintainer approval.
- **Signing, developer verification, and direct install:** Release signing keystore creation, Google limited-distribution developer verification for direct installs, and real-device installation remain owner-owned rollout prerequisites.
- **Future text capture scope:** When text capture is added in P2, only plain texts (SMS) and picture messages (MMS) are planned; chat (RCS) messages are not promised.
