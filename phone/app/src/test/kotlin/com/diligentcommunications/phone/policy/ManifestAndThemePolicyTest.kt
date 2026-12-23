package com.diligentcommunications.phone.policy

import androidx.compose.ui.graphics.Color
import com.diligentcommunications.phone.checkin.CaptureSnapshot
import com.diligentcommunications.phone.checkin.PairingStatus
import com.diligentcommunications.phone.health.DeviceHealthSnapshot
import com.diligentcommunications.phone.storage.PersistedCaptureState
import com.diligentcommunications.phone.ui.CapturePresenter
import com.diligentcommunications.phone.ui.ChecklistAction
import com.diligentcommunications.phone.ui.DiligentPalette
import com.diligentcommunications.phone.ui.StatusTone
import com.diligentcommunications.phone.wire.BatterySetting
import com.diligentcommunications.phone.wire.StandbyBucket
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.math.pow

class ManifestAndThemePolicyTest {

    @Test
    fun sourceManifestRequestsOnlyCheckInAndReadSmsPermissionsAndNoForbiddenRoles() {
        val manifest = locateFile("src/main/AndroidManifest.xml")
        val doc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(manifest)
        val permNodes = doc.getElementsByTagName("uses-permission")
        val permissions = mutableSetOf<String>()
        for (i in 0 until permNodes.length) {
            val name = permNodes.item(i).attributes.getNamedItem("android:name")?.nodeValue
            if (name != null) permissions.add(name)
        }

        val allowed = setOf(
            "android.permission.INTERNET",
            "android.permission.POST_NOTIFICATIONS",
            "android.permission.READ_SMS",
            "android.permission.SEND_SMS",
            "android.permission.ACCESS_NETWORK_STATE",
            "android.permission.RECEIVE_BOOT_COMPLETED",
        )
        assertEquals("Manifest must declare only these permissions", allowed, permissions)

        val rawText = manifest.readText(Charsets.UTF_8)
        // READ_SMS reads the store; SEND_SMS sends the one approved text through the phone's
        // own SMS service. Nothing is received, written or taken over as the default SMS app.
        val forbiddenTokens = listOf(
            "RECEIVE_SMS",
            "RECEIVE_WAP_PUSH",
            "BROADCAST_SMS",
            "WRITE_SMS",
            "RECEIVE_MMS",
            "READ_CONTACTS",
            "WRITE_CONTACTS",
            "READ_CALL_LOG",
            "WRITE_CALL_LOG",
            "RECORD_AUDIO",
            "CAPTURE_AUDIO_OUTPUT",
            "READ_PHONE_STATE",
            "READ_PHONE_NUMBERS",
            "CALL_PHONE",
            "CAMERA",
            "SMS_DELIVER",
            "SMS_RECEIVED",
            "RESPOND_VIA_MESSAGE",
            "ROLE_SMS",
            "ACTION_DIAL",
            "InCallService",
            "CallScreeningService",
            "NotificationListenerService",
            "AccessibilityService",
        )
        for (token in forbiddenTokens) {
            assertFalse("Manifest must not reference $token", rawText.contains(token))
        }
        assertTrue("Manifest must disable backups", rawText.contains("""android:allowBackup="false""""))
        assertTrue("Manifest must configure network security", rawText.contains("network_security_config"))

        val mergedManifest = findOptionalFile("build/intermediates/merged_manifests/debug/processDebugManifest/AndroidManifest.xml")
        if (mergedManifest != null) {
            val mergedDoc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(mergedManifest)
            val mergedPermNodes = mergedDoc.getElementsByTagName("uses-permission")
            val mergedPermissions = mutableSetOf<String>()
            for (i in 0 until mergedPermNodes.length) {
                val name = mergedPermNodes.item(i).attributes.getNamedItem("android:name")?.nodeValue
                if (name != null) mergedPermissions.add(name)
            }
            val allowedMerged = setOf(
                "android.permission.INTERNET",
                "android.permission.POST_NOTIFICATIONS",
                "android.permission.READ_SMS",
                "android.permission.SEND_SMS",
                "android.permission.ACCESS_NETWORK_STATE",
                "android.permission.RECEIVE_BOOT_COMPLETED",
                "com.diligentcommunications.phone.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION",
            )
            assertTrue(
                "Merged manifest contains unexpected permissions: ${mergedPermissions - allowedMerged}",
                (mergedPermissions - allowedMerged).isEmpty(),
            )
            val mergedText = mergedManifest.readText(Charsets.UTF_8)
            for (token in forbiddenTokens) {
                assertFalse("Merged manifest must not reference $token", mergedText.contains(token))
            }
        }
    }

    @Test
    fun scheduledJobsHaveThePermissionsAndroidRequiresAndOnlyTheCheckInSurvivesAReboot() {
        val manifest = locateFile("src/main/AndroidManifest.xml").readText(Charsets.UTF_8)
        val checkIn = locateFile("src/main/kotlin/com/diligentcommunications/phone/checkin/CheckInScheduler.kt")
            .readText(Charsets.UTF_8)
        val watch = locateFile("src/main/kotlin/com/diligentcommunications/phone/texts/TextWatch.kt")
            .readText(Charsets.UTF_8)

        // Targeting Android 14, schedule() throws SecurityException for a network-constrained job
        // without ACCESS_NETWORK_STATE.
        assertTrue(checkIn.contains(".setRequiredNetworkType("))
        assertTrue(watch.contains(".setRequiredNetworkType("))
        assertTrue(manifest.contains("android.permission.ACCESS_NETWORK_STATE"))

        // The periodic job outlives a reboot, and a pending one that would not is replaced.
        assertTrue(checkIn.contains(".setPersisted(true)"))
        assertTrue(checkIn.contains("getPendingJob(JOB_ID)?.isPersisted == true"))
        assertTrue(manifest.contains("android.permission.RECEIVE_BOOT_COMPLETED"))

        // A content-trigger job cannot be persisted on every release: process start re-arms it.
        assertFalse(watch.contains(".setPersisted("))
    }

    @Test
    fun networkSecurityConfigDisallowsCleartextTraffic() {
        val config = locateFile("src/main/res/xml/network_security_config.xml").readText(Charsets.UTF_8)
        assertTrue(config.contains("""cleartextTrafficPermitted="false""""))
    }

    @Test
    fun lightAndDarkThemeColorPairsMeetWcagAaContrastFloor() {
        val pairs = listOf(
            "Light onSurface/surface" to (DiligentPalette.LightOnSurface to DiligentPalette.LightSurface),
            "Light onSurface/surfaceMuted" to (DiligentPalette.LightOnSurface to DiligentPalette.LightSurfaceMuted),
            "Light onSurfaceMuted/surface" to (DiligentPalette.LightOnSurfaceMuted to DiligentPalette.LightSurface),
            "Light onSurfaceMuted/surfaceMuted" to (DiligentPalette.LightOnSurfaceMuted to DiligentPalette.LightSurfaceMuted),
            "Light onPrimary/primary" to (DiligentPalette.LightOnPrimary to DiligentPalette.LightPrimary),
            "Light onPrimaryContainer/primaryContainer" to (DiligentPalette.LightOnPrimaryContainer to DiligentPalette.LightPrimaryContainer),
            "Light success" to (DiligentPalette.LightSuccessFg to DiligentPalette.LightSuccessBg),
            "Light attention" to (DiligentPalette.LightAttentionFg to DiligentPalette.LightAttentionBg),
            "Light danger" to (DiligentPalette.LightDangerFg to DiligentPalette.LightDangerBg),
            "Dark onSurface/surface" to (DiligentPalette.DarkOnSurface to DiligentPalette.DarkSurface),
            "Dark onSurface/surfaceMuted" to (DiligentPalette.DarkOnSurface to DiligentPalette.DarkSurfaceMuted),
            "Dark onSurfaceMuted/surface" to (DiligentPalette.DarkOnSurfaceMuted to DiligentPalette.DarkSurface),
            "Dark onSurfaceMuted/surfaceMuted" to (DiligentPalette.DarkOnSurfaceMuted to DiligentPalette.DarkSurfaceMuted),
            "Dark onPrimary/primary" to (DiligentPalette.DarkOnPrimary to DiligentPalette.DarkPrimary),
            "Dark onPrimaryContainer/primaryContainer" to (DiligentPalette.DarkOnPrimaryContainer to DiligentPalette.DarkPrimaryContainer),
            "Dark success" to (DiligentPalette.DarkSuccessFg to DiligentPalette.DarkSuccessBg),
            "Dark attention" to (DiligentPalette.DarkAttentionFg to DiligentPalette.DarkAttentionBg),
            "Dark danger" to (DiligentPalette.DarkDangerFg to DiligentPalette.DarkDangerBg),
        )
        for ((name, colors) in pairs) {
            val ratio = contrastRatio(colors.first, colors.second)
            assertTrue("$name contrast ratio $ratio must be >= 4.5", ratio >= 4.5)
        }
    }

    @Test
    fun setupChecklistReflectsBatteryNotificationsAndTextsCapture() {
        val snapshot = CaptureSnapshot(
            pairing = PairingStatus.Paired(
                PersistedCaptureState(
                    installOrigin = "https://diligent.example.test",
                    deviceId = "dev_test",
                    lineId = "line_test",
                    pairedAtEpochMs = 1_764_777_600_000L,
                    lastCheckInAtEpochMs = 1_764_777_660_000L,
                    lastCheckInServerNowUtc = "2026-12-03T16:01:00.000Z",
                ),
            ),
            health = DeviceHealthSnapshot(
                appVersion = "0.1.0-p1",
                smsPermission = false,
                callLogPermission = false,
                notificationsAllowed = false,
                battery = BatterySetting.OPTIMIZED,
                standby = StandbyBucket.RARE,
            ),
            nowEpochMs = 1_764_777_700_000L,
        )

        val status = CapturePresenter.summarizeStatus(snapshot)
        assertEquals("Held back", status.badge)
        assertEquals(StatusTone.ATTENTION, status.tone)

        val checklist = CapturePresenter.buildChecklist(snapshot)
        assertEquals(5, checklist.size)
        assertEquals(StatusTone.FRESH, checklist.first { it.id == "sign_in" }.tone)
        assertEquals(StatusTone.ATTENTION, checklist.first { it.id == "notifications" }.tone)
        assertEquals(StatusTone.ATTENTION, checklist.first { it.id == "battery" }.tone)
        val textsItem = checklist.first { it.id == "texts" }
        assertTrue(textsItem.summary.contains("MMS and RCS are not captured"))
        assertEquals(ChecklistAction.TEXTS_TURN_ON, textsItem.action)
    }

    @Test
    fun oneTimePairingCodeIsNeverKeptInSavedStateAndUsesPasswordEntry() {
        val screens = locateFile(
            "src/main/kotlin/com/diligentcommunications/phone/ui/CaptureScreens.kt",
        ).readText(Charsets.UTF_8)
        val pairScreen = screens.substringAfter("private fun PairScreen(").substringBefore("\n@Composable")
        assertTrue("PairScreen not found", pairScreen.length > 200)

        // The code lives only in the composition: never the saved-instance bundle.
        assertTrue(pairScreen.contains("var codeText by remember { mutableStateOf(\"\") }"))
        assertFalse(pairScreen.contains("codeText by rememberSaveable"))
        assertFalse(Regex("""rememberSaveable[^\n]*codeText""").containsMatchIn(pairScreen))

        // Password entry keeps the keyboard from suggesting, correcting or learning the code.
        val codeField = pairScreen.substringAfter("value = codeText").substringBefore("modifier = Modifier.fillMaxWidth()")
        assertTrue(codeField.contains("keyboardType = KeyboardType.Password"))
        assertTrue(codeField.contains("autoCorrectEnabled = false"))
        assertFalse(codeField.contains("KeyboardType.Ascii"))

        // The address field keeps its ordinary address keyboard.
        val originField = pairScreen.substringAfter("value = originText").substringBefore("modifier = Modifier.fillMaxWidth()")
        assertTrue(originField.contains("keyboardType = KeyboardType.Uri"))

        // The field is cleared once the code may have been used.
        assertTrue(pairScreen.contains("LaunchedEffect(snapshot.pairingCodeSpent)"))
    }

    private fun locateFile(relativeFromAppDir: String): File {
        return findOptionalFile(relativeFromAppDir)
            ?: error("Could not locate $relativeFromAppDir from ${File(".").absolutePath}")
    }

    private fun findOptionalFile(relativeFromAppDir: String): File? {
        val candidates = listOf(
            File(relativeFromAppDir),
            File("app", relativeFromAppDir),
            File("phone/app", relativeFromAppDir),
        )
        return candidates.firstOrNull { it.exists() }
    }

    private fun contrastRatio(a: Color, b: Color): Double {
        val l1 = relativeLuminance(a)
        val l2 = relativeLuminance(b)
        val lighter = maxOf(l1, l2)
        val darker = minOf(l1, l2)
        return (lighter + 0.05) / (darker + 0.05)
    }

    private fun relativeLuminance(color: Color): Double {
        fun channel(v: Float): Double =
            if (v <= 0.03928f) v / 12.92 else ((v + 0.055) / 1.055).pow(2.4)
        return 0.2126 * channel(color.red) + 0.7152 * channel(color.green) + 0.0722 * channel(color.blue)
    }
}
