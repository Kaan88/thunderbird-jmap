/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  action, bind, call, choice, emailIdOf, equal, escapePath, fresh, get, localTime,
  messageRef, one, read, report, requireThat, scan, set, str, textBlob, upload,
} from "./jmap-action.js";

export async function mailbox(binding, role) {
  const { list } = await get(binding, "Mailbox");
  const boxes = list.filter(x => x.role === role);
  requireThat(boxes.length === 1, `No unique ${role} folder on this account.`);
  const { id, name, parentId, myRights } = boxes[0];
  return { id, name, parentId, role, myRights };
}

const emptyAtOnce = 500;
const emptyBatch = 50;
const emptyProperties = { properties: ["id", "blobId", "subject", "from", "receivedAt", "mailboxIds"] };
const oneLine = row => [localTime(row.receivedAt), row.from?.map(x => x.email).join(", "), row.subject || "(no subject)"].join(" | ");

const emptyFolder = action("empty_folder", `Empty the named account's Trash or Junk, up to ${emptyAtOnce} messages at a time, oldest first. Mail filed elsewhere is kept.`, "confirm", "mail",
  { role: choice("trash", "junk") }, ["account", "role"],
  async (binding, args) => {
    requireThat(typeof args.account == "string" && args.account.trim(), "Name the account to empty.");
    requireThat(["trash", "junk"].includes(args.role), "Only the Trash and Junk may be emptied.");
    const folder = await mailbox(binding, args.role);
    // After the approval look only at the approved messages. Mail that arrived
    // since then is neither deleted nor a reason to stop.
    const approved = args.$review?.approved;
    let ids = approved?.ids, more = approved?.more;
    if (!ids) {
      const found = await call(binding, "Email/query", { filter: { inMailbox: folder.id }, position: 0,
        limit: emptyAtOnce + 1, sort: [{ property: "receivedAt", isAscending: true }] });
      requireThat(Array.isArray(found.ids), "The server did not list the folder.");
      ids = found.ids.slice(0, emptyAtOnce);
      more = found.ids.length > emptyAtOnce;
      requireThat(ids.length, "The folder is already empty.");
    }
    const keep = [], destroy = [];
    for (let i = 0; i < ids.length; i += emptyBatch) {
      const batch = ids.slice(i, i + emptyBatch);
      const { list } = await get(binding, "Email", batch, emptyProperties);
      for (const id of batch) {
        const row = one(list, id, "message");
        requireThat(row.mailboxIds?.[folder.id], "The folder contents changed.");
        const elsewhere = Object.keys(row.mailboxIds).some(box => box !== folder.id && row.mailboxIds[box]);
        (elsewhere ? keep : destroy).push({ id, blobId: row.blobId, mailboxIds: row.mailboxIds, line: oneLine(row) });
      }
    }
    return { folder, ids, more, keep, destroy,
      summary: `${destroy.length} to delete for good, ${keep.length} to remove from this folder only.${more ? " There are more: these are the oldest." : ""}`,
      show: { folder: folder.name, permanentlyDelete: destroy.map(x => x.line), removeFromThisFolderOnly: keep.map(x => x.line) } };
  },
  async (binding, plan, signal) => {
    let recovered = false, unlinked = 0, deleted = 0;
    const work = [[plan.keep, false], [plan.destroy, true]].flatMap(([rows, deleting]) =>
      Array.from({ length: Math.ceil(rows.length / emptyBatch) }, (_, i) =>
        [rows.slice(i * emptyBatch, (i + 1) * emptyBatch), deleting]));
    for (const [rows, deleting] of work) {
      const ids = rows.map(row => row.id);
      try {
        requireThat(equal(plan.folder, await mailbox(binding, plan.folder.role)), "The approved folder changed.");
        const result = await fresh(binding, "Email", async () => {
          const { state, list } = await get(binding, "Email", ids, emptyProperties);
          requireThat(rows.every(row => {
            const current = list.find(x => x.id === row.id);
            return current?.blobId === row.blobId && equal(current.mailboxIds, row.mailboxIds);
          }), "An approved message changed.");
          signal?.throwIfAborted();
          return set(binding, "Email", state, deleting ? "destroy" : "update", ids,
            { ["mailboxIds/" + escapePath(plan.folder.id)]: null }, async () => {
              const after = (await get(binding, "Email", ids, emptyProperties)).list;
              const left = rows.filter(row => {
                const item = after.find(x => x.id === row.id);
                if (deleting) return !!item;
                const retained = Object.fromEntries(Object.entries(row.mailboxIds).filter(([id]) => id !== plan.folder.id));
                return item?.blobId !== row.blobId || !equal(item.mailboxIds, retained);
              });
              return { ok: !left.length, observed: { notDone: left.length, of: rows.length } };
            });
        });
        recovered ||= result.recovered;
        if (deleting) deleted += ids.length;
        else unlinked += ids.length;
      } catch (error) {
        throw new Error(`Permanently deleted: ${deleted}. Removed from this folder only: ${unlinked}. Stopped at the next group of ${ids.length}; nothing after it was attempted. ${error.message}`);
      }
    }
    return report(`Permanently deleted ${deleted} messages; removed ${unlinked} from this folder only.${plan.more ? " More messages are left in the folder." : ""}`, recovered);
  });

function requireHold(binding) {
  const options = binding.options;
  requireThat(binding.stalwart && Number.isFinite(options?.maxDelayedSend) && options.maxDelayedSend > 0 &&
    Object.hasOwn(options.submissionExtensions ?? {}, "FUTURERELEASE"),
  "The selected account does not advertise Stalwart server-held scheduled sending (maxDelayedSend and FUTURERELEASE).");
}
const minLead = 120000;
function checkTime(binding, sendAt) {
  const time = Date.parse(sendAt), delay = time - Date.now();
  requireThat(typeof sendAt == "string" && Number.isFinite(time) &&
    new Date(time).toISOString().replace(".000Z", "Z") === sendAt &&
    delay >= minLead && delay <= binding.options.maxDelayedSend * 1000,
  "Use a UTC time (YYYY-MM-DDTHH:MM:SSZ), at least two minutes ahead and within the server's hold limit.");
}
const safeEmail = text => typeof text == "string" && /^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z0-9-]+$/.test(text);
const lower = text => String(text ?? "").toLowerCase();
async function matchingMail(binding) {
  const mail = await bind(binding.server, "mail");
  requireThat(mail.id === binding.id && mail.identity === binding.identity, "The submission and mail accounts differ.");
  return mail;
}

/** Thunderbird keeps its own notes in a draft; they must not reach anyone. */
export function withoutDraftHeaders(raw) {
  const end = /\r?\n\r?\n/.exec(raw);
  requireThat(end, "The draft is not a complete message.");
  const kept = raw.slice(0, end.index).split(/\r?\n(?![ \t])/)
    .filter(line => !/^(?:x-mozilla-[^:]*|x-identity-key|x-account-key|fcc|bcc)[ \t]*:/i.test(line));
  return kept.join("\r\n") + raw.slice(end.index);
}

/** Stores a message in Drafts, to be submitted from there. */
export async function importDraft(mail, raw, draftsId, messageId, originalId) {
  const blobId = await upload(mail, raw, "message/rfc822");
  return fresh(mail, "Email", state => set(mail, "Email/import", state, "create", "draft",
    { blobId, mailboxIds: { [draftsId]: true }, keywords: { "$draft": true, "$seen": true } },
    async reply => {
      const id = reply?.created?.draft?.id;
      const { list } = id ? await get(mail, "Email", [id]) : await scan(mail, "Email", { inMailbox: draftsId });
      for (const row of list) {
        if (row.id !== originalId && row.messageId?.includes(messageId) && row.mailboxIds?.[draftsId] &&
            row.keywords?.$draft && await textBlob(mail, row.blobId) === raw) {
          return { ok: true, id: row.id };
        }
      }
      return { ok: false };
    }));
}

/** Files a message in one folder, as a draft or as sent mail. */
export function fileAs(mail, id, boxId, isDraft) {
  return fresh(mail, "Email", state => set(mail, "Email", state, "update", id,
    { mailboxIds: { [boxId]: true }, "keywords/$draft": isDraft || null }, async () => {
      const row = (await get(mail, "Email", [id])).list[0];
      return { ok: !!row && equal(Object.keys(row.mailboxIds), [boxId]) && !!row.keywords?.$draft === isDraft };
    }));
}
export function destroyEmail(mail, id) {
  return fresh(mail, "Email", state => set(mail, "Email", state, "destroy", id, null, async () =>
    ({ ok: !(await get(mail, "Email", [id])).list.length })));
}

async function draft(mail, id) {
  const { list } = await get(mail, "Email", [id], {
    properties: ["id", "blobId", "keywords", "mailboxIds", "messageId", "from", "to", "cc", "bcc", "subject", "size"],
  });
  const item = one(list, id, "draft");
  const folder = await mailbox(mail, "drafts");
  requireThat(item.keywords?.$draft && item.mailboxIds?.[folder.id] && item.blobId,
    "Only an existing saved draft can be scheduled.");
  requireThat(!item.bcc?.length, "A message with Bcc recipients cannot be scheduled. Send it from Thunderbird instead.");
  requireThat(item.messageId?.length == 1, "The draft has no unique Message-ID. Save it in Thunderbird first.");
  const raw = await textBlob(mail, item.blobId, 110000);
  // The text must be the exact message: other encodings would be damaged.
  requireThat(!raw.includes("\ufffd") && (item.size == null || new TextEncoder().encode(raw).length === item.size),
    "This draft contains data the assistant cannot copy exactly. Send it from Thunderbird instead.");
  return { item, raw: withoutDraftHeaders(raw), folder };
}
async function allPending(binding) {
  requireHold(binding);
  return scan(binding, "EmailSubmission", { undoStatus: "pending" });
}
const schedule = action("schedule_message", "Hand this saved draft to Stalwart, which sends it at the shown time. The message then moves from Drafts to Sent.", "confirm", "submission",
  { ...messageRef, sendAt: str("UTC timestamp with seconds and Z. Convert it from the user's own time zone.") }, ["sendAt"],
  async (binding, args) => {
    requireHold(binding);
    checkTime(binding, args.sendAt);
    const mail = await matchingMail(binding);
    const { item, raw, folder } = await draft(mail, await emailIdOf(binding, args));
    const sentId = (await mailbox(mail, "sent")).id;
    const { state, list } = await scan(binding, "EmailSubmission", { emailIds: [item.id] });
    requireThat(list.every(x => x.undoStatus == "canceled"), "This message was already sent or scheduled.");
    const from = item.from?.[0]?.email;
    const recipients = [...new Set([...(item.to ?? []), ...(item.cc ?? [])].map(x => x.email))];
    requireThat(item.from?.length == 1 && safeEmail(from) && recipients.length && recipients.every(safeEmail),
      "The draft needs one valid From address and valid explicit recipients.");
    const identities = (await get(binding, "Identity")).list.filter(x => lower(x.email) === lower(from));
    requireThat(identities.length === 1, "The draft's From address does not match one sending identity.");
    const envelope = { mailFrom: { email: from, parameters: { HOLDUNTIL: args.sendAt } },
      rcptTo: recipients.map(email => ({ email })) };
    return { state, mail, item, raw, draftsId: folder.id, sentId, identityId: identities[0].id, envelope, sendAt: args.sendAt,
      summary: `Sends on ${localTime(args.sendAt)}.`,
      show: { sends: localTime(args.sendAt), sendsUTC: args.sendAt, from, to: recipients, subject: item.subject,
        exactMessageSource: raw } };
  },
  async (binding, plan, signal) => {
    checkTime(binding, plan.sendAt);
    const { mail, item } = plan;
    let copy, result, submitting = false;
    try {
      copy = await importDraft(mail, plan.raw, plan.draftsId, item.messageId[0], item.id);
    } catch (error) {
      throw new Error(`Nothing was scheduled. ${error.message}`);
    }
    try {
      signal?.throwIfAborted();
      const create = { emailId: copy.id, identityId: plan.identityId, envelope: plan.envelope };
      submitting = true;
      result = await set(binding, "EmailSubmission", plan.state, "create", "send", create, async reply => {
        const id = reply?.created?.send?.id;
        const { list } = id ? await get(binding, "EmailSubmission", [id])
          : await scan(binding, "EmailSubmission", { emailIds: [copy.id] });
        const matches = list.filter(x => x.emailId === copy.id && x.undoStatus === "pending" &&
          Date.parse(x.sendAt) === Date.parse(plan.sendAt) &&
          lower(x.envelope?.mailFrom?.email) === lower(plan.envelope.mailFrom.email) &&
          equal(x.envelope?.rcptTo?.map(r => lower(r.email)).sort(), plan.envelope.rcptTo.map(r => lower(r.email)).sort()));
        return { ok: matches.length === 1, id: matches[0]?.id, observed: list };
      });
    } catch (error) {
      if (submitting && !error.type) {
        // It may be scheduled after all, also when the user has stopped since:
        // leave everything where it is.
        throw new Error(`It is not certain that the message was scheduled; look at list_scheduled. ${error.message}`);
      }
      const left = await destroyEmail(mail, copy.id).then(() => "", () => " A second copy may be left in Drafts.");
      throw new Error(`Nothing was scheduled; the draft is unchanged.${left} ${error.message}`);
    }
    // From here on the server sends it. Nothing may look unsent any more.
    let recovered = result.recovered || copy.recovered;
    const problems = [];
    for (const [step, problem] of [
      [() => fileAs(mail, copy.id, plan.sentId, false), "Its copy is still in Drafts."],
      [() => destroyEmail(mail, item.id), "The original draft is still in Drafts."],
    ]) {
      try {
        recovered = (await step()).recovered || recovered;
      } catch (error) {
        problems.push(`${problem} ${error.message}`);
      }
    }
    return report(`Stalwart sends this message on ${localTime(plan.sendAt)} (submission ${JSON.stringify(result.id)}). ${problems.length
      ? `${problems.join(" ")} Tell the user not to send it again from there.` : "It is in Sent now; cancel_scheduled brings it back to Drafts."}`, recovered);
  });

const cancel = action("cancel_scheduled", "Cancel this scheduled message before it is sent, and put it back in Drafts.", "confirm", "submission",
  { id: str("EmailSubmission id from list_scheduled.") }, ["id"],
  async (binding, args) => {
    requireHold(binding);
    const { state, list } = await get(binding, "EmailSubmission", [args.id]);
    const pending = one(list, args.id, "scheduled submission");
    requireThat(pending.undoStatus === "pending" && Date.parse(pending.sendAt) - Date.now() > 30000,
      "This submission is no longer pending or is too close to delivery to cancel safely here.");
    const mail = await matchingMail(binding);
    // Someone may have deleted the message. It must still be possible to stop it.
    const message = (await get(mail, "Email", [pending.emailId], {
      properties: ["id", "blobId", "subject", "from", "to", "cc", "mailboxIds", "keywords"],
    })).list.find(x => x.id === pending.emailId) ?? null;
    const draftsId = message && (await mailbox(mail, "drafts")).id;
    const restore = !!message && !(message.keywords?.$draft && message.mailboxIds?.[draftsId]);
    return { state, pending, mail, message, draftsId, restore,
      summary: `It was to be sent on ${localTime(pending.sendAt)}.`,
      show: { wouldBeSent: localTime(pending.sendAt), to: pending.envelope?.rcptTo?.map(x => x.email),
        message: message ?? "The message itself no longer exists, so it cannot go back to Drafts.", movesBackToDrafts: restore } };
  },
  async (binding, plan) => {
    const result = await set(binding, "EmailSubmission", plan.state, "update", plan.pending.id, { undoStatus: "canceled" },
      async () => {
        const observed = (await get(binding, "EmailSubmission", [plan.pending.id])).list[0];
        return { ok: observed?.undoStatus === "canceled", observed };
      });
    if (!plan.message) {
      return report("Canceled: the message will not be sent. It no longer exists, so there is no draft.", result.recovered);
    }
    let recovered = result.recovered;
    if (plan.restore) {
      try {
        recovered = (await fileAs(plan.mail, plan.message.id, plan.draftsId, true)).recovered || recovered;
      } catch (error) {
        return report(`Canceled: the message will not be sent. It could not be moved back to Drafts, so it may look sent. ${error.message}`, recovered);
      }
    }
    return report("Canceled: the message will not be sent. It is in Drafts.", recovered);
  });

export const MAIL_TOOLS = [
  emptyFolder, schedule, cancel,
  read("list_scheduled", "List the messages the server will send later on the chosen account.", "submission", {}, [],
    async binding => {
      const { list } = await allPending(binding);
      const mail = await matchingMail(binding);
      const emails = [];
      for (let i = 0; i < list.length; i += 200) {
        emails.push(...(await get(mail, "Email", [...new Set(list.slice(i, i + 200).map(x => x.emailId))],
          { properties: ["id", "subject"] })).list);
      }
      return list.map(x => ({ id: x.id, sends: localTime(x.sendAt), sendsUTC: x.sendAt, to: x.envelope?.rcptTo?.map(r => r.email),
        subject: emails.find(e => e.id === x.emailId)?.subject ?? "(the message no longer exists)" }));
    }),
];
