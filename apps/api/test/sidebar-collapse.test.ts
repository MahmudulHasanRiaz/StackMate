import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(
  new URL("../../admin/src/styles/tokens.css", import.meta.url),
  "utf8",
);
const shell = readFileSync(
  new URL("../../admin/src/components/shell.tsx", import.meta.url),
  "utf8",
);

describe("sidebar collapse respects manual pin", () => {
  it("901-1280px rail applies only when collapsed, never forced over expanded pin", () => {
    const start = css.indexOf(
      "@media (max-width: 1280px) and (min-width: 901px)",
    );
    const end = css.indexOf("/* Entry fade", start);
    const block = css.slice(start, end);
    expect(start).toBeGreaterThan(-1);
    // No unscoped .sm-shell rail/label rules remain in the breakpoint.
    expect(block).not.toMatch(/\.sm-shell\s*\{/);
    expect(block).not.toMatch(/\.sm-shell \.sm-nav-btn \{/);
    expect(block).not.toMatch(/\.sm-shell \.sm-sidebar:not/);
    expect(block).toContain('.sm-shell[data-nav-collapsed="true"]');
  });

  it("breakpoint is only the default when no pin is stored", () => {
    expect(shell).toContain("() => window.innerWidth <= 1280");
    // Stored pin is read before the default is consulted.
    const storedAt = shell.indexOf("window.localStorage.getItem(NAV_COLLAPSED_KEY)");
    const defaultAt = shell.indexOf("typeof defaultCollapsed");
    expect(storedAt).toBeGreaterThan(-1);
    expect(defaultAt).toBeGreaterThan(storedAt);
  });

  it("pinned-expanded labels show above 900px, including bottom collapse row", () => {
    expect(css).toContain(
      '@media (min-width: 901px) {\n  .sm-shell[data-nav-collapsed="false"] .sm-nav-btn .sm-nav-label,\n  .sm-shell[data-nav-collapsed="false"] .sm-nav-collapse-btn .sm-nav-label',
    );
  });
});
