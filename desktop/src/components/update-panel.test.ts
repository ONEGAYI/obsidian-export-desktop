import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/i18n";
import { en } from "@/i18n/en";
import type { UpdateEvent, UpdateExit } from "@/lib/sidecar";

import {
  EMPTY_UPDATE,
  EMPTY_UPDATE_PROXY,
  UpdatePanel,
  applyUpdateEvents,
  applyUpdateExit,
  dueUpdateCheck,
  loadUpdateProxy,
  markUpdateChecked,
  normalizeUpdateProxy,
  saveUpdateProxy,
  updateProxyArg,
} from "./UpdatePanel";

const exit = (code: number | null): UpdateExit => ({ code, stderr: "" });

const availableResult: UpdateEvent = {
  type: "update-result",
  outcome: "available",
  channel: "direct",
  version: "26.9.0",
  htmlUrl: "https://example.com/released",
  notes: "release notes",
  assetName: "Obsidian.Export_26.9.0_x64-setup.exe",
  assetSize: 8_000_000,
};

describe("applyUpdateEvents", () => {
  it("returns the state untouched for schema events", () => {
    expect(
      applyUpdateEvents(EMPTY_UPDATE, [{ type: "schema", version: 1 }]),
    ).toBe(EMPTY_UPDATE);
  });

  it("folds a verdict into result and clears previous-run leftovers", () => {
    const dirty = {
      ...EMPTY_UPDATE,
      exit: exit(1),
      streamErrors: ["parse error"],
      invokeError: "boom",
    };
    const next = applyUpdateEvents(dirty, [availableResult]);
    expect(next.phase).toBe("result");
    expect(next.version).toBe("26.9.0");
    expect(next.channel).toBe("direct");
    expect(next.exit).toBeNull();
    expect(next.streamErrors).toEqual([]);
    expect(next.invokeError).toBeNull();
    expect(next.downloadPath).toBeNull();
  });

  it("keeps the channel through a mid-download re-check and updates it", () => {
    const downloading = {
      ...EMPTY_UPDATE,
      phase: "downloading" as const,
      channel: "direct",
      downloadedBytes: 100,
    };
    const proxied: UpdateEvent = {
      ...availableResult,
      channel: "proxied",
    };
    const next = applyUpdateEvents(downloading, [proxied]);
    expect(next.phase).toBe("downloading");
    expect(next.channel).toBe("proxied");
    expect(next.downloadedBytes).toBe(100);
  });

  it("folds a missing channel (older sidecar) to null", () => {
    const legacy: UpdateEvent = {
      type: "update-result",
      outcome: "up-to-date",
      channel: null,
      version: null,
      htmlUrl: null,
      notes: null,
      assetName: null,
      assetSize: null,
    };
    const next = applyUpdateEvents(EMPTY_UPDATE, [legacy]);
    expect(next.channel).toBeNull();
  });

  it("keeps downloading when a mid-download re-check still finds the asset", () => {
    const downloading = {
      ...EMPTY_UPDATE,
      phase: "downloading" as const,
      downloadedBytes: 100,
      totalBytes: 200,
      bytesPerSecond: 5,
    };
    const next = applyUpdateEvents(downloading, [availableResult]);
    expect(next.phase).toBe("downloading");
    expect(next.downloadedBytes).toBe(100);
    expect(next.totalBytes).toBe(200);
  });

  it("folds back to result when a mid-download re-check loses the asset", () => {
    const downloading = {
      ...EMPTY_UPDATE,
      phase: "downloading" as const,
      downloadedBytes: 100,
      totalBytes: 200,
      bytesPerSecond: 5,
    };
    const gone: UpdateEvent = {
      type: "update-result",
      outcome: "up-to-date",
      channel: "direct",
      version: null,
      htmlUrl: null,
      notes: null,
      assetName: null,
      assetSize: null,
    };
    const next = applyUpdateEvents(downloading, [gone]);
    expect(next.phase).toBe("result");
    expect(next.downloadedBytes).toBe(0);
    expect(next.totalBytes).toBeNull();
  });

  it("tracks download progress frames", () => {
    const next = applyUpdateEvents(EMPTY_UPDATE, [
      { type: "download-start", total: 200 },
      {
        type: "download-progress",
        downloaded: 120,
        total: 240,
        bytesPerSecond: 30,
      },
    ]);
    expect(next.phase).toBe("downloading");
    expect(next.downloadedBytes).toBe(120);
    expect(next.totalBytes).toBe(240);
    expect(next.bytesPerSecond).toBe(30);
  });

  it("moves to ready with the saved path on download-end", () => {
    const next = applyUpdateEvents(EMPTY_UPDATE, [
      { type: "download-end", path: "C:/Downloads/installer.exe" },
    ]);
    expect(next.phase).toBe("ready");
    expect(next.downloadPath).toBe("C:/Downloads/installer.exe");
  });
});

describe("applyUpdateExit", () => {
  it("folds a transitional phase to failed on exit", () => {
    for (const phase of ["checking", "downloading"] as const) {
      const state = { ...EMPTY_UPDATE, phase };
      const next = applyUpdateExit(state, exit(1));
      expect(next.phase, `phase ${phase}`).toBe("failed");
      expect(next.exit?.code).toBe(1);
    }
  });

  it("folds a cancelled transitional phase into cancelled instead of failed", () => {
    const cancelled = {
      ...EMPTY_UPDATE,
      phase: "downloading" as const,
      cancelled: true,
    };
    const next = applyUpdateExit(cancelled, exit(1));
    expect(next.phase).toBe("cancelled");
    expect(next.exit?.code).toBe(1);
  });

  it("records the exit without disturbing a settled verdict", () => {
    const ready = applyUpdateEvents(EMPTY_UPDATE, [
      { type: "download-end", path: "C:/x.exe" },
    ]);
    const next = applyUpdateExit(ready, exit(0));
    expect(next.phase).toBe("ready");
    expect(next.exit?.code).toBe(0);
    expect(next.downloadPath).toBe("C:/x.exe");
  });
});

// The launch throttle lives on localStorage; tests stub it with a Map-backed
// shim (the node environment has no DOM storage).
function stubStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  });
  return store;
}

describe("system Node requirement in the update panel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([false, true])("requires a ready CLI to check or download (ready: %s)", (sidecarReady) => {
    stubStorage({ "obsidian-export-language": "en" });
    const noop = () => undefined;
    const panel = createElement(UpdatePanel, {
      state: applyUpdateEvents(EMPTY_UPDATE, [availableResult]),
      sidecarReady,
      autoCheckEnabled: false,
      onAutoCheckChange: noop,
      proxyHost: "",
      proxyPort: "",
      onProxyChange: noop,
      onCheckNow: noop,
      onDownload: noop,
      onInstall: noop,
      onCancelDownload: noop,
    });
    const html = renderToStaticMarkup(createElement(I18nProvider, { children: panel }));
    const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
    for (const label of [en.options.updateCheckNowBtn, en.options.updateDownload]) {
      const button = buttons.find((entry) => entry.includes(label));
      expect(button, label).toBeDefined();
      expect(button?.split(">")[0].includes(' disabled=""'), label).toBe(!sidecarReady);
    }
  });
});

describe("update check throttle", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is due when never checked", () => {
    stubStorage();
    expect(dueUpdateCheck(1_000)).toBe(true);
  });

  it("is not due within 24h of the last check, due after", () => {
    stubStorage();
    const day = 24 * 60 * 60 * 1000;
    markUpdateChecked(1_000);
    expect(dueUpdateCheck(1_000 + day - 1)).toBe(false);
    expect(dueUpdateCheck(1_000 + day)).toBe(true);
  });

  it("is due again on a corrupted stored payload", () => {
    stubStorage({ "obsidian-export-update-state": "not json" });
    expect(dueUpdateCheck(1_000)).toBe(true);
  });

  it("is due on a payload without a numeric lastCheck", () => {
    stubStorage({ "obsidian-export-update-state": '{"lastCheck":"yesterday"}' });
    expect(dueUpdateCheck(1_000)).toBe(true);
  });

  it("persists the check timestamp through markUpdateChecked", () => {
    const store = stubStorage();
    markUpdateChecked(1_000);
    expect(store.get("obsidian-export-update-state")).toBe(
      '{"lastCheck":1000}',
    );
  });
});

describe("update proxy preference", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is unconfigured by default and on a corrupted payload", () => {
    stubStorage();
    expect(loadUpdateProxy()).toEqual(EMPTY_UPDATE_PROXY);
    stubStorage({ "obsidian-export-update-proxy": "not json" });
    expect(loadUpdateProxy()).toEqual(EMPTY_UPDATE_PROXY);
  });

  it("round-trips through save and load", () => {
    stubStorage();
    saveUpdateProxy({ host: "proxy.lan", port: 3128 });
    expect(loadUpdateProxy()).toEqual({ host: "proxy.lan", port: 3128 });
    saveUpdateProxy({ host: null, port: 7897 });
    expect(loadUpdateProxy()).toEqual({ host: null, port: 7897 });
  });

  it("degrades invalid hand-edited fields to unset", () => {
    stubStorage({
      // port out of range, host with whitespace (a hand-edited payload must
      // not feed garbage to the sidecar)
      "obsidian-export-update-proxy": '{"host":"a b","port":99999}',
    });
    expect(loadUpdateProxy()).toEqual(EMPTY_UPDATE_PROXY);
    stubStorage({
      "obsidian-export-update-proxy": '{"host":42,"port":"7890"}',
    });
    expect(loadUpdateProxy()).toEqual(EMPTY_UPDATE_PROXY);
  });

  it("degrades a bad host even when the port is good (field independence)", () => {
    stubStorage({
      "obsidian-export-update-proxy": '{"host":"a b","port":7890}',
    });
    expect(loadUpdateProxy()).toEqual({ host: null, port: 7890 });
  });

  it("maps a config to the sidecar --proxy value, null meaning direct", () => {
    expect(updateProxyArg(EMPTY_UPDATE_PROXY)).toBeNull();
    expect(updateProxyArg({ host: null, port: 7890 })).toBe("127.0.0.1:7890");
    expect(updateProxyArg({ host: "proxy.lan", port: 3128 })).toBe(
      "proxy.lan:3128",
    );
  });
});

describe("normalizeUpdateProxy (input normalization)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("parses ports leniently, rejecting invalid ones", () => {
    // number inputs may feed exponent notation
    expect(normalizeUpdateProxy("", "1e3")).toEqual({ host: null, port: 1000 });
    expect(normalizeUpdateProxy("", " 8080 ")).toEqual({
      host: null,
      port: 8080,
    });
    for (const bad of ["", "0", "70000", "80.5", "abc", "8 0"]) {
      expect(
        normalizeUpdateProxy("", bad).port,
        `port ${JSON.stringify(bad)} should normalize to null`,
      ).toBeNull();
    }
  });

  it("trims the host and rejects inner whitespace at save time", () => {
    expect(normalizeUpdateProxy("  proxy.lan  ", "3128")).toEqual({
      host: "proxy.lan",
      port: 3128,
    });
    // Same rule as loadUpdateProxy's degradation: a host with inner
    // whitespace is stored as null right away, so the payload can never
    // silently degrade to 127.0.0.1 after a restart.
    expect(normalizeUpdateProxy("my proxy", "7890")).toEqual({
      host: null,
      port: 7890,
    });
  });

  it("keeps save/load round-trips exact (normalized payloads never degrade)", () => {
    stubStorage();
    for (const [host, port] of [
      ["proxy.lan", "3128"],
      ["", "7890"],
      ["my proxy", "1e3"],
      ["x", "bad"],
    ] as const) {
      const config = normalizeUpdateProxy(host, port);
      saveUpdateProxy(config);
      expect(loadUpdateProxy()).toEqual(config);
    }
  });
});
