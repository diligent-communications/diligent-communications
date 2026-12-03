package com.diligentcommunications.phone

import android.app.Application
import com.diligentcommunications.phone.checkin.AndroidCheckInScheduler
import com.diligentcommunications.phone.checkin.AndroidRefusalNotifier
import com.diligentcommunications.phone.checkin.CaptureCoordinator
import com.diligentcommunications.phone.health.AndroidDeviceHealthReader
import com.diligentcommunications.phone.storage.AndroidKeyStoreTokenCipher
import com.diligentcommunications.phone.storage.AppPrivateStore
import com.diligentcommunications.phone.wire.OkHttpCaptureTransport

class DiligentPhoneApplication : Application() {
    lateinit var coordinator: CaptureCoordinator
        private set

    override fun onCreate() {
        super.onCreate()
        val store = AppPrivateStore(
            directory = noBackupFilesDir,
            cipher = AndroidKeyStoreTokenCipher(),
        )
        coordinator = CaptureCoordinator(
            store = store,
            transport = OkHttpCaptureTransport(),
            healthReader = AndroidDeviceHealthReader(this),
            alertSink = AndroidRefusalNotifier(this),
            scheduler = AndroidCheckInScheduler(this),
            allowLoopbackHttp = false,
        )
    }
}
