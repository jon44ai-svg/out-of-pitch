package com.jon.outofpitch;

import android.Manifest;
import android.app.Activity;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.provider.MediaStore;
import androidx.core.content.FileProvider;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.PowerManager;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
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
 * A partial wake lock is held for the job (WAKE_LOCK permission) and a
 * foreground service (SeparationService, dataSync) shows progress +
 * Cancel in a notification, so separation survives screen-off /
 * background. Slice 2 adds native MDX (separateMdx, params from JS
 * catalog descriptors) beside Spleeter. Slice 3 adds SCNet.
 *
 * v0.7.34 job persistence: every job writes job.json in its job dir
 * (meta, state staging/separating/done/failed, segment progress, the
 * exact request JSON, result stem paths when done). If the app is
 * killed mid-job the staged input.wav + record survive; listJobs
 * surfaces orphans and resumeJob replays the request (segments
 * restart — float accumulators are too large to checkpoint) or, when
 * state is done, returns the finished stems directly. Normal
 * completion/cancel still cleans the dir up from JS.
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
        ret.put("nativeMdx", true);
        ret.put("nativeScnet", true);
        ret.put("nativeResume", true);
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
            JSONObject record = new JSONObject();
            String metaJson = call.getString("metaJson");
            if (metaJson != null) {
                JSONObject meta = new JSONObject(metaJson);
                for (java.util.Iterator<String> it = meta.keys(); it.hasNext(); ) {
                    String key = it.next();
                    record.put(key, meta.get(key));
                }
            }
            record.put("jobId", jobId);
            record.put("state", "staging");
            record.put("startedAt", System.currentTimeMillis());
            record.put("segmentIndex", 0);
            record.put("segmentCount", 0);
            writeJobRecord(jobId, record);
            call.resolve(new JSObject());
        } catch (Exception e) {
            call.reject("stageBegin failed: " + e.getMessage());
        }
    }

    private File jobRecordFile(String jobId) {
        return new File(jobDir(jobId), "job.json");
    }

    private JSONObject readJobRecord(String jobId) {
        try {
            File file = jobRecordFile(jobId);
            if (!file.exists()) return null;
            byte[] bytes = java.nio.file.Files.readAllBytes(file.toPath());
            return new JSONObject(new String(bytes, java.nio.charset.StandardCharsets.UTF_8));
        } catch (Exception e) {
            return null;
        }
    }

    /** Merge fields into job.json (tmp + rename; best-effort). */
    private synchronized void updateJobRecord(String jobId, JSONObject fields) {
        try {
            JSONObject record = readJobRecord(jobId);
            if (record == null) record = new JSONObject().put("jobId", jobId);
            for (java.util.Iterator<String> it = fields.keys(); it.hasNext(); ) {
                String key = it.next();
                record.put(key, fields.get(key));
            }
            writeJobRecord(jobId, record);
        } catch (Exception ignored) {
            // Persistence is a resume aid, never a reason to fail a job.
        }
    }

    private void writeJobRecord(String jobId, JSONObject record) throws Exception {
        File tmp = new File(jobDir(jobId), "job.json.tmp");
        try (FileOutputStream fos = new FileOutputStream(tmp)) {
            fos.write(record.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8));
        }
        File target = jobRecordFile(jobId);
        if (!tmp.renameTo(target)) {
            // Some filesystems refuse rename-over; fall back to replace.
            target.delete();
            if (!tmp.renameTo(target)) throw new Exception("cannot write job record");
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
        startFromCall(call, "spleeter");
    }

    @PluginMethod
    public void separateMdx(PluginCall call) {
        startFromCall(call, "mdx");
    }

    @PluginMethod
    public void separateScnet(PluginCall call) {
        startFromCall(call, "scnet");
    }

    /** Orphaned jobs (app killed mid-job): records not currently running. */
    @PluginMethod
    public void listJobs(PluginCall call) {
        JSArray out = new JSArray();
        File root = new File(getContext().getFilesDir(), "native-jobs");
        File[] dirs = root.listFiles();
        if (dirs != null) {
            for (File dir : dirs) {
                if (!dir.isDirectory() || jobs.containsKey(dir.getName())) continue;
                JSONObject record = readJobRecord(dir.getName());
                if (record == null) continue;
                try {
                    JSObject job = new JSObject(record.toString());
                    File input = new File(dir, "input.wav");
                    job.put("inputBytes", input.exists() ? input.length() : 0);
                    out.put(job);
                } catch (Exception ignored) {
                    // Unreadable record: skip it rather than fail the list.
                }
            }
        }
        JSObject ret = new JSObject();
        ret.put("jobs", out);
        call.resolve(ret);
    }

    /**
     * Resume an orphaned job. State done -> stored result (stems still
     * on disk). Otherwise replay the persisted request against the
     * staged input.wav; segments restart (no segment checkpoints).
     */
    @PluginMethod
    public void resumeJob(PluginCall call) {
        String jobId = call.getString("jobId");
        if (jobId == null) { call.reject("jobId required"); return; }
        JSONObject record = readJobRecord(jobId);
        if (record == null) {
            call.reject("That interrupted separation is no longer on this device.");
            return;
        }
        try {
            if ("done".equals(record.optString("state")) && record.has("result")) {
                JSONObject result = record.getJSONObject("result");
                JSONArray stems = result.getJSONArray("stems");
                for (int i = 0; i < stems.length(); i++) {
                    File stem = new File(stems.getJSONObject(i).getString("path"));
                    if (!stem.exists()) throw new Exception("finished stems are missing");
                }
                call.resolve(new JSObject(result.toString()));
                return;
            }
            JSONObject request = record.optJSONObject("request");
            if (request == null) {
                call.reject("That separation was interrupted before it started — " +
                        "discard it and separate again.");
                return;
            }
            validateStagedInput(jobId);
            int threads = Math.max(1, Math.min(4, request.optInt("threads", 4)));
            updateJobRecord(jobId, new JSONObject()
                    .put("state", "separating")
                    .put("segmentIndex", 0)
                    .put("error", JSONObject.NULL));
            runJob(call, jobId, threads, "Separating (native)",
                    bodyFor(jobId, request));
        } catch (Throwable e) {
            markFailed(jobId, e);
            call.reject("resume failed: " + messageOf(e) + " — discard it and separate again if this repeats.");
        }
    }

    private void startFromCall(PluginCall call, String engine) {
        String jobId = call.getString("jobId");
        if (jobId == null) { call.reject("jobId required"); return; }
        try {
            String requestJson = call.getString("requestJson");
            JSONObject request = requestJson != null
                    ? new JSONObject(requestJson)
                    : requestFromCall(call, engine);
            int threads = Math.max(1, Math.min(4, request.optInt("threads", 4)));
            updateJobRecord(jobId, new JSONObject()
                    .put("state", "separating")
                    .put("engine", engine)
                    .put("request", request));
            runJob(call, jobId, threads, "Separating (native)",
                    bodyFor(jobId, request));
        } catch (Throwable e) {
            markFailed(jobId, e);
            call.reject("separate failed: " + messageOf(e));
        }
    }

    /** Older JS without requestJson: rebuild the request from the call. */
    private JSONObject requestFromCall(PluginCall call, String engine) throws Exception {
        JSONObject request = new JSONObject();
        request.put("engine", engine);
        request.put("threads", call.getInt("threads", 4));
        if ("spleeter".equals(engine)) {
            JSArray stems = call.getArray("stems");
            if (stems == null) throw new Exception("stems required");
            request.put("stems", new JSONArray(stems.toString()));
            request.put("overlapFraction", call.getDouble("overlapFraction", 1.0));
        } else if ("mdx".equals(engine)) {
            JSObject model = call.getObject("model");
            JSObject params = call.getObject("params");
            if (model == null || params == null) throw new Exception("model/params required");
            request.put("model", new JSONObject(model.toString()));
            request.put("params", new JSONObject(params.toString()));
            request.put("overlapFraction", call.getDouble("overlapFraction", 1.0));
        } else {
            JSObject model = call.getObject("model");
            if (model == null) throw new Exception("model required");
            request.put("model", new JSONObject(model.toString()));
            request.put("stepFraction", call.getDouble("stepFraction", 0.25));
        }
        return request;
    }

    private JobBody bodyFor(String jobId, JSONObject request) {
        String engine = request.optString("engine", "spleeter");
        int threads = Math.max(1, Math.min(4, request.optInt("threads", 4)));
        return cancelled -> {
            File dir = jobDir(jobId);
            File input = new File(dir, "input.wav");
            validateStagedInput(jobId);
            if ("mdx".equals(engine)) {
                JSONObject model = request.getJSONObject("model");
                JSONObject paramsObj = request.getJSONObject("params");
                NativeMdx.Params params = new NativeMdx.Params();
                params.nFft = paramsObj.optInt("nFft", 7680);
                params.dimF = paramsObj.optInt("dimF", 3072);
                params.dimT = paramsObj.optInt("dimT", 256);
                params.compensate = paramsObj.optDouble("compensate", 1.021);
                params.primaryStem = paramsObj.optString("primaryStem", "vocals");
                params.residualStem = paramsObj.optString("residualStem", "accompaniment");
                File modelFile = ensureModelFile(
                        model.getString("modelId"), model.getString("file"),
                        model.getString("url"), model.optString("sha256", ""),
                        model.optLong("sizeBytes", 0), cancelled);
                return new NativeMdx(params).separate(
                        input, modelFile, new File(dir, "stems"), threads,
                        request.optDouble("overlapFraction", 1.0), cancelled,
                        progressListener(jobId));
            }
            if ("scnet".equals(engine)) {
                JSONObject model = request.getJSONObject("model");
                File modelFile = ensureModelFile(
                        model.getString("modelId"), model.getString("file"),
                        model.getString("url"), model.optString("sha256", ""),
                        model.optLong("sizeBytes", 0), cancelled);
                return new NativeScnet().separate(
                        input, modelFile, new File(dir, "stems"), threads,
                        request.optDouble("stepFraction", 0.25), cancelled,
                        progressListener(jobId));
            }
            JSONArray stems = request.getJSONArray("stems");
            List<File> modelFiles = new ArrayList<>();
            List<String> stemNames = new ArrayList<>();
            for (int i = 0; i < stems.length(); i++) {
                JSONObject stem = stems.getJSONObject(i);
                stemNames.add(stem.getString("name"));
                modelFiles.add(ensureModelFile(
                        stem.getString("modelId"), stem.getString("file"),
                        stem.getString("url"), stem.optString("sha256", ""),
                        stem.optLong("sizeBytes", 0), cancelled));
            }
            return new NativeSpleeter().separate(
                    input, modelFiles, stemNames, new File(dir, "stems"),
                    threads, request.optDouble("overlapFraction", 1.0),
                    cancelled, progressListener(jobId));
        };
    }

    private interface JobBody {
        NativeSpleeter.Result run(AtomicBoolean cancelled) throws Exception;
    }

    private NativeSpleeter.Progress progressListener(String jobId) {
        return (fraction, segmentIndex, segmentCount) -> {
            JSObject event = new JSObject();
            event.put("jobId", jobId);
            event.put("fraction", fraction);
            event.put("segmentIndex", segmentIndex);
            event.put("segmentCount", segmentCount);
            notifyListeners("nativeProgress", event);
            SeparationService.update(fraction,
                    "Segment " + segmentIndex + " of " + segmentCount);
            try {
                updateJobRecord(jobId, new JSONObject()
                        .put("segmentIndex", segmentIndex)
                        .put("segmentCount", segmentCount));
            } catch (Exception ignored) {
                // Resume aid only.
            }
        };
    }

    private void runJob(PluginCall call, String jobId, int threads,
                        String title, JobBody body) {
        AtomicBoolean cancelled = new AtomicBoolean(false);
        jobs.put(jobId, cancelled);
        requestNotificationPermission();
        SeparationService.start(getContext(), title, cancelled);
        new Thread(() -> {
            PowerManager.WakeLock wakeLock = null;
            try {
                PowerManager pm = (PowerManager) getContext()
                        .getSystemService(Context.POWER_SERVICE);
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK,
                        "outofpitch:separation");
                wakeLock.acquire(60 * 60 * 1000L);
                NativeSpleeter.Result result = body.run(cancelled);
                JSArray outStems = new JSArray();
                for (int i = 0; i < result.stemFiles.size(); i++) {
                    JSObject stem = new JSObject();
                    stem.put("name", result.stemNames.get(i));
                    stem.put("path", result.stemFiles.get(i).getAbsolutePath());
                    stem.put("sizeBytes", result.stemFiles.get(i).length());
                    outStems.put(stem);
                }
                JSObject ret = new JSObject();
                ret.put("stems", outStems);
                ret.put("provider", result.provider);
                ret.put("threads", threads);
                ret.put("segmentMsMedian", result.segmentMsMedian);
                try {
                    updateJobRecord(jobId, new JSONObject()
                            .put("state", "done")
                            .put("result", new JSONObject(ret.toString())));
                } catch (Exception ignored) {
                    // Resume aid only.
                }
                call.resolve(ret);
            } catch (Throwable e) {
                // OOM/native Errors must never kill the process silently:
                // persist the reason so the orphan card can show it.
                String message = e instanceof OutOfMemoryError
                    ? "Out of memory during native separation — close other apps, plug in, and retry (threads now capped at 4)."
                    : messageOf(e);
                try {
                    updateJobRecord(jobId, new JSONObject()
                            .put("state", "failed")
                            .put("error", message));
                } catch (Exception ignored) {
                    // Resume aid only.
                }
                call.reject(message);
            } finally {
                jobs.remove(jobId);
                try { SeparationService.stop(getContext()); } catch (Throwable ignored) { }
                try { if (wakeLock != null && wakeLock.isHeld()) wakeLock.release(); }
                catch (Throwable ignored) { }
            }
        }, "native-separation").start();
    }

    private static String messageOf(Throwable e) {
        return e.getMessage() != null ? e.getMessage()
                : e.getClass().getSimpleName();
    }

    private void markFailed(String jobId, Throwable e) {
        try {
            updateJobRecord(jobId, new JSONObject()
                    .put("state", "failed").put("error", messageOf(e)));
        } catch (Throwable ignored) { }
    }

    /** Reject corrupt/truncated staged songs before any native work. */
    private void validateStagedInput(String jobId) throws Exception {
        File input = new File(jobDir(jobId), "input.wav");
        if (!input.exists() || input.length() < 44) {
            throw new Exception("the interrupted song file is missing or truncated ("
                    + (input.exists() ? input.length() : 0) + " bytes)");
        }
        try (FileInputStream fis = new FileInputStream(input)) {
            byte[] head = new byte[12];
            if (fis.read(head) != 12
                    || !"RIFF".equals(new String(head, 0, 4, "US-ASCII"))
                    || !"WAVE".equals(new String(head, 8, 4, "US-ASCII"))) {
                throw new Exception("the interrupted song file is corrupt (not a WAV)");
            }
        }
    }

    private void requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return;
        Activity activity = getActivity();
        if (activity == null) return;
        try {
            if (activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                activity.requestPermissions(
                        new String[]{Manifest.permission.POST_NOTIFICATIONS}, 4711);
            }
        } catch (Throwable ignored) {
            // Permission dialog failure must not block/crash the job.
        }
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

    /** v0.7.39: log export that actually works in the APK WebView
     *  (navigator.share/download are unreliable there). Share writes
     *  the log to cacheDir and fires a real ACTION_SEND chooser via
     *  FileProvider; saveLogs writes to Downloads via MediaStore
     *  (no permission on Android 10+). */
    @PluginMethod
    public void shareLogs(PluginCall call) {
        String text = call.getString("text");
        if (text == null) { call.reject("text required"); return; }
        try {
            File file = new File(getContext().getCacheDir(), "out-of-pitch-logs.txt");
            try (FileOutputStream fos = new FileOutputStream(file)) {
                fos.write(text.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            }
            Uri uri = FileProvider.getUriForFile(getContext(),
                    getContext().getPackageName() + ".fileprovider", file);
            Intent intent = new Intent(Intent.ACTION_SEND);
            intent.setType("text/plain");
            intent.putExtra(Intent.EXTRA_STREAM, uri);
            intent.putExtra(Intent.EXTRA_SUBJECT, "out-of-pitch logs");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Activity activity = getActivity();
            if (activity == null) { call.reject("no activity for share sheet"); return; }
            activity.startActivity(Intent.createChooser(intent, "Share out-of-pitch logs"));
            call.resolve(new JSObject());
        } catch (Throwable e) {
            call.reject("shareLogs failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void saveLogs(PluginCall call) {
        String text = call.getString("text");
        if (text == null) { call.reject("text required"); return; }
        try {
            byte[] bytes = text.getBytes(java.nio.charset.StandardCharsets.UTF_8);
            String where;
            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, "out-of-pitch-logs.txt");
                values.put(MediaStore.Downloads.MIME_TYPE, "text/plain");
                Uri uri = getContext().getContentResolver()
                        .insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) throw new Exception("MediaStore insert returned null");
                try (java.io.OutputStream out =
                             getContext().getContentResolver().openOutputStream(uri)) {
                    if (out == null) throw new Exception("cannot open Downloads file");
                    out.write(bytes);
                }
                where = "Downloads/out-of-pitch-logs.txt";
            } else {
                File file = new File(getContext().getExternalFilesDir(null),
                        "out-of-pitch-logs.txt");
                try (FileOutputStream fos = new FileOutputStream(file)) {
                    fos.write(bytes);
                }
                where = file.getAbsolutePath();
            }
            JSObject ret = new JSObject();
            ret.put("path", where);
            call.resolve(ret);
        } catch (Throwable e) {
            call.reject("saveLogs failed: " + e.getMessage());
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
