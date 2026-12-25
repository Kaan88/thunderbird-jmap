/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  action, api, bool, equal, one, read, report, requiredText, requireThat, str,
} from "./jmap-action.js";

const fields = ({ id, email, description, enable, createdAt, expiresAt }) =>
  ({ id, email, description, enable, createdAt, expiresAt });
async function addresses(binding) {
  return (await api().masked(binding, "list", "", {})).map(fields).sort((a, b) => a.id.localeCompare(b.id));
}

const id = str("Masked address id from list_masked_addresses.");
const description = str("New description.");
function edit(name, title, kind, props, required, change) {
  return action(name, title, "confirm", "masked", props, required,
    async (binding, args, nonce) => {
      const list = await addresses(binding);
      const before = kind == "create" ? null : one(list, args.id, "masked address");
      const patch = change(args, nonce);
      const after = kind == "destroy" ? null : { ...before, ...patch };
      requireThat(!equal(before, after) || kind == "destroy", "No change requested.");
      return { id: before?.id ?? "", before, after, patch, show: { before, after } };
    },
    async (binding, plan) => {
      // The Stalwart 1.3.2 personal MaskedEmail API has no get state and
      // ignores ifInState. The fresh target check in action() is the guard.
      let reply, lost = false;
      try {
        reply = await api().masked(binding, kind, plan.id, plan.patch);
      } catch (error) {
        if (["refused", "permission", "scope", "invalid"].includes(error.message)) {
          throw new Error("Stalwart refused the masked address change.");
        }
        lost = true;
      }
      let rows;
      try {
        rows = await addresses(binding);
      } catch {
        throw new Error("The masked address change could not be verified. Do not repeat; check Masked Addresses.");
      }
      const seen = kind == "create" ? rows.filter(x =>
        x.description === plan.patch.description && x.enable &&
        x.email.startsWith(plan.patch.prefix + ".") && (!reply?.id || x.id === reply.id))
        : rows.filter(x => x.id === plan.id);
      const ok = kind == "destroy" ? !seen.length : seen.length == 1 &&
        (kind == "create" || equal(plan.after, seen[0]));
      requireThat(ok, "The masked address read-back did not match. Do not repeat; check Masked Addresses.");
      return report(kind == "create" ? `Created masked address ${JSON.stringify(seen[0].email)}.`
        : kind == "destroy" ? "Deleted the approved masked address." : "Saved the approved masked address change.", lost);
    });
}

export const MASKED_TOOLS = [
  read("list_masked_addresses", "List Stalwart masked receiving addresses. Stalwart does not send from these.", "masked", {}, [], addresses),
  edit("create_masked_address", "Create a masked receiving address (the server generates the suffix and domain).",
    "create", { description }, ["description"], (a, nonce) => ({
      description: requiredText(a.description, "description", 200).trim(),
      prefix: "tb_" + nonce.replaceAll("-", ""),
    })),
  edit("edit_masked_address", "Change the description of a masked receiving address.",
    "update", { id, description }, ["id", "description"], a => ({
      description: requiredText(a.description, "description", 200).trim(),
    })),
  edit("enable_masked_address", "Switch a masked receiving address on or off.",
    "update", { id, enable: bool }, ["id", "enable"], a => {
      requireThat(typeof a.enable == "boolean", "Give enable as true or false.");
      return { enable: a.enable };
    }),
  edit("delete_masked_address", "Permanently delete this masked receiving address.",
    "destroy", { id }, ["id"], () => ({})),
];
