// Supabase Edge Function: send-transactional-email
//
// Single entry point for app-level transactional emails that aren't auth
// events. Auth-event emails (signup confirm, magic link, password reset,
// invite-by-email) go through Supabase Auth's own SMTP setting; only emails
// that need custom HTML / custom URLs come through here.
//
// Templates supported (see render() below):
//   • team_invite             — invitation with custom token URL
//   • company_referral        — "your company is already on Omnivyra"
//   • inbound_signup_notice   — admin notice when prospect from same domain joins
//   • tpig_agreement_notice   — TPIG Phase B: Company Admin notice that a third-party integration agreement was
//                               accepted / withdrawn / superseded (HTML + text, link to the authenticated history
//                               page only; no attachment, no storage URL). Validated before render.
//
// Secrets (set via `supabase secrets set --project-ref <ref> KEY=VALUE`):
//   EMAIL_FROM            — verified SES sender (e.g. "noreply@omnivyra.com")
//   AWS_SES_REGION        — e.g. "us-east-1"
//   AWS_ACCESS_KEY_ID     — IAM credential with ses:SendEmail
//   AWS_SECRET_ACCESS_KEY — IAM credential
//   APP_URL               — public base URL for CTA links (e.g. "https://omnivyra.com")
//   SES_CONFIGURATION_SET — WP3: required for `lead_outreach` only; routes its
//                           delivery, bounce and complaint events to SNS
//
// Caller (Next.js API): supabase.functions.invoke('send-transactional-email', { body })
// Callers use the server client, which sends a project SECRET key on the
// `apikey` header. Authorization happens in code (./auth.ts) against the
// platform-injected SUPABASE_SECRET_KEYS; the publishable key is refused.
//
// Deploy with the platform JWT gate off — it only understands legacy JWT keys
// and is not a security boundary for the new key model (see ./auth.ts):
//   supabase functions deploy send-transactional-email \
//     --project-ref klkiseupptzbecbxwrky --no-verify-jwt

import { SESClient, SendEmailCommand } from "npm:@aws-sdk/client-ses@3.658.1";
// WP3 / L5 — SES API v2, for `lead_outreach` ONLY. The v1 SendEmail above cannot
// carry custom headers; v2's Simple content can (`Message.Headers`, max 15), so
// List-Unsubscribe goes out without hand-built MIME. The seven composed
// templates keep the v1 path unchanged.
import { SESv2Client, SendEmailCommand as SendEmailV2Command } from "npm:@aws-sdk/client-sesv2@3.658.1";
import { authorizeServiceCaller } from "./auth.ts";
import { escapeHtml, escapeHtmlBlock, safeHref } from "./escape.ts";
import {
  listUnsubscribeHeaders,
  UNSUBSCRIBE_LINK_LABEL,
  unsubscribeTextFooter,
  validateUnsubscribeUrl,
  type MessageHeader,
} from "./unsubscribe.ts";

type Template =
  | { type: "team_invite"; recipientEmail: string; inviteUrl: string }
  | {
      type: "company_referral";
      recipientEmail: string;
      admin: { name: string | null; email: string } | null;
      companyName: string | null;
      supportEmail: string;
    }
  | {
      type: "inbound_signup_notice";
      recipientEmail: string;
      prospectEmail: string;
      companyName: string | null;
      supportEmail: string;
    }
  | {
      type: "domain_verification_reminder";
      recipientEmail: string;
      finalDomain: string;
      dashboardUrl: string;
    }
  | {
      type: "team_invite_credentials";
      recipientEmail: string;
      fullName: string | null;
      companyName: string | null;
      role: string;
      loginUrl: string;
      temporaryPassword: string;
    }
  | {
      type: "activation_outreach";
      recipientEmail: string;
      companyName: string | null;
      missingMilestones: string[];
      ctaUrl: string;
    }
  | {
      type: "credit_alert";
      recipientEmail: string;
      companyName: string | null;
      consumedPercent: number;
      remainingCredits: number;
      projectedRequiredCredits: number;
      ctaUrl: string;
    }
  // TPIG Phase B — a composed Company Admin notice. Every field is a plain string from the stored acceptance
  // record; the only link is `historyUrl`, which must point at this app's integration-governance page.
  | {
      type: "tpig_agreement_notice";
      recipientEmail: string;
      event: string;
      companyName: string;
      platformName: string;
      integrationName: string;
      acceptedByName: string;
      occurredAt: string;
      agreementId: string;
      agreementVersion: string;
      fingerprint: string;
      historyUrl: string;
      supportEmail: string;
    }
  // PI-041-A-O — the first PASS-THROUGH template, and deliberately unlike the
  // seven above it.
  //
  // Every other template takes business FIELDS and composes its own subject and
  // HTML here. Outreach cannot work that way: the Email Engine renders the exact
  // subject and body from the authored Workflow step and persists them immutably
  // as content evidence BEFORE the provider is called. If this function composed
  // the message, that evidence would describe something the recipient never
  // received, which inverts the purpose of the table.
  //
  // So this variant carries the finished message and this function only encodes it
  // for transport. It is not a template in the sense the others are, and it must
  // never grow fields that would let it reinterpret the content.
  //
  // WP3 / L5 — `unsubscribeUrl` is the one addition, and it is not content: it is
  // the signed link the footer and the List-Unsubscribe header carry. It is
  // allow-listed before render (see unsubscribe.ts).
  | {
      type: "lead_outreach";
      recipientEmail: string;
      subject: string;
      body: string;
      unsubscribeUrl: string;
    };

/**
 * `text` is the OPTIONAL plain-text MIME part. Only the pass-through template sets
 * it: the seven composed templates leave it undefined, so their SES request keeps
 * exactly the shape it had before PI-041-A-O — a `Body` carrying `Html` alone.
 *
 * `headers` (WP3) is likewise set only by `lead_outreach`, and only the v2 send
 * path reads it.
 */
type Envelope = { to: string; subject: string; html: string; text?: string; headers?: MessageHeader[] };

function getAppUrl(): string {
  return (Deno.env.get("APP_URL") ?? "https://omnivyra.com").replace(/\/$/, "");
}

// `body` is intentional template markup: every caller-supplied value inside it
// must already have been passed through escapeHtml()/mailtoLink(). The CTA URL is
// caller-influenced and is allow-listed here by safeHref().
function actionLayout(title: string, body: string, ctaLabel: string, ctaUrl: string): string {
  return [
    `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;color:#10233d">`,
    `<h2 style="margin:0 0 16px">${escapeHtml(title)}</h2>`,
    `<p style="margin:0 0 20px;line-height:1.6">${body}</p>`,
    `<p style="margin:0 0 24px">`,
    `<a href="${safeHref(ctaUrl)}" style="display:inline-block;background:#0A66C2;color:#fff;padding:12px 18px;border-radius:999px;text-decoration:none;font-weight:600">${escapeHtml(ctaLabel)}</a>`,
    `</p>`,
    `<p style="margin:0;color:#6B7C93;font-size:13px">If you did not request this, you can ignore this email.</p>`,
    `</div>`,
  ].join("");
}

// A mailto: link whose address is caller-supplied: allow-listed href, escaped text.
function mailtoLink(address: string): string {
  const href = safeHref(typeof address === "string" ? `mailto:${address}` : null, { allowMailto: true });
  return `<a href="${href}">${escapeHtml(address)}</a>`;
}

function render(t: Template): Envelope {
  switch (t.type) {
    case "team_invite":
      return {
        to: t.recipientEmail,
        subject: "You have been invited to Omnivyra",
        html: actionLayout(
          "You have been invited",
          "Use the invitation link below to accept access to your organization account.",
          "Accept invitation",
          t.inviteUrl,
        ),
      };

    case "company_referral": {
      const who = t.admin?.name?.trim() || t.admin?.email || null;
      const companyLine = t.companyName
        ? `Your company <strong>${escapeHtml(t.companyName)}</strong> already has an Omnivyra account.`
        : `Your company already has an Omnivyra account.`;
      const body = t.admin
        ? `${companyLine} Please reach out to your administrator to request access:<br/><br/>` +
          `<strong>${escapeHtml(who)}</strong><br/>` +
          mailtoLink(t.admin.email)
        : `${companyLine} Its administrator is not currently active. ` +
          `Please email ${mailtoLink(t.supportEmail)} for help joining your team.`;
      return {
        to: t.recipientEmail,
        subject: "Your company is already using Omnivyra",
        html: actionLayout(
          "Your company is already on Omnivyra",
          body,
          "Go to log in",
          `${getAppUrl()}/login?email=${encodeURIComponent(t.recipientEmail)}`,
        ),
      };
    }

    case "inbound_signup_notice": {
      const companyClause = t.companyName ? ` for <strong>${escapeHtml(t.companyName)}</strong>` : "";
      const body =
        `<strong>${escapeHtml(t.prospectEmail)}</strong> just verified their email and tried to create an Omnivyra account${companyClause}. ` +
        `Because your account already owns this domain, we did not auto-add them to your company.<br/><br/>` +
        `If they should have access, please invite them from your team settings. ` +
        `If not, no action is needed — their account stays unattached.<br/><br/>` +
        `Need help? Reach out at ${mailtoLink(t.supportEmail)}.`;
      return {
        to: t.recipientEmail,
        subject: "Someone tried to join your Omnivyra company",
        html: actionLayout(
          "A new sign-up matched your domain",
          body,
          "Open team settings",
          `${getAppUrl()}/settings/team`,
        ),
      };
    }

    case "team_invite_credentials": {
      // One-shot credentials envelope. The temporary password is rendered
      // inline (the whole point of this template). Never echoed to logs.
      const greeting = t.fullName?.trim() ? `Hi ${escapeHtml(t.fullName)},` : "Hi,";
      const orgLine = t.companyName
        ? `You've been added to <strong>${escapeHtml(t.companyName)}</strong> on Omnivyra as <strong>${escapeHtml(t.role)}</strong>.`
        : `You've been added to Omnivyra as <strong>${escapeHtml(t.role)}</strong>.`;
      const body =
        `${greeting}<br/><br/>` +
        `${orgLine}<br/><br/>` +
        `Your sign-in details:<br/>` +
        `<strong>Email:</strong> ${escapeHtml(t.recipientEmail)}<br/>` +
        `<strong>Temporary password:</strong> <code style="background:#f1f4f8;padding:4px 8px;border-radius:4px">${escapeHtml(t.temporaryPassword)}</code><br/><br/>` +
        `For your security, you'll be asked to choose a new password the first time you sign in.`;
      return {
        to: t.recipientEmail,
        subject: "Your Omnivyra account is ready",
        html: actionLayout(
          "Your Omnivyra account is ready",
          body,
          "Sign in",
          t.loginUrl,
        ),
      };
    }

    case "domain_verification_reminder": {
      const body =
        `You're almost done setting up <strong>${escapeHtml(t.finalDomain)}</strong>.<br/><br/>` +
        `To complete setup:<br/>` +
        `1. Add your verification record<br/>` +
        `2. Click verify in your dashboard<br/><br/>` +
        `If you've already verified your domain, you can ignore this message.`;
      return {
        to: t.recipientEmail,
        subject: "Verify your domain to unlock full access",
        html: actionLayout(
          "Verify your domain",
          body,
          "Go to dashboard",
          t.dashboardUrl,
        ),
      };
    }
    case "activation_outreach": {
      const n = t.missingMilestones.length;
      const list = t.missingMilestones.map((m) => `&bull;&nbsp;${escapeHtml(m)}`).join("<br/>");
      const greeting = t.companyName ? `Hi ${escapeHtml(t.companyName)} — ` : "Hi — ";
      const body =
        `${greeting}you're ${n} step${n === 1 ? "" : "s"} away from finishing your Omnivyra setup.<br/><br/>` +
        `Remaining:<br/>${list}<br/><br/>` +
        `Each step confirms automatically once you complete it.`;
      return {
        to: t.recipientEmail,
        subject: `Finish setting up Omnivyra — ${n} step${n === 1 ? "" : "s"} remaining`,
        html: actionLayout(
          "Finish setting up Omnivyra",
          body,
          "Open Omnivyra",
          t.ctaUrl,
        ),
      };
    }
    case "credit_alert": {
      const co = t.companyName ? ` for <strong>${escapeHtml(t.companyName)}</strong>` : "";
      const body =
        `You've used <strong>${escapeHtml(t.consumedPercent)}%</strong> of this cycle's credits${co}.<br/><br/>` +
        `Remaining: <strong>${escapeHtml(t.remainingCredits.toLocaleString())}</strong> credits. ` +
        `Projected need before your cycle ends: <strong>${escapeHtml(t.projectedRequiredCredits.toLocaleString())}</strong>.<br/><br/>` +
        `At the current rate your credits are likely to run out before the period ends — top up or adjust usage to avoid interruption.`;
      return {
        to: t.recipientEmail,
        subject: `Low credits — ${t.consumedPercent}% consumed`,
        html: actionLayout("Your credits are running low", body, "Review credits", t.ctaUrl),
      };
    }
    // PI-041-A-O — PASS-THROUGH. The subject is sent exactly as the Email Engine
    // rendered it: no prefix, no suffix, no fallback, no layout wrapper. The body
    // is encoded for HTML with its line breaks preserved, and carried verbatim in
    // the plain-text part, so `persisted body === provider text body` holds
    // byte-for-byte against the content evidence written before the send.
    //
    // Deliberately NOT wrapped in `actionLayout`: that adds a heading and a CTA
    // button, which would be content nobody authored.
    case "lead_outreach": {
      // WP3 / L5 — the ONLY addition is the unsubscribe footer AFTER the authored
      // body (in both parts) and the List-Unsubscribe headers. The body itself is
      // still never altered: it is the exact prefix of the text part, so the
      // byte-for-byte statement above now holds for that prefix. `unsubscribeUrl`
      // was allow-listed by the handler; safeHref re-checks it and escapes it for
      // the attribute.
      const href = safeHref(t.unsubscribeUrl);
      return {
        to: t.recipientEmail,
        subject: t.subject,
        html: escapeHtmlBlock(t.body)
          + `<br><br><p style="font-size:12px;color:#6b7280">To stop receiving these emails, <a href="${href}">${escapeHtml(UNSUBSCRIBE_LINK_LABEL)}</a>.</p>`,
        text: t.body + unsubscribeTextFooter(t.unsubscribeUrl),
        headers: listUnsubscribeHeaders(t.unsubscribeUrl),
      };
    }
    case "tpig_agreement_notice": {
      // TPIG Phase B. Composed here from plain strings; every value is escaped for HTML and the one link is the
      // validated history URL (safeHref). Wording never implies affiliation with, or endorsement by, the platform.
      const what = TPIG_EVENT_WORDING[t.event] ?? "updated";
      const href = safeHref(t.historyUrl);
      const rows: Array<[string, string]> = [
        ["Company", t.companyName],
        ["Third-party platform", t.platformName],
        ["Integration", t.integrationName],
        ["Integration provided by", "Omnivyra — Drishiq Labs Private Limited"],
        ["Accepted by", t.acceptedByName],
        ["When", t.occurredAt],
        ["Agreement", t.agreementId + " (version " + t.agreementVersion + ")"],
        ["Agreement text fingerprint (SHA-256)", t.fingerprint],
      ];
      const disclaimer = "Third-party platforms named in this notice are independent of Omnivyra. Omnivyra is not affiliated with, endorsed by or sponsored by them; this notice concerns your company's agreement with Omnivyra for this integration.";
      const withdraw = "A Company Admin can review the full record, download the accepted agreement, withdraw the acceptance or disconnect the integration from Integration governance in Omnivyra settings.";
      const support = "Questions: " + t.supportEmail;
      const html = [
        `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;color:#10233d">`,
        `<h2 style="margin:0 0 16px">Integration agreement ${escapeHtml(what)}</h2>`,
        `<table style="border-collapse:collapse;margin:0 0 20px">`,
        rows.map(([k, v]) => `<tr><td style="padding:2px 12px 2px 0;color:#6B7C93">${escapeHtml(k)}</td><td style="padding:2px 0">${escapeHtml(v)}</td></tr>`).join(""),
        `</table>`,
        `<p style="margin:0 0 20px;line-height:1.6">${escapeHtml(disclaimer)}</p>`,
        `<p style="margin:0 0 24px"><a href="${href}" style="display:inline-block;background:#0A66C2;color:#fff;padding:12px 18px;border-radius:999px;text-decoration:none;font-weight:600">View the agreement record</a></p>`,
        `<p style="margin:0 0 12px;line-height:1.6">${escapeHtml(withdraw)}</p>`,
        `<p style="margin:0;color:#6B7C93;font-size:13px">${escapeHtml(support)}</p>`,
        `</div>`,
      ].join("");
      const text = [
        "Integration agreement " + what,
        "",
        ...rows.map(([k, v]) => k + ": " + v),
        "",
        disclaimer,
        "",
        "View the agreement record (sign-in required): " + t.historyUrl,
        "",
        withdraw,
        support,
        "",
      ].join("\n");
      return {
        to: t.recipientEmail,
        subject: "Third-party integration agreement " + what + ": " + t.platformName,
        html,
        text,
      };
    }
  }
}

/**
 * Send one envelope, returning the SES `MessageId` when SES supplies one.
 *
 * PI-041-A-O: the identifier is RETURNED rather than discarded because the
 * outreach delivery evidence row (`outreach_delivery_evidence.provider_message_id`)
 * records it, and without it no later delivery or bounce event could be
 * correlated to a send. It is never manufactured — when SES returns nothing,
 * this returns null.
 */
async function sendViaSES(envelope: Envelope): Promise<string | null> {
  // Region is sourced EXCLUSIVELY from AWS_SES_REGION. No fallback to
  // AWS_REGION, no hardcoded default, no `||` chain. If unset, fail loud.
  // .trim() defends against whitespace pasted into the Supabase secrets UI.
  const from            = Deno.env.get("EMAIL_FROM");
  const region          = Deno.env.get("AWS_SES_REGION")?.trim();
  const accessKeyId     = Deno.env.get("AWS_ACCESS_KEY_ID");
  const secretAccessKey = Deno.env.get("AWS_SECRET_ACCESS_KEY");

  if (!region) {
    throw new Error("AWS_SES_REGION is missing or empty");
  }

  if (!from || !accessKeyId || !secretAccessKey) {
    throw new Error(
      "SES_NOT_CONFIGURED: EMAIL_FROM, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY all required",
    );
  }

  // ───── TEMPORARY DIAGNOSTIC ────────────────────────────────────────────
  // Logs the exact region string that will be passed to SESClient AND
  // hard-fails if it doesn't match the expected eu-north-1 — proves
  // whether the runtime is still seeing the wrong value despite the
  // secret being set correctly. Remove the assertion once verified.
  console.log("FINAL REGION USED:", region);
  if (region !== "eu-north-1") {
    throw new Error(`REGION MISMATCH: Expected eu-north-1 but got ${region}`);
  }
  // ───── END TEMPORARY DIAGNOSTIC ────────────────────────────────────────

  const client = new SESClient({
    region: region,
    credentials: { accessKeyId, secretAccessKey },
  });

  const command = new SendEmailCommand({
    Source: from,
    Destination: { ToAddresses: [envelope.to] },
    Message: {
      Subject: { Charset: "UTF-8", Data: envelope.subject },
      Body: {
        Html: { Charset: "UTF-8", Data: envelope.html },
        // PI-041-A-O: ADDITIVE and conditional. Only the pass-through template
        // sets `text`, so for the seven composed templates this spread
        // contributes nothing and `Body` is `{ Html }` exactly as before.
        ...(envelope.text === undefined
          ? {}
          : { Text: { Charset: "UTF-8", Data: envelope.text } }),
      },
    },
  });

  const result = await client.send(command);
  return typeof result?.MessageId === "string" ? result.MessageId : null;
}

/**
 * WP3 / L5 — send a `lead_outreach` envelope through SES API v2, with its
 * List-Unsubscribe headers and the configuration set that routes its delivery,
 * bounce and complaint events to SNS.
 *
 * FAILS CLOSED on a missing configuration set: without it SES publishes no
 * events for this message, so a bounce or complaint could never become a
 * suppression. Same credential and region sources as `sendViaSES`.
 */
async function sendOutreachViaSESv2(envelope: Envelope): Promise<string | null> {
  const from             = Deno.env.get("EMAIL_FROM");
  const region           = Deno.env.get("AWS_SES_REGION")?.trim();
  const accessKeyId      = Deno.env.get("AWS_ACCESS_KEY_ID");
  const secretAccessKey  = Deno.env.get("AWS_SECRET_ACCESS_KEY");
  const configurationSet = Deno.env.get("SES_CONFIGURATION_SET")?.trim();

  if (!region) throw new Error("AWS_SES_REGION is missing or empty");
  if (!from || !accessKeyId || !secretAccessKey) {
    throw new Error("SES_NOT_CONFIGURED: EMAIL_FROM, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY all required");
  }
  if (!configurationSet) throw new Error("SES_CONFIGURATION_SET_MISSING");
  if (!envelope.headers || envelope.headers.length === 0 || envelope.text === undefined) {
    throw new Error("LEAD_OUTREACH_ENVELOPE_INCOMPLETE");
  }

  const client = new SESv2Client({ region, credentials: { accessKeyId, secretAccessKey } });
  const command = new SendEmailV2Command({
    FromEmailAddress: from,
    Destination: { ToAddresses: [envelope.to] },
    ConfigurationSetName: configurationSet,
    Content: {
      Simple: {
        Subject: { Charset: "UTF-8", Data: envelope.subject },
        Body: {
          Html: { Charset: "UTF-8", Data: envelope.html },
          Text: { Charset: "UTF-8", Data: envelope.text },
        },
        Headers: envelope.headers,
      },
    },
  });

  const result = await client.send(command);
  return typeof result?.MessageId === "string" ? result.MessageId : null;
}

/**
 * WP3 / L5 — refuse a `lead_outreach` payload that is not exactly sendable,
 * BEFORE render and before SES. Returns an error code, or null when valid; on
 * success the URL is replaced with its canonical, allow-listed form.
 */
function invalidLeadOutreach(t: Record<string, unknown>): string | null {
  for (const field of ["recipientEmail", "subject", "body"]) {
    if (typeof t[field] !== "string" || (t[field] as string).trim() === "") return "INVALID_LEAD_OUTREACH_PAYLOAD";
  }
  const url = validateUnsubscribeUrl(t.unsubscribeUrl, getAppUrl());
  if (!url) return "INVALID_UNSUBSCRIBE_URL";
  t.unsubscribeUrl = url;
  return null;
}

/** TPIG Phase B — the event wording; any other event value is refused before render. */
const TPIG_EVENT_WORDING: Record<string, string> = {
  accepted: "accepted",
  withdrawn: "withdrawn",
  superseded: "superseded by a newer version",
};

/**
 * TPIG Phase B — refuse a `tpig_agreement_notice` payload that is not exactly sendable, BEFORE render and before
 * SES: every field a non-empty string, a known event, a sha256 fingerprint, and a history link that is an https
 * URL on THIS app's integration-governance page (never a storage URL or any other host).
 */
function invalidTpigNotice(t: Record<string, unknown>): string | null {
  for (const field of ["recipientEmail", "event", "companyName", "platformName", "integrationName", "acceptedByName",
    "occurredAt", "agreementId", "agreementVersion", "fingerprint", "historyUrl", "supportEmail"]) {
    if (typeof t[field] !== "string" || (t[field] as string).trim() === "") return "INVALID_TPIG_NOTICE_PAYLOAD";
  }
  if (!Object.prototype.hasOwnProperty.call(TPIG_EVENT_WORDING, t.event as string)) return "INVALID_TPIG_NOTICE_EVENT";
  if (!/^[0-9a-f]{64}$/.test(t.fingerprint as string)) return "INVALID_TPIG_NOTICE_FINGERPRINT";
  let url: URL;
  let app: URL;
  try {
    url = new URL(t.historyUrl as string);
    app = new URL(getAppUrl());
  } catch {
    return "INVALID_TPIG_NOTICE_URL";
  }
  if (url.protocol !== "https:" || url.origin !== app.origin || url.pathname !== "/settings/integration-governance"
    || url.username !== "" || url.password !== "") {
    return "INVALID_TPIG_NOTICE_URL";
  }
  return null;
}

Deno.serve(async (req) => {
  // ───── TEMPORARY ENV DEBUG ─────────────────────────────────────────────
  // Diagnoses the SES wrong-region bug. Remove once region drift is
  // resolved. Logs once per request so we capture state even on warm
  // invocations (cold-start-only logging would miss most events).
  console.log("ENV DEBUG START");
  console.log("AWS_SES_REGION:",     Deno.env.get("AWS_SES_REGION"));
  console.log("AWS_REGION:",         Deno.env.get("AWS_REGION"));
  console.log("AWS_DEFAULT_REGION:", Deno.env.get("AWS_DEFAULT_REGION"));
  console.log("ENV DEBUG END");
  // ───── END TEMPORARY ENV DEBUG ─────────────────────────────────────────

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json" },
    });
  }

  const authResult = await authorizeServiceCaller(req.headers, Deno.env.get("SUPABASE_SECRET_KEYS"));
  if (!authResult.ok) {
    if (authResult.status === 500) console.error("AUTH_NOT_CONFIGURED: SUPABASE_SECRET_KEYS missing or unparseable");
    return new Response(JSON.stringify({ error: authResult.error }), {
      status: authResult.status,
      headers: { "Content-Type": "application/json" },
    });
  }

  let body: Template;
  try {
    body = (await req.json()) as Template;
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!body || typeof body !== "object" || !("type" in body)) {
    return new Response(JSON.stringify({ error: "Missing 'type' field" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Fail loudly on unknown template types — render() falls through to
  // undefined for an unrecognized string, which would otherwise reach SES
  // with a half-built envelope. Keep the allowlist in sync with Template.
  const KNOWN_TYPES = new Set([
    "team_invite",
    "team_invite_credentials",
    "company_referral",
    "inbound_signup_notice",
    "domain_verification_reminder",
    "activation_outreach",
    "credit_alert",
    // PI-041-A-O — the pass-through outreach message. Added here AND to the
    // Template union above; the two must stay in sync or an unknown type reaches
    // `render()` and returns undefined.
    "lead_outreach",
    // TPIG Phase B — the Company Admin agreement notice (validated by invalidTpigNotice before render).
    "tpig_agreement_notice",
  ]);
  const requestedType = (body as { type?: string }).type;
  if (!requestedType || !KNOWN_TYPES.has(requestedType)) {
    console.error("EMAIL_TEMPLATE_NOT_FOUND", { type: requestedType ?? null });
    return new Response(
      JSON.stringify({ error: "EMAIL_TEMPLATE_NOT_FOUND", type: requestedType ?? null }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  if (requestedType === "lead_outreach") {
    const invalid = invalidLeadOutreach(body as unknown as Record<string, unknown>);
    if (invalid) {
      console.error(invalid);
      return new Response(JSON.stringify({ error: invalid }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  if (requestedType === "tpig_agreement_notice") {
    const invalid = invalidTpigNotice(body as unknown as Record<string, unknown>);
    if (invalid) {
      console.error(invalid);
      return new Response(JSON.stringify({ error: invalid }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  try {
    const envelope = render(body);
    const messageId = requestedType === "lead_outreach"
      ? await sendOutreachViaSESv2(envelope)
      : await sendViaSES(envelope);
    // PI-041-A-O: `messageId` is ADDITIVE. `ok` keeps its meaning and position, so
    // every existing caller — all of which inspect only `ok` — is unaffected.
    return new Response(JSON.stringify({ ok: true, messageId }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
