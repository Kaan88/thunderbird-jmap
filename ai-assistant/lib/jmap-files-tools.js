/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  action, api, attachmentOf, attachmentRef, bind, emailIdOf, get, matched, messageRef, one, read, report, requiredText,
  requireThat, scan, set, str, textBlob, upload,
} from "./jmap-action.js";

const nodeId = str("FileNode id from list_files or find_files.");
const parentId = str("Destination folder id, or omit for the Files root.");
const fileName = str("Exact name; never overwrites or auto-renames.");
const typeOf = node => String(node["@type"] ?? node.type ?? (node.blobId ? "File" : "Directory")).toLowerCase();
const isDirectory = node => ["directory", "folder"].includes(typeOf(node));
const parentOf = node => node.parentId ?? null;
function path(list, id) {
  const result = [];
  while (id !== null) {
    requireThat(!result.some(x => x.id === id), "The server returned a cyclic Files tree.");
    const row = one(list, id, "file or folder");
    result.unshift(row);
    id = parentOf(row);
  }
  return result;
}
function folderPath(list, id) {
  const rows = path(list, id);
  requireThat(rows.every(isDirectory), "The destination is not a regular Files folder.");
  return rows;
}
const scanFiles = b => scan(b, "FileNode");
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();
function requireFree(list, next, except) {
  requireThat(!list.some(node => node.id !== except && parentOf(node) === next.parentId && sameName(node.name, next.name)),
    "That name is already in the destination. No file was replaced.");
}
function create(kind, description, risk, properties, required, resolve) {
  return action(kind, description, risk, "filenode", { parentId, name: fileName, ...properties }, required,
    async (binding, args) => {
      const { state, list } = await scanFiles(binding);
      const destination = folderPath(list, args.parentId ?? null);
      const source = await resolve(binding, args);
      const name = requiredText(args.name ?? source.name, "file or folder name", 500);
      await api().fileName(binding, name);
      const next = { parentId: args.parentId ?? null, name, ...source.node };
      requireFree(list, next);
      return { state, next, source, show: { destination, newNode: next, ...source.show } };
    },
    async (binding, plan, signal) => {
      const next = { ...plan.next };
      if (plan.source.text !== undefined) {
        try {
          next.blobId = await upload(binding, plan.source.text, next.mediaType);
        } catch (e) {
          throw new Error(`No file was created. A temporary upload may exist. ${e.message}`);
        }
      }
      signal?.throwIfAborted();
      try {
        const result = await set(binding, "FileNode", plan.state, "create", "new", next, async reply => {
          const id = reply?.created?.new?.id;
          const { list } = id ? await get(binding, "FileNode", [id]) : await scanFiles(binding);
          const observed = list.find(node => parentOf(node) === next.parentId && node.name === next.name);
          // Server-issued FileNode blob ids can differ from temporary upload or
          // attachment ids. When readable, compare the actual saved text.
          const props = { name: next.name, parentId: next.parentId };
          let ok = matched(observed, props) && typeOf(observed) === next["@type"].toLowerCase();
          if (ok && plan.source.text !== undefined) {
            ok = await textBlob(binding, observed.blobId) === plan.source.text;
          } else if (ok && plan.source.attachment) {
            ok = !!observed.blobId && observed.size === plan.source.fingerprint.size &&
              (await api().featureBlob(binding, "digest", { blobId: observed.blobId })).sha256 === plan.source.fingerprint.sha256;
          }
          return { ok, observed };
        }, { compareCaseInsensitively: true });
        return report("Created the approved Files entry.", result.recovered);
      } catch (error) {
        throw new Error(`${error.message}${plan.source.text !== undefined ? " The text upload was staged first; it is not itself a Files entry." : ""}`);
      }
    });
}

function change(kind, description, properties, required) {
  return action(kind + "_file", description, kind == "delete" ? "confirm" : "change", "filenode",
    { id: nodeId, ...properties }, ["id", ...required],
    async (binding, args) => {
      const { state, list } = await scanFiles(binding);
      const source = path(list, args.id);
      requireThat(source.length, "Select a Files node, not the root.");
      const current = source.at(-1);
      requireThat(!current.role && !["symlink"].includes(typeOf(current)),
        "This tool does not change special folders or symbolic links.");
      if (kind == "delete") {
        const descendants = list.filter(node => node.id !== current.id && path(list, node.id).some(x => x.id === current.id));
        return { state, id: current.id, descendants, show: { permanentlyDelete: source, descendants } };
      }
      const targetId = kind == "move" ? args.parentId ?? null : parentOf(current);
      const name = kind == "rename" ? requiredText(args.name, "file or folder name", 500) : current.name;
      const destination = folderPath(list, targetId);
      requireThat(!destination.some(x => x.id === current.id), "Cannot move a folder into itself or its descendants.");
      await api().fileName(binding, name);
      const proposed = { name, parentId: targetId };
      requireFree(list, proposed, current.id);
      requireThat(name !== current.name || targetId !== parentOf(current), "The Files entry is already there under that name.");
      const patch = kind == "move" ? { parentId: targetId } : { name };
      // Moving something into a shared folder shows it to other people.
      const shared = kind == "move" && destination.some(x => Object.keys(x.shareWith ?? {}).length);
      return { state, id: current.id, proposed, patch, mustAsk: shared,
        summary: shared ? "The destination is shared with other people." : undefined, show: { source, destination, proposed } };
    },
    async (binding, plan) => {
      const deleting = kind == "delete";
      const ids = [plan.id, ...(plan.descendants ?? []).map(x => x.id)];
      const result = await set(binding, "FileNode", plan.state, deleting ? "destroy" : "update", plan.id, plan.patch,
        async () => {
          const { list } = await get(binding, "FileNode", ids.slice(0, 50));
          let observed = list;
          if (deleting && ids.length > 50) {
            observed = (await scanFiles(binding)).list.filter(x => ids.includes(x.id));
          }
          return { ok: deleting ? !observed.length : matched(observed[0], plan.proposed), observed };
        }, deleting ? { onDestroyRemoveChildren: true } : { compareCaseInsensitively: true });
      return report(deleting ? "Permanently deleted the approved Files entries." : "Saved the approved Files change.", result.recovered);
    });
}

export const FILES_TOOLS = [
  read("list_files", "List one folder in JMAP Files.", "filenode", { parentId }, [], async (b, a) => {
    const { list } = await scanFiles(b);
    const parent = a.parentId ?? null;
    folderPath(list, parent);
    return list.filter(node => parentOf(node) === parent);
  }),
  read("find_files", "Find JMAP files and folders by a case-insensitive name substring.", "filenode",
    { text: str("Name substring"), parentId }, ["text"], async (b, a) => {
      const text = requiredText(a.text, "name substring", 500).toLowerCase();
      const { list } = await scanFiles(b);
      if (a.parentId) folderPath(list, a.parentId);
      return list.filter(node => node.name.toLowerCase().includes(text) &&
        (!a.parentId || path(list, parentOf(node)).some(x => x.id === a.parentId)));
    }),
  read("read_file", "Read a small text file in JMAP Files. Other media only return metadata.", "filenode",
    { id: nodeId }, ["id"], async (b, a) => {
      const node = one((await get(b, "FileNode", [a.id])).list, a.id, "file");
      const isText = /^(text\/|application\/(json|xml)(?:$|;))/i.test(node.mediaType ?? "");
      return typeOf(node) == "file" && node.blobId && isText ? { node, text: await textBlob(b, node.blobId) } : { node };
    }),
  create("make_file_folder", "Make a folder in JMAP Files.", "change", {}, ["name"],
    () => ({ node: { "@type": "Directory" } })),
  change("rename", "Rename a JMAP Files entry.", { name: fileName }, ["name"]),
  change("move", "Move a JMAP Files entry.", { parentId }, []),
  change("delete", "Permanently delete the selected JMAP Files entry and the listed descendants.", {}, []),
  create("make_text_file", "Create a new plain-text file in JMAP Files.", "confirm",
    { text: str("Complete content (at most 100 KB UTF-8).") }, ["name", "text"],
    (_binding, args) => {
      requireThat(typeof args.text == "string" && new TextEncoder().encode(args.text).length <= 100000,
        "Give the complete text (at most 100 KB UTF-8).");
      return { text: args.text, node: { "@type": "File", mediaType: "text/plain" }, show: { exactText: args.text } };
    }),
  create("save_attachment_to_files", "Save the selected mail attachment in JMAP Files.", "confirm",
    { ...messageRef, ...attachmentRef },
    [],
    async (binding, args) => {
      const mail = await bind(binding.server, "mail");
      requireThat(mail.id === binding.id && mail.identity === binding.identity, "The mail and Files accounts differ.");
      const emailId = await emailIdOf(binding, args);
      const message = one((await get(mail, "Email", [emailId], {
        properties: ["id", "blobId", "subject", "from", "attachments"],
      })).list, emailId, "message");
      const attachment = attachmentOf(message, args);
      requireThat(Number.isFinite(attachment.size) && attachment.size <= 25 * 1024 * 1024,
        "This attachment is too large to verify.");
      const fingerprint = await api().featureBlob(mail, "digest", { blobId: attachment.blobId });
      requireThat(fingerprint.size === attachment.size, "The source attachment size does not match its metadata.");
      const exactText = /^text\//i.test(attachment.type ?? "") && attachment.size <= 100000
        ? await textBlob(mail, attachment.blobId, 100000) : undefined;
      return { name: attachment.name, attachment, fingerprint, node: {
        "@type": "File", mediaType: attachment.type || "application/octet-stream", blobId: attachment.blobId,
      }, show: { message: { id: message.id, blobId: message.blobId, from: message.from, subject: message.subject }, attachment, fingerprint, exactText } };
    }),
];
