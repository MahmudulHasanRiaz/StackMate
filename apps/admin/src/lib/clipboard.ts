/**
 * Bounded clipboard copy (licence-key hang fix, 2026-12-18).
 *
 * Live bug: "Copy key" spun >60s with no confirmation while the
 * server recorded the reveal (last_revealed updated). Root cause:
 * `navigator.clipboard.writeText` was awaited bare — in an
 * unfocused document / denied-permission context that promise can
 * stay pending indefinitely instead of rejecting, so the button's
 * busy state never cleared.
 *
 * copyText therefore:
 *  1. races the async Clipboard API against a short timeout,
 *  2. falls back to the synchronous textarea + execCommand path,
 *  3. throws ClipboardUnavailableError when neither worked, so the
 *     caller can show the value for manual copy instead of spinning.
 * It always settles within ~CLIPBOARD_TIMEOUT_MS.
 */
export const CLIPBOARD_TIMEOUT_MS = 2_500;

export class ClipboardUnavailableError extends Error {
  constructor() {
    super("Clipboard unavailable");
    this.name = "ClipboardUnavailableError";
  }
}

function legacyCopy(value: string): boolean {
  try {
    const textarea = document.createElement("textarea");
    textarea.value = value;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, value.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export async function copyText(value: string): Promise<void> {
  const clipboard = navigator.clipboard;
  if (clipboard?.writeText) {
    try {
      await Promise.race([
        clipboard.writeText(value),
        new Promise<never>((_, reject) =>
          window.setTimeout(
            () => reject(new ClipboardUnavailableError()),
            CLIPBOARD_TIMEOUT_MS,
          ),
        ),
      ]);
      return;
    } catch {
      // Rejected or timed out — try the synchronous fallback below.
    }
  }
  if (legacyCopy(value)) return;
  throw new ClipboardUnavailableError();
}
