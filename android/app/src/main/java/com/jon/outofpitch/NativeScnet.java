package com.jon.outofpitch;

import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtSession;

import java.io.File;
import java.io.IOException;
import java.nio.FloatBuffer;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Roadmap #2 slice 3: whole-job native SCNet / SCNet-large (int8 ONNX).
 * Exact mirror of src/engines/scnet.ts (demix() pipeline): whole-input
 * mean/std normalization (mean not added back), 11 s segments every
 * stepFraction of a segment, linear fade over a tenth of the segment
 * (no fade at the ends), long inputs reflected out by (segment-step)
 * per side, past-end segment reflected when >half is input else zero.
 * Per segment: zero-pad right 1,300 -> 486,400, STFT n_fft 4096 hop
 * 1024 no window scaled 1/sqrt(4096), centered reflect -> 476 frames;
 * graph [1,4,2049,476] -> [1,16,2049,476] (drums,bass,other,vocals;
 * each L re, L im, R re, R im); iSTFT divides out the frame-count
 * envelope. Pack/unpack frames run on a small pool (same thread cap
 * as XNNPACK; phases sequential so pools never contend).
 */
final class NativeScnet {
    private static final int SEGMENT = 485100; // 11 s @ 44.1 kHz
    private static final int FRAMES = 476;
    private static final int BINS = 2049;
    private static final int N_FFT = 4096;
    private static final int HOP = 1024;
    private static final int PADDED = 486400;
    private static final double SCALE = 1.0 / Math.sqrt(N_FFT);
    private static final String[] STEMS = {"drums", "bass", "other", "vocals"};

    NativeSpleeter.Result separate(File inputWav, File modelFile, File outDir,
                                   int threads, double stepFraction,
                                   AtomicBoolean cancelled,
                                   NativeSpleeter.Progress progress) throws Exception {
        float[] pcm = NativeSpleeter.readWav16(inputWav);
        int frames = pcm.length / 2;
        if (frames == 0) throw new IOException("No audio to separate.");
        double fraction = stepFraction > 0 ? stepFraction : 0.25;
        int step = Math.max(1, (int) Math.round(SEGMENT * fraction));

        double mean = 0;
        for (int i = 0; i < frames; i++) mean += (pcm[i * 2] + pcm[i * 2 + 1]) / 2.0;
        mean /= frames;
        double variance = 0;
        for (int i = 0; i < frames; i++) {
            double mono = (pcm[i * 2] + pcm[i * 2 + 1]) / 2.0;
            variance += (mono - mean) * (mono - mean);
        }
        double std = Math.sqrt(variance / frames);
        if (std == 0) std = 1;
        float[] normalized = new float[pcm.length];
        for (int i = 0; i < pcm.length; i++) {
            normalized[i] = (float) ((pcm[i] - mean) / std);
        }

        int pad = frames > 2 * (SEGMENT - step) ? SEGMENT - step : 0;
        boolean reflectPastEnd = frames > SEGMENT / 2;
        List<Integer> starts = new ArrayList<>();
        for (int start = -pad; ; start += step) {
            starts.add(start);
            if (start + SEGMENT >= frames + pad) break;
        }

        pcm = null; // normalized copy is the only full-song float left
        // v0.7.39: Int16 accumulators, std applied at accumulate time.
        short[][] outputs = new short[STEMS.length][frames * 2];
        short[] weight = new short[frames];
        int fade = SEGMENT / 10;

        OrtEnvironment env = OrtEnvironment.getEnvironment();
        NativeSpleeter.Result result = new NativeSpleeter.Result();
        List<Long> segmentMs = new ArrayList<>();
        ExecutorService pool = Executors.newFixedThreadPool(Math.max(1, threads));
        OrtSession session = null;
        try {
            session = createSession(env, modelFile, threads, result);
            for (int segIdx = 0; segIdx < starts.size(); segIdx++) {
                if (cancelled.get()) throw new IOException("Separation cancelled.");
                long t0 = System.nanoTime();
                int start = starts.get(segIdx);
                float[] segment = new float[SEGMENT * 2];
                for (int i = 0; i < SEGMENT; i++) {
                    int frame = start + i;
                    for (int ch = 0; ch < 2; ch++) {
                        segment[i * 2 + ch] = sampleAt(normalized, frames, frame, ch,
                                pad > 0 || reflectPastEnd);
                    }
                }
                float[][] stems = separateSegment(env, session, pool, segment);
                boolean first = segIdx == 0;
                boolean last = segIdx == starts.size() - 1;
                for (int i = 0; i < SEGMENT; i++) {
                    int pos = start + i;
                    if (pos < 0 || pos >= frames) continue;
                    double w = 1;
                    if (!first && i < fade) w = Math.min(w, (double) i / (fade - 1));
                    if (!last && i >= SEGMENT - fade) {
                        w = Math.min(w, (double) (SEGMENT - 1 - i) / (fade - 1));
                    }
                    NativeSpleeter.accumulateWeight(weight, pos, w);
                    for (int s = 0; s < STEMS.length; s++) {
                        NativeSpleeter.accumulate16(outputs[s], pos * 2,
                                stems[s][i * 2] * (float) std * (float) w);
                        NativeSpleeter.accumulate16(outputs[s], pos * 2 + 1,
                                stems[s][i * 2 + 1] * (float) std * (float) w);
                    }
                }
                segmentMs.add((System.nanoTime() - t0) / 1_000_000);
                progress.onProgress(
                        Math.min(1.0, (double) (segIdx + 1) / starts.size()),
                        segIdx + 1, starts.size());
            }
        } finally {
            pool.shutdownNow();
            if (session != null) {
                try { session.close(); } catch (Exception ignored) { }
            }
        }
        if (!outDir.exists() && !outDir.mkdirs()) throw new IOException("Cannot create " + outDir);
        for (int s = 0; s < STEMS.length; s++) {
            File out = new File(outDir, STEMS[s] + ".wav");
            NativeSpleeter.writeAccumulatorWav16(out, outputs[s], weight, 44100);
            result.stemFiles.add(out);
            result.stemNames.add(STEMS[s]);
        }
        Collections.sort(segmentMs);
        result.segmentMsMedian = segmentMs.isEmpty() ? 0
                : segmentMs.get(segmentMs.size() / 2);
        return result;
    }

    private static float sampleAt(float[] normalized, int frames, int frame,
                                  int ch, boolean reflect) {
        if (frame >= 0 && frame < frames) return normalized[frame * 2 + ch];
        if (reflect) return normalized[reflectIndex(frame, frames) * 2 + ch];
        return 0;
    }

    /** Reflect index into [0,length) without repeating endpoint (torch). */
    static int reflectIndex(int index, int length) {
        if (length <= 1) return 0;
        int period = 2 * (length - 1);
        int i = ((index % period) + period) % period;
        return i >= length ? period - i : i;
    }

    private static float clamp(float v) {
        return Math.max(-1f, Math.min(1f, v));
    }

    private OrtSession createSession(OrtEnvironment env, File model, int threads,
                                     NativeSpleeter.Result result) throws Exception {
        try {
            OrtSession.SessionOptions opts = new OrtSession.SessionOptions();
            opts.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT);
            NativeSpleeter.leanMemory(opts);
            opts.setIntraOpNumThreads(1);
            opts.addXnnpack(Collections.singletonMap(
                    "intra_op_num_threads", String.valueOf(threads)));
            OrtSession session = env.createSession(model.getAbsolutePath(), opts);
            result.provider = "xnnpack";
            return session;
        } catch (Exception xnnpackFailed) {
            OrtSession.SessionOptions opts = new OrtSession.SessionOptions();
            opts.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT);
            NativeSpleeter.leanMemory(opts);
            opts.setIntraOpNumThreads(threads);
            OrtSession session = env.createSession(model.getAbsolutePath(), opts);
            result.provider = "cpu (xnnpack failed: " + xnnpackFailed.getMessage() + ")";
            return session;
        }
    }

    /** One segment: returns [stem][interleaved pcm, SEGMENT frames]. */
    private float[][] separateSegment(OrtEnvironment env, OrtSession session,
                                      ExecutorService pool, float[] segment)
            throws Exception {
        final float[] input = new float[4 * BINS * FRAMES];
        NativeMdx.runFrames(pool, 2 * FRAMES, task -> {
            int ch = task / FRAMES;
            int frame = task % FRAMES;
            double[] re = new double[N_FFT];
            double[] im = new double[N_FFT];
            int start = frame * HOP - N_FFT / 2; // centered
            for (int i = 0; i < N_FFT; i++) {
                int idx = reflectIndex(start + i, PADDED);
                re[i] = (idx < SEGMENT ? segment[idx * 2 + ch] : 0) * SCALE;
            }
            NativeSpleeter.fft(re, im, false);
            int reBase = (ch * 2) * BINS * FRAMES;
            int imBase = (ch * 2 + 1) * BINS * FRAMES;
            for (int bin = 0; bin < BINS; bin++) {
                input[reBase + bin * FRAMES + frame] = (float) re[bin];
                input[imBase + bin * FRAMES + frame] = (float) im[bin];
            }
        });
        float[] output;
        long[] dims = {1, 4, BINS, FRAMES};
        String inputName = session.getInputNames().iterator().next();
        try (OnnxTensor tensor = OnnxTensor.createTensor(
                env, FloatBuffer.wrap(input), dims);
             OrtSession.Result out = session.run(
                     Collections.singletonMap(inputName, tensor))) {
            FloatBuffer buf = ((OnnxTensor) out.get(0)).getFloatBuffer();
            output = new float[buf.remaining()];
            buf.get(output);
        }
        if (output.length < 16 * BINS * FRAMES) {
            throw new IOException("SCNet model returned unexpected output size ("
                    + output.length + ").");
        }
        float[][] result = new float[STEMS.length][SEGMENT * 2];
        double[] acc = new double[PADDED + N_FFT];
        double[] envelope = new double[PADDED + N_FFT];
        float[][] framePcm = new float[FRAMES][N_FFT];
        for (int s = 0; s < STEMS.length; s++) {
            for (int ch = 0; ch < 2; ch++) {
                final int stem = s;
                final int channel = ch;
                NativeMdx.runFrames(pool, FRAMES, frame -> {
                    double[] re = new double[N_FFT];
                    double[] im = new double[N_FFT];
                    int reBase = (stem * 4 + channel * 2) * BINS * FRAMES;
                    int imBase = (stem * 4 + channel * 2 + 1) * BINS * FRAMES;
                    for (int bin = 0; bin < BINS; bin++) {
                        re[bin] = output[reBase + bin * FRAMES + frame];
                        im[bin] = output[imBase + bin * FRAMES + frame];
                    }
                    for (int bin = 1; bin < N_FFT / 2; bin++) {
                        re[N_FFT - bin] = re[bin];
                        im[N_FFT - bin] = -im[bin];
                    }
                    NativeSpleeter.fft(re, im, true); // includes 1/N_FFT
                    float[] dst = framePcm[frame];
                    for (int i = 0; i < N_FFT; i++) dst[i] = (float) (re[i] / SCALE);
                });
                java.util.Arrays.fill(acc, 0);
                java.util.Arrays.fill(envelope, 0);
                for (int frame = 0; frame < FRAMES; frame++) {
                    int base = frame * HOP;
                    float[] src = framePcm[frame];
                    for (int i = 0; i < N_FFT; i++) {
                        acc[base + i] += src[i];
                        envelope[base + i] += 1;
                    }
                }
                for (int i = 0; i < SEGMENT; i++) {
                    int idx = i + N_FFT / 2; // undo centering
                    result[s][i * 2 + ch] = envelope[idx] > 0
                            ? (float) (acc[idx] / envelope[idx]) : 0;
                }
            }
        }
        return result;
    }
}
