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
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Roadmap #2 slice 2: whole-job native MDX-Net. Parameterised mirror
 * of src/engines/mdx.ts (+ companion/mdx_separate.py): hop 1024,
 * segment dimT*hop, periodic Hann, no centering, complex-spectrogram
 * input [1,4,dimF,dimT] (ch re/im), primary = output x compensate,
 * residual = mix - primary (bins above dimF stay in the residual),
 * 1 s crossfade overlap scaled by overlapFraction. Models: Voc_FT_4x
 * (7680/2048/512), Voc_FT + Kim_Vocal_2 (7680/3072/256), Inst_HQ_3
 * (6144/3072/256, accompaniment primary), KARA_2 (5120/2048/256,
 * backing primary / lead residual). Params arrive from the JS
 * catalog descriptors (mdxParamsFor), never hardcoded per model here.
 *
 * DSP frames run on a small pool (same thread cap as XNNPACK, phases
 * are sequential so pools never contend): Bluestein-free mixed-radix
 * FFT (NativeFft) is the main cost the web engine pays in JS.
 */
final class NativeMdx {
    private static final int HOP = 1024;
    private static final int OVERLAP = 44100;

    static final class Params {
        int nFft;
        int dimF;
        int dimT;
        double compensate;
        String primaryStem;
        String residualStem;
    }

    private final Params params;
    private final NativeFft fft;
    private final double[] window;
    private final double[] envelope; // per segment-sample WOLA envelope

    NativeMdx(Params params) {
        this.params = params;
        this.fft = new NativeFft(params.nFft);
        this.window = new double[params.nFft];
        for (int i = 0; i < params.nFft; i++) {
            window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / params.nFft);
        }
        int segmentSamples = params.dimT * HOP;
        envelope = new double[segmentSamples];
        for (int frame = 0; frame < params.dimT; frame++) {
            int base = frame * HOP;
            for (int i = 0; i < params.nFft && base + i < segmentSamples; i++) {
                envelope[base + i] += window[i] * window[i];
            }
        }
    }

    NativeSpleeter.Result separate(File inputWav, File modelFile, File outDir,
                                   int threads, double overlapFraction,
                                   AtomicBoolean cancelled,
                                   NativeSpleeter.Progress progress) throws Exception {
        // v0.7.39 OOM: song as shorts, ONE Int16 primary accumulator
        // (residual = mix - primary, exact by iSTFT linearity), short
        // weights. Was float pcm+2 float outputs+float weight
        // (~287 MB for 3:53) beside ORT activations.
        short[] pcm = NativeSpleeter.readWav16Shorts(inputWav);
        int frames = pcm.length / 2;
        if (frames == 0) throw new IOException("No audio to separate.");
        int segmentSamples = params.dimT * HOP;
        short[] primary = new short[pcm.length];
        short[] weight = new short[frames];
        int overlap = (int) Math.floor(OVERLAP * overlapFraction);
        int step = Math.max(44100, segmentSamples - overlap);
        int segmentCount = frames <= segmentSamples ? 1
                : 1 + (int) Math.ceil((double) (frames - segmentSamples) / step);

        OrtEnvironment env = OrtEnvironment.getEnvironment();
        NativeSpleeter.Result result = new NativeSpleeter.Result();
        List<Long> segmentMs = new ArrayList<>();
        ExecutorService pool = Executors.newFixedThreadPool(Math.max(1, threads));
        OrtSession session = null;
        try {
            session = createSession(env, modelFile, threads, result);
            int segmentIndex = 0;
            for (int start = 0; start < frames; start += step) {
                if (cancelled.get()) throw new IOException("Separation cancelled.");
                long t0 = System.nanoTime();
                int end = Math.min(frames, start + segmentSamples);
                float[] stem = separateSegment(env, session, pool, pcm, start, end, cancelled);
                for (int i = 0; i < end - start; i++) {
                    double w = 1;
                    if (start > 0 && i < overlap) w = Math.min(w, (double) i / overlap);
                    if (end < frames && i >= end - start - overlap) {
                        w = Math.min(w, (double) (end - start - i) / overlap);
                    }
                    NativeSpleeter.accumulateWeight(weight, start + i, w);
                    NativeSpleeter.accumulate16(primary, (start + i) * 2,
                            stem[i * 2] * (float) w);
                    NativeSpleeter.accumulate16(primary, (start + i) * 2 + 1,
                            stem[i * 2 + 1] * (float) w);
                }
                segmentMs.add((System.nanoTime() - t0) / 1_000_000);
                segmentIndex++;
                progress.onProgress(Math.min(1.0, (double) segmentIndex / segmentCount),
                        segmentIndex, segmentCount);
                if (end >= frames) break;
            }
        } finally {
            pool.shutdownNow();
            if (session != null) {
                try { session.close(); } catch (Exception ignored) { }
            }
        }
        if (!outDir.exists() && !outDir.mkdirs()) throw new IOException("Cannot create " + outDir);
        // Residual first when it is the headline stem (mdx.ts order).
        // Residual = mix - primary per sample (streamed, no buffer).
        String[] names = {params.primaryStem, params.residualStem};
        int[] order = "accompaniment".equals(params.residualStem)
                ? new int[]{0, 1} : new int[]{1, 0};
        for (int s : order) {
            File out = new File(outDir, names[s] + ".wav");
            if (s == 0) {
                NativeSpleeter.writeAccumulatorWav16(out, primary, weight, 44100);
            } else {
                try (java.io.FileOutputStream fos = new java.io.FileOutputStream(out)) {
                    fos.write(NativeSpleeter.wavHeader(pcm.length * 2, 44100));
                    float[] chunk = new float[1 << 18];
                    int filled = 0;
                    for (int i = 0; i < frames; i++) {
                        float w = NativeSpleeter.weightAt(weight, i);
                        for (int ch = 0; ch < 2; ch++) {
                            float pri = w > 1e-6f
                                    ? (primary[i * 2 + ch] / 32767f) / w : 0f;
                            chunk[filled++] = pcm[i * 2 + ch] / 32768f - pri;
                            if (filled == chunk.length) {
                                NativeSpleeter.writeFloatChunk(fos, chunk, filled);
                                filled = 0;
                            }
                        }
                    }
                    if (filled > 0) NativeSpleeter.writeFloatChunk(fos, chunk, filled);
                }
            }
            result.stemFiles.add(out);
            result.stemNames.add(names[s]);
        }
        Collections.sort(segmentMs);
        result.segmentMsMedian = segmentMs.isEmpty() ? 0
                : segmentMs.get(segmentMs.size() / 2);
        return result;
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

    /** One segment: primary stem interleaved pcm. Residual is
     *  mix - primary at write time, so mix specs are not retained
     *  (was float[2][dimT][bins*2] ~16 MB) and only one iSTFT pass
     *  runs (half the DSP). Output tensor is read in place. */
    private float[] separateSegment(OrtEnvironment env, OrtSession session,
                                      ExecutorService pool, short[] pcm,
                                      int start, int end,
                                      AtomicBoolean cancelled) throws Exception {
        final int nFft = params.nFft;
        final int dimF = params.dimF;
        final int dimT = params.dimT;
        final int segFrames = end - start;
        final float[] input = new float[4 * dimF * dimT];
        runFrames(pool, 2 * dimT, task -> {
            if (cancelled.get()) throw new IOException("Separation cancelled.");
            int ch = task / dimT;
            int frame = task % dimT;
            double[] re = new double[nFft];
            double[] im = new double[nFft];
            double[] tmpRe = new double[nFft];
            double[] tmpIm = new double[nFft];
            int base = frame * HOP;
            for (int i = 0; i < nFft; i++) {
                int idx = base + i;
                if (idx < segFrames) {
                    re[i] = (pcm[(start + idx) * 2 + ch] / 32768.0) * window[i];
                }
            }
            fft.transform(re, im, false, tmpRe, tmpIm);
            for (int bin = 0; bin < dimF; bin++) {
                input[((ch * 2) * dimF + bin) * dimT + frame] = (float) re[bin];
                input[((ch * 2 + 1) * dimF + bin) * dimT + frame] = (float) im[bin];
            }
        });
        if (cancelled.get()) throw new IOException("Separation cancelled.");
        float[] result = new float[segFrames * 2];
        double[] acc = new double[dimT * HOP];
        final float[][] framePcm = new float[dimT][nFft];
        long[] dims = {1, 4, dimF, dimT};
        String inputName = session.getInputNames().iterator().next();
        try (OnnxTensor tensor = OnnxTensor.createTensor(
                env, FloatBuffer.wrap(input), dims);
             OrtSession.Result out = session.run(
                     Collections.singletonMap(inputName, tensor))) {
            final FloatBuffer output = ((OnnxTensor) out.get(0)).getFloatBuffer();
            if (output.remaining() < input.length) {
                throw new IOException("MDX model returned unexpected output size.");
            }
            for (int ch = 0; ch < 2; ch++) {
                final int chF = ch;
                runFrames(pool, dimT, task -> {
                    if (cancelled.get()) throw new IOException("Separation cancelled.");
                    int frame = task;
                    double[] re = new double[nFft];
                    double[] im = new double[nFft];
                    double[] tmpRe = new double[nFft];
                    double[] tmpIm = new double[nFft];
                    for (int bin = 0; bin < dimF; bin++) {
                        re[bin] = output.get(((chF * 2) * dimF + bin) * dimT + frame)
                                * params.compensate;
                        im[bin] = output.get(((chF * 2 + 1) * dimF + bin) * dimT + frame)
                                * params.compensate;
                    }
                    for (int bin = 1; bin < nFft / 2; bin++) {
                        re[nFft - bin] = re[bin];
                        im[nFft - bin] = -im[bin];
                    }
                    fft.transform(re, im, true, tmpRe, tmpIm);
                    float[] dst = framePcm[frame];
                    for (int i = 0; i < nFft; i++) dst[i] = (float) (re[i] * window[i]);
                });
                java.util.Arrays.fill(acc, 0);
                for (int frame = 0; frame < dimT; frame++) {
                    int base = frame * HOP;
                    float[] src = framePcm[frame];
                    int limit = Math.min(nFft, acc.length - base);
                    for (int i = 0; i < limit; i++) acc[base + i] += src[i];
                }
                for (int i = 0; i < segFrames; i++) {
                    double v = envelope[i] > 1e-8 ? acc[i] / envelope[i] : 0;
                    result[i * 2 + ch] = (float) Math.max(-1, Math.min(1, v));
                }
            }
        }
        return result;
    }

    private static String messageOf(Throwable e) {
        return e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
    }

    interface FrameTask {
        void run(int task) throws Exception;
    }

    static void runFrames(ExecutorService pool, int count, FrameTask task)
            throws Exception {
        CountDownLatch latch = new CountDownLatch(count);
        AtomicReference<Throwable> failure = new AtomicReference<>();
        for (int i = 0; i < count; i++) {
            final int index = i;
            pool.execute(() -> {
                try {
                    task.run(index);
                } catch (Throwable e) {
                    failure.compareAndSet(null, e);
                } finally {
                    latch.countDown();
                }
            });
        }
        latch.await();
        if (failure.get() != null) throw new Exception(messageOf(failure.get()));
    }
}
