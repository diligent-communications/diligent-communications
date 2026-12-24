package com.diligentcommunications.phone.texts

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The order a content-triggered run ends in, as JobInfo.Builder#addTriggerContentUri documents
 * it: process the changes, then schedule the same job again in place of jobFinished to keep
 * watching. A recorder stands in for JobScheduler; the platform's own behaviour (stopping the
 * running job on schedule and carrying changes seen during the run to the next job) is not run
 * here.
 */
class TextChangeRunTest {
    private class Recorder : TextWatchControl {
        val events = mutableListOf<String>()
        override fun watch(replace: Boolean) {
            events += "watch(replace=$replace)"
        }

        override fun stopWatching() {
            events += "stopWatching"
        }
    }

    private fun run(state: TextCaptureState, canRead: Boolean = true): List<String> = runBlocking {
        val recorder = Recorder()
        TextChangeRun.run(
            sync = {
                recorder.events += "sync"
                state
            },
            canRead = { canRead },
            checkInAfterRefusal = { recorder.events += "checkIn" },
            watch = recorder,
            finish = { recorder.events += "finish" },
        )
        recorder.events
    }

    @Test
    fun theRunFinishesItsWorkBeforeSchedulingItsReplacementAndNeverAlsoFinishes() {
        val on = TextCaptureState(consent = true, lastRun = TextRunState.CAPTURING)
        assertEquals(listOf("sync", "watch(replace=true)"), run(on))
        // Held for the door: still watched, so changes carry over to the next run.
        assertEquals(
            listOf("sync", "watch(replace=true)"),
            run(on.copy(lastRun = TextRunState.HELD, lastRunResult = "door_off")),
        )
        assertEquals(
            listOf("sync", "checkIn", "watch(replace=true)"),
            run(on.copy(lastRun = TextRunState.SIGN_IN_REFUSED, lastRunResult = "not_signed_in")),
        )
    }

    @Test
    fun withCaptureOffOrUnreadableTheJobFinishesWithoutWatching() {
        assertEquals(listOf("sync", "finish"), run(TextCaptureState(consent = false)))
        assertEquals(listOf("sync", "finish"), run(TextCaptureState(consent = true), canRead = false))
        // A read Android refused ends the watch even while the grant still reads as held.
        assertEquals(
            listOf("sync", "finish"),
            run(TextCaptureState(consent = true, lastRun = TextRunState.NO_PERMISSION)),
        )
    }
}
