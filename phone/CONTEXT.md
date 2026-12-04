---
status: draft
consumes: ["../modules/access/CONTEXT.md", "../modules/sources/CONTEXT.md", "../modules/host/CONTEXT.md"]
produces: ["The Android capture app (P1: pairing, sealed device token, check-in health, Status and Set-up screens)"]
---
# phone — The Android capture app

One job: pair a phone with a Diligent install, send it the phone's new texts once the person turns that on, and keep capture health visible, without holding mail or reading what a door has not opened.

## What it owns

The Android application in `phone/`: pairing with a one-time code and install address, sealing the device token in app-private no-backup storage, scheduled and manual health check-ins through `capture_report`, immediate refusal alerts, reading new finished SMS and sending each through `text_add` (P2), and the Pair, Status and Set-up screens.

## What it never does

It reads SMS only after the person turns texts capture on in the app and Android grants `READ_SMS`, and then only finished received and sent texts dated from that moment: never older texts, drafts, unsent or failed sends. It reads no MMS, RCS, call log, contacts, microphone, camera or phone role; it never receives, sends or deletes an SMS, never asks to be the default SMS app, and never keeps a text's words, number or name on the phone after sending. It never stores a pairing code, never logs a token, never follows HTTP redirects, and never calls an agent or mail operation.

## Texts and calls slice P1: pairing and check-in (draft)

### Inputs

- Working: `settings.gradle.kts`, `build.gradle.kts`, `gradle.properties`, `app/build.gradle.kts`, `app/src/main/AndroidManifest.xml`, `app/src/main/kotlin/com/diligentcommunications/phone/wire/JsonCodec.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/wire/CaptureContracts.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/wire/CaptureHttpClient.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/storage/TokenCipher.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/storage/AppPrivateStore.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/health/DeviceHealthSnapshot.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/checkin/RefusalNotifier.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/checkin/CheckInScheduler.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/checkin/CaptureCoordinator.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/ui/DiligentTheme.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/ui/CaptureUiState.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/ui/CaptureScreens.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/MainActivity.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/DiligentPhoneApplication.kt`
- Reference: [access](../modules/access/CONTEXT.md)
- Reference: [sources](../modules/sources/CONTEXT.md)
- Reference: [host](../modules/host/CONTEXT.md)

### Process

1. **Pairing.** The person creates a one-time pairing code in Diligent Settings > Capture and enters the install `https://` origin and code (`dlp_...`) in the app. The app sends `POST /api/capture_pair_finish` with `{"code":"..."}`, no `Authorization` header, no redirects followed, and a 65,536-byte cap. On `paired`, the device token (`dld_...`) is sealed with an Android KeyStore AES-256-GCM key into `noBackupFilesDir/diligent_device_token.bin`, non-secret pairing metadata is written atomically to `noBackupFilesDir/diligent_device_state.json`, the 15-minute `JobScheduler` floor is armed, and an immediate check-in runs. The code field is held only on screen (never in saved instance state), uses password entry so the keyboard does not learn it, and is cleared once the code may have been used. A pairing request is sent once: the phone never resends it on its own.
2. **Interrupted re-pair.** Before a re-pair request leaves the phone, the saved state is marked `pairing_uncertain_since_epoch_ms`. The sealed token is replaced only by an acknowledged `paired` answer that is sealed and saved. A definite answer (`refused`, `invalid_input`, a refused redirect) removes that attempt's mark: the code did not land, so the existing token is as it was. Once a request may have reached the install, a cancellation, a lost, 5xx or unreadable answer, a late or superseded reply, or a token that could not be sealed leaves the existing token on the phone and the mark in place: a landed re-pair of the same device stops the old token in that landing, so the phone does not promise it still works. Status and Set-up show "Pairing result unknown" with Pair again, across restarts, until a new code pairs, or a check-in sent with the existing token after the interruption is noted. A late `paired` reply is discarded and its token never saved, and the one-time code is never sent again; recovery is Pair again in Diligent Settings > Capture with a new code. A check-in still out with a replaced token is discarded, and every state write is a locked read-change-write on the same pairing record.
3. **Check-in.** On pairing, on manual tap, and on the 15-minute periodic `JobScheduler` floor, the app sends `POST /api/capture_report` with `Authorization: Bearer <token>`, omitting `device`, sending `app_version`, `queue`, `repaired`, truthful `sms_permission` (false in P1; from P2, whether Android grants `READ_SMS`), `call_log_permission: false`, and live Android `battery` and `standby` readings. On `noted`, last successful check-in moves only when `queue == 0`, server `now`, `kept_days`, and `doors` are stored, clock skew above 5 minutes is flagged, and any refusal alert clears.
4. **Refusal, offline, stale and cancellation.** `switched_off` and `not_signed_in` (and `unknown_device` / `not_allowed` / `invalid_input`) post an immediate high-priority notification once per refusal episode and surface the state on Status and Set-up. `switched_off` keeps the sealed token so switching the device back on in Diligent recovers without re-pairing. Offline / 5xx / `unavailable` errors preserve the last successful check-in and recover automatically without firing a false refusal alert. More than three hours without a noted check-in marks the phone stale. Cancelling an in-flight pairing or check-in cancels the OkHttp call and discards any late reply.
5. **Permissions and backups.** In P1 the manifest declares only `INTERNET` and `POST_NOTIFICATIONS` (P2 adds `READ_SMS` and nothing else; see below), sets `allowBackup="false"`, excludes all domains in backup and data-extraction rules, and disables cleartext traffic in `network_security_config.xml`. No contacts, call log, microphone, camera, or phone roles are requested.

### Outputs

- The Android capture app (P1: pairing, sealed device token, check-in health, Status and Set-up screens)

### Check

From `phone/`:

- `./gradlew testDebugUnitTest` passes with synthetic local loopback HTTP transport and invented tokens covering success, refusal (`refused`, `switched_off`, `not_signed_in`), offline/stale recovery, redirect refusal, cancellation, interrupted re-pair (landed, lost and superseded answers, no code replay), app restart, one-time code field policy, AES-256-GCM sealing, secret redaction, manifest permission policy, and WCAG contrast.
- `./gradlew assembleDebug` produces the debug APK, and `aapt2 dump permissions` on the built APK proves no contacts, call log, microphone, camera, or phone role permissions are requested, and no SMS permission but `READ_SMS`.

### Open

- **Scan-to-pair (QR) contract gap:** Settings > Capture currently shows install address and one-time code as copyable text with no QR payload format or scan endpoint. P1 uses code entry and requests no camera permission until a shared QR payload contract is defined.
- **Update-available contract gap:** `capture_report` returns `now`, `kept_days`, and `doors` with no latest app version or download URL. P1 sends `app_version` truthfully and displays it locally without inventing an update endpoint.
- **Android CI coverage:** Repository CI (`.github/workflows/repository-map.yml`) runs Node and Python checks only and does not yet build or test `phone/`. Adding a path-filtered GitHub-hosted `ubuntu-latest` Android check workflow (`phone/**`) is documented in [phone/README.md](README.md) for maintainer approval.
- **Signing, developer verification, and direct install:** Release signing keystore creation, Google limited-distribution developer verification for direct installs, and real-device installation remain owner-owned rollout prerequisites.
- **Text capture scope:** P2 captures plain texts (SMS) only. Picture messages (MMS) and the daily count come in P3; chat (RCS) messages are not promised.

## Texts slice P2: SMS capture (draft)

### Inputs

- Working: `app/src/main/kotlin/com/diligentcommunications/phone/texts/SmsSource.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/texts/AndroidSmsSource.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/texts/TextPayload.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/texts/TextCaptureState.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/texts/TextCaptureEngine.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/texts/TextWatch.kt`, `app/src/main/kotlin/com/diligentcommunications/phone/ui/TextsPresenter.kt`
- Reference: [sources](../modules/sources/CONTEXT.md)

### Process

1. **Three separate gates.** Android marks [`READ_SMS`](https://developer.android.com/reference/android/Manifest.permission#READ_SMS) and [`RECEIVE_SMS`](https://developer.android.com/reference/android/Manifest.permission#RECEIVE_SMS) hard restricted. *Installer allowlisting* is the installer's choice ([`PackageInstaller.SessionParams#setWhitelistedRestrictedPermissions`](https://developer.android.com/reference/android/content/pm/PackageInstaller.SessionParams#setWhitelistedRestrictedPermissions(java.util.Set))); this app never works around it. *Consent* is the person turning texts capture on in the app, after a dialog saying what is read and sent. The *runtime grant* is Android's `READ_SMS` prompt, asked for after consent. Capture runs only when all hold; when Android will not show the prompt (a restricted permission the installer did not allowlist, or a prompt refused twice), Status says so and opens App info, where the person can choose Allow restricted settings and then allow SMS.
2. **Only `READ_SMS`.** The app reads the [`Telephony.Sms`](https://developer.android.com/reference/android/provider/Telephony.Sms) store, which holds received and sent texts alike. A sent text has no broadcast, so `RECEIVE_SMS` would not catch it; the app requests neither `RECEIVE_SMS` nor any other SMS or MMS permission. A `JobScheduler` [content trigger](https://developer.android.com/reference/android/app/job/JobInfo.TriggerContentUri) on `Telephony.Sms.CONTENT_URI` (2-second update delay, 10-second maximum, any network) runs capture soon after the store changes and is armed again after each run; the 15-minute check-in job runs capture first and is the floor; opening the app runs it too.
3. **No backfill.** Turning texts on sets two bookmarks at that moment: the row bookmark at the highest `_id` dated at or before it, and the time bookmark at it. Texts already on the phone are never sent. Turning texts off forgets the bookmarks; turning on again starts from that new moment.
4. **Two bookmarks.** Only finished rows (`type` inbox or sent) are read. Rows added late with a time already passed (`_id` above the row bookmark, time at or below the time bookmark, dated on or after consent) are read first in `_id` order; then new rows in `(date, _id)` order. The time bookmark moves to each new row handled. The row bookmark moves past an `_id` only when every finished row up to it is handled, and is saved no higher than just below the lowest unsettled send (outbox, queued or failed) dated in the last 24 hours, so a send that finishes keeping its old time is still caught.
5. **Stable ID and one text per call.** Each text's `provider_id` is its `_id` joined with the first 16 hex characters of a SHA-256 over its `_id`, time, address and words, so a reused row number is a different text. Each text is one `text_add` call (`via: sms`, `direction` in or out, `with` the other number, `sender` on received texts only, `attachments: 0`). Words have line breaks made `\n`, other control characters made spaces, broken characters made U+FFFD, and are cut at 20,000 UTF-16 units. The request ID is derived from the line and the whole body, so a retry sends the same request and gets the install's kept answer.
6. **Ack-only advancement.** A bookmark moves past a text only on `added` or `already_have` (acknowledged) or `id_in_use` or `too_old` (definitely declined). An SMS with no words is skipped without a call, as `text_add` needs words or an attachment. `door_off`, `limit_reached`, `dated_ahead` and `unknown_line` hold the run; `not_signed_in`, `switched_off` and `not_allowed` stop it and the next check-in raises the existing refusal alert; `invalid_input` and `request_id_reused` stop it at that text rather than skip it; no answer, a timeout, a 5xx or an unreadable answer stop it as offline. Every stop leaves the text to be sent again, unchanged, on the next run. The saved state is written atomically after each text handled.
7. **One run at a time.** A trigger that arrives while a run is going makes that run go round again. A run checks before each save that capture is still on for the same consent and line, so turning off, unpairing or re-pairing mid-run stops it.
8. **Pairing.** Unpairing forgets text capture. Re-pairing to the same line carries on; re-pairing to a different line turns texts capture off until the person turns it on for that line.
9. **Visible state.** Status shows a Texts panel: off, needs SMS access, sending, capturing, waiting to send, offline, on hold (door off, daily limit, dated ahead, unknown line), sign-in refused, or stopped at one text, with the waiting count, the oldest waiting time, the count sent and when capture was turned on. Set-up shows the same as its Texts item. `capture_report` sends `queue`, `oldest_unsent_at` and `newest_text_at` from the last run and the live `READ_SMS` grant as `sms_permission`.
10. **What is kept.** `noBackupFilesDir/diligent_text_capture.json` holds consent, the consent time and line, the bookmarks, the IDs of the last 500 texts handled (row number and digest only), counts, the last run's result and times. No words, numbers or names are stored, logged or shown.

### Outputs

The same Android capture app, now also putting new finished SMS, received and sent, in the install through `text_add` and reporting the text queue in `capture_report`.

### Check

From `phone/`:

- `./gradlew testDebugUnitTest` covers payload contract, ID stability and row-number reuse, cleaning and cutting, redaction, and end to end over loopback HTTP with an in-memory SMS store: consent and no backfill, finished rows only, missing pairing and SMS access with recovery, a send finishing with its old time, a late row during a batch, same-moment ordering, offline and 5xx with no skip and the same request on retry, a lost answer, an interrupted send finished after a restart, overlapping triggers, held and refused answers with recovery, decline and empty texts, turn off, re-pair to the same and a different line, the check-in queue fields, and unpairing.
- `aapt2 dump permissions` on the built APK lists `READ_SMS` as the only SMS permission.

### Open

- **No device run:** the Telephony queries, content trigger and permission flow are checked by build and JVM tests only; no emulator or phone's messages were used.
- **Write budget and capacity:** the duplicate-success write budget and deployed capacity prerequisites for real intake stay open.
- **Unsettled sends older than a day:** a failed send retried more than 24 hours later, keeping its old time, is not caught.
- **Handled-ID memory:** a text re-read after more than 500 later texts were handled is sent again and answered `already_have`.
