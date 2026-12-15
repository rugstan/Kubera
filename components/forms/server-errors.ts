// Maps what the API routes answer (see app/api/qualify and app/api/partners:
// `{ error }` or `{ error, issues: [{ path, message }] }`, plus the guard's
// 403/413/415/429 replies) onto messages a person can act on, and onto
// per-field errors when the server rejected specific fields.

export type FailureKind = "validation" | "rate_limit" | "verification" | "too_large" | "server" | "network";

export type FormFailure = {
  kind: FailureKind;
  /** The banner message. */
  message: string;
  /** Field name -> message, for the fields the server rejected that this form has. */
  fieldErrors: Record<string, string>;
  status?: number;
  /** The server's own `error` text on a 4xx reply, when it sent one. Callers with no fields to point at can show it. */
  serverMessage?: string;
  /** The server's machine-readable `reason` on a 4xx reply, when it sent one (e.g. "expired", "invalid"). */
  reason?: string;
};

export type MapOptions = {
  /** Field names the form has. Server paths are matched to these by their last segment. */
  fields?: readonly string[];
  /** Human labels by field name, used when an error cannot be shown inline. */
  labels?: Record<string, string>;
  contactEmail?: string;
  /** Phone number to offer when the server could not take the submission (NEXT_PUBLIC_CONTACT_PHONE). Blank = email only. */
  contactPhone?: string;
};

const DEFAULT_EMAIL = "deals@corincommercial.com";

/** "call us at … or email …" when a phone number is configured, otherwise "email …". */
function reachUs(opts: MapOptions): string {
  const email = opts.contactEmail ?? DEFAULT_EMAIL;
  const phone = opts.contactPhone?.trim();
  return phone ? `call us at ${phone} or email ${email}` : `email ${email}`;
}

/** Zod's default messages are developer-facing; turn them into plain language. */
export function friendlyIssueMessage(message: string): string {
  const m = message.trim();
  if (/^invalid email/i.test(m)) return "Enter a valid email address.";
  if (/^invalid url/i.test(m)) return "Enter a full web address that starts with https://.";
  if (/^invalid input|^too small|^too big|expected .* received|^invalid (option|literal)|^required$/i.test(m)) return "Check this entry.";
  return m.endsWith(".") ? m : `${m}.`;
}

/** "contact.email" -> "email"; "services.0" -> "services". */
export function leafOfPath(path: string): string {
  const parts = path.split(".").filter((p) => p && !/^\d+$/.test(p));
  return parts[parts.length - 1] ?? "";
}

function readIssues(body: unknown): { path: string; message: string }[] {
  if (!body || typeof body !== "object" || !("issues" in body) || !Array.isArray(body.issues)) return [];
  return body.issues.flatMap((i: unknown) => {
    if (!i || typeof i !== "object") return [];
    const { path, message } = i as { path?: unknown; message?: unknown };
    return typeof message === "string" ? [{ path: typeof path === "string" ? path : "", message }] : [];
  });
}

function readReason(body: unknown): string | undefined {
  if (body && typeof body === "object" && "reason" in body && typeof body.reason === "string" && body.reason.trim()) return body.reason.trim();
  return undefined;
}

function readError(body: unknown): string | undefined {
  if (body && typeof body === "object" && "error" in body && typeof body.error === "string" && body.error.trim()) return body.error.trim();
  return undefined;
}

export function mapServerFailure(status: number, body: unknown, opts: MapOptions = {}): FormFailure {
  const serverMessage = readError(body);
  const reason = readReason(body);
  const failure = mapStatus(status, body, serverMessage, opts);
  // Only 4xx text is passed through: a 5xx body can carry internals nobody should see.
  const clientError = status >= 400 && status < 500;
  return { ...failure, ...(clientError && serverMessage ? { serverMessage } : {}), ...(clientError && reason ? { reason } : {}) };
}

function mapStatus(status: number, body: unknown, serverMessage: string | undefined, opts: MapOptions): FormFailure {
  const email = opts.contactEmail ?? DEFAULT_EMAIL;

  if (status === 400) {
    const issues = readIssues(body);
    const known = new Set(opts.fields ?? []);
    const fieldErrors: Record<string, string> = {};
    const unplaced: string[] = [];
    for (const issue of issues) {
      const leaf = leafOfPath(issue.path);
      const text = friendlyIssueMessage(issue.message);
      if (leaf && known.has(leaf)) fieldErrors[leaf] ??= text;
      else unplaced.push(leaf ? `${opts.labels?.[leaf] ?? leaf}: ${text}` : text);
    }
    if (Object.keys(fieldErrors).length || unplaced.length) {
      const extra = unplaced.length ? ` Also check ${unplaced.slice(0, 2).join(" ")}` : "";
      return { kind: "validation", status, fieldErrors, message: `Some details need another look. Fix the highlighted fields and send again.${extra}` };
    }
    return { kind: "validation", status, fieldErrors, message: `We couldn't read that submission. Please check your answers and try again, or email ${email}.` };
  }

  if (status === 403) {
    return {
      kind: "verification",
      status,
      fieldErrors: {},
      message: serverMessage ?? "We couldn't verify this request. Refresh the page and try again.",
    };
  }
  if (status === 413) {
    return { kind: "too_large", status, fieldErrors: {}, message: "That submission is too large. Shorten any long notes and try again." };
  }
  if (status === 429) {
    return {
      kind: "rate_limit",
      status,
      fieldErrors: {},
      message: `${serverMessage ?? "Too many submissions from this connection."} Please wait a few minutes, or email ${email}.`,
    };
  }
  if (status === 503) {
    // The service could not take the submission (e.g. /api/qualify could not store the lead), so nothing reached us.
    return {
      kind: "server",
      status,
      fieldErrors: {},
      message: `We couldn't save your request just now, so it has not reached us. Please ${reachUs(opts)}, or try again in a few minutes.`,
    };
  }
  return {
    kind: "server",
    status,
    fieldErrors: {},
    message: `We couldn't send that just now. Please try again in a moment, or ${reachUs(opts)}.`,
  };
}

export function networkFailure(opts: MapOptions = {}): FormFailure {
  return {
    kind: "network",
    fieldErrors: {},
    message: `We couldn't reach our servers. Check your connection and try again, or email ${opts.contactEmail ?? DEFAULT_EMAIL}.`,
  };
}
