import { mergeCatalog, parseModelCsv, searchModels } from "../catalog/csv";
import { isCompanionModel, isRunnable, isSelectableSeparation } from "../engines/registry";
import { createSeparationEngine } from "../engines/worker-client";
import {
  NativeFailedError, NativeOrFallbackEngine, NativeSpleeterEngine, listOrphanNativeJobs,
  nativeJobResumable, nativePlugin, resumeNativeJob, shouldUseNative,
  type NativeJobRecord,
} from "../engines/native";
import { decodeAudioFile, downloadBlob, encodeMono16kWav, encodeWav } from "../audio/audio";
import { pitchShiftStereo, timeStretchStereo } from "../audio/pitch";
import {
  applyMixOffline, clampMix, isAudible, mixDown, type StemEq,
} from "../audio/mixer";
import {
  PreviewCache, planPreviewWindow, renderPreviewWindow,
} from "../audio/preview";
import { PitchRenderClient } from "../audio/pitchRenderClient";
import {
  analyzeSong, confidenceLabel, keyName, transposeShift, NOTE_NAMES, type SongAnalysis,
} from "../audio/analyze";
import {
  ModelStore, loadActiveModels, loadImportedCsv, loadSettings,
  saveImportedCsv, saveSettings, setActiveModel, type Settings,
} from "../storage/modelStore";
import type { AudioFormatOption, AudioModel, ModelTask, SourceAudio, Stem } from "../types";
import { cleanModelNote, hasKnownSize, modelPurposeGroup, modelSizeLabel, sizeLabel, stemLabel, totalSizeBytes } from "../types";
import {
  AudioLibrary, loadSelectedSongId, saveSelectedSongId, type SavedSong,
} from "../storage/audioLibrary";
import {
  downloadYoutubeAudio, fetchYoutubeFormats, formatDuration, formatViews,
  companionModelParam, CompanionJobCancelledError, decideDiscovery, discoverCompanion, fetchCapabilities, fetchSuggestions, formatCompanionJob, isCompanionUnavailable, JobApiUnsupportedError, rankFormats, separateViaCompanion, separateViaCompanionJob, searchYoutube, transcribeViaCompanionJob, type CompanionProbe, type YoutubeSearchResult,
} from "../youtube/companion";
import { currentCapabilities } from "../runtime/capabilities";
import {
  decideUpdate, fetchLatestRelease, loadDismissedUpdateVersion,
  saveDismissedUpdateVersion, type LatestRelease,
} from "../runtime/selfUpdate";
import { confirmDialog, createFileButton, createPicker } from "./controls";
import { APP_VERSION } from "../version";
import { configureOrtThreads, formatProviderLabel, onProviderInfo, ortCacheState, type ProviderInfo } from "../engines/ort";
import { SegmentEtaEstimator, separationLoadStatus, startProgressHeartbeat } from "./separationStatus";
import {
  DEFAULT_PERF_CONFIG, PERF_FIELDS, clampPerfValue, loadPerfConfig,
  type PerfConfig, type PerfModeConfig,
} from "../runtime/perfConfig";
import {
  clearCheckpoint, loadCheckpointMeta, loadSegmentCheckpoints,
  saveCheckpointMeta, saveSegmentCheckpoint, type CheckpointMeta,
} from "../storage/checkpoint";
import { copyLogs, downloadLogs, shareLogs } from "./logExport";
import { loadPersistedLog, logSessionHeader, persistLog, trimLog } from "../runtime/logStore";
import {
  PlayerEngine, formatTime, wireMediaSession,
  type AudioContextLike, type LoopRegion, type MediaSessionLike, type PlayerTrack, type PreviewMode,
} from "./player";
import { computePeaks, loadCachedPeaks, saveCachedPeaks } from "../audio/peaks";
import {
  createWaveform, disposeWaveformsIn, redrawWaveform,
  updateWaveformPosition, updateWaveformRegion,
} from "./waveform";
import { isNativeApp, platformWords } from "./platform";
import { ProjectStore, type ProjectMeta } from "../storage/projects";
import {
  batchSummary, cancelAllBatch, cancelBatchItem, clearFinishedBatch, enqueueBatch,
  loadBatchQueue, markBatchDone, markBatchFailed, markBatchProgress, markBatchRunning,
  newBatchItem, nextQueuedBatch, saveBatchQueue, type BatchItem, type BatchRoute,
} from "../storage/batchQueue";
import { createZipBlob, parseZip, safeFileName } from "../audio/zip";
import {
  applySyncSettings, buildSyncPayload, loadSyncState, loadWebDavConfig,
  mergeSyncPayloads, parseSyncPayload, projectZipName, redactSecrets,
  saveSyncState, saveWebDavConfig, WebDavClient,
  type SyncPayload, type WebDavConfig,
} from "../storage/sync";
import { shareOrDownload } from "./shareExport";
import { ensembleStems, type EnsembleResult } from "../audio/ensemble";
import { makeStem, pcm16ToFloat, stemDurationSec, stemFloat } from "../audio/pcm16";
import {
  clearAppCaches, clearOpfsDir, measureStorage, type StorageReport,
} from "../storage/storageManager";
import {
  clearCachedLyrics, currentLineIndex, fetchLyrics, guessArtistTitle,
  loadCachedLyrics, saveCachedLyrics, transcriptToLyrics, type Lyrics,
} from "../audio/lyrics";
import {
  SHORTCUT_HELP, midiAvailable, resolveShortcut,
} from "./shortcuts";

type View = "studio" | "songs" | "library" | "youtube" | "settings";

interface StemState {
  stem: Stem;
  semitones: number;
  gain: number;
  /** Roadmap #12: pan -1..1, 3-band EQ dB, solo. */
  pan: number;
  eq: StemEq;
  solo: boolean;
  muted: boolean;
  /** Detached stems stay visible but are excluded from play + mix export. */
  detached: boolean;
  rendered: Float32Array | Int16Array | null;
  /** Cache key for `rendered`: effective semitones (own + transpose) @ tempo. */
  renderedKey?: string;
}

interface LogEntry { at: string; section: string; message: string; }
const LOG_SECTIONS = ["app", "separation", "download", "youtube", "settings", "errors"] as const;

const TASK_LABELS: Record<ModelTask, string> = {
  separation: "Stem separation",
  "voice-conversion": "Voice conversion",
  "pitch-dsp": "Pitch DSP",
  generation: "Generation",
  "prompt-isolation": "Prompt isolation",
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** Trailing debounce for search inputs (list rebuild per keystroke was
 *  synchronous DOM churn, worst on the 25-card model list). */
export function debounce(fn: () => void, ms = 100): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fn(); }, ms);
  };
}

const ANALYSIS_CACHE_KEY = "out-of-pitch:analysis";
function loadCachedAnalysis(songId: string): SongAnalysis | null {
  try {
    const map = JSON.parse(localStorage.getItem(ANALYSIS_CACHE_KEY) ?? "{}") as Record<string, SongAnalysis>;
    return map[songId] ?? null;
  } catch { return null; }
}
function saveCachedAnalysis(songId: string, analysis: SongAnalysis): void {
  try {
    const map = JSON.parse(localStorage.getItem(ANALYSIS_CACHE_KEY) ?? "{}") as Record<string, SongAnalysis>;
    map[songId] = analysis;
    localStorage.setItem(ANALYSIS_CACHE_KEY, JSON.stringify(map));
  } catch { /* cache is best-effort */ }
}

export class App {
  private root: HTMLElement;
  // Same bundle, two shells: GitHub Pages PWA vs Capacitor APK. Wording
  // follows the shell (Jon: UI must realize it is a mobile app).
  private nativeApp = isNativeApp();
  private words = platformWords(this.nativeApp);
  // Waveform peaks: stem PCM -> peaks (in-memory); original also OPFS.
  private peaksCache = new WeakMap<Float32Array | Int16Array, Float32Array>();
  private peaksPending = new WeakSet<Float32Array | Int16Array>();
  private waveformRaf: number | null = null;
  private waveformRafAt = 0;
  /** Waveform roots of the current render (cached; no per-tick query). */
  private waveformNodes: HTMLElement[] = [];
  /** Player-bar child refs of the current render, by data-player. */
  private playerRefs = new Map<string, HTMLElement>();
  private lastRenderedView: View | null = null;
  private renderQueued = false;
  /** LRU of stems holding a non-identity pitch/tempo render (cap 2:
   *  each is a full-song Float32 copy, ~85 MB for 4 min). */
  private renderedLru: StemState[] = [];
  private loopDraft: { a?: number; b?: number } = {};
  private store = new ModelStore();
  private settings: Settings = loadSettings();
  private catalog: AudioModel[] = [];
  private readyIds = new Set<string>();
  private view: View = "studio";
  private audioLibrary = new AudioLibrary();
  private songs: SavedSong[] = [];
  private selectedSongId: string | null = loadSelectedSongId();
  private source: SourceAudio | null = null;
  private stems: StemState[] = [];
  // Project save/load (roadmap #5): stems + mixer persist in OPFS so
  // reopening the app does not lose a separation. currentProjectId is
  // set after save/load so saving again updates the same project.
  private projectStore = new ProjectStore();
  private projects: ProjectMeta[] = [];
  private currentProjectId: string | null = null;
  private projectNameDraft: string | null = null;
  private savingProject = false;
  /** Model that produced the current stems (for project metadata). */
  private stemsModel: { id: string; name: string } | null = null;
  // Roadmap #13 A/B ensemble: B is a second separation of the same song
  // with another model. abMode picks what Stems preview plays; position
  // is kept across toggles (player.refresh restarts at same offset).
  private stemsB: StemState[] = [];
  private stemsBModel: { id: string; name: string } | null = null;
  private abMode: "a" | "b" | "ensemble" = "a";
  private ensembleCache: {
    a: StemState[]; b: StemState[]; result: EnsembleResult; states: StemState[];
  } | null = null;
  // Roadmap #18 storage manager (Settings): measured on demand.
  private storageReport: StorageReport | null = null;
  private storageMeasuring = false;
  // Roadmap #19 cloud sync (BYOK WebDAV; password device-local only).
  private webDav: WebDavConfig = loadWebDavConfig();
  private syncBusy = false;
  private syncNote = "";
  // Roadmap #7 music tools: detected key/BPM for the current song, a
  // global transpose offset (added to every stem's own pitch, so
  // per-stem offsets survive), and tempo (pitch-preserved render).
  private analysis: SongAnalysis | null = null;
  private analyzing = false;
  private transpose = 0;
  private tempo = 1;
  private originalRendered: { key: string; pcm: Float32Array } | null = null;
  // Real player (seek/pause/preview + Media Session for the phone's
  // music player). Engine owns the clock; this class renders its state.
  private player = new PlayerEngine({
    createContext: () => new AudioContext({ sampleRate: 44100 }) as unknown as AudioContextLike,
    getTracks: (mode) => this.playerTracks(mode),
    onChange: () => { this.syncMediaSession(); this.syncPlayerUi(); },
    onTick: () => this.syncPlayerUi(true),
    onTrackWindowEnd: (id) => this.onPreviewWindowEnd(id),
    onLoopRegionCleared: () => {
      this.loopDraft = {};
      this.status = "Loop region cleared (seeked outside it).";
      this.renderStatus();
    },
  });
  private syncMediaSession: () => void = () => undefined;
  // Roadmap #9 fast pitch preview: OLA window cache + full-quality
  // worker renders that crossfade in when ready.
  private previewCache = new PreviewCache();
  private pitchRenderClient: PitchRenderClient | null = null;
  private pitchPreviewTimer: ReturnType<typeof setTimeout> | null = null;
  private pitchPreviewPending = new Set<string>();
  private playerScrubbing = false;
  private status = "";
  private abort: AbortController | null = null;
  // Bug #5: Separate stayed tappable while a separation ran; a second tap
  // started a second engine and ORT failed with "Session already started".
  // These flags make busy state explicit in the UI (disabled controls,
  // Cancel only while something is actually running).
  private separating = false;
  private cancelling = false;
  /** Native failed even at eco: explicit Retry eco / Use web choice. */
  private nativeChoice: { modelId: string; reason: string } | null = null;
  private separatingModelId: string | null = null;
  private downloadingModel = false;
  private downloadingAudio = false;
  private installPrompt: { prompt(): Promise<void> } | null = null;
  private ytQuery = "";
  private ytResults: YoutubeSearchResult[] = [];
  private ytSearched = false;
  private log: LogEntry[] = loadPersistedLog();
  private separationStartedAt = 0;
  // Engine-phase clock for the ETA estimator, separate from the total
  // elapsed shown to Jon: loading/downloading before the engine starts
  // must not inflate the first segment's measured duration, and the
  // displayed elapsed must never reset to 0 when separation begins
  // (bug #8: "time jumped so much").
  private engineStartedAt = 0;
  private etaEstimator = new SegmentEtaEstimator();
  private perfConfig: PerfConfig = DEFAULT_PERF_CONFIG;
  private checkpoint: CheckpointMeta | null = loadCheckpointMeta();
  /** Orphaned native job (app killed mid-separation), offered in Studio. */
  private orphanNativeJob: NativeJobRecord | null = null;
  /** Companion discovery result (null = still searching). */
  private companionProbe: (CompanionProbe & { url?: string }) | null = null;
  private companionSearching = false;
  /** Newer release offered for self-update (APK banner), null = none. */
  private updateOffer: LatestRelease | null = null;
  private updateChecking = false;
  private updateLatest: string | null = null;
  private updateLastChecked: string | null = null;
  private playerCollapsed = false;
  // Latest known progress, rendered by the 1 s heartbeat between the
  // engine's (possibly minutes-apart) segment callbacks.
  private progress = { label: "", fraction: null as number | null, segmentIndex: 0, segmentCount: 0 };
  // Roadmap #11 batch queue: persisted metadata (survives reload;
  // a running item restarts honestly), sequential processing, results
  // auto-saved as projects. Selections are session state.
  // Roadmap #15 lyrics karaoke + #20 shortcuts.
  private lyrics: Lyrics | null = null;
  private lyricsQuery = { title: "", artist: "", album: "" };
  private lyricsLoading = false;
  private lyricsNote = "";
  private lyricsSyncOffset = 0;
  private lyricsLineEls: HTMLElement[] = [];
  private lyricsActiveIndex = -2;
  // v0.7.35: companion Whisper transcription fallback.
  private lyricsTranscribing = false;
  private lyricsLanguage: "auto" | "en" | "he" = "auto";
  private lyricsModel: "whisper-base" | "whisper-tiny" = "whisper-base";
  private lyricsAbort: AbortController | null = null;
  private selectedStemName: string | null = null;
  private shortcutsHelpOpen = false;
  private batchItems: BatchItem[] = loadBatchQueue();
  private batchRunning = false;
  private batchModelId: string | null = null;
  private batchRoute: BatchRoute = "auto";
  private stopHeartbeat: (() => void) | null = null;

  private startHeartbeat(label: string): void {
    this.stopHeartbeat?.();
    this.separationStartedAt = performance.now();
    this.engineStartedAt = 0;
    this.etaEstimator = new SegmentEtaEstimator();
    this.progress = { label, fraction: null, segmentIndex: 0, segmentCount: 0 };
    this.stopHeartbeat = startProgressHeartbeat(
      () => {
        const engineElapsedSec = this.engineStartedAt
          ? (performance.now() - this.engineStartedAt) / 1000 : 0;
        return {
          label: this.progress.label,
          fraction: this.etaEstimator.displayFraction(engineElapsedSec) ?? this.progress.fraction,
          segmentIndex: this.progress.segmentIndex, segmentCount: this.progress.segmentCount,
          elapsedSec: (performance.now() - this.separationStartedAt) / 1000,
          etaSec: this.engineStartedAt ? this.etaEstimator.etaSec(engineElapsedSec) : undefined,
        };
      },
      (status) => { this.status = status; this.renderStatus(); },
    );
  }

  private endHeartbeat(): void {
    this.stopHeartbeat?.();
    this.stopHeartbeat = null;
  }

  private addLog(section: string, message: string): void {
    this.log.push({ at: new Date().toISOString(), section, message });
    this.log = trimLog(this.log);
    persistLog(this.log);
  }

  constructor(root: HTMLElement) {
    this.root = root;
    this.addLog("app", logSessionHeader({
      version: APP_VERSION, nativeApp: this.nativeApp,
      userAgent: navigator.userAgent,
      deviceMemoryGb: (navigator as { deviceMemory?: number }).deviceMemory,
      hardwareConcurrency: navigator.hardwareConcurrency,
      crossOriginIsolated: globalThis.crossOriginIsolated ?? false,
    }));
    // Phone music player / lock-screen controls (guarded: not every
    // browser has Media Session).
    const session = "mediaSession" in navigator
      ? (navigator.mediaSession as unknown as MediaSessionLike) : null;
    this.syncMediaSession = wireMediaSession(
      this.player, session, `${import.meta.env.BASE_URL}icon-512.png`);
  }

  private playerTracks(mode: PreviewMode): PlayerTrack[] {
    const bufferScale = this.tempo === 1 ? 1 : 1 / this.tempo;
    if (mode === "original") {
      if (!this.source) return [];
      return [{
        pcm: this.renderOriginal(), sampleRate: this.source.sampleRate, gain: 1, bufferScale,
      }];
    }
    const states = this.activeStemStates();
    const anySolo = states.some((state) => state.solo);
    return states
      .filter((state) => isAudible(state, anySolo))
      .map((state) => ({
        id: state.stem.name,
        pcm: this.renderStem(state), sampleRate: state.stem.sampleRate,
        gain: state.gain, pan: state.pan, eq: state.eq, bufferScale,
      }));
  }

  /** Original song at the current tempo (pitch preserved), cached. */
  private renderOriginal(): Float32Array {
    if (!this.source) return new Float32Array(0);
    if (this.tempo === 1) return this.source.pcm;
    const key = `${this.source.title}@${this.tempo}`;
    if (this.originalRendered?.key !== key) {
      this.originalRendered = { key, pcm: timeStretchStereo(this.source.pcm, this.tempo) };
    }
    return this.originalRendered.pcm;
  }

  private invalidateRenders(): void {
    for (const state of this.stems) { state.rendered = null; state.renderedKey = undefined; }
    this.originalRendered = null;
    this.previewCache.invalidate();
  }

  private stemMix(state: StemState): { pan: number; eq: StemEq; solo: boolean } {
    return { pan: state.pan, eq: state.eq, solo: state.solo };
  }

  /**
   * Roadmap #9: pitch slider moved. Debounce 60 ms, then swap in a
   * fast OLA preview window around the playhead (crossfade, position
   * kept) and start the full-quality worker render; when that lands
   * it crossfades in. Audible latency ~= debounce + ~10-60 ms window
   * render + 40 ms crossfade.
   */
  private schedulePitchPreview(state: StemState): void {
    this.pitchPreviewPending.add(state.stem.name);
    if (this.pitchPreviewTimer) clearTimeout(this.pitchPreviewTimer);
    this.pitchPreviewTimer = setTimeout(() => {
      this.pitchPreviewTimer = null;
      const names = [...this.pitchPreviewPending];
      this.pitchPreviewPending.clear();
      for (const name of names) {
        const st = this.stems.find((x) => x.stem.name === name);
        if (st) this.applyPitchPreview(st);
      }
    }, 60);
  }

  private applyPitchPreview(state: StemState): void {
    const effective = state.semitones + this.transpose;
    const key = `${effective}@${this.tempo}`;
    if (state.rendered && state.renderedKey === key) {
      // Full render already cached for this pitch: swap it directly.
      if (this.player.mode === "stems" && this.player.state === "playing") {
        this.player.replaceTrack(this.stemTrack(state, state.rendered));
      }
      return;
    }
    if (this.player.mode === "stems" && this.player.state === "playing" &&
        isAudible(state, this.stems.some((x) => x.solo))) {
      const durationSec = stemDurationSec(state.stem);
      const window = planPreviewWindow(this.player.positionSec(), durationSec);
      const cacheKey = PreviewCache.key(state.stem.name, effective, this.tempo, window.startSec);
      let hit = this.previewCache.get(cacheKey);
      if (!hit) {
        const started = performance.now();
        const pcm = renderPreviewWindow(state.stem.pcm16, state.stem.sampleRate, effective, this.tempo, window);
        hit = { pcm, window };
        this.previewCache.set(cacheKey, hit);
        this.addLog("app", `pitch preview ${state.stem.name} ${effective}st window ` +
          `${window.startSec.toFixed(1)}-${window.endSec.toFixed(1)}s rendered in ` +
          `${Math.round(performance.now() - started)}ms`);
      }
      const swapped = this.player.replaceTrack({
        ...this.stemTrack(state, hit.pcm),
        startOffsetSec: hit.window.startSec,
      });
      if (swapped) {
        this.status = "Fast pitch preview playing — full quality rendering in the background…";
        this.renderStatus();
      }
    }
    this.scheduleFullPitchRender(state);
  }

  private stemTrack(state: StemState, pcm: Float32Array | Int16Array): PlayerTrack {
    return {
      id: state.stem.name, pcm, sampleRate: state.stem.sampleRate,
      gain: state.gain, pan: state.pan, eq: state.eq,
      bufferScale: this.tempo === 1 ? 1 : 1 / this.tempo,
    };
  }

  /** Full phase-vocoder render in a worker; crossfades in when ready. */
  private scheduleFullPitchRender(state: StemState): void {
    const effective = state.semitones + this.transpose;
    const key = `${effective}@${this.tempo}`;
    if (state.rendered && state.renderedKey === key) return;
    this.pitchRenderClient ??= new PitchRenderClient();
    const client = this.pitchRenderClient;
    void client.render(state.stem.name, stemFloat(state.stem), effective, this.tempo)
      .then((pcm) => {
        if (!pcm) return; // superseded by a newer pitch, or worker failed
        if (!this.stems.includes(state)) return;
        if (`${state.semitones + this.transpose}@${this.tempo}` !== key) return;
        state.rendered = pcm;
        state.renderedKey = key;
        this.addLog("app", `pitch full render ${state.stem.name} ${effective}st ready (${client.transport})`);
        if (this.player.mode === "stems" && this.player.state === "playing" &&
            isAudible(state, this.stems.some((x) => x.solo))) {
          if (this.player.replaceTrack(this.stemTrack(state, pcm))) {
            this.status = "Full-quality pitch render playing.";
            this.renderStatus();
          }
        }
      });
  }

  /** Preview window ran out before the full render landed: chain. */
  private onPreviewWindowEnd(id: string): void {
    const state = this.stems.find((x) => x.stem.name === id);
    if (!state) return;
    const key = `${state.semitones + this.transpose}@${this.tempo}`;
    if (state.rendered && state.renderedKey === key) {
      this.player.replaceTrack(this.stemTrack(state, state.rendered));
    } else {
      this.applyPitchPreview(state);
    }
  }

  /** New song: music tools reset, then auto-analyze (cached per song). */
  private resetMusicTools(autoAnalyze = true): void {
    this.resetLyricsForSong();
    this.analysis = null;
    this.transpose = 0;
    this.tempo = 1;
    this.originalRendered = null;
    void this.player.setRate(1);
    if (autoAnalyze) this.scheduleAnalysis();
  }

  private scheduleAnalysis(): void {
    const source = this.source;
    if (!source) return;
    const cached = this.selectedSongId ? loadCachedAnalysis(this.selectedSongId) : null;
    if (cached) { this.analysis = cached; return; }
    this.analyzing = true;
    // Deferred so the song UI paints first; analysis is ~1 s on desktop,
    // a few seconds on the phone, capped at 90 s of audio.
    setTimeout(() => {
      if (this.source !== source) return;
      this.analysis = analyzeSong(source.pcm, source.sampleRate);
      this.analyzing = false;
      if (this.selectedSongId) saveCachedAnalysis(this.selectedSongId, this.analysis);
      this.addLog("app", `analysis bpm=${this.analysis.bpm} key=${this.analysis.key?.name}`);
      this.render();
    }, 60);
  }

  private analyzeNow(): void {
    if (this.analyzing) return;
    const pcm = this.source?.pcm ?? this.stemMixPcm();
    const sampleRate = this.source?.sampleRate ?? this.stems[0]?.stem.sampleRate;
    if (!pcm || !sampleRate) return;
    this.analyzing = true;
    this.render();
    setTimeout(() => {
      this.analysis = analyzeSong(pcm, sampleRate);
      this.analyzing = false;
      if (this.selectedSongId && this.source) saveCachedAnalysis(this.selectedSongId, this.analysis);
      this.addLog("app", `analysis bpm=${this.analysis.bpm} key=${this.analysis.key?.name}`);
      this.render();
    }, 30);
  }

  private stemMixPcm(): Float32Array | null {
    if (!this.stems.length) return null;
    const mix = new Float32Array(this.stems[0].stem.pcm16.length);
    const scale = 1 / (32768 * this.stems.length);
    for (const state of this.stems) {
      const pcm16 = state.stem.pcm16;
      const n = Math.min(mix.length, pcm16.length);
      for (let i = 0; i < n; i++) mix[i] += pcm16[i] * scale;
    }
    return mix;
  }

  /** Mixer edits apply live: restart stems preview at the same position. */
  private refreshPlayerIfStems(): void {
    if (this.player.mode === "stems") void this.player.refresh();
  }

  /** Stem set Stems preview plays right now (roadmap #13). */
  private activeStemStates(): StemState[] {
    if (this.abMode === "b" && this.stemsB.length) return this.stemsB;
    if (this.abMode === "ensemble" && this.stemsB.length) {
      return this.ensembleStates();
    }
    return this.stems;
  }

  /** Gain-aligned average states, mixer settings synced from A. */
  private ensembleStates(): StemState[] {
    if (!this.ensembleCache ||
        this.ensembleCache.a !== this.stems ||
        this.ensembleCache.b !== this.stemsB) {
      const result = ensembleStems(
        this.stems.map((st) => st.stem), this.stemsB.map((st) => st.stem));
      const states = result.stems.map((stem, i) => ({
        stem, semitones: this.stems[i].semitones, gain: this.stems[i].gain,
        pan: this.stems[i].pan, eq: this.stems[i].eq, solo: this.stems[i].solo,
        muted: this.stems[i].muted, detached: this.stems[i].detached,
        rendered: null,
      }));
      this.ensembleCache = { a: this.stems, b: this.stemsB, result, states };
    }
    // Mixer edits on A apply to the ensemble live.
    this.ensembleCache.states.forEach((state, i) => {
      const a = this.stems[i];
      if (!a) return;
      state.semitones = a.semitones; state.gain = a.gain; state.pan = a.pan;
      state.eq = a.eq; state.solo = a.solo; state.muted = a.muted;
      state.detached = a.detached;
    });
    return this.ensembleCache.states;
  }

  private setAbMode(mode: "a" | "b" | "ensemble"): void {
    this.abMode = mode;
    const label = mode === "a" ? `A (${this.stemsModel?.name ?? "current"})`
      : mode === "b" ? `B (${this.stemsBModel?.name ?? "second model"})`
      : "ensemble average of A and B";
    this.status = `Previewing ${label} — position kept.`;
    this.addLog("app", `ab preview=${mode}`);
    if (this.player.mode !== "stems") void this.player.setMode("stems");
    else void this.player.refresh();
    this.render();
  }

  private discardB(note: string): void {
    this.stemsB = [];
    this.stemsBModel = null;
    this.ensembleCache = null;
    this.abMode = "a";
    this.status = note;
    this.refreshPlayerIfStems();
    this.render();
  }

  /** Accept a finished separation as A (default) or as the B set (#13). */
  private acceptStems(
    stems: Stem[],
    model: { id: string; name: string },
    asB: boolean,
  ): void {
    const states = stems.map((stem) => ({
      stem, semitones: 0, gain: 1, pan: 0, eq: { low: 0, mid: 0, high: 0 },
      solo: false, muted: false, detached: false, rendered: null,
    }));
    if (asB) {
      this.stemsB = states;
      this.stemsBModel = model;
      this.ensembleCache = null;
      this.abMode = "b";
    } else {
      this.stems = states;
      this.stemsModel = model;
      this.stemsB = [];
      this.stemsBModel = null;
      this.ensembleCache = null;
      this.abMode = "a";
      this.currentProjectId = null;
      this.projectNameDraft = null;
    }
  }

  /**
   * Peaks for a PCM buffer, or null while computing (chunked, then a
   * re-render swaps the placeholder for the real waveform). Original
   * song peaks round-trip through the OPFS cache keyed by song id.
   */
  private ensurePeaks(pcm: Float32Array | Int16Array, songId?: string | null): Float32Array | null {
    const cached = this.peaksCache.get(pcm);
    if (cached) return cached;
    if (!this.peaksPending.has(pcm)) {
      this.peaksPending.add(pcm);
      void (async () => {
        let peaks = songId ? await loadCachedPeaks(songId) : null;
        if (!peaks) {
          peaks = await computePeaks(pcm);
          if (songId) void saveCachedPeaks(songId, peaks);
        }
        this.peaksCache.set(pcm, peaks);
        this.peaksPending.delete(pcm);
        this.scheduleRender(); // batch: 5 stems finishing = 1 render
      })();
    }
    return null;
  }

  private applyLoopRegion(region: LoopRegion | null): void {
    this.loopDraft = region ? { a: region.startSec, b: region.endSec } : {};
    this.status = region
      ? `Loop region ${formatTime(region.startSec)}–${formatTime(region.endSec)} — playback wraps there.`
      : "Loop region cleared.";
    void this.player.setLoopRegion(region).then(() => this.syncPlayerUi());
    this.renderStatus();
    this.syncPlayerUi();
  }

  async init(): Promise<void> {
    // Capture Chrome's install prompt so we can offer a real Install button.
    // Firefox Android does not fire this and only offers a home-screen
    // shortcut for PWAs (browser limitation, bug #2) — the button simply
    // won't appear there.
    if (!this.nativeApp) window.addEventListener("beforeinstallprompt", (event) => {
      event.preventDefault();
      this.installPrompt = event as unknown as { prompt(): Promise<void> };
      this.render();
    });
    document.addEventListener("keydown", (event) => this.onShortcut(event));
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) { this.syncPlayerUi(); }
      else this.ensureWaveformRaf(); // stops rAF while hidden
    });
    this.perfConfig = await loadPerfConfig(this.settings.perfOverrides);
    await this.loadCatalog();
    this.songs = this.audioLibrary.list();
    this.projects = this.projectStore.list();
    // Restore the previously selected song so reloads / model switches
    // never lose it (bug #1: song was memory-only and unselectable).
    const saved = this.songs.find((s) => s.id === this.selectedSongId);
    if (saved) await this.loadSong(saved, { keepStems: false, quiet: true });
    if (this.checkpoint) {
      const c = this.checkpoint;
      this.status = `Interrupted separation found: "${c.songTitle}" with ${c.modelName}, ` +
        `segment ${c.segmentIndex}/${c.segmentCount} done. Resume in Studio, or discard it there.`;
      this.addLog("separation", `checkpoint offered ${c.modelId} segment ${c.segmentIndex}/${c.segmentCount}`);
    }
    const queuedBatch = batchSummary(this.batchItems).queued;
    if (queuedBatch && !this.checkpoint) {
      this.status = `${queuedBatch} batch separation(s) queued from before — ` +
        `start the queue in the Songs tab (plug in first for a long batch).`;
    }
    this.render();
    // Non-blocking: fresh APK/PWA storage defaults to local separation,
    // so a running companion must be found without hunting in Settings.
    void this.detectCompanion();
    // APK self-update offer: once per launch, non-blocking, silent on
    // network failure. The PWA updates via the service-worker banner.
    if (this.nativeApp && this.settings.autoUpdateCheck) void this.checkForUpdate(false);
    if (this.nativeApp) void this.checkOrphanNativeJobs();
  }

  /**
   * Check GitHub Releases for a newer version. Auto-check (APK start)
   * only surfaces the dismissible banner and stays silent otherwise;
   * manual check (Settings) always reports the outcome.
   */
  private async checkForUpdate(manual: boolean): Promise<void> {
    if (this.updateChecking) return;
    this.updateChecking = true;
    if (manual) this.render();
    try {
      const release = await fetchLatestRelease();
      this.updateLatest = release?.version ?? null;
      this.updateLastChecked = new Date().toLocaleTimeString();
      const decision = decideUpdate(APP_VERSION, release,
        manual ? null : loadDismissedUpdateVersion());
      this.addLog("app",
        `update check current=v${APP_VERSION} latest=${release ? `v${release.version}` : "none"} ` +
        `offer=${decision.offer} (${decision.reason})`);
      if (decision.offer && release) {
        this.updateOffer = release;
        if (manual) {
          this.status = `out-of-pitch v${release.version} is available — tap Update in the banner above.`;
        }
        this.render();
      } else if (manual) {
        this.status = release && decision.reason.includes("dismissed")
          ? `out-of-pitch v${release.version} is available (offer dismissed earlier) — ` +
            `download it from ${release.pageUrl}.`
          : `You're on the latest version (v${APP_VERSION}).`;
        this.render();
      }
    } catch (err) {
      this.addLog("app", `update check failed: ${err instanceof Error ? err.message : String(err)}`);
      if (manual) {
        this.status = `Update check failed (${err instanceof Error ? err.message : String(err)}). ` +
          `You're on v${APP_VERSION}; try again when online.`;
        this.render();
      }
    } finally {
      this.updateChecking = false;
      if (manual) this.render();
    }
  }

  /**
   * v0.7.34: a native separation interrupted by an app kill leaves its
   * staged song + job record on disk. Offer resume/restart in Studio
   * (segments restart; finished stems read back directly).
   */
  private async checkOrphanNativeJobs(): Promise<void> {
    const plugin = nativePlugin();
    if (!plugin) return;
    try {
      const jobs = await listOrphanNativeJobs(plugin);
      if (!jobs.length) return;
      this.orphanNativeJob = jobs[0];
      const job = jobs[0];
      this.addLog("separation",
        `orphan native job ${job.jobId} state=${job.state} model=${job.modelId} ` +
        `segment ${job.segmentIndex}/${job.segmentCount} resumable=${nativeJobResumable(job)}`);
      if (!this.checkpoint) {
        this.status = `Interrupted native separation found: "${job.songTitle || "song"}" ` +
          `with ${job.modelName || job.modelId}. Resume or discard it in Studio.`;
      }
      this.render();
    } catch (err) {
      this.addLog("separation",
        `orphan native job check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async resumeOrphanNativeJob(): Promise<void> {
    const job = this.orphanNativeJob;
    const plugin = nativePlugin();
    if (!job || !plugin || this.separating) return;
    this.separating = true;
    this.abort = new AbortController();
    this.progress = { label: `Resuming native separation — "${job.songTitle || "song"}" ` +
      `with ${job.modelName || job.modelId} (segments restart)…`,
      fraction: 0, segmentIndex: 0, segmentCount: job.segmentCount };
    this.render();
    try {
      const { stems, meta } = await resumeNativeJob(plugin, job,
        (fraction, detail) => {
          this.progress.fraction = fraction;
          if (detail) {
            this.progress.segmentIndex = detail.segmentIndex;
            this.progress.segmentCount = detail.segmentCount;
          }
          this.renderStatus();
        }, this.abort.signal);
      this.orphanNativeJob = null;
      this.acceptStems(stems,
        { id: job.modelId, name: job.modelName || job.modelId }, false);
      this.stemsModel = { id: job.modelId, name: job.modelName || job.modelId };
      void this.player.setMode("stems");
      this.status = `Resumed separation ready: ${stems.map((s) => stemLabel(s.name)).join(", ")} ` +
        `(${meta.provider}, ${meta.threads} threads, ${meta.segmentMsMedian}ms/segment).`;
      this.addLog("separation",
        `orphan native job resumed ${job.jobId} provider=${meta.provider} segmentMsMedian=${meta.segmentMsMedian}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.status = message.includes("cancelled")
        ? "Resume cancelled — the interrupted job is still saved; resume or discard it in Studio."
        : `Resume failed: ${message} The job record is kept — retry or discard it in Studio.`;
      this.addLog("errors", `orphan native resume failed: ${message}`);
    } finally {
      this.separating = false;
      this.render();
    }
  }

  /**
   * Roadmap #6: discover the companion on start (and from Settings >
   * Find companion) — configured URL plus loopback ports 8787-8790, in
   * parallel, non-blocking. Found elsewhere -> companionUrl updates and
   * persists. Reachable + no explicit compute mode choice -> switch to
   * companion and say so. Explicit local is kept. Always logged.
   */
  private async detectCompanion(manual = false): Promise<void> {
    if (this.companionSearching) return;
    this.companionSearching = true;
    if (manual) { this.companionProbe = null; this.render(); }
    try {
      const discovery = await discoverCompanion(this.settings.companionUrl);
      const decision = decideDiscovery(
        this.settings.companionUrl, this.settings.computeMode,
        this.settings.computeModeExplicit, discovery);
      this.companionProbe = discovery.found
        ? { reachable: true, version: discovery.found.version, url: discovery.found.url }
        : { reachable: false };
      this.addLog("companion",
        `discovery probed=${discovery.probed.join(",")} ` +
        `found=${discovery.found ? `${discovery.found.url} v${discovery.found.version ?? "?"}` : "none"} ` +
        `url=${decision.companionUrl}${decision.urlChanged ? " (updated)" : ""} ` +
        `mode=${decision.mode} (${decision.reason})`);
      if (decision.urlChanged || decision.switched) {
        this.settings.companionUrl = decision.companionUrl;
        this.settings.computeMode = decision.mode;
        saveSettings(this.settings);
      }
      if (discovery.found && (decision.switched || decision.urlChanged || manual)) {
        this.status = decision.mode === "companion"
          ? `Companion found at ${discovery.found.url} (v${discovery.found.version ?? "?"}) — separation will run there. ` +
            `Change it in Settings > Where separation runs.`
          : `Companion found at ${discovery.found.url} (v${discovery.found.version ?? "?"}) — ` +
            `keeping your explicit This-device choice. Switch in Settings > Where separation runs.`;
        this.render();
      } else if (manual) {
        this.status = `Companion not found on localhost:8787-8790 — ${this.words.companionStartHint}.`;
        this.render();
      } else if (this.view === "settings") {
        this.render();
      }
    } finally {
      this.companionSearching = false;
    }
  }

  /** Decode a saved song into the Studio. Selecting a song never touches the model choice. */
  private async loadSong(song: SavedSong, opts: { keepStems: boolean; quiet?: boolean }): Promise<boolean> {
    const blob = await this.audioLibrary.load(song.id);
    if (!blob) {
      if (!opts.quiet) this.status = `"${song.title}" is in the list but its audio is missing from storage — upload it again.`;
      return false;
    }
    try {
      this.source = await decodeAudioFile(blob, song.title, song.origin);
      if (!opts.keepStems) { this.stems = []; this.stemsB = []; this.stemsBModel = null; this.abMode = "a"; this.ensembleCache = null; }
      this.player.load(song.title, this.source.durationSec);
      if (opts.keepStems && this.stems.length) void this.player.setMode("stems");
      this.selectedSongId = song.id;
      saveSelectedSongId(song.id);
      if (!opts.keepStems) this.resetMusicTools();
      if (!opts.quiet) {
        this.status = `Selected "${song.title}" (${this.source.durationSec.toFixed(1)}s). Pick a separation model below — switching models keeps this song.`;
      }
      return true;
    } catch (err) {
      if (!opts.quiet) this.status = `Could not decode "${song.title}": ${err instanceof Error ? err.message : String(err)}`;
      return false;
    }
  }

  /** Save freshly uploaded/fetched audio to the library and select it. */
  private async saveAndSelect(blob: Blob, title: string, origin: string, sourceKey?: string): Promise<void> {
    this.source = await decodeAudioFile(blob, title, origin);
    this.stems = [];
    this.player.load(title, this.source.durationSec);
    try {
      const song = await this.audioLibrary.add(blob, title, origin, this.source.durationSec, sourceKey);
      this.songs = this.audioLibrary.list();
      this.selectedSongId = song.id;
      saveSelectedSongId(song.id);
    } catch (err) {
      // Quota etc.: song still usable this session, just not re-selectable later.
      this.status = `Loaded, but could not save to the song library (${err instanceof Error ? err.message : String(err)}). It will not survive ${this.words.surviveRestart}.`;
    }
    this.resetMusicTools();
  }

  private async loadCatalog(): Promise<void> {
    let models: AudioModel[] = [];
    try {
      const response = await fetch(`${import.meta.env.BASE_URL}models.csv`);
      const parsed = parseModelCsv(await response.text());
      models = parsed.models;
      if (parsed.errors.length) console.warn("Bundled catalog:", parsed.errors);
    } catch (err) {
      this.status = `Could not load bundled models.csv: ${String(err)}`;
    }
    const imported = loadImportedCsv();
    if (imported) models = mergeCatalog(models, parseModelCsv(imported).models);
    this.catalog = models;
    await this.refreshReady();
  }

  private async refreshReady(): Promise<void> {
    this.readyIds.clear();
    for (const model of this.catalog) {
      if (await this.store.isReady(model)) this.readyIds.add(model.id);
    }
  }

  private activeModel(task: ModelTask): AudioModel | undefined {
    const active = loadActiveModels()[task];
    const chosen = this.catalog.find((m) => m.id === active);
    // Bug #5: older builds let an engine-pending model (e.g. HTDemucs) be
    // stored as the active separation model; after updating, the Studio
    // stayed stuck on a model that cannot run. Fall back to a runnable
    // one (prefer already-downloaded) instead of honouring the dead pick.
    if (task === "separation" && chosen && !isSelectableSeparation(chosen)) {
      const runnable = this.catalog.filter((m) => m.task === task && isSelectableSeparation(m));
      return runnable.find((m) => this.readyIds.has(m.id)) ?? runnable[0] ?? chosen;
    }
    // Default suggestion (v0.7.38): Kim Vocal 2 — cleanest native
    // vocals. Voc_FT_4x (pruned, treble cut ~11.8 kHz) was oversold
    // as default; it stays as the fast/lower-quality option. An
    // explicit saved pick is never overridden (banner below instead).
    return chosen
      ?? (task === "separation" ? this.catalog.find((m) => m.id === "kim-vocal-2") : undefined)
      ?? this.catalog.find((m) => m.task === task && isRunnable(m.engine));
  }

  // ---------- download policy ----------
  private async ensureDownloaded(model: AudioModel): Promise<boolean> {
    if (this.readyIds.has(model.id)) return true;
    if (this.downloadingModel) {
      this.status = "A model download is already running — wait for it to finish (Cancel in the Studio stops it).";
      this.render();
      return false;
    }
    if (this.separating && this.separatingModelId !== model.id) {
      // Called from the Library mid-separation: starting a download would
      // steal the shared AbortController, so Cancel would stop the wrong
      // job. runSeparation's own ensureDownloaded call (same model id) is
      // the one legitimate path while `separating` is set.
      this.status = "Separation is running — model downloads wait until it finishes or is cancelled.";
      this.render();
      return false;
    }
    if (isCompanionModel(model)) {
      this.status = `${model.name} runs on your companion — its weights (${modelSizeLabel(model)}) ` +
        `download there on first run, nothing to download in ${this.words.here}. License: ${model.license}.`;
      this.render();
      return false;
    }
    if (model.files.length === 0) {
      this.status = `${model.name} (${modelSizeLabel(model)}): ` +
        `engine not wired up yet, so there is nothing to download/run here today. Your song stays selected — pick Spleeter or MDX-Net to separate now.`;
      this.render();
      return false;
    }
    const size = modelSizeLabel(model);
    if (this.settings.downloadPolicy === "never") {
      this.status = `Downloads are off in Settings. ${model.name} is ${size}.`;
      this.render();
      return false;
    }
    if (this.settings.downloadPolicy === "ask") {
      const ok = await confirmDialog(`Download ${model.name}?`,
        `Size: ${size}\nLicense: ${model.license}`);
      if (!ok) {
        this.status = `Download of ${model.name} cancelled — nothing was downloaded.`;
        this.render();
        return false;
      }
    }
    this.abort = new AbortController();
    this.downloadingModel = true;
    this.render();
    try {
      await this.store.download(model, (done, total, fileName) => {
        this.status = `Downloading ${model.name} — ${fileName}: ${sizeLabel(done)}${total ? ` / ${sizeLabel(total)}` : ""}`;
        this.renderStatus();
      }, this.abort.signal);
      this.readyIds.add(model.id);
      this.status = `${model.name} downloaded and verified.`;
      return true;
    } catch (err) {
      this.status = this.abort?.signal.aborted
        ? `Download of ${model.name} cancelled.`
        : `Download failed: ${err instanceof Error ? err.message : String(err)}`;
      return false;
    } finally {
      this.downloadingModel = false;
      this.render();
    }
  }

  // ---------- rendering ----------
  private renderStatus(): void {
    const node = this.root.querySelector(".status");
    if (node) node.textContent = this.status;
  }

  /** Coalesce bursts of render requests into one (peaks-ready etc). */
  private scheduleRender(): void {
    if (this.renderQueued) return;
    this.renderQueued = true;
    queueMicrotask(() => { this.renderQueued = false; this.render(); });
  }

  private render(): void {
    // Scroll preservation (Jon 2026-12-25: page jumps bottom->top):
    // replaceChildren momentarily collapses document height, so the
    // browser clamps scrollY to 0. Capture + restore on same-view
    // renders; a real view change still starts at the top.
    const viewChanged = this.view !== this.lastRenderedView;
    const scrollY = viewChanged ? 0 : window.scrollY;
    document.documentElement.style.setProperty("--accent", this.settings.accent);
    document.documentElement.classList.toggle("no-anim", !this.settings.animations);
    disposeWaveformsIn(this.root); // ResizeObservers of outgoing waveforms
    this.root.replaceChildren();
    const header = el("header", "app-header");
    header.append(el("h1", "", "out-of-pitch"), el("p", "tagline", `${this.words.tagline} · v${APP_VERSION}`));
    if (this.installPrompt) {
      const install = el("button", "primary install-btn", "Install app");
      install.onclick = async () => {
        await this.installPrompt?.prompt();
        this.installPrompt = null;
        this.render();
      };
      header.append(install);
    }
    const nav = el("nav", "tabs");
    const labels: Record<View, string> = { studio: "Studio", songs: "Songs", library: "Models", youtube: "YouTube", settings: "Settings" };
    (["studio", "songs", "library", "youtube", "settings"] as View[]).forEach((view) => {
      const button = el("button", view === this.view ? "tab active" : "tab", labels[view]);
      button.onclick = () => { this.view = view; this.render(); };
      nav.append(button);
    });
    const main = el("main");
    // Entrance animation only when the view actually changed.
    if (this.view !== this.lastRenderedView) main.classList.add("view-enter");
    this.lastRenderedView = this.view;
    if (this.view === "studio") main.append(this.studioView());
    if (this.view === "songs") main.append(this.songsView());
    if (this.view === "library") main.append(this.libraryView());
    if (this.view === "youtube") main.append(this.youtubeView());
    if (this.view === "settings") main.append(this.settingsView());
    const status = el("div", "status", this.status);
    status.setAttribute("role", "status");
    this.root.append(header, nav, status);
    if (this.updateOffer) {
      const offer = this.updateOffer;
      const banner = el("div", "update-offer");
      banner.setAttribute("role", "status");
      banner.append(el("span", "",
        `out-of-pitch v${offer.version} is available (you're on v${APP_VERSION}).`));
      const update = el("button", "primary", "Update");
      update.onclick = () => {
        // APK: system download + install prompt (in-place, stable
        // signing; no install permission needed). PWA: release page —
        // the web version itself updates via the reload banner.
        const url = this.nativeApp ? (offer.apkUrl ?? offer.pageUrl) : offer.pageUrl;
        window.open(url, "_blank", "noopener");
        this.addLog("app", `update offer accepted v${offer.version} -> ${url}`);
      };
      const later = el("button", "", "Later");
      later.onclick = () => {
        saveDismissedUpdateVersion(offer.version);
        this.updateOffer = null;
        this.addLog("app", `update offer dismissed v${offer.version}`);
        this.render();
      };
      banner.append(update, later);
      this.root.append(banner);
    }
    if (this.shortcutsHelpOpen) this.root.append(this.shortcutsHelpView());
    if (this.source || this.stems.length) this.root.append(this.playerBar());
    this.root.append(main);
    // Cache refs once per render; tick/rAF paths never query the DOM.
    this.waveformNodes = [...this.root.querySelectorAll<HTMLElement>("[data-waveform]")];
    this.playerRefs.clear();
    this.root.querySelectorAll<HTMLElement>("[data-player]").forEach((node) => {
      if (node.dataset.player) this.playerRefs.set(node.dataset.player, node);
    });
    this.syncWaveforms();
    if (scrollY > 0) {
      window.scrollTo(0, scrollY);
      // Waveform canvases/peaks can change height a frame later.
      requestAnimationFrame(() => {
        if (Math.abs(window.scrollY - scrollY) > 2) window.scrollTo(0, scrollY);
      });
    }
  }

  // ---------- Studio ----------
  private studioView(): HTMLElement {
    const section = el("section", "card");
    section.append(el("h2", "", "Studio — separate, then pitch each stem"));

    // 1) Song selector — separate from the model selector (bug #1).
    //    Uploaded/fetched songs persist in OPFS and stay selectable across
    //    model switches, view switches, and reloads.
    section.append(el("h3", "", "1 · Song"));
    if (this.songs.length) {
      const songPicker = createPicker({
        disabled: this.separating || this.downloadingAudio,
        ariaLabel: "Saved songs (already uploaded)",
        value: this.selectedSongId ?? "",
        placeholder: "— select a saved song —",
        options: this.songs.map((song) => ({
          value: song.id,
          label: song.title,
          hint: `${sizeLabel(song.sizeBytes)}${song.durationSec ? ` · ${song.durationSec.toFixed(0)}s` : ""} · ${song.origin}`,
        })),
        onChange: async (value) => {
          const song = this.songs.find((x) => x.id === value);
          if (!song) return;
          if (song.id === this.selectedSongId && this.source) {
            this.status = `"${song.title}" is already selected.`;
            this.render();
            return;
          }
          this.status = `Loading "${song.title}"…`;
          this.renderStatus();
          await this.loadSong(song, { keepStems: false });
          this.render();
        },
      });
      const songLabel = el("div", "field", `Saved songs — already uploaded (${this.songs.length}${this.audioLibrary.persistent ? ", kept on this device" : `, ${this.words.noStorage}`})`);
      songLabel.append(songPicker);
      section.append(songLabel);
      if (this.selectedSongId) {
        const remove = el("button", "", "Remove selected song from library");
        remove.disabled = this.separating || this.downloadingAudio;
        remove.onclick = async () => {
          const song = this.songs.find((s) => s.id === this.selectedSongId);
          await this.audioLibrary.delete(this.selectedSongId!);
          this.songs = this.audioLibrary.list();
          this.selectedSongId = null;
          this.source = null;
          this.stems = [];
          this.resetMusicTools(false);
          this.player.load("", 0);
          this.status = song ? `Removed "${song.title}" from the saved songs.` : "Song removed.";
          this.render();
        };
        section.append(remove);
      }
    } else {
      section.append(el("p", "meta", `No saved songs yet — upload one below and it will stay here, selectable, even after switching models or ${this.words.afterRestart}.`));
    }

    const uploadLabel = el("div", "field", "…or upload a new music file");
    uploadLabel.append(createFileButton({
      disabled: this.separating || this.downloadingAudio,
      label: "Upload a music file…",
      accept: "audio/*,.wav,.mp3,.flac,.ogg,.opus,.m4a,.webm",
      onFile: async (file) => {
        this.status = `Decoding ${file.name}…`;
        this.render();
        try {
          await this.saveAndSelect(file, file.name, `upload · ${sizeLabel(file.size)}`);
          if (!this.status.startsWith("Loaded, but")) {
            this.status = `Loaded and saved "${file.name}": ${this.source!.durationSec.toFixed(1)}s, decoded to 44.1 kHz stereo. It is now in Saved songs above.`;
          }
        } catch (err) {
          this.status = `Could not decode that file: ${err instanceof Error ? err.message : String(err)}`;
        }
        this.render();
      },
    }));
    section.append(uploadLabel);

    if (this.source) {
      section.append(el("p", "meta", `Selected song: ${this.source.title} · ${this.source.origin} · ${this.source.durationSec.toFixed(1)}s @ ${(this.source.sampleRate / 1000).toFixed(1)} kHz`));
    }
    if (this.source || this.stems.length) section.append(this.musicToolsView());
    if (this.source || this.stems.length) section.append(this.lyricsView());

    // 2) Model selector — switching it must never clear the song/stems.
    section.append(el("h3", "", "2 · Separation model"));
    const separationModels = this.catalog.filter((m) => m.task === "separation");
    const groupOrder = ["Vocals / instrumental", "Fast vocals (lower quality)",
      "Karaoke — lead / backing vocals", "Instrumental — karaoke backing",
      "4-stem — drums / bass / other / vocals"];
    const runnable = separationModels.filter((m) => isRunnable(m.engine))
      .sort((a, b) => groupOrder.indexOf(modelPurposeGroup(a)) -
        groupOrder.indexOf(modelPurposeGroup(b)));
    const companionQuality = separationModels.filter((m) => isCompanionModel(m));
    const pending = separationModels.filter((m) => !isSelectableSeparation(m));
    const active = this.activeModel("separation");
    // Bug #3: runnable and catalogued-only models were mixed in one native
    // dropdown, so most entries looked broken. Now: custom in-app picker,
    // runnable models selectable, the rest grouped below, disabled, with
    // the reason and size visible before you tap anything.
    const modelPicker = createPicker({
      disabled: this.separating,
      ariaLabel: "Separation model",
      value: active?.id ?? "",
      placeholder: "— select a separation model —",
      options: [
        ...runnable.map((model) => ({
          value: model.id,
          label: model.name,
          hint: `${modelSizeLabel(model)}${model.stems?.length ? ` · ${model.stems.map(stemLabel).join("/")}` : ""}${this.readyIds.has(model.id) ? " · downloaded" : ""}`,
          group: `${this.words.worksGroup} · ${modelPurposeGroup(model)}`,
        })),
        ...companionQuality.map((model) => ({
          value: model.id,
          label: model.name,
          hint: `runs on your companion · first run downloads ${modelSizeLabel(model)} there` +
            `${model.stems?.length ? ` · ${model.stems.join("/")}` : ""} · ${model.license}`,
          group: "Companion quality — needs the companion",
        })),
        ...pending.map((model) => ({
          value: model.id,
          label: model.name,
          hint: `${modelSizeLabel(model)} · engine not wired up yet — cannot separate here today`,
          disabled: true,
          group: "Catalogued — not runnable yet",
        })),
      ],
      onChange: (value) => {
        const model = this.catalog.find((m) => m.id === value);
        if (!model) return;
        setActiveModel("separation", model.id);
        this.status = this.source
          ? `Model: ${model.name} (${modelSizeLabel(model)}). Song kept: "${this.source.title}"${this.stems.length ? " (existing stems kept until you re-separate)" : ""}.`
          : `Model: ${model.name} (${modelSizeLabel(model)}). Now select or upload a song above.`;
        this.render();
      },
    });
    const modelLabel = el("div", "field", "Separation model");
    modelLabel.append(modelPicker);
    section.append(modelLabel);
    const chosen = active;
    if (chosen) section.append(el("p", "meta",
      this.readyIds.has(chosen.id)
        ? `Downloaded · ${modelSizeLabel(chosen)}`
        : `Size: ${modelSizeLabel(chosen)}`));
    if (chosen && isRunnable(chosen.engine) && chosen.description) {
      section.append(el("p", "meta", chosen.description));
    }
    if (chosen && isCompanionModel(chosen)) {
      section.append(el("p", "meta",
        `${chosen.name} is a companion quality model: separation runs on your companion ` +
        `(phone: Termux, UPDATE=1 zsh ~/companion-termux.zsh if it is older than v0.7.24), ` +
        `first run downloads ${modelSizeLabel(chosen)} there. License: ${chosen.license}.` +
        (chosen.description ? ` ${chosen.description}` : "")));
    } else if (chosen && !isRunnable(chosen.engine)) {
      section.append(el("p", "meta",
        `${chosen.name} is catalogued (${modelSizeLabel(chosen)}) but ${this.words.notWired}, so it cannot separate here today. ` +
        `Your song stays selected above — pick a model under "${this.words.worksGroup}" to separate now.`));
    }

    if (chosen?.id === "voc-ft-4x") {
      const rec = el("div", "update-offer");
      rec.append(el("span", "",
        "Voc_FT 4x is the fast, lower-quality model (pruned, treble cut). " +
        "For cleaner vocals — especially before pitch shifting — Kim Vocal 2 (66.8 MB) is recommended."));
      const useKim = el("button", "primary", "Use Kim Vocal 2");
      useKim.onclick = () => {
        setActiveModel("separation", "kim-vocal-2");
        this.status = "Model: Clean vocals (Kim Vocal 2). First separation downloads 66.8 MB.";
        this.render();
      };
      rec.append(useKim);
      section.append(rec);
    }
    const separate = el("button", "primary", this.separating ? "Separating…" : "Separate into stems");
    separate.disabled = this.separating || this.downloadingModel || this.downloadingAudio ||
      !this.source || !chosen || !isSelectableSeparation(chosen);
    separate.onclick = () => { if (chosen) void this.runSeparation(chosen.id); };
    // Bug #5: Cancel sat enabled while idle (and after a failure), inviting
    // taps that did nothing or aborted a stale controller. It is only
    // live while a separation or model download is actually running.
    const cancel = el("button", "", this.cancelling ? "Force stop" : "Cancel");
    cancel.disabled = !this.separating && !this.downloadingModel;
    cancel.onclick = () => {
      if (this.cancelling) {
        // Second tap: force the UI free now; background native/worker
        // work is already signalled and dies at its next boundary.
        this.endHeartbeat();
        this.separating = false;
        this.cancelling = false;
        this.status = "Separation stopped. Song and model are still selected — tap Separate to run again.";
        this.render();
        return;
      }
      this.cancelling = true;
      this.status = "Cancelling…";
      this.render();
      this.abort?.abort();
    };
    if (this.checkpoint && !this.separating) {
      const c = this.checkpoint;
      const banner = el("div", "row");
      banner.append(el("span", "meta",
        `Resume interrupted separation? "${c.songTitle}" · ${c.modelName} · segment ${c.segmentIndex}/${c.segmentCount}`));
      const resume = el("button", "primary", "Resume separation");
      resume.onclick = () => void this.resumeCheckpoint();
      const discard = el("button", "", "Discard checkpoint");
      discard.onclick = async () => {
        await clearCheckpoint();
        this.checkpoint = null;
        this.status = "Checkpoint discarded.";
        this.render();
      };
      banner.append(resume, discard);
      section.append(banner);
    }
    if (this.orphanNativeJob && !this.separating) {
      const job = this.orphanNativeJob;
      const resumable = nativeJobResumable(job);
      const banner = el("div", "row");
      banner.append(el("span", "meta", job.state === "done"
        ? `Finished native separation waiting: "${job.songTitle || "song"}" · ${job.modelName || job.modelId} — stems are ready to load.`
        : resumable
          ? `Interrupted native separation: "${job.songTitle || "song"}" · ${job.modelName || job.modelId}` +
            (job.segmentCount ? ` · was at segment ${job.segmentIndex}/${job.segmentCount}` : "") +
            ` — resume restarts segments from the staged song (model already downloaded).`
          : `Interrupted native separation: "${job.songTitle || "song"}" was still copying into the app — it cannot resume; discard and separate again.`));
      if (resumable) {
        const resume = el("button", "primary",
          job.state === "done" ? "Load finished stems" : "Resume separation");
        resume.onclick = () => void this.resumeOrphanNativeJob();
        banner.append(resume);
      }
      const discard = el("button", "", "Discard");
      discard.onclick = async () => {
        await nativePlugin()?.cleanup({ jobId: job.jobId }).catch(() => undefined);
        this.orphanNativeJob = null;
        this.status = "Interrupted native separation discarded.";
        this.render();
      };
      banner.append(discard);
      section.append(banner);
    }
    const row = el("div", "row");
    row.append(separate, cancel);
    if (!this.source) row.append(el("span", "meta", "Select or upload a song first."));
    section.append(row);

    if (this.nativeChoice && !this.separating) {
      const choice = this.nativeChoice;
      const banner = el("div", "row");
      banner.append(el("span", "meta",
        `Native separation ran out of memory (${choice.reason}). ` +
        "Retry native at eco settings, or use the web engine (much slower)?"));
      const retryEco = el("button", "primary", "Retry native (eco)");
      retryEco.onclick = () => {
        this.nativeChoice = null;
        void this.runSeparation(choice.modelId, { forceEco: true });
      };
      const useWeb = el("button", "", "Use web engine");
      useWeb.onclick = () => {
        this.nativeChoice = null;
        void this.runSeparation(choice.modelId, { forceWeb: true });
      };
      const dismiss = el("button", "", "Dismiss");
      dismiss.onclick = () => { this.nativeChoice = null; this.render(); };
      banner.append(retryEco, useWeb, dismiss);
      section.append(banner);
    }
    if (this.stems.length) section.append(this.abCompareView(chosen));
    if (this.stems.length) section.append(this.stemMixer());
    return section;
  }

  private async resumeCheckpoint(): Promise<void> {
    const c = this.checkpoint;
    if (!c) return;
    const song = this.songs.find((x) => x.id === c.songId);
    if (!song) {
      this.status = `Cannot resume: "${c.songTitle}" is no longer in Saved songs. Discard the checkpoint and start again.`;
      this.renderStatus();
      return;
    }
    if (this.selectedSongId !== song.id || !this.source) {
      await this.loadSong(song, { keepStems: false, quiet: true });
    }
    setActiveModel("separation", c.modelId);
    await this.runSeparation(c.modelId, { resume: c });
  }

  private async runSeparation(
    modelId: string,
    opts: { resume?: CheckpointMeta; route?: BatchRoute; asB?: boolean; forceWeb?: boolean; forceEco?: boolean } = {},
  ): Promise<boolean> {
    const model = this.catalog.find((m) => m.id === modelId);
    if (!model || !this.source || !model.engine) return false;
    // Bug #5: no re-entry guard — a second tap while separating started a
    // second engine and ORT threw "Session already started". One run at a
    // time, from the moment Separate is tapped (download phase included).
    if (this.separating || this.downloadingModel || this.downloadingAudio) {
      this.status = "Already busy — wait for the current separation/download to finish, or Cancel it first.";
      this.renderStatus();
      return false;
    }
    const source = this.source;
    // Bug #7: companion mode dead-ended SCNet on Android ("unsupported")
    // even though SCNet runs both natively in the Termux companion
    // (onnxruntime) and right here in the browser. If the companion
    // cannot separate, fall through to the local engine with the reason
    // shown -- never a dead end for a browser-runnable model.
    let fallbackNote = "";
    // Roadmap #3a: companion quality models (HTDemucs) have no browser
    // engine at all -- they always take the companion path, whatever the
    // compute mode says, and never silently fall back to this device.
    const companionOnly = isCompanionModel(model);
    if (companionOnly && opts.resume) {
      this.status = `${model.name} runs on the companion and has no resumable checkpoint — tap Separate to run it there.`;
      this.renderStatus();
      return false;
    }
    // Roadmap #11: batch items pin a route; "auto" follows Settings.
    const route = opts.route ?? "auto";
    if (route === "local" && companionOnly) {
      this.status = `${model.name} only runs on the companion — this batch item asked for this device, so it cannot run.`;
      this.renderStatus();
      return false;
    }
    const useCompanion = companionOnly || route === "companion" ||
      (route === "auto" && this.settings.computeMode === "companion");
    if (useCompanion && !opts.resume) {
      this.separating = true; this.render();
      // Roadmap #3b: Cancel must reach the companion job (kills the
      // child there), so the abort controller exists for this branch too.
      this.abort = new AbortController();
      try {
        this.startHeartbeat(companionOnly && this.settings.computeMode !== "companion"
          ? `${model.name} needs the companion (it cannot run on this device) — separating there…`
          : `Separating on native companion (${model.name})… phone is only the client`);
        this.renderStatus();
        const wav = encodeWav(source.pcm, source.sampleRate);
        const param = companionModelParam(model);
        // Quality models are long runs: job API with progress + real
        // cancel. A pre-0.7.24 companion has no /jobs -- fall back to
        // the synchronous route and say so (no progress/cancel there).
        const runCompanion = async () => {
          if (!companionOnly) {
            return separateViaCompanion(this.settings.companionUrl, wav, param,
              this.settings.heaviness);
          }
          try {
            return await separateViaCompanionJob(this.settings.companionUrl, wav, param,
              this.settings.heaviness, {
                signal: this.abort?.signal,
                onProgress: (job) => {
                  this.progress.label = formatCompanionJob(job, model.name);
                  this.progress.fraction = job.percent !== null ? job.percent / 100 : null;
                  this.renderStatus();
                },
              });
          } catch (err) {
            if (!(err instanceof JobApiUnsupportedError)) throw err;
            this.progress.label =
              `${model.name}: companion is older than v0.7.24 (no job progress/cancel) — ` +
              "running the synchronous route; update it (UPDATE=1 zsh ~/companion-termux.zsh) " +
              "for progress + Cancel.";
            this.addLog("separation", `job API unsupported, sync fallback ${model.name}`);
            this.renderStatus();
            return separateViaCompanion(this.settings.companionUrl, wav, param,
              this.settings.heaviness);
          }
        };
        const { stems: stemBlobs, meta } = await runCompanion();
        const stems = [];
        for (const sb of stemBlobs) {
          const decoded = await decodeAudioFile(sb.wav, sb.name, "companion");
          stems.push(makeStem(sb.name, decoded.pcm, decoded.sampleRate));
        }
        this.acceptStems(stems, { id: model.id, name: model.name }, !!opts.asB);
        if (opts.asB) void this.player.setMode("stems");
        else if (this.player.state !== "playing") void this.player.setMode("stems");
        this.status = (opts.asB
          ? `B stems ready from companion (${model.name}) — toggle A/B/Ensemble to compare, position is kept. `
          : `Stems ready from companion: ${stems.map((x) => stemLabel(x.name)).join(", ")}`) +
          (meta?.provider ? ` (${meta.provider}, ${meta.threads} threads` +
            (meta.segmentMsMedian ? `, ${meta.segmentMsMedian}ms/segment` : "") + ")" : "") + ".";
        this.addLog("separation", `companion done ${model.name}` +
          (meta ? ` meta=${JSON.stringify(meta)}` : ""));
        await clearCheckpoint(); this.checkpoint = null;
        this.endHeartbeat();
        this.separating = false; this.render();
        return true;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof CompanionJobCancelledError) {
          this.endHeartbeat();
          this.status = `${model.name} separation cancelled on the companion.`;
          this.addLog("separation", `companion job cancelled ${model.name}`);
          this.separating = false; this.render();
          return false;
        }
        if (companionOnly) {
          // No local engine exists for this model: say so plainly, with
          // the companion update/start commands, instead of falling back.
          this.endHeartbeat();
          this.status = `${model.name} needs the companion and could not run there: ${message} ` +
            `Start/update it (phone: UPDATE=1 zsh ~/companion-termux.zsh), or ${this.words.localModelHint} to separate on this device.`;
          this.addLog("separation", `companion quality failed ${model.name}: ${message}`);
          this.separating = false; this.render();
          return false;
        }
        // Speed bundle: Spleeter always has a local engine, so a companion
        // Spleeter failure falls back with the reason shown, never dead-ends.
        if (route === "companion" || (!isCompanionUnavailable(message) && model.engine !== "spleeter")) {
          this.endHeartbeat();
          this.status = `Companion separation failed: ${message}`;
          this.separating = false; this.render();
          return false;
        }
        fallbackNote = `Companion cannot separate here (${message}) Separating on this device instead. `;
        this.addLog("separation", `companion unavailable, local fallback ${model.name}: ${message}`);
      } finally { this.endHeartbeat(); this.separating = false; }
    }
    this.separating = true;
    this.separatingModelId = model.id;
    this.render();
    let engine;
    let cancelled = false;
    let separatedOk = false;
    try {
      this.startHeartbeat(fallbackNote + `Preparing ${model.name}…`);
      if (!(await this.ensureDownloaded(model))) return false;
      setActiveModel("separation", model.id);
      this.abort = new AbortController();
      // Accurate phases: only claim a first-run ONNX Runtime download
      // when Cache Storage proves it is not already cached.
      this.progress.label = fallbackNote +
        separationLoadStatus(await ortCacheState(), source.title, model.name);
      this.render();
      // Resume reuses the checkpoint's mode/config so segment starts match.
      const runHeaviness = opts.resume?.heaviness ?? (opts.forceEco ? "eco" : this.settings.heaviness);
      const perf = opts.resume?.perf ?? this.perfConfig[runHeaviness];
      const effectiveThreads = configureOrtThreads(perf.threads);
      // Speed bundle: actual provider (WebGPU vs silent WASM fallback),
      // logged once and shown in the status label. Worker reports via
      // onProvider; main-thread fallback via the ort listener below.
      let providerNote = "";
      let providerLogged = "";
      const noteProvider = (info: ProviderInfo) => {
        providerNote = ` on this device (${formatProviderLabel(info)})`;
        const key = `${info.actualProvider}:${info.webgpuError ?? ""}`;
        if (key !== providerLogged) {
          providerLogged = key;
          this.addLog("separation",
            `actualProvider=${info.actualProvider} wasmThreads=${info.wasmThreads}` +
            (info.webgpuError ? ` webgpuError="${info.webgpuError.slice(0, 200)}"` : ""));
        }
        if (this.separating) {
          this.progress.label = fallbackNote +
            `Separating${providerNote} — "${source.title}" with ${model.name} (${runHeaviness})…`;
          this.renderStatus();
        }
      };
      onProviderInfo(noteProvider);
      // Roadmap #1: separation runs in a Web Worker so the UI/player stay
      // responsive; in-process fallback only if the worker can't start,
      // with the reason shown (never a silent downgrade).
      const workerFallback = (reason: string) => {
        fallbackNote += `Worker unavailable (${reason}) — separating on the main thread, UI may stutter. `;
        this.addLog("separation", `worker fallback to main thread: ${reason}`);
      };
      const plugin = nativePlugin();
      const useNative = !opts.forceWeb && !!plugin && shouldUseNative({
        nativeApp: this.nativeApp,
        engineKey: model.engine,
        computeMode: this.settings.computeMode,
        computeModeExplicit: this.settings.computeModeExplicit,
        resume: !!opts.resume,
      });
      engine = useNative
        ? new NativeOrFallbackEngine(
            new NativeSpleeterEngine(model, plugin),
            () => createSeparationEngine(model, this.store, { onFallback: workerFallback }),
            (reason) => {
              fallbackNote = `${reason}. `;
              this.addLog("separation", reason);
              this.progress.label = fallbackNote +
                `Separating natively in the app (eco) — "${source.title}" with ${model.name}…`;
              this.renderStatus();
            })
        : await createSeparationEngine(model, this.store, { onFallback: workerFallback });
      const transportNote = engine.transport === "native"
        ? " natively in the app (XNNPACK) — player and UI stay usable"
        : engine.transport === "worker"
          ? " in a worker thread — player and UI stay usable"
          : " on the main thread";
      this.addLog("separation",
        `transport=${engine.transport} crossOriginIsolated=${globalThis.crossOriginIsolated ?? false}` +
        (engine.workerCapabilities
          ? ` worker providers=${engine.workerCapabilities.providers.join(",")} wasmThreads=${engine.workerCapabilities.wasmThreads}`
          : ""));
      const resumeSegments = opts.resume
        ? await loadSegmentCheckpoints(opts.resume.segmentIndex)
        : undefined;
      if (!opts.resume) { await clearCheckpoint(); this.checkpoint = null; }
      this.progress.label = fallbackNote +
        `Separating${providerNote || " on this device"} — "${source.title}" with ${model.name} (${runHeaviness})${transportNote}…`;
      // Bug #8: do not reset separationStartedAt here — the displayed
      // elapsed used to jump back to 0 after the loading phase. The
      // ETA estimator gets its own engine-phase baseline instead
      // (resume: already-finished segments are the baseline, so the
      // replay callback is not mistaken for instant segments).
      this.engineStartedAt = performance.now();
      this.etaEstimator.begin(opts.resume?.segmentIndex ?? 0, opts.resume?.segmentCount ?? 0);
      this.addLog("separation",
        `${opts.resume ? "resume" : "start"} ${model.name} heaviness=${runHeaviness} ` +
        `perf=${JSON.stringify(perf)} nativeThreads=${useNative ? Math.max(1, Math.min(4, perf.threads || 4)) : 0} ` +
        `ortWebThreads=${effectiveThreads} song="${source.title}"`);
      const songId = this.selectedSongId ?? `unsaved:${source.title}:${source.durationSec}`;
      // Per-segment timing for the done log line (median segment ms).
      const segmentTimes: number[] = [];
      let lastSegmentAt = performance.now();
      let lastSegmentIndex = opts.resume?.segmentIndex ?? 0;
      const stems = await engine.separate(source.pcm, source.sampleRate, (fraction, detail) => {
        this.progress.fraction = fraction;
        if (detail) {
          this.progress.segmentIndex = detail.segmentIndex;
          this.progress.segmentCount = detail.segmentCount;
          this.etaEstimator.observe(detail.segmentIndex, detail.segmentCount,
            (performance.now() - this.engineStartedAt) / 1000);
          if (detail.segmentIndex > lastSegmentIndex) {
            const now = performance.now();
            segmentTimes.push((now - lastSegmentAt) / (detail.segmentIndex - lastSegmentIndex));
            lastSegmentAt = now;
            lastSegmentIndex = detail.segmentIndex;
          }
        }
      }, this.abort.signal, {
        heaviness: runHeaviness, perf, resumeSegments, songTitle: source.title,
        onPhase: (phase) => {
          this.progress.label = fallbackNote + (phase === "loading"
            ? `Loading ${model.name}${transportNote}…`
            : `Separating${providerNote || " on this device"} — "${source.title}" with ${model.name} (${runHeaviness})${transportNote}…`);
          this.renderStatus();
        },
        onProvider: noteProvider,
        onCheckpoint: async (segment) => {
          await saveSegmentCheckpoint(segment);
          this.checkpoint = {
            songId, songTitle: source.title, modelId: model.id, modelName: model.name,
            heaviness: runHeaviness, perf,
            segmentIndex: segment.segmentIndex + 1, segmentCount: segment.segmentCount,
            sampleRate: source.sampleRate, frames: source.pcm.length / 2,
            updatedAt: Date.now(),
          };
          saveCheckpointMeta(this.checkpoint);
        },
      });
      const medianSegmentMs = segmentTimes.length
        ? Math.round([...segmentTimes].sort((a, b) => a - b)[Math.floor(segmentTimes.length / 2)])
        : null;
      this.addLog("separation", `done ${model.name} in ${((performance.now() - this.engineStartedAt) / 1000).toFixed(1)}s engine, ${((performance.now() - this.separationStartedAt) / 1000).toFixed(1)}s total` +
        (medianSegmentMs !== null ? ` segmentMsMedian=${medianSegmentMs}` : ""));
      await clearCheckpoint(); this.checkpoint = null;
      this.acceptStems(stems, { id: model.id, name: model.name }, !!opts.asB);
      if (opts.asB) void this.player.setMode("stems");
      else if (this.player.state !== "playing") void this.player.setMode("stems");
      separatedOk = true;
      this.status = opts.asB
        ? `B stems ready (${model.name}) — toggle A/B/Ensemble to compare, position is kept.`
        : `Stems ready: ${stems.map((s) => stemLabel(s.name)).join(", ")}. Pitch each one below.`;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Cancelling is not a failure; and translate ORT's cryptic
      // concurrency error if it ever surfaces again despite the queue.
      cancelled = message.includes("cancelled");
      if (err instanceof NativeFailedError) {
        this.nativeChoice = { modelId: model.id, reason: err.reason };
        this.addLog("separation", `native failed, awaiting user choice: ${err.reason}`);
      }
      this.status = cancelled
        ? "Separation cancelled. Song and model are still selected — tap Separate to run again."
        : message.includes("Session already started")
          ? "Separation failed: another inference was still running. Wait a few seconds and tap Separate again."
          : `Separation failed: ${message}`;
    } finally {
      onProviderInfo(null);
      this.endHeartbeat();
      // Clear on success (above) and cancel; keep on failure so Resume works.
      if (cancelled) { await clearCheckpoint(); this.checkpoint = null; }
      await engine?.dispose().catch(() => undefined);
      this.separating = false;
      this.cancelling = false;
      this.separatingModelId = null;
      this.render();
    }
    return separatedOk;
  }



  // ---------- Roadmap #15: lyrics karaoke ----------
  private lyricsSongKey(): string {
    return this.selectedSongId ?? this.source?.title ?? "";
  }

  /** New song: restore cached lyrics for it, else prefill the
   *  search fields from the title guess. Never auto-fetch (network
   *  + copyright posture: user taps Find). */
  private resetLyricsForSong(): void {
    this.lyrics = null;
    this.lyricsNote = "";
    this.lyricsSyncOffset = 0;
    this.lyricsActiveIndex = -2;
    this.lyricsLineEls = [];
    const guess = guessArtistTitle(this.source?.title ?? "");
    this.lyricsQuery = { title: guess.title, artist: guess.artist, album: "" };
    const key = this.lyricsSongKey();
    const cached = key ? loadCachedLyrics(key) : null;
    if (cached) {
      this.lyrics = cached.lyrics;
      this.lyricsQuery = { ...cached.query };
      this.lyricsSyncOffset = cached.syncOffsetSec;
      this.lyricsNote = "Lyrics restored from this device's cache.";
    }
  }

  private async findLyrics(): Promise<void> {
    if (!this.source || this.lyricsLoading) return;
    const title = this.lyricsQuery.title.trim();
    if (!title) {
      this.lyricsNote = "Type the song title first (artist and album help disambiguate).";
      this.render();
      return;
    }
    this.lyricsLoading = true;
    this.lyricsNote = "Searching LRCLIB…";
    this.render();
    const result = await fetchLyrics({
      title, artist: this.lyricsQuery.artist,
      album: this.lyricsQuery.album, durationSec: this.source.durationSec,
    });
    this.lyricsLoading = false;
    if (result.kind === "found") {
      this.lyrics = result.lyrics;
      this.lyricsActiveIndex = -2;
      const key = this.lyricsSongKey();
      if (key) {
        saveCachedLyrics(key, {
          lyrics: result.lyrics, syncOffsetSec: this.lyricsSyncOffset,
          query: { ...this.lyricsQuery },
        });
      }
      this.lyricsNote = result.lyrics.instrumental
        ? "LRCLIB marks this track instrumental."
        : result.lyrics.lines.length
          ? `Synced lyrics: ${result.lyrics.trackName} — ${result.lyrics.artistName}. ` +
            "The current line follows playback (Original and Stems); tap a line to seek."
          : `Plain lyrics only (no synced timing) for ${result.lyrics.trackName} — ${result.lyrics.artistName}.`;
      this.addLog("app", `lyrics found synced=${result.lyrics.lines.length} plain=${result.lyrics.plain.length}`);
    } else if (result.kind === "not-found") {
      this.lyrics = null;
      this.lyricsNote =
        "No lyrics found on LRCLIB for that title/artist/duration. " +
        "Fix the spelling, add the album, or try the original artist name — " +
        "live/remix versions often have no synced lyrics. " +
        "Or transcribe the vocals with Whisper on the companion below.";
      this.addLog("app", "lyrics not found");
    } else {
      this.lyricsNote = result.message;
      this.addLog("errors", `lyrics fetch failed: ${result.message}`);
    }
    this.render();
  }

  /** Vocal stem if separated (cleaner for ASR), else the full mix. */
  private transcriptionSource(): { wav: Blob; label: string } | null {
    const vocal = this.stems.find((state) =>
      ["vocals", "lead-vocals"].includes(state.stem.name) && !state.detached);
    if (vocal) {
      return {
        wav: encodeMono16kWav(vocal.stem.pcm16, vocal.stem.sampleRate),
        label: `${stemLabel(vocal.stem.name)} stem`,
      };
    }
    if (this.source) {
      return {
        wav: encodeMono16kWav(this.source.pcm, this.source.sampleRate),
        label: "full song (separate vocals first for cleaner lyrics)",
      };
    }
    return null;
  }

  /**
   * v0.7.35: Whisper transcription on the companion — the fallback
   * when LRCLIB has nothing (or the user prefers it). Machine
   * transcription of singing is rough (base > tiny, Hebrew weaker
   * than English); the note says so instead of overselling it.
   */
  private async transcribeLyrics(): Promise<void> {
    if (this.lyricsTranscribing) return;
    const input = this.transcriptionSource();
    if (!input || !this.source) return;
    this.lyricsTranscribing = true;
    this.lyricsAbort = new AbortController();
    const modelLabel = this.lyricsModel === "whisper-base"
      ? "Whisper base" : "Whisper tiny";
    this.lyricsNote =
      `Transcribing the ${input.label} with ${modelLabel} on the companion… ` +
      "First run downloads the model there (~77 MB base / ~41 MB tiny).";
    this.render();
    try {
      const transcript = await transcribeViaCompanionJob(
        this.settings.companionUrl, input.wav,
        this.lyricsModel, this.lyricsLanguage, {
          signal: this.lyricsAbort.signal,
          onProgress: (job) => {
            this.lyricsNote = formatCompanionJob(job, modelLabel);
            this.render();
          },
        });
      const lyrics = transcriptToLyrics(transcript.segments, {
        title: this.lyricsQuery.title || this.source.title,
        language: transcript.language,
        model: modelLabel,
        durationSec: this.source.durationSec,
      });
      this.lyrics = lyrics;
      this.lyricsActiveIndex = -2;
      const key = this.lyricsSongKey();
      if (key) {
        saveCachedLyrics(key, {
          lyrics, syncOffsetSec: this.lyricsSyncOffset,
          query: { ...this.lyricsQuery },
        });
      }
      this.lyricsNote = lyrics.lines.length
        ? `Transcribed ${lyrics.lines.length} lines (${transcript.language}) ` +
          `from the ${input.label} in ${Math.round((transcript.totalMs ?? 0) / 1000)}s. ` +
          "Machine transcription of singing is approximate — expect mistakes, " +
          "more in Hebrew than English; tap a line to seek, nudge sync if needed."
        : "Whisper heard no singing it could transcribe. Try the vocals stem, " +
          "the base model, or set the language explicitly.";
      this.addLog("app",
        `whisper transcribed lines=${lyrics.lines.length} lang=${transcript.language} ` +
        `model=${transcript.model} provider=${transcript.provider ?? "?"} ` +
        `totalMs=${transcript.totalMs ?? "?"}`);
    } catch (err) {
      if (err instanceof CompanionJobCancelledError) {
        this.lyricsNote = "Transcription cancelled.";
      } else {
        const message = err instanceof Error ? err.message : String(err);
        this.lyricsNote = message;
        this.addLog("errors", `whisper transcription failed: ${message}`);
      }
    } finally {
      this.lyricsTranscribing = false;
      this.lyricsAbort = null;
      this.render();
    }
  }

  private lyricsView(): HTMLElement {
    const wrap = el("div", "lyrics");
    wrap.append(el("h3", "", "Lyrics — karaoke"));
    const fields = el("div", "row lyrics-fields");
    const mkField = (label: string, key: "title" | "artist" | "album") => {
      const input = el("input");
      input.type = "text";
      input.value = this.lyricsQuery[key];
      input.placeholder = label;
      input.setAttribute("aria-label", `Lyrics search ${label}`);
      input.oninput = () => { this.lyricsQuery[key] = input.value; };
      return input;
    };
    fields.append(
      mkField("Song title", "title"), mkField("Artist", "artist"),
      mkField("Album (optional)", "album"));
    const find = el("button", "primary",
      this.lyricsLoading ? "Searching…" : this.lyrics ? "Search again" : "Find lyrics");
    find.disabled = this.lyricsLoading;
    find.onclick = () => void this.findLyrics();
    fields.append(find);
    if (this.lyrics) {
      const clear = el("button", "", "Clear");
      clear.onclick = () => {
        const key = this.lyricsSongKey();
        if (key) clearCachedLyrics(key);
        this.lyrics = null;
        this.lyricsNote = "Lyrics cleared for this song.";
        this.render();
      };
      fields.append(clear);
    }
    wrap.append(fields);
    // v0.7.35: Whisper fallback — custom segmented pickers (no native
    // select), language auto/English/Hebrew, base vs tiny.
    const transcribeRow = el("div", "row lyrics-transcribe");
    const picker = <T extends string>(
      label: string, value: T, options: [T, string][],
      pick: (next: T) => void,
    ) => {
      const group = el("div", "segmented");
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", label);
      for (const [option, text] of options) {
        const btn = el("button", option === value ? "seg active" : "seg", text);
        btn.setAttribute("aria-pressed", String(option === value));
        btn.disabled = this.lyricsTranscribing;
        btn.onclick = () => { pick(option); this.render(); };
        group.append(btn);
      }
      return group;
    };
    transcribeRow.append(
      picker("Transcription language", this.lyricsLanguage,
        [["auto", "Auto"], ["en", "English"], ["he", "עברית"]],
        (next) => { this.lyricsLanguage = next; }),
      picker("Whisper model", this.lyricsModel,
        [["whisper-base", "Base · better"], ["whisper-tiny", "Tiny · faster"]],
        (next) => { this.lyricsModel = next; }),
    );
    if (this.lyricsTranscribing) {
      const cancel = el("button", "", "Cancel transcription");
      cancel.onclick = () => this.lyricsAbort?.abort();
      transcribeRow.append(cancel);
    } else {
      const input = this.transcriptionSource();
      const transcribe = el("button", "",
        input ? `Transcribe ${input.label} (Whisper)` : "Transcribe (Whisper)");
      transcribe.disabled = !input;
      transcribe.onclick = () => void this.transcribeLyrics();
      transcribeRow.append(transcribe);
    }
    wrap.append(transcribeRow);
    wrap.append(el("p", "meta", this.lyricsNote ||
      "Synced lyrics come from LRCLIB (free, no account) and are cached on this device per song. " +
      "No match? Whisper on the companion can transcribe the vocals (approximate)."));
    const lyrics = this.lyrics;
    if (lyrics?.lines.length) {
      const list = el("div", "lyrics-lines");
      this.lyricsLineEls = lyrics.lines.map((line) => {
        const node = el("button", "lyrics-line", line.text || "♪");
        node.title = `Seek to ${formatTime(line.timeSec)}`;
        node.onclick = () => void this.player.seek(
          Math.max(0, line.timeSec - this.lyricsSyncOffset));
        list.append(node);
        return node;
      });
      wrap.append(list);
      const offsetRow = el("div", "row");
      const nudge = (delta: number) => {
        this.lyricsSyncOffset = Math.round((this.lyricsSyncOffset + delta) * 10) / 10;
        this.lyricsActiveIndex = -2;
        const key = this.lyricsSongKey();
        if (key && this.lyrics) {
          saveCachedLyrics(key, {
            lyrics: this.lyrics, syncOffsetSec: this.lyricsSyncOffset,
            query: { ...this.lyricsQuery },
          });
        }
        this.render();
      };
      const earlier = el("button", "", "Lyrics earlier −0.5s");
      earlier.onclick = () => nudge(-0.5);
      const later = el("button", "", "Lyrics later +0.5s");
      later.onclick = () => nudge(0.5);
      offsetRow.append(earlier, later, el("span", "meta",
        this.lyricsSyncOffset === 0 ? "Sync offset 0s"
          : `Sync offset ${this.lyricsSyncOffset > 0 ? "+" : ""}${this.lyricsSyncOffset.toFixed(1)}s`));
      wrap.append(offsetRow);
      this.lyricsActiveIndex = -2;
      queueMicrotask(() => this.syncLyricsHighlight());
    } else if (lyrics?.plain) {
      const plain = el("div", "lyrics-plain", lyrics.plain);
      wrap.append(plain);
    }
    return wrap;
  }

  /** Highlight the line being sung. Cheap: only touches DOM when
   *  the active line changes; scrolls only while playing. */
  private syncLyricsHighlight(): void {
    const lines = this.lyrics?.lines;
    if (!lines?.length || !this.lyricsLineEls.length) return;
    const index = currentLineIndex(
      lines, this.player.positionSec(), this.lyricsSyncOffset);
    if (index === this.lyricsActiveIndex) return;
    const previous = this.lyricsLineEls[this.lyricsActiveIndex];
    previous?.classList.remove("active");
    this.lyricsActiveIndex = index;
    const node = this.lyricsLineEls[index];
    if (node?.isConnected) {
      node.classList.add("active");
      if (this.player.state === "playing") {
        node.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    }
  }

  // ---------- Roadmap #20: keyboard shortcuts ----------
  private selectedStem(): StemState | null {
    return this.stems.find((st) => st.stem.name === this.selectedStemName)
      ?? this.stems[0] ?? null;
  }

  private onShortcut(event: KeyboardEvent): void {
    const action = resolveShortcut(event);
    if (!action) return;
    if (action.kind === "close-help") {
      if (this.shortcutsHelpOpen) {
        this.shortcutsHelpOpen = false;
        this.render();
      }
      return;
    }
    event.preventDefault();
    switch (action.kind) {
      case "toggle-play":
        if (this.source || this.stems.length) void this.player.toggle();
        break;
      case "seek":
        void this.player.seekBy(action.deltaSec);
        break;
      case "loop-a":
      case "loop-b": {
        const pos = this.player.positionSec();
        if (action.kind === "loop-a") this.loopDraft.a = pos;
        else this.loopDraft.b = pos;
        const { a, b } = this.loopDraft;
        if (a !== undefined && b !== undefined && b - a >= 0.5) {
          this.applyLoopRegion({ startSec: a, endSec: b });
        } else {
          this.status = action.kind === "loop-a"
            ? `Loop A set at ${formatTime(pos)} — press ] at the loop end.`
            : `Loop B set at ${formatTime(pos)} — press [ at the loop start (B must be after A).`;
          this.renderStatus();
          this.syncPlayerUi();
        }
        break;
      }
      case "solo-stem": {
        const state = this.stems[action.index];
        if (!state) break;
        this.selectedStemName = state.stem.name;
        state.solo = !state.solo;
        this.status = `${stemLabel(state.stem.name)} solo ${state.solo ? "on" : "off"} (selected stem).`;
        this.render();
        this.refreshPlayerIfStems();
        break;
      }
      case "mute-selected": {
        const state = this.selectedStem();
        if (!state) break;
        this.selectedStemName = state.stem.name;
        state.muted = !state.muted;
        this.status = `${stemLabel(state.stem.name)} ${state.muted ? "muted" : "unmuted"}.`;
        this.render();
        this.refreshPlayerIfStems();
        break;
      }
      case "pitch-selected": {
        const state = this.selectedStem();
        if (!state) break;
        this.selectedStemName = state.stem.name;
        const next = Math.max(-12, Math.min(12, state.semitones + action.delta));
        if (next === state.semitones) break;
        state.semitones = next;
        this.status = `${stemLabel(state.stem.name)} pitch ${next > 0 ? "+" : ""}${next} st.`;
        this.render();
        this.schedulePitchPreview(state);
        this.scheduleFullPitchRender(state);
        break;
      }
      case "help":
        this.shortcutsHelpOpen = !this.shortcutsHelpOpen;
        this.render();
        break;
    }
  }

  private shortcutsHelpView(): HTMLElement {
    const overlay = el("div", "shortcuts-overlay");
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-label", "Keyboard shortcuts");
    const card = el("div", "shortcuts-card");
    card.append(el("h3", "", "Keyboard shortcuts"));
    const list = el("div", "shortcut-list");
    for (const item of SHORTCUT_HELP) {
      const row = el("div", "row");
      row.append(el("kbd", "", item.keys), el("span", "", item.action));
      list.append(row);
    }
    card.append(list);
    const close = el("button", "primary", "Close");
    close.onclick = () => { this.shortcutsHelpOpen = false; this.render(); };
    card.append(close);
    overlay.append(card);
    overlay.onclick = (event) => {
      if (event.target === overlay) {
        this.shortcutsHelpOpen = false;
        this.render();
      }
    };
    return overlay;
  }

  /**
   * Roadmap #7: key/BPM readout, auto-transpose to a target key, and
   * tempo. Transpose is a global offset added to each stem's own pitch
   * (per-stem offsets are kept); tempo renders pitch-preserved audio.
   */
  private musicToolsView(): HTMLElement {
    const wrap = el("div", "music-tools");
    wrap.append(el("h3", "", "Key, tempo & transpose"));
    const a = this.analysis;
    const summary = this.analyzing
      ? "Analyzing key and tempo…"
      : a
        ? `Key: ${a.key ? a.key.name + confidenceLabel(a.key.confidence) : "not detected"}` +
          ` · ${a.bpm ? `${Math.round(a.bpm)} BPM${confidenceLabel(a.bpmConfidence)}` : "tempo not detected"}`
        : "Key and tempo not analyzed yet.";
    const row = el("div", "row");
    row.append(el("span", "analysis-summary", summary));
    const analyze = el("button", "", a ? "Re-analyze" : "Analyze");
    analyze.disabled = this.analyzing || this.separating;
    analyze.onclick = () => this.analyzeNow();
    row.append(analyze);
    wrap.append(row);

    // Auto-transpose: pick a target key, stems shift by shortest path.
    const targetRow = el("div", "row");
    const currentTonic = a?.key ? (a.key.tonic + this.transpose + 12) % 12 : null;
    const picker = createPicker({
      ariaLabel: "Transpose stems to key",
      value: a?.key && currentTonic !== null ? `${currentTonic}:${a.key.mode}` : "",
      placeholder: a?.key ? "Transpose to key…" : "Analyze first to transpose",
      disabled: !a?.key || this.separating,
      options: (["major", "minor"] as const).flatMap((mode) =>
        NOTE_NAMES.map((name, tonic) => ({
          value: `${tonic}:${mode}`,
          label: `${name} ${mode}`,
          group: mode === "major" ? "Major keys" : "Minor keys",
        }))),
      onChange: (value) => {
        if (!a?.key) return;
        const [tonicText, mode] = value.split(":");
        const shift = transposeShift(a.key.tonic, Number(tonicText));
        this.transpose = shift;
        this.invalidateRenders();
        const modeNote = mode !== a.key.mode
          ? ` Transposing cannot turn ${a.key.mode} into ${mode} — the tonic moves, the mode stays ${a.key.mode}.`
          : "";
        const qualityNote = Math.abs(shift) >= 5
          ? " Large shifts can sound strained with the built-in pitch shifter."
          : "";
        this.status = shift === 0
          ? `Stems back in the original key (${a.key.name}).${modeNote}`
          : `Transposed ${shift > 0 ? "+" : ""}${shift} semitones to ${keyName(Number(tonicText), a.key.mode)}` +
            `${this.stems.length ? "" : " — applies when you separate"} (per-stem pitch offsets kept).${modeNote}${qualityNote}`;
        this.render();
        this.refreshPlayerIfStems();
      },
    });
    targetRow.append(picker);
    if (this.transpose !== 0) {
      const reset = el("button", "", `Reset transpose (${this.transpose > 0 ? "+" : ""}${this.transpose} st)`);
      reset.onclick = () => {
        this.transpose = 0;
        this.invalidateRenders();
        this.status = "Transpose reset — stems back in the original key.";
        this.render();
        this.refreshPlayerIfStems();
      };
      targetRow.append(reset);
    }
    wrap.append(targetRow);

    // Tempo: pitch-preserved render, applies to preview + exports.
    const tempoRow = el("div", "row tempo-row");
    tempoRow.append(el("label", "", "Tempo"));
    const tempo = el("input");
    tempo.type = "range";
    tempo.min = "50";
    tempo.max = "150";
    tempo.step = "5";
    tempo.value = String(Math.round(this.tempo * 100));
    tempo.setAttribute("aria-label", "Tempo (pitch preserved)");
    const tempoLabel = el("span", "pitch-label", `${this.tempo.toFixed(2)}x`);
    tempo.oninput = () => { tempoLabel.textContent = `${(Number(tempo.value) / 100).toFixed(2)}x`; };
    tempo.onchange = () => {
      this.tempo = Number(tempo.value) / 100;
      this.invalidateRenders();
      this.status = this.tempo === 1
        ? "Tempo back to normal speed."
        : `Tempo ${this.tempo.toFixed(2)}x, pitch preserved — preview and exports use it. ` +
          `Rendering the shifted audio can take a few seconds on first play.`;
      void this.player.setRate(this.tempo).then(() => this.syncPlayerUi());
      this.renderStatus();
    };
    tempoRow.append(tempo, tempoLabel);
    if (this.tempo !== 1) {
      const resetTempo = el("button", "", "Reset tempo");
      resetTempo.onclick = () => {
        this.tempo = 1;
        this.invalidateRenders();
        void this.player.setRate(1).then(() => this.syncPlayerUi());
        this.render();
      };
      tempoRow.append(resetTempo);
    }
    wrap.append(tempoRow);
    if (a?.bpm && this.tempo !== 1) {
      wrap.append(el("p", "meta",
        `At ${this.tempo.toFixed(2)}x this plays at about ${Math.round(a.bpm * this.tempo)} BPM.`));
    }
    return wrap;
  }

  /** Roadmap #13: separate with a second model, A/B/ensemble compare. */
  private abCompareView(chosen: AudioModel | undefined): HTMLElement {
    const wrap = el("div", "ab-compare");
    wrap.append(el("h3", "", "Compare models (A/B)"));
    const aName = this.stemsModel?.name ?? "current stems";
    if (!this.stemsB.length) {
      wrap.append(el("p", "meta",
        `A is ${aName}. Pick a different model above and separate it as B ` +
        "to compare both on the same song, or average them (ensemble)."));
      const asB = el("button", "primary",
        chosen ? `Separate as B with ${chosen.name}` : "Separate as B");
      asB.disabled = this.separating || !this.source || !chosen ||
        !isSelectableSeparation(chosen) || chosen.id === this.stemsModel?.id;
      asB.title = chosen?.id === this.stemsModel?.id
        ? "B must use a different model than A" : "Run the selected model as the B set";
      asB.onclick = () => { if (chosen) void this.runSeparation(chosen.id, { asB: true }); };
      const row = el("div", "row");
      row.append(asB);
      if (chosen?.id === this.stemsModel?.id) {
        row.append(el("span", "meta", "Select a different model above for B."));
      }
      wrap.append(row);
      return wrap;
    }
    const bName = this.stemsBModel?.name ?? "second model";
    const result = ensembleStems(
      this.stems.map((st) => st.stem), this.stemsB.map((st) => st.stem));
    wrap.append(el("p", "meta",
      `A: ${aName} · B: ${bName}. Ensemble = gain-aligned average of ` +
      `${result.averaged.map(stemLabel).join(", ") || "no matching stems"}` +
      (result.onlyA.length
        ? `; ${result.onlyA.map(stemLabel).join(", ")} only in A (kept as A)` : "") +
      (result.onlyB.length
        ? `; ${result.onlyB.map(stemLabel).join(", ")} only in B (not in ensemble)` : "") +
      ". Averaging can soften artifacts, and can also blur — trust your ears."));
    const row = el("div", "row");
    for (const [mode, label] of [
      ["a", `A · ${aName}`], ["b", `B · ${bName}`], ["ensemble", "Ensemble"],
    ] as const) {
      const btn = el("button", this.abMode === mode ? "primary" : "", label);
      btn.setAttribute("aria-pressed", String(this.abMode === mode));
      btn.onclick = () => this.setAbMode(mode);
      row.append(btn);
    }
    wrap.append(row);
    const keep = el("div", "row");
    const keepA = el("button", "", "Keep A, discard B");
    keepA.onclick = () => this.discardB(`Kept A (${aName}); B discarded.`);
    const keepB = el("button", "", "Keep B as stems");
    keepB.onclick = () => {
      this.stems = this.stemsB;
      this.stemsModel = this.stemsBModel;
      this.discardB(`Kept B (${bName}) as the stems; A discarded. Save the project to keep them.`);
    };
    const useEnsemble = el("button", "", "Use ensemble as stems");
    useEnsemble.disabled = !result.averaged.length;
    useEnsemble.onclick = () => {
      const states = this.ensembleStates().map((state) => ({
        ...state, rendered: null, renderedKey: undefined,
      }));
      this.stems = states;
      this.stemsModel = {
        id: "ensemble",
        name: `Ensemble (${aName} + ${bName})`,
      };
      this.discardB("Ensemble average is now the stem set; A and B discarded. " +
        "Save the project to keep it.");
    };
    keep.append(keepA, keepB, useEnsemble);
    wrap.append(keep);
    wrap.append(el("p", "meta",
      "Saving the project keeps both A and B (bigger file); discarding B " +
      "before saving keeps only A."));
    return wrap;
  }

  /** Waveform dimming follows audibility (mute/solo/detach) in place. */
  private syncStemDimming(): void {
    const anySolo = this.stems.some((x) => x.solo);
    for (const row of this.root.querySelectorAll<HTMLElement>(".stem-row[data-stem-name]")) {
      const state = this.stems.find((x) => x.stem.name === row.dataset.stemName);
      row.querySelector("[data-waveform]")?.classList.toggle(
        "dimmed", state ? !isAudible(state, anySolo) : false);
    }
  }

  private stemMixer(): HTMLElement {
    const wrap = el("div", "mixer");
    wrap.append(el("h3", "", "Stems — visual DJ mixer"));
    if (this.settings.visualizer) wrap.append(this.visualizer());
    if (this.settings.showResourceMonitor) wrap.append(this.resourceMonitor());
    for (const state of this.stems) {
      const row = el("div", "stem-row");
      row.dataset.stemName = state.stem.name;
      if (state.stem.name === this.selectedStemName) row.classList.add("selected");
      const stemTitle = el("button", "stem-title", stemLabel(state.stem.name));
      stemTitle.title = "Select stem (M mutes it, +/− pitch it; keys 1–9 solo)";
      stemTitle.onclick = () => {
        this.selectedStemName = state.stem.name;
        for (const other of this.root.querySelectorAll(".stem-row")) {
          other.classList.toggle("selected",
            (other as HTMLElement).dataset.stemName === state.stem.name);
        }
      };
      row.append(stemTitle);
      const pitch = el("input");
      pitch.type = "range";
      pitch.min = "-12";
      pitch.max = "12";
      pitch.step = "1";
      pitch.value = String(state.semitones);
      const pitchLabel = el("span", "pitch-label", `${state.semitones > 0 ? "+" : ""}${state.semitones} st`);
      pitch.oninput = () => {
        state.semitones = Number(pitch.value);
        pitchLabel.textContent = `${state.semitones > 0 ? "+" : ""}${state.semitones} st`;
        // Roadmap #9: hear it while dragging (fast preview + worker
        // full render), not only on release.
        this.schedulePitchPreview(state);
      };
      pitch.onchange = () => this.scheduleFullPitchRender(state);
      const gain = el("input");
      gain.type = "range";
      gain.min = "0";
      gain.max = "200";
      gain.value = String(state.gain * 100);
      gain.oninput = () => {
        state.gain = Number(gain.value) / 100;
        this.player.updateMix(state.stem.name, { gain: state.gain });
      };
      // Mute/solo/detach update in place (no full render: that rebuilt
      // every waveform canvas + visualizer for a class toggle).
      const mute = el("button", "", state.muted ? "Unmute" : "Mute");
      mute.onclick = () => {
        state.muted = !state.muted;
        mute.textContent = state.muted ? "Unmute" : "Mute";
        this.syncStemDimming();
        this.refreshPlayerIfStems();
      };
      const detach = el("button", "", state.detached ? "Attach" : "Detach");
      detach.title = "Detached stems are excluded from play and mix export";
      detach.onclick = () => {
        state.detached = !state.detached;
        detach.textContent = state.detached ? "Attach" : "Detach";
        row.classList.toggle("detached", state.detached);
        this.syncStemDimming();
        this.refreshPlayerIfStems();
      };
      const solo = el("button", state.solo ? "active" : "", "Solo");
      solo.setAttribute("aria-pressed", String(state.solo));
      solo.title = "Solo: only soloed stems play and export";
      solo.onclick = () => {
        state.solo = !state.solo;
        solo.classList.toggle("active", state.solo);
        solo.setAttribute("aria-pressed", String(state.solo));
        this.syncStemDimming();
        this.refreshPlayerIfStems();
      };
      const reset = el("button", "", "Reset");
      reset.title = "Reset pitch, gain, pan and EQ for this stem";
      reset.onclick = () => {
        state.semitones = 0; state.gain = 1; state.pan = 0;
        state.eq = { low: 0, mid: 0, high: 0 }; state.solo = false;
        state.muted = false; state.rendered = null; state.renderedKey = undefined;
        this.previewCache.invalidate(state.stem.name);
        this.render(); this.refreshPlayerIfStems();
      };
      const exportStem = el("button", "", `Export ${this.settings.exportFormat.toUpperCase()}`);
      exportStem.onclick = () => void this.exportPcm(
        applyMixOffline(this.renderStemFloat(state), this.stemMix(state), state.gain, state.stem.sampleRate),
        state.stem.sampleRate,
        `${state.stem.name}${state.semitones ? `_${state.semitones}st` : ""}`);
      if (state.detached) row.classList.add("detached");
      const shareStem = el("button", "", "Share");
      shareStem.title = "Share this stem as WAV (download if sharing is unavailable)";
      shareStem.onclick = () => void this.sharePcm(
        applyMixOffline(this.renderStemFloat(state), this.stemMix(state), state.gain, state.stem.sampleRate),
        state.stem.sampleRate,
        `${safeFileName(this.source?.title ?? "song")} - ${state.stem.name}`);
      row.append(el("label", "", "pitch"), pitch, pitchLabel, el("label", "", "gain"), gain, mute, solo, detach, reset, exportStem, shareStem);
      // Roadmap #12 second row: pan + 3-band EQ, live while playing.
      const mixRow = el("div", "stem-mix-row");
      const pan = el("input");
      pan.type = "range"; pan.min = "-100"; pan.max = "100"; pan.step = "5";
      pan.value = String(Math.round(state.pan * 100));
      pan.setAttribute("aria-label", `${state.stem.name} pan`);
      const panLabel = el("span", "pitch-label",
        state.pan === 0 ? "center" : state.pan < 0 ? `L${Math.round(-state.pan * 100)}` : `R${Math.round(state.pan * 100)}`);
      pan.oninput = () => {
        state.pan = Number(pan.value) / 100;
        panLabel.textContent = state.pan === 0 ? "center"
          : state.pan < 0 ? `L${Math.round(-state.pan * 100)}` : `R${Math.round(state.pan * 100)}`;
        this.player.updateMix(state.stem.name, { pan: state.pan });
      };
      mixRow.append(el("label", "", "pan"), pan, panLabel);
      for (const band of ["low", "mid", "high"] as const) {
        const eq = el("input");
        eq.type = "range"; eq.min = "-12"; eq.max = "12"; eq.step = "1";
        eq.value = String(state.eq[band]);
        eq.setAttribute("aria-label", `${state.stem.name} EQ ${band}`);
        const eqLabel = el("span", "pitch-label", `${state.eq[band] > 0 ? "+" : ""}${state.eq[band]} dB`);
        eq.oninput = () => {
          state.eq = { ...state.eq, [band]: Number(eq.value) };
          eqLabel.textContent = `${state.eq[band] > 0 ? "+" : ""}${state.eq[band]} dB`;
          this.player.updateMix(state.stem.name, { eq: state.eq });
        };
        mixRow.append(el("label", "", band), eq, eqLabel);
      }
      row.append(mixRow);
      // Per-stem waveform (unshifted PCM: pitch keeps envelope timing);
      // tap seeks, playhead/region stay synced with the player.
      row.append(createWaveform({
        peaks: this.ensurePeaks(state.stem.pcm16),
        durationSec: stemDurationSec(state.stem),
        mode: "tap",
        dimmed: !isAudible(state, this.stems.some((x) => x.solo)),
        label: `${state.stem.name} waveform — tap to seek`,
        onSeek: (sec) => void this.player.seek(sec),
      }));
      wrap.append(row);
    }
    const controls = el("div", "row");
    controls.append(el("span", "meta",
      "Preview with the player above: Stems mode plays this mix (pitch preview, gain, pan, EQ, mute, solo and detach apply live), Original plays the untouched song."));
    const resetAll = el("button", "", "Reset all sliders");
    resetAll.onclick = () => {
      for (const st of this.stems) {
        st.semitones = 0; st.gain = 1; st.pan = 0; st.eq = { low: 0, mid: 0, high: 0 };
        st.solo = false; st.muted = false; st.detached = false;
        st.rendered = null; st.renderedKey = undefined;
      }
      this.previewCache.invalidate();
      this.render();
      this.refreshPlayerIfStems();
    };
    const exportMix = el("button", "", `Export mix ${this.settings.exportFormat.toUpperCase()}`);
    exportMix.onclick = () => {
      const anySolo = this.stems.some((state) => state.solo);
      const audible = this.stems.filter((state) => isAudible(state, anySolo));
      // Export includes gain + pan + EQ (offline DSP, same law as live).
      const mix = mixDown(
        audible.map((state) => ({
          pcm: this.renderStemFloat(state), mix: this.stemMix(state), gain: state.gain,
        })),
        this.stems[0].stem.sampleRate,
      );
      void this.exportPcm(mix, this.stems[0].stem.sampleRate, "mix");
    };
    const presetOut = el("button", "", "Export preset");
    presetOut.onclick = () => {
      const preset = { app: "out-of-pitch-preset", version: 1, stems: this.stems.map((st) => ({
        name: st.stem.name, semitones: st.semitones, gain: st.gain, muted: st.muted, detached: st.detached,
        pan: st.pan, eq: st.eq, solo: st.solo })) };
      downloadBlob(new Blob([JSON.stringify(preset, null, 2)], { type: "application/json" }), "out-of-pitch-preset.json");
    };
    const presetIn = createFileButton({ label: "Import preset…", accept: ".json,application/json", onFile: async (file) => {
      try {
        const preset = JSON.parse(await file.text());
        for (const saved of preset.stems ?? []) {
          const st = this.stems.find((x) => x.stem.name === saved.name);
          if (st) {
            st.semitones = saved.semitones ?? 0; st.gain = saved.gain ?? 1;
            st.muted = !!saved.muted; st.detached = !!saved.detached;
            const mix = clampMix(saved);
            st.pan = mix.pan; st.eq = mix.eq; st.solo = mix.solo;
            st.rendered = null; st.renderedKey = undefined;
          }
        }
        this.status = "Preset applied.";
        this.refreshPlayerIfStems();
      } catch { this.status = "Preset import failed: not a valid preset JSON."; }
      this.render();
    }});
    const shareMix = el("button", "", "Share mix");
    shareMix.onclick = () => {
      const anySolo = this.stems.some((state) => state.solo);
      const audible = this.stems.filter((state) => isAudible(state, anySolo));
      const mix = mixDown(
        audible.map((state) => ({
          pcm: this.renderStemFloat(state), mix: this.stemMix(state), gain: state.gain,
        })),
        this.stems[0].stem.sampleRate,
      );
      void this.sharePcm(mix, this.stems[0].stem.sampleRate,
        `${safeFileName(this.source?.title ?? "song")} - mix`);
    };
    const zipExport = el("button", "primary", "ZIP: mix + stems");
    zipExport.title = "One ZIP with the mix, every stem (WAV) and project.json — shared or downloaded";
    zipExport.onclick = () => void this.exportCurrentZip();
    controls.append(resetAll, exportMix, shareMix, zipExport, presetOut, presetIn);
    wrap.append(controls);
    wrap.append(this.projectSaveRow());
    return wrap;
  }

  /**
   * Save project (roadmap #5): stems + mixer settings to OPFS so they
   * survive reopening. Saving again updates the same project. Size is
   * shown before saving; no OPFS = disabled with the reason, never a
   * pretend save.
   */
  private projectSaveRow(): HTMLElement {
    const box = el("div", "project-save");
    const current = this.projects.find((x) => x.id === this.currentProjectId);
    const stemBytes = [...this.stems, ...this.stemsB]
      .reduce((sum, st) => sum + st.stem.pcm16.length * 2 + 44, 0);
    box.append(el("h4", "", current ? `Project: ${current.name}` : "Save as project"));
    const row = el("div", "row");
    const name = el("input");
    name.type = "text";
    name.placeholder = "Project name";
    name.setAttribute("aria-label", "Project name");
    name.value = this.projectNameDraft ?? current?.name ?? this.source?.title ?? "";
    name.disabled = !this.projectStore.persistent || this.savingProject;
    name.oninput = () => { this.projectNameDraft = name.value; };
    const save = el("button", "primary",
      this.savingProject ? "Saving…" : current ? "Update project" : "Save project");
    save.disabled = !this.projectStore.persistent || this.savingProject || this.separating;
    save.onclick = () => void this.saveProject(name.value);
    row.append(name, save);
    box.append(row);
    box.append(el("p", "meta", this.projectStore.persistent
      ? `Keeps these stems + mixer settings on this device (${sizeLabel(stemBytes)}), ` +
        `restorable after ${this.words.afterRestart} from the Songs tab.` +
        (current ? ` Last saved ${new Date(current.updatedAt).toLocaleString()}.` : "")
      : `Project saving is unavailable here (${this.words.noStorage}) — stems last this session only.`));
    return box;
  }

  private async saveProject(name: string): Promise<void> {
    if (!this.stems.length || this.savingProject) return;
    const existing = this.projects.find((x) => x.id === this.currentProjectId);
    const model = this.stemsModel ?? this.activeModel("separation");
    const sampleRate = this.stems[0].stem.sampleRate;
    this.savingProject = true;
    this.status = `Saving project "${name.trim() || this.source?.title || existing?.name || "Untitled"}"…`;
    this.render();
    try {
      const meta = await this.projectStore.save({
        id: this.currentProjectId ?? undefined,
        name,
        songId: this.source ? this.selectedSongId : existing?.songId ?? null,
        songTitle: this.source?.title ?? existing?.songTitle ?? "Untitled",
        modelId: model?.id ?? existing?.modelId ?? "unknown",
        modelName: model?.name ?? existing?.modelName ?? "Unknown model",
        sampleRate,
        durationSec: this.source?.durationSec ??
          stemDurationSec(this.stems[0].stem),
        stems: this.stems.map((st) => ({
          name: st.stem.name, pcm16: st.stem.pcm16, semitones: st.semitones,
          gain: st.gain, muted: st.muted, detached: st.detached,
          pan: st.pan, eq: st.eq, solo: st.solo,
        })),
        bStems: this.stemsB.length ? this.stemsB.map((st) => ({
          name: st.stem.name, pcm16: st.stem.pcm16, semitones: st.semitones,
          gain: st.gain, muted: st.muted, detached: st.detached,
          pan: st.pan, eq: st.eq, solo: st.solo,
        })) : null,
        bModelId: this.stemsBModel?.id,
        bModelName: this.stemsBModel?.name,
        loopRegion: this.player.loopRegion
          ? { ...this.player.loopRegion, on: this.player.loopRegionOn } : null,
        musicTools: {
          bpm: this.analysis?.bpm ?? null,
          bpmConfidence: this.analysis?.bpmConfidence ?? 0,
          keyTonic: this.analysis?.key?.tonic ?? null,
          keyMode: this.analysis?.key?.mode ?? null,
          keyConfidence: this.analysis?.key?.confidence ?? 0,
          transpose: this.transpose,
          tempo: this.tempo,
        },
        appVersion: APP_VERSION,
      });
      this.currentProjectId = meta.id;
      this.projectNameDraft = null;
      this.projects = this.projectStore.list();
      this.status = `Project "${meta.name}" saved (${sizeLabel(meta.sizeBytes)}, ` +
        `${meta.stems.length} stems). Reopen it any time from the Songs tab.`;
      this.addLog("app", `project saved ${meta.id} ${meta.sizeBytes}B`);
    } catch (err) {
      // Quota etc. must be loud: the stems are NOT saved.
      this.status = `Project NOT saved: ${err instanceof Error ? err.message : String(err)} ` +
        `Free up device storage and tap Save project again — stems are still here this session.`;
      this.addLog("errors", `project save failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.savingProject = false;
      this.render();
    }
  }

  /** Load a saved project: stems + mixer always; original if still in the library. */
  private async loadProject(meta: ProjectMeta): Promise<void> {
    this.status = `Loading project "${meta.name}"…`;
    this.renderStatus();
    try {
      const { stems, bStems } = await this.projectStore.load(meta.id);
      this.stems = stems;
      this.stemsModel = { id: meta.modelId, name: meta.modelName };
      this.stemsB = bStems;
      this.stemsBModel = bStems.length
        ? { id: meta.bModelId ?? "unknown", name: meta.bModelName ?? "B model" } : null;
      this.abMode = "a";
      this.ensembleCache = null;
      this.currentProjectId = meta.id;
      this.projectNameDraft = null;
      if (this.catalog.some((m) => m.id === meta.modelId)) {
        setActiveModel("separation", meta.modelId);
      }
      const song = meta.songId ? this.songs.find((x) => x.id === meta.songId) : undefined;
      let originalNote = "";
      if (song && await this.loadSong(song, { keepStems: true, quiet: true })) {
        // loadSong reset the player; stems mode + loop region restored below.
      } else {
        this.source = null;
        this.selectedSongId = null;
        saveSelectedSongId(null);
        this.player.load(meta.songTitle, meta.durationSec);
        originalNote = " Original song is not in Saved songs, so only the stems loaded — " +
          "re-upload it to preview the original or re-separate.";
      }
      await this.player.setMode("stems");
      if (meta.loopRegion) {
        this.loopDraft = { a: meta.loopRegion.startSec, b: meta.loopRegion.endSec };
        await this.player.setLoopRegion(meta.loopRegion);
        if (!meta.loopRegion.on) await this.player.setLoopRegionOn(false);
      } else {
        this.loopDraft = {};
      }
      if (meta.musicTools) {
        const mt = meta.musicTools;
        this.analysis = {
          bpm: mt.bpm, bpmConfidence: mt.bpmConfidence,
          key: mt.keyTonic !== null && mt.keyMode
            ? { tonic: mt.keyTonic, mode: mt.keyMode, name: keyName(mt.keyTonic, mt.keyMode), confidence: mt.keyConfidence }
            : null,
          analyzedSec: meta.durationSec,
        };
        this.transpose = mt.transpose;
        this.tempo = mt.tempo;
        this.invalidateRenders();
        await this.player.setRate(this.tempo);
      } else {
        this.resetMusicTools();
      }
      this.view = "studio";
      this.status = `Project "${meta.name}" loaded: ${meta.stems.length} stems from ${meta.modelName}, ` +
        `mixer settings restored.` +
        (bStems.length ? ` B set (${this.stemsBModel?.name}) restored for A/B compare.` : "") +
        originalNote;
      this.addLog("app", `project loaded ${meta.id}`);
    } catch (err) {
      this.status = `Could not load project "${meta.name}": ${err instanceof Error ? err.message : String(err)}`;
      this.addLog("errors", `project load failed ${meta.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.render();
  }

  private async deleteProject(meta: ProjectMeta): Promise<void> {
    const ok = await confirmDialog(
      `Delete project "${meta.name}"?`,
      `Its ${meta.stems.length} saved stems (${sizeLabel(meta.sizeBytes)}) are removed from this device. ` +
      `The song itself stays in Saved songs. This cannot be undone.`,
      "Delete project");
    if (!ok) return;
    await this.projectStore.delete(meta.id);
    this.projects = this.projectStore.list();
    if (this.currentProjectId === meta.id) this.currentProjectId = null;
    this.status = `Project "${meta.name}" deleted.`;
    this.addLog("app", `project deleted ${meta.id}`);
    this.render();
  }

  /**
   * Stem PCM with its own pitch + global transpose, at the current
   * tempo (pitch preserved). Cached per (effective semitones, tempo).
   */
  private renderStem(state: StemState): Float32Array | Int16Array {
    const effective = state.semitones + this.transpose;
    const key = `${effective}@${this.tempo}`;
    if (!state.rendered || state.renderedKey !== key) {
      // Identity render shares Int16 storage (no copy at all); only
      // pitch/tempo renders materialize float (LRU-capped below).
      let pcm: Float32Array | Int16Array = effective === 0
        ? state.stem.pcm16 : pitchShiftStereo(stemFloat(state.stem), effective);
      if (this.tempo !== 1) {
        pcm = timeStretchStereo(
          pcm instanceof Int16Array ? pcm16ToFloat(pcm) : pcm, this.tempo);
      }
      state.rendered = pcm;
      state.renderedKey = key;
      // Memory cap: identity render shares Int16 stem storage;
      // non-identity renders are full-song float copies — keep at most 2,
      // evict least-recently-rendered (recomputed on demand).
      this.renderedLru = this.renderedLru.filter((x) => x !== state);
      if (pcm !== state.stem.pcm16) {
        this.renderedLru.push(state);
        while (this.renderedLru.length > 2) {
          const evicted = this.renderedLru.shift()!;
          evicted.rendered = null;
          evicted.renderedKey = undefined;
        }
      }
    }
    return state.rendered;
  }

  /** Float render for export DSP (materializes Int16 identity). */
  private renderStemFloat(state: StemState): Float32Array {
    const rendered = this.renderStem(state);
    return rendered instanceof Int16Array ? pcm16ToFloat(rendered) : rendered;
  }

  // ---------- Player bar (seek / preview / phone music player) ----------
  private playerBar(): HTMLElement {
    const bar = el("section", this.playerCollapsed ? "player-bar collapsed" : "player-bar");
    bar.setAttribute("aria-label", "Music player");
    const title = el("div", "player-title",
      `${this.player.title} — ${this.player.mode === "stems"
          ? this.stemsB.length
            ? `${this.abMode === "ensemble" ? "ensemble" : this.abMode.toUpperCase()} stems preview`
            : "stems preview"
          : "original"}`);
    title.dataset.player = "title";
    const controls = el("div", "row player-controls");
    const mk = (action: string, label: string, primary = false) => {
      const button = el("button", primary ? "primary" : "", label);
      button.dataset.player = action;
      return button;
    };
    const back = mk("back", "-10s");
    back.onclick = () => void this.player.seekBy(-10);
    const toggle = mk("toggle", this.player.state === "playing" ? "Pause" : "Play", true);
    toggle.onclick = () => void this.player.toggle();
    const stop = mk("stop", "Stop");
    stop.onclick = () => this.player.stop();
    const fwd = mk("fwd", "+10s");
    fwd.onclick = () => void this.player.seekBy(10);
    const loop = mk("loop", "Loop");
    loop.setAttribute("aria-pressed", String(this.player.loop));
    if (this.player.loop) loop.classList.add("active");
    loop.onclick = () => this.player.setLoop(!this.player.loop);
    const original = mk("original", "Original");
    original.disabled = !this.source;
    original.title = this.source ? "Preview the untouched song" : "Original song unavailable (stems-only project)";
    if (this.player.mode === "original") original.classList.add("active");
    original.onclick = () => void this.player.setMode("original");
    const stemsBtn = mk("stems", "Stems");
    stemsBtn.disabled = !this.stems.length;
    stemsBtn.title = this.stems.length ? "Preview the stem mix" : "Separate into stems first";
    if (this.player.mode === "stems") stemsBtn.classList.add("active");
    stemsBtn.onclick = () => void this.player.setMode("stems");
    controls.append(back, toggle, stop, fwd, loop, original, stemsBtn);
    if (this.stemsB.length) {
      for (const [mode, label] of [["a", "A"], ["b", "B"], ["ensemble", "Ens"]] as const) {
        const btn = mk(`ab-${mode}`, label);
        btn.title = mode === "ensemble"
          ? "Preview ensemble average of A and B"
          : `Preview ${mode.toUpperCase()} stems`;
        if (this.player.mode === "stems" && this.abMode === mode) btn.classList.add("active");
        btn.onclick = () => this.setAbMode(mode);
        controls.append(btn);
      }
    }

    const seekRow = el("div", "row player-seek-row");
    const time = el("span", "player-time", formatTime(this.player.positionSec()));
    time.dataset.player = "time";
    const seek = el("input", "player-seek");
    seek.type = "range";
    seek.min = "0";
    seek.max = String(Math.max(0.1, this.player.durationSec));
    seek.step = "0.1";
    seek.value = String(this.player.positionSec());
    seek.setAttribute("aria-label", "Seek");
    seek.dataset.player = "seek";
    // Scrub: label follows the thumb, audio seeks on release (change),
    // so dragging does not restart buffer sources dozens of times.
    seek.oninput = () => {
      this.playerScrubbing = true;
      time.textContent = formatTime(Number(seek.value));
    };
    seek.onchange = () => {
      this.playerScrubbing = false;
      void this.player.seek(Number(seek.value));
    };
    const total = el("span", "player-time", formatTime(this.player.durationSec));
    seekRow.append(time, seek, total);

    // Waveform (original) + loop region: drag to select, tap to seek,
    // double-tap clears; Set A/B for precision, toggle keeps region.
    const wave = this.source ? createWaveform({
      peaks: this.ensurePeaks(this.source.pcm, this.selectedSongId),
      durationSec: this.player.durationSec,
      mode: "select",
      label: "Song waveform — drag to select a loop region, tap to seek",
      onSeek: (sec) => void this.player.seek(sec),
      onRegionChange: (region) => this.applyLoopRegion(region),
    }) : null;
    const loopRow = el("div", "row player-loop-row");
    const setA = mk("loop-a", "Set A");
    setA.title = "Loop region start = current position";
    setA.onclick = () => {
      this.loopDraft.a = this.player.positionSec();
      if (this.loopDraft.b !== undefined && this.loopDraft.b > this.loopDraft.a) {
        this.applyLoopRegion({ startSec: this.loopDraft.a, endSec: this.loopDraft.b });
      } else {
        this.status = `Loop start A = ${formatTime(this.loopDraft.a)} — now Set B at the end.`;
        this.renderStatus(); this.syncPlayerUi();
      }
    };
    const setB = mk("loop-b", "Set B");
    setB.title = "Loop region end = current position";
    setB.onclick = () => {
      this.loopDraft.b = this.player.positionSec();
      if (this.loopDraft.a !== undefined && this.loopDraft.b > this.loopDraft.a) {
        this.applyLoopRegion({ startSec: this.loopDraft.a, endSec: this.loopDraft.b });
      } else {
        this.status = `Loop end B = ${formatTime(this.loopDraft.b)} — now Set A at the start.`;
        this.renderStatus(); this.syncPlayerUi();
      }
    };
    const regionToggle = mk("loop-region", "Loop region");
    regionToggle.setAttribute("aria-pressed", String(this.player.loopRegionOn));
    if (this.player.loopRegionOn) regionToggle.classList.add("active");
    regionToggle.onclick = () => {
      if (!this.player.loopRegion) {
        this.status = "No loop region yet — drag on the waveform, or Set A then Set B.";
        this.renderStatus();
        return;
      }
      void this.player.setLoopRegionOn(!this.player.loopRegionOn)
        .then(() => this.syncPlayerUi());
      this.syncPlayerUi();
    };
    const clearRegion = mk("loop-clear", "Clear");
    clearRegion.onclick = () => this.applyLoopRegion(null);
    const regionLabel = el("span", "player-region-label", "");
    regionLabel.dataset.player = "region-label";
    loopRow.append(setA, setB, regionToggle, clearRegion, regionLabel);

    const collapse = el("button", "player-collapse",
      this.playerCollapsed ? "Expand player" : "Collapse player");
    collapse.onclick = () => { this.playerCollapsed = !this.playerCollapsed; this.render(); };
    bar.append(title, controls, seekRow);
    if (!this.playerCollapsed) {
      if (wave) bar.append(wave);
      bar.append(loopRow);
    }
    bar.append(collapse);
    return bar;
  }

  /** Update only the player DOM (tick + state changes; no full render,
   *  cached refs only). Tick path (4 Hz) skips waveforms while the rAF
   *  playhead runs, and skips DOM entirely while hidden (Media Session
   *  position still syncs via onChange/tick caller). */
  private syncPlayerUi(fromTick = false): void {
    if (!this.playerRefs.size) return;
    if (fromTick && typeof document !== "undefined" && document.hidden) {
      this.syncMediaSession();
      return;
    }
    const q = (action: string) => this.playerRefs.get(action) ?? null;
    const toggle = q("toggle");
    if (toggle) toggle.textContent = this.player.state === "playing" ? "Pause" : "Play";
    const title = q("title");
    if (title) {
      title.textContent =
        `${this.player.title} — ${this.player.mode === "stems"
          ? this.stemsB.length
            ? `${this.abMode === "ensemble" ? "ensemble" : this.abMode.toUpperCase()} stems preview`
            : "stems preview"
          : "original"}`;
    }
    for (const [action, active] of [
      ["loop", this.player.loop],
      ["original", this.player.mode === "original"],
      ["stems", this.player.mode === "stems"],
    ] as const) {
      const node = q(action);
      node?.classList.toggle("active", active);
      if (action === "loop") node?.setAttribute("aria-pressed", String(active));
      if (action === "stems") (node as HTMLButtonElement | null)!.disabled = !this.stems.length;
    }
    for (const mode of ["a", "b", "ensemble"] as const) {
      q(`ab-${mode}`)?.classList.toggle("active",
        this.player.mode === "stems" && this.abMode === mode);
    }
    if (!this.playerScrubbing) {
      const seek = q("seek") as HTMLInputElement | null;
      if (seek) seek.value = String(this.player.positionSec());
      const time = q("time");
      if (time) time.textContent = formatTime(this.player.positionSec());
    }
    const regionToggle = q("loop-region");
    if (regionToggle) {
      regionToggle.classList.toggle("active", this.player.loopRegionOn);
      regionToggle.setAttribute("aria-pressed", String(this.player.loopRegionOn));
    }
    const regionLabel = q("region-label");
    if (regionLabel) {
      const region = this.player.loopRegion;
      regionLabel.textContent = region
        ? `${formatTime(region.startSec)}–${formatTime(region.endSec)}${this.player.loopRegionOn ? "" : " (off)"}`
        : this.loopDraft.a !== undefined || this.loopDraft.b !== undefined
          ? `A ${this.loopDraft.a !== undefined ? formatTime(this.loopDraft.a) : "…"} · B ${this.loopDraft.b !== undefined ? formatTime(this.loopDraft.b) : "…"}`
          : "drag waveform to loop a section";
    }
    if (!fromTick || this.waveformRaf === null) this.syncWaveforms();
    this.syncLyricsHighlight();
    this.ensureWaveformRaf();
  }

  /** Playhead + region overlay on every waveform (player + stems). */
  private syncWaveforms(): void {
    const position = this.player.positionSec();
    const region = this.player.loopRegionOn ? this.player.loopRegion : null;
    for (const node of this.waveformNodes) {
      if (!node.isConnected) continue;
      updateWaveformPosition(node, position, this.player.durationSec);
      updateWaveformRegion(node, region, this.player.durationSec);
    }
  }

  /** Playhead while playing: 30 fps cap (was 60), transform writes on
   *  cached refs, paused while hidden (tick keeps Media Session). */
  private ensureWaveformRaf(): void {
    const visible = typeof document === "undefined" || !document.hidden;
    if (this.player.state === "playing" && visible) {
      if (this.waveformRaf === null && typeof requestAnimationFrame !== "undefined") {
        const step = (now: number) => {
          this.waveformRaf = null;
          if (this.player.state !== "playing") return;
          if (now - this.waveformRafAt >= 33) {
            this.waveformRafAt = now;
            this.syncWaveforms();
          }
          this.ensureWaveformRaf();
        };
        this.waveformRaf = requestAnimationFrame(step);
      }
    } else if (this.waveformRaf !== null && typeof cancelAnimationFrame !== "undefined") {
      cancelAnimationFrame(this.waveformRaf);
      this.waveformRaf = null;
    }
  }

  /** Songs tab preview: load (if needed) and play the original. */
  private async previewSong(song: SavedSong): Promise<void> {
    if (song.id !== this.selectedSongId || !this.source) {
      if (!(await this.loadSong(song, { keepStems: false }))) { this.render(); return; }
    }
    this.status = `Previewing "${song.title}" — controls in the player above, and on your phone's music player.`;
    this.render();
    await this.player.play();
  }

  // ---------- Songs (audio library, separate from Models) ----------
  // ---------- Roadmap #11: batch separation queue ----------
  private setBatch(items: BatchItem[]): void {
    this.batchItems = items;
    saveBatchQueue(items);
  }

  private batchModel(): AudioModel | undefined {
    const chosen = this.catalog.find((m) => m.id === this.batchModelId);
    if (chosen && isSelectableSeparation(chosen)) return chosen;
    return this.activeModel("separation");
  }

  private enqueueSong(song: SavedSong): void {
    const model = this.batchModel();
    if (!model) {
      this.status = "No separation model is available to queue with.";
      this.renderStatus();
      return;
    }
    const before = this.batchItems.length;
    this.setBatch(enqueueBatch(this.batchItems, newBatchItem({
      songId: song.id, songTitle: song.title,
      modelId: model.id, modelName: model.name, route: this.batchRoute,
    })));
    this.status = this.batchItems.length > before
      ? `Queued "${song.title}" for ${model.name} (${this.batchRouteLabel(this.batchRoute)}). ` +
        `Start the queue below when ready — plug in for a long batch.`
      : `"${song.title}" is already queued for ${model.name} (${this.batchRouteLabel(this.batchRoute)}).`;
    this.addLog("separation", `batch enqueue "${song.title}" ${model.id} route=${this.batchRoute}`);
    this.render();
  }

  private batchRouteLabel(route: BatchRoute): string {
    return route === "companion" ? "companion"
      : route === "local" ? "this device" : "auto (Settings route)";
  }

  private cancelBatch(id: string): void {
    const item = this.batchItems.find((x) => x.id === id);
    this.setBatch(cancelBatchItem(this.batchItems, id));
    if (item?.status === "running") this.abort?.abort();
    this.status = item ? `Batch item "${item.songTitle}" cancelled.` : "Batch item cancelled.";
    this.render();
  }

  /**
   * Sequential batch runner: one separation at a time through the same
   * runSeparation path as Studio (companion job API / worker / local
   * per item route), each success auto-saved as a project. A failure
   * marks that item and the queue moves on; cancel stops the running
   * item via the shared abort controller.
   */
  private async processBatch(): Promise<void> {
    if (this.batchRunning) return;
    if (this.separating || this.downloadingModel || this.downloadingAudio) {
      this.status = "A separation/download is already running — start the batch queue when it finishes.";
      this.renderStatus();
      return;
    }
    this.batchRunning = true;
    let processed = 0;
    try {
      for (;;) {
        const item = nextQueuedBatch(this.batchItems);
        if (!item) break;
        processed++;
        const song = this.songs.find((x) => x.id === item.songId);
        const model = this.catalog.find((m) => m.id === item.modelId);
        if (!song) {
          this.setBatch(markBatchFailed(this.batchItems, item.id,
            "song is no longer in Saved songs — upload it again"));
          continue;
        }
        if (!model || !isSelectableSeparation(model)) {
          this.setBatch(markBatchFailed(this.batchItems, item.id,
            `model ${item.modelName} is not available to separate with`));
          continue;
        }
        this.setBatch(markBatchRunning(this.batchItems, item.id));
        this.status = `Batch: separating "${item.songTitle}" with ${item.modelName} ` +
          `(${this.batchRouteLabel(item.route)})…`;
        this.addLog("separation", `batch start "${item.songTitle}" ${item.modelId} route=${item.route}`);
        this.render();
        if (!(await this.loadSong(song, { keepStems: false, quiet: true }))) {
          this.setBatch(markBatchFailed(this.batchItems, item.id,
            "could not load/decode the saved song audio"));
          this.render();
          continue;
        }
        // Mirror live progress into the queue row (percent when known).
        let lastShown = -1;
        const poll = setInterval(() => {
          const fraction = this.progress.fraction;
          this.setBatch(markBatchProgress(this.batchItems, item.id, fraction));
          const shown = fraction === null ? -1 : Math.floor(fraction * 100);
          if (shown !== lastShown && this.view === "songs") {
            lastShown = shown;
            this.render();
          }
        }, 1000);
        let ok = false;
        try {
          ok = await this.runSeparation(item.modelId, { route: item.route });
        } finally {
          clearInterval(poll);
        }
        const current = this.batchItems.find((x) => x.id === item.id);
        if (current?.status === "cancelled") {
          this.addLog("separation", `batch cancelled "${item.songTitle}"`);
          this.render();
          continue;
        }
        if (!ok || !this.stems.length) {
          this.setBatch(markBatchFailed(this.batchItems, item.id,
            this.status.replace(/^Separation failed: /, "") || "separation failed"));
          this.addLog("errors", `batch failed "${item.songTitle}": ${this.status}`);
          this.render();
          continue;
        }
        // Auto-save as a project so batch results survive reopening.
        let projectId: string | null = null;
        if (this.projectStore.persistent) {
          try {
            const meta = await this.projectStore.save({
              name: item.songTitle,
              songId: song.id,
              songTitle: item.songTitle,
              modelId: model.id,
              modelName: model.name,
              sampleRate: this.stems[0].stem.sampleRate,
              durationSec: this.source?.durationSec ??
                stemDurationSec(this.stems[0].stem),
              stems: this.stems.map((st) => ({
                name: st.stem.name, pcm16: st.stem.pcm16, semitones: st.semitones,
                gain: st.gain, muted: st.muted, detached: st.detached,
                pan: st.pan, eq: st.eq, solo: st.solo,
              })),
              loopRegion: null,
              musicTools: null,
              appVersion: APP_VERSION,
            });
            projectId = meta.id;
            this.currentProjectId = meta.id;
            this.projects = this.projectStore.list();
          } catch (err) {
            this.addLog("errors",
              `batch project auto-save failed "${item.songTitle}": ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        this.setBatch(markBatchDone(this.batchItems, item.id, projectId));
        this.addLog("separation",
          `batch done "${item.songTitle}" project=${projectId ?? "none"}`);
        this.render();
      }
    } finally {
      this.batchRunning = false;
      if (processed) {
        const summary = batchSummary(this.batchItems);
        this.status = `Batch queue finished: ${summary.done} done, ${summary.failed} failed, ` +
          `${summary.cancelled} cancelled. Results are saved as projects below.`;
      }
      this.render();
    }
  }

  private batchSection(): HTMLElement {
    const box = el("div", "batch-queue");
    box.append(el("h3", "", "Batch separation queue"));
    const summary = batchSummary(this.batchItems);
    box.append(el("p", "meta",
      "Queue songs, pick a model and where it runs, then start — items separate one at a time " +
      "and each result is saved as a project automatically. The queue survives reopening " +
      "(an interrupted item restarts). Plug in / keep battery up for a long batch; " +
      "separation is the heaviest thing this app does."));
    const model = this.batchModel();
    const controls = el("div", "row");
    controls.append(createPicker({
      ariaLabel: "Batch separation model",
      value: model?.id ?? "",
      placeholder: "Batch model",
      disabled: this.batchRunning,
      options: this.catalog
        .filter((m) => m.task === "separation" && isSelectableSeparation(m))
        .map((m) => ({
          value: m.id,
          label: m.name,
          hint: isCompanionModel(m) ? "companion only" : modelSizeLabel(m),
        })),
      onChange: (value) => { this.batchModelId = value; this.render(); },
    }));
    controls.append(createPicker({
      ariaLabel: "Batch route",
      value: this.batchRoute,
      placeholder: "Where it runs",
      disabled: this.batchRunning,
      options: [
        { value: "auto", label: "Auto (Settings route)" },
        { value: "companion", label: "Companion" },
        { value: "local", label: "This device" },
      ],
      onChange: (value) => { this.batchRoute = value as BatchRoute; this.render(); },
    }));
    box.append(controls);
    const actions = el("div", "row");
    const queueAll = el("button", "", `Queue all ${this.songs.length} songs`);
    queueAll.disabled = !this.songs.length || !model;
    queueAll.onclick = () => { for (const song of this.songs) this.enqueueSong(song); };
    const start = el("button", "primary",
      this.batchRunning ? "Batch running…" : `Start queue (${summary.queued})`);
    start.disabled = this.batchRunning || this.separating || !summary.queued;
    start.onclick = () => void this.processBatch();
    const cancelAll = el("button", "", "Cancel all");
    cancelAll.disabled = !summary.queued && !summary.running;
    cancelAll.onclick = () => {
      const wasRunning = summary.running > 0;
      this.setBatch(cancelAllBatch(this.batchItems));
      if (wasRunning) this.abort?.abort();
      this.status = "Batch queue cancelled.";
      this.render();
    };
    const clear = el("button", "", "Clear finished");
    clear.disabled = !(summary.done || summary.failed || summary.cancelled);
    clear.onclick = () => { this.setBatch(clearFinishedBatch(this.batchItems)); this.render(); };
    actions.append(queueAll, start, cancelAll, clear);
    box.append(actions);
    if (!this.batchItems.length) {
      box.append(el("p", "meta", "Queue is empty — tap Queue on a song above, or Queue all songs."));
      return box;
    }
    const list = el("div", "model-list");
    for (const item of this.batchItems) {
      const card = el("div", "model-card");
      const percent = item.status === "running"
        ? item.fraction !== null ? ` · ${Math.round(item.fraction * 100)}%` : " · working…"
        : "";
      card.append(el("h4", "", item.songTitle),
        el("p", "meta",
          `${item.status}${percent} · ${item.modelName} · ${this.batchRouteLabel(item.route)}` +
          (item.note ? ` · ${item.note}` : "") +
          (item.projectId ? " · saved as project" : "")));
      const row = el("div", "row");
      if (item.status === "queued" || item.status === "running") {
        const cancel = el("button", "", "Cancel item");
        cancel.onclick = () => this.cancelBatch(item.id);
        row.append(cancel);
      }
      if (item.status === "done" && item.projectId) {
        const project = this.projects.find((x) => x.id === item.projectId);
        if (project) {
          const load = el("button", "primary", "Load project");
          load.disabled = this.separating;
          load.onclick = () => void this.loadProject(project);
          row.append(load);
        }
      }
      if (item.status === "failed" || item.status === "cancelled") {
        const retry = el("button", "", "Re-queue");
        retry.onclick = () => {
          const song = this.songs.find((x) => x.id === item.songId);
          if (song) {
            this.batchModelId = item.modelId;
            this.batchRoute = item.route;
            this.enqueueSong(song);
          } else {
            this.status = `"${item.songTitle}" is no longer in Saved songs.`;
            this.renderStatus();
          }
        };
        row.append(retry);
      }
      if (row.children.length) card.append(row);
      list.append(card);
    }
    box.append(list);
    return box;
  }

  // ---------- Roadmap #14: ZIP + share export ----------
  /** Share one WAV via the share sheet, download when unavailable. */
  private async sharePcm(pcm: Float32Array, sampleRate: number, name: string): Promise<void> {
    const result = await shareOrDownload(
      encodeWav(pcm, sampleRate), `${safeFileName(name)}.wav`, { title: name });
    this.status = result.status;
    this.addLog("app", `share export ${name} via=${result.via}`);
    this.renderStatus();
  }

  private projectJson(meta: {
    name: string; songTitle: string; modelId: string; modelName: string;
    sampleRate: number; durationSec: number; transpose: number; tempo: number;
    stems: { name: string; semitones: number; gain: number; muted: boolean;
      detached: boolean; pan: number; eq: StemEq; solo: boolean }[];
  }): Blob {
    return new Blob([JSON.stringify({
      app: "out-of-pitch", schema: 1, exportedAt: new Date().toISOString(),
      appVersion: APP_VERSION, ...meta,
      files: ["mix.wav", ...meta.stems.map((x) => `stems/${safeFileName(x.name)}.wav`)],
    }, null, 2)], { type: "application/json" });
  }

  /** ZIP of the current Studio stems: mix + rendered stems + project.json. */
  private async exportCurrentZip(): Promise<void> {
    if (!this.stems.length) return;
    const name = safeFileName(this.source?.title ?? this.stemsModel?.name ?? "out-of-pitch");
    this.status = `Building ZIP for "${name}" (mix + ${this.stems.length} stems)…`;
    this.renderStatus();
    try {
      const sampleRate = this.stems[0].stem.sampleRate;
      const anySolo = this.stems.some((state) => state.solo);
      const audible = this.stems.filter((state) => isAudible(state, anySolo));
      const mix = mixDown(
        audible.map((state) => ({
          pcm: this.renderStemFloat(state), mix: this.stemMix(state), gain: state.gain,
        })), sampleRate);
      const zip = await createZipBlob([
        { name: "mix.wav", data: encodeWav(mix, sampleRate) },
        ...this.stems.map((state) => ({
          name: `stems/${safeFileName(state.stem.name)}.wav`,
          data: encodeWav(
            applyMixOffline(this.renderStemFloat(state), this.stemMix(state), state.gain, sampleRate),
            sampleRate),
        })),
        {
          name: "project.json",
          data: this.projectJson({
            name, songTitle: this.source?.title ?? name,
            modelId: this.stemsModel?.id ?? "unknown",
            modelName: this.stemsModel?.name ?? "Unknown model",
            sampleRate,
            durationSec: this.source?.durationSec ??
              stemDurationSec(this.stems[0].stem),
            transpose: this.transpose, tempo: this.tempo,
            stems: this.stems.map((st) => ({
              name: st.stem.name, semitones: st.semitones, gain: st.gain,
              muted: st.muted, detached: st.detached,
              pan: st.pan, eq: st.eq, solo: st.solo,
            })),
          }),
        },
      ]);
      const result = await shareOrDownload(zip, `${name} - stems.zip`, { title: `${name} stems` });
      this.status = `${result.status} (${sizeLabel(zip.size)}, mix + ${this.stems.length} stems + project.json)`;
      this.addLog("app", `zip export current ${name} ${zip.size}B via=${result.via}`);
    } catch (err) {
      this.status = `ZIP export failed: ${err instanceof Error ? err.message : String(err)}`;
      this.addLog("errors", `zip export failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.renderStatus();
  }

  /** ZIP of a saved project without disturbing the Studio state. */
  private async exportProjectZip(meta: ProjectMeta): Promise<void> {
    this.status = `Building ZIP for project "${meta.name}"…`;
    this.renderStatus();
    try {
      const { stems } = await this.projectStore.load(meta.id);
      const anySolo = stems.some((state) => state.solo);
      const audible = stems.filter((state) => isAudible(state, anySolo));
      const transpose = meta.musicTools?.transpose ?? 0;
      const render = (state: (typeof stems)[number]) => {
        const effective = state.semitones + transpose;
        return effective === 0 ? stemFloat(state.stem) : pitchShiftStereo(stemFloat(state.stem), effective);
      };
      const mix = mixDown(
        audible.map((state) => ({
          pcm: render(state),
          mix: { pan: state.pan, eq: state.eq, solo: state.solo },
          gain: state.gain,
        })), meta.sampleRate);
      const zip = await createZipBlob([
        { name: "mix.wav", data: encodeWav(mix, meta.sampleRate) },
        ...stems.map((state) => ({
          name: `stems/${safeFileName(state.stem.name)}.wav`,
          data: encodeWav(
            applyMixOffline(render(state),
              { pan: state.pan, eq: state.eq, solo: state.solo },
              state.gain, meta.sampleRate),
            meta.sampleRate),
        })),
        {
          name: "project.json",
          data: this.projectJson({
            name: meta.name, songTitle: meta.songTitle,
            modelId: meta.modelId, modelName: meta.modelName,
            sampleRate: meta.sampleRate, durationSec: meta.durationSec,
            transpose, tempo: meta.musicTools?.tempo ?? 1,
            stems: stems.map((st) => ({
              name: st.stem.name, semitones: st.semitones, gain: st.gain,
              muted: st.muted, detached: st.detached,
              pan: st.pan, eq: st.eq, solo: st.solo,
            })),
          }),
        },
      ]);
      const result = await shareOrDownload(
        zip, `${safeFileName(meta.name)} - stems.zip`, { title: `${meta.name} stems` });
      this.status = `${result.status} (${sizeLabel(zip.size)}, mix + ${stems.length} stems + project.json)`;
      this.addLog("app", `zip export project ${meta.id} ${zip.size}B via=${result.via}`);
    } catch (err) {
      this.status = `ZIP export failed: ${err instanceof Error ? err.message : String(err)}`;
      this.addLog("errors", `zip project export failed ${meta.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.renderStatus();
  }

  private songsView(): HTMLElement {
    const section = el("section", "card");
    section.append(el("h2", "", "Audio library"));
    section.append(el("p", "meta", `${this.songs.length} saved song(s) on this device. Separate from the model library.`));
    const search = el("input"); search.type = "search"; search.placeholder = "Search songs…";
    const list = el("div", "model-list");
    const draw = () => {
      list.replaceChildren();
      for (const song of this.songs.filter((x) => x.title.toLowerCase().includes(search.value.toLowerCase()))) {
        const card = el("div", "model-card");
        card.append(el("h4", "", song.title),
          el("p", "meta", `${sizeLabel(song.sizeBytes)}${song.durationSec ? ` · ${song.durationSec.toFixed(0)}s` : ""} · ${song.origin}${song.id === this.selectedSongId ? " · SELECTED" : ""}`));
        const row = el("div", "row");
        const preview = el("button", "", "Preview");
        preview.onclick = () => void this.previewSong(song);
        const use = el("button", "primary", "Use in Studio");
        use.onclick = async () => { await this.loadSong(song, { keepStems: false }); this.view = "studio"; this.render(); };
        const queue = el("button", "", "Queue");
        queue.title = "Add to the batch separation queue below";
        queue.onclick = () => this.enqueueSong(song);
        const del = el("button", "", "Delete");
        del.onclick = async () => { await this.audioLibrary.delete(song.id); this.songs = this.audioLibrary.list(); this.render(); };
        row.append(preview, use, queue, del); card.append(row); list.append(card);
      }
      if (!list.children.length) list.append(el("p", "meta", "No songs match."));
    };
    search.oninput = debounce(draw); draw();
    section.append(search, list);
    section.append(this.batchSection());
    section.append(this.projectsSection());
    return section;
  }

  /** Saved projects (roadmap #5): stems + mixer, restorable after reopening. */
  private projectsSection(): HTMLElement {
    const box = el("div", "projects");
    box.append(el("h3", "", "Projects — saved stems + mixer"));
    if (!this.projects.length) {
      box.append(el("p", "meta", this.projectStore.persistent
        ? "No projects yet. Separate a song in Studio, then Save project under the mixer — " +
          "stems and mixer settings will be restorable here."
        : `Project saving is unavailable here (${this.words.noStorage}).`));
      return box;
    }
    const list = el("div", "model-list");
    for (const project of this.projects) {
      const card = el("div", "model-card");
      card.append(el("h4", "", project.name),
        el("p", "meta",
          `${new Date(project.updatedAt).toLocaleString()} · ${project.modelName} · ` +
          `${project.stems.length} stems (${project.stems.map((x) => x.name).join("/")}) · ` +
          `${sizeLabel(project.sizeBytes)}${project.id === this.currentProjectId ? " · OPEN" : ""}`));
      const row = el("div", "row");
      const load = el("button", "primary", "Load project");
      load.disabled = this.separating;
      load.onclick = () => void this.loadProject(project);
      const zip = el("button", "", "ZIP");
      zip.title = "Share/download this project as ZIP (mix + stems + project.json)";
      zip.disabled = this.separating;
      zip.onclick = () => void this.exportProjectZip(project);
      const del = el("button", "", "Delete");
      del.disabled = this.separating;
      del.onclick = () => void this.deleteProject(project);
      row.append(load, zip, del);
      card.append(row);
      list.append(card);
    }
    box.append(list);
    return box;
  }

  // ---------- Visual DJ + resource monitor ----------
  private visualizer(): HTMLElement {
    const canvas = el("canvas", "visualizer");
    canvas.width = 640; canvas.height = 140;
    canvas.setAttribute("aria-label", "Stem visualizer");
    const ctx = canvas.getContext("2d");
    if (ctx) {
      const stems = this.stems.filter((x) => !x.detached);
      const bars = 48;
      for (let i = 0; i < bars; i++) {
        let level = 0;
        for (const st of stems) {
          if (st.muted) continue;
          const pcm16 = st.stem.pcm16;
          const idx = Math.floor((i / bars) * (pcm16.length / 2)) * 2;
          level += Math.abs(pcm16[idx] ?? 0) / 32768 * st.gain;
        }
        const h = Math.min(1, level) * 120;
        const hue = 260 - (i / bars) * 80;
        ctx.fillStyle = `hsl(${hue} 90% 70%)`;
        ctx.save();
        ctx.translate(10 + i * 13, 135);
        ctx.transform(1, -0.18, 0, 1, 0, 0); // pseudo-3D lean
        ctx.fillRect(0, -h, 9, h);
        ctx.restore();
      }
    }
    return canvas;
  }

  private resourceMonitor(): HTMLElement {
    const box = el("div", "monitor");
    const mem = (performance as any).memory;
    const heap = mem ? `${sizeLabel(mem.usedJSHeapSize)} / ${sizeLabel(mem.jsHeapSizeLimit)} JS heap` : "JS heap: n/a";
    box.append(el("p", "meta",
      `${this.words.resources}: ${heap} · ` +
      `${navigator.hardwareConcurrency ?? "?"} CPU threads · heaviness: ${this.settings.heaviness}` +
      `${this.separating ? " · separating now" : ""}`));
    const disk = el("p", "meta", "Disk: checking…");
    void this.store.storageEstimate().then((est) => {
      disk.textContent = est ? `Disk: ${sizeLabel(est.usage)} used of ${sizeLabel(est.quota)} quota` : "Disk: n/a";
    });
    box.append(disk, el("p", "meta", currentCapabilities().summary));
    return box;
  }

  /** Export PCM in the chosen format. WAV is instant; MP3/M4A/Opus use
   *  MediaRecorder (realtime encode) with the best mime the browser offers. */
  private async exportPcm(pcm: Float32Array, sampleRate: number, name: string): Promise<void> {
    const format = this.settings.exportFormat;
    if (format === "wav") { downloadBlob(encodeWav(pcm, sampleRate), `${name}.wav`); return; }
    const mimes: Record<string, string[]> = {
      mp3: ["audio/mpeg"], m4a: ["audio/mp4", "audio/aac"],
      opus: ["audio/ogg;codecs=opus", "audio/webm;codecs=opus"],
    };
    const mime = (mimes[format] ?? []).find((m) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m));
    if (!mime) {
      this.status = `${format.toUpperCase()} ${this.words.encodeUnsupported} — exported WAV instead.`;
      downloadBlob(encodeWav(pcm, sampleRate), `${name}.wav`);
      this.renderStatus(); return;
    }
    this.status = `Encoding ${format.toUpperCase()} (realtime, ${(pcm.length / 2 / sampleRate).toFixed(0)}s)…`;
    this.renderStatus();
    const ctx = new AudioContext({ sampleRate });
    const buffer = ctx.createBuffer(2, pcm.length / 2, sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < data.length; i++) data[i] = pcm[i * 2 + ch];
    }
    const dest = ctx.createMediaStreamDestination();
    const recorder = new MediaRecorder(dest.stream, { mimeType: mime, audioBitsPerSecond: 192000 });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => chunks.push(e.data);
    const done = new Promise<void>((resolve) => { recorder.onstop = () => resolve(); });
    const src = ctx.createBufferSource(); src.buffer = buffer; src.connect(dest);
    recorder.start(); src.start();
    src.onended = () => recorder.stop();
    await done; await ctx.close();
    downloadBlob(new Blob(chunks, { type: mime }), `${name}.${format}`);
    this.status = `Exported ${name}.${format}.`;
    this.renderStatus();
  }

  // ---------- Library ----------
  private libraryView(): HTMLElement {
    const section = el("section", "card");
    section.append(el("h2", "", "Model library"));
    section.append(el("p", "meta",
      `${this.catalog.length} models · downloads ${this.store.persistent ? this.words.downloadsPersist : `are ${this.words.noStorage}`} · policy: ${this.settings.downloadPolicy}`));

    const search = el("input");
    search.type = "search";
    search.placeholder = "Search models (name, task, license, stem…)";
    let taskFilter: ModelTask | "all" = "all";
    const list = el("div", "model-list");
    const drawList = () => {
      list.replaceChildren();
      const models = searchModels(this.catalog, search.value, taskFilter);
      if (!models.length) list.append(el("p", "meta", "No models match."));
      for (const model of models) list.append(this.modelCard(model));
    };
    search.oninput = debounce(drawList);
    const taskPicker = createPicker({
      ariaLabel: "Filter by task",
      value: "all",
      placeholder: "All tasks",
      options: [
        { value: "all", label: "All tasks" },
        ...(Object.keys(TASK_LABELS) as ModelTask[]).map((task) => ({ value: task, label: TASK_LABELS[task] })),
      ],
      onChange: (value) => { taskFilter = value as ModelTask | "all"; drawList(); },
    });
    const controls = el("div", "row");
    controls.append(search, taskPicker);
    section.append(controls, list);

    section.append(el("h3", "", "Import model CSV"));
    section.append(el("p", "meta",
      "Columns: id,name,task,runtime,license,engine,sample_rate,stems,homepage,description,files,notes,size_bytes,size_note. " +
      "Imported rows merge by id. Download policy in Settings decides whether files download automatically, ask first, or never."));
    const csvFile = createFileButton({
      label: "Import CSV file…",
      accept: ".csv,text/csv",
      onFile: async (file) => { await this.importCsv(await file.text()); },
    });
    const csvText = el("textarea");
    csvText.placeholder = "…or paste CSV here";
    csvText.rows = 5;
    const importButton = el("button", "", "Import pasted CSV");
    importButton.onclick = () => void this.importCsv(csvText.value);
    const exportButton = el("button", "", "Download current catalog CSV");
    exportButton.onclick = async () => {
      const response = await fetch(`${import.meta.env.BASE_URL}models.csv`);
      downloadBlob(new Blob([await response.text()], { type: "text/csv" }), "models.csv");
    };
    section.append(csvFile, csvText, importButton, exportButton);
    drawList();
    return section;
  }

  private async importCsv(csv: string): Promise<void> {
    const parsed = parseModelCsv(csv);
    if (!parsed.models.length) {
      this.status = `CSV import failed: ${parsed.errors.join(" ") || "no models parsed."}`;
      this.render();
      return;
    }
    saveImportedCsv(csv);
    this.catalog = mergeCatalog(this.catalog, parsed.models);
    await this.refreshReady();
    this.status = `Imported ${parsed.models.length} models.${parsed.errors.length ? ` Warnings: ${parsed.errors.join(" ")}` : ""}`;
    this.render();
    // Honor the download policy for newly imported downloadable models.
    const downloadable = parsed.models.filter(
      (m) => m.files.length && !isCompanionModel(m) && !this.readyIds.has(m.id));
    if (downloadable.length && this.settings.downloadPolicy === "always") {
      for (const model of downloadable) await this.ensureDownloaded(model);
    } else if (downloadable.length && this.settings.downloadPolicy === "ask") {
      const total = downloadable.reduce((sum, m) => sum + totalSizeBytes(m), 0);
      const known = downloadable.every(hasKnownSize);
      if (await confirmDialog(`Download ${downloadable.length} imported model(s) now?`,
        `Total: ${known ? sizeLabel(total) : "unknown (some sizes missing)"}`)) {
        for (const model of downloadable) {
          if (await this.ensureDownloaded(model)) continue;
          break;
        }
      }
    }
  }

  private modelCard(model: AudioModel): HTMLElement {
    const card = el("article", "model-card");
    const ready = this.readyIds.has(model.id);
    const active = loadActiveModels()[model.task] === model.id;
    card.append(el("h4", "", model.name));
    card.append(el("p", "meta",
      `${TASK_LABELS[model.task]} · ${model.runtime}${isRunnable(model.engine) ? " · runnable here" : isCompanionModel(model) ? " · companion quality" : " · engine pending"} · ` +
      `${modelSizeLabel(model)} · ${model.license}` +
      `${model.sampleRate ? ` · ${(model.sampleRate / 1000).toFixed(1)} kHz` : ""}` +
      `${model.stems?.length ? ` · stems: ${model.stems.join("/")}` : ""}` +
      `${ready ? " · ● downloaded" : ""}${active ? " · ACTIVE" : ""}`));
    if (model.description) card.append(el("p", "",
      this.words.native ? model.description.replace(/\bin this browser\b/g, "in this app") : model.description));
    const note = cleanModelNote(model.notes);
    if (note) card.append(el("p", "meta", note));
    const row = el("div", "row");
    if (model.files.length && !ready && isRunnable(model.engine)) {
      const download = el("button", "", `Download (${modelSizeLabel(model)})`);
      download.disabled = this.separating || this.downloadingModel;
      download.onclick = () => void this.ensureDownloaded(model);
      row.append(download);
    }
    if (isCompanionModel(model)) {
      row.append(el("span", "meta",
        `Weights download on the companion on first run (${modelSizeLabel(model)}) — nothing to download here.`));
    } else if (model.files.length && !isRunnable(model.engine)) {
      row.append(el("span", "meta", "Download not offered until its engine lands — size above is for planning."));
    }
    if (ready) {
      const remove = el("button", "", "Delete download");
      remove.disabled = this.separating || this.downloadingModel;
      remove.onclick = async () => {
        await this.store.deleteModel(model);
        this.readyIds.delete(model.id);
        this.status = `${model.name} deleted.`;
        this.render();
      };
      row.append(remove);
    }
    if (!active && (model.task !== "separation" || isSelectableSeparation(model))) {
      const setActive = el("button", "", `Use for ${TASK_LABELS[model.task]}`);
      setActive.onclick = () => {
        setActiveModel(model.task, model.id);
        this.status = `${model.name} (${modelSizeLabel(model)}) is now the active ${TASK_LABELS[model.task]} model.` +
          (this.source ? ` Song kept: "${this.source.title}" — it stays selected in the Studio.` : "");
        this.render();
      };
      row.append(setActive);
    }
    if (model.homepage) {
      const link = el("a", "", "Homepage");
      link.href = model.homepage;
      link.target = "_blank";
      link.rel = "noreferrer";
      row.append(link);
    }
    card.append(row);
    return card;
  }

  // ---------- YouTube ----------

  /** Companion downloads per platform (Android Termux, iPhone guidance, computer). */
  private companionDownloads(): HTMLElement {
    const box = el("div", "monitor");
    box.append(el("h3", "", "Download the companion"));
    const base = import.meta.env.BASE_URL;
    const links: [string, string, string][] = [
      ["Android (Termux script)", `${base}companion/companion-termux.zsh`, "companion-termux.zsh"],
      ["Android instructions", `${base}companion/README-ANDROID.txt`, "README-ANDROID.txt"],
      ["iPhone / iPad instructions", `${base}companion/README-IPHONE.txt`, "README-IPHONE.txt"],
      ["Computer (server.mjs)", `${base}companion/server.mjs`, "server.mjs"],
      ["SCNet companion script (scnet_separate.py)", `${base}companion/scnet_separate.py`, "scnet_separate.py"],
      ["Computer instructions", `${base}companion/README-COMPUTER.txt`, "README-COMPUTER.txt"],
    ];
    const row = el("div", "row");
    for (const [label, href, name] of links) {
      const a = el("a", "download-link", label);
      a.href = href; a.download = name;
      row.append(a);
    }
    box.append(row, el("p", "meta", this.nativeApp
      ? "On this phone: run the script in Termux (same phone as this app), then the companion " +
        "answers at http://localhost:8787 for YouTube and native separation."
      : "Android: run the script in Termux on the same phone. iPhone: iOS cannot run a background " +
        "localhost companion — use the computer companion or upload files in Studio (everything else works)."));
    return box;
  }

  private youtubeView(): HTMLElement {
    const section = el("section", "card");
    section.append(el("h2", "", "YouTube source (via companion)"));
    section.append(el("p", "meta", this.words.youtubeIntro));

    section.append(this.companionDownloads());
    const results = el("div");
    const formatsBox = el("div");

    const listFormats = async (videoUrl: string) => {
      if (!videoUrl) {
        this.status = "Paste a YouTube URL first, or pick a search result above.";
        this.renderStatus();
        return;
      }
      this.status = "Asking companion for audio formats…";
      this.renderStatus();
      try {
        const { title, durationSec, formats } = await fetchYoutubeFormats(this.settings.companionUrl, videoUrl);
        this.status = `${title} (${durationSec.toFixed(0)}s): ${formats.length} audio formats. Higher bitrate = better separation input.`;
        formatsBox.replaceChildren(this.formatTable(title, videoUrl, rankFormats(formats)));
        formatsBox.scrollIntoView({ block: "nearest" });
      } catch (err) {
        this.status = err instanceof Error ? err.message : String(err);
      }
      this.renderStatus();
    };

    // 1) Search (bug #4: this was missing — only paste-URL existed).
    section.append(el("h3", "", "Search YouTube"));
    const searchInput = el("input");
    searchInput.type = "search";
    searchInput.placeholder = "Search YouTube (song, artist…)";
    searchInput.setAttribute("aria-label", "Search YouTube");
    searchInput.value = this.ytQuery;
    const searchButton = el("button", "primary", "Search");
    const runSearch = async () => {
      const query = searchInput.value.trim();
      this.ytQuery = query;
      if (!query) {
        this.status = "Type something to search YouTube for.";
        this.renderStatus();
        return;
      }
      searchButton.disabled = true;
      this.status = `Searching YouTube for "${query}"…`;
      this.renderStatus();
      try {
        this.ytResults = await searchYoutube(this.settings.companionUrl, query);
        this.ytSearched = true;
        this.status = this.ytResults.length
          ? `${this.ytResults.length} result(s) for "${query}". Pick one to list its audio formats.`
          : `No YouTube results for "${query}". Try different words, or paste a URL below.`;
        results.replaceChildren(this.searchResultsList(listFormats));
      } catch (err) {
        this.ytResults = [];
        this.ytSearched = true;
        results.replaceChildren();
        this.status = err instanceof Error ? err.message : String(err);
      } finally {
        searchButton.disabled = false;
        this.renderStatus();
      }
    };
    searchButton.onclick = () => void runSearch();
    searchInput.onkeydown = (event) => {
      if (event.key === "Enter") void runSearch();
    };
    const searchRow = el("div", "row");
    searchRow.append(searchInput, searchButton);
    section.append(searchRow);
    // Autocomplete: debounced companion suggestions, tap to search.
    const suggestBox = el("div", "suggestions");
    section.append(suggestBox);
    let suggestTimer: ReturnType<typeof setTimeout> | undefined;
    searchInput.oninput = () => {
      clearTimeout(suggestTimer);
      const q = searchInput.value.trim();
      if (q.length < 2) { suggestBox.replaceChildren(); return; }
      suggestTimer = setTimeout(async () => {
        try {
          const suggestions = await fetchSuggestions(this.settings.companionUrl, q);
          suggestBox.replaceChildren(...suggestions.map((text) => {
            const item = el("button", "suggestion", text);
            item.onclick = () => { searchInput.value = text; suggestBox.replaceChildren(); void runSearch(); };
            return item;
          }));
        } catch { suggestBox.replaceChildren(); }
      }, 250);
    };
    if (this.ytSearched) results.append(this.searchResultsList(listFormats));
    section.append(results);

    // 2) Paste a URL directly (kept from before).
    section.append(el("h3", "", "Or paste a YouTube URL"));
    const urlInput = el("input");
    urlInput.type = "url";
    urlInput.placeholder = "https://www.youtube.com/watch?v=…";
    urlInput.setAttribute("aria-label", "YouTube URL");
    const listButton = el("button", "primary", "List audio formats");
    listButton.onclick = () => void listFormats(urlInput.value.trim());
    urlInput.onkeydown = (event) => {
      if (event.key === "Enter") void listFormats(urlInput.value.trim());
    };
    const row = el("div", "row");
    row.append(urlInput, listButton);
    section.append(row, formatsBox);
    return section;
  }

  private searchResultsList(onPick: (videoUrl: string) => Promise<void>): HTMLElement {
    const list = el("div", "yt-results");
    if (!this.ytResults.length) {
      list.append(el("p", "meta", "No results to show."));
      return list;
    }
    for (const result of this.ytResults) {
      const card = el("div", "yt-result");
      if (result.thumbnailUrl) {
        const img = el("img", "yt-thumb");
        img.src = result.thumbnailUrl;
        img.alt = "";
        img.loading = "lazy";
        card.append(img);
      }
      const body = el("div", "yt-result-body");
      body.append(el("div", "yt-result-title", result.title));
      const meta = [result.channel, formatDuration(result.durationSec), formatViews(result.viewCount)]
        .filter(Boolean).join(" · ");
      if (meta) body.append(el("div", "meta", meta));
      const pick = el("button", "", "List audio formats");
      pick.onclick = () => void onPick(result.url);
      body.append(pick);
      card.append(body);
      list.append(card);
    }
    return list;
  }

  private formatTable(title: string, videoUrl: string, formats: AudioFormatOption[]): HTMLElement {
    const table = el("table", "formats");
    const head = el("tr");
    ["Codec", "Container", "Bitrate", "Sample rate", "Size", "Language", ""].forEach((h) => head.append(el("th", "", h)));
    table.append(head);
    for (const format of formats) {
      const row = el("tr");
      row.append(
        el("td", "", format.codec),
        el("td", "", format.container),
        el("td", "", `${format.bitrateKbps} kbps`),
        el("td", "", `${(format.sampleRateHz / 1000).toFixed(1)} kHz`),
        el("td", "", format.sizeBytes ? sizeLabel(format.sizeBytes) : "unknown"),
        el("td", "", `${format.language ?? ""}${format.original ? " (original)" : ""}`),
      );
      const use = el("button", "", "Use this");
      use.disabled = this.downloadingAudio || this.separating;
      use.onclick = async () => {
        if (this.downloadingAudio || this.separating) return;
        this.downloadingAudio = true;
        use.disabled = true;
        use.textContent = "Downloading…";
        this.status = `Downloading ${format.codec} ${format.bitrateKbps} kbps…`;
        this.renderStatus();
        try {
          const startedAt = performance.now();
          const blob = await downloadYoutubeAudio(this.settings.companionUrl, videoUrl, format, (done, total) => {
            const secs = Math.max(0.1, (performance.now() - startedAt) / 1000);
            const rate = done / secs;
            const eta = total > done && rate > 0 ? ` · ~${Math.ceil((total - done) / rate)}s left` : "";
            this.status = `Downloading audio… ${sizeLabel(done)}${total ? ` / ${sizeLabel(total)}` : ""} · ${sizeLabel(rate)}/s${eta}`;
            this.renderStatus();
          });
          await this.saveAndSelect(blob, title,
            `YouTube · ${format.codec}/${format.container} · ${format.bitrateKbps} kbps · ${(format.sampleRateHz / 1000).toFixed(1)} kHz · ${sizeLabel(blob.size)}`,
            `youtube:${videoUrl}:${format.id}`);
          this.view = "studio";
          if (!this.status.startsWith("Loaded, but")) {
            this.status = `Loaded from YouTube at ${format.bitrateKbps} kbps and saved to Saved songs. Choose a separation model.`;
          }
        } catch (err) {
          this.status = `Download failed: ${err instanceof Error ? err.message : String(err)}`;
        } finally {
          this.downloadingAudio = false;
        }
        this.render();
      };
      const cell = el("td");
      cell.append(use);
      row.append(cell);
      table.append(row);
    }
    const wrap = el("div", "formats-wrap");
    wrap.append(table);
    return wrap;
  }

  // ---------- Settings ----------
  /** Roadmap #18: measured storage by category + per-item delete. */
  private storageView(): HTMLElement {
    const wrap = el("div", "storage-manager");
    const report = this.storageReport;
    const measure = el("button", "primary",
      this.storageMeasuring ? "Measuring…" : report ? "Measure again" : "Measure storage");
    measure.disabled = this.storageMeasuring;
    measure.onclick = () => void this.refreshStorage();
    wrap.append(measure);
    if (!report) {
      wrap.append(el("p", "meta",
        "Measures what this app actually keeps on this device: downloaded " +
        "models, saved songs, projects, waveform cache and checkpoints."));
      return wrap;
    }
    if (!report.persistent) {
      wrap.append(el("p", "meta",
        `Persistent storage is unavailable here (${this.words.noStorage}) — ` +
        "downloads and projects last this session only."));
    }
    const quota = report.quotaBytes
      ? ` of ${sizeLabel(report.quotaBytes)} available to this app` : "";
    const usage = report.usageBytes !== null
      ? ` Browser-reported usage: ${sizeLabel(report.usageBytes)}${quota}.` : "";
    wrap.append(el("p", "meta",
      `Measured app data: ${sizeLabel(report.totalBytes)}.${usage}`));
    for (const cat of report.categories) {
      const head = el("div", "row");
      head.append(el("strong", "", `${cat.label}: ${sizeLabel(cat.bytes)}`));
      if (cat.id === "peaks" && cat.bytes > 0) {
        const clear = el("button", "", "Clear waveform cache");
        clear.onclick = () => void this.clearStorageDir("peaks",
          "Waveform cache cleared — waveforms recompute when needed.");
        head.append(clear);
      }
      if (cat.id === "checkpoints" && cat.bytes > 0) {
        const clear = el("button", "", "Clear checkpoints");
        clear.onclick = async () => {
          const ok = await confirmDialog("Clear separation checkpoints?",
            "An interrupted separation can no longer be resumed. Finished stems and projects are untouched.",
            "Clear checkpoints");
          if (ok) await this.clearStorageDir("checkpoints",
            "Checkpoints cleared — Resume is no longer offered for the interrupted separation.");
        };
        head.append(clear);
      }
      wrap.append(head);
      for (const entry of cat.entries.filter((e) => e.bytes > 0)) {
        wrap.append(this.storageEntryRow(cat.id, entry.path, entry.bytes));
      }
    }
    if (report.caches.length) {
      wrap.append(el("p", "meta",
        `App caches: ${report.caches.map((c) => `${c.name} (${c.entries} files)`).join(", ")}. ` +
        "Clearing forces the app shell and ONNX Runtime to download again; " +
        "offline separation will not work until they are back."));
      const clearCaches = el("button", "", "Clear app caches");
      clearCaches.onclick = async () => {
        const ok = await confirmDialog("Clear app caches?",
          "The app shell and ONNX Runtime download again on next use. Models, songs and projects stay.",
          "Clear caches");
        if (!ok) return;
        const deleted = await clearAppCaches();
        this.status = `Cleared ${deleted} app cache${deleted === 1 ? "" : "s"} — ` +
          "the next separation may re-download ONNX Runtime.";
        this.addLog("settings", `app caches cleared (${deleted})`);
        await this.refreshStorage();
      };
      wrap.append(clearCaches);
    }
    return wrap;
  }

  private storageEntryRow(
    category: string, path: string, bytes: number,
  ): HTMLElement {
    const row = el("div", "row storage-entry");
    const id = path.split("/").slice(1).join("/");
    let label = path;
    let onDelete: (() => Promise<void>) | null = null;
    if (category === "models") {
      const model = this.catalog.find((m) => m.id === id);
      label = model?.name ?? id;
      if (model) onDelete = async () => {
        await this.store.deleteModel(model);
        this.readyIds.delete(model.id);
        this.status = `Deleted downloaded model ${model.name} (${sizeLabel(bytes)} freed). ` +
          "It downloads again if you separate with it.";
      };
    } else if (category === "songs") {
      const song = this.songs.find((x) => x.id === id);
      label = song?.title ?? id;
      if (song) onDelete = async () => {
        await this.audioLibrary.delete(song.id);
        this.songs = this.audioLibrary.list();
        if (this.selectedSongId === song.id) {
          this.selectedSongId = null;
          this.source = null;
        }
        this.status = `Deleted saved song "${song.title}" (${sizeLabel(bytes)} freed).`;
      };
    } else if (category === "projects") {
      const project = this.projects.find((x) => x.id === id);
      label = project?.name ?? id;
      if (project) onDelete = async () => {
        await this.projectStore.delete(project.id);
        this.projects = this.projectStore.list();
        if (this.currentProjectId === project.id) this.currentProjectId = null;
        this.status = `Deleted project "${project.name}" (${sizeLabel(bytes)} freed).`;
      };
    }
    row.append(el("span", "meta", `${label} · ${sizeLabel(bytes)}`));
    if (onDelete) {
      const del = el("button", "", "Delete");
      del.onclick = async () => {
        const ok = await confirmDialog(`Delete ${label}?`,
          `${sizeLabel(bytes)} is removed from this device. This cannot be undone.`,
          "Delete");
        if (!ok) return;
        await onDelete!();
        this.addLog("settings", `storage delete ${path} ${bytes}B`);
        await this.refreshStorage();
      };
      row.append(del);
    }
    return row;
  }

  private async refreshStorage(): Promise<void> {
    this.storageMeasuring = true;
    this.render();
    try {
      this.storageReport = await measureStorage();
      this.addLog("settings",
        `storage measured total=${this.storageReport.totalBytes}B ` +
        this.storageReport.categories.map((c) => `${c.id}=${c.bytes}`).join(" "));
    } finally {
      this.storageMeasuring = false;
      this.render();
    }
  }

  private async clearStorageDir(
    name: "peaks" | "checkpoints", note: string,
  ): Promise<void> {
    if (name === "checkpoints") {
      await clearCheckpoint();
      this.checkpoint = null;
    } else {
      await clearOpfsDir(name);
    }
    this.status = note;
    this.addLog("settings", `storage cleared ${name}`);
    await this.refreshStorage();
  }

  // ---------- Roadmap #19: cloud sync (BYOK WebDAV) + backup ----------
  private localSyncPayload(now = Date.now()): SyncPayload {
    return buildSyncPayload({
      settings: this.settings,
      activeModels: loadActiveModels(),
      importedCsv: loadImportedCsv(),
      projects: this.projectStore.list(),
      appVersion: APP_VERSION,
      deviceId: loadSyncState().deviceId,
      now,
    });
  }

  /** Persist a merged payload locally (settings, picks, CSV, projects). */
  private applySyncPayload(payload: SyncPayload): void {
    this.settings = applySyncSettings(this.settings, payload.settings);
    saveSettings(this.settings);
    for (const [task, modelId] of Object.entries(payload.activeModels)) {
      setActiveModel(task, modelId);
    }
    if (payload.importedCsv !== null) saveImportedCsv(payload.importedCsv);
    this.projectStore.replaceIndex(payload.projects);
    this.projects = this.projectStore.list();
  }

  private syncFail(action: string, err: unknown): void {
    const message = redactSecrets(
      err instanceof Error ? err.message : String(err), this.webDav);
    this.syncNote = `${action} failed: ${message}`;
    this.status = this.syncNote;
    this.addLog("settings", `sync ${action} failed: ${message}`);
  }

  private async syncTest(): Promise<void> {
    this.syncBusy = true; this.render();
    try {
      this.syncNote = await new WebDavClient(this.webDav).testConnection();
      this.addLog("settings", "sync test ok");
    } catch (err) {
      this.syncFail("Connection test", err);
    } finally {
      this.syncBusy = false; this.render();
    }
  }

  /**
   * Push = download remote, merge (keep-both on conflict), upload merged,
   * apply merged locally. Pull = same merge, no upload. Neither ever
   * silently overwrites the other side.
   */
  private async syncRun(direction: "push" | "pull"): Promise<void> {
    this.syncBusy = true; this.render();
    try {
      const client = new WebDavClient(this.webDav);
      const state = loadSyncState();
      const local = this.localSyncPayload();
      const remote = await client.downloadPayload();
      const merged = remote
        ? mergeSyncPayloads(local, remote, state.lastSyncAt)
        : { payload: local, conflicts: [], projectsAdded: 0, projectsUpdated: 0, settingsFrom: "local" as const };
      let zipNote = "";
      if (direction === "push") {
        await client.uploadPayload(merged.payload);
        if (this.webDav.includeProjectZips) {
          let uploaded = 0;
          const skipped: string[] = [];
          for (const project of merged.payload.projects) {
            try {
              const { meta, files } = await this.projectStore.readFiles(project.id);
              const zip = await createZipBlob([
                { name: "project.json", data: new TextEncoder().encode(JSON.stringify(meta, null, 2)) },
                ...await Promise.all(files.map(async (f) => ({
                  name: f.name, data: new Uint8Array(await f.blob.arrayBuffer()),
                }))),
              ]);
              await client.putFile(projectZipName(project.id), zip);
              uploaded++;
            } catch { skipped.push(project.name); }
          }
          zipNote = ` Project ZIPs uploaded: ${uploaded}` +
            (skipped.length ? ` (skipped, stems not on this device: ${skipped.join(", ")})` : "") + ".";
        }
      } else if (this.webDav.includeProjectZips) {
        let downloaded = 0;
        const missing: string[] = [];
        for (const project of merged.payload.projects) {
          const localFiles = await this.projectStore.readFiles(project.id).catch(() => null);
          if (localFiles) continue;
          const zip = await client.getFile(projectZipName(project.id));
          if (!zip) { missing.push(project.name); continue; }
          const entries = parseZip(new Uint8Array(await zip.arrayBuffer()));
          const stemFiles = entries
            .filter((e) => e.name !== "project.json")
            .map((e) => ({ name: e.name.split("/").pop() ?? e.name, blob: new Blob([e.data as BlobPart]) }));
          await this.projectStore.importProject(project, stemFiles);
          downloaded++;
        }
        zipNote = ` Project ZIPs downloaded: ${downloaded}` +
          (missing.length ? ` (no ZIP on server for: ${missing.join(", ")})` : "") + ".";
      }
      this.applySyncPayload(merged.payload);
      saveSyncState({ ...state, lastSyncAt: Date.now() });
      const conflictNote = merged.conflicts.length
        ? ` Conflicts kept both ways: ${merged.conflicts.join(" ")}` : "";
      this.syncNote =
        `${direction === "push" ? "Pushed" : "Pulled"} sync file ` +
        `(${merged.payload.projects.length} projects, settings from ${merged.settingsFrom}, ` +
        `${merged.projectsAdded} added, ${merged.projectsUpdated} updated).${zipNote}${conflictNote}`;
      this.status = this.syncNote;
      this.addLog("settings",
        `sync ${direction} ok projects=${merged.payload.projects.length} ` +
        `added=${merged.projectsAdded} updated=${merged.projectsUpdated} ` +
        `conflicts=${merged.conflicts.length} zips=${this.webDav.includeProjectZips}`);
    } catch (err) {
      this.syncFail(direction === "push" ? "Push" : "Pull", err);
    } finally {
      this.syncBusy = false; this.render();
    }
  }

  private backupExport(): void {
    // Same payload as sync: settings + picks + CSV + project metadata.
    // The WebDAV password is not in it (never exported, by construction).
    downloadBlob(
      new Blob([JSON.stringify(this.localSyncPayload(), null, 2)],
        { type: "application/json" }),
      `out-of-pitch-backup-${new Date().toISOString().slice(0, 10)}.json`);
    this.syncNote = "Backup exported (settings, model picks, imported CSV, " +
      "project list). Project stem audio and the WebDAV password are not in it.";
    this.addLog("settings", "backup exported");
    this.render();
  }

  private async backupImport(file: File): Promise<void> {
    try {
      const remote = parseSyncPayload(await file.text());
      const state = loadSyncState();
      const merged = mergeSyncPayloads(this.localSyncPayload(), remote, state.lastSyncAt);
      this.applySyncPayload(merged.payload);
      this.syncNote = `Backup imported (${merged.payload.projects.length} projects, ` +
        `settings from ${merged.settingsFrom}).` +
        (merged.conflicts.length ? ` Conflicts: ${merged.conflicts.join(" ")}` : "") +
        " Project stems are not in a backup file — pull project ZIPs via WebDAV or re-separate.";
      this.status = this.syncNote;
      this.addLog("settings", `backup imported projects=${merged.payload.projects.length}`);
    } catch (err) {
      this.syncFail("Backup import", err);
    }
    this.render();
  }

  private syncView(): HTMLElement {
    const wrap = el("div", "sync-settings");
    const state = loadSyncState();
    wrap.append(el("p", "meta",
      "Sync settings, model picks and your project list to your own WebDAV " +
      "server (Nextcloud, ownCloud, NAS) — no account with us, nothing goes " +
      "anywhere else. The password stays on this device: it is never synced, " +
      "exported or logged. " +
      (state.lastSyncAt
        ? `Last sync: ${new Date(state.lastSyncAt).toLocaleString()}.`
        : "Never synced from this device yet.")));
    const url = el("input"); url.type = "url";
    url.placeholder = "https://cloud.example.com/remote.php/dav/files/you/";
    url.value = this.webDav.url;
    url.setAttribute("aria-label", "WebDAV server URL");
    url.onchange = () => {
      this.webDav = { ...this.webDav, url: url.value.trim() };
      saveWebDavConfig(this.webDav);
    };
    const urlLabel = el("label", "field", "WebDAV URL"); urlLabel.append(url); wrap.append(urlLabel);
    const user = el("input"); user.type = "text"; user.value = this.webDav.username;
    user.autocomplete = "username";
    user.setAttribute("aria-label", "WebDAV username");
    user.onchange = () => {
      this.webDav = { ...this.webDav, username: user.value.trim() };
      saveWebDavConfig(this.webDav);
    };
    const userLabel = el("label", "field", "Username"); userLabel.append(user); wrap.append(userLabel);
    const pass = el("input"); pass.type = "password"; pass.value = this.webDav.password;
    pass.autocomplete = "current-password";
    pass.setAttribute("aria-label", "WebDAV password (stays on this device)");
    pass.onchange = () => {
      this.webDav = { ...this.webDav, password: pass.value };
      saveWebDavConfig(this.webDav);
    };
    const passLabel = el("label", "field", "Password / app password (this device only)");
    passLabel.append(pass); wrap.append(passLabel);
    const zips = el("button", "", `Also sync project ZIPs (stem audio): ${this.webDav.includeProjectZips ? "on" : "off"}`);
    zips.onclick = () => {
      this.webDav = { ...this.webDav, includeProjectZips: !this.webDav.includeProjectZips };
      saveWebDavConfig(this.webDav);
      this.render();
    };
    wrap.append(zips);
    wrap.append(el("p", "meta",
      "Project ZIPs are ~42 MB per 4-stem song — off by default. " +
      "Browser limit: your server must send CORS headers for this app " +
      "(Allow-Origin, Allow-Methods incl. PROPFIND/PUT, Allow-Headers: " +
      "Authorization) or the browser blocks sync before it starts; " +
      "Nextcloud usually needs a CORS app or proxy headers. " +
      "Conflicts are never overwritten silently: a project changed on " +
      "both devices is kept as both copies."));
    const row = el("div", "row");
    const test = el("button", "", this.syncBusy ? "Working…" : "Test connection");
    test.disabled = this.syncBusy;
    test.onclick = () => void this.syncTest();
    const push = el("button", "primary", "Push to server");
    push.disabled = this.syncBusy;
    push.onclick = () => void this.syncRun("push");
    const pull = el("button", "", "Pull from server");
    pull.disabled = this.syncBusy;
    pull.onclick = () => void this.syncRun("pull");
    row.append(test, push, pull);
    wrap.append(row);
    if (this.syncNote) wrap.append(el("p", "meta", this.syncNote));
    const backupRow = el("div", "row");
    const exportBtn = el("button", "", "Export backup file");
    exportBtn.onclick = () => this.backupExport();
    const importBtn = createFileButton({
      label: "Import backup file…", accept: ".json,application/json",
      onFile: (file) => void this.backupImport(file),
    });
    backupRow.append(exportBtn, importBtn);
    wrap.append(el("p", "meta",
      "Offline path: one backup file with settings + project list (no stem audio, no password)."));
    wrap.append(backupRow);
    return wrap;
  }

  private settingsView(): HTMLElement {
    const section = el("section", "card");
    section.append(el("h2", "", "Settings"));
    const search = el("input"); search.type = "search";
    search.placeholder = "Search settings…"; search.setAttribute("aria-label", "Search settings");
    section.append(search);
    const groups: { title: string; keywords: string; build: (box: HTMLElement) => void }[] = [
      { title: "Performance", keywords: "heaviness eco balanced max cpu generation speed phone", build: (box) => {
        const picker = createPicker({ ariaLabel: "Heaviness", value: this.settings.heaviness, placeholder: "Heaviness",
          options: [
            { value: "eco", label: "Eco — phone stays usable", hint: "half overlap, yields between segments, slightly lower quality" },
            { value: "balanced", label: "Balanced", hint: "default quality, UI stays responsive" },
            { value: "max", label: "Max — fastest, hogs phone", hint: "full overlap, no yielding" },
          ],
          onChange: (v) => { this.settings.heaviness = v as Settings["heaviness"]; saveSettings(this.settings); this.addLog("settings", `heaviness=${v}`); this.render(); } });
        const label = el("div", "field", "Generation heaviness (applies to next separation)"); label.append(picker); box.append(label);
        // Numeric perf-mode config: defaults from perf.json, overrides here.
        const modeName = this.settings.heaviness;
        box.append(el("p", "meta",
          `Performance mode "${modeName}" values (built-in defaults; edits override and persist). ` +
          "overlapFraction: segmented crossfade overlap · stepFraction: SCNet segment step (smaller = slower, better) · " +
          `dutyCycleMs: yield between segments · threads: requested WASM threads (${this.words.threadsCap}).`));
        const fieldLabels: Record<keyof PerfModeConfig, string> = {
          overlapFraction: "overlapFraction (0–1)", stepFraction: "stepFraction (0.05–1)",
          dutyCycleMs: "dutyCycleMs (0–1000)", threads: "threads (1–16)",
        };
        for (const field of PERF_FIELDS) {
          const input = el("input");
          input.type = "number";
          input.step = field === "overlapFraction" || field === "stepFraction" ? "0.05" : "1";
          input.value = String(this.perfConfig[modeName][field]);
          input.setAttribute("aria-label", `${modeName} ${field}`);
          input.onchange = () => {
            const value = clampPerfValue(field, input.value);
            if (value === null) { input.value = String(this.perfConfig[modeName][field]); return; }
            input.value = String(value);
            this.settings.perfOverrides = {
              ...this.settings.perfOverrides,
              [modeName]: { ...this.settings.perfOverrides?.[modeName], [field]: value },
            };
            saveSettings(this.settings);
            this.perfConfig[modeName][field] = value;
            this.addLog("settings", `perf ${modeName}.${field}=${value}`);
          };
          const fieldLabel = el("label", "field", fieldLabels[field]);
          fieldLabel.append(input);
          box.append(fieldLabel);
        }
        const resetPerf = el("button", "", "Reset performance overrides to defaults");
        resetPerf.onclick = async () => {
          this.settings.perfOverrides = undefined;
          saveSettings(this.settings);
          this.perfConfig = await loadPerfConfig(undefined);
          this.addLog("settings", "perf overrides reset");
          this.render();
        };
        box.append(resetPerf);
        const mode = createPicker({ ariaLabel: "Compute mode", value: this.settings.computeMode, placeholder: "Compute mode",
          options: [
            ...(this.nativeApp ? [{ value: "native", label: "This device (native)", hint: "Spleeter and MDX models run natively in the app (XNNPACK, fastest on-device, progress notification); other models use the web engine. Falls back with the reason shown if native fails" }] : []),
            { value: "local", label: this.words.deviceLabel, hint: "separation runs locally, no server needed" },
            { value: "companion", label: "Native companion server (faster)", hint: "SCNet runs natively in the companion (Android Termux onnxruntime counts); other native models need audio-separator. Falls back to this device if the companion cannot separate" },
          ],
          onChange: async (v) => {
            this.settings.computeMode = v as Settings["computeMode"];
            this.settings.computeModeExplicit = true;
            saveSettings(this.settings);
            if (v === "companion") {
              try {
                const caps = await fetchCapabilities(this.settings.companionUrl);
                const quality = (caps.qualityModels ?? []).map((q) =>
                  `${q.file} ${q.downloaded ? "downloaded" : `not downloaded yet (${q.downloadNote ?? "first run"})`}`).join(", ");
                this.status = caps.separation
                  ? `Companion v${caps.version ?? "?"} separation ready (${caps.separationEngine}).` +
                    (quality ? ` Quality tier: ${quality}.` : "")
                  : `Companion reachable but native separation not installed. ${caps.hint ?? ""}`;
              } catch { this.status = "Companion not reachable — start it, or switch back to This device."; }
            }
            this.render();
          } });
        const modeLabel = el("div", "field", "Where separation runs"); modeLabel.append(mode); box.append(modeLabel);
        box.append(el("p", "meta", this.companionProbe === null
          ? "Companion: searching localhost:8787-8790…"
          : this.companionProbe.reachable
            ? `Companion: connected (v${this.companionProbe.version ?? "?"}) at ${this.companionProbe.url ?? this.settings.companionUrl}` +
              `${this.settings.computeModeExplicit ? "" : " — auto-detected; pick a mode above to make it explicit"}`
            : `Companion: not found on localhost:8787-8790 — ${this.words.companionStartHint}.`));
        const findCompanion = el("button", "", this.companionSearching ? "Searching…" : "Find companion");
        findCompanion.disabled = this.companionSearching;
        findCompanion.onclick = () => void this.detectCompanion(true);
        box.append(findCompanion);
        box.append(this.resourceMonitor());
      }},
      { title: "Downloads & companion", keywords: "download policy companion youtube url models", build: (box) => {
        const picker = createPicker({ ariaLabel: "Model downloads", value: this.settings.downloadPolicy, placeholder: "Download policy",
          options: [
            { value: "ask", label: "Ask before downloading models (show size first)" },
            { value: "always", label: "Download automatically" },
            { value: "never", label: "Never download" },
          ],
          onChange: (v) => { this.settings.downloadPolicy = v as Settings["downloadPolicy"]; saveSettings(this.settings); this.render(); } });
        const label = el("div", "field", "Model downloads"); label.append(picker); box.append(label);
        const companion = el("input"); companion.type = "url"; companion.value = this.settings.companionUrl;
        companion.onchange = () => { this.settings.companionUrl = companion.value.trim(); saveSettings(this.settings); };
        const cl = el("label", "field", "Companion URL (YouTube source)"); cl.append(companion); box.append(cl);
        box.append(el("p", "meta",
          `Current version v${APP_VERSION}` +
          (this.updateLatest ? ` · latest release v${this.updateLatest}` : " · latest not checked yet") +
          (this.updateLastChecked ? ` · last checked ${this.updateLastChecked}` : "") + ". " +
          (this.nativeApp
            ? "Auto-check on launch " + (this.settings.autoUpdateCheck ? "is on" : "is off") +
              "; when a newer release exists a banner offers Update, which downloads the APK and Android installs it in place (same signing, no uninstall)."
            : "The web version updates itself — a reload banner appears when a new version is ready.")));
        if (this.nativeApp) {
          const autoBtn = el("button", "",
            `Auto-check for updates on launch: ${this.settings.autoUpdateCheck ? "on" : "off"}`);
          autoBtn.onclick = () => {
            this.settings.autoUpdateCheck = !this.settings.autoUpdateCheck;
            saveSettings(this.settings); this.render();
          };
          const autoRow = el("div", "row"); autoRow.append(autoBtn); box.append(autoRow);
        }
        const checkUpdate = el("button", "",
          this.updateChecking ? "Checking…" : "Check for updates");
        checkUpdate.disabled = this.updateChecking;
        checkUpdate.onclick = () => void this.checkForUpdate(true);
        box.append(checkUpdate);
      }},
      { title: "Export", keywords: "export format wav mp3 m4a opus preset settings import", build: (box) => {
        const picker = createPicker({ ariaLabel: "Export format", value: this.settings.exportFormat, placeholder: "Export format",
          options: ["wav", "mp3", "m4a", "opus"].map((f) => ({ value: f, label: f.toUpperCase(),
            hint: f === "wav" ? "instant, lossless" : "realtime encode via MediaRecorder" })),
          onChange: (v) => { this.settings.exportFormat = v as Settings["exportFormat"]; saveSettings(this.settings); this.render(); } });
        const label = el("div", "field", "Stem/mix export format"); label.append(picker); box.append(label);
        const row = el("div", "row");
        const out = el("button", "", "Export settings");
        out.onclick = () => downloadBlob(new Blob([JSON.stringify(
          { app: "out-of-pitch-settings", version: 1, settings: this.settings }, null, 2)],
          { type: "application/json" }), "out-of-pitch-settings.json");
        const imp = createFileButton({ label: "Import settings…", accept: ".json,application/json", onFile: async (file) => {
          try {
            const parsed = JSON.parse(await file.text());
            this.settings = { ...this.settings, ...(parsed.settings ?? parsed) };
            saveSettings(this.settings); this.status = "Settings imported.";
          } catch { this.status = "Settings import failed: invalid JSON."; }
          this.render();
        }});
        row.append(out, imp); box.append(row);
      }},
      { title: "Appearance & visual DJ", keywords: "theme accent color animations visualizer 3d dj monitor", build: (box) => {
        // Custom in-app accent picker (native color dialog replaced,
        // v0.7.36): preset swatches + hue slider, no OS chrome.
        const accentLabel = el("div", "field", "Accent color");
        const swatches = el("div", "row accent-swatches");
        for (const color of ["#b18cff", "#7ee2a8", "#ffd166", "#ff8fab", "#6ecbff", "#ff9f6e", "#f2f2f2"]) {
          const sw = el("button", "accent-swatch");
          sw.style.background = color;
          sw.setAttribute("aria-label", `Accent ${color}`);
          if (this.settings.accent === color) sw.classList.add("selected");
          sw.onclick = () => {
            this.settings.accent = color;
            document.documentElement.style.setProperty("--accent", color);
            saveSettings(this.settings);
            this.waveformNodes.forEach(redrawWaveform);
            this.render();
          };
          swatches.append(sw);
        }
        const hue = el("input", "accent-hue"); hue.type = "range";
        hue.min = "0"; hue.max = "360"; hue.step = "1";
        hue.setAttribute("aria-label", "Accent hue");
        const accentSettled = debounce(() => {
          saveSettings(this.settings);
          this.waveformNodes.forEach(redrawWaveform);
        }, 200);
        hue.oninput = () => {
          const color = `hsl(${hue.value} 90% 75%)`;
          this.settings.accent = color;
          document.documentElement.style.setProperty("--accent", color);
          accentSettled();
        };
        accentLabel.append(swatches, hue); box.append(accentLabel);
        for (const [key, label] of [["animations", "Animations"], ["visualizer", "Visual DJ visualizer"], ["showResourceMonitor", "Resource monitor"]] as const) {
          const btn = el("button", "", `${label}: ${this.settings[key] ? "on" : "off"}`);
          btn.onclick = () => { this.settings[key] = !this.settings[key]; saveSettings(this.settings); this.render(); };
          const row = el("div", "row"); row.append(btn); box.append(row);
        }
      }},
      { title: "Cloud sync & backup", keywords: "cloud sync webdav nextcloud backup export import password server devices", build: (box) => {
        box.append(this.syncView());
      }},
      { title: "Storage", keywords: "storage space delete models songs projects cache quota opfs free", build: (box) => {
        box.append(this.storageView());
      }},
      { title: "Keyboard shortcuts", keywords: "keyboard shortcuts keys hotkeys midi controller space seek loop solo", build: (box) => {
        const list = el("div", "shortcut-list");
        for (const item of SHORTCUT_HELP) {
          const row = el("div", "row");
          row.append(el("kbd", "", item.keys), el("span", "", item.action));
          list.append(row);
        }
        box.append(list);
        box.append(el("p", "meta",
          "Shortcuts work with a hardware keyboard and never fire while you type in a field. " +
          (midiAvailable(navigator)
            ? "Web MIDI is available in this browser — controller mapping is planned; it is not wired up yet."
            : "MIDI controllers need Web MIDI, which this app's WebView does not provide — mapping is documented as a follow-up, not half-wired.")));
      }},
      { title: "Logs", keywords: "logs export copy clipboard debug sections", build: (box) => {
        box.append(el("p", "meta", "Choose sections, then copy or export. Logs persist on this device across restarts (last 1000 entries) until you share them."));
        const checks = new Map<string, { checked: boolean }>();
        for (const name of LOG_SECTIONS) {
          const state = { checked: true };
          checks.set(name, state);
          const toggle = el("button", "toggle on", `✓ ${name}`);
          toggle.type = "button";
          toggle.onclick = () => {
            state.checked = !state.checked;
            toggle.className = state.checked ? "toggle on" : "toggle";
            toggle.textContent = `${state.checked ? "✓" : "○"} ${name}`;
          };
          box.append(toggle);
        }
        const collect = () => this.log
          .filter((e) => checks.get(e.section)?.checked)
          .map((e) => `${e.at} [${e.section}] ${e.message}`).join("\n") || "(no log entries in selected sections)";
        const area = el("textarea", "logs-text");
        area.readOnly = true;
        area.rows = 8;
        area.setAttribute("aria-label", "Logs (select and copy manually)");
        area.placeholder = "Logs appear here for manual copy…";
        const refreshArea = () => { area.value = collect(); };
        refreshArea();
        for (const toggle of box.querySelectorAll(".toggle")) {
          toggle.addEventListener("click", refreshArea);
        }
        const row = el("div", "row");
        const share = el("button", "", "Share logs");
        share.onclick = async () => {
          refreshArea();
          this.status = await shareLogs(collect());
          this.renderStatus();
        };
        const copy = el("button", "", "Copy logs to clipboard");
        copy.onclick = async () => {
          refreshArea();
          this.status = await copyLogs(collect());
          this.renderStatus();
        };
        const exp = el("button", "", "Export logs");
        exp.onclick = async () => {
          refreshArea();
          this.status = await downloadLogs(collect());
          this.renderStatus();
        };
        row.append(share, copy, exp); box.append(row, area);
      }},
    ];
    const draw = () => {
      section.querySelectorAll(".settings-group").forEach((n) => n.remove());
      const q = search.value.toLowerCase();
      for (const group of groups) {
        if (q && !`${group.title} ${group.keywords}`.toLowerCase().includes(q)) continue;
        const box = el("div", "settings-group");
        box.append(el("h3", "", group.title));
        group.build(box);
        section.append(box);
      }
    };
    search.oninput = debounce(draw); draw();
    return section;
  }

}
