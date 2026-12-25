/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  action, bind, equal, get, integer, one, report, requireThat, scan, set, str,
  textBlob, upload,
} from "./jmap-action.js";

const listHeader = "header:List-Unsubscribe:asRaw:all";
const address = /^[a-z0-9!#$&'*+/=?^_`{|}~.-]+@[a-z0-9.-]+\.[a-z0-9-]+$/i;
const crlf = text => text.replace(/\r\n|\n/g, "\r\n");

// Do not look at the body or let a mailto URI add recipients or headers.
export function mailtoRequest(headers) {
  requireThat(Array.isArray(headers) && headers.length === 1 && typeof headers[0] == "string",
    "No unique List-Unsubscribe header.");
  const header = headers[0].replace(/\r?\n[ \t]+/g, " ").trim();
  requireThat(header.length <= 4000 && /^(?:<[^<>\s]+>\s*)(?:,\s*<[^<>\s]+>\s*)*$/.test(header),
    "The List-Unsubscribe header is not a supported list of enclosed URIs.");
  const candidates = [...header.matchAll(/<([^<>]+)>/g)].map(m => m[1]).filter(x => /^mailto:/i.test(x));
  requireThat(candidates.length === 1, "A single mailto List-Unsubscribe target is needed. HTTPS one-click is not supported here.");
  const uri = candidates[0];
  const parsed = /^mailto:([^?#]+)(?:\?([^#]*))?$/i.exec(uri);
  requireThat(parsed, "Invalid unsubscribe mailto URI.");
  const to = decodeURIComponent(parsed[1]);
  requireThat(address.test(to), "The unsubscribe request must have one ordinary email address.");
  const options = new Map();
  for (const parameter of parsed[2]?.split("&") ?? []) {
    const pair = /^([^=]+)=(.*)$/.exec(parameter);
    requireThat(pair, "Invalid unsubscribe mailto parameter.");
    const key = decodeURIComponent(pair[1]).toLowerCase();
    requireThat(["subject", "body"].includes(key) && !options.has(key),
      "The unsubscribe mailto may supply only a subject and a body.");
    options.set(key, decodeURIComponent(pair[2]));
  }
  const subject = options.get("subject") ?? "Unsubscribe";
  const body = options.get("body") ?? "";
  requireThat(subject.length <= 255 && /^[\x20-\x7e]*$/.test(subject) &&
    body.length <= 2000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)/.test(body),
  "The mailto subject or body is not supported.");
  return { uri, to, subject, body: crlf(body) };
}

function encodeBody(body) {
  const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(body)));
  return (encoded.match(/.{1,76}/g) ?? []).join("\r\n");
}
async function source(binding, args, ctx) {
  requireThat(Number.isInteger(ctx.tabId) && Number.isInteger(args.messageId) &&
    messenger.aiPanel?.unsubscribeSource,
  "Open the JMAP message in the Thunderbird reader before unsubscribing.");
  const opened = await messenger.aiPanel.unsubscribeSource(ctx.tabId, args.messageId);
  requireThat(opened.server === binding.server && opened.emailId, "The displayed message is not from the selected JMAP account.");
  const [messages, boxes] = await Promise.all([
    get(binding, "Email", [opened.emailId], {
      properties: ["id", "blobId", "from", "subject", "mailboxIds", "keywords", listHeader],
    }),
    get(binding, "Mailbox"),
  ]);
  const message = one(messages.list, opened.emailId, "message");
  requireThat(message.blobId && !Object.keys(message.keywords ?? {}).some(k =>
    message.keywords[k] && /^\$?(junk|phishing|spam)$/i.test(k)) &&
    !boxes.list.some(b => ["junk", "sent", "drafts", "outbox", "templates"].includes(b.role) && message.mailboxIds?.[b.id]),
  "No unsubscribe request: the source is junk, phishing, or outgoing mail.");
  const drafts = boxes.list.filter(b => b.role === "drafts");
  requireThat(drafts.length == 1, "The selected account needs one Drafts folder.");
  return { mailState: messages.state, message, draftsId: drafts[0].id, draftsName: drafts[0].name };
}
async function plan(binding, args, nonce, ctx) {
  const { mailState, message, draftsId, draftsName } = await source(binding, args, ctx);
  const target = mailtoRequest(message[listHeader]);
  const submission = await bind(binding.server, "submission");
  requireThat(submission.id === binding.id && submission.identity === binding.identity,
    "The mail and sending accounts differ.");
  const identities = (await get(submission, "Identity")).list.filter(i =>
    address.test(i.email ?? "") && (!args.from || args.from.toLowerCase() === i.email.toLowerCase()));
  requireThat(identities.length === 1, "Name one sending identity from the same account.");
  const identity = identities[0];
  const { state: submissionState } = await get(submission, "EmailSubmission", []);
  const messageId = "tb-unsubscribe-" + nonce + "@" + identity.email.split("@")[1];
  const raw = [
    "From: " + identity.email, "To: " + target.to, "Subject: " + target.subject,
    "Message-ID: <" + messageId + ">", "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "",
    encodeBody(target.body), "",
  ].join("\r\n");
  return { mailState, submissionState, message, draftsId, messageId, raw,
    submission, identityId: identity.id, envelope: { mailFrom: { email: identity.email },
      rcptTo: [{ email: target.to }] },
    show: { sourceMessage: message, exactListUnsubscribeTarget: target.uri, sendingFrom: identity.email,
      sendingTo: target.to, subject: target.subject, body: target.body,
      stagedDraftFolder: draftsName, exactMessageSource: raw } };
}

export const UNSUBSCRIBE_TOOL = action("unsubscribe",
  "Email the shown List-Unsubscribe mailto request. This leaves a copy in Drafts. No links in the message body are used.",
  "confirm", "mail", { messageId: integer, from: str("Optional sending identity email on this account.") }, ["messageId"],
  plan,
  async (binding, approved, signal, recheck) => {
    let blobId;
    try {
      blobId = await upload(binding, approved.raw, "message/rfc822");
    } catch (error) {
      throw new Error(`No draft was made and nothing was sent. ${error.message}`);
    }
    signal?.throwIfAborted();
    let draft;
    try {
      draft = await set(binding, "Email/import", approved.mailState, "create", "draft",
        { blobId, mailboxIds: { [approved.draftsId]: true }, keywords: { "$draft": true } },
        async reply => {
          const id = reply?.created?.draft?.id;
          const { list } = id ? await get(binding, "Email", [id]) :
            await scan(binding, "Email", { inMailbox: approved.draftsId });
          const observed = list.find(row => row.messageId?.includes(approved.messageId));
          return { ok: !!observed?.mailboxIds?.[approved.draftsId] && observed.keywords?.$draft === true &&
            await textBlob(binding, observed.blobId) === approved.raw, id: observed?.id };
        });
    } catch (error) {
      throw new Error(`No unsubscribe email was sent. ${error.message}`);
    }
    try {
      const current = await recheck();
      requireThat(equal({ ...current, mailState: approved.mailState }, approved),
        "The unsubscribe target, source, or sending account changed.");
      signal?.throwIfAborted();
      const result = await set(approved.submission, "EmailSubmission", approved.submissionState, "create", "send",
        { emailId: draft.id, identityId: approved.identityId, envelope: approved.envelope },
        async reply => {
          const id = reply?.created?.send?.id;
          const { list } = id ? await get(approved.submission, "EmailSubmission", [id])
            : await scan(approved.submission, "EmailSubmission", { emailIds: [draft.id] });
          const observed = list.filter(row => row.emailId === draft.id && row.identityId === approved.identityId &&
            row.envelope?.mailFrom?.email === approved.envelope.mailFrom.email &&
            equal(row.envelope?.rcptTo?.map(x => x.email), approved.envelope.rcptTo.map(x => x.email)) &&
            ["pending", "final"].includes(row.undoStatus));
          return { ok: observed.length === 1, observed };
        });
      return report("Stalwart accepted the approved unsubscribe message. Its draft copy remains.", result.recovered || draft.recovered);
    } catch (error) {
      throw new Error(`The approved request was staged as draft ${JSON.stringify(draft.id)}; it was not deleted. ${error.message}`);
    }
  });
