/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { asData } from "./mail.js";

export const str = description => ({ type: "string", description });
export const bool = { type: "boolean" };
export const integer = { type: "integer" };
export const object = { type: "object" };
export const strings = { type: "array", items: { type: "string" } };
export const choice = (...values) => ({ type: "string", enum: values });
const account = str("JMAP account name, email or server key from jmap_accounts. Required when several exist.");

export function requireThat(ok, message) {
  if (!ok) throw new Error(message);
}
export function requiredText(value, label, max = 100000) {
  requireThat(typeof value == "string" && value.trim() && value.length <= max, `Give a valid ${label} (at most ${max} characters).`);
  return value;
}
export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value == "object") {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  }
  return value;
}
export const equal = (a, b) => JSON.stringify(canonical(a)) == JSON.stringify(canonical(b));
export const escapePath = key => key.replaceAll("~", "~0").replaceAll("/", "~1");
// Approval details are literal text, including any URL or markup. Make
// invisible directional controls visible so names cannot disguise a target.
export const details = value => JSON.stringify(value, null, 2).replace(
  /[\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g,
  char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0")
);

export const api = () => messenger.aiJmap;
export const label = a => details({ name: a.name, login: a.username, account: a.accountName, id: a.id });
export async function bind(account, feature) {
  requireThat(api()?.featureAccount, "This Thunderbird build does not support this JMAP tool.");
  return api().featureAccount(account || "", feature);
}

const noWrite = new Set([
  "unknownMethod", "invalidArguments", "invalidResultReference", "forbidden",
  "accountNotFound", "accountNotSupportedByMethod", "accountReadOnly",
  "requestTooLarge", "stateMismatch", "serverUnavailable",
]);
class Refused extends Error {
  constructor(message, type) {
    super(message);
    this.type = type;
  }
}
export async function call(binding, method, args) {
  const response = await api().featureCall(binding, method, args);
  if (response?.error) {
    const type = response.error.type;
    const message = type == "stateMismatch"
      ? "The target changed on the server. This step was not done."
      : `The server reported ${JSON.stringify(type)}.`;
    throw noWrite.has(type) ? new Refused(message, type) : new Error(message);
  }
  requireThat(response?.value && typeof response.value == "object", "Malformed JMAP response.");
  return response.value;
}

export async function get(binding, type, ids = null, args = {}) {
  const reply = await call(binding, type + "/get", { ...args, ids });
  requireThat(Array.isArray(reply.list) && typeof reply.state == "string" && reply.state,
    `The server did not provide a usable ${type} list and state.`);
  return { state: reply.state, list: reply.list };
}
// Bounded, consistent enumeration. Refuse a destructive action instead of
// silently working on only the first page or on a mix of two versions.
export async function scan(binding, type, filter, max = 5000) {
  const { state } = await get(binding, type, []);
  const ids = [];
  const seen = new Set();
  let queryState;
  for (;;) {
    const result = await call(binding, type + "/query", { position: ids.length, limit: 200, ...(filter ? { filter } : {}) });
    requireThat(Array.isArray(result.ids) && result.position == ids.length &&
      typeof result.queryState == "string" && (!queryState || result.queryState === queryState),
    `The ${type} query changed while reading.`);
    queryState = result.queryState;
    if (!result.ids.length) break;
    for (const id of result.ids) {
      requireThat(typeof id == "string" && !seen.has(id), `The ${type} query returned duplicate or invalid ids.`);
      seen.add(id);
      ids.push(id);
    }
    requireThat(ids.length <= max, `More than ${max} ${type} results. Narrow the request or use Thunderbird directly.`);
  }
  const list = [];
  for (let i = 0; i < ids.length; i += 200) {
    const batch = ids.slice(i, i + 200);
    const rows = await get(binding, type, batch);
    requireThat(rows.state === state && rows.list.length === batch.length,
      `The ${type} list changed while reading.`);
    list.push(...batch.map(id => one(rows.list, id, type)));
  }
  requireThat((await get(binding, type, [])).state === state, `The ${type} list changed while reading.`);
  return { state, list };
}

export function one(list, id, label) {
  const matches = list.filter(row => row.id === id);
  requireThat(matches.length == 1, `No unique ${label} matches that id.`);
  return matches[0];
}
export function textBlob(binding, blobId, limit = 120000) {
  return api().featureBlob(binding, "download", { blobId, limit });
}
export async function upload(binding, text, type) {
  const result = await api().featureBlob(binding, "upload", { text, type });
  requireThat(typeof result?.blobId == "string" && result.blobId,
    "No staged blob was confirmed. Nothing further was done; don't repeat automatically.");
  return result.blobId;
}

/**
 * Runs a write that does not depend on other objects of its type. Unrelated
 * changes, such as new mail, move the account's state: the server then refuses
 * without doing anything, so reading the state again and repeating is safe.
 */
export async function fresh(binding, type, write) {
  for (let left = 3; ; left--) {
    const { state } = await get(binding, type, []);
    try {
      return await write(state);
    } catch (error) {
      if (error.type != "stateMismatch" || left <= 1) throw error;
    }
  }
}

/** A UTC time as the user reads it, with the name of the time zone. */
export const localTime = value => value
  ? new Date(value).toLocaleString("en-GB", { dateStyle: "full", timeStyle: "long" }) : null;

/** The JMAP id for a Thunderbird message number, or the id that was given. */
export async function emailIdOf(binding, args) {
  if (args.messageId == null) {
    requireThat(typeof args.emailId == "string" && args.emailId, "Give the messageId of the message.");
    return args.emailId;
  }
  const found = await api().messageEmailId(args.messageId);
  requireThat(found.server === binding.server && found.emailId, "That message is not from the selected JMAP account.");
  return found.emailId;
}
export const messageRef = {
  messageId: { type: "integer", description: "Message number, as the mail tools give it." },
  emailId: str("JMAP Email id, only when there is no message number."),
};
export const attachmentRef = {
  attachment: str("Attachment name, as read_message gives it."),
  partId: str("Attachment partId from JMAP Email/get, when names are not unique."),
};
export function attachmentOf(message, args) {
  requireThat(args.partId || args.attachment, "Name the attachment.");
  const matches = (message.attachments ?? []).filter(x => args.partId ? x.partId === args.partId : x.name === args.attachment);
  requireThat(matches.length == 1 && matches[0].blobId, "No unique attachment matches.");
  return matches[0];
}

// Submit a single identifiable mutation, or the same one for a list of ids. A missing, malformed or ambiguous
// acknowledgement is followed by a fresh read, never a repeat of the write.
export async function set(binding, type, state, kind, id, value, verify, extra = {}) {
  requireThat(typeof state == "string" && state, "The server provided no version. Nothing was done.");
  let result, acknowledged = false;
  const ids = [].concat(id);
  try {
    const importing = type == "Email/import" && kind == "create";
    result = await call(binding, importing ? type : type + "/set", {
      ...extra, ifInState: state,
      [importing ? "emails" : kind]: kind == "destroy" ? ids : Object.fromEntries(ids.map(x => [x, value])),
    });
    // In a group some may have succeeded: the read-back below tells.
    const rejected = ids.length == 1 &&
      result[{ create: "notCreated", update: "notUpdated", destroy: "notDestroyed" }[kind]]?.[ids[0]];
    if (rejected && !["serverFail", "serverPartialFail"].includes(rejected.type)) {
      throw new Refused(`The server refused this step: ${JSON.stringify(rejected.type)}.`, rejected.type);
    }
    acknowledged = ids.every(x => kind == "create" ? !!result.created?.[x]?.id
      : kind == "update" ? Object.hasOwn(result.updated ?? {}, x)
      : result.destroyed?.includes(x));
  } catch (error) {
    if (error instanceof Refused) throw error;
  }
  let check;
  try {
    check = await verify(result);
  } catch {
    throw new Error(`${acknowledged ? "The server acknowledged the write" : "The write was not confirmed"}, but read-back failed. Do not repeat; check in Thunderbird.`);
  }
  if (!check?.ok) {
    const observed = check?.observed === undefined ? "" : ` Observed: ${asData(details(check.observed))}.`;
    throw new Error(`${acknowledged ? "The server acknowledged the write" : "The write was not confirmed"}; read-back does not match.${observed} Do not repeat; check in Thunderbird.`);
  }
  return { ...check, recovered: !acknowledged };
}

export const matched = (row, patch) => !!row && Object.entries(patch).every(([k, v]) => equal(row[k] ?? null, v));
export const report = (message, recovered) => ({ content: message + (recovered ? " The answer was lost or incomplete; verified by reading the server back. No write was repeated." : "") });
export function data(value) {
  const raw = details(value);
  return report(asData(raw.length <= 60000 ? raw : raw.slice(0, 60000) + "\n… (result truncated)"));
}

function parameters(properties, required) {
  return { type: "object", properties: { account, ...properties }, required };
}
export function read(name, description, feature, properties, required, lookup) {
  return {
    name, description, risk: "read", parameters: parameters(properties, required),
    async run(a) {
      try {
        return data(await lookup(await bind(a.account, feature), a));
      } catch (error) {
        return { content: error.message, isError: true };
      }
    },
  };
}
export function action(name, description, risk, feature, properties, required, plan, execute) {
  return {
    name, description, risk, timeout: 120000, parameters: parameters(properties, required),
    async prepare(a, ctx) {
      const binding = await bind(a.account, feature);
      const nonce = crypto.randomUUID();
      const approved = await plan(binding, a, nonce, ctx);
      requireThat(details(approved.show).length <= 240000,
        "The approval would be too large to show in full. Narrow the request.");
      a.$review = { binding, nonce, approved };
    },
    describe: a => [description, a.$review.approved.summary, "Account: " + label(a.$review.binding)].filter(Boolean).join(" "),
    // Asks in Automatic mode too when the plan says so.
    mustAsk: a => !!a.$review.approved.mustAsk,
    details: a => details(a.$review.approved.show),
    async run(a, ctx) {
      const controller = new AbortController();
      const stop = () => controller.abort(new Error("Stopped; no further writes will be attempted."));
      const deadline = setTimeout(stop, 90000);
      ctx.signal?.addEventListener("abort", stop, { once: true });
      if (ctx.signal?.aborted) stop();
      try {
        const { binding, nonce, approved } = a.$review;
        const recheck = async () => {
          const actual = await bind(binding.server, feature);
          requireThat(equal(actual, binding), "The selected account or its capabilities changed.");
          return plan(binding, a, nonce, ctx);
        };
        let current;
        try {
          current = await recheck();
        } catch (error) {
          throw new Error(`Nothing was done: could not recheck the approved target. ${error.message}`);
        }
        requireThat(equal(current, approved), "Nothing was done: the target changed after the approval was shown.");
        controller.signal.throwIfAborted();
        return await execute(binding, approved, controller.signal, recheck);
      } catch (error) {
        return { content: asData(error.message), isError: true };
      } finally {
        clearTimeout(deadline);
        ctx.signal?.removeEventListener("abort", stop);
      }
    },
  };
}
