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
 * text has no broadcast, and the store sees both directions. A content-trigger job runs once.
 * JobInfo.Builder#addTriggerContentUri documents how to keep watching: after the changes are
 * processed, schedule the same job ID again in place of calling jobFinished. While a job runs,
 * the system keeps watching and carries the changes it sees over to the job scheduled next, so
 * a text that changes during a run starts the next run. The 15-minute check-in job is the floor.
 * https://developer.android.com/reference/android/app/job/JobInfo.Builder#addTriggerContentUri(android.app.job.JobInfo.TriggerContentUri)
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

/**
 * Whether to watch the SMS store after a run: capture is on, Android grants SMS access, and the
 * run was not refused a read.
 */
internal fun keepsWatching(state: TextCaptureState, canRead: Boolean): Boolean =
    state.consent && canRead && state.lastRun != TextRunState.NO_PERMISSION

/**
 * The end of one content-triggered run, in the order JobInfo.Builder#addTriggerContentUri
 * documents: process the changes first, then either schedule the job again in place of
 * jobFinished (to keep watching) or call jobFinished (to stop).
 */
internal object TextChangeRun {
    suspend fun run(
        sync: suspend () -> TextCaptureState,
        canRead: () -> Boolean,
        checkInAfterRefusal: suspend () -> Unit,
        watch: TextWatchControl,
        finish: () -> Unit,
    ) {
        val state = sync()
        if (state.lastRun == TextRunState.SIGN_IN_REFUSED) {
            // The check-in records the refusal and raises the existing alert.
            checkInAfterRefusal()
        }
        if (keepsWatching(state, canRead())) {
            watch.watch(replace = true)
        } else {
            finish()
        }
    }
}

class TextChangeJobService : JobService() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var activeJob: Job? = null

    /** Set just before this job schedules its own replacement, which stops it. */
    @Volatile
    private var replacing = false

    override fun onStartJob(params: JobParameters): Boolean {
        val app = applicationContext as? DiligentPhoneApplication ?: return false
        activeJob?.cancel()
        replacing = false
        activeJob = serviceScope.launch {
            TextChangeRun.run(
                sync = { app.texts.sync() },
                canRead = { app.texts.canRead() },
                checkInAfterRefusal = { app.coordinator.checkIn(CheckInTrigger.SCHEDULED) },
                watch = object : TextWatchControl {
                    override fun watch(replace: Boolean) {
                        replacing = true
                        app.textWatch.watch(replace)
                    }

                    override fun stopWatching() = app.textWatch.stopWatching()
                },
                finish = { jobFinished(params, false) },
            )
        }
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        activeJob?.cancel()
        activeJob = null
        // Stopped by its own replacement: nothing to retry. Otherwise stopped part-way: ask
        // Android to run it again, so the change is not missed.
        return !replacing
    }

    override fun onDestroy() {
        serviceScope.cancel()
        super.onDestroy()
    }
}
