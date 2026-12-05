package com.diligentcommunications.phone.checkin

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import com.diligentcommunications.phone.DiligentPhoneApplication
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

interface CheckInScheduleControl {
    fun ensureScheduled()
    fun cancelScheduled()
}

/**
 * Schedules the 15-minute periodic check-in floor through Android's JobScheduler.
 * Each run sends waiting texts first, then checks in. Does not set setPersisted(true), so
 * RECEIVE_BOOT_COMPLETED is not requested yet; boot/update re-registration belongs to P4.
 */
class AndroidCheckInScheduler(
    private val context: Context,
) : CheckInScheduleControl {

    override fun ensureScheduled() {
        val scheduler = context.getSystemService(JobScheduler::class.java) ?: return
        if (scheduler.getPendingJob(JOB_ID) != null) {
            return
        }
        val info = JobInfo.Builder(JOB_ID, ComponentName(context, CheckInJobService::class.java))
            .setPeriodic(INTERVAL_MS)
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .build()
        scheduler.schedule(info)
    }

    override fun cancelScheduled() {
        val scheduler = context.getSystemService(JobScheduler::class.java) ?: return
        scheduler.cancel(JOB_ID)
    }

    companion object {
        const val JOB_ID = 4101
        const val INTERVAL_MS = 15L * 60L * 1000L
    }
}

class CheckInJobService : JobService() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var activeJob: Job? = null

    override fun onStartJob(params: JobParameters): Boolean {
        val app = applicationContext as? DiligentPhoneApplication ?: return false
        activeJob?.cancel()
        activeJob = serviceScope.launch {
            // Texts first, so the check-in reports what is still waiting.
            val texts = app.texts.sync()
            if (texts.consent && app.texts.canRead()) app.textWatch.watch()
            val outcome = app.coordinator.checkIn(CheckInTrigger.SCHEDULED)
            val needsReschedule = outcome == CheckInRunOutcome.TRANSIENT_FAILURE
            jobFinished(params, needsReschedule)
        }
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        activeJob?.cancel()
        activeJob = null
        return true
    }

    override fun onDestroy() {
        serviceScope.cancel()
        super.onDestroy()
    }
}
