package com.jon.outofpitch;

/**
 * Mixed-radix Cooley-Tukey FFT for the MDX window sizes (7680 =
 * 2^9*3*5, 6144 = 2^11*3, 5120 = 2^10*5), which are not powers of
 * two. Recursive decimation-in-time by smallest prime factor, in
 * place on strided views, twiddles from a precomputed table for the
 * full size (subproblem of size m dividing N uses table[t * N/m]).
 * Same sign/scale convention as src/audio/stft.ts: forward
 * exp(-2*pi*i*k/n), inverse exp(+...) scaled 1/n.
 *
 * Algorithm prototyped and verified against numpy FFT for
 * 7680/6144/5120/4096 (max err ~5e-13) before porting. Tables are
 * immutable; callers pass per-thread scratch, so one instance is
 * safe to share across the DSP thread pool.
 */
final class NativeFft {
    final int n;
    private final double[] fwdRe;
    private final double[] fwdIm;
    private final double[] invRe;
    private final double[] invIm;

    NativeFft(int n) {
        this.n = n;
        fwdRe = new double[n];
        fwdIm = new double[n];
        invRe = new double[n];
        invIm = new double[n];
        for (int k = 0; k < n; k++) {
            double angle = 2 * Math.PI * k / n;
            fwdRe[k] = Math.cos(angle);
            fwdIm[k] = -Math.sin(angle);
            invRe[k] = fwdRe[k];
            invIm[k] = -fwdIm[k];
        }
    }

    /** In-place transform of re/im[0..n). tmp arrays must hold n. */
    void transform(double[] re, double[] im, boolean inverse,
                   double[] tmpRe, double[] tmpIm) {
        recurse(re, im, 0, 1, n,
                inverse ? invRe : fwdRe, inverse ? invIm : fwdIm,
                tmpRe, tmpIm);
        if (inverse) {
            for (int i = 0; i < n; i++) {
                re[i] /= n;
                im[i] /= n;
            }
        }
    }

    private void recurse(double[] re, double[] im, int off, int stride,
                         int size, double[] tableRe, double[] tableIm,
                         double[] tmpRe, double[] tmpIm) {
        if (size == 1) return;
        int p = smallestFactor(size);
        int m = size / p;
        for (int j = 0; j < p; j++) {
            recurse(re, im, off + j * stride, stride * p, m,
                    tableRe, tableIm, tmpRe, tmpIm);
        }
        int step = n / size;
        if (p == 2) {
            for (int k = 0; k < m; k++) {
                int a = off + 2 * k * stride;
                int b = off + (2 * k + 1) * stride;
                double wr = tableRe[k * step];
                double wi = tableIm[k * step];
                double vr = re[b] * wr - im[b] * wi;
                double vi = re[b] * wi + im[b] * wr;
                tmpRe[k] = re[a] + vr;
                tmpIm[k] = im[a] + vi;
                tmpRe[k + m] = re[a] - vr;
                tmpIm[k + m] = im[a] - vi;
            }
        } else {
            for (int k = 0; k < size; k++) {
                double sr = 0;
                double si = 0;
                for (int j = 0; j < p; j++) {
                    int idx = off + (j + p * (k % m)) * stride;
                    int t = ((j * k) % size) * step;
                    double wr = tableRe[t];
                    double wi = tableIm[t];
                    sr += wr * re[idx] - wi * im[idx];
                    si += wr * im[idx] + wi * re[idx];
                }
                tmpRe[k] = sr;
                tmpIm[k] = si;
            }
        }
        for (int k = 0; k < size; k++) {
            re[off + k * stride] = tmpRe[k];
            im[off + k * stride] = tmpIm[k];
        }
    }

    private static int smallestFactor(int size) {
        for (int p = 2; p * p <= size; p += (p == 2 ? 1 : 2)) {
            if (size % p == 0) return p;
        }
        return size;
    }
}
