/** Shared domain types. One responsibility each; engines/storage/UI depend on these, not on each other. */

export type ModelTask =
  | "separation"
  | "voice-conversion"
  | "pitch-dsp"
  | "generation"
  | "prompt-isolation";

/** Where a model can actually run today. `catalog` = listed/managed, not yet runnable here. */
export type RuntimeClass = "browser" | "companion" | "catalog";

export interface ModelFile {
  name: string;
  url: string;
  /** Exact bytes; 0 = unknown (UI must say so, never guess). */
  sizeBytes: number;
  sha256?: string;
}

export interface AudioModel {
  id: string;
  name: string;
  task: ModelTask;
  description: string;
  runtime: RuntimeClass;
  license: string;
  homepage: string;
  /** Engine key in src/engines, when runnable. */
  engine?: string;
  sampleRate?: number;
  stems?: string[];
  files: ModelFile[];
  notes?: string;
  /**
   * Catalogued size in bytes for models with no downloadable files here
   * (companion/catalog-only, or exact file bytes unverified). Shown with a
   * "~" prefix; `sizeNote` says what the number actually covers. Without
   * this the UI could only say "size unknown" for e.g. HTDemucs.
   */
  sizeBytes?: number;
  sizeNote?: string;
}

export function totalSizeBytes(model: AudioModel): number {
  return model.files.reduce((sum, f) => sum + f.sizeBytes, 0);
}

export function hasKnownSize(model: AudioModel): boolean {
  return model.files.length > 0 && model.files.every((f) => f.sizeBytes > 0);
}

/**
 * Size label for UI lists/selectors: one clean number — exact total when
 * every downloadable file's bytes are known, else the catalogued
 * approximate size with "~", else honestly "size unknown". Provenance
 * (sizeNote: "HF listing; exact bytes unverified", per-file breakdowns)
 * stays in the catalog data, never in the UI (Jon 2026-12-24).
 */
export function modelSizeLabel(model: AudioModel): string {
  if (hasKnownSize(model)) return sizeLabel(totalSizeBytes(model));
  if (model.sizeBytes && model.sizeBytes > 0) return `~${sizeLabel(model.sizeBytes)}`;
  const known = model.files.reduce((sum, f) => sum + f.sizeBytes, 0);
  if (known > 0) return `~${sizeLabel(known)}`;
  return cleanSizeNote(model.sizeNote) || "size unknown";
}

/**
 * Display form of a catalog size note: drop parentheticals and trailing
 * clauses ("~19.7 MB x 4 files (HF listing; exact bytes unverified)"
 * is never shown — models with a numeric size don't reach here; this
 * is only for notes like "size depends on trained voice model; …").
 * Pure-provenance notes become "" (-> "size unknown").
 */
export function cleanSizeNote(note: string | undefined): string {
  if (!note) return "";
  const head = note.replace(/\([^)]*\)/g, "").split(/[;—]/)[0].trim();
  if (/unverified|see docs|HF listing|exact bytes/i.test(head)) return "";
  return head;
}

/**
 * Catalog notes carry research provenance ("Exact bytes/sha256
 * unverified (~66.8 MB).", "see docs/research/…") that means nothing in
 * the app. Drop those sentences at display time; keep the rest.
 * Returns "" when nothing user-relevant remains.
 */
export function cleanModelNote(note: string | undefined): string {
  if (!note) return "";
  const provenance = /unverified|sha256|HF listing|exact bytes|docs\/research|per-file/i;
  return note
    .split(/(?<=[.;])\s+/)
    .filter((sentence) => !provenance.test(sentence))
    .join(" ")
    .trim();
}

/** Human size in MiB (matches the Grayjay fork's labels). */
export function sizeLabel(bytes: number): string {
  if (bytes <= 0) return "size unknown";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

export interface Stem {
  name: string;
  /**
   * Interleaved stereo Int16 PCM — canonical long-lived storage
   * (half the RAM of Float32; see src/audio/pcm16.ts). Materialize
   * float only transiently at playback/DSP/export boundaries.
   */
  pcm16: Int16Array;
  sampleRate: number;
}

export interface SourceAudio {
  title: string;
  /** Interleaved stereo float PCM at `sampleRate`. */
  pcm: Float32Array;
  sampleRate: number;
  durationSec: number;
  /** Provenance shown to the user: file name / container / codec / bitrate. */
  origin: string;
}

export interface AudioFormatOption {
  id: string;
  container: string;
  codec: string;
  bitrateKbps: number;
  sampleRateHz: number;
  sizeBytes: number;
  url: string;
  language?: string;
  original?: boolean;
}

/** Plain-words stem label: "lead-vocals" -> "Lead vocals". */
export function stemLabel(name: string): string {
  const words = name.replace(/[-_]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : name;
}

/**
 * Picker group by what the model is for (roadmap #8): fast vocals /
 * vocals / karaoke lead-backing / instrumental / 4-stem. Falls back to
 * stem shape so imported catalog models group sensibly too.
 */
export function modelPurposeGroup(model: Pick<AudioModel, "id" | "stems">): string {
  if (model.id === "voc-ft-4x" || model.id === "spleeter-2stems-fp16") return "Fast vocals (lower quality)";
  if (model.stems?.includes("lead-vocals")) return "Karaoke — lead / backing vocals";
  if (model.id === "uvr-mdx-net-inst-hq-3") return "Instrumental — karaoke backing";
  if ((model.stems?.length ?? 0) >= 4) return "4-stem — drums / bass / other / vocals";
  return "Vocals / instrumental";
}
