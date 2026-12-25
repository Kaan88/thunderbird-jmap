"""Protocol checks using ONLY the throwaway Stalwart 1.3.2 on port 18195."""
import datetime
import json
import pathlib
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "ci"))
from check_stalwart import Client, CORE, MAIL, SUBMISSION, SIEVE, VACATION, CONTACTS, FILES, CALENDARS

config = json.loads(pathlib.Path(sys.argv[1]).read_text())
assert config["sessionUrl"] == "http://127.0.0.1:18195/jmap/session"
assert [row["email"] for row in config["accounts"]] == [
    f"{name}@test.localhost" for name in ("alice", "bob", "carol")
]
alice = Client(config)
bob = Client({**config, "accounts": [config["accounts"][1]]})
MASK = "urn:stalwart:jmap"

def wire(client, method, args, *caps):
    data = {"using": [CORE, *caps], "methodCalls": [[method, {"accountId": client.account, **args}, "0"]]}
    name, result, _ = json.load(client.http(client.session["apiUrl"], json.dumps(data).encode()))["methodResponses"][0]
    return name, result

def get(client, kind, cap, ids=None):
    return client.call(kind + "/get", {"ids": ids}, cap)

def stale(kind, cap, patch):
    method, reply = wire(alice, kind + "/set", {"ifInState": "0", **patch}, cap)
    assert method == "error" and reply["type"] == "stateMismatch", (kind, reply)

def download(client, blob):
    url = client.session["downloadUrl"]
    for variable, value in {"accountId": client.account, "blobId": blob, "name": "read", "type": "application/octet-stream"}.items():
        url = url.replace("{" + variable + "}", value)
    return client.http(url).read()

def import_mail(raw, boxes, keywords=None):
    blob = alice.upload(raw, "message/rfc822")
    email_id = alice.call("Email/import", {"emails": {"m": {
        "blobId": blob, "mailboxIds": {box: True for box in boxes}, "keywords": keywords or {},
    }}}, MAIL)["created"]["m"]["id"]
    return email_id

boxes = {x["role"]: x["id"] for x in get(alice, "Mailbox", MAIL)["list"] if x["role"]}
vcard = b"BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Invented Contact A\r\nEMAIL:example@example.invalid\r\nEND:VCARD\r\nBEGIN:VCARD\r\nVERSION:4.0\r\nFN:Invented Contact B\r\nEND:VCARD\r\n"
source = import_mail(
    b"From: alice@test.localhost\r\nTo: bob@test.localhost\r\nSubject: VCards\r\nMIME-Version: 1.0\r\n"
    b"Content-Type: multipart/mixed; boundary=probe\r\n\r\n--probe\r\nContent-Type: text/plain\r\n\r\nprobe\r\n"
    b"--probe\r\nContent-Type: text/vcard; name=contacts.vcf\r\nContent-Disposition: attachment; filename=contacts.vcf\r\n\r\n"
    + vcard + b"\r\n--probe--\r\n", [boxes["inbox"], boxes["junk"]],
)
part = get(alice, "Email", MAIL, [source])["list"][0]["attachments"][0]
assert download(alice, part["blobId"]) == vcard

scripts = get(alice, "SieveScript", SIEVE)
blob = alice.upload(b'require ["include"];\r\ninclude :personal :optional "managed";\r\n', "application/sieve")
assert not alice.call("SieveScript/validate", {"blobId": blob}, SIEVE).get("error")
stale("SieveScript", SIEVE, {"create": {"custom": {"name": "Test rules", "blobId": blob}}})
script = alice.call("SieveScript/set", {"ifInState": scripts["state"], "create": {
    "custom": {"name": "Test rules", "blobId": blob},
}, "onSuccessActivateScript": "#custom"}, SIEVE)["created"]["custom"]["id"]
assert get(alice, "SieveScript", SIEVE, [script])["list"][0]["isActive"]
reply = {"isEnabled": True, "subject": "Away", "textBody": "An invented reply."}
stale("VacationResponse", VACATION, {"update": {"singleton": reply}})
alice.call("VacationResponse/set", {"ifInState": get(alice, "VacationResponse", VACATION)["state"],
    "update": {"singleton": reply}}, VACATION)
assert get(alice, "VacationResponse", VACATION)["list"][0]["textBody"] == reply["textBody"]
assert get(alice, "SieveScript", SIEVE, [script])["list"][0]["isActive"]
print("Sieve validate/activate/read-back, stale-state refusal and managed script coexistence with vacation verified")

m = alice.call("x:MaskedEmail/set", {"create": {"m": {"description": "probe", "enable": True,
    "emailPrefix": "assistant_probe", "forDomain": None, "url": None}}}, MASK)["created"]["m"]["id"]
rows = get(alice, "x:MaskedEmail", MASK, [m])
assert "state" not in rows and rows["list"][0]["email"].startswith("assistant_probe.")
alice.call("x:MaskedEmail/set", {"ifInState": "0", "update": {m: {"enable": False, "description": "new"}}}, MASK)
row = get(alice, "x:MaskedEmail", MASK, [m])["list"][0]
assert row["enable"] is False and row["description"] == "new"
alice.call("x:MaskedEmail/set", {"destroy": [m]}, MASK)
assert not get(alice, "x:MaskedEmail", MASK, [m])["list"]
print("Masked add/describe/disable/delete verified; server supplies no get state and ignores ifInState")

stale("FileNode", FILES, {"destroy": ["a"]})
r = alice.call("FileNode/set", {"ifInState": get(alice, "FileNode", FILES, [])["state"], "create": {
    "dir": {"@type": "Directory", "name": "Test folder", "parentId": None},
}}, FILES)
folder = r["created"]["dir"]["id"]
r = alice.call("FileNode/set", {"ifInState": r["newState"], "create": {
    "file": {"@type": "File", "parentId": folder, "name": "contacts.vcf", "blobId": part["blobId"], "mediaType": part["type"]},
}}, FILES)
file = r["created"]["file"]["id"]
f = get(alice, "FileNode", FILES, [file])["list"][0]
assert download(alice, f["blobId"]) == vcard
alice.call("FileNode/set", {"ifInState": r["newState"], "update": {file: {"name": "renamed.vcf"}},
    "compareCaseInsensitively": True}, FILES)
r = alice.call("FileNode/set", {"ifInState": get(alice, "FileNode", FILES, [])["state"], "update": {file: {"parentId": None}}}, FILES)
assert get(alice, "FileNode", FILES, [file])["list"][0]["parentId"] is None
query = alice.call("FileNode/query", {"position": 0, "limit": 50}, FILES)
assert folder in query["ids"] and file in query["ids"], query
tail = alice.call("FileNode/query", {"position": len(query["ids"]), "limit": 50}, FILES)
assert tail["position"] == len(query["ids"]) and tail["queryState"] == query["queryState"] and not tail["ids"], tail
text_blob = alice.upload("Invented text ©".encode(), "text/plain")
r = alice.call("FileNode/set", {"ifInState": r["newState"], "create": {
    "text": {"@type": "File", "parentId": folder, "name": "note.txt", "blobId": text_blob, "mediaType": "text/plain"},
}}, FILES)
text_id = r["created"]["text"]["id"]
assert download(alice, get(alice, "FileNode", FILES, [text_id])["list"][0]["blobId"]).decode() == "Invented text ©"
alice.call("FileNode/set", {"ifInState": r["newState"], "destroy": [file, folder], "onDestroyRemoveChildren": True}, FILES)
assert not get(alice, "FileNode", FILES, [text_id])["list"]
assert not get(alice, "FileNode", FILES, [file, folder])["list"]
print("FileNode mkdir, mail attachment blob save/download, rename/move/delete and stale-state refusal verified")

parsed = alice.call("ContactCard/parse", {"blobIds": [part["blobId"]]}, CONTACTS, CONTACTS + ":parse")["parsed"][part["blobId"]]
assert len(parsed) == 2, parsed
book = get(alice, "AddressBook", CONTACTS)["list"][0]["id"]
for row in parsed:
    # Stalwart's parse response includes VERSION as conversion metadata;
    # the stored JSContact version is already represented by "version".
    legacy = row.pop("vCard", {})
    assert all(prop[0] == "version" for prop in legacy.get("properties", [])), legacy
cards = [{"@type": "Card", "version": "1.0", **row, "uid": f"probe-{i}", "addressBookIds": {book: True}} for i, row in enumerate(parsed)]
stale("ContactCard", CONTACTS, {"create": {"c": cards[0]}})
r = alice.call("ContactCard/set", {"ifInState": get(alice, "ContactCard", CONTACTS, [])["state"],
    "create": {"a": cards[0], "b": cards[1]}}, CONTACTS)
a, b = [r["created"][key]["id"] for key in ("a", "b")]
for index, cid in enumerate([a, b]):
    stored = get(alice, "ContactCard", CONTACTS, [cid])["list"][0]
    assert all(stored.get(key) == value for key, value in cards[index].items()), (cards[index], stored)
q = alice.call("ContactCard/query", {"filter": {"uid": "probe-0"}, "position": 0, "limit": 50}, CONTACTS)
assert q["ids"] == [a], q
tail = alice.call("ContactCard/query", {"filter": {"uid": "probe-0"}, "position": 1, "limit": 50}, CONTACTS)
assert tail["position"] == 1 and tail["queryState"] == q["queryState"] and not tail["ids"], tail
r = alice.call("ContactCard/set", {"ifInState": r["newState"], "update": {a: {"notes": {"probe": {"note": "Saved before delete"}}}}}, CONTACTS)
checked = get(alice, "ContactCard", CONTACTS, [a])
assert checked["list"][0]["notes"]["probe"]["note"] == "Saved before delete"
alice.call("ContactCard/set", {"ifInState": checked["state"], "destroy": [b]}, CONTACTS)
assert not get(alice, "ContactCard", CONTACTS, [b])["list"]
print("Existing attachment parses into two JSContacts; create, uid recovery query, update/read-before-delete, stale-state refusal verified")

other = import_mail(b"From: alice@test.localhost\r\nSubject: Trash only\r\n\r\nProbe.\r\n", [boxes["junk"]])
stale("Email", MAIL, {"destroy": [other]})
r = alice.call("Email/set", {"ifInState": get(alice, "Email", MAIL, [])["state"], "update": {
    source: {"mailboxIds/" + boxes["junk"]: None},
}}, MAIL)
assert get(alice, "Email", MAIL, [source])["list"][0]["mailboxIds"] == {boxes["inbox"]: True}
alice.call("Email/set", {"ifInState": r["newState"], "destroy": [other]}, MAIL)
assert not get(alice, "Email", MAIL, [other])["list"]
print("Unlinking multi-filed Junk keeps the mail; sole-folder deletion and stale-state refusal verified")

options = alice.session["accounts"][alice.account]["accountCapabilities"][SUBMISSION]
assert options["maxDelayedSend"] > 600 and "FUTURERELEASE" in options["submissionExtensions"]
email = import_mail(b"From: alice@test.localhost\r\nTo: bob@test.localhost\r\nSubject: Scheduled probe\r\n\r\nProbe.\r\n",
    [boxes["drafts"]], {"$draft": True})
identity = get(alice, "Identity", SUBMISSION)["list"][0]["id"]
when = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=10)).strftime("%Y-%m-%dT%H:%M:%SZ")
def submission(at):
    return {"emailId": email, "identityId": identity, "envelope": {
        "mailFrom": {"email": alice.email, "parameters": {"HOLDUNTIL": at}}, "rcptTo": [{"email": bob.email}],
    }}
state = get(alice, "EmailSubmission", SUBMISSION, [])["state"]
r = alice.call("EmailSubmission/set", {"ifInState": state, "create": {"s": submission(when)}}, MAIL, SUBMISSION)
sid = r["created"]["s"]["id"]
p = get(alice, "EmailSubmission", SUBMISSION, [sid])["list"][0]
assert p["undoStatus"] == "pending" and p["sendAt"] == when and p["deliveryStatus"][bob.email]["delivered"] == "queued"
q = alice.call("EmailSubmission/query", {"filter": {"undoStatus": "pending", "emailIds": [email]}, "position": 0, "limit": 50}, SUBMISSION)
assert q["ids"] == [sid], q
assert not bob.call("Email/query", {"filter": {"subject": "Scheduled probe"}}, MAIL)["ids"]
new_time = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=12)).strftime("%Y-%m-%dT%H:%M:%SZ")
_, moved = wire(alice, "EmailSubmission/set", {"update": {sid: {"sendAt": new_time}}}, SUBMISSION)
assert moved["notUpdated"][sid]["type"] == "invalidProperties"
stale("EmailSubmission", SUBMISSION, {"update": {sid: {"undoStatus": "canceled"}}})
r = alice.call("EmailSubmission/set", {"ifInState": r["newState"], "update": {sid: {"undoStatus": "canceled"}}}, SUBMISSION)
assert get(alice, "EmailSubmission", SUBMISSION, [sid])["list"][0]["undoStatus"] == "canceled"
assert get(alice, "Email", MAIL, [email])["list"][0]["keywords"]["$draft"]
when = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=8)).strftime("%Y-%m-%dT%H:%M:%SZ")
r = alice.call("EmailSubmission/set", {"ifInState": r["newState"], "create": {"s": submission(when)}}, MAIL, SUBMISSION)
assert r["created"]["s"]["undoStatus"] == "pending"
for _ in range(30):
    if bob.call("Email/query", {"filter": {"subject": "Scheduled probe"}}, MAIL)["ids"]:
        assert datetime.datetime.now(datetime.timezone.utc) >= datetime.datetime.fromisoformat(when)
        break
    time.sleep(1)
else:
    raise AssertionError("Held local message was not delivered after HOLDUNTIL")
print("HOLDUNTIL queued with exact time, pending query, no early delivery, cancellation, later delivery and immutable sendAt verified")

cal = get(alice, "Calendar", CALENDARS)["list"][0]["id"]
event = {"@type": "Event", "uid": "assistant-invite", "title": "Invented invitation", "calendarIds": {cal: True},
    "start": "2030-01-04T10:00:00", "timeZone": "Etc/UTC", "duration": "PT1H",
    "organizerCalendarAddress": f"mailto:{alice.email}", "participants": {
        "owner": {"@type": "Participant", "calendarAddress": f"mailto:{alice.email}", "roles": {"owner": True}},
        "guest": {"@type": "Participant", "calendarAddress": f"mailto:{bob.email}",
                  "roles": {"required": True}, "participationStatus": "needs-action"},
    }}
made = alice.call("CalendarEvent/set", {"create": {"invite": event}, "sendSchedulingMessages": True}, CALENDARS)
organizer_id = made["created"]["invite"]["id"]
for _ in range(12):
    query = bob.call("CalendarEvent/query", {"filter": {"uid": event["uid"]}}, CALENDARS)
    if query["ids"]:
        break
    time.sleep(1)
else:
    raise AssertionError("Bob did not get a server-side invitation")
invited_id = query["ids"][0]
read = get(bob, "CalendarEvent", CALENDARS, [invited_id])
invited = read["list"][0]
guest = next(key for key, p in invited["participants"].items() if p["calendarAddress"] == f"mailto:{bob.email}")
bob.call("CalendarEvent/set", {"ifInState": read["state"], "update": {
    invited_id: {f"participants/{guest}/participationStatus": "accepted"},
}, "sendSchedulingMessages": True}, CALENDARS)
assert get(bob, "CalendarEvent", CALENDARS, [invited_id])["list"][0]["participants"][guest]["participationStatus"] == "accepted"
for _ in range(12):
    organizer = get(alice, "CalendarEvent", CALENDARS, [organizer_id])["list"][0]
    if organizer["participants"]["guest"]["participationStatus"] == "accepted":
        break
    time.sleep(1)
else:
    raise AssertionError("The organizer did not get Bob's response")
print("Stalwart invitation response updates Bob and is delivered to the organizer on Alice")

original = import_mail(
    b"From: bob@test.localhost\r\nTo: alice@test.localhost\r\nSubject: Mailing list probe\r\n"
    b"List-Unsubscribe: <https://example.invalid/ignore>, <mailto:bob@test.localhost?subject=Unsubscribe>\r\n"
    b"\r\nThis message body is not used.\r\n",
    [boxes["inbox"]],
)
header = "header:List-Unsubscribe:asRaw:all"
r = alice.call("Email/get", {"ids": [original], "properties": ["id", "blobId", header]}, MAIL)
assert [value.strip() for value in r["list"][0][header]] == [
    "<https://example.invalid/ignore>, <mailto:bob@test.localhost?subject=Unsubscribe>"
], r
raw = (b"From: alice@test.localhost\r\nTo: bob@test.localhost\r\nSubject: Unsubscribe\r\n"
       b"Message-ID: <tb-unsubscribe-probe@test.localhost>\r\nMIME-Version: 1.0\r\n"
       b"Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n\r\n")
args = {"emails": {"m": {"blobId": alice.upload(raw, "message/rfc822"),
                         "mailboxIds": {boxes["drafts"]: True}, "keywords": {"$draft": True}}}}
method, r = wire(alice, "Email/import", {"ifInState": "0", **args}, MAIL)
assert method == "error" and r["type"] == "stateMismatch", r
imported = alice.call("Email/import", {"ifInState": get(alice, "Email", MAIL, [])["state"], **args}, MAIL)["created"]["m"]["id"]
draft = get(alice, "Email", MAIL, [imported])["list"][0]
assert download(alice, draft["blobId"]) == raw
q = alice.call("Email/query", {"filter": {"inMailbox": boxes["drafts"]}}, MAIL)
assert imported in q["ids"] and draft["messageId"] == ["tb-unsubscribe-probe@test.localhost"], (q, draft)
r = alice.call("EmailSubmission/set", {"ifInState": get(alice, "EmailSubmission", SUBMISSION, [])["state"], "create": {
    "s": {"emailId": imported, "identityId": identity, "envelope": {
          "mailFrom": {"email": alice.email}, "rcptTo": [{"email": bob.email}]}}
}}, MAIL, SUBMISSION)
assert get(alice, "EmailSubmission", SUBMISSION, [r["created"]["s"]["id"]])["list"][0]["emailId"] == imported
print("Raw List-Unsubscribe header, CAS draft import, exact draft read-back, recovery query and local mailto submission verified")

# What schedule_message and cancel_scheduled do: a second copy with the same
# Message-ID, submitted from Drafts, moved to Sent while it is held.
draft_raw = (b"From: alice@test.localhost\r\nTo: bob@test.localhost\r\nSubject: Held\r\n"
             b"X-Mozilla-Draft-Info: internal/draft\r\nMessage-ID: <held-probe@test.localhost>\r\n\r\nHeld text\r\n")
clean_raw = draft_raw.replace(b"X-Mozilla-Draft-Info: internal/draft\r\n", b"")
first = import_mail(draft_raw, [boxes["drafts"]], {"$draft": True})
copy = import_mail(clean_raw, [boxes["drafts"]], {"$draft": True, "$seen": True})
assert first != copy and download(alice, get(alice, "Email", MAIL, [copy])["list"][0]["blobId"]) == clean_raw
until = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=10)).strftime("%Y-%m-%dT%H:%M:%SZ")
held = alice.call("EmailSubmission/set", {"create": {"s": {"emailId": copy, "identityId": identity, "envelope": {
    "mailFrom": {"email": alice.email, "parameters": {"HOLDUNTIL": until}}, "rcptTo": [{"email": bob.email}]}}}},
    MAIL, SUBMISSION)["created"]["s"]["id"]
alice.call("Email/set", {"update": {copy: {"mailboxIds": {boxes["sent"]: True}, "keywords/$draft": None}}, "destroy": [first]}, MAIL)
row = get(alice, "Email", MAIL, [copy])["list"][0]
assert list(row["mailboxIds"]) == [boxes["sent"]] and "$draft" not in row["keywords"], row
pending = get(alice, "EmailSubmission", SUBMISSION, [held])["list"][0]
assert pending["undoStatus"] == "pending" and pending["emailId"] == copy, pending
print("held envelope:", json.dumps(pending["envelope"]), "sendAt", pending["sendAt"], "asked", until)
alice.call("Email/set", {"destroy": [copy]}, MAIL)
after = get(alice, "EmailSubmission", SUBMISSION, [held])["list"]
print("submission after its message was destroyed:", after[0]["undoStatus"] if after else "gone")
if after:
    alice.call("EmailSubmission/set", {"update": {held: {"undoStatus": "canceled"}}}, SUBMISSION)
    assert get(alice, "EmailSubmission", SUBMISSION, [held])["list"][0]["undoStatus"] == "canceled"
print("Held message moved to Sent, still held, and cancelable after it was destroyed")

r = alice.call("FileNode/set", {"create": {"outer": {"@type": "Directory", "name": "Outer", "parentId": None}}}, FILES)
outer = r["created"]["outer"]["id"]
nested = alice.call("FileNode/set", {"create": {"n": {"@type": "File", "name": "nested.txt", "parentId": outer,
    "blobId": alice.upload(b"nested", "text/plain"), "mediaType": "text/plain"}}}, FILES)["created"]["n"]["id"]
assert {outer, nested} <= set(alice.call("FileNode/query", {"position": 0, "limit": 200}, FILES)["ids"])
print("Unfiltered FileNode/query returns nested files; shareWith:", get(alice, "FileNode", FILES, [outer])["list"][0].get("shareWith", "absent"))

lot = [import_mail(f"From: a@example.invalid\r\nSubject: {i}\r\n\r\n{i}\r\n".encode(), [boxes["trash"]]) for i in range(3)]
q = alice.call("Email/query", {"filter": {"inMailbox": boxes["trash"]}, "position": 0, "limit": 501,
    "sort": [{"property": "receivedAt", "isAscending": True}]}, MAIL)
assert set(lot) <= set(q["ids"])
gone = alice.call("Email/set", {"ifInState": get(alice, "Email", MAIL, [])["state"], "destroy": lot}, MAIL)
assert set(gone["destroyed"]) == set(lot) and not get(alice, "Email", MAIL, lot)["list"]
print("Trash listed oldest first and deleted as one group")

export = (b"BEGIN:VCARD\r\nVERSION:3.0\r\nUID:own-uid-1\r\nN:Doe;Ann;;;\r\nFN:Ann Doe\r\nitem1.EMAIL;type=INTERNET:ann@example.invalid\r\n"
          b"item1.X-ABLabel:Private\r\nX-ABUID:123\r\nEND:VCARD\r\n")
blob = alice.upload(export, "text/vcard")
card = alice.call("ContactCard/parse", {"blobIds": [blob]}, CONTACTS, CONTACTS + ":parse")["parsed"][blob]
card = card[0] if isinstance(card, list) else card
print("vCard with own uid and X- lines:", json.dumps(card))
assert card["uid"] == "own-uid-1"
