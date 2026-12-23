package com.diligentcommunications.phone

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import kotlinx.coroutines.flow.MutableStateFlow
import com.diligentcommunications.phone.checkin.CheckInTrigger
import com.diligentcommunications.phone.ui.DiligentPhoneApp
import com.diligentcommunications.phone.ui.DiligentTheme
import com.diligentcommunications.phone.ui.TextsView

class MainActivity : ComponentActivity() {

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) {
        (application as DiligentPhoneApplication).coordinator.refreshHealth()
    }

    /**
     * Android's runtime grant of READ_SMS. It is separate from the person's consent in this app
     * (turning texts on) and from installer allowlisting of this hard-restricted permission; this
     * app never works around either. If Android will not show the request, App info is opened.
     */
    private val smsPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val app = application as DiligentPhoneApplication
        app.coordinator.refreshHealth()
        app.texts.refresh()
        textsReadable.value = app.texts.canRead()
        if (granted) {
            app.textWatch.watch()
            app.texts.launchSync()
        }
    }

    private val textsReadable = MutableStateFlow(false)
    private val sendSmsAllowed = MutableStateFlow(false)
    private var sendPromptedThisSession = false

    /**
     * Android's runtime grant of SEND_SMS, for the texts a person approved in Diligent.
     * The app asks only when the person taps Allow sending, and never grants it itself.
     */
    private val sendSmsPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) {
        sendSmsAllowed.value = (application as DiligentPhoneApplication).outbound.canSendText()
    }

    private fun requestOrOpenSendSmsAccess() {
        if (!sendPromptedThisSession) {
            sendPromptedThisSession = true
            sendSmsPermissionLauncher.launch(Manifest.permission.SEND_SMS)
            return
        }
        // Android shows the request at most a few times: App info is where the person can allow it.
        openAppDetailsSettings()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val app = application as DiligentPhoneApplication
        val coordinator = app.coordinator
        val texts = app.texts
        textsReadable.value = texts.canRead()

        setContent {
            val snapshot by coordinator.snapshot.collectAsState()
            val textsState by texts.state.collectAsState()
            val textsRunning by texts.running.collectAsState()
            val canReadSms by textsReadable.collectAsState()
            val canSendSms by sendSmsAllowed.collectAsState()
            val outboundState by app.outbound.state.collectAsState()
            DiligentTheme {
                DiligentPhoneApp(
                    snapshot = snapshot,
                    onPairSubmit = { origin, code -> coordinator.launchPairing(origin, code) },
                    onPairCancel = { coordinator.cancelPairing() },
                    onCheckInNow = { coordinator.launchCheckIn(CheckInTrigger.MANUAL) },
                    onCheckInCancel = { coordinator.cancelCheckIn() },
                    onUnpair = { coordinator.unpair() },
                    onRequestNotifications = { requestOrOpenNotificationSettings() },
                    onOpenBatterySettings = { openAppBatterySettings() },
                    texts = TextsView(state = textsState, canRead = canReadSms, running = textsRunning,
                        canSend = canSendSms, canSendFiles = app.outbound.canSendFiles(),
                        fileSupportReason = app.outbound.fileSupportReason(), outbound = outboundState),
                    onTextsTurnOn = { turnOnTexts() },
                    onTextsTurnOff = {
                        app.textWatch.stopWatching()
                        texts.turnOff()
                    },
                    onAllowSms = { requestOrOpenSmsAccess() },
                    onAllowSend = { requestOrOpenSendSmsAccess() },
                    onSendTextsNow = { texts.launchSync() },
                )
            }
        }
    }

    override fun onResume() {
        super.onResume()
        val app = application as DiligentPhoneApplication
        app.coordinator.refreshHealth()
        app.texts.refresh()
        app.outbound.refresh()
        textsReadable.value = app.texts.canRead()
        sendSmsAllowed.value = app.outbound.canSendText()
        if (app.texts.state.value.consent) {
            if (textsReadable.value) app.textWatch.watch()
            app.texts.launchSync()
        }
        // The outbound engine checks the pairing, the Texts door and its own saved work itself.
        app.outbound.launchSync()
    }

    private fun turnOnTexts() {
        val app = application as DiligentPhoneApplication
        if (!app.texts.turnOn()) return
        if (app.texts.canRead()) {
            app.textWatch.watch()
            app.texts.launchSync()
        } else {
            requestOrOpenSmsAccess()
        }
    }

    private var smsPromptedThisSession = false

    private fun requestOrOpenSmsAccess() {
        if (!smsPromptedThisSession) {
            smsPromptedThisSession = true
            smsPermissionLauncher.launch(Manifest.permission.READ_SMS)
            return
        }
        // Android shows the request at most a few times, and never for a restricted permission
        // the installer did not allowlist: App info is where the person can allow it.
        openAppDetailsSettings()
    }

    private var notificationPromptedThisSession = false

    private fun requestOrOpenNotificationSettings() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !notificationPromptedThisSession) {
            notificationPromptedThisSession = true
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            return
        }
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
        }
        if (intent.resolveActivity(packageManager) != null) {
            startActivity(intent)
        } else {
            openAppDetailsSettings()
        }
    }

    private fun openAppBatterySettings() {
        openAppDetailsSettings()
    }

    private fun openAppDetailsSettings() {
        val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.fromParts("package", packageName, null)
        }
        startActivity(intent)
    }
}
