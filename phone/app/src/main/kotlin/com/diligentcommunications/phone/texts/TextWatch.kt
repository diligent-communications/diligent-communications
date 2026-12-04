package com.diligentcommunications.phone.texts

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.provider.Telephony
import com.diligentcommunications.phone.DiligentPhoneApplication
import com.diligentcommunications.phone.checkin.CheckInTrigger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

interface TextWatchControl {
    /** Arms the job that runs when the SMS store changes; [replace] re-arms it after a run. */
    fun watch(replace: Boolean = false)
    fun stopWatching()
}

/**
 * Runs text capture soon after the SMS store changes, received and sent alike, through a
 * JobScheduler content trigger on Telephony.Sms.CONTENT_URI. This needs no RECEIVE_SMS: a sent
 * text has no broadcast, and the store sees both directions. A content-trigger job runs once,
 * so it is armed again after each run. The 15-minute check-in job is the floor if it is missed.
 * https://developer.android.com/reference/android/app/job/JobInfo.TriggerContentUri
 */
class AndroidTextWatch(private val context: Context) : TextWatchControl {
    override fun watch(replace: Boolean) {
        val scheduler = context.getSystemService(JobScheduler::class.java) ?: return
        if (!replace && scheduler.getPendingJob(JOB_ID) != null) return
        val info = JobInfo.Builder(JOB_ID, ComponentName(context, TextChangeJobService::class.java))
            .addTriggerContentUri(
                JobInfo.TriggerContentUri(
                    Telephony.Sms.CONTENT_URI,
                    JobInfo.TriggerContentUri.FLAG_NOTIFY_FOR_DESCENDANTS,
                ),
            )
            .setTriggerContentUpdateDelay(UPDATE_DELAY_MS)
            .setTriggerContentMaxDelay(MAX_DELAY_MS)
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .build()
        try {
            scheduler.schedule(info)
        } catch (_: RuntimeException) {
            // The periodic check-in job still runs capture every 15 minutes.
        }
    }

    override fun stopWatching() {
        context.getSystemService(JobScheduler::class.java)?.cancel(JOB_ID)
    }

    companion object {
        const val JOB_ID = 4102
        const val UPDATE_DELAY_MS = 2_000L
        const val MAX_DELAY_MS = 10_000L
    }
}

class TextChangeJobService : JobService() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var activeJob: Job? = null

    override fun onStartJob(params: JobParameters): Boolean {
        val app = applicationContext as? DiligentPhoneApplication ?: return false
        activeJob?.cancel()
        activeJob = serviceScope.launch {
            val state = app.texts.sync()
            if (state.lastRun == TextRunState.SIGN_IN_REFUSED) {
                // The check-in records the refusal and raises the existing alert.
                app.coordinator.checkIn(CheckInTrigger.SCHEDULED)
            }
            jobFinished(params, false)
            if (state.consent && app.texts.canRead()) app.textWatch.watch(replace = true)
        }
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        activeJob?.cancel()
        activeJob = null
        // Stopped part-way: ask Android to run it again, so the change is not missed.
        return true
    }

    override fun onDestroy() {
        serviceScope.cancel()
        super.onDestroy()
    }
}
