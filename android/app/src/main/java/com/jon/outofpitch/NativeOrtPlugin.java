package com.jon.outofpitch;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtSession;

/**
 * Path B: native ONNX Runtime Android (XNNPACK CPU EP; NNAPI deprecated on
 * Android 15, WebGPU EP experimental). JS calls NativeOrt.capabilities()
 * to decide local-web vs native separation. Inference entry point takes a
 * model path in app storage + float tensor, returns output tensor.
 */
@CapacitorPlugin(name = "NativeOrt")
public class NativeOrtPlugin extends Plugin {

    @PluginMethod
    public void capabilities(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("available", true);
        ret.put("engine", "onnxruntime-android");
        ret.put("providers", "xnnpack,cpu");
        call.resolve(ret);
    }

    @PluginMethod
    public void createSession(PluginCall call) {
        String modelPath = call.getString("modelPath");
        if (modelPath == null) { call.reject("modelPath required"); return; }
        try {
            OrtEnvironment env = OrtEnvironment.getEnvironment();
            OrtSession.SessionOptions opts = new OrtSession.SessionOptions();
            opts.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT);
            opts.addXnnpack(java.util.Collections.singletonMap("intra_op_num_threads", "4"));
            OrtSession session = env.createSession(modelPath, opts);
            JSObject ret = new JSObject();
            ret.put("inputs", session.getInputNames().toString());
            session.close();
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("ORT session failed: " + e.getMessage());
        }
    }
}
