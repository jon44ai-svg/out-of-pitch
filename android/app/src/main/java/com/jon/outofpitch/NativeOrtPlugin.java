package com.jon.outofpitch;

import android.content.Context;
import android.os.PowerManager;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Roadmap #2 slice 1: whole-job native separation (no tensor bridge).
 * JS stages the song WAV in base64 chunks, calls separateSpleeter with
 * model file descriptors (downloaded here into filesDir, sha256-checked
 * when the catalog provides one), receives progress events, then reads
 * stem WAVs back in chunks. JSON control only.
 *
 * A partial wake lock is held for the job (WAKE_LOCK permission) so the
 * CPU does not sleep mid-separation with the screen off. No foreground
 * service yet: if Android kills the process in background the job fails
 * and JS falls back to the worker with the reason shown.
 */
@CapacitorPlugin(name = "NativeOrt")
public class NativeOrtPlugin extends Plugin {

    private final Map<String, AtomicBoolean> jobs = new ConcurrentHashMap<>();

    @PluginMethod
    public void capabilities(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("available", true);
        ret.put("engine", "onnxruntime-android");
        ret.put("providers", "xnnpack,cpu");
        ret.put("nativeSpleeter", true);
        call.resolve(ret);
    }

    private File jobDir(String jobId) {
        return new File(getContext().getFilesDir(), "native-jobs/" + jobId);
    }

    @PluginMethod
    public void stageBegin(PluginCall call) {
        String jobId = call.getString("jobId");
        if (jobId == null) { call.reject("jobId required"); return; }
        try {
            File dir = jobDir(jobId);
            deleteRecursively(dir);
            if (!dir.mkdirs()) throw new Exception("cannot create job dir");
            new FileOutputStream(new File(dir, "input.wav")).close();
            call.resolve(new JSObject());
        } catch (Exception e) {
            call.reject("stageBegin failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stageChunk(PluginCall call) {
        String jobId = call.getString("jobId");
        String base64 = call.getString("base64");
        if (jobId == null || base64 == null) { call.reject("jobId/base64 required"); return; }
        try (FileOutputStream fos = new FileOutputStream(
                new File(jobDir(jobId), "input.wav"), true)) {
            fos.write(Base64.decode(base64, Base64.NO_WRAP));
            call.resolve(new JSObject());
        } catch (Exception e) {
            call.reject("stageChunk failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void separateSpleeter(PluginCall call) {
        String jobId = call.getString("jobId");
        JSArray stems = call.getArray("stems");
        if (jobId == null || stems == null) { call.reject("jobId/stems required"); return; }
        int threads = call.getInt("threads", 4);
        double overlapFraction = call.getDouble("overlapFraction", 1.0);
        AtomicBoolean cancelled = new AtomicBoolean(false);
        jobs.put(jobId, cancelled);
        new Thread(() -> {
            PowerManager.WakeLock wakeLock = null;
            try {
                PowerManager pm = (PowerManager) getContext()
                        .getSystemService(Context.POWER_SERVICE);
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK,
                        "outofpitch:separation");
                wakeLock.acquire(60 * 60 * 1000L);
                List<File> modelFiles = new ArrayList<>();
                List<String> stemNames = new ArrayList<>();
                for (int i = 0; i < stems.length(); i++) {
                    JSONObject stem = stems.getJSONObject(i);
                    stemNames.add(stem.getString("name"));
                    modelFiles.add(ensureModelFile(
                            stem.getString("modelId"), stem.getString("file"),
                            stem.getString("url"),
                            stem.optString("sha256", ""),
                            stem.optLong("sizeBytes", 0), cancelled));
                }
                File dir = jobDir(jobId);
                NativeSpleeter.Result result = new NativeSpleeter().separate(
                        new File(dir, "input.wav"), modelFiles, stemNames,
                        new File(dir, "stems"), threads, overlapFraction, cancelled,
                        (fraction, segmentIndex, segmentCount) -> {
                            JSObject event = new JSObject();
                            event.put("jobId", jobId);
                            event.put("fraction", fraction);
                            event.put("segmentIndex", segmentIndex);
                            event.put("segmentCount", segmentCount);
                            notifyListeners("nativeProgress", event);
                        });
                JSArray outStems = new JSArray();
                for (int i = 0; i < stemNames.size(); i++) {
                    JSObject s = new JSObject();
                    s.put("name", stemNames.get(i));
                    s.put("path", result.stemFiles.get(i).getAbsolutePath());
                    s.put("sizeBytes", result.stemFiles.get(i).length());
                    outStems.put(s);
                }
                JSObject ret = new JSObject();
                ret.put("stems", outStems);
                ret.put("provider", result.provider);
                ret.put("threads", threads);
                ret.put("segmentMsMedian", result.segmentMsMedian);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "native separation failed");
            } finally {
                jobs.remove(jobId);
                if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
            }
        }, "native-spleeter").start();
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        String jobId = call.getString("jobId");
        AtomicBoolean flag = jobId != null ? jobs.get(jobId) : null;
        if (flag != null) flag.set(true);
        call.resolve(new JSObject());
    }

    @PluginMethod
    public void readChunk(PluginCall call) {
        String path = call.getString("path");
        long offset = call.getLong("offset", 0L);
        int length = call.getInt("length", 512 * 1024);
        if (path == null) { call.reject("path required"); return; }
        try (FileInputStream fis = new FileInputStream(new File(path))) {
            long skipped = fis.skip(offset);
            if (skipped < offset) throw new Exception("offset past end of file");
            byte[] buf = new byte[length];
            int read = 0;
            while (read < length) {
                int n = fis.read(buf, read, length - read);
                if (n < 0) break;
                read += n;
            }
            JSObject ret = new JSObject();
            ret.put("base64", Base64.encodeToString(buf, 0, read, Base64.NO_WRAP));
            ret.put("bytesRead", read);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("readChunk failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void cleanup(PluginCall call) {
        String jobId = call.getString("jobId");
        if (jobId != null) deleteRecursively(jobDir(jobId));
        call.resolve(new JSObject());
    }

    /** Download to filesDir/models/<modelId>/<file> once; verify size/sha. */
    private File ensureModelFile(String modelId, String fileName, String url,
                                 String sha256, long sizeBytes,
                                 AtomicBoolean cancelled) throws Exception {
        File dir = new File(getContext().getFilesDir(), "models/" + modelId);
        if (!dir.exists() && !dir.mkdirs()) throw new Exception("cannot create model dir");
        File target = new File(dir, fileName);
        if (target.exists() && (sizeBytes == 0 || target.length() == sizeBytes)
                && (sha256.isEmpty() || sha256.equals(sha256Hex(target)))) {
            return target;
        }
        File tmp = new File(dir, fileName + ".part");
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(30_000);
        conn.setReadTimeout(120_000);
        conn.setInstanceFollowRedirects(true);
        try (InputStream in = conn.getInputStream();
             FileOutputStream fos = new FileOutputStream(tmp)) {
            if (conn.getResponseCode() != 200) {
                throw new Exception("model download HTTP " + conn.getResponseCode());
            }
            byte[] buf = new byte[256 * 1024];
            int n;
            while ((n = in.read(buf)) >= 0) {
                if (cancelled.get()) throw new Exception("Separation cancelled.");
                fos.write(buf, 0, n);
            }
        } finally {
            conn.disconnect();
        }
        if (sizeBytes > 0 && tmp.length() != sizeBytes) {
            throw new Exception("model size mismatch for " + fileName);
        }
        if (!sha256.isEmpty() && !sha256.equals(sha256Hex(tmp))) {
            throw new Exception("model sha256 mismatch for " + fileName);
        }
        if (target.exists() && !target.delete()) throw new Exception("cannot replace model");
        if (!tmp.renameTo(target)) throw new Exception("cannot store model file");
        return target;
    }

    private static String sha256Hex(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (FileInputStream fis = new FileInputStream(file)) {
            byte[] buf = new byte[256 * 1024];
            int n;
            while ((n = fis.read(buf)) >= 0) digest.update(buf, 0, n);
        }
        StringBuilder sb = new StringBuilder();
        for (byte b : digest.digest()) sb.append(String.format("%02x", b));
        return sb.toString();
    }

    private static void deleteRecursively(File file) {
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) for (File child : children) deleteRecursively(child);
        }
        file.delete();
    }
}
