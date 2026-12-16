/**
 * Minimal SMTP client for Cloudflare Workers (Auth + Email batch, ADR-0008).
 *
 * Workers cannot open raw SMTP sockets with fetch. They CAN open TCP
 * sockets via `cloudflare:sockets` (verified from the official docs,
 * developers.cloudflare.com/workers/runtime-apis/tcp-sockets/, updated
 * 2026-10-13): `connect({ hostname, port }, { secureTransport })` with
 * `"off" | "on" | "starttls"`, and `socket.startTls()` upgrades a
 * STARTTLS socket (the socket must be created with `secureTransport:
 * "starttls"`). Sockets must be created INSIDE a handler, never in
 * global scope. **Port 25 is BLOCKED by Cloudflare** — submission
 * ports 465 (implicit TLS), 587 (STARTTLS), 2465, 2525, 2587 only.
 *
 * This client speaks the real protocol (EHLO → STARTTLS → AUTH LOGIN →
 * MAIL FROM → RCPT TO → DATA → QUIT) over a minimal socket interface
 * that matches `cloudflare:sockets`. The `connect` implementation is
 * injected: production passes the real `connect` (dynamically imported
 * in the email service — never a static top-level import, because
 * vitest runs in Node where `cloudflare:sockets` does not resolve);
 * tests pass a mocked socket. No fake success: every failure throws an
 * `SmtpError` whose message never contains credentials (only the SMTP
 * reply code + a generic description — never what we sent).
 */
export type SmtpTlsMode = "starttls" | "ssl" | "none";

export interface SmtpConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  tlsMode: SmtpTlsMode;
}

export interface SmtpMessage {
  from: string;
  fromName?: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
}

/** Minimal subset of the `cloudflare:sockets` Socket shape we use. */
export interface SmtpSocketLike {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
  startTls?(): SmtpSocketLike;
}

export type SmtpConnectFn = (
  address: { hostname: string; port: number },
  options?: { secureTransport?: "off" | "on" | "starttls" }
) => SmtpSocketLike;

export class SmtpError extends Error {
  readonly replyCode: number | null;
  constructor(message: string, replyCode: number | null = null) {
    super(message);
    this.name = "SmtpError";
    this.replyCode = replyCode;
  }
}

/**
 * Normalize any throw into an SmtpError carrying the real transport
 * cause (error name + message). Follow-up fix 2026-11-16 ~22:16 +06:
 * the live test email settled (hang fixed) but failed with the
 * generic "Email could not be sent." — that string is the service's
 * non-SmtpError fallback (service.ts), so the throw was a raw stream
 * TypeError / writer rejection, not an SmtpError. The owner confirmed
 * the mail never arrived, so the failure is pre-DATA (connect →
 * DATA), not post-accept — one of the unwrapped stream paths below.
 * Every throw is converted before it leaves this client, so the next
 * live test shows what actually failed. Credentials can never appear
 * here: stream errors carry runtime state only (we never send
 * credentials except as base64 AUTH lines, which never surface in a
 * stream error), and the AUTH exchange itself still only ever yields
 * reply codes. An existing SmtpError passes through untouched, so the
 * specific timeout / reply-code messages are never rewritten.
 */
function asSmtpError(err: unknown, step: string, prefix?: string): SmtpError {
  if (err instanceof SmtpError) return err;
  const name = err instanceof Error ? err.name : "Error";
  const detail = err instanceof Error ? err.message : String(err);
  const cause = `${name}: ${detail || "unknown error"}`;
  return new SmtpError(
    prefix ? `${prefix} (${cause}).` : `SMTP ${step} failed (${cause}).`,
    null
  );
}

const READ_TIMEOUT_MS = 10_000;
/**
 * Per-step bound for every other await in the send path (SMTP timeout
 * fix, 2026-11-16): mirror of READ_TIMEOUT_MS. Before this fix ONLY
 * reads were bounded — `connectImpl()` aside (it returns synchronously;
 * a failed TCP handshake surfaces on the first bounded read), every
 * `writer.write()`, `socket.startTls()` and the `socket.close()` in
 * `finally` could wait forever. Live 2026-11-16 21:23 +06: "Send test
 * email" stayed on "Sending…" for 90+s against Gmail (App Password —
 * auth was not the suspect) while the Worker recorded NO invocation
 * anywhere near 90s: the send hung in one of these unbounded awaits
 * and the SPA had no client timeout either, so the button never
 * settled. Every step below is now bounded; TOTAL_SEND_TIMEOUT_MS is
 * the backstop for a pathologically slow (but under-step-timeout)
 * server.
 */
const STEP_TIMEOUT_MS = READ_TIMEOUT_MS;
/** Whole-send budget: no send may run longer than this, whatever the server does. */
const TOTAL_SEND_TIMEOUT_MS = 60_000;
const CRLF = "\r\n";

/**
 * Race a promise against a timer. The timer is cleared when the
 * promise settles, so a fast success costs nothing; a slow promise
 * loses to `makeError()`. The losing promise keeps running in the
 * background (its rejection is still observed by the race, so no
 * unhandled rejection) — callers must not depend on cancellation,
 * only on the bound.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, makeError: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(makeError()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function base64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

/** Read SMTP reply lines until a line whose 4th char is a space (end of a multi-line reply). */
class SmtpLineReader {
  private buffer = "";
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private decoder = new TextDecoder();

  constructor(readable: ReadableStream<Uint8Array>) {
    this.reader = readable.getReader();
  }

  async readReply(): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.readLine();
      lines.push(line);
      // `250-...` continues, `250 ...` ends the reply.
      if (line.length < 4 || line[3] !== "-") break;
    }
    const last = lines[lines.length - 1]!;
    const code = Number(last.slice(0, 3));
    if (!Number.isInteger(code)) {
      throw new SmtpError("SMTP server returned an unreadable reply.", null);
    }
    return { code, text: lines.join("\n") };
  }

  private async readLine(): Promise<string> {
    for (;;) {
      const idx = this.buffer.indexOf("\n");
      if (idx >= 0) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, "");
        this.buffer = this.buffer.slice(idx + 1);
        return line;
      }
      const chunk = await this.readChunk();
      if (chunk === null) {
        if (this.buffer.length > 0) {
          const line = this.buffer.replace(/\r$/, "");
          this.buffer = "";
          return line;
        }
        throw new SmtpError("SMTP connection closed while waiting for a reply.", null);
      }
      this.buffer += this.decoder.decode(chunk, { stream: true });
    }
  }

  private async readChunk(): Promise<Uint8Array | null> {
    const timeout = new Promise<null>((resolve) =>
      setTimeout(() => resolve(null), READ_TIMEOUT_MS)
    );
    const result = await Promise.race([
      this.reader.read()
        .then((r) => (r.done ? null : r.value))
        .catch((err: unknown) => {
          // A stream error rejects the read with a raw TypeError /
          // DOMException, not an SmtpError — convert it here so the
          // real cause survives instead of the service's generic
          // "Email could not be sent." (follow-up fix 2026-11-16).
          throw asSmtpError(err, "read");
        }),
      timeout.then(() => {
        throw new SmtpError("SMTP server did not reply in time.", null);
      }),
    ]);
    return result as Uint8Array | null;
  }

  release(): void {
    try {
      this.reader.releaseLock();
    } catch {
      /* already released */
    }
  }
}


/** Strip CR/LF/control chars so a header value can never inject
 * extra headers (Round B). */
export function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

/** RFC 2047 encoded-word for non-ASCII header text (UTF-8 B-encoding,
 * chunked so each encoded word stays within 75 chars). */
export function encodeHeaderText(value: string): string {
  const clean = sanitizeHeaderValue(value);
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  const bytes = new TextEncoder().encode(clean);
  const words: string[] = [];
  // 45 raw bytes -> 60 base64 chars; word = "=?UTF-8?B?" + 60 + "?=" = 72.
  for (let i = 0; i < bytes.length; i += 45) {
    let binary = "";
    for (const b of bytes.subarray(i, i + 45)) binary += String.fromCharCode(b);
    words.push(`=?UTF-8?B?${btoa(binary)}?=`);
  }
  return words.join("\r\n ");
}

/** Envelope/header address: no whitespace, brackets or CRLF, ever. */
export function sanitizeAddress(value: string): string {
  return value.replace(/[\s<>\r\n\u0000-\u001f\u007f]+/g, "");
}

function buildMimeMessage(message: SmtpMessage): string {
  // SMTP DATA is CRLF-delimited: normalize any bare LF in the body
  // first, otherwise dot-stuffing (which splits on CRLF) misses a
  // line that starts with a dot after a bare LF.
  const text = message.text.replace(/\r\n/g, "\n").replace(/\n/g, CRLF);
  const html = message.html?.replace(/\r\n/g, "\n").replace(/\n/g, CRLF);
  const fromAddress = sanitizeAddress(message.from);
  const from = message.fromName
    ? `${encodeHeaderText(message.fromName)} <${fromAddress}>`
    : fromAddress;
  const headers = [
    `From: ${from}`,
    `To: ${sanitizeAddress(message.to)}`,
    `Subject: ${encodeHeaderText(message.subject)}`,
    "MIME-Version: 1.0",
  ];
  if (!html) {
    return [
      ...headers,
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: 8bit",
      "",
      text,
    ].join(CRLF);
  }
  const boundary = `stackmate-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return [
    ...headers,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    text,
    `--${boundary}`,
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    html,
    `--${boundary}--`,
    "",
  ].join(CRLF);
}

/** Dot-stuff lines that start with a dot (RFC 5321 §4.5.2). */
function dotStuff(data: string): string {
  return data
    .split(CRLF)
    .map((line) => (line.startsWith(".") ? `.${line}` : line))
    .join(CRLF);
}

/**
 * Open the reader + writer for a socket. Both `getReader()` and
 * `getWriter()` can throw synchronously (locked / errored stream) —
 * convert before the raw throw leaves the client (follow-up fix
 * 2026-11-16). A reader opened before a failing getWriter is released
 * again so a half-opened pair never leaks a lock.
 */
function openStreams(socket: SmtpSocketLike): {
  reader: SmtpLineReader;
  writer: WritableStreamDefaultWriter<Uint8Array>;
} {
  let reader: SmtpLineReader | undefined;
  try {
    reader = new SmtpLineReader(socket.readable);
    const writer = socket.writable.getWriter();
    return { reader, writer };
  } catch (err) {
    reader?.release();
    throw asSmtpError(err, "stream setup");
  }
}

/**
 * Send one message over SMTP. Throws SmtpError on any protocol failure;
 * returns on success (after QUIT, best-effort). The socket is always
 * closed, even on failure. Every throw is an SmtpError — raw stream
 * errors are normalized with their real cause (see asSmtpError), so the
 * service never falls back to the generic "Email could not be sent."
 */
export async function sendMailViaSmtp(
  config: SmtpConfig,
  message: SmtpMessage,
  connectImpl: SmtpConnectFn
): Promise<{ ok: true }> {
  if (!config.host || !config.host.trim()) {
    throw new SmtpError("SMTP host is not configured.", null);
  }
  if (config.port === 25) {
    throw new SmtpError(
      "Port 25 is blocked by Cloudflare Workers. Use the submission port (465 for implicit TLS, 587 for STARTTLS).",
      null
    );
  }
  if (config.port < 1 || config.port > 65535) {
    throw new SmtpError("SMTP port is out of range.", null);
  }

  const secureTransport =
    config.tlsMode === "ssl" ? "on" : config.tlsMode === "starttls" ? "starttls" : "off";
  let socket: SmtpSocketLike;
  try {
    // connect() itself is synchronous in the `cloudflare:sockets` API:
    // a failed TCP handshake surfaces on the first bounded read below
    // (220 greeting, READ_TIMEOUT_MS). A synchronous throw here still
    // becomes an SmtpError, never a raw throw — with the real cause
    // attached (follow-up fix 2026-11-16).
    socket = connectImpl(
      { hostname: config.host.trim(), port: config.port },
      { secureTransport }
    );
  } catch (err) {
    throw asSmtpError(err, "connect", "Could not open a connection to the SMTP server");
  }
  let { reader, writer } = openStreams(socket);
  const encoder = new TextEncoder();

  const sendCommand = async (command: string): Promise<void> => {
    // Bounded write (was unbounded): a stalled TCP connection used to
    // leave writer.write() pending forever — the 2026-11-16 live hang.
    // withTimeout only wraps the timeout: a rejected write reaches the
    // race raw, so convert it here (follow-up fix 2026-11-16).
    await withTimeout(
      Promise.resolve()
        .then(() => writer.write(encoder.encode(`${command}${CRLF}`)))
        .catch((err: unknown) => {
          throw asSmtpError(err, "write");
        }),
      STEP_TIMEOUT_MS,
      () => new SmtpError("SMTP server did not accept the command in time.", null)
    );
  };
  const expect = async (command: string | null, codes: number[]): Promise<{ code: number; text: string }> => {
    if (command !== null) await sendCommand(command);
    const reply = await reader.readReply();
    if (!codes.includes(reply.code)) {
      throw new SmtpError(
        `SMTP server rejected the request (reply ${reply.code}).`,
        reply.code
      );
    }
    return reply;
  };

  // The whole send runs under the total budget: even a server that
  // answers every step just under its step timeout cannot stall the
  // call past TOTAL_SEND_TIMEOUT_MS. The inner finally still closes
  // the socket (bounded) when the budget trips.
  const run = async (): Promise<{ ok: true }> => {
    try {
      await expect(null, [220]);

      const ehlo = await expect("EHLO stackmate", [250]);
      if (config.tlsMode === "starttls") {
        if (!/STARTTLS/i.test(ehlo.text)) {
          throw new SmtpError("SMTP server does not advertise STARTTLS.", null);
        }
        await expect("STARTTLS", [220]);
        if (typeof socket.startTls !== "function") {
          throw new SmtpError("SMTP socket does not support STARTTLS upgrade.", null);
        }
        // Release the old reader/writer BEFORE startTls(): workerd's
        // startTls() flushes the current socket's writable
        // (sockets.c++), and WritableStream.flush() rejects with
        // "This WritableStream is currently locked to a writer."
        // while a writer holds the lock (streams/writable.c++) —
        // that rejection becomes the new socket's stored stream
        // error, so the first post-upgrade write fails with it.
        // Live 2026-11-16 ~22:53 +06, exact error reproduced under
        // local workerd. All writes have been awaited by this point
        // (every sendCommand awaits), so nothing is lost by
        // releasing first; startTls flushes the (now unlocked)
        // stream's queue itself. Releasing after startTls is too
        // late — the flush already rejected.
        reader.release();
        try {
          writer.releaseLock();
        } catch {
          /* already released */
        }
        // startTls() is synchronous in the `cloudflare:sockets` API, so
        // there is no await to bound here; the bound is the try/catch
        // (a failed upgrade becomes an SmtpError, with the real cause
        // attached) plus the bounded EHLO read that follows, plus the
        // total budget above.
        try {
          socket = socket.startTls();
        } catch (err) {
          throw asSmtpError(err, "starttls", "SMTP STARTTLS upgrade failed");
        }
        ({ reader, writer } = openStreams(socket));
        await expect("EHLO stackmate", [250]);
      }

      if (config.username) {
        await expect("AUTH LOGIN", [334]);
        // The AUTH exchange never appears in errors: only reply codes do.
        await expect(base64(config.username), [334]);
        await expect(base64(config.password), [235]);
      }

      await expect(`MAIL FROM:<${sanitizeAddress(message.from)}>`, [250]);
      await expect(`RCPT TO:<${sanitizeAddress(message.to)}>`, [250]);
      await expect("DATA", [354]);
      const data = `${dotStuff(buildMimeMessage(message))}${CRLF}.${CRLF}`;
      // Bounded DATA write (was unbounded — same hang class as commands).
      // A rejected write is converted here, like commands above.
      await withTimeout(
        Promise.resolve()
          .then(() => writer.write(encoder.encode(data)))
          .catch((err: unknown) => {
            throw asSmtpError(err, "write");
          }),
        STEP_TIMEOUT_MS,
        () => new SmtpError("SMTP server did not accept the message in time.", null)
      );
      const dataReply = await reader.readReply();
      if (dataReply.code !== 250) {
        throw new SmtpError(`SMTP server rejected the message (reply ${dataReply.code}).`, dataReply.code);
      }
      try {
        await expect("QUIT", [221]);
      } catch {
        /* QUIT is best-effort — the message was accepted. */
      }
      return { ok: true };
    } finally {
      try {
        writer.releaseLock();
      } catch {
        /* already released */
      }
      reader.release();
      // Bounded close (was unbounded): a socket whose close() never
      // resolves used to hold the whole send hostage even after the
      // message was accepted. Close is cleanup — it must never mask
      // the send result, so both timeout and close errors are swallowed.
      try {
        await withTimeout(
          Promise.resolve().then(() => socket.close()),
          STEP_TIMEOUT_MS,
          () => new SmtpError("SMTP socket did not close in time.", null)
        );
      } catch {
        /* close is best-effort cleanup */
      }
    }
  };

  // Safety net: no raw throw may ever leave this client — anything
  // missed by the targeted conversions above is normalized here with
  // its real cause, so the service never falls back to the generic
  // "Email could not be sent." (follow-up fix 2026-11-16). The run()
  // finally still closes the socket before the rejection propagates.
  try {
    return await withTimeout(
      run(),
      TOTAL_SEND_TIMEOUT_MS,
      () => new SmtpError("SMTP send did not complete in time.", null)
    );
  } catch (err) {
    throw asSmtpError(err, "send");
  }
}
