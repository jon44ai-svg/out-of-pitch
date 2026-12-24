import type { Settings } from "./modelStore";
import { DEFAULT_SETTINGS } from "./modelStore";
import type { ProjectMeta } from "./projects";
import { parseProjectIndex } from "./projects";

/**
 * Roadmap #19 cloud sync (BYOK, no account of ours): the user points the
 * app at their own WebDAV server (Nextcloud, ownCloud, a NAS, ...).
 * What syncs: settings (minus device-local fields), active model picks,
 * imported model CSV, and project metadata. Optionally each project's
 * stem ZIP too. What never syncs: the WebDAV password (stored only in
 * this device's local storage, never in the payload, backup file, or
 * logs), downloaded models, saved-song audio.
 *
 * Conflict honesty: project merge is by id + updatedAt against the last
 * successful sync time. If both sides changed the same project since
 * then, both copies are kept (remote becomes a "(conflict copy)").
 * Settings changed on both sides since last sync: local wins and the
 * conflict is reported, never silently overwritten.
 *
 * Browser reality: a cross-origin WebDAV server must send CORS headers
 * (Allow-Origin + Allow-Methods incl. PROPFIND/PUT + Allow-Headers
 * Authorization) or the browser blocks the request before it leaves.
 * The APK WebView has the same CORS rules. Failures say so plainly.
 */

export interface WebDavConfig {
  url: string;
  username: string;
  /** Device-local only. Never serialized into payload/backup/logs. */
  password: string;
  includeProjectZips: boolean;
}

export const EMPTY_WEBDAV: WebDavConfig = {
  url: "", username: "", password: "", includeProjectZips: false,
};

const CONFIG_KEY = "out-of-pitch:webdav";
const STATE_KEY = "out-of-pitch:sync-state";
export const SYNC_FILE = "out-of-pitch-sync.json";
export const SYNC_DIR = "out-of-pitch";

export interface SyncState {
  /** Wall time of last successful push/pull/merge, 0 = never. */
  lastSyncAt: number;
  deviceId: string;
}

export function loadWebDavConfig(): WebDavConfig {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (raw) return { ...EMPTY_WEBDAV, ...(JSON.parse(raw) as Partial<WebDavConfig>) };
  } catch { /* corrupted config falls back to empty */ }
  return { ...EMPTY_WEBDAV };
}

export function saveWebDavConfig(config: WebDavConfig): void {
  localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
}

export function loadSyncState(): SyncState {
  try {
    const raw = localStorage.getItem(STATE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SyncState>;
      if (typeof parsed.deviceId === "string" && parsed.deviceId) {
        return { lastSyncAt: parsed.lastSyncAt ?? 0, deviceId: parsed.deviceId };
      }
    }
  } catch { /* fall through to fresh state */ }
  const state: SyncState = {
    lastSyncAt: 0,
    deviceId: `device-${Math.random().toString(36).slice(2, 10)}`,
  };
  saveSyncState(state);
  return state;
}

export function saveSyncState(state: SyncState): void {
  try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch { /* best-effort */ }
}

/** Settings fields that are meaningful on another device. companionUrl
 *  points at this device's localhost companion; computeModeExplicit is
 *  a local interaction fact. Both stay home. */
export type SyncSettings = Omit<Settings, "companionUrl" | "computeModeExplicit">;

export function sanitizeSettings(settings: Settings): SyncSettings {
  const { companionUrl: _url, computeModeExplicit: _explicit, ...rest } = settings;
  return rest;
}

/** Apply synced settings over local ones, keeping device-local fields. */
export function applySyncSettings(local: Settings, synced: Partial<SyncSettings>): Settings {
  return {
    ...DEFAULT_SETTINGS,
    ...synced,
    companionUrl: local.companionUrl,
    computeModeExplicit: local.computeModeExplicit,
  };
}

export interface SyncPayload {
  app: "out-of-pitch-sync";
  schema: 1;
  exportedAt: number;
  deviceId: string;
  appVersion: string;
  settings: SyncSettings;
  activeModels: Record<string, string>;
  importedCsv: string | null;
  projects: ProjectMeta[];
}

export function buildSyncPayload(input: {
  settings: Settings;
  activeModels: Record<string, string>;
  importedCsv: string | null;
  projects: ProjectMeta[];
  appVersion: string;
  deviceId: string;
  now?: number;
}): SyncPayload {
  return {
    app: "out-of-pitch-sync",
    schema: 1,
    exportedAt: input.now ?? Date.now(),
    deviceId: input.deviceId,
    appVersion: input.appVersion,
    settings: sanitizeSettings(input.settings),
    activeModels: { ...input.activeModels },
    importedCsv: input.importedCsv,
    projects: input.projects,
  };
}

export function parseSyncPayload(raw: string): SyncPayload {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("not valid JSON"); }
  const p = parsed as Partial<SyncPayload> | null;
  if (!p || typeof p !== "object" || p.app !== "out-of-pitch-sync" || p.schema !== 1) {
    throw new Error("not an out-of-pitch sync/backup file");
  }
  if (typeof p.exportedAt !== "number" || !p.settings || typeof p.settings !== "object") {
    throw new Error("sync file is missing settings/timestamp");
  }
  return {
    app: "out-of-pitch-sync",
    schema: 1,
    exportedAt: p.exportedAt,
    deviceId: typeof p.deviceId === "string" ? p.deviceId : "unknown",
    appVersion: typeof p.appVersion === "string" ? p.appVersion : "?",
    settings: p.settings as SyncSettings,
    activeModels: (p.activeModels && typeof p.activeModels === "object")
      ? p.activeModels as Record<string, string> : {},
    importedCsv: typeof p.importedCsv === "string" ? p.importedCsv : null,
    projects: parseProjectIndex(JSON.stringify(p.projects ?? [])),
  };
}

export interface MergeResult {
  payload: SyncPayload;
  /** Human-readable conflict notes; empty = clean merge. */
  conflicts: string[];
  projectsAdded: number;
  projectsUpdated: number;
  settingsFrom: "local" | "remote";
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Merge local + remote payloads against the last successful sync time.
 * Pure function; caller persists result.payload locally and (for push)
 * uploads it. `now` becomes the merged exportedAt.
 */
export function mergeSyncPayloads(
  local: SyncPayload, remote: SyncPayload, lastSyncAt: number, now = Date.now(),
): MergeResult {
  const conflicts: string[] = [];
  let projectsAdded = 0;
  let projectsUpdated = 0;
  const byId = new Map<string, ProjectMeta>();
  for (const p of local.projects) byId.set(p.id, p);
  for (const remoteProject of remote.projects) {
    const localProject = byId.get(remoteProject.id);
    if (!localProject) {
      byId.set(remoteProject.id, remoteProject);
      projectsAdded++;
      continue;
    }
    if (sameJson(localProject, remoteProject)) continue;
    const localChanged = localProject.updatedAt > lastSyncAt;
    const remoteChanged = remoteProject.updatedAt > lastSyncAt;
    if (localChanged && remoteChanged && lastSyncAt > 0) {
      // Both sides edited the same project since last sync: keep both.
      const copy: ProjectMeta = {
        ...remoteProject,
        id: `${remoteProject.id}-conflict-${remoteProject.updatedAt.toString(36)}`,
        name: `${remoteProject.name} (conflict copy)`,
      };
      if (!byId.has(copy.id)) {
        byId.set(copy.id, copy);
        projectsAdded++;
      }
      conflicts.push(
        `Project "${localProject.name}" changed on both devices — both copies kept ` +
        `("${copy.name}" is the other device's). Stem files for the copy arrive ` +
        `only if project ZIP sync is on.`);
    } else if (remoteProject.updatedAt > localProject.updatedAt) {
      byId.set(remoteProject.id, remoteProject);
      projectsUpdated++;
    }
  }
  const projects = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);

  let settings = local.settings;
  let activeModels = local.activeModels;
  let importedCsv = local.importedCsv;
  let settingsFrom: MergeResult["settingsFrom"] = "local";
  const settingsDiffer = !sameJson(local.settings, remote.settings) ||
    !sameJson(local.activeModels, remote.activeModels) ||
    local.importedCsv !== remote.importedCsv;
  if (settingsDiffer) {
    const localChanged = local.exportedAt > lastSyncAt;
    const remoteChanged = remote.exportedAt > lastSyncAt;
    if (localChanged && remoteChanged && lastSyncAt > 0) {
      conflicts.push(
        "Settings changed on both devices since the last sync — this device's " +
        "settings were kept. Push to make them the synced copy, or pull again " +
        "after changing nothing here to take the other device's.");
    } else if (remote.exportedAt > local.exportedAt) {
      settings = remote.settings;
      activeModels = remote.activeModels;
      importedCsv = remote.importedCsv;
      settingsFrom = "remote";
    }
  }

  return {
    payload: {
      ...local,
      exportedAt: now,
      settings, activeModels, importedCsv, projects,
    },
    conflicts, projectsAdded, projectsUpdated, settingsFrom,
  };
}

/** Strip the password (and its Basic-auth base64 form) from any text
 *  destined for logs/status. Belt and braces: we never log it, but
 *  server error bodies could echo request data. */
export function redactSecrets(text: string, config: WebDavConfig): string {
  let out = text;
  if (config.password) {
    out = out.split(config.password).join("•••");
    const basic = base64Utf8(`${config.username}:${config.password}`);
    out = out.split(basic).join("•••");
  }
  return out.replace(/Authorization:\s*Basic\s+\S+/gi, "Authorization: Basic •••");
}

export function base64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** Join config URL + sync dir + file, normalizing slashes. The config
 *  URL is the WebDAV root the user gave (e.g. Nextcloud
 *  .../remote.php/dav/files/<user>/); we keep our files in a subfolder. */
export function webDavUrl(config: WebDavConfig, file?: string): string {
  const base = config.url.trim().replace(/\/+$/, "");
  return file ? `${base}/${SYNC_DIR}/${file}` : `${base}/${SYNC_DIR}`;
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export class WebDavError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.status = status;
  }
}

function describeFailure(err: unknown, config: WebDavConfig): WebDavError {
  if (err instanceof WebDavError) return err;
  const message = err instanceof Error ? err.message : String(err);
  // fetch TypeError with no status is how CORS blocks and network
  // failures both surface; we cannot distinguish them from JS.
  return new WebDavError(redactSecrets(
    `Could not reach the WebDAV server (${message}). Either it is offline/` +
    `unreachable, or it does not send CORS headers this app needs ` +
    `(Access-Control-Allow-Origin, Allow-Methods incl. PROPFIND and PUT, ` +
    `Allow-Headers: Authorization). Nextcloud/ownCloud usually need a ` +
    `CORS app or reverse-proxy headers for browser apps.`, config));
}

export class WebDavClient {
  private config: WebDavConfig;
  private fetchFn: FetchFn;

  constructor(config: WebDavConfig, fetchFn: FetchFn = (u, i) => fetch(u, i)) {
    this.config = config;
    this.fetchFn = fetchFn;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const headers = { ...extra };
    if (this.config.username || this.config.password) {
      headers.Authorization =
        `Basic ${base64Utf8(`${this.config.username}:${this.config.password}`)}`;
    }
    return headers;
  }

  private async request(
    method: string, url: string, init: RequestInit = {},
  ): Promise<Response> {
    if (!this.config.url.trim()) throw new WebDavError("No WebDAV URL set.");
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        ...init, method, headers: this.headers(init.headers as Record<string, string>),
      });
    } catch (err) {
      throw describeFailure(err, this.config);
    }
    if (response.status === 401 || response.status === 403) {
      throw new WebDavError(
        `WebDAV server refused the credentials (HTTP ${response.status}). ` +
        `Check username/password — Nextcloud often needs an app password.`,
        response.status);
    }
    return response;
  }

  /** PROPFIND the sync folder; create it (MKCOL) when missing. Returns
   *  a human summary. Throws WebDavError with an honest reason. */
  async testConnection(): Promise<string> {
    const dir = webDavUrl(this.config);
    let response = await this.request("PROPFIND", dir, { headers: { Depth: "0" } });
    if (response.status === 404 || response.status === 409) {
      const made = await this.request("MKCOL", dir);
      if (!made.ok && made.status !== 405) {
        throw new WebDavError(
          `Connected, but creating the "${SYNC_DIR}" folder failed (HTTP ${made.status}). ` +
          `Check write permission on that WebDAV path.`, made.status);
      }
      response = await this.request("PROPFIND", dir, { headers: { Depth: "0" } });
    }
    if (response.status === 405 || response.status === 501) {
      throw new WebDavError(
        `That URL answered HTTP ${response.status} to PROPFIND — it does not ` +
        `look like a WebDAV endpoint. Use the WebDAV root URL from your ` +
        `server (Nextcloud: .../remote.php/dav/files/<user>/).`, response.status);
    }
    if (!response.ok && response.status !== 207) {
      throw new WebDavError(`WebDAV test failed (HTTP ${response.status}).`, response.status);
    }
    return `Connected — "${SYNC_DIR}" folder is reachable on your server.`;
  }

  /** Remote sync payload, or null when none exists yet (first sync). */
  async downloadPayload(): Promise<SyncPayload | null> {
    const response = await this.request("GET", webDavUrl(this.config, SYNC_FILE));
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new WebDavError(`Downloading sync file failed (HTTP ${response.status}).`, response.status);
    }
    return parseSyncPayload(await response.text());
  }

  async uploadPayload(payload: SyncPayload): Promise<void> {
    await this.putFile(SYNC_FILE, new Blob(
      [JSON.stringify(payload, null, 2)], { type: "application/json" }));
  }

  async putFile(name: string, data: Blob): Promise<void> {
    let response = await this.request("PUT", webDavUrl(this.config, name), { body: data });
    if (response.status === 404 || response.status === 409) {
      await this.request("MKCOL", webDavUrl(this.config)).catch(() => undefined);
      response = await this.request("PUT", webDavUrl(this.config, name), { body: data });
    }
    if (!response.ok) {
      throw new WebDavError(
        redactSecrets(`Uploading ${name} failed (HTTP ${response.status}).`, this.config),
        response.status);
    }
  }

  /** File bytes, or null when absent. */
  async getFile(name: string): Promise<Blob | null> {
    const response = await this.request("GET", webDavUrl(this.config, name));
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new WebDavError(`Downloading ${name} failed (HTTP ${response.status}).`, response.status);
    }
    return response.blob();
  }
}

export function projectZipName(projectId: string): string {
  return `project-${projectId.replace(/[^a-zA-Z0-9-_]/g, "-")}.zip`;
}
