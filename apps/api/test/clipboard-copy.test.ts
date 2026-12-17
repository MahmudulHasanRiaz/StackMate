import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLIPBOARD_TIMEOUT_MS,
  ClipboardUnavailableError,
  copyText,
} from "../../admin/src/lib/clipboard.ts";

/**
 * Licence-key Copy hang (live 2026-12-18): reveal recorded
 * server-side but "Copy key" spun >60s. Bare
 * navigator.clipboard.writeText can stay pending forever in an
 * unfocused/denied context. copyText must always settle: timeout
 * race, synchronous fallback, then a typed error the UI turns into
 * "key shown, copy manually".
 */
const licenses = readFileSync(
  new URL("../../admin/src/sections/licenses.tsx", import.meta.url),
  "utf8",
);
const primitives = readFileSync(
  new URL("../../admin/src/components/primitives.tsx", import.meta.url),
  "utf8",
);
const apiTokens = readFileSync(
  new URL("../../admin/src/sections/api-tokens.tsx", import.meta.url),
  "utf8",
);

function stubDom(execResult: boolean) {
  const textarea = {
    value: "",
    style: {} as Record<string, string>,
    setAttribute: vi.fn(),
    select: vi.fn(),
    setSelectionRange: vi.fn(),
  };
  vi.stubGlobal("window", { setTimeout: globalThis.setTimeout });
  vi.stubGlobal("document", {
    createElement: () => textarea,
    body: { appendChild: vi.fn(), removeChild: vi.fn() },
    execCommand: () => execResult,
  });
  return textarea;
}

afterEach(() => vi.unstubAllGlobals());

describe("bounded clipboard copy", () => {
  it("hanging writeText settles via timeout + legacy fallback", async () => {
    vi.useFakeTimers();
    stubDom(true);
    vi.stubGlobal("navigator", {
      clipboard: { writeText: () => new Promise<void>(() => {}) },
    });
    const pending = copyText("key-123");
    await vi.advanceTimersByTimeAsync(CLIPBOARD_TIMEOUT_MS + 10);
    await expect(pending).resolves.toBeUndefined();
    vi.useRealTimers();
  });

  it("rejecting writeText falls back; total failure throws typed error", async () => {
    stubDom(false);
    vi.stubGlobal("navigator", {
      clipboard: { writeText: () => Promise.reject(new Error("denied")) },
    });
    await expect(copyText("key-123")).rejects.toBeInstanceOf(
      ClipboardUnavailableError,
    );
  });

  it("no bare clipboard await remains in copy surfaces", () => {
    for (const src of [licenses, primitives, apiTokens]) {
      expect(src).not.toContain("navigator.clipboard.writeText");
      expect(src).toContain("copyText(");
    }
  });

  it("licence Copy shows the key for manual copy on clipboard failure", () => {
    expect(licenses).toContain("ClipboardUnavailableError");
    expect(licenses).toContain("copy it manually");
    expect(licenses).toContain("setShown(true)");
  });
});
