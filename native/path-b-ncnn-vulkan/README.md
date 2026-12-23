# Path B (spike) — NCNN Vulkan
Convert Spleeter/MDX ONNX -> NCNN via PNNX, run Vulkan compute on Mali-G68.
BSD-3, tiny runtime, different GPU stack than Dawn/WebGPU (hedge vs Mali hang).
Spike gate: conversion clean + accuracy vs ORT + timing on realme.
Drop cheaply if conversion fails. Est. Spleeter 40-90s, MDX 3-5min/song.
Steps: pnnx spleeter.onnx -> spleeter.ncnn.param/bin; JNI bridge in
android/app/src/main/cpp/ (CMake + ncnn AAR), Capacitor plugin NcnnOrt
with same capabilities()/createSession() shape as NativeOrt for A/B timing.
