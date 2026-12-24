package com.diligentcommunications.phone

import android.app.Application
import com.diligentcommunications.phone.checkin.AndroidCheckInScheduler
import com.diligentcommunications.phone.checkin.AndroidRefusalNotifier
import com.diligentcommunications.phone.checkin.CaptureCoordinator
import com.diligentcommunications.phone.health.AndroidDeviceHealthReader
import com.diligentcommunications.phone.storage.AndroidKeyStoreTokenCipher
import com.diligentcommunications.phone.storage.AppPrivateStore
import com.diligentcommunications.phone.texts.AndroidOutboundRadio
import com.diligentcommunications.phone.texts.AndroidSmsSource
import com.diligentcommunications.phone.texts.AndroidTextWatch
import com.diligentcommunications.phone.texts.OutboundEngine
import com.diligentcommunications.phone.texts.OutboundJournal
import com.diligentcommunications.phone.texts.TextCaptureEngine
import com.diligentcommunications.phone.texts.TextCaptureStore
import com.diligentcommunications.phone.texts.TextWatchControl
import com.diligentcommunications.phone.wire.OkHttpCaptureTransport
import com.diligentcommunications.phone.wire.OkHttpOutboundTransport

class DiligentPhoneApplication : Application() {
    lateinit var coordinator: CaptureCoordinator
        private set

    lateinit var texts: TextCaptureEngine
        private set

    lateinit var outbound: OutboundEngine
        private set

    lateinit var textWatch: TextWatchControl
        private set

    override fun onCreate() {
        super.onCreate()
        val store = AppPrivateStore(
            directory = noBackupFilesDir,
            cipher = AndroidKeyStoreTokenCipher(),
        )
        val transport = OkHttpCaptureTransport()
        textWatch = AndroidTextWatch(this)
        texts = TextCaptureEngine(
            pairingStore = store,
            store = TextCaptureStore(noBackupFilesDir),
            source = AndroidSmsSource(this),
            transport = transport,
        )
        outbound = OutboundEngine(
            pairingStore = store,
            journal = OutboundJournal(noBackupFilesDir),
            transport = OkHttpOutboundTransport(),
            radio = AndroidOutboundRadio(this),
        )
        coordinator = CaptureCoordinator(
            store = store,
            transport = transport,
            healthReader = AndroidDeviceHealthReader(this),
            alertSink = AndroidRefusalNotifier(this),
            scheduler = AndroidCheckInScheduler(this),
            allowLoopbackHttp = false,
            textReport = { texts.reportFields() },
            onPairingRemoved = {
                textWatch.stopWatching()
                texts.forget()
                outbound.forget()
            },
            // A check-in saying the Texts door is on releases capture held for want of it, with
            // the same bookmarks.
            onNoted = { pairing ->
                if (texts.resumesAfter(pairing)) texts.launchSync()
            },
        )
        if (texts.state.value.consent && texts.canRead()) textWatch.watch()
    }
}
