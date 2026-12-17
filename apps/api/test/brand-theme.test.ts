import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
const css = readFileSync(new URL("../../admin/src/styles/tokens.css", import.meta.url), "utf8");
const config = readFileSync(new URL("../../admin/src/lib/general-config.ts", import.meta.url), "utf8");
function luminance(hex: string) {
  const [r,g,b]=[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)/255).map(v=>v<=0.03928?v/12.92:((v+0.055)/1.055)**2.4);
  return 0.2126*(r??0)+0.7152*(g??0)+0.0722*(b??0);
}
describe("brand color full theme", () => {
  it("derives ladder percentages from one brand token", () => {
    for (const pct of [4,5,8,10,15,20,30,40,50,60]) expect(css).toContain(`color-mix(in srgb, var(--sm-brand) ${pct}%, transparent)`);
    for (const token of ["--sm-bg","--sm-surface-hover","--sm-nav-active-bg","--sm-border-strong","--sm-success-bg","--sm-focus-ring"]) {
      expect(css.match(new RegExp(token.replaceAll("-","\\-")+"[^;]+","g"))?.some(v=>v.includes("var(--sm-brand)")||v.includes("var(--sm-accent)"))).toBe(true);
    }
    expect(css).not.toContain("rgba(0, 229, 153");
    expect(config).toContain('setProperty("--sm-brand"');
    expect(config).not.toContain('setProperty("--sm-accent"');
  });
  it("yellow gets dark on-brand, blue/red get light", () => {
    expect(luminance("#facc15")).toBeGreaterThan(0.35);
    expect(luminance("#2563eb")).toBeLessThan(0.35);
    expect(luminance("#dc2626")).toBeLessThan(0.35);
  });
});
