// Synced from desktop/agent by build-agent.js --sync-android. Edit it there.
package com.beyondzero.onspot.desk;

import android.annotation.SuppressLint;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaCodec;
import android.media.MediaFormat;
import android.media.MediaRecorder;
import android.os.Build;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;

/**
 * The phone's sound, sent to the PC while an audio link is open (Android 10+).
 * Playback is captured from the system's "remote submix" output, so while the PC plays it the
 * phone's own speaker is quiet; closing the link gives the sound back to the phone.
 * Opus (MediaCodec) when the phone has an Opus encoder, otherwise raw 16-bit PCM.
 *
 * Audio link frames: 23 format (JSON), 20 codec config, 21 Opus packet, 22 PCM;
 * packets carry u64 pts (µs) before the data.
 */
@SuppressLint({"NewApi", "MissingPermission"})
final class AudioCapture {
    static final int FRAME_CONFIG = 20, FRAME_OPUS = 21, FRAME_PCM = 22, FRAME_FORMAT = 23;
    static final int RATE = 48000, CHANNELS = 2;
    private static final int CHUNK = 960 * CHANNELS * 2; // 20 ms of 16-bit stereo

    private final OutputStream out;
    private final boolean opus;
    private volatile boolean stopped;
    private AudioRecord record;
    private MediaCodec codec;

    AudioCapture(OutputStream out, boolean wantOpus) {
        this.out = out;
        this.opus = wantOpus && DisplayStream.hasEncoder(MediaFormat.MIMETYPE_AUDIO_OPUS);
    }

    void start() throws Exception {
        AudioFormat format = new AudioFormat.Builder()
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(RATE)
                .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
                .build();
        int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT);
        AudioRecord.Builder b = new AudioRecord.Builder()
                .setAudioSource(MediaRecorder.AudioSource.REMOTE_SUBMIX)
                .setAudioFormat(format)
                .setBufferSizeInBytes(Math.max(min, CHUNK * 8));
        if (Build.VERSION.SDK_INT >= 31) b.setContext(Sys.context());
        record = b.build();
        if (record.getState() != AudioRecord.STATE_INITIALIZED) throw new IllegalStateException("The phone refused to share its sound");
        if (opus) {
            codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS);
            MediaFormat f = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, RATE, CHANNELS);
            f.setInteger(MediaFormat.KEY_BIT_RATE, 128_000);
            codec.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            codec.start();
        }
        record.startRecording();
        byte[] json = ("{\"codec\":\"" + (opus ? "opus" : "pcm") + "\",\"rate\":" + RATE + ",\"channels\":" + CHANNELS + "}").getBytes();
        write(FRAME_FORMAT, -1, json, json.length);
        Thread t = new Thread(opus ? this::encodeLoop : this::pcmLoop, "audio");
        t.setDaemon(true);
        t.start();
        Log.i("audio capture started (" + (opus ? "opus" : "pcm") + ")");
    }

    private void pcmLoop() {
        byte[] buf = new byte[CHUNK];
        long pts = 0;
        while (!stopped) {
            int n = record.read(buf, 0, buf.length, AudioRecord.READ_NON_BLOCKING);
            if (n == 0) { try { Thread.sleep(5); } catch (InterruptedException e) { break; } continue; }
            if (n <= 0) { if (n < 0) break; continue; }
            if (!write(FRAME_PCM, pts, buf, n)) break;
            pts += n / (CHANNELS * 2) * 1_000_000L / RATE;
        }
        cleanup();
    }

    private void encodeLoop() {
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        byte[] buf = new byte[4096];
        long pts = 0;
        try {
            while (!stopped) {
                int in = codec.dequeueInputBuffer(20_000);
                if (in >= 0) {
                    ByteBuffer ib = codec.getInputBuffer(in);
                    ib.clear();
                    int n = record.read(ib, Math.min(ib.capacity(), CHUNK), AudioRecord.READ_NON_BLOCKING);
                    if (n == 0) { codec.queueInputBuffer(in, 0, 0, pts, 0); Thread.sleep(5); continue; }
                    if (n < 0) break;
                    codec.queueInputBuffer(in, 0, Math.max(0, n), pts, 0);
                    pts += Math.max(0, n) / (CHANNELS * 2) * 1_000_000L / RATE;
                }
                int idx;
                while ((idx = codec.dequeueOutputBuffer(info, 0)) >= 0) {
                    ByteBuffer ob = codec.getOutputBuffer(idx);
                    if (ob != null && info.size > 0) {
                        if (buf.length < info.size) buf = new byte[info.size];
                        ob.position(info.offset);
                        ob.get(buf, 0, info.size);
                        boolean config = (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0;
                        if (!write(config ? FRAME_CONFIG : FRAME_OPUS, info.presentationTimeUs, buf, info.size)) { stopped = true; }
                    }
                    codec.releaseOutputBuffer(idx, false);
                }
            }
        } catch (Exception e) {
            if (!stopped) Log.w("audio: " + e);
        }
        cleanup();
    }

    private boolean write(int kind, long pts, byte[] data, int len) {
        boolean packet = kind != FRAME_FORMAT;
        int payload = len + (packet ? 8 : 0);
        byte[] head = new byte[5 + (packet ? 8 : 0)];
        head[0] = (byte) kind;
        head[1] = (byte) (payload >>> 24); head[2] = (byte) (payload >>> 16); head[3] = (byte) (payload >>> 8); head[4] = (byte) payload;
        if (packet) for (int i = 0; i < 8; i++) head[5 + i] = (byte) (pts >>> (56 - 8 * i));
        try {
            synchronized (out) {
                out.write(head);
                out.write(data, 0, len);
                out.flush();
            }
            return true;
        } catch (IOException e) {
            return false;
        }
    }

    /** Ask the capture thread to finish; it frees the recorder and encoder itself (never from here). */
    void stop() {
        stopped = true;
    }

    /** Runs on the capture thread once its loop has ended. */
    private synchronized void cleanup() {
        stopped = true;
        if (record != null) { try { record.stop(); } catch (Exception ignored) { } record.release(); record = null; }
        if (codec != null) { try { codec.stop(); } catch (Exception ignored) { } codec.release(); codec = null; }
        try { out.close(); } catch (IOException ignored) { }
        Log.i("audio capture stopped");
    }
}
