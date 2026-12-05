package com.diligentcommunications.phone.health

import android.Manifest
import android.app.ActivityManager
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.PowerManager
import androidx.core.app.NotificationManagerCompat
import com.diligentcommunications.phone.BuildConfig
import com.diligentcommunications.phone.wire.BatterySetting
import com.diligentcommunications.phone.wire.StandbyBucket

/**
 * Local device health observed on the phone. It reads whether READ_SMS is granted; it never
 * requests call log, contacts, microphone, or usage-stats permissions.
 */
data class DeviceHealthSnapshot(
    val appVersion: String,
    val smsPermission: Boolean = false,
    val callLogPermission: Boolean = false,
    val notificationsAllowed: Boolean = true,
    val battery: BatterySetting = BatterySetting.OPTIMIZED,
    val standby: StandbyBucket = StandbyBucket.ACTIVE,
    val backgroundRestricted: Boolean = false,
)

interface DeviceHealthReader {
    fun read(): DeviceHealthSnapshot
}

class AndroidDeviceHealthReader(
    private val context: Context,
    private val appVersion: String = BuildConfig.VERSION_NAME,
) : DeviceHealthReader {

    override fun read(): DeviceHealthSnapshot {
        val powerManager = context.getSystemService(PowerManager::class.java)
        val activityManager = context.getSystemService(ActivityManager::class.java)
        val usageStatsManager = context.getSystemService(UsageStatsManager::class.java)

        val ignoringOptimizations = powerManager?.isIgnoringBatteryOptimizations(context.packageName) == true
        val backgroundRestricted = activityManager?.isBackgroundRestricted == true
        val battery = when {
            ignoringOptimizations -> BatterySetting.UNRESTRICTED
            backgroundRestricted -> BatterySetting.RESTRICTED
            else -> BatterySetting.OPTIMIZED
        }

        val standby = mapStandbyBucket(usageStatsManager?.appStandbyBucket)
        val notificationsAllowed = NotificationManagerCompat.from(context).areNotificationsEnabled()

        return DeviceHealthSnapshot(
            appVersion = appVersion,
            // Whether Android grants READ_SMS now. Call log is not requested before Calls.
            smsPermission = context.checkSelfPermission(Manifest.permission.READ_SMS) ==
                PackageManager.PERMISSION_GRANTED,
            callLogPermission = false,
            notificationsAllowed = notificationsAllowed,
            battery = battery,
            standby = standby,
            backgroundRestricted = backgroundRestricted,
        )
    }

    companion object {
        // Values from android.app.usage.UsageStatsManager public constants (API 28+).
        private const val BUCKET_EXEMPTED = 5
        private const val BUCKET_ACTIVE = 10
        private const val BUCKET_WORKING_SET = 20
        private const val BUCKET_FREQUENT = 30
        private const val BUCKET_RARE = 40
        private const val BUCKET_RESTRICTED = 45
        private const val BUCKET_NEVER = 50

        fun mapStandbyBucket(bucket: Int?): StandbyBucket = when (bucket) {
            BUCKET_EXEMPTED -> StandbyBucket.EXEMPTED
            BUCKET_ACTIVE -> StandbyBucket.ACTIVE
            BUCKET_WORKING_SET -> StandbyBucket.WORKING_SET
            BUCKET_FREQUENT -> StandbyBucket.FREQUENT
            BUCKET_RARE -> StandbyBucket.RARE
            BUCKET_RESTRICTED -> StandbyBucket.RESTRICTED
            BUCKET_NEVER -> StandbyBucket.NEVER
            else -> StandbyBucket.ACTIVE
        }
    }
}
