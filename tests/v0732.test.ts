import { describe, expect, it } from "vitest";
import {
  applySyncSettings, buildSyncPayload, mergeSyncPayloads, parseSyncPayload,
  projectZipName, redactSecrets, sanitizeSettings, webDavUrl, WebDavClient,
  type SyncPayload, type WebDavConfig,
} from "../src/storage/sync";
import { DEFAULT_SETTINGS } from "../src/storage/modelStore";
import type { ProjectMeta } from "../src/storage/projects";

const config: WebDavConfig = {
  url: "https://cloud.example.com/remote.php/dav/files/jon/",
  username: "jon", password: "s3cret-app-pass", includeProjectZips: false,
};

function project(over: Partial<ProjectMeta> = {}): ProjectMeta {
  return {
    schema: 1, id: "project-1", name: "1973 stems", songId: null,
    songTitle: "1973", modelId: "spleeter-4s", modelName: "Spleeter 4-stem",
    sampleRate: 44100, durationSec: 233,
    stems: [{ name: "vocals", file: "stem-0.wav", frames: 100, semitones: 0, gain: 1, muted: false, detached: false }],
    loopRegion: null, createdAt: 1000, updatedAt: 2000,
    appVersion: "0.7.32", sizeBytes: 1234, ...over,
  };
}

function payload(over: Partial<SyncPayload> = {}): SyncPayload {
  return {
    ...buildSyncPayload({
      settings: { ...DEFAULT_SETTINGS },
      activeModels: { separation: "spleeter-4s" },
      importedCsv: null,
      projects: [project()],
      appVersion: "0.7.32", deviceId: "device-a", now: 5000,
    }),
    ...over,
  };
}

describe("sync payload hygiene", () => {
  it("never includes the WebDAV password or device-local settings", () => {
    const p = buildSyncPayload({
      settings: { ...DEFAULT_SETTINGS, companionUrl: "http://localhost:9999", computeModeExplicit: true },
      activeModels: {}, importedCsv: null, projects: [],
      appVersion: "0.7.32", deviceId: "d", now: 1,
    });
    const text = JSON.stringify(p);
    expect(text).not.toContain(config.password);
    expect(text).not.toContain("localhost:9999");
    expect(text).not.toContain("companionUrl");
    expect(sanitizeSettings(DEFAULT_SETTINGS)).not.toHaveProperty("companionUrl");
  });

  it("applying synced settings keeps this device's companion URL", () => {
    const local = { ...DEFAULT_SETTINGS, companionUrl: "http://localhost:8788", computeModeExplicit: true };
    const applied = applySyncSettings(local, { ...sanitizeSettings(DEFAULT_SETTINGS), heaviness: "max" });
    expect(applied.heaviness).toBe("max");
    expect(applied.companionUrl).toBe("http://localhost:8788");
    expect(applied.computeModeExplicit).toBe(true);
  });

  it("backup file round-trips and rejects foreign JSON", () => {
    const p = payload();
    const parsed = parseSyncPayload(JSON.stringify(p));
    expect(parsed.projects[0].id).toBe("project-1");
    expect(parsed.settings.heaviness).toBe(DEFAULT_SETTINGS.heaviness);
    expect(() => parseSyncPayload("{}")).toThrow(/not an out-of-pitch/);
    expect(() => parseSyncPayload("nope")).toThrow(/not valid JSON/);
  });

  it("redacts password and Basic auth from log text", () => {
    const basic = btoa("jon:s3cret-app-pass");
    const out = redactSecrets(
      `failed pass=s3cret-app-pass Authorization: Basic ${basic}`, config);
    expect(out).not.toContain("s3cret-app-pass");
    expect(out).not.toContain(basic);
    expect(out).toContain("•••");
  });
});

describe("sync merge / conflicts", () => {
  it("unions projects and takes the newer edit when only one side changed", () => {
    const local = payload({ exportedAt: 9000, projects: [project({ updatedAt: 2000 })] });
    const remote = payload({
      exportedAt: 9500, deviceId: "device-b",
      projects: [project({ updatedAt: 8000, name: "1973 stems (phone)" }),
        project({ id: "project-2", name: "Other", updatedAt: 8000 })],
    });
    const merged = mergeSyncPayloads(local, remote, 3000, 10000);
    expect(merged.conflicts).toEqual([]);
    expect(merged.projectsAdded).toBe(1);
    expect(merged.projectsUpdated).toBe(1);
    expect(merged.payload.projects.find((p) => p.id === "project-1")?.name)
      .toBe("1973 stems (phone)");
  });

  it("keeps both copies when both sides edited since last sync", () => {
    const local = payload({ exportedAt: 9000, projects: [project({ updatedAt: 8000, name: "Local edit" })] });
    const remote = payload({
      exportedAt: 9500, deviceId: "device-b",
      projects: [project({ updatedAt: 8500, name: "Remote edit" })],
    });
    const merged = mergeSyncPayloads(local, remote, 3000, 10000);
    expect(merged.conflicts).toHaveLength(1);
    expect(merged.conflicts[0]).toContain("both copies kept");
    const names = merged.payload.projects.map((p) => p.name);
    expect(names).toContain("Local edit");
    expect(names).toContain("Remote edit (conflict copy)");
  });

  it("settings: newer side wins cleanly; both-changed keeps local + reports", () => {
    const local = payload({ exportedAt: 9000 });
    const remoteNewer = payload({
      exportedAt: 9500, deviceId: "device-b",
      settings: { ...sanitizeSettings(DEFAULT_SETTINGS), heaviness: "eco" },
    });
    const clean = mergeSyncPayloads(
      payload({ exportedAt: 2000 }), remoteNewer, 3000, 10000);
    expect(clean.settingsFrom).toBe("remote");
    expect(clean.payload.settings.heaviness).toBe("eco");

    const both = mergeSyncPayloads(local, remoteNewer, 3000, 10000);
    expect(both.settingsFrom).toBe("local");
    expect(both.conflicts.some((c) => c.includes("Settings changed on both"))).toBe(true);
  });

  it("first sync (lastSyncAt=0) never invents conflicts", () => {
    const local = payload({ exportedAt: 9000, projects: [project({ updatedAt: 8000 })] });
    const remote = payload({
      exportedAt: 9500, deviceId: "device-b",
      projects: [project({ updatedAt: 8500, name: "Remote" })],
    });
    const merged = mergeSyncPayloads(local, remote, 0, 10000);
    expect(merged.conflicts).toEqual([]);
    expect(merged.payload.projects).toHaveLength(1);
  });
});

describe("WebDAV client (fake fetch)", () => {
  it("builds URLs under the sync folder", () => {
    expect(webDavUrl(config)).toBe(
      "https://cloud.example.com/remote.php/dav/files/jon/out-of-pitch");
    expect(webDavUrl(config, "out-of-pitch-sync.json")).toContain("/out-of-pitch/out-of-pitch-sync.json");
    expect(projectZipName("project-abc/1")).toBe("project-project-abc-1.zip");
  });

  it("testConnection creates the folder on 404 then succeeds", async () => {
    const calls: string[] = [];
    const client = new WebDavClient(config, async (url, init) => {
      calls.push(`${init?.method} ${url}`);
      if (init?.method === "MKCOL") return new Response(null, { status: 201 });
      return new Response(null, { status: calls.length === 1 ? 404 : 207 });
    });
    await expect(client.testConnection()).resolves.toContain("Connected");
    expect(calls.map((c) => c.split(" ")[0])).toEqual(["PROPFIND", "MKCOL", "PROPFIND"]);
  });

  it("sends Basic auth and round-trips the payload", async () => {
    let stored = "";
    let auth = "";
    const client = new WebDavClient(config, async (_url, init) => {
      auth = (init?.headers as Record<string, string>).Authorization;
      if (init?.method === "PUT") {
        stored = await (init.body as Blob).text();
        return new Response(null, { status: 201 });
      }
      return stored
        ? new Response(stored, { status: 200 })
        : new Response(null, { status: 404 });
    });
    await expect(client.downloadPayload()).resolves.toBeNull();
    await client.uploadPayload(payload());
    expect(auth).toBe(`Basic ${btoa("jon:s3cret-app-pass")}`);
    expect(stored).not.toContain("s3cret-app-pass");
    const back = await client.downloadPayload();
    expect(back?.projects[0].id).toBe("project-1");
  });

  it("401 and CORS-style failures are honest and password-free", async () => {
    const denied = new WebDavClient(config, async () => new Response(null, { status: 401 }));
    await expect(denied.testConnection()).rejects.toThrow(/app password/);
    const blocked = new WebDavClient(config, async () => { throw new TypeError("Failed to fetch"); });
    const err = (await blocked.testConnection().catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("CORS");
    expect(err.message).not.toContain(config.password);
  });
});
