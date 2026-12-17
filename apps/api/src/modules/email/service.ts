/**
 * Email sending service (Auth + Email batch, ADR-0008).
 *
 * Provider-agnostic SMTP from the admin panel: settings are loaded from
 * the DB (see modules/auth-config/service.ts), the message goes out over
 * the minimal SMTP client (modules/email/smtp-client.ts) on
 * `cloudflare:sockets`. The `connect` implementation is injectable so
 * tests can use a mocked socket; production dynamically imports
 * `cloudflare:sockets` (never a static top-level import — vitest runs
 * in Node, where the module does not resolve).
 *
 * Honesty rule: `sendStackMateEmail` returns `{ sent, error? }` and
 * NEVER throws for a delivery failure, and NEVER reports success when
 * nothing was sent. Callers surface `error` verbatim (it contains no
 * credentials — see smtp-client.ts). When SMTP is not configured the
 * result is `{ sent: false, error: "Email is not configured…" }`.
 */
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "../../../../../db/schema/index.ts";
import {
  loadSmtpSettings,
  type AuthConfigDeps,
  type ResolvedSmtpSettings,
} from "../auth-config/service.ts";
import {
  sendMailViaSmtp,
  SmtpError,
  type SmtpConnectFn,
  type SmtpMessage,
} from "./smtp-client.ts";

type Db = NodePgDatabase<typeof schema>;

export interface EmailDeps extends AuthConfigDeps {
  appUrl: string;
  /** Injected for tests; production uses the real `cloudflare:sockets` connect. */
  connectImpl?: SmtpConnectFn;
}

export interface SendResult {
  sent: boolean;
  error?: string;
}

const NOT_CONFIGURED = "Email is not configured. Set up SMTP in Settings → Email.";

async function resolveConnect(deps: EmailDeps): Promise<SmtpConnectFn> {
  if (deps.connectImpl) return deps.connectImpl;
  const mod = await import("cloudflare:sockets");
  return mod.connect as unknown as SmtpConnectFn;
}

function smtpConfigured(smtp: ResolvedSmtpSettings): boolean {
  return Boolean(smtp.enabled && smtp.host && smtp.from_address);
}

/**
 * Whether email can be sent at all (Auth + Email fix batch): SMTP
 * enabled with a host and a from address. Endpoints that mint a
 * token only to email it (forgot password, 2FA recovery) check this
 * FIRST and skip token creation when it is false — an undeliverable
 * token row is never created. The response stays the generic 200
 * either way, so nothing about the account is revealed.
 */
export async function isSmtpConfigured(db: Db, deps: AuthConfigDeps): Promise<boolean> {
  const smtp = await loadSmtpSettings(db, deps).catch(() => null);
  return smtp !== null && smtpConfigured(smtp);
}

export async function sendStackMateEmail(
  db: Db,
  deps: EmailDeps,
  message: Omit<SmtpMessage, "from" | "fromName">,
  /**
   * B-15: preloaded SMTP config (e.g. loaded ONCE by the cron handler
   * before the sweep loop). When given, `loadSmtpSettings` is skipped
   * — a 25-reminder sweep used to re-read + re-decrypt the SMTP row
   * per reminder. Additive: existing callers pass nothing and behave
   * exactly as before.
   */
  preloadedSmtp?: ResolvedSmtpSettings
): Promise<SendResult> {
  const smtp = preloadedSmtp ?? (await loadSmtpSettings(db, deps));
  if (!smtpConfigured(smtp)) {
    return { sent: false, error: NOT_CONFIGURED };
  }
  if (!smtp.password && smtp.username) {
    return { sent: false, error: "SMTP password is not configured." };
  }
  let connectImpl: SmtpConnectFn;
  try {
    connectImpl = await resolveConnect(deps);
  } catch {
    return { sent: false, error: "Email transport is unavailable in this environment." };
  }
  try {
    await sendMailViaSmtp(
      {
        host: smtp.host,
        port: smtp.port,
        username: smtp.username,
        password: smtp.password ?? "",
        tlsMode: smtp.tls_mode,
      },
      { ...message, from: smtp.from_address, fromName: smtp.from_name },
      connectImpl
    );
    return { sent: true };
  } catch (err) {
    if (err instanceof SmtpError) return { sent: false, error: err.message };
    return { sent: false, error: "Email could not be sent." };
  }
}

export interface BoundedEmailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface BoundedEmailResult {
  message: BoundedEmailMessage;
  result: SendResult;
}

/**
 * B-15: send a batch of emails with bounded concurrency (default 4).
 * Each message resolves to its own SendResult — one failure never
 * aborts the rest, and the caller marks only the sent ones (sweep
 * reminders are retried on the next run when not marked). The SMTP
 * config is loaded ONCE here (or taken from `preloadedSmtp`)
 * instead of once per message.
 */
export async function sendEmailsBounded(
  db: Db,
  deps: EmailDeps,
  messages: BoundedEmailMessage[],
  options?: { concurrency?: number; preloadedSmtp?: ResolvedSmtpSettings }
): Promise<BoundedEmailResult[]> {
  const concurrency = Math.max(1, Math.min(options?.concurrency ?? 4, 10));
  const smtp = options?.preloadedSmtp ?? (await loadSmtpSettings(db, deps));
  const results: BoundedEmailResult[] = new Array(messages.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, messages.length) },
    async () => {
      while (next < messages.length) {
        const idx = next;
        next += 1;
        const message = messages[idx]!;
        results[idx] = {
          message,
          result: await sendStackMateEmail(
            db,
            deps,
            { to: message.to, subject: message.subject, text: message.text },
            smtp
          ),
        };
      }
    }
  );
  await Promise.all(workers);
  return results;
}

export interface EmailIdentity {
  appName?: string;
  logoUrl?: string | null;
  brandColor?: string;
  supportEmail?: string;
}

function esc(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function identityHeader(id?: EmailIdentity): string {
  const name = esc(id?.appName?.trim() || "StackMate");
  const color = id?.brandColor && /^#[0-9a-fA-F]{6}$/.test(id.brandColor) ? id.brandColor : "#141414";
  const logo = id?.logoUrl
    ? `<img src="${esc(id.logoUrl)}" alt="${name}" height="32" style="display:block;height:32px;width:auto" />`
    : `<span style="font-weight:700;font-size:18px;color:${color}">${name}</span>`;
  return `<div style="margin-bottom:16px">${logo}</div>`;
}

function identityFooter(id?: EmailIdentity): string {
  return id?.supportEmail
    ? `<p style="color:#666;font-size:12px">Need help? Contact <a href="mailto:${esc(id.supportEmail)}">${esc(id.supportEmail)}</a>.</p>`
    : "";
}

export function buildVerificationEmail(
  url: string,
  identity?: EmailIdentity
): { subject: string; text: string; html: string } {
  return {
    subject: `Verify your ${identity?.appName?.trim() || "StackMate"} email`,
    text: [
      `You were given access to ${identity?.appName?.trim() || "StackMate"} as a staff member.`,
      "",
      `Verify your email here (valid for 1 hour): ${url}`,
      "",
      "If you were not expecting this, ignore this email — your account stays unverified and cannot sign in.",
    ].join("\n"),
    html: [
      identityHeader(identity),
      `<p>You were given access to ${identity?.appName?.trim() || "StackMate"} as a staff member.</p>`,
      `<p><a href="${url}">Verify your email</a> (valid for 1 hour).</p>`,
      "<p>If you were not expecting this, ignore this email — your account stays unverified and cannot sign in.</p>",
      identityFooter(identity),
    ].join("\n"),
  };
}

export function buildPasswordResetEmail(
  appUrl: string,
  token: string,
  identity?: EmailIdentity
): { subject: string; text: string; html: string } {
  const url = `${appUrl.replace(/\/+$/, "")}/reset-password?token=${token}`;
  return {
    subject: `Reset your ${identity?.appName?.trim() || "StackMate"} password`,
    text: [
      `You asked to reset your ${identity?.appName?.trim() || "StackMate"} staff password.`,
      "",
      `Reset it here (valid for 1 hour, single use): ${url}`,
      "",
      "If you did not ask for this, ignore this email — your password stays unchanged.",
    ].join("\n"),
    html: [
      identityHeader(identity),
      `<p>You asked to reset your ${identity?.appName?.trim() || "StackMate"} staff password.</p>`,
      `<p><a href="${url}">Reset your password</a> (valid for 1 hour, single use).</p>`,
      "<p>If you did not ask for this, ignore this email — your password stays unchanged.</p>",
      identityFooter(identity),
    ].join("\n"),
  };
}

export function buildInvitationEmail(
  appUrl: string,
  token: string,
  roles: string[],
  identity?: EmailIdentity
): { subject: string; text: string; html: string } {
  const url = `${appUrl.replace(/\/+$/, "")}/accept-invitation?token=${token}`;
  const roleText = roles.length > 0 ? ` (roles: ${roles.join(", ")})` : "";
  return {
    subject: `You are invited to ${identity?.appName?.trim() || "StackMate"}`,
    text: [
      `You have been invited to join ${identity?.appName?.trim() || "StackMate"} as a staff member${roleText}.`,
      "",
      `Accept the invitation here (valid for 7 days): ${url}`,
      "",
      "If you were not expecting this, ignore this email.",
    ].join("\n"),
    html: [
      identityHeader(identity),
      `<p>You have been invited to join ${identity?.appName?.trim() || "StackMate"} as a staff member${roleText}.</p>`,
      `<p><a href="${url}">Accept the invitation</a> (valid for 7 days).</p>`,
      "<p>If you were not expecting this, ignore this email.</p>",
      identityFooter(identity),
    ].join("\n"),
  };
}

export function buildTwoFactorRecoveryEmail(
  appUrl: string,
  token: string,
  identity?: EmailIdentity
): { subject: string; text: string; html: string } {
  const url = `${appUrl.replace(/\/+$/, "")}/two-factor-recovery?token=${token}`;
  return {
    subject: `Recover your ${identity?.appName?.trim() || "StackMate"} two-factor authentication`,
    text: [
      `You asked to recover access to your ${identity?.appName?.trim() || "StackMate"} account because you lost your authenticator device.`,
      "",
      `Continue here (valid for 1 hour, single use): ${url}`,
      "You will need to enter your password. This only disables two-factor authentication — it does not change your password.",
      "",
      "If you did not ask for this, ignore this email — your two-factor authentication stays on.",
    ].join("\n"),
    html: [
      identityHeader(identity),
      `<p>You asked to recover access to your ${identity?.appName?.trim() || "StackMate"} account because you lost your authenticator device.</p>`,
      `<p><a href="${url}">Recover two-factor authentication</a> (valid for 1 hour, single use).</p>`,
      "<p>You will need to enter your password. This only disables two-factor authentication — it does not change your password.</p>",
      "<p>If you did not ask for this, ignore this email — your two-factor authentication stays on.</p>",
      identityFooter(identity),
    ].join("\n"),
  };
}

export function buildTestEmail(identity?: EmailIdentity): { subject: string; text: string; html: string } {
  return {
    subject: `${identity?.appName?.trim() || "StackMate"} test email`,
    text: `This is a test email from ${identity?.appName?.trim() || "StackMate"}. Your SMTP settings work.`,
    html: identityHeader(identity) + `<p>This is a test email from ${identity?.appName?.trim() || "StackMate"}. Your SMTP settings work.</p>` + identityFooter(identity),
  };
}
