/**
 * BrandMark — the configured app logo everywhere (Boss 2026-12-17:
 * app anywhere logo must follow configuration). Settings -> General
 * logo shows in light theme, dark logo in dark theme (falls back to
 * the light logo); the cube icon is ONLY the absent-config fallback.
 */
import { Package } from "lucide-react";
import { useGeneralConfig } from "../lib/general-config";

export function BrandMark({ size = 20 }: { size?: number }) {
  const { data } = useGeneralConfig();
  const logo = data?.logo_url ?? data?.favicon_url ?? null;
  const logoDark = data?.logo_dark_url ?? null;
  if (!logo && !logoDark) {
    return (
      <span className="sm-brand-mark" aria-hidden="true">
        <Package size={size} strokeWidth={2} />
      </span>
    );
  }
  return (
    <span className="sm-brand-mark sm-brand-mark-img" aria-hidden="true">
      {logo ? (
        <img className="sm-brand-logo-light" src={logo} alt="" height={size + 4} />
      ) : null}
      {logoDark ? (
        <img className="sm-brand-logo-dark" src={logoDark} alt="" height={size + 4} />
      ) : null}
      {!logo && logoDark ? null : null}
    </span>
  );
}
