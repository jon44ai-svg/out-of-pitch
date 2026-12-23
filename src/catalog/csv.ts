import type { AudioModel, ModelFile, ModelTask, RuntimeClass } from "../types";

/**
 * Model catalog CSV format (see public/models.csv):
 * id,name,task,runtime,license,engine,sample_rate,stems,homepage,description,files,notes,size_bytes,size_note
 * - stems: pipe-separated (vocals|accompaniment)
 * - files: semicolon-separated entries of name|url|size_bytes|sha256 (size/sha optional)
 * - size_bytes/size_note: catalogued (approximate) size for models with no
 *   downloadable files here, so the UI never has to say "size unknown"
 *   when research knows the size (see docs/research/model-catalog.md)
 * Quoted fields with commas are supported (RFC 4180 subset).
 */

const TASKS: ModelTask[] = ["separation", "voice-conversion", "pitch-dsp", "generation", "prompt-isolation"];
const RUNTIMES: RuntimeClass[] = ["browser", "companion", "catalog"];

export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const pushField = () => { row.push(field); field = ""; };
  const pushRow = () => { pushField(); if (row.some((c) => c.trim() !== "")) rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") pushField();
    else if (ch === "\n") pushRow();
    else if (ch !== "\r") field += ch;
  }
  if (field !== "" || row.length > 0) pushRow();
  return rows;
}

function parseFiles(cell: string, runtime: RuntimeClass): ModelFile[] {
  if (!cell.trim()) return [];
  return cell.split(";").map((entry) => {
    const [name, url, size, sha] = entry.split("|").map((s) => s.trim());
    return {
      name: name || "model.bin",
      url: url || "",
      sizeBytes: Number(size) > 0 ? Number(size) : 0,
      sha256: sha || undefined,
    };
  // Companion models (#3a) name a file the companion downloads itself
  // (e.g. htdemucs.yaml via audio-separator): no URL to fetch here, but
  // the filename is the whole point -- keep it. Browser/catalog rows
  // still drop URL-less entries (nothing downloadable, nothing to run).
  }).filter((f) => f.url || runtime === "companion");
}

export interface CsvImportResult {
  models: AudioModel[];
  errors: string[];
}

export function parseModelCsv(text: string): CsvImportResult {
  const rows = parseCsvRows(text);
  const errors: string[] = [];
  if (rows.length < 2) return { models: [], errors: ["CSV has no data rows."] };
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (name: string) => header.indexOf(name);
  const required = ["id", "name", "task"];
  for (const r of required) if (col(r) < 0) errors.push(`Missing required column: ${r}`);
  if (errors.length) return { models: [], errors };

  const models: AudioModel[] = [];
  rows.slice(1).forEach((cells, i) => {
    const get = (name: string) => (cells[col(name)] ?? "").trim();
    const id = get("id");
    const task = get("task") as ModelTask;
    if (!id || !get("name")) { errors.push(`Row ${i + 2}: missing id/name, skipped.`); return; }
    if (!TASKS.includes(task)) { errors.push(`Row ${i + 2} (${id}): unknown task "${task}", skipped.`); return; }
    const runtime = get("runtime") as RuntimeClass;
    models.push({
      id,
      name: get("name"),
      task,
      description: get("description"),
      runtime: RUNTIMES.includes(runtime) ? runtime : "catalog",
      license: get("license") || "unknown",
      homepage: get("homepage"),
      engine: get("engine") || undefined,
      sampleRate: Number(get("sample_rate")) > 0 ? Number(get("sample_rate")) : undefined,
      stems: get("stems") ? get("stems").split("|").map((s) => s.trim()).filter(Boolean) : undefined,
      files: parseFiles(get("files"), RUNTIMES.includes(runtime) ? runtime : "catalog"),
      notes: get("notes") || undefined,
      sizeBytes: Number(get("size_bytes")) > 0 ? Number(get("size_bytes")) : undefined,
      sizeNote: get("size_note") || undefined,
    });
  });
  return { models, errors };
}

/** Merge imported models into a catalog by id (import wins). */
export function mergeCatalog(base: AudioModel[], imported: AudioModel[]): AudioModel[] {
  const byId = new Map(base.map((m) => [m.id, m]));
  for (const m of imported) byId.set(m.id, m);
  return [...byId.values()];
}

export function searchModels(models: AudioModel[], query: string, task: ModelTask | "all"): AudioModel[] {
  const q = query.trim().toLowerCase();
  return models.filter((m) => {
    if (task !== "all" && m.task !== task) return false;
    if (!q) return true;
    return [m.id, m.name, m.description, m.license, m.runtime, ...(m.stems ?? [])]
      .join(" ").toLowerCase().includes(q);
  });
}
