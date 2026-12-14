package com.manjunathhari.dan

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Debug
import android.util.Log
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.KeywordSpotter
import com.k2fsa.sherpa.onnx.KeywordSpotterConfig
import com.k2fsa.sherpa.onnx.OnlineModelConfig
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig

/**
 * "Wake up Dan" while Dan is asleep (docs/voice-sleep.md).
 *
 * Runs only while the page says Dan is asleep and the user has the wake phrase on in Settings.
 * The page closes its own microphone first; this listens on the phone with sherpa-onnx's
 * keyword spotter (model and keywords.txt in assets/kws, app/android/wake/fetch.py) and, on the
 * phrase, tells the page `wake-phrase`. Nothing it hears is kept, logged or sent anywhere:
 * the audio goes from the microphone into the spotter and is dropped.
 *
 * One thread, 100 ms reads at 16 kHz. Its own CPU time is measured so Settings can show what it
 * costs on this phone.
 *
 * Generated into the Android project by app/android/patch.py.
 */
object DanWake {
    private const val TAG = "dan-wake"
    private const val RATE = 16000
    private val lock = Object()
    @Volatile private var thread: Thread? = null
    @Volatile private var running = false
    // Each start gets its own number, so a thread left over from an earlier start always stops.
    @Volatile private var gen = 0
    private var spotter: KeywordSpotter? = null
    @Volatile private var lastError: String? = null

    // Cost and use, since the app started.
    @Volatile private var cpuNs = 0L
    @Volatile private var audioMs = 0L
    @Volatile private var heard = 0

    /** Load the model once (about 5 MB); null with the reason kept when it cannot load. */
    private fun load(ctx: Context): KeywordSpotter? {
        spotter?.let { return it }
        return try {
            val config = KeywordSpotterConfig(
                featConfig = FeatureConfig(sampleRate = RATE, featureDim = 80),
                modelConfig = OnlineModelConfig(
                    transducer = OnlineTransducerModelConfig(
                        encoder = "kws/encoder.onnx",
                        decoder = "kws/decoder.onnx",
                        joiner = "kws/joiner.onnx",
                    ),
                    tokens = "kws/tokens.txt",
                    numThreads = 1,
                    provider = "cpu",
                ),
                keywordsFile = "kws/keywords.txt",
            )
            KeywordSpotter(ctx.assets, config).also { spotter = it }
        } catch (e: Throwable) {
            lastError = "model: $e"
            Log.w(TAG, "load: $e")
            null
        }
    }

    /** Start listening for the phrase. False (and the reason in stats) when it cannot. */
    @SuppressLint("MissingPermission")
    fun start(ctx: Context): Boolean = synchronized(lock) {
        if (running) return true
        if (ctx.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            lastError = "no microphone permission"
            return false
        }
        val kws = load(ctx.applicationContext) ?: return false
        val minBuf = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val record = try {
            AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE, AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT, maxOf(minBuf, RATE / 5 * 2))
        } catch (e: Throwable) {
            lastError = "microphone: $e"
            return false
        }
        if (record.state != AudioRecord.STATE_INITIALIZED) {
            record.release()
            lastError = "the microphone is busy"
            return false
        }
        running = true
        lastError = null
        val my = ++gen
        thread = Thread({ listen(kws, record, my) }, "dan-wake").also { it.start() }
        Log.i(TAG, "listening for the wake phrase")
        true
    }

    /** Stop and give the microphone back (waits for the thread, at most about one read). */
    fun stop() {
        val t = synchronized(lock) {
            if (!running) return
            running = false
            thread.also { thread = null }
        }
        try { t?.join(600) } catch (e: InterruptedException) { /* the page is waiting: go on */ }
        Log.i(TAG, "stopped listening for the wake phrase")
    }

    private fun listen(kws: KeywordSpotter, record: AudioRecord, my: Int) {
        fun live() = running && gen == my
        val stream = kws.createStream()
        val buf = ShortArray(RATE / 10)
        val samples = FloatArray(buf.size)
        var cpuMark = Debug.threadCpuTimeNanos()
        var reads = 0
        // The cost so far, added every 5 s and at the end, so Settings can show it while it runs.
        fun count() { val c = Debug.threadCpuTimeNanos(); cpuNs += c - cpuMark; cpuMark = c }
        try {
            record.startRecording()
            while (live()) {
                val n = record.read(buf, 0, buf.size)
                if (n <= 0) { if (n < 0) { lastError = "microphone read $n"; break }; continue }
                for (i in 0 until n) samples[i] = buf[i] / 32768f
                stream.acceptWaveform(if (n == buf.size) samples else samples.copyOf(n), RATE)
                audioMs += n * 1000L / RATE
                if (++reads % 50 == 0) count()
                while (live() && kws.isReady(stream)) {
                    kws.decode(stream)
                    if (kws.getResult(stream).keyword.isNotBlank()) {
                        kws.reset(stream)
                        heard++
                        Log.i(TAG, "wake phrase heard")
                        running = false          // the page opens its own microphone next
                        DanService.tellPage("wake-phrase")
                    }
                }
            }
        } catch (e: Throwable) {
            lastError = "listening: $e"
            Log.w(TAG, "listen: $e")
        } finally {
            try { record.stop() } catch (e: Throwable) { /* already stopped */ }
            record.release()
            stream.release()
            count()
            synchronized(lock) { if (gen == my) { thread = null; running = false } }
        }
    }

    /** For Settings: {on, heard, cpuPct (of one core, per second of audio), audioMin, error}. */
    fun stats(): String {
        val pct = if (audioMs > 0) cpuNs / 1e6 / audioMs * 100 else -1.0
        return org.json.JSONObject()
            .put("on", running)
            .put("heard", heard)
            .put("cpuPct", if (pct < 0) org.json.JSONObject.NULL else Math.round(pct * 10) / 10.0)
            .put("audioMin", Math.round(audioMs / 6000.0) / 10.0)
            .put("error", lastError ?: org.json.JSONObject.NULL)
            .toString()
    }
}
