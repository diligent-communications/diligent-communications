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
import com.diligentcommunications.phone.checkin.CheckInTrigger
import com.diligentcommunications.phone.ui.DiligentPhoneApp
import com.diligentcommunications.phone.ui.DiligentTheme

class MainActivity : ComponentActivity() {

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) {
        (application as DiligentPhoneApplication).coordinator.refreshHealth()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val coordinator = (application as DiligentPhoneApplication).coordinator

        setContent {
            val snapshot by coordinator.snapshot.collectAsState()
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
                )
            }
        }
    }

    override fun onResume() {
        super.onResume()
        (application as DiligentPhoneApplication).coordinator.refreshHealth()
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
