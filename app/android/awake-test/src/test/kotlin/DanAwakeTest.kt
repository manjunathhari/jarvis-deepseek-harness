package com.manjunathhari.dan

import com.manjunathhari.dan.DanAwake.Act
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DanAwakeTest {
    private val min = 60_000L

    private fun awake(keep: Boolean = true, voice: Boolean = false, speaking: Boolean = false, busy: Boolean = false, visible: Boolean = false, now: Long = 0, idle: Int = 30) =
        DanAwake().apply { report(now, keep, idle, voice, speaking, busy, visible) }

    @Test fun settingOffMeansNoServiceAtAll() {
        val p = awake(keep = false, voice = true, speaking = true).plan(0)
        assertFalse(p.service); assertFalse(p.wakeLock); assertFalse(p.mic)
    }

    @Test fun onScreenRunsServiceWithoutCpuLock() {
        val p = awake(visible = true).plan(0)
        assertTrue(p.service); assertFalse(p.wakeLock)
    }

    @Test fun screenOffHoldsLockUntilIdleThenRests() {
        val a = awake(visible = true, now = 0)
        a.report(1_000, true, 30, false, false, false, false)   // screen goes off
        assertTrue(a.plan(10 * min).wakeLock)
        assertTrue(a.plan(30 * min).wakeLock)
        val rest = a.plan(31 * min + 1_000)
        assertTrue(rest.service); assertFalse(rest.wakeLock); assertTrue(rest.resting)
        assertEquals("Resting. Open Dan to wake him", rest.text)
    }

    @Test fun speakingOrBusyNeverRests() {
        val a = awake(speaking = true, now = 0)
        assertTrue(a.plan(5 * 60 * min).wakeLock)
        a.report(0, true, 30, false, false, true, false)
        assertTrue(a.plan(5 * 60 * min).wakeLock)
    }

    @Test fun idleSettingIsUsed() {
        val a = awake(now = 0, idle = 10)
        assertTrue(a.plan(9 * min).wakeLock)
        assertFalse(a.plan(11 * min).wakeLock)
    }

    @Test fun touchRestartsTheIdleClock() {
        val a = awake(now = 0)
        a.touch(25 * min)
        assertTrue(a.plan(50 * min).wakeLock)
        assertFalse(a.plan(56 * min).wakeLock)
    }

    @Test fun micOnlyWithVoiceOnAndNotResting() {
        assertFalse(awake(voice = false).plan(0).mic)
        val a = awake(voice = true, now = 0)
        val p = a.plan(0)
        assertTrue(p.mic); assertTrue(p.text.contains("🎙"))
        assertFalse(a.plan(31 * min).mic)
    }

    @Test fun disconnectEndsServiceUntilOpenedAgain() {
        val a = awake(voice = true, speaking = true)
        a.disconnect()
        assertFalse(a.plan(0).service)
        a.report(1, true, 30, false, false, false, false)       // still hidden: stays off
        assertFalse(a.plan(1).service)
        a.report(2, true, 30, false, false, false, true)        // opened
        assertTrue(a.plan(2).service)
    }

    @Test fun callPausesThenResumes() {
        val a = awake(speaking = true)
        assertEquals(Act.NONE, a.focusRequested(0, granted = true, delayed = false))
        assertEquals(Act.PAUSE, a.focusLost(1_000, transient = true, canDuck = false))
        assertEquals("Paused for your call", a.plan(1_000).text)
        assertEquals(Act.NONE, a.tick(60_000))
        assertEquals(Act.RESUME, a.focusGained(90_000))
    }

    @Test fun longCallStopsSpeech() {
        val a = awake(speaking = true)
        a.focusRequested(0, true, false)
        a.focusLost(0, transient = true, canDuck = false)
        assertEquals(Act.STOP, a.tick(2 * min + 1))
        assertEquals(DanAwake.Focus.NONE, a.focus)
    }

    @Test fun callEndingAfterLimitStops() {
        val a = awake(speaking = true)
        a.focusRequested(0, true, false)
        a.focusLost(0, transient = true, canDuck = false)
        assertEquals(Act.STOP, a.focusGained(3 * min))
    }

    @Test fun startingDuringACallWaits() {
        val a = awake(speaking = true)
        assertEquals(Act.PAUSE, a.focusRequested(0, granted = false, delayed = true))
        assertEquals(Act.RESUME, a.focusGained(30_000))
    }

    @Test fun shortSoundDucks() {
        val a = awake(speaking = true)
        a.focusRequested(0, true, false)
        assertEquals(Act.DUCK, a.focusLost(0, transient = true, canDuck = true))
        assertEquals(Act.UNDUCK, a.focusGained(2_000))
    }

    @Test fun anotherAppForGoodStops() {
        val a = awake(speaking = true)
        a.focusRequested(0, true, false)
        assertEquals(Act.STOP, a.focusLost(0, transient = false, canDuck = false))
    }

    @Test fun pausedStaysPausedWhileStillSpeaking() {
        val a = awake(speaking = true)
        a.focusRequested(0, true, false)
        a.focusLost(0, true, false)
        a.report(5_000, true, 30, false, true, false, false)
        assertEquals(DanAwake.Focus.PAUSED, a.focus)
        a.report(6_000, true, 30, false, false, false, false)   // speech over: focus let go
        assertEquals(DanAwake.Focus.PAUSED, a.focus)              // ...but a pending pause still ends via tick/gain
    }
}
