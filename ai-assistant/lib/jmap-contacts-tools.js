/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  action, attachmentOf, attachmentRef, bind, call, emailIdOf, equal, get, matched, messageRef, one, read, report, requireThat,
  scan, set, str, strings, textBlob,
} from "./jmap-action.js";

const bookId = str("JMAP AddressBook id from jmap_request AddressBook/get.");
const cardId = str("JMAP ContactCard id from find_duplicate_contacts or jmap_request.");
const nonContent = new Set(["id", "uid", "created", "updated", "blobId", "size"]);
const mapFields = new Set(["addressBookIds", "addresses", "anniversaries", "cryptoKeys", "emails", "links",
  "media", "nicknames", "notes", "onlineServices", "organizations", "personalInfo",
  "phones", "preferredContactLanguages", "speakToAs", "titles"]);
const fields = card => Object.fromEntries(Object.entries(card ?? {}).filter(([k]) => !nonContent.has(k)));
function parsedFields(source) {
  // Stalwart lists what it could not convert, and the source VERSION, under
  // "vCard". It does not store that, so the approval has to name it.
  const { vCard, ...card } = fields(source);
  const lost = (Array.isArray(vCard?.properties) ? vCard.properties : [])
    .map(row => String(Array.isArray(row) ? row[0] : row).toUpperCase()).filter(name => name != "VERSION");
  return { card, lost };
}
const belongs = (c, id) => !!c.addressBookIds?.[id];
function duplicateKeys(card) {
  const normalize = value => typeof value == "string" ? value.trim().normalize("NFC").toLowerCase() : "";
  const groups = [
    ["email", Object.values(card.emails ?? {}).map(e => normalize(e.address))],
    ["phone", Object.values(card.phones ?? {}).map(p => normalize(p.number).replace(/[ ().-]/g, ""))],
    ["name", [normalize(card.name?.full)]],
  ];
  return [...new Set(groups.flatMap(([kind, values]) => values.filter(Boolean).map(value => kind + ":" + value)))];
}
/**
 * Adds what the other cards have to the first one. Thunderbird numbers the
 * entries of every card alike (e1, e2, …), so different entries under one key
 * are normal: they get a new key.
 */
function mergeFields(cards) {
  const combined = new Map(Object.entries(fields(cards[0])));
  const unused = [];
  for (const source of cards.slice(1)) {
    const renamed = new Map();
    // Titles refer to organizations by key, so organizations come first.
    const values = Object.entries(fields(source)).sort(([a], [b]) => (b == "organizations") - (a == "organizations"));
    for (const [name, value] of values) {
      const previous = combined.get(name);
      if (value == null || equal(previous, value) && name != "titles") continue;
      if (name == "prodId" || name == "version") continue;
      if (previous == null && !(name == "titles" && renamed.size)) {
        combined.set(name, value);
        continue;
      }
      if (name == "name") {
        // A contact has one name; the approval shows the one that goes.
        unused.push({ name: value });
        continue;
      }
      requireThat(mapFields.has(name) && !Array.isArray(previous) && !Array.isArray(value) &&
        typeof (previous ?? {}) == "object" && typeof value == "object",
      `The duplicates disagree on ${JSON.stringify(name)}. Edit them first so the merge loses no field.`);
      const entries = new Map(Object.entries(previous ?? {}));
      for (const [key, original] of Object.entries(value)) {
        const item = name == "titles" && renamed.has(original?.organizationId)
          ? { ...original, organizationId: renamed.get(original.organizationId) } : original;
        if (entries.has(key) && equal(entries.get(key), item)) continue;
        if (typeof item != "object" || !item) {
          requireThat(!entries.has(key), `The duplicates disagree on ${JSON.stringify(name)}. Edit them first so the merge loses no field.`);
          entries.set(key, item);
          continue;
        }
        const same = [...entries].find(([, x]) => equal(x, item));
        if (same) {
          if (name == "organizations") renamed.set(key, same[0]);
          continue;
        }
        let free = key;
        if (entries.has(key)) {
          // Translations refer to entries by key.
          requireThat(!cards.some(card => Object.keys(card.localizations ?? {}).length),
            "These contacts have translated fields. Merge them in the address book.");
          for (let i = 2; entries.has(free); i++) free = `${key}-${i}`;
          if (name == "organizations") renamed.set(key, free);
        }
        entries.set(free, item);
      }
      combined.set(name, Object.fromEntries(entries));
    }
  }
  return { merged: Object.fromEntries(combined), unused };
}
async function addressBook(binding, id) {
  const { list } = await get(binding, "AddressBook", [id]);
  return one(list, id, "address book");
}
function errorAfter(message, error) {
  throw new Error(`${message} ${error.message}`);
}
async function findDuplicates(binding, args) {
  const book = args.bookId ? await addressBook(binding, args.bookId) : null;
  const { list } = await scan(binding, "ContactCard");
  const groups = new Map();
  for (const card of list.filter(c => !book || belongs(c, book.id))) {
    for (const key of duplicateKeys(card)) {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ id: card.id, name: card.name, addressBookIds: card.addressBookIds });
    }
  }
  return Array.from(groups, ([key, cards]) => {
    const split = key.indexOf(":");
    return { by: key.slice(0, split), value: key.slice(split + 1), cards };
  }).filter(x => x.cards.length > 1);
}

export const CONTACT_TOOLS = [
  read("find_duplicate_contacts", "Find potential duplicate JMAP contacts by matching name, email or phone number.", "contacts", { bookId }, [], findDuplicates),
  action("merge_contacts", "Merge duplicate JMAP contacts, then permanently delete the listed source cards only after verifying the merged card.", "confirm", "contacts",
    { keepId: cardId, mergeIds: strings }, ["keepId", "mergeIds"],
    async (binding, args) => {
      requireThat(Array.isArray(args.mergeIds) && args.mergeIds.length > 0 && args.mergeIds.length <= 20,
        "Select between 1 and 20 duplicate sources.");
      const ids = [args.keepId, ...args.mergeIds];
      requireThat(ids.every(x => typeof x == "string" && x) && new Set(ids).size == ids.length, "Select distinct contact ids.");
      const { state, list } = await get(binding, "ContactCard", ids);
      const cards = ids.map(id => one(list, id, "contact"));
      requireThat(cards.every(card => !Object.keys(card.cryptoKeys ?? {}).length),
        "The assistant does not merge contacts that carry encryption keys.");
      const keep = cards[0];
      const shared = duplicateKeys(keep);
      requireThat(cards.slice(1).every(c => duplicateKeys(c).some(key => shared.includes(key))),
        "Every source must share a name, email address or phone number with the retained contact.");
      const everyone = (await scan(binding, "ContactCard")).list;
      const groups = everyone.filter(c => cards.slice(1).some(s => s.uid && c.members?.[s.uid]));
      requireThat(!groups.length, `A contact to be deleted belongs to the group ${JSON.stringify(groups[0]?.name?.full ?? groups[0]?.id)}. Take it out of the group first.`);
      const { merged, unused } = mergeFields(cards);
      const patch = Object.fromEntries(Object.entries(merged).filter(([key, value]) => !equal(keep[key], value)));
      return { state, cards, merged, patch, show: {
        retaining: keep, valuesNotKept: unused, permanentlyDeletingAfterVerification: cards.slice(1),
        exactRetainedContact: { id: keep.id, uid: keep.uid, ...merged },
      } };
    },
    async (binding, plan, signal) => {
      const [keep, ...sources] = plan.cards;
      let state = plan.state, recovered = false;
      const deleted = [];
      if (Object.keys(plan.patch).length) {
        try {
          const result = await set(binding, "ContactCard", state, "update", keep.id, plan.patch, async () => {
            const checked = await get(binding, "ContactCard", [keep.id]);
            return { ok: equal(fields(checked.list[0]), plan.merged) && checked.list[0]?.uid === keep.uid,
              state: checked.state, observed: checked.list[0] };
          });
          state = result.state;
          recovered ||= result.recovered;
        } catch (error) {
          errorAfter("No duplicate contacts were deleted.", error);
        }
      }
      for (const [index, source] of sources.entries()) {
        try {
          const current = await get(binding, "ContactCard", [keep.id, ...sources.slice(index).map(s => s.id)]);
          const retained = one(current.list, keep.id, "merged contact");
          requireThat(current.state === state && retained.uid === keep.uid && equal(fields(retained), plan.merged) &&
            sources.slice(index).every(s => equal(current.list.find(row => row.id === s.id), s)),
          "A contact changed. No further contacts were deleted.");
          signal?.throwIfAborted();
          const result = await set(binding, "ContactCard", current.state, "destroy", source.id, null, async () => {
            const after = await get(binding, "ContactCard", [source.id, keep.id]);
            const merged = after.list.find(row => row.id === keep.id);
            return { ok: !after.list.some(row => row.id === source.id) && merged?.uid === keep.uid &&
              equal(fields(merged), plan.merged), state: after.state, observed: after.list.map(x => x.id) };
          });
          deleted.push(source.id);
          state = result.state;
          recovered ||= result.recovered;
        } catch (error) {
          errorAfter(`Merged contact ${JSON.stringify(keep.id)} was verified. Confirmed deleted: ${JSON.stringify(deleted)}. Stopped at ${JSON.stringify(source.id)}; remaining sources were not attempted.`, error);
        }
      }
      return report(`Merged and verified contact ${JSON.stringify(keep.id)}; deleted ${JSON.stringify(deleted)}.`, recovered);
    }),
  action("import_vcard", "Import the shown vCards from a mail attachment into the selected JMAP address book.", "confirm", "contacts",
    { bookId, ...messageRef, ...attachmentRef },
    ["bookId"],
    async (binding, args, nonce) => {
      requireThat(binding.canParse, "This JMAP account does not advertise vCard parsing.");
      const book = await addressBook(binding, args.bookId);
      const mail = await bind(binding.server, "mail");
      requireThat(mail.id == binding.id && mail.identity == binding.identity, "The mail and contact accounts differ.");
      const emailId = await emailIdOf(binding, args);
      const message = one((await get(mail, "Email", [emailId], {
        properties: ["id", "blobId", "subject", "from", "attachments"],
      })).list, emailId, "message");
      const attachment = attachmentOf(message, args);
      requireThat((/^text\/(x-)?vcard(?:$|;)/i.test(attachment.type ?? "") || /\.vcf$/i.test(attachment.name ?? "")),
      "Select a vCard attachment.");
      const text = await textBlob(mail, attachment.blobId, 110000);
      const count = [...text.matchAll(/^BEGIN:VCARD\s*$/gim)].length;
      requireThat(count > 0 && count <= 20 && count === [...text.matchAll(/^END:VCARD\s*$/gim)].length,
        "Select a vCard attachment with 1 to 20 complete vCards.");
      const parsed = await call(binding, "ContactCard/parse", { blobIds: [attachment.blobId] });
      const payload = parsed.parsed?.[attachment.blobId];
      const cards = Array.isArray(payload) ? payload : payload ? [payload] : [];
      requireThat(!parsed.notParsable?.length && !parsed.notFound?.length && cards.length === count &&
        cards.every(c => c["@type"] == "Card" && !Object.keys(c.cryptoKeys ?? {}).length),
      "The server did not parse every vCard as a contact without encryption keys.");
      // The server makes up a uid for a vCard without one, a new one each time.
      const ownUids = [...text.matchAll(/^UID[;:]/gim)].length === count && new Set(cards.map(c => c.uid)).size === count;
      const converted = cards.map(parsedFields);
      const entries = converted.map(({ card }, i) => ({ ...card, uid: ownUids ? cards[i].uid : `tb-import-${nonce}-${i + 1}`, addressBookIds: { [book.id]: true } }));
      const notImported = [...new Set(converted.flatMap(x => x.lost))];
      const { state, list: known } = await scan(binding, "ContactCard");
      const existing = known.find(c => entries.some(e => e.uid === c.uid));
      requireThat(!existing, `This vCard is already in the address books as ${JSON.stringify(existing?.name?.full ?? existing?.id)}. Nothing was imported.`);
      return { state, entries, book, show: { book, message: { id: message.id, blobId: message.blobId, from: message.from, subject: message.subject },
        attachment, vCardPropertiesNotImported: notImported, exactAttachmentText: text, contactsToCreate: entries } };
    },
    async (binding, plan, signal) => {
      let state = plan.state, recovered = false;
      const added = [];
      for (const [index, entry] of plan.entries.entries()) {
        try {
          requireThat(equal(plan.book, await addressBook(binding, plan.book.id)), "The destination address book changed.");
          signal?.throwIfAborted();
          const answer = await set(binding, "ContactCard", state, "create", "contact", entry, async reply => {
            const id = reply?.created?.contact?.id;
            const current = id ? await get(binding, "ContactCard", [id]) : await scan(binding, "ContactCard", { uid: entry.uid });
            const observed = current.list.filter(row => row.uid === entry.uid);
            return { ok: observed.length == 1 && matched(observed[0], entry), state: current.state, id: observed[0]?.id,
              observed: observed.map(row => row.id) };
          });
          state = answer.state;
          added.push(answer.id);
          recovered ||= answer.recovered;
        } catch (error) {
          errorAfter(`Verified imported ids: ${JSON.stringify(added)}. Stopped at card ${index + 1} of ${plan.entries.length}; subsequent cards were not attempted.`, error);
        }
      }
      return report(`Imported and verified ${added.length} contacts: ${JSON.stringify(added)}.`, recovered);
    }),
];
