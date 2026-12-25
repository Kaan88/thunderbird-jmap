/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  action, bind, call, equal, get, matched, one, read, report, requireThat,
  scan, set, str, strings, textBlob,
} from "./jmap-action.js";

const bookId = str("JMAP AddressBook id from jmap_request AddressBook/get.");
const cardId = str("JMAP ContactCard id from find_duplicate_contacts or jmap_request.");
const nonContent = new Set(["id", "uid", "created", "updated", "blobId", "size"]);
const mapFields = new Set(["addressBookIds", "addresses", "anniversaries", "cryptoKeys", "emails", "links",
  "media", "nicknames", "notes", "onlineServices", "organizations", "personalInfo",
  "phones", "preferredContactLanguages", "speakToAs", "titles"]);
const fields = card => Object.fromEntries(Object.entries(card ?? {}).filter(([k]) => !nonContent.has(k)));
function parsedFields(card) {
  // Stalwart includes the source VERSION in vCard conversion metadata but
  // does not store it as a ContactCard field. Refuse other unmapped data
  // before any create rather than silently dropping properties.
  const converted = fields(card);
  const legacy = converted.vCard;
  requireThat(!legacy || Object.keys(legacy).every(k => k == "properties") &&
    Array.isArray(legacy.properties) && legacy.properties.every(row =>
      Array.isArray(row) && String(row[0]).toLowerCase() === "version"),
  "This vCard has properties that the server did not convert; nothing was imported.");
  delete converted.vCard;
  return converted;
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
function mergeFields(cards) {
  const combined = new Map(Object.entries(fields(cards[0])));
  for (const source of cards.slice(1)) {
    for (const [name, value] of Object.entries(fields(source))) {
      const previous = combined.get(name);
      if (value == null || equal(previous, value)) continue;
      if (previous == null) {
        combined.set(name, value);
        continue;
      }
      requireThat(mapFields.has(name) && previous && value && !Array.isArray(previous) &&
        !Array.isArray(value) && typeof previous == "object" && typeof value == "object",
      `The duplicates disagree on ${JSON.stringify(name)}. Edit them first so the merge loses no field.`);
      const entries = new Map(Object.entries(previous));
      for (const [key, item] of Object.entries(value)) {
        if (entries.has(key) && equal(entries.get(key), item)) continue;
        // Preserve JSContact member keys. Other fields (e.g. localizations
        // and titles) may refer to them; renamed keys could lose meaning.
        requireThat(!entries.has(key), `Contacts have different values under the same ${name} key. The assistant cannot merge them without loss.`);
        entries.set(key, item);
      }
      combined.set(name, Object.fromEntries(entries));
    }
  }
  return Object.fromEntries(combined);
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
      const merged = mergeFields(cards);
      const patch = Object.fromEntries(Object.entries(merged).filter(([key, value]) => !equal(keep[key], value)));
      return { state, cards, merged, patch, show: {
        retaining: keep, permanentlyDeletingAfterVerification: cards.slice(1),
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
    { bookId, emailId: str("JMAP Email id"), partId: str("Attachment partId from JMAP Email/get") },
    ["bookId", "emailId", "partId"],
    async (binding, args, nonce) => {
      requireThat(binding.canParse, "This JMAP account does not advertise vCard parsing.");
      const book = await addressBook(binding, args.bookId);
      const mail = await bind(binding.server, "mail");
      requireThat(mail.id == binding.id && mail.identity == binding.identity, "The mail and contact accounts differ.");
      const message = one((await get(mail, "Email", [args.emailId], {
        properties: ["id", "blobId", "subject", "from", "attachments"],
      })).list, args.emailId, "message");
      const matches = (message.attachments ?? []).filter(x => x.partId === args.partId);
      const attachment = matches[0];
      requireThat(matches.length === 1 && attachment.blobId &&
        (/^text\/(x-)?vcard(?:$|;)/i.test(attachment.type ?? "") || /\.vcf$/i.test(attachment.name ?? "")),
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
      const entries = cards.map((card, i) => ({ ...parsedFields(card), uid: `tb-import-${nonce}-${i + 1}`, addressBookIds: { [book.id]: true } }));
      const { state } = await get(binding, "ContactCard", []);
      return { state, entries, book, show: { book, message: { id: message.id, blobId: message.blobId, from: message.from, subject: message.subject },
        attachment, exactAttachmentText: text, contactsToCreate: entries } };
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
