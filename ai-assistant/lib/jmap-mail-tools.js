/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  action, bind, choice, equal, escapePath, get, one, read, report,
  requireThat, scan, set, str, textBlob,
} from "./jmap-action.js";

async function mailbox(binding, role) {
  const { list } = await get(binding, "Mailbox");
  const boxes = list.filter(x => x.role === role);
  requireThat(boxes.length === 1, `No unique ${role} folder on this account.`);
  const { id, name, parentId, myRights } = boxes[0];
  return { id, name, parentId, role, myRights };
}

const emptyFolder = action("empty_folder", "Empty the named account's Trash or Junk. Mail filed elsewhere is kept.", "confirm", "mail",
  { role: choice("trash", "junk") }, ["account", "role"],
  async (binding, args) => {
    requireThat(typeof args.account == "string" && args.account.trim(), "Name the account to empty.");
    requireThat(["trash", "junk"].includes(args.role), "Only the Trash and Junk may be emptied.");
    const folder = await mailbox(binding, args.role);
    const { state, list } = await scan(binding, "Email", { inMailbox: folder.id }, 100);
    const keep = [], destroy = [];
    for (const row of list) {
      requireThat(row.mailboxIds?.[folder.id], "The folder contents changed.");
      const { id, subject, from, to, receivedAt, mailboxIds, blobId } = row;
      const item = { id, subject, from, to, receivedAt, mailboxIds, blobId };
      (Object.keys(mailboxIds).some(id => id !== folder.id && mailboxIds[id]) ? keep : destroy).push(item);
    }
    return { state, folder, keep, destroy, show: { folder, removeFromThisFolderOnly: keep, permanentlyDelete: destroy } };
  },
  async (binding, plan, signal) => {
    let state = plan.state, recovered = false;
    const unlinked = [], deleted = [];
    const work = [...plan.keep.map(row => [row, false]), ...plan.destroy.map(row => [row, true])];
    for (const [row, deleting] of work) {
      try {
        requireThat(equal(plan.folder, await mailbox(binding, plan.folder.role)), "The approved folder changed.");
        const snapshot = await get(binding, "Email", [row.id]);
        const current = snapshot.list.find(x => x.id === row.id);
        requireThat(snapshot.state === state && current?.blobId === row.blobId &&
          equal(current.mailboxIds, row.mailboxIds), "The approved message changed.");
        signal?.throwIfAborted();
        const result = await set(binding, "Email", snapshot.state, deleting ? "destroy" : "update", row.id,
          { ["mailboxIds/" + escapePath(plan.folder.id)]: null }, async () => {
            const { state, list } = await get(binding, "Email", [row.id]);
            const item = list.find(x => x.id === row.id);
            const retained = Object.fromEntries(Object.entries(row.mailboxIds).filter(([id]) => id !== plan.folder.id));
            return { ok: deleting ? !item : item?.blobId === row.blobId && equal(item.mailboxIds, retained),
              state, observed: item ? { id: item.id, mailboxIds: item.mailboxIds } : null };
          });
        state = result.state;
        recovered ||= result.recovered;
        (deleting ? deleted : unlinked).push(row.id);
      } catch (error) {
        throw new Error(`Removed from this folder only: ${JSON.stringify(unlinked)}. Permanently deleted: ${JSON.stringify(deleted)}. Stopped at ${JSON.stringify(row.id)}; no later items were attempted. ${error.message}`);
      }
    }
    return report(`Removed ${unlinked.length} messages from this folder only; permanently deleted ${deleted.length}.`, recovered);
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
async function matchingMail(binding) {
  const mail = await bind(binding.server, "mail");
  requireThat(mail.id === binding.id && mail.identity === binding.identity, "The submission and mail accounts differ.");
  return mail;
}
async function draft(binding, id) {
  const mail = await matchingMail(binding);
  const { list } = await get(mail, "Email", [id], {
    properties: ["id", "blobId", "keywords", "mailboxIds", "from", "to", "cc", "bcc", "subject", "size"],
  });
  const item = one(list, id, "draft");
  const folder = await mailbox(mail, "drafts");
  requireThat(item.keywords?.$draft && item.mailboxIds?.[folder.id] && item.blobId,
    "Only an existing saved draft can be scheduled.");
  return { item, raw: await textBlob(mail, item.blobId, 110000), folder };
}
async function allPending(binding, emailId) {
  requireHold(binding);
  return scan(binding, "EmailSubmission", { undoStatus: "pending", ...(emailId ? { emailIds: [emailId] } : {}) });
}
const submissionId = str("EmailSubmission id from list_scheduled.");
const emailId = str("JMAP Email id of an existing saved draft, not a Thunderbird message number.");
const schedule = action("schedule_message", "Hold this saved draft on Stalwart for delivery at the shown UTC time. The draft stays in Drafts.", "confirm", "submission",
  { emailId, sendAt: str("UTC timestamp with seconds and Z.") }, ["emailId", "sendAt"],
  async (binding, args) => {
    requireHold(binding);
    checkTime(binding, args.sendAt);
    const { item, raw, folder } = await draft(binding, args.emailId);
    const pending = await allPending(binding, item.id);
    requireThat(!pending.list.length, "This draft already has a scheduled send.");
    const from = item.from?.[0]?.email;
    const recipients = [...new Set([...(item.to ?? []), ...(item.cc ?? []), ...(item.bcc ?? [])].map(x => x.email))];
    requireThat(item.from?.length == 1 && safeEmail(from) && recipients.length && recipients.every(safeEmail),
      "The draft needs one valid From address and valid explicit recipients.");
    const identities = (await get(binding, "Identity")).list.filter(x => x.email?.toLowerCase() === from.toLowerCase());
    requireThat(identities.length === 1, "The draft's From address does not match one sending identity.");
    const envelope = { mailFrom: { email: from, parameters: { HOLDUNTIL: args.sendAt } },
      rcptTo: recipients.map(email => ({ email })) };
    const create = { emailId: item.id, identityId: identities[0].id, envelope };
    return { state: pending.state, create, sendAt: args.sendAt,
      show: { folder, draft: item, sendAtUTC: args.sendAt, identity: identities[0], envelope, exactMessageSource: raw } };
  },
  async (binding, plan) => {
    checkTime(binding, plan.sendAt);
    const result = await set(binding, "EmailSubmission", plan.state, "create", "send", plan.create, async reply => {
      const id = reply?.created?.send?.id;
      const { list } = id ? await get(binding, "EmailSubmission", [id])
        : await scan(binding, "EmailSubmission", { emailIds: [plan.create.emailId] });
      const matches = list.filter(x => x.emailId === plan.create.emailId && x.identityId === plan.create.identityId &&
        Date.parse(x.sendAt) === Date.parse(plan.sendAt) && x.undoStatus === "pending" &&
        equal(x.envelope?.mailFrom, plan.create.envelope.mailFrom) &&
        equal(x.envelope?.rcptTo?.map(r => r.email), plan.create.envelope.rcptTo.map(r => r.email)));
      return { ok: matches.length === 1, id: matches[0]?.id, observed: list };
    });
    return report(`Stalwart is holding submission ${JSON.stringify(result.id)} until ${plan.sendAt}. The draft was not moved or deleted.`, result.recovered);
  });

const cancel = action("cancel_scheduled", "Cancel this pending submission at the server. It does not delete the original draft.", "confirm", "submission",
  { id: submissionId }, ["id"],
  async (binding, args) => {
    requireHold(binding);
    const { state, list } = await get(binding, "EmailSubmission", [args.id]);
    const pending = one(list, args.id, "scheduled submission");
    requireThat(pending.undoStatus === "pending" && Date.parse(pending.sendAt) - Date.now() > 30000,
      "This submission is no longer pending or is too close to delivery to cancel safely here.");
    const mail = await matchingMail(binding);
    const message = one((await get(mail, "Email", [pending.emailId], {
      properties: ["id", "blobId", "subject", "from", "to", "cc", "bcc"],
    })).list, pending.emailId, "scheduled message");
    return { state, pending, show: { pending, message, exactMessageSource: await textBlob(mail, message.blobId, 110000) } };
  },
  async (binding, plan) => {
    const result = await set(binding, "EmailSubmission", plan.state, "update", plan.pending.id, { undoStatus: "canceled" },
      async () => {
        const observed = (await get(binding, "EmailSubmission", [plan.pending.id])).list[0];
        return { ok: observed?.undoStatus === "canceled", observed };
      });
    return report("Canceled and verified the scheduled submission; did not delete or move the draft.", result.recovered);
  });

export const MAIL_TOOLS = [
  emptyFolder, schedule, cancel,
  read("list_scheduled", "List pending server-held submissions on the chosen account.", "submission", {}, [],
    async binding => (await allPending(binding)).list),
];
