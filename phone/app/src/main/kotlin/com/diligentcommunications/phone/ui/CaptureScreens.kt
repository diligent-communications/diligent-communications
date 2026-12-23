package com.diligentcommunications.phone.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.diligentcommunications.phone.checkin.CaptureSnapshot
import com.diligentcommunications.phone.checkin.PairingStatus
import com.diligentcommunications.phone.storage.PersistedCaptureState
import com.diligentcommunications.phone.wire.UtcTime

enum class AppDestination(val label: String) {
    STATUS("Status"),
    SETUP("Set-up"),
    PAIR("Pair"),
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DiligentPhoneApp(
    snapshot: CaptureSnapshot,
    onPairSubmit: (origin: String, code: String) -> Unit,
    onPairCancel: () -> Unit,
    onCheckInNow: () -> Unit,
    onCheckInCancel: () -> Unit,
    onUnpair: () -> Unit,
    onRequestNotifications: () -> Unit,
    onOpenBatterySettings: () -> Unit,
    texts: TextsView = TextsView(),
    onTextsTurnOn: () -> Unit = {},
    onTextsTurnOff: () -> Unit = {},
    onAllowSms: () -> Unit = {},
    onAllowSend: () -> Unit = {},
    onSendTextsNow: () -> Unit = {},
) {
    val hasStoredRecord = snapshot.pairing !is PairingStatus.Unpaired
    var selectedTab by rememberSaveable { mutableStateOf(AppDestination.STATUS) }
    val activeDestination = if (!hasStoredRecord) AppDestination.PAIR else selectedTab
    var confirmUnpairOpen by rememberSaveable { mutableStateOf(false) }
    var confirmTextsOpen by rememberSaveable { mutableStateOf(false) }
    val onTextsAction: (TextsAction) -> Unit = { action ->
        when (action) {
            TextsAction.TURN_ON -> confirmTextsOpen = true
            TextsAction.ALLOW_SMS -> onAllowSms()
            TextsAction.ALLOW_SEND -> onAllowSend()
            TextsAction.SEND_NOW -> onSendTextsNow()
            TextsAction.REPAIR -> selectedTab = AppDestination.PAIR
            TextsAction.CHECK_IN -> onCheckInNow()
            TextsAction.NONE -> Unit
        }
    }

    BackHandler(enabled = hasStoredRecord && activeDestination != AppDestination.STATUS) {
        selectedTab = AppDestination.STATUS
    }

    val existingOrigin = when (val p = snapshot.pairing) {
        is PairingStatus.Paired -> p.state.installOrigin
        is PairingStatus.TokenError -> p.state.installOrigin
        PairingStatus.Unpaired -> ""
    }

    Scaffold(
        modifier = Modifier.fillMaxSize(),
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            TopAppBar(
                title = {
                    Text(
                        text = when (activeDestination) {
                            AppDestination.STATUS -> "Diligent Capture"
                            AppDestination.SETUP -> "Set-up check-list"
                            AppDestination.PAIR -> if (hasStoredRecord) "Pair again" else "Pair this phone"
                        },
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.surface,
                    titleContentColor = MaterialTheme.colorScheme.onSurface,
                ),
            )
        },
        bottomBar = {
            if (hasStoredRecord) {
                NavigationBar(
                    containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
                    tonalElevation = 0.dp,
                ) {
                    AppDestination.entries.forEach { destination ->
                        NavigationBarItem(
                            selected = activeDestination == destination,
                            onClick = { selectedTab = destination },
                            icon = {
                                Text(
                                    text = destination.label.take(1),
                                    style = MaterialTheme.typography.labelLarge,
                                )
                            },
                            label = { Text(destination.label) },
                            alwaysShowLabel = true,
                        )
                    }
                }
            }
        },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            when (activeDestination) {
                AppDestination.STATUS -> StatusScreen(
                    snapshot = snapshot,
                    texts = texts,
                    onTextsAction = onTextsAction,
                    onTextsTurnOff = onTextsTurnOff,
                    onCheckInNow = onCheckInNow,
                    onCheckInCancel = onCheckInCancel,
                    onOpenRepair = { selectedTab = AppDestination.PAIR },
                    onRequestUnpair = { confirmUnpairOpen = true },
                )
                AppDestination.SETUP -> SetupChecklistScreen(
                    snapshot = snapshot,
                    texts = texts,
                    onTextsTurnOn = { onTextsAction(TextsAction.TURN_ON) },
                    onAllowSms = onAllowSms,
                    onCheckInNow = {
                        selectedTab = AppDestination.STATUS
                        onCheckInNow()
                    },
                    onOpenRepair = { selectedTab = AppDestination.PAIR },
                    onRequestNotifications = onRequestNotifications,
                    onOpenBatterySettings = onOpenBatterySettings,
                )
                AppDestination.PAIR -> PairScreen(
                    snapshot = snapshot,
                    initialOrigin = existingOrigin,
                    isRepairing = hasStoredRecord,
                    onSubmit = { origin, code ->
                        onPairSubmit(origin, code)
                        if (!hasStoredRecord) {
                            selectedTab = AppDestination.STATUS
                        }
                    },
                    onCancel = onPairCancel,
                )
            }
            Spacer(modifier = Modifier.height(12.dp))
        }
    }

    if (confirmTextsOpen) {
        AlertDialog(
            onDismissRequest = { confirmTextsOpen = false },
            title = { Text("Turn on texts capture?") },
            text = {
                Text(
                    "From now on, Diligent Capture reads each SMS this phone receives or sends once it has finished: " +
                        "the other number, the time and the words. It sends each one to your Diligent install. " +
                        "Texts already on this phone are not sent, and MMS and RCS are not read. " +
                        "Android then asks you to allow SMS access. You can turn this off here at any time.",
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        confirmTextsOpen = false
                        onTextsTurnOn()
                    },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Turn on")
                }
            },
            dismissButton = {
                OutlinedButton(
                    onClick = { confirmTextsOpen = false },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Not now")
                }
            },
        )
    }

    if (confirmUnpairOpen) {
        AlertDialog(
            onDismissRequest = { confirmUnpairOpen = false },
            title = { Text("Remove pairing from this phone?") },
            text = {
                Text(
                    "This deletes the sealed device token from this phone and stops scheduled check-ins. " +
                        "You can pair again later with a new code from Diligent Settings > Capture.",
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        confirmUnpairOpen = false
                        onUnpair()
                        selectedTab = AppDestination.PAIR
                    },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.error,
                        contentColor = MaterialTheme.colorScheme.onError,
                    ),
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Unpair")
                }
            },
            dismissButton = {
                OutlinedButton(
                    onClick = { confirmUnpairOpen = false },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Keep pairing")
                }
            },
        )
    }
}

@Composable
private fun PairScreen(
    snapshot: CaptureSnapshot,
    initialOrigin: String,
    isRepairing: Boolean,
    onSubmit: (origin: String, code: String) -> Unit,
    onCancel: () -> Unit,
) {
    var originText by rememberSaveable(initialOrigin) { mutableStateOf(initialOrigin) }
    // The one-time code lives only in this composition: plain remember, never the saved-instance
    // bundle, so it is not written into saved state or restored after the activity is recreated.
    var codeText by remember { mutableStateOf("") }
    var showCode by remember { mutableStateOf(false) }

    // Clear the code once it may have been used at the install (paired, or an unknown outcome),
    // so the same code is never offered for sending again.
    androidx.compose.runtime.LaunchedEffect(snapshot.pairingCodeSpent) {
        if (snapshot.pairingCodeSpent > 0L) {
            codeText = ""
            showCode = false
        }
    }

    Text(
        text = if (isRepairing) {
            "Open Settings > Capture in Diligent, choose Pair again for this phone, and enter the one-time code below. " +
                "Your current sign-in stays active until the new code succeeds."
        } else {
            "Open Settings > Capture in Diligent, create a one-time pairing code, and enter your install address and code below. " +
                "Code entry is used here because Diligent does not serve a QR scan endpoint yet."
        },
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )

    OutlinedTextField(
        value = originText,
        onValueChange = { originText = it },
        enabled = !snapshot.pairingInFlight,
        singleLine = true,
        label = { Text("Install address") },
        placeholder = { Text("https://diligent.example.com") },
        supportingText = { Text("Root https:// address shown in Diligent Settings > Capture.") },
        textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
        keyboardOptions = KeyboardOptions(
            keyboardType = KeyboardType.Uri,
            imeAction = ImeAction.Next,
        ),
        modifier = Modifier.fillMaxWidth(),
    )

    OutlinedTextField(
        value = codeText,
        onValueChange = { codeText = it },
        enabled = !snapshot.pairingInFlight,
        singleLine = true,
        label = { Text("One-time pairing code") },
        placeholder = { Text("dlp_…") },
        supportingText = { Text("Used once before it expires and never saved on this phone.") },
        textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
        visualTransformation = if (showCode) VisualTransformation.None else PasswordVisualTransformation(),
        trailingIcon = {
            TextButton(
                onClick = { showCode = !showCode },
                enabled = !snapshot.pairingInFlight,
                modifier = Modifier.heightIn(min = 48.dp),
            ) {
                Text(if (showCode) "Hide" else "Show")
            }
        },
        // Password entry tells the keyboard not to suggest, correct or learn what is typed.
        keyboardOptions = KeyboardOptions(
            keyboardType = KeyboardType.Password,
            autoCorrectEnabled = false,
            imeAction = ImeAction.Done,
        ),
        keyboardActions = KeyboardActions(
            onDone = {
                if (!snapshot.pairingInFlight) {
                    onSubmit(originText, codeText)
                }
            },
        ),
        modifier = Modifier.fillMaxWidth(),
    )

    if (snapshot.pairingError != null) {
        InlineFeedbackBanner(
            text = snapshot.pairingError,
            tone = StatusTone.DANGER,
        )
    } else if (snapshot.pairingNotice != null) {
        InlineFeedbackBanner(
            text = snapshot.pairingNotice,
            tone = StatusTone.NEUTRAL,
        )
    }

    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (snapshot.pairingInFlight) {
            OutlinedButton(
                onClick = onCancel,
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp),
            ) {
                Text("Cancel")
            }
            Surface(
                color = MaterialTheme.colorScheme.surfaceContainerLow,
                shape = RoundedCornerShape(8.dp),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.Center,
                ) {
                    CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.height(18.dp).width(18.dp))
                    Spacer(modifier = Modifier.width(8.dp))
                    Text("Pairing…", style = MaterialTheme.typography.labelLarge)
                }
            }
        } else {
            Button(
                onClick = { onSubmit(originText, codeText) },
                enabled = originText.isNotBlank() && codeText.isNotBlank(),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp),
            ) {
                Text(if (isRepairing) "Replace pairing" else "Pair phone")
            }
        }
    }

    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = RoundedCornerShape(10.dp),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                text = "What this build accesses",
                style = MaterialTheme.typography.titleSmall,
                color = MaterialTheme.colorScheme.onSurface,
            )
            Text(
                text = "This app pairs with your Diligent install and sends periodic health check-ins. " +
                    "Only after you turn on texts capture does it read new SMS this phone receives and sends, " +
                    "and send each to Diligent. It never sends or receives SMS itself, and does not ask for " +
                    "contacts, call log, microphone, camera, or phone roles. " +
                    "Your device token is sealed with Android KeyStore and excluded from backups.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun StatusScreen(
    snapshot: CaptureSnapshot,
    texts: TextsView,
    onTextsAction: (TextsAction) -> Unit,
    onTextsTurnOff: () -> Unit,
    onCheckInNow: () -> Unit,
    onCheckInCancel: () -> Unit,
    onOpenRepair: () -> Unit,
    onRequestUnpair: () -> Unit,
) {
    val summary = remember(snapshot) { CapturePresenter.summarizeStatus(snapshot) }
    val state: PersistedCaptureState? = when (val p = snapshot.pairing) {
        is PairingStatus.Paired -> p.state
        is PairingStatus.TokenError -> p.state
        PairingStatus.Unpaired -> null
    }

    StatusBannerCard(summary = summary)

    if (snapshot.checkInNotice != null && snapshot.checkInNotice != summary.detail) {
        InlineFeedbackBanner(text = snapshot.checkInNotice, tone = StatusTone.NEUTRAL)
    }

    val skewWarning = remember(state?.clockSkewMs) {
        CapturePresenter.formatClockSkewWarning(state?.clockSkewMs)
    }
    if (skewWarning != null) {
        InlineFeedbackBanner(text = skewWarning, tone = StatusTone.ATTENTION)
    }

    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (snapshot.checkInInFlight) {
            OutlinedButton(
                onClick = onCheckInCancel,
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp),
            ) {
                Text("Cancel check-in")
            }
        } else {
            Button(
                onClick = onCheckInNow,
                enabled = snapshot.pairing is PairingStatus.Paired,
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp),
            ) {
                Text("Check in now")
            }
        }
        OutlinedButton(
            onClick = onOpenRepair,
            enabled = !snapshot.checkInInFlight && !snapshot.pairingInFlight,
            modifier = Modifier
                .weight(1f)
                .heightIn(min = 48.dp),
        ) {
            Text("Pair again")
        }
    }

    if (state != null) {
        SectionPanel(title = "Check-in status") {
            KeyValueRow(
                label = "Last successful check-in",
                value = state.lastCheckInServerNowUtc
                    ?: state.lastCheckInAtEpochMs?.let { UtcTime.format(it) }
                    ?: "Never",
                monospace = state.lastCheckInAtEpochMs != null,
            )
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            KeyValueRow(
                label = "Last attempt",
                value = buildString {
                    append(CapturePresenter.formatAttemptLabel(state.lastAttemptResult))
                    state.lastAttemptAtEpochMs?.let {
                        append(" · ")
                        append(UtcTime.format(it))
                    }
                },
            )
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            KeyValueRow(
                label = "Pending queue",
                value = if (texts.state.consent) TextsPresenter.waitingLabel(texts.state) else "None (texts capture off)",
            )
        }

        TextsPanel(
            texts = texts,
            paired = snapshot.pairing is PairingStatus.Paired,
            textsDoorOn = state.doors?.texts,
            onTextsAction = onTextsAction,
            onTextsTurnOff = onTextsTurnOff,
        )

        SectionPanel(title = "Install & device") {
            KeyValueRow(label = "Install address", value = state.installOrigin, monospace = true)
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            KeyValueRow(label = "Device ID", value = state.deviceId, monospace = true)
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            KeyValueRow(label = "Line ID", value = state.lineId, monospace = true)
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            KeyValueRow(label = "App version", value = snapshot.health.appVersion, monospace = true)
            if (state.keptDays != null) {
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                KeyValueRow(label = "Text retention", value = "${state.keptDays} days")
            }
        }

        SectionPanel(title = "Doors reported by Diligent") {
            val doors = state.doors
            if (doors == null) {
                Text(
                    text = "Check in once to read which doors are enabled for this device in Diligent Settings > Capture.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            } else {
                KeyValueRow(label = "Texts", value = if (doors.texts) "On in Diligent" else "Off")
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                KeyValueRow(label = "Calls", value = if (doors.calls) "On in Diligent (not captured yet)" else "Off")
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                KeyValueRow(label = "Contacts", value = if (doors.contactsIn) "On in Diligent (not captured yet)" else "Off")
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                KeyValueRow(label = "People out", value = "Reserved (off)")
            }
        }

        TextButton(
            onClick = onRequestUnpair,
            enabled = !snapshot.checkInInFlight && !snapshot.pairingInFlight,
            colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
            modifier = Modifier.heightIn(min = 48.dp),
        ) {
            Text("Unpair this phone")
        }
    }
}

@Composable
private fun SetupChecklistScreen(
    snapshot: CaptureSnapshot,
    texts: TextsView,
    onTextsTurnOn: () -> Unit,
    onAllowSms: () -> Unit,
    onCheckInNow: () -> Unit,
    onOpenRepair: () -> Unit,
    onRequestNotifications: () -> Unit,
    onOpenBatterySettings: () -> Unit,
) {
    val items = remember(snapshot, texts) { CapturePresenter.buildChecklist(snapshot, texts) }
    Text(
        text = "Each item below is checked live on this phone and reported on every check-in so capture cannot stop quietly.",
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )

    SectionPanel(title = "Health checks") {
        items.forEachIndexed { index, item ->
            if (index > 0) {
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            }
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = item.title,
                        style = MaterialTheme.typography.titleSmall,
                        color = MaterialTheme.colorScheme.onSurface,
                        modifier = Modifier.weight(1f),
                    )
                    Spacer(modifier = Modifier.width(8.dp))
                    StatusBadge(label = item.statusLabel, tone = item.tone)
                }
                Text(
                    text = item.summary,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (item.actionLabel != null && item.action != ChecklistAction.NONE) {
                    OutlinedButton(
                        onClick = {
                            when (item.action) {
                                ChecklistAction.CHECK_IN -> onCheckInNow()
                                ChecklistAction.REPAIR -> onOpenRepair()
                                ChecklistAction.OPEN_NOTIFICATIONS -> onRequestNotifications()
                                ChecklistAction.OPEN_BATTERY_SETTINGS -> onOpenBatterySettings()
                                ChecklistAction.TEXTS_TURN_ON -> onTextsTurnOn()
                                ChecklistAction.TEXTS_ALLOW_SMS -> onAllowSms()
                                ChecklistAction.NONE -> Unit
                            }
                        },
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) {
                        Text(item.actionLabel)
                    }
                }
            }
        }
    }
}

@Composable
private fun TextsPanel(
    texts: TextsView,
    paired: Boolean,
    textsDoorOn: Boolean?,
    onTextsAction: (TextsAction) -> Unit,
    onTextsTurnOff: () -> Unit,
) {
    val summary = remember(texts, paired, textsDoorOn) { TextsPresenter.summarize(texts, paired, textsDoorOn) }
    val state = texts.state
    SectionPanel(title = "Texts") {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = summary.headline,
                    style = MaterialTheme.typography.titleSmall,
                    color = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.weight(1f),
                )
                Spacer(modifier = Modifier.width(8.dp))
                StatusBadge(label = summary.badge, tone = summary.tone)
            }
            Text(
                text = summary.detail,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        if (state.consent) {
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            KeyValueRow(label = "Waiting to send", value = TextsPresenter.waitingLabel(state))
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            KeyValueRow(label = "Sent to Diligent", value = "${state.acknowledgedTotal}")
            state.consentAtMs?.let {
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                KeyValueRow(label = "Turned on", value = UtcTime.format(it), monospace = true)
            }
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        KeyValueRow(label = "Sending approved texts", value = TextsPresenter.outboundLabel(texts))
        if (!texts.canSend) {
            Text(
                text = "Android has not granted SMS sending. Tap Allow sending; if Android does not ask, allow SMS under Permissions in App info.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            OutlinedButton(
                onClick = { onTextsAction(TextsAction.ALLOW_SEND) },
                modifier = Modifier.heightIn(min = 48.dp),
            ) {
                Text("Allow sending")
            }
        }
        if (!texts.canSendFiles) {
            Text(
                text = listOfNotNull("Picture texts (PDFs) cannot be sent yet.", texts.fileSupportReason).joinToString(" "),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        if (summary.action != TextsAction.NONE || state.consent) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (summary.action != TextsAction.NONE && summary.actionLabel != null) {
                    OutlinedButton(
                        onClick = { onTextsAction(summary.action) },
                        enabled = !texts.running,
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 48.dp),
                    ) {
                        Text(summary.actionLabel)
                    }
                }
                if (state.consent) {
                    TextButton(
                        onClick = onTextsTurnOff,
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) {
                        Text("Turn off texts")
                    }
                }
            }
        }
    }
}

@Composable
private fun StatusBannerCard(summary: BannerSummary) {
    val (bg, fg) = toneColors(summary.tone)
    Surface(
        color = bg,
        shape = RoundedCornerShape(10.dp),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = summary.headline,
                    style = MaterialTheme.typography.titleMedium,
                    color = fg,
                    modifier = Modifier.weight(1f),
                )
                Spacer(modifier = Modifier.width(8.dp))
                StatusBadge(label = summary.badge, tone = summary.tone)
            }
            Text(
                text = summary.detail,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurface,
            )
        }
    }
}

@Composable
private fun InlineFeedbackBanner(text: String, tone: StatusTone) {
    val (bg, fg) = toneColors(tone)
    Surface(
        color = bg,
        shape = RoundedCornerShape(8.dp),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.bodySmall,
            color = fg,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
        )
    }
}

@Composable
private fun StatusBadge(label: String, tone: StatusTone) {
    val (bg, fg) = toneColors(tone)
    Surface(
        color = bg,
        shape = RoundedCornerShape(999.dp),
        border = BorderStroke(1.dp, fg.copy(alpha = 0.35f)),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            color = fg,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
        )
    }
}

@Composable
private fun SectionPanel(
    title: String,
    content: @Composable () -> Unit,
) {
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = title,
            style = MaterialTheme.typography.titleSmall,
            color = MaterialTheme.colorScheme.onSurface,
        )
        Surface(
            color = MaterialTheme.colorScheme.surfaceContainerLow,
            shape = RoundedCornerShape(10.dp),
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp)) {
                content()
            }
        }
    }
}

@Composable
private fun KeyValueRow(
    label: String,
    value: String,
    monospace: Boolean = false,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Text(
            text = value,
            style = if (monospace) {
                MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace)
            } else {
                MaterialTheme.typography.bodyMedium
            },
            color = MaterialTheme.colorScheme.onSurface,
        )
    }
}

@Composable
private fun toneColors(tone: StatusTone): Pair<Color, Color> {
    val status = LocalStatusColors.current
    return when (tone) {
        StatusTone.FRESH -> status.successContainer to status.successForeground
        StatusTone.ATTENTION -> status.attentionContainer to status.attentionForeground
        StatusTone.DANGER -> status.dangerContainer to status.dangerForeground
        StatusTone.NEUTRAL -> MaterialTheme.colorScheme.surfaceContainerLow to MaterialTheme.colorScheme.onSurfaceVariant
    }
}
