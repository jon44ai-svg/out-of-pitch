package com.jon.outofpitch;

import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtSession;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Roadmap #2 slice 1: whole-job native Spleeter. Mirrors the JS engine
 * (src/engines/spleeter.ts + src/audio/stft.ts + SegmentedEngine in
 * src/engines/engine.ts) exactly: n_fft 4096, hop 1024, 512 frames,
 * 1024 bins, periodic Hann, no centering, soft ratio mask across all
 * stems, mean-mask band extension above ~11 kHz, 1 s crossfade overlap
 * scaled by overlapFraction. No tensor bridge: WAV file in, WAV files out.
 */
final class NativeSpleeter {
    private static final int N_FFT = 4096;
    private static final int HOP = 1024;
    private static final int FRAMES = 512;
    private static final int BINS = 1024;
    private static final int SEGMENT = FRAMES * HOP; // 524288 frames
    private static final int OVERLAP = 44100;

    interface Progress {
        void onProgress(double fraction, int segmentIndex, int segmentCount);
    }

    static final class Result {
        final List<File> stemFiles = new ArrayList<>();
        final List<String> stemNames = new ArrayList<>();
        long segmentMsMedian;
        String provider;
    }

    private final double[] window = new double[N_FFT];

    NativeSpleeter() {
        for (int i = 0; i < N_FFT; i++) {
            window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N_FFT);
        }
    }

    Result separate(File inputWav, List<File> modelFiles, List<String> stemNames,
                    File outDir, int threads, double overlapFraction,
                    AtomicBoolean cancelled, Progress progress) throws Exception {
        float[] pcm = readWav16(inputWav);
        int frames = pcm.length / 2;
        if (frames == 0) throw new IOException("No audio to separate.");
        int stemCount = modelFiles.size();
        // v0.7.39: Int16 accumulators (was 82 MB/stem float).
        short[][] outputs = new short[stemCount][pcm.length];
        short[] weight = new short[frames];
        int overlap = (int) Math.floor(OVERLAP * overlapFraction);
        int step = Math.max(44100, SEGMENT - overlap);
        int segmentCount = frames <= SEGMENT ? 1
                : 1 + (int) Math.ceil((double) (frames - SEGMENT) / step);

        OrtEnvironment env = OrtEnvironment.getEnvironment();
        List<OrtSession> sessions = new ArrayList<>();
        Result result = new Result();
        List<Long> segmentMs = new ArrayList<>();
        try {
            for (File model : modelFiles) {
                sessions.add(createSession(env, model, threads, result));
            }
            int segmentIndex = 0;
            for (int start = 0; start < frames; start += step) {
                if (cancelled.get()) throw new IOException("Separation cancelled.");
                long t0 = System.nanoTime();
                int end = Math.min(frames, start + SEGMENT);
                float[][] stems = separateSegment(env, sessions, pcm, start, end);
                for (int i = 0; i < end - start; i++) {
                    double w = 1;
                    if (start > 0 && i < overlap) w = Math.min(w, (double) i / overlap);
                    if (end < frames && i >= end - start - overlap) {
                        w = Math.min(w, (double) (end - start - i) / overlap);
                    }
                    accumulateWeight(weight, start + i, w);
                    for (int s = 0; s < stemCount; s++) {
                        accumulate16(outputs[s], (start + i) * 2, stems[s][i * 2] * (float) w);
                        accumulate16(outputs[s], (start + i) * 2 + 1, stems[s][i * 2 + 1] * (float) w);
                    }
                }
                segmentMs.add((System.nanoTime() - t0) / 1_000_000);
                segmentIndex++;
                progress.onProgress(Math.min(1.0, (double) segmentIndex / segmentCount),
                        segmentIndex, segmentCount);
                if (end >= frames) break;
            }
        } finally {
            for (OrtSession s : sessions) {
                try { s.close(); } catch (Exception ignored) { }
            }
        }
        if (!outDir.exists() && !outDir.mkdirs()) throw new IOException("Cannot create " + outDir);
        for (int s = 0; s < stemCount; s++) {
            File out = new File(outDir, stemNames.get(s) + ".wav");
            writeAccumulatorWav16(out, outputs[s], weight, 44100);
            result.stemFiles.add(out);
            result.stemNames.add(stemNames.get(s));
        }
        Collections.sort(segmentMs);
        result.segmentMsMedian = segmentMs.isEmpty() ? 0
                : segmentMs.get(segmentMs.size() / 2);
        return result;
    }

    private OrtSession createSession(OrtEnvironment env, File model, int threads,
                                     Result result) throws Exception {
        try {
            OrtSession.SessionOptions opts = new OrtSession.SessionOptions();
            opts.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT);
            NativeSpleeter.leanMemory(opts);
            // XNNPACK owns the thread pool; ORT intra-op stays 1 (prep).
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

    /** One segment: returns [stem][interleaved pcm for end-start frames]. */
    private float[][] separateSegment(OrtEnvironment env, List<OrtSession> sessions,
                                      float[] pcm, int start, int end) throws Exception {
        int segFrames = end - start;
        int padded = (FRAMES - 1) * HOP + N_FFT;
        // specs[ch][frame][(N_FFT/2+1)*2]
        float[][][] specs = new float[2][FRAMES][(N_FFT / 2 + 1) * 2];
        float[] magnitude = new float[2 * FRAMES * BINS];
        double[] re = new double[N_FFT];
        double[] im = new double[N_FFT];
        for (int ch = 0; ch < 2; ch++) {
            for (int frame = 0; frame < FRAMES; frame++) {
                java.util.Arrays.fill(re, 0);
                java.util.Arrays.fill(im, 0);
                int base = frame * HOP;
                for (int i = 0; i < N_FFT; i++) {
                    int idx = base + i;
                    if (idx < padded && start + idx < end) {
                        re[i] = pcm[(start + idx) * 2 + ch] * window[i];
                    }
                }
                fft(re, im, false);
                for (int bin = 0; bin <= N_FFT / 2; bin++) {
                    specs[ch][frame][bin * 2] = (float) re[bin];
                    specs[ch][frame][bin * 2 + 1] = (float) im[bin];
                    if (bin < BINS) {
                        magnitude[(ch * FRAMES + frame) * BINS + bin] =
                                (float) Math.sqrt(re[bin] * re[bin] + im[bin] * im[bin]);
                    }
                }
            }
        }
        int stemCount = sessions.size();
        float[][] estimates = new float[stemCount][];
        long[] dims = {2, 1, FRAMES, BINS};
        for (int s = 0; s < stemCount; s++) {
            OrtSession session = sessions.get(s);
            String input = session.getInputNames().iterator().next();
            try (OnnxTensor tensor = OnnxTensor.createTensor(
                    env, FloatBuffer.wrap(magnitude), dims);
                 OrtSession.Result out = session.run(
                         Collections.singletonMap(input, tensor))) {
                FloatBuffer buf = ((OnnxTensor) out.get(0)).getFloatBuffer();
                float[] estimate = new float[buf.remaining()];
                buf.get(estimate);
                if (estimate.length < magnitude.length) {
                    throw new IOException("Spleeter model returned unexpected output size.");
                }
                estimates[s] = estimate;
            }
        }
        float[][] masks = new float[stemCount][magnitude.length];
        float[][] meanMask = new float[stemCount][2 * FRAMES];
        for (int i = 0; i < magnitude.length; i++) {
            double denom = 1e-10;
            for (float[] estimate : estimates) denom += (double) estimate[i] * estimate[i];
            for (int s = 0; s < stemCount; s++) {
                double e = estimates[s][i];
                masks[s][i] = (float) ((e * e + 1e-10 / stemCount) / denom);
            }
        }
        for (int s = 0; s < stemCount; s++) {
            for (int cf = 0; cf < 2 * FRAMES; cf++) {
                double sum = 0;
                for (int bin = 0; bin < BINS; bin++) sum += masks[s][cf * BINS + bin];
                meanMask[s][cf] = (float) (sum / BINS);
            }
        }
        float[][] result = new float[stemCount][segFrames * 2];
        double[] out = new double[SEGMENT + N_FFT];
        double[] envelope = new double[SEGMENT + N_FFT];
        for (int s = 0; s < stemCount; s++) {
            for (int ch = 0; ch < 2; ch++) {
                java.util.Arrays.fill(out, 0);
                java.util.Arrays.fill(envelope, 0);
                for (int frame = 0; frame < FRAMES; frame++) {
                    java.util.Arrays.fill(re, 0);
                    java.util.Arrays.fill(im, 0);
                    for (int bin = 0; bin <= N_FFT / 2; bin++) {
                        float mask = bin < BINS
                                ? masks[s][(ch * FRAMES + frame) * BINS + bin]
                                : meanMask[s][ch * FRAMES + frame];
                        re[bin] = specs[ch][frame][bin * 2] * mask;
                        im[bin] = specs[ch][frame][bin * 2 + 1] * mask;
                    }
                    for (int bin = 1; bin < N_FFT / 2; bin++) {
                        re[N_FFT - bin] = re[bin];
                        im[N_FFT - bin] = -im[bin];
                    }
                    fft(re, im, true);
                    int base = frame * HOP;
                    for (int i = 0; i < N_FFT; i++) {
                        out[base + i] += re[i] * window[i];
                        envelope[base + i] += window[i] * window[i];
                    }
                }
                for (int i = 0; i < segFrames; i++) {
                    double v = envelope[i] > 1e-8 ? out[i] / envelope[i] : 0;
                    result[s][i * 2 + ch] = (float) Math.max(-1, Math.min(1, v));
                }
            }
        }
        return result;
    }

    /** Iterative radix-2 FFT, same convention as stft.ts (inverse scales 1/n). */
    static void fft(double[] re, double[] im, boolean inverse) {
        int n = re.length;
        for (int i = 1, j = 0; i < n; i++) {
            int bit = n >> 1;
            for (; (j & bit) != 0; bit >>= 1) j ^= bit;
            j ^= bit;
            if (i < j) {
                double tr = re[i]; re[i] = re[j]; re[j] = tr;
                double ti = im[i]; im[i] = im[j]; im[j] = ti;
            }
        }
        for (int len = 2; len <= n; len <<= 1) {
            double ang = (inverse ? 2 : -2) * Math.PI / len;
            double wr = Math.cos(ang);
            double wi = Math.sin(ang);
            for (int i = 0; i < n; i += len) {
                double cwr = 1;
                double cwi = 0;
                for (int k = 0; k < len / 2; k++) {
                    int a = i + k;
                    int b = i + k + len / 2;
                    double ur = re[a];
                    double ui = im[a];
                    double vr = re[b] * cwr - im[b] * cwi;
                    double vi = re[b] * cwi + im[b] * cwr;
                    re[a] = ur + vr;
                    im[a] = ui + vi;
                    re[b] = ur - vr;
                    im[b] = ui - vi;
                    double nextWr = cwr * wr - cwi * wi;
                    cwi = cwr * wi + cwi * wr;
                    cwr = nextWr;
                }
            }
        }
        if (inverse) {
            for (int i = 0; i < n; i++) {
                re[i] /= n;
                im[i] /= n;
            }
        }
    }

    /** v0.7.39 OOM: ORT arena + memory-pattern planning retain the
     *  largest activation buffers for the whole session; on a phone
     *  that is hundreds of MB beside our accumulators. Disable both;
     *  slight realloc cost, far lower peak. Best-effort per option. */
    static void leanMemory(OrtSession.SessionOptions opts) {
        try { opts.setMemoryPatternOptimization(false); } catch (Throwable ignored) { }
        try { opts.setCPUArenaAllocator(false); } catch (Throwable ignored) { }
    }

    /** Int16 weighted accumulator add (v0.7.39): full-song float
     *  outputs were 82 MB/stem (4 stems = 328 MB) and OOM-killed
     *  native jobs. Crossfade-weighted segment values sum to ~<=1,
     *  so a saturating short accumulator loses <1 LSB per segment. */
    static void accumulate16(short[] acc, int idx, float value) {
        int next = acc[idx] + Math.round(value * 32767f);
        acc[idx] = (short) Math.max(-32768, Math.min(32767, next));
    }

    /** Weight accumulator scaled x4096 in a short (was float[frames]). */
    static void accumulateWeight(short[] weight, int idx, double w) {
        int next = weight[idx] + (int) Math.round(w * 4096);
        weight[idx] = (short) Math.min(32767, next);
    }

    static float weightAt(short[] weight, int frame) {
        return weight[frame] / 4096f;
    }

    /** Write an Int16 accumulator WAV, dividing by crossfade weight. */
    static void writeAccumulatorWav16(File file, short[] acc, short[] weight,
                                      int sampleRate) throws IOException {
        int frames = acc.length / 2;
        float[] chunk = new float[1 << 18];
        try (FileOutputStream fos = new FileOutputStream(file)) {
            fos.write(wavHeader(acc.length * 2, sampleRate));
            int filled = 0;
            for (int i = 0; i < frames; i++) {
                float w = weightAt(weight, i);
                for (int ch = 0; ch < 2; ch++) {
                    float v = w > 1e-6f ? (acc[i * 2 + ch] / 32767f) / w : 0f;
                    chunk[filled++] = v;
                    if (filled == chunk.length) {
                        writeFloatChunk(fos, chunk, filled);
                        filled = 0;
                    }
                }
            }
            if (filled > 0) writeFloatChunk(fos, chunk, filled);
        }
    }

    static byte[] wavHeader(int dataBytes, int sampleRate) throws IOException {
        ByteBuffer header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN);
        header.put("RIFF".getBytes("US-ASCII"));
        header.putInt(36 + dataBytes);
        header.put("WAVEfmt ".getBytes("US-ASCII"));
        header.putInt(16);
        header.putShort((short) 1);
        header.putShort((short) 2);
        header.putInt(sampleRate);
        header.putInt(sampleRate * 4);
        header.putShort((short) 4);
        header.putShort((short) 16);
        header.put("data".getBytes("US-ASCII"));
        header.putInt(dataBytes);
        return header.array();
    }

    static void writeFloatChunk(FileOutputStream fos, float[] pcm, int count)
            throws IOException {
        byte[] bytes = new byte[count * 2];
        for (int i = 0; i < count; i++) {
            int s = Math.round(Math.max(-1f, Math.min(1f, pcm[i])) * 32767f);
            bytes[i * 2] = (byte) (s & 0xff);
            bytes[i * 2 + 1] = (byte) ((s >> 8) & 0xff);
        }
        fos.write(bytes);
    }

    /** Reads the staged WAV as raw shorts (half the heap of float). */
    static short[] readWav16Shorts(File file) throws IOException {
        byte[] bytes = Files.readAllBytes(file.toPath());
        ByteBuffer buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN);
        if (bytes.length < 44 || buf.getInt(0) != 0x46464952) {
            throw new IOException("Staged song is not a WAV file.");
        }
        int pos = 12;
        int dataOffset = -1;
        int dataBytes = 0;
        while (pos + 8 <= bytes.length) {
            int id = buf.getInt(pos);
            int size = buf.getInt(pos + 4);
            if (id == 0x61746164) {
                dataOffset = pos + 8;
                dataBytes = Math.min(size, bytes.length - dataOffset);
                break;
            }
            pos += 8 + size + (size & 1);
        }
        if (dataOffset < 0) throw new IOException("Staged WAV has no data chunk.");
        int samples = dataBytes / 2;
        short[] pcm = new short[samples];
        for (int i = 0; i < samples; i++) pcm[i] = buf.getShort(dataOffset + i * 2);
        return pcm;
    }

    /** Reads the 16-bit stereo WAV our JS encodeWav writes (chunk-walking). */
    static float[] readWav16(File file) throws IOException {
        byte[] bytes = Files.readAllBytes(file.toPath());
        ByteBuffer buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN);
        if (bytes.length < 44 || buf.getInt(0) != 0x46464952) { // "RIFF" LE
            throw new IOException("Staged song is not a WAV file.");
        }
        int pos = 12;
        int dataOffset = -1;
        int dataBytes = 0;
        int channels = 2;
        int bits = 16;
        while (pos + 8 <= bytes.length) {
            int id = buf.getInt(pos);
            int size = buf.getInt(pos + 4);
            if (id == 0x20746d66) { // "fmt "
                channels = buf.getShort(pos + 10);
                bits = buf.getShort(pos + 22);
            } else if (id == 0x61746164) { // "data"
                dataOffset = pos + 8;
                dataBytes = Math.min(size, bytes.length - dataOffset);
                break;
            }
            pos += 8 + size + (size & 1);
        }
        if (dataOffset < 0 || bits != 16 || channels != 2) {
            throw new IOException("Staged WAV must be 16-bit stereo.");
        }
        int samples = dataBytes / 2;
        float[] pcm = new float[samples];
        for (int i = 0; i < samples; i++) {
            pcm[i] = buf.getShort(dataOffset + i * 2) / 32768f;
        }
        return pcm;
    }

    static void writeWav16(File file, float[] pcm, int sampleRate) throws IOException {
        int dataBytes = pcm.length * 2;
        ByteBuffer header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN);
        header.put("RIFF".getBytes("US-ASCII"));
        header.putInt(36 + dataBytes);
        header.put("WAVEfmt ".getBytes("US-ASCII"));
        header.putInt(16);
        header.putShort((short) 1);
        header.putShort((short) 2);
        header.putInt(sampleRate);
        header.putInt(sampleRate * 4);
        header.putShort((short) 4);
        header.putShort((short) 16);
        header.put("data".getBytes("US-ASCII"));
        header.putInt(dataBytes);
        try (FileOutputStream fos = new FileOutputStream(file)) {
            fos.write(header.array());
            byte[] chunk = new byte[1 << 20];
            int filled = 0;
            for (float v : pcm) {
                int s = Math.round(Math.max(-1f, Math.min(1f, v)) * 32767f);
                chunk[filled++] = (byte) (s & 0xff);
                chunk[filled++] = (byte) ((s >> 8) & 0xff);
                if (filled == chunk.length) {
                    fos.write(chunk);
                    filled = 0;
                }
            }
            if (filled > 0) fos.write(chunk, 0, filled);
        }
    }
}
