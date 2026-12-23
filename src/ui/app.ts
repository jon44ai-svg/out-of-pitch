import { mergeCatalog, parseModelCsv, searchModels } from "../catalog/csv";
import { ENGINE_FACTORIES, isRunnable } from "../engines/registry";
import { decodeAudioFile, downloadBlob, encodeWav } from "../audio/audio";
import { pitchShiftStereo } from "../audio/pitch";
import {
  ModelStore, loadActiveModels, loadImportedCsv, loadSettings,
  saveImportedCsv, saveSettings, setActiveModel, type Settings,
} from "../storage/modelStore";
import type { AudioFormatOption, AudioModel, ModelTask, SourceAudio, Stem } from "../types";
import { hasKnownSize, modelSizeLabel, sizeLabel, totalSizeBytes } from "../types";
import {
  AudioLibrary, loadSelectedSongId, saveSelectedSongId, type SavedSong,
} from "../storage/audioLibrary";
import {
  downloadYoutubeAudio, fetchYoutubeFormats, formatDuration, formatViews,
  rankFormats, searchYoutube, type YoutubeSearchResult,
} from "../youtube/companion";
import { currentCapabilities } from "../runtime/capabilities";
import { confirmDialog, createFileButton, createPicker } from "./controls";
import { APP_VERSION } from "../version";

type View = "studio" | "library" | "youtube" | "settings";

interface StemState {
  stem: Stem;
  semitones: number;
  gain: number;
  muted: boolean;
  rendered: Float32Array | null;
}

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

export class App {
  private root: HTMLElement;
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
  private audioCtx: AudioContext | null = null;
  private playing: AudioBufferSourceNode[] = [];
  private status = "";
  private abort: AbortController | null = null;
  // Bug #5: Separate stayed tappable while a separation ran; a second tap
  // started a second engine and ORT failed with "Session already started".
  // These flags make busy state explicit in the UI (disabled controls,
  // Cancel only while something is actually running).
  private separating = false;
  private separatingModelId: string | null = null;
  private downloadingModel = false;
  private downloadingAudio = false;
  private installPrompt: { prompt(): Promise<void> } | null = null;
  private ytQuery = "";
  private ytResults: YoutubeSearchResult[] = [];
  private ytSearched = false;

  constructor(root: HTMLElement) {
    this.root = root;
  }

  async init(): Promise<void> {
    // Capture Chrome's install prompt so we can offer a real Install button.
    // Firefox Android does not fire this and only offers a home-screen
    // shortcut for PWAs (browser limitation, bug #2) — the button simply
    // won't appear there.
    window.addEventListener("beforeinstallprompt", (event) => {
      event.preventDefault();
      this.installPrompt = event as unknown as { prompt(): Promise<void> };
      this.render();
    });
    await this.loadCatalog();
    this.songs = this.audioLibrary.list();
    // Restore the previously selected song so reloads / model switches
    // never lose it (bug #1: song was memory-only and unselectable).
    const saved = this.songs.find((s) => s.id === this.selectedSongId);
    if (saved) await this.loadSong(saved, { keepStems: false, quiet: true });
    this.render();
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
      if (!opts.keepStems) this.stems = [];
      this.selectedSongId = song.id;
      saveSelectedSongId(song.id);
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
    try {
      const song = await this.audioLibrary.add(blob, title, origin, this.source.durationSec, sourceKey);
      this.songs = this.audioLibrary.list();
      this.selectedSongId = song.id;
      saveSelectedSongId(song.id);
    } catch (err) {
      // Quota etc.: song still usable this session, just not re-selectable later.
      this.status = `Loaded, but could not save to the song library (${err instanceof Error ? err.message : String(err)}). It will not survive a reload.`;
    }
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
    if (task === "separation" && chosen && !isRunnable(chosen.engine)) {
      const runnable = this.catalog.filter((m) => m.task === task && isRunnable(m.engine));
      return runnable.find((m) => this.readyIds.has(m.id)) ?? runnable[0] ?? chosen;
    }
    return chosen ?? this.catalog.find((m) => m.task === task && isRunnable(m.engine));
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
    if (model.files.length === 0) {
      this.status = `${model.name} (${modelSizeLabel(model)}${model.sizeNote ? ` — ${model.sizeNote}` : ""}): ` +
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
        `Size: ${size}\nLicense: ${model.license}\nFiles: ${model.files.map((f) => f.name).join(", ")}`);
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

  private render(): void {
    this.root.replaceChildren();
    const header = el("header", "app-header");
    header.append(el("h1", "", "out-of-pitch"), el("p", "tagline", `models · stems · pitch — local in your browser · v${APP_VERSION}`));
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
    (["studio", "library", "youtube", "settings"] as View[]).forEach((view) => {
      const button = el("button", view === this.view ? "tab active" : "tab", view === "youtube" ? "YouTube" : view[0].toUpperCase() + view.slice(1));
      button.onclick = () => { this.view = view; this.render(); };
      nav.append(button);
    });
    const main = el("main");
    if (this.view === "studio") main.append(this.studioView());
    if (this.view === "library") main.append(this.libraryView());
    if (this.view === "youtube") main.append(this.youtubeView());
    if (this.view === "settings") main.append(this.settingsView());
    const status = el("div", "status", this.status);
    status.setAttribute("role", "status");
    this.root.append(header, nav, status, main);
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
      const songLabel = el("div", "field", `Saved songs — already uploaded (${this.songs.length}${this.audioLibrary.persistent ? ", kept on this device" : ", session-only: no OPFS in this browser"})`);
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
          this.status = song ? `Removed "${song.title}" from the saved songs.` : "Song removed.";
          this.render();
        };
        section.append(remove);
      }
    } else {
      section.append(el("p", "meta", "No saved songs yet — upload one below and it will stay here, selectable, even after switching models or reloading."));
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

    // 2) Model selector — switching it must never clear the song/stems.
    section.append(el("h3", "", "2 · Separation model"));
    const separationModels = this.catalog.filter((m) => m.task === "separation");
    const runnable = separationModels.filter((m) => isRunnable(m.engine));
    const pending = separationModels.filter((m) => !isRunnable(m.engine));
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
          hint: `${modelSizeLabel(model)}${model.stems?.length ? ` · ${model.stems.join("/")}` : ""}${this.readyIds.has(model.id) ? " · downloaded" : ""}`,
          group: "Works in this browser",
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
    if (chosen?.sizeNote) section.append(el("p", "meta", `Size: ${modelSizeLabel(chosen)} — ${chosen.sizeNote}`));
    if (chosen && !isRunnable(chosen.engine)) {
      section.append(el("p", "meta",
        `${chosen.name} is catalogued (${modelSizeLabel(chosen)}) but its engine is not wired up in this PWA yet, so it cannot separate here today. ` +
        `Your song stays selected above — pick a model under "Works in this browser" to separate now.`));
    }

    const separate = el("button", "primary", this.separating ? "Separating…" : "Separate into stems");
    separate.disabled = this.separating || this.downloadingModel || this.downloadingAudio ||
      !this.source || !chosen || !isRunnable(chosen.engine);
    separate.onclick = () => { if (chosen) void this.runSeparation(chosen.id); };
    // Bug #5: Cancel sat enabled while idle (and after a failure), inviting
    // taps that did nothing or aborted a stale controller. It is only
    // live while a separation or model download is actually running.
    const cancel = el("button", "", "Cancel");
    cancel.disabled = !this.separating && !this.downloadingModel;
    cancel.onclick = () => {
      this.status = "Cancelling… (the current segment/download chunk finishes first)";
      this.renderStatus();
      this.abort?.abort();
    };
    const row = el("div", "row");
    row.append(separate, cancel);
    if (!this.source) row.append(el("span", "meta", "Select or upload a song first."));
    section.append(row);

    if (this.stems.length) section.append(this.stemMixer());
    return section;
  }

  private async runSeparation(modelId: string): Promise<void> {
    const model = this.catalog.find((m) => m.id === modelId);
    if (!model || !this.source || !model.engine) return;
    // Bug #5: no re-entry guard — a second tap while separating started a
    // second engine and ORT threw "Session already started". One run at a
    // time, from the moment Separate is tapped (download phase included).
    if (this.separating || this.downloadingModel || this.downloadingAudio) {
      this.status = "Already busy — wait for the current separation/download to finish, or Cancel it first.";
      this.renderStatus();
      return;
    }
    const source = this.source;
    this.separating = true;
    this.separatingModelId = model.id;
    this.render();
    let engine;
    try {
      if (!(await this.ensureDownloaded(model))) return;
      setActiveModel("separation", model.id);
      this.abort = new AbortController();
      this.status = `Separating "${source.title}" with ${model.name}… (first run also downloads ONNX Runtime)`;
      this.render();
      engine = await ENGINE_FACTORIES[model.engine](model, this.store);
      const stems = await engine.separate(source.pcm, source.sampleRate, (fraction) => {
        this.status = `Separating with ${model.name}… ${Math.round(fraction * 100)}%`;
        this.renderStatus();
      }, this.abort.signal);
      this.stems = stems.map((stem) => ({ stem, semitones: 0, gain: 1, muted: false, rendered: null }));
      this.status = `Stems ready: ${stems.map((s) => s.name).join(", ")}. Pitch each one below.`;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Cancelling is not a failure; and translate ORT's cryptic
      // concurrency error if it ever surfaces again despite the queue.
      this.status = message.includes("cancelled")
        ? "Separation cancelled. Song and model are still selected — tap Separate to run again."
        : message.includes("Session already started")
          ? "Separation failed: another inference was still running. Wait a few seconds and tap Separate again."
          : `Separation failed: ${message}`;
    } finally {
      await engine?.dispose().catch(() => undefined);
      this.separating = false;
      this.separatingModelId = null;
      this.render();
    }
  }

  private stemMixer(): HTMLElement {
    const wrap = el("div", "mixer");
    wrap.append(el("h3", "", "Stems"));
    for (const state of this.stems) {
      const row = el("div", "stem-row");
      row.append(el("strong", "", state.stem.name));
      const pitch = el("input");
      pitch.type = "range";
      pitch.min = "-12";
      pitch.max = "12";
      pitch.step = "1";
      pitch.value = String(state.semitones);
      const pitchLabel = el("span", "pitch-label", `${state.semitones > 0 ? "+" : ""}${state.semitones} st`);
      pitch.oninput = () => {
        state.semitones = Number(pitch.value);
        state.rendered = null;
        pitchLabel.textContent = `${state.semitones > 0 ? "+" : ""}${state.semitones} st`;
      };
      const gain = el("input");
      gain.type = "range";
      gain.min = "0";
      gain.max = "200";
      gain.value = String(state.gain * 100);
      gain.oninput = () => { state.gain = Number(gain.value) / 100; };
      const mute = el("button", "", state.muted ? "Unmute" : "Mute");
      mute.onclick = () => { state.muted = !state.muted; this.render(); };
      const exportStem = el("button", "", "Export WAV");
      exportStem.onclick = () => {
        const pcm = this.renderStem(state);
        downloadBlob(encodeWav(pcm, state.stem.sampleRate), `${state.stem.name}${state.semitones ? `_${state.semitones}st` : ""}.wav`);
      };
      row.append(el("label", "", "pitch"), pitch, pitchLabel, el("label", "", "gain"), gain, mute, exportStem);
      wrap.append(row);
    }
    const controls = el("div", "row");
    const play = el("button", "primary", "Play stems together");
    play.onclick = () => void this.playStems();
    const stop = el("button", "", "Stop");
    stop.onclick = () => this.stopStems();
    const exportMix = el("button", "", "Export mix WAV");
    exportMix.onclick = () => {
      const frames = this.stems[0].stem.pcm.length;
      const mix = new Float32Array(frames);
      for (const state of this.stems) {
        if (state.muted) continue;
        const pcm = this.renderStem(state);
        for (let i = 0; i < frames; i++) mix[i] += pcm[i] * state.gain;
      }
      downloadBlob(encodeWav(mix, this.stems[0].stem.sampleRate), "mix.wav");
    };
    controls.append(play, stop, exportMix);
    wrap.append(controls);
    return wrap;
  }

  private renderStem(state: StemState): Float32Array {
    if (!state.rendered) {
      state.rendered = state.semitones === 0 ? state.stem.pcm : pitchShiftStereo(state.stem.pcm, state.semitones);
    }
    return state.rendered;
  }

  private async playStems(): Promise<void> {
    this.stopStems();
    this.audioCtx ??= new AudioContext({ sampleRate: 44100 });
    await this.audioCtx.resume();
    const startAt = this.audioCtx.currentTime + 0.1;
    for (const state of this.stems) {
      if (state.muted) continue;
      const pcm = this.renderStem(state);
      const frames = pcm.length / 2;
      const buffer = this.audioCtx.createBuffer(2, frames, state.stem.sampleRate);
      for (let ch = 0; ch < 2; ch++) {
        const data = buffer.getChannelData(ch);
        for (let i = 0; i < frames; i++) data[i] = pcm[i * 2 + ch];
      }
      const node = this.audioCtx.createBufferSource();
      node.buffer = buffer;
      const gainNode = this.audioCtx.createGain();
      gainNode.gain.value = state.gain;
      node.connect(gainNode).connect(this.audioCtx.destination);
      node.start(startAt);
      this.playing.push(node);
    }
  }

  private stopStems(): void {
    for (const node of this.playing) { try { node.stop(); } catch { /* already stopped */ } }
    this.playing = [];
  }

  // ---------- Library ----------
  private libraryView(): HTMLElement {
    const section = el("section", "card");
    section.append(el("h2", "", "Model library"));
    section.append(el("p", "meta",
      `${this.catalog.length} models · downloads ${this.store.persistent ? "persist in OPFS" : "are session-only (no OPFS in this browser)"} · policy: ${this.settings.downloadPolicy}`));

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
    search.oninput = drawList;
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
    const downloadable = parsed.models.filter((m) => m.files.length && !this.readyIds.has(m.id));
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
      `${TASK_LABELS[model.task]} · ${model.runtime}${isRunnable(model.engine) ? " · runnable here" : " · engine pending"} · ` +
      `${modelSizeLabel(model)} · ${model.license}` +
      `${model.sampleRate ? ` · ${(model.sampleRate / 1000).toFixed(1)} kHz` : ""}` +
      `${model.stems?.length ? ` · stems: ${model.stems.join("/")}` : ""}` +
      `${ready ? " · ● downloaded" : ""}${active ? " · ACTIVE" : ""}`));
    if (model.description) card.append(el("p", "", model.description));
    if (model.sizeNote) card.append(el("p", "meta", `Size: ${modelSizeLabel(model)} — ${model.sizeNote}`));
    if (model.notes) card.append(el("p", "meta", model.notes));
    const row = el("div", "row");
    if (model.files.length && !ready && isRunnable(model.engine)) {
      const download = el("button", "", `Download (${modelSizeLabel(model)})`);
      download.disabled = this.separating || this.downloadingModel;
      download.onclick = () => void this.ensureDownloaded(model);
      row.append(download);
    }
    if (model.files.length && !isRunnable(model.engine)) {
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
    if (!active && (model.task !== "separation" || isRunnable(model.engine))) {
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
  private youtubeView(): HTMLElement {
    const section = el("section", "card");
    section.append(el("h2", "", "YouTube source (via companion)"));
    section.append(el("p", "meta",
      "Search YouTube or paste a URL. A browser cannot fetch YouTube audio directly, " +
      "so a small local companion searches and lists the same audio sources Grayjay's YouTube plugin exposes — codec, bitrate, " +
      "sample rate, size — and you choose. Start it with `npm run companion` (phone: `zsh companion/termux.zsh`). " +
      "Uploads, models, separation and pitch need no companion."));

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
  private settingsView(): HTMLElement {
    const section = el("section", "card");
    section.append(el("h2", "", "Settings"));
    const policyPicker = createPicker({
      ariaLabel: "Model downloads",
      value: this.settings.downloadPolicy,
      placeholder: "Download policy",
      options: [
        { value: "ask", label: "Ask before downloading models (show size first)" },
        { value: "always", label: "Download automatically" },
        { value: "never", label: "Never download" },
      ],
      onChange: (value) => {
        this.settings.downloadPolicy = value as Settings["downloadPolicy"];
        saveSettings(this.settings);
        this.status = `Download policy: ${value}.`;
        this.render();
      },
    });
    const policyLabel = el("div", "field", "Model downloads");
    policyLabel.append(policyPicker);
    section.append(policyLabel);

    const companion = el("input");
    companion.type = "url";
    companion.value = this.settings.companionUrl;
    companion.onchange = () => {
      this.settings.companionUrl = companion.value.trim();
      saveSettings(this.settings);
    };
    const companionLabel = el("label", "field", "Companion URL (YouTube source)");
    companionLabel.append(companion);
    section.append(companionLabel);

    const storage = el("p", "meta", "Storage: checking…");
    void this.store.storageEstimate().then((est) => {
      storage.textContent = est
        ? `Storage: ${sizeLabel(est.usage)} used of ${sizeLabel(est.quota)} quota (models + ${this.songs.length} saved song(s) in OPFS).`
        : "Storage estimate unavailable in this browser.";
    });
    section.append(storage);
    section.append(el("p", "meta", currentCapabilities().summary));
    section.append(el("p", "meta",
      "Active model per task is chosen in the Library (\"Use for …\"). Separation runs locally via ONNX Runtime Web " +
      "(WebGPU when available, WASM otherwise). Pitch uses the built-in phase vocoder; Rubber Band is catalogued " +
      "pending its GPL/commercial license decision."));
    return section;
  }
}
