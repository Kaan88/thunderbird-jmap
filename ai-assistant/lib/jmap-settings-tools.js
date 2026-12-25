/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  action, api, bind, bool, call, equal, get, integer, localTime, matched, object, one,
  read, report, requiredText, requireThat, set, str, textBlob, upload,
} from "./jmap-action.js";

const scriptParameter = str("Sieve script id from list_filters. Defaults to the active rules script.");
const ruleId = str("Stable rule id from list_filters.");
async function scriptText(binding, script) {
  return script ? textBlob(binding, script.blobId) : "";
}
async function inspectScript(binding, script) {
  const text = await scriptText(binding, script);
  return { text, ...(await api().filterModel(text, null, [], false)) };
}
async function listFilters(binding) {
  const { list } = await get(binding, "SieveScript");
  const results = [];
  for (const script of list) {
    if (script.name == "managed") {
      results.push({ ...script, message: "Server-managed; not editable." });
      continue;
    }
    try {
      const { text, model, includesManaged } = await inspectScript(binding, script);
      results.push({ ...script, includesManaged, ...(model
        ? { rules: model.meta.rules }
        : { message: "Written by hand, so it cannot be edited here.", sieve: text.slice(0, 20000) }) });
    } catch {
      results.push({ ...script, message: "Script could not be opened; left alone." });
    }
  }
  return results;
}

const defaultScript = "Thunderbird Rules";
function ruleChange(kind, ruleFields, required, description) {
  return action(kind + "_filter_rule", description, "confirm", "sieve",
    { scriptId: scriptParameter, ...ruleFields }, required,
    async (binding, args, nonce) => {
      const { list, state } = await get(binding, "SieveScript");
      const active = list.find(s => s.isActive);
      const script = args.scriptId ? one(list, args.scriptId, "Sieve script")
        : active?.name == "managed" ? null : active;
      requireThat(script?.name != "managed", "The server-managed script is not editable.");
      requireThat(script || (kind == "add" && !list.some(s => s.name == defaultScript)),
        "Select an editable script by id; an existing script will not be overwritten.");
      const { text, model } = await inspectScript(binding, script);
      requireThat(model, "The script cannot be opened as visual rules. It was left alone.");
      const rules = model.meta.rules;
      let previous, next;
      if (kind == "add") {
        next = { ...await withFolders(binding, args.rule), id: "bw-" + nonce };
        validateRule(next);
        rules.push(next);
      } else {
        const i = rules.findIndex(rule => rule.id === args.id);
        requireThat(i >= 0, "No rule matches that id.");
        previous = rules[i];
        if (kind == "remove") {
          rules.splice(i, 1);
        } else if (kind == "move") {
          requireThat(Number.isInteger(args.position) && args.position >= 1 && args.position <= rules.length,
            "Give a 1-based position within the script.");
          rules.splice(i, 1);
          rules.splice(args.position - 1, 0, previous);
          next = previous;
        } else {
          if (kind == "enable") requireThat(typeof args.enabled == "boolean", "Give enabled as true or false.");
          next = { ...previous, ...(kind == "edit" ? await withFolders(binding, args.rule) : { enabled: args.enabled }), id: previous.id };
          validateRule(next);
          rules[i] = next;
        }
      }
      const extensions = binding.options?.sieveExtensions ?? binding.serverOptions?.sieveExtensions ?? [];
      const output = (await api().filterModel("", model, extensions, binding.stalwart)).text;
      const generated = await api().filterModel(output, null, [], false);
      requireThat(generated.model && (!binding.stalwart || generated.includesManaged),
        "Cannot produce rules that keep Stalwart's managed script. Nothing was done.");
      const name = script?.name ?? defaultScript;
      return { state, script, active, output, name, show: {
        script: name, scriptId: script?.id ?? null, activeAfterSave: !script || !!script.isActive,
        beforeRule: previous, afterRule: next, position: args.position,
        previousSieve: text, exactSieveToSave: output,
      } };
    },
    async (binding, plan, signal) => {
      let blobId;
      try {
        blobId = await upload(binding, plan.output, "application/sieve");
        const validation = await call(binding, "SieveScript/validate", { blobId });
        requireThat(!validation.error, "The server rejected Sieve validation.");
      } catch (error) {
        throw new Error(`No rule was saved. ${error.message} Only a temporary validation blob may exist.`);
      }
      signal?.throwIfAborted();
      const id = plan.script?.id ?? "rules";
      const result = await set(binding, "SieveScript", plan.state, plan.script ? "update" : "create",
        id, { name: plan.name, blobId }, async () => {
          const { list } = await get(binding, "SieveScript");
          const saved = list.find(s => s.name == plan.name && (!plan.script || s.id == id));
          const ok = saved && saved.isActive == (!plan.script || !!plan.script.isActive) &&
            sameText(await scriptText(binding, saved), plan.output);
          return { ok, observed: saved ?? null };
        }, plan.script ? {} : { onSuccessActivateScript: "#rules" });
      return report("Saved and verified the approved rules.", result.recovered);
    });
}

const sameText = (a, b) => a.replace(/\r\n/g, "\n").trim() === b.replace(/\r\n/g, "\n").trim();

/** Finds the folders a new rule files into, so that it cannot name a wrong one. */
async function withFolders(binding, rule) {
  requireThat(rule && typeof rule == "object" && !Array.isArray(rule), "Give the rule.");
  if (!Array.isArray(rule.actions) || !rule.actions.some(a => ["move", "copy"].includes(a?.type))) {
    return rule;
  }
  const mail = await bind(binding.server, "mail");
  requireThat(mail.identity == binding.identity && mail.id == binding.id, "The mail and Sieve accounts differ.");
  const { list } = await get(mail, "Mailbox");
  const path = box => {
    const parent = box.parentId && list.find(x => x.id === box.parentId);
    return parent ? `${path(parent)}/${box.name}` : box.name;
  };
  return { ...rule, actions: rule.actions.map(a => {
    if (!["move", "copy"].includes(a?.type)) return a;
    const found = list.filter(box => a.mailboxId ? box.id === a.mailboxId
      : path(box).toLowerCase() === String(a.value ?? "").replace(/^\//, "").toLowerCase());
    requireThat(found.length == 1, `No folder ${JSON.stringify(a.value ?? a.mailboxId)} on the server. Give its full path, such as "Work/Projects".`);
    return { ...a, value: path(found[0]), mailboxId: found[0].id };
  }) };
}

function validateRule(rule) {
  requiredText(rule.name, "rule name", 200);
  requireThat(typeof rule.enabled == "boolean" && ["all", "any"].includes(rule.matchType) &&
    typeof rule.stopProcessing == "boolean" &&
    Array.isArray(rule.conditions) && rule.conditions.length > 0 && rule.conditions.length <= 30 &&
    Array.isArray(rule.actions) && rule.actions.length > 0 && rule.actions.length <= 30,
  "A rule needs enabled, matchType (all/any), stopProcessing, conditions and actions.");
  // An empty text would match every message.
  requireThat(rule.conditions.every(c => c?.field == "all" || c?.comparator == "has_any" ||
    [].concat(c?.value ?? "").every(v => String(v).trim())), "A condition needs a value to look for.");
}

const vacationFields = {
  isEnabled: bool, subject: str("Reply subject or null"), textBody: str("Plain-text reply or null"),
  htmlBody: str("HTML reply source (shown as text) or null"), fromDate: str("Start as a UTC ISO timestamp or null"),
  toDate: str("End as a UTC ISO timestamp or null"),
};
function normalizeDate(value) {
  if (value == null || value === "") return null;
  requireThat(typeof value == "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().replace(".000Z", "Z") == value,
  "Use a valid UTC time (YYYY-MM-DDTHH:MM:SSZ).");
  return value;
}
async function vacation(binding) {
  const { state, list } = await get(binding, "VacationResponse", ["singleton"]);
  return { state, before: one(list, "singleton", "out-of-office reply") };
}
async function vacationSieve(binding) {
  if (!binding.stalwart) return null;
  // As in the account settings, do not accidentally replace an active custom
  // script by enabling Stalwart's managed vacation script.
  const sieve = await bind(binding.server, "sieve");
  requireThat(sieve.identity == binding.identity && sieve.id == binding.id, "The vacation and Sieve accounts differ.");
  const { list } = await get(sieve, "SieveScript");
  const active = list.find(script => script.isActive && script.name != "managed");
  if (active) {
    const { includesManaged } = await inspectScript(sieve, active);
    requireThat(includesManaged, "The active Sieve script does not include Stalwart's managed script. Leave it alone and use Account Settings.");
  }
  return active ?? null;
}

export const SETTINGS_TOOLS = [
  read("list_filters", "List visual Sieve rules and flag scripts that cannot be opened.", "sieve", {}, [], listFilters),
  ruleChange("add", { rule: { ...object, description: "Rule: name, enabled, matchType (all/any), stopProcessing, conditions [{field,comparator,value}], actions [{type,value}]. Example: subject contains Reports, action mark_read. For move and copy the value is the full path of the folder, e.g. Work/Projects. Other actions include star, forward, discard and stop." } }, ["rule"], "Add a server-side filter rule."),
  ruleChange("edit", { id: ruleId, rule: { ...object, description: "Replacement fields (e.g. name, conditions or actions) of the selected rule." } }, ["id", "rule"], "Edit a server-side filter rule."),
  ruleChange("enable", { id: ruleId, enabled: bool }, ["id", "enabled"], "Switch a server-side filter rule on or off."),
  ruleChange("move", { id: ruleId, position: integer }, ["id", "position"], "Reorder a server-side filter rule."),
  ruleChange("remove", { id: ruleId }, ["id"], "Remove a server-side filter rule."),
  read("get_vacation", "Read the current out-of-office reply.", "vacationresponse", {}, [], async b => (await vacation(b)).before),
  action("set_vacation", "Change the server's out-of-office reply.", "confirm", "vacationresponse", vacationFields, [],
    async (binding, args) => {
      const { state, before } = await vacation(binding);
      const after = Object.fromEntries(Object.keys(vacationFields).map(key => [key, before[key] ?? null]));
      let changed = false;
      for (const key of Object.keys(vacationFields)) {
        if (!Object.hasOwn(args, key)) continue;
        const value = args[key];
        if (key == "isEnabled") requireThat(typeof value == "boolean", "Give isEnabled as true or false.");
        else requireThat(value == null || typeof value == "string" && value.length <= 50000, `Invalid ${key}.`);
        const normalized = key.endsWith("Date") ? normalizeDate(value) : value === "" ? null : value;
        changed ||= !equal(after[key], normalized);
        after[key] = normalized;
      }
      requireThat(changed, "No out-of-office change requested.");
      requireThat(!after.fromDate || !after.toDate || Date.parse(after.fromDate) < Date.parse(after.toDate),
        "The end of the reply period must be after its start.");
      // Any change can make Stalwart switch to its own script, also one that
      // turns the reply off.
      const active = await vacationSieve(binding);
      const period = after.fromDate || after.toDate;
      return { state, active, after,
        summary: period ? `From ${localTime(after.fromDate) ?? "now"} to ${localTime(after.toDate) ?? "whenever it is switched off"}.` : undefined,
        show: { before, after } };
    },
    async (binding, plan) => {
      const result = await set(binding, "VacationResponse", plan.state, "update", "singleton", plan.after,
        async () => {
          const observed = (await vacation(binding)).before;
          return { ok: matched(observed, plan.after), observed };
        });
      return report("Saved and verified the out-of-office reply.", result.recovered);
    }),
];
