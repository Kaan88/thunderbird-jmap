/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Direct JMAP access for the AI assistant: lists the JMAP accounts of the
// thunderbird-jmap build and runs JMAP method calls on their shared session
// (the same connection Thunderbird itself uses, so no extra login).

/* global ExtensionAPI */
"use strict";

var { ExtensionCommon } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionCommon.sys.mjs"
);
var { ExtensionUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionUtils.sys.mjs"
);
var { ExtensionError } = ExtensionUtils;
// Experiment scripts run in a sandbox that has only a few globals.
Cu.importGlobalProperties(["AbortController"]);
var { MailServices } = ChromeUtils.importESModule(
  "resource:///modules/MailServices.sys.mjs"
);

function registry() {
  try {
    return ChromeUtils.importESModule(
      "resource:///modules/jmap/JmapAccountRegistry.sys.mjs"
    ).JmapAccountRegistry;
  } catch (e) {
    throw new ExtensionError("This Thunderbird has no JMAP support.");
  }
}

function accountKeyFor(server) {
  try {
    return MailServices.accounts.findAccountForServer(server)?.key ?? null;
  } catch (e) {
    return null;
  }
}

function emailsFor(server) {
  try {
    const account = MailServices.accounts.findAccountForServer(server);
    return account ? account.identities.map(i => i.email).filter(Boolean) : [];
  } catch (e) {
    return [];
  }
}

function findServer(spec) {
  const servers = registry().servers;
  if (!servers.length) {
    throw new ExtensionError("There is no JMAP account in Thunderbird.");
  }
  if (!spec) {
    if (servers.length != 1) {
      throw new ExtensionError("Name one JMAP account (see jmap_accounts).");
    }
    return servers[0];
  }
  const s = String(spec).toLowerCase();
  const byKey = servers.find(
    server =>
      server.key.toLowerCase() == s || accountKeyFor(server)?.toLowerCase() == s
  );
  if (byKey) {
    return byKey;
  }
  const found = servers.filter(
    server =>
      server.prettyName.toLowerCase() == s ||
      server.username.toLowerCase() == s ||
      emailsFor(server).some(e => e.toLowerCase() == s)
  );
  if (!found.length) {
    throw new ExtensionError(`No JMAP account matches "${spec}".`);
  }
  if (found.length > 1) {
    throw new ExtensionError(
      `Several JMAP accounts match "${spec}". Give the server key of one: ${found
        .map(server => `${server.key} (${server.prettyName})`)
        .join(", ")}.`
    );
  }
  return found[0];
}

/** Which service and login a session is for, as Thunderbird itself tells them apart. */
function identityOf(reg, client) {
  return reg.sessionOf
    ? reg.sessionOf(client)
    : `${client.apiUrl} ${client.session?.username ?? ""}`;
}

/**
 * The session for a change. With `expect` (from resolveAccount) it must still
 * be the service and login the user was shown: the same server key can lead
 * somewhere else after the account was edited or replaced.
 */
async function clientFor(account, expect) {
  const reg = registry();
  const server = findServer(account);
  const client = await reg.getClient(server);
  if (expect && identityOf(reg, client) != expect) {
    throw new ExtensionError(
      "Nothing was done: this JMAP account is no longer the one that was approved."
    );
  }
  return { server, client };
}

// Errors from chrome code reach the extension only as ExtensionError; anything
// else turns into "An unexpected error occurred".
function wrap(fn) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (e) {
      if (e instanceof ExtensionError) {
        throw e;
      }
      console.error("AI assistant JMAP:", e);
      let msg = String(e?.message || e);
      if (e?.status == 401 || /401|unauthori[sz]ed|authenticat/i.test(msg)) {
        msg += " (The account isn't logged in: open it in Thunderbird once and enter the password, then try again.)";
      }
      throw new ExtensionError(msg);
    }
  };
}

// Results cross into the extension as plain JSON.
const plain = v => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

const STALWART = "urn:stalwart:jmap";
const capability = name => `urn:ietf:params:jmap:${name}`;
const rawMethods = new Set([
  "Core/echo", "Quota/get", "Identity/get", "VacationResponse/get",
  "SieveScript/get", "EmailSubmission/get", "EmailSubmission/query",
  ...["Email", "Mailbox", "Thread", "FileNode", "ContactCard", "AddressBook",
    "Calendar", "CalendarEvent"].flatMap(type =>
    ["get", "query", "changes", "queryChanges"].map(verb => `${type}/${verb}`)),
]);
const rawCaps = new Set(["core", "mail", "submission", "quota", "vacationresponse",
  "sieve", "calendars", "contacts", "filenode"].map(capability));

function validateRaw(calls, using) {
  if (!Array.isArray(calls) || !calls.length || !Array.isArray(using) ||
      !using.every(x => rawCaps.has(x)) ||
      !calls.every(c => rawMethods.has(c?.name) &&
        !Object.keys(c.args ?? {}).some(k => k.startsWith("#")))) {
    throw new ExtensionError("Raw JMAP only allows selected read methods and capabilities. Use a named assistant tool for changes.");
  }
}

async function withDeadline(fn) {
  // AbortSignal.timeout() requires a Window. Experiment code runs in chrome.
  const { setTimeout, clearTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function personalAccount(client, id) {
  const account = Object.hasOwn(client.session?.accounts ?? {}, id) && client.session.accounts[id];
  if (!account?.isPersonal || account.isReadOnly) {
    throw new ExtensionError("This tool needs a writable personal account on the selected JMAP login.");
  }
  return account;
}

const features = new Map([
  ["mail", ["Email/get", "Email/query", "Email/set", "Email/import", "Mailbox/get"]],
  ["submission", ["EmailSubmission/get", "EmailSubmission/query", "EmailSubmission/set", "Identity/get"]],
  ["calendars", ["CalendarEvent/get", "CalendarEvent/set"]],
  ["contacts", ["AddressBook/get", "ContactCard/get", "ContactCard/query", "ContactCard/parse", "ContactCard/set"]],
  ["filenode", ["FileNode/get", "FileNode/query", "FileNode/set"]],
  ["sieve", ["SieveScript/get", "SieveScript/validate", "SieveScript/set"]],
  ["vacationresponse", ["VacationResponse/get", "VacationResponse/set"]],
  ["masked", []],
]);
const featureCap = name => capability(name == "masked" ? "mail" : name);

function moduleFor(uri, name, feature) {
  try {
    return ChromeUtils.importESModule(`resource:///modules/${uri}.sys.mjs`)[name];
  } catch {
    throw new ExtensionError(`This Thunderbird build does not support ${feature}.`);
  }
}
const filters = () => moduleFor("jmap/JmapFilters", "JmapFilters", "JMAP filter rules");
const files = () => moduleFor("jmapfiles/JmapFiles", "JmapFileService", "JMAP Files");
const personal = () => moduleFor("jmapserver/JmapPersonal", "JmapPersonal", "masked addresses");

async function featureSession(binding) {
  const { server, client } = await clientFor(binding.server, binding.identity);
  const cap = featureCap(binding.feature);
  personalAccount(client, binding.id);
  if (!features.has(binding.feature) || !client.supports(cap) ||
      !client.supportsAccount(cap, binding.id) || client.getAccountId(cap) !== binding.id ||
      (binding.feature == "masked" && !client.supportsAccount(STALWART, binding.id))) {
    throw new ExtensionError("The selected JMAP account or its capabilities changed. Nothing further was done.");
  }
  return { server, client, cap };
}

this.aiJmap = class extends ExtensionCommon.ExtensionAPI {
  getAPI() {
    const { extension } = this;
    return {
      aiJmap: {
        listAccounts: wrap(async () => {
          const reg = registry();
          const out = [];
          for (const server of reg.servers) {
            const entry = {
              server: server.key,
              accountId: accountKeyFor(server),
              name: server.prettyName,
              username: server.username,
              emails: emailsFor(server),
            };
            try {
              const client = await reg.getClient(server);
              const session = client.session || {};
              entry.capabilities = Object.keys(session.capabilities || {});
              entry.primaryAccounts = session.primaryAccounts || {};
              entry.jmapAccounts = Object.entries(session.accounts || {}).map(
                ([id, a]) => ({
                  id,
                  name: a.name,
                  isPersonal: a.isPersonal,
                  isReadOnly: a.isReadOnly,
                  capabilities: Object.keys(a.accountCapabilities || {}),
                })
              );
              const core = session.capabilities?.["urn:ietf:params:jmap:core"];
              if (core) {
                entry.limits = {
                  maxCallsInRequest: core.maxCallsInRequest,
                  maxObjectsInGet: core.maxObjectsInGet,
                  maxObjectsInSet: core.maxObjectsInSet,
                };
              }
            } catch (e) {
              entry.error = String(e?.message || e);
            }
            out.push(entry);
          }
          return out;
        }),

        resolveAccount: wrap(async (account, accountId) => {
          const reg = registry();
          const server = findServer(account);
          const client = await reg.getClient(server);
          const result = {
            server: server.key,
            name: server.prettyName,
            username: client.session?.username || server.username,
            identity: identityOf(reg, client),
          };
          if (accountId != null) {
            // One login can reach several JMAP accounts, such as shared ones.
            // Say which one an upload goes to.
            const jmapAccountId = accountId || client.getAccountId();
            const jmapAccount = client.session?.accounts?.[jmapAccountId];
            if (!jmapAccount) {
              throw new ExtensionError(
                `"${jmapAccountId}" is not a JMAP account id of this login. See jmap_accounts.`
              );
            }
            result.jmapAccountId = jmapAccountId;
            result.jmapAccountName = jmapAccount.name || "";
          }
          return result;
        }),

        // The JMAP id of a message the mail tools know by its number.
        messageEmailId: wrap(async messageId => {
          const hdr = extension.messageManager.get(messageId);
          if (hdr?.folder?.server?.type != "jmap") {
            throw new ExtensionError("That message is not in a JMAP account.");
          }
          return { server: hdr.folder.server.key, emailId: hdr.getStringProperty("jmapId") };
        }),

        validateRaw: wrap(async (calls, using) => validateRaw(calls, using)),

        // These internal endpoints are called only by the named tools, not by the
        // model or the MCP bridge. Each request is pinned to the prepared login.
        featureAccount: wrap(async (account, feature) => {
          if (!features.has(feature)) throw new ExtensionError("Unknown JMAP feature.");
          const { server, client } = await clientFor(account);
          const cap = featureCap(feature);
          if (!client.supports(cap)) throw new ExtensionError(`This account does not support JMAP ${feature}.`);
          const id = client.getAccountId(cap);
          const entry = personalAccount(client, id);
          const stalwart = client.supportsAccount(STALWART, id);
          if (feature == "masked") {
            if (!stalwart) throw new ExtensionError("Masked addresses require Stalwart.");
            personal();
          }
          if (feature == "sieve") filters();
          if (feature == "filenode") files();
          return plain({
            server: server.key, account: accountKeyFor(server), name: server.prettyName,
            username: client.session?.username || server.username,
            identity: identityOf(registry(), client), feature, id, accountName: entry.name,
            stalwart, options: entry.accountCapabilities[cap],
            serverOptions: client.getCapability(cap),
            canParse: client.supports(capability("contacts:parse")),
          });
        }),

        featureCall: wrap(async (binding, method, args) => {
          const { client, cap } = await featureSession(binding);
          if (!features.get(binding.feature).includes(method)) {
            throw new ExtensionError("Unsupported internal JMAP method.");
          }
          const using = method == "ContactCard/parse" ? [cap, capability("contacts:parse")] : [cap];
          if (method == "EmailSubmission/set") using.push(capability("mail"));
          const { responses } = await withDeadline(signal => client.request(
            [{ name: method, args: { ...args, accountId: binding.id }, callId: "feature" }],
            { using, allowErrors: true, signal }
          ));
          if (responses.length != 1 || responses[0].callId != "feature") {
            throw new ExtensionError("Malformed JMAP answer.");
          }
          const { method: reply, args: value } = responses[0];
          if (reply == "error") return { error: value };
          if (reply != method || value?.accountId !== binding.id) {
            throw new ExtensionError("The JMAP answer did not identify the requested account and method.");
          }
          return plain({ value });
        }),

        featureBlob: wrap(async (binding, operation, value) => {
          const { client } = await featureSession(binding);
          if (operation == "upload" && ["sieve", "filenode", "mail"].includes(binding.feature)) {
            return plain(await withDeadline(signal => client.upload(value.text, value.type, { accountId: binding.id, signal })));
          }
          if (operation == "digest" && ["filenode", "mail"].includes(binding.feature)) {
            const { blob } = await withDeadline(signal => client.download(value.blobId, { accountId: binding.id, signal }));
            if (blob.size > 25 * 1024 * 1024) throw new ExtensionError("This attachment is too large to verify.");
            const bytes = new Uint8Array(await blob.arrayBuffer());
            const hasher = Cc["@mozilla.org/security/hash;1"].createInstance(Ci.nsICryptoHash);
            hasher.init(Ci.nsICryptoHash.SHA256);
            hasher.update(bytes, bytes.length);
            const sha256 = Array.from(hasher.finish(false), b => b.charCodeAt(0).toString(16).padStart(2, "0")).join("");
            return { size: blob.size, sha256 };
          }
          if (operation == "download" && ["sieve", "filenode", "mail"].includes(binding.feature)) {
            const { blob } = await withDeadline(signal => client.download(value.blobId, { accountId: binding.id, signal }));
            if (blob.size > value.limit) throw new ExtensionError("The content is too large for the assistant.");
            return blob.text();
          }
          throw new ExtensionError("Unsupported internal blob operation.");
        }),

        filterModel: wrap(async (text, edit, extensions, stalwart) => {
          const api = filters();
          if (edit == null) return plain({ model: api.open(text), includesManaged: api.includesManaged(text) });
          return plain({ text: api.generate(edit, extensions, stalwart) });
        }),

        fileName: wrap(async (binding, name) => {
          const { client } = await featureSession(binding);
          // Reuse the Files service's account-specific naming limits. The
          // service's convenience mutations do not expose ifInState.
          const service = new (files())(client, { accountId: binding.id });
          service.validateName(name);
        }),

        masked: wrap(async (binding, kind, id, data) => {
          const { client, server } = await featureSession(binding);
          const api = new (personal())(server, client);
          if (kind == "list") return plain(await api.addresses());
          if (kind == "create") return plain(await api.saveAddress({ description: data.description, prefix: data.prefix }));
          if (kind == "update" && Object.hasOwn(data, "description")) {
            return plain(await api.saveAddress({ id, description: data.description }));
          }
          if (kind == "update" || kind == "destroy") {
            return plain(await api.change("MaskedEmail", kind, id, kind == "update" ? { enable: data.enable } : null));
          }
          throw new ExtensionError("Unsupported masked address action.");
        }),

        request: wrap(async (account, calls, using, expect) => {
          validateRaw(calls, using || []);
          const { server, client } = await clientFor(account, expect);
          const result = await client.request(
            calls.map(c => {
              const args = { ...c.args };
              if (c.name == "ContactCard/get") {
                const publicFields = ["id", "uid", "name", "nicknames", "emails", "phones", "addresses",
                  "organizations", "titles", "notes", "addressBookIds"];
                if (args.properties != null && (!Array.isArray(args.properties) ||
                    !args.properties.every(p => publicFields.includes(p)))) {
                  throw new ExtensionError("Raw JMAP reads only selected ContactCard properties.");
                }
                args.properties ??= publicFields;
              }
              if (c.name != "Core/echo") {
                const primary = client.getAccountId();
                if (args.accountId != null && args.accountId !== primary) {
                  throw new ExtensionError("Raw JMAP only reads the selected login's primary mail account.");
                }
                personalAccount(client, primary);
                args.accountId = primary;
              }
              return { name: c.name, args, callId: c.callId || undefined };
            }),
            { using: using || [], allowErrors: true }
          );
          return plain({
            server: server.key,
            responses: result.responses,
            createdIds: result.createdIds,
          });
        }),

        downloadText: wrap(async (account, blobId, options) => {
          const reg = registry();
          const client = await reg.getClient(findServer(account));
          const { blob, contentType } = await client.download(blobId, {
            accountId: options?.accountId || undefined,
            type: options?.type || undefined,
            name: options?.name || undefined,
          });
          const max = options?.maxChars || 60000;
          const text = await blob.text();
          return {
            contentType,
            size: blob.size,
            text: text.slice(0, max),
            truncated: text.length > max,
          };
        }),

        uploadText: wrap(async (account, text, type, accountId, expect) => {
          const { client } = await clientFor(account, expect);
          personalAccount(client, accountId || client.getAccountId());
          return plain(
            await client.upload(text, type || "text/plain", {
              accountId: accountId || undefined,
            })
          );
        }),
      },
    };
  }
};
