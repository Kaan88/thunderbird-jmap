#!/usr/bin/env python3
"""Check the Stalwart behaviour that Thunderbird's JMAP code depends on.

    check_stalwart.py ACCOUNTS.json

This takes seconds and needs no Thunderbird build. It covers what has broken
before: Stalwart renamed calendar properties and changed the reply shape of
ContactCard/parse without returning any error. It is not a replacement for the
live tests, which run the real client.
"""

import base64
import html
import json
import pathlib
import re
import sys
import traceback
import urllib.parse
import urllib.request
import uuid

CORE = "urn:ietf:params:jmap:core"
MAIL = "urn:ietf:params:jmap:mail"
SUBMISSION = "urn:ietf:params:jmap:submission"
CALENDARS = "urn:ietf:params:jmap:calendars"
CONTACTS = "urn:ietf:params:jmap:contacts"
FILES = "urn:ietf:params:jmap:filenode"
QUOTA = "urn:ietf:params:jmap:quota"
SIEVE = "urn:ietf:params:jmap:sieve"
VACATION = "urn:ietf:params:jmap:vacationresponse"


class Client:
    def __init__(self, config):
        account = config["accounts"][0]
        self.email = account["email"]
        self.origin = config["sessionUrl"].rsplit("/jmap/", 1)[0]
        token = base64.b64encode(f"{self.email}:{account['password']}".encode()).decode()
        self.auth = f"Basic {token}"
        self.session = json.loads(self.http(config["sessionUrl"]).read())
        self.account = self.session["primaryAccounts"][MAIL]

    def http(self, url, data=None, kind="application/json", method=None):
        request = urllib.request.Request(
            url, data=data, method=method,
            headers={"Authorization": self.auth, "Content-Type": kind},
        )
        return urllib.request.urlopen(request, timeout=30)

    def call(self, method, args, *using):
        body = {
            "using": [CORE, *using],
            "methodCalls": [[method, {"accountId": self.account, **args}, "0"]],
        }
        reply = json.load(self.http(self.session["apiUrl"], json.dumps(body).encode()))
        name, result, _ = reply["methodResponses"][0]
        assert name == method, f"{method} failed: {json.dumps(result)}"
        for refused in ("notCreated", "notUpdated", "notDestroyed"):
            assert not result.get(refused), f"{method} {refused}: {json.dumps(result[refused])}"
        return result

    def upload(self, data, kind):
        url = self.session["uploadUrl"].replace("{accountId}", self.account)
        return json.load(self.http(url, data, kind))["blobId"]


def check_session(c):
    """The session offers everything the client uses"""
    missing = {
        MAIL, SUBMISSION, CALENDARS, CONTACTS, FILES, QUOTA, SIEVE, VACATION
    } - set(c.session["capabilities"])
    assert not missing, f"missing capabilities: {sorted(missing)}"
    core = c.session["capabilities"][CORE]
    for limit in ("maxObjectsInGet", "maxObjectsInSet", "maxCallsInRequest", "maxSizeRequest"):
        assert core.get(limit, 0) > 0, f"no {limit}"


def check_mail(c):
    """Reading a message lowers the mailbox's unread count"""
    boxes = c.call("Mailbox/get", {"ids": None}, MAIL)["list"]
    inbox = next(b["id"] for b in boxes if b["role"] == "inbox")

    def unread():
        box = c.call("Mailbox/get", {"ids": [inbox]}, MAIL)["list"][0]
        return box["unreadEmails"]

    before = unread()
    message = f"From: a@{uuid.uuid4()}.test\r\nSubject: check\r\n\r\nHello\r\n".encode()
    blob = c.upload(message, "message/rfc822")
    state = c.call("Email/get", {"ids": []}, MAIL)["state"]
    created = c.call(
        "Email/import",
        {"emails": {"m": {"blobId": blob, "mailboxIds": {inbox: True}}}},
        MAIL,
    )["created"]["m"]["id"]
    try:
        assert unread() == before + 1, "a new message is not counted as unread"
        changes = c.call("Email/changes", {"sinceState": state}, MAIL)
        assert created in changes["created"], "Email/changes does not list the new message"
        c.call("Email/set", {"update": {created: {"keywords/$seen": True}}}, MAIL)
        assert unread() == before, "a read message is still counted as unread"
    finally:
        c.call("Email/set", {"destroy": [created]}, MAIL)


def check_calendar(c):
    """Repeating events, attendees and dismissed reminders are understood"""
    calendar = c.call("Calendar/get", {"ids": None}, CALENDARS)["list"][0]["id"]
    uid = str(uuid.uuid4())
    dismissed = "2027-01-04T07:00:00Z"
    event = {
        "@type": "Event", "uid": uid, "title": "check", "calendarIds": {calendar: True},
        "start": "2027-01-04T10:00:00", "timeZone": "Europe/Istanbul", "duration": "PT1H",
        "recurrenceRule": {"@type": "RecurrenceRule", "frequency": "weekly", "count": 4},
        "organizerCalendarAddress": f"mailto:{c.email}",
        "participants": {
            "p1": {
                "@type": "Participant", "calendarAddress": f"mailto:{c.email}",
                "roles": {"owner": True},
            },
            "p2": {
                "@type": "Participant", "calendarAddress": "mailto:bob@test.localhost",
                "roles": {"required": True}, "participationStatus": "needs-action",
            },
        },
        "useDefaultAlerts": False,
        "alerts": {
            "a1": {
                "@type": "Alert", "action": "display", "acknowledged": dismissed,
                "trigger": {"@type": "OffsetTrigger", "offset": "-PT15M"},
            }
        },
    }
    created = c.call(
        "CalendarEvent/set",
        {"create": {"e": event}, "sendSchedulingMessages": False},
        CALENDARS,
    )["created"]["e"]["id"]
    try:
        stored = c.call("CalendarEvent/get", {"ids": [created]}, CALENDARS)["list"][0]
        assert (stored.get("recurrenceRule") or {}).get("count") == 4, "recurrenceRule is lost"
        addresses = {
            p.get("calendarAddress") for p in (stored.get("participants") or {}).values()
        }
        assert "mailto:bob@test.localhost" in addresses, f"attendee is lost: {addresses}"
        alerts = list((stored.get("alerts") or {}).values())
        assert alerts and alerts[0].get("acknowledged") == dismissed, (
            f"a dismissed reminder is not kept: {alerts}"
        )
        found = c.call(
            "CalendarEvent/query",
            {
                "filter": {
                    "uid": uid,
                    "after": "2027-01-01T00:00:00",
                    "before": "2027-03-01T00:00:00",
                },
                "expandRecurrences": True,
                "timeZone": "Europe/Istanbul",
            },
            CALENDARS,
        )["ids"]
        assert len(found) == 4, f"the server sees {len(found)} occurrences instead of 4"
    finally:
        c.call(
            "CalendarEvent/set",
            {"destroy": [created], "sendSchedulingMessages": False},
            CALENDARS,
        )


GUEST_ROLES = {
    "required": "REQ-PARTICIPANT", "optional": "OPT-PARTICIPANT",
    "informational": "NON-PARTICIPANT", "chair": "CHAIR",
}


def check_roles(c):
    """The roles of guests reach other calendar programs, and come from them"""
    calendar = c.call("Calendar/get", {"ids": None}, CALENDARS)["list"][0]["id"]
    home = f"{c.origin}/dav/cal/{urllib.parse.quote(c.email, safe='')}/default/"
    ours, theirs = str(uuid.uuid4()), str(uuid.uuid4())
    owners = {
        str(uuid.uuid4()): form for form in (
            {"isOwner": True, "roles": {"owner": True}},
            {"roles": {"owner": True}, "isOwner": True},
            {"roles": {"owner": True}},
        )
    }

    def by_name(event):
        return {
            p["calendarAddress"].removeprefix("mailto:").split("@")[0]: p
            for p in event["participants"].values()
        }

    def get(uid):
        ids = c.call("CalendarEvent/query", {"filter": {"uid": uid}}, CALENDARS)["ids"]
        return c.call("CalendarEvent/get", {"ids": ids}, CALENDARS)["list"][0]

    # Stalwart before 1.4.0 passes on only `roles`, and since 1.4.0 only `role`.
    # The client asks which one it is, see ROLE_QUESTION in CalJmapCalendar.sys.mjs.
    question = (
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//check//EN\r\nBEGIN:VEVENT\r\nUID:roles\r\n"
        "DTSTAMP:20260101T000000Z\r\nDTSTART:20260101T000000Z\r\nDTEND:20260101T010000Z\r\n"
        "ORGANIZER:mailto:organizer@example.com\r\n"
        "ATTENDEE;ROLE=OPT-PARTICIPANT:mailto:guest@example.com\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    )
    blob = c.upload(question.encode(), "text/calendar")
    parsed = c.call(
        "CalendarEvent/parse", {"blobIds": [blob]}, CALENDARS, CALENDARS + ":parse"
    )["parsed"][blob]
    parsed = parsed[0] if isinstance(parsed, list) else parsed
    guest = by_name(parsed)["guest"]
    uses_role = guest.get("role") == "optional"
    assert uses_role != ("optional" in (guest.get("roles") or {})), f"unclear format: {guest}"

    participants = {"p1": {
        "@type": "Participant", "calendarAddress": f"mailto:{c.email}",
        **({"isOwner": True} if uses_role else {"roles": {"owner": True}}),
    }}
    for role in GUEST_ROLES:
        participants[role] = {
            "@type": "Participant", "calendarAddress": f"mailto:{role}@guest.test",
            **({"role": role} if uses_role else {"roles": {role: True}}),
            "participationStatus": "needs-action",
        }
    try:
        c.call(
            "CalendarEvent/set",
            {
                "create": {"e": {
                    "@type": "Event", "uid": ours, "title": "roles", "duration": "PT1H",
                    "calendarIds": {calendar: True}, "start": "2027-01-04T10:00:00",
                    "timeZone": "Europe/Istanbul", "participants": participants,
                    "organizerCalendarAddress": f"mailto:{c.email}",
                }},
                "sendSchedulingMessages": False,
            },
            CALENDARS,
        )
        query = (
            '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
            "<d:prop><c:calendar-data/></d:prop><c:filter>"
            '<c:comp-filter name="VCALENDAR"/></c:filter></c:calendar-query>'
        )
        def report():
            reply = c.http(home, query.encode(), "application/xml", "REPORT").read().decode()
            return re.sub(r"\r?\n[ \t]", "", reply.replace("&#13;", ""))

        text = report()
        event = next(e for e in text.split("BEGIN:VEVENT")[1:] if ours in e)
        for role, ical in GUEST_ROLES.items():
            line = re.search(rf"ATTENDEE[^\n]*mailto:{role}@guest\.test", event)
            assert line, f"CalDAV does not list the {role} guest"
            # Without a role, a guest is a required one.
            bare = role == "required" and "ROLE=" not in line[0]
            assert f"ROLE={ical}" in line[0] or bare, f"CalDAV has {line[0]}"
        # After a lost reply, the client compares these with what it sent.
        kept = get(ours)["participants"]
        assert kept == participants, f"participants were changed: {kept}"

        guests = "".join(
            f"ATTENDEE;ROLE={ical};PARTSTAT=ACCEPTED:mailto:{role}@guest.test\r\n"
            for role, ical in GUEST_ROLES.items()
        )
        ics = (
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//check//EN\r\nBEGIN:VEVENT\r\n"
            f"UID:{theirs}\r\nDTSTAMP:20270101T000000Z\r\nDTSTART:20270106T100000Z\r\n"
            "DTEND:20270106T110000Z\r\nSUMMARY:roles\r\nORGANIZER:mailto:boss@guest.test\r\n"
            f"{guests}END:VEVENT\r\nEND:VCALENDAR\r\n"
        )
        c.http(f"{home}{theirs}.ics", ics.encode(), "text/calendar", "PUT").read()
        event = get(theirs)
        people = by_name(event)
        for role in GUEST_ROLES:
            p = people[role]
            assert p.get("role") == role or p.get("roles") == {role: True}, (
                f"unknown format of a role: {p}"
            )
        # The client must not take an organizer who does not attend for a guest.
        boss = people.get("boss")
        if boss:
            others = [r for r in boss.get("roles") or {} if r != "owner"]
            assert boss.get("isOwner") or (boss.get("roles") or {}).get("owner"), boss
            assert not boss.get("role") and not others, f"the organizer has a role: {boss}"
            assert not boss.get("participationStatus"), f"the organizer attends: {boss}"

        # The client tells by the order of the organizer's fields which format the
        # server goes by, see goesByRoles in JmapJSCalendar.sys.mjs.
        def check_order(event):
            owner = by_name(event)[c.email.split("@")[0]]
            names = list(owner)
            by_roles = "roles" in names and (
                "isOwner" not in names or names.index("roles") < names.index("isOwner")
            )
            assert by_roles != uses_role, f"the order does not tell the format: {owner}"

        for uid, form in owners.items():
            c.call(
                "CalendarEvent/set",
                {
                    "create": {"e": {
                        "@type": "Event", "uid": uid, "title": "owner", "duration": "PT1H",
                        "calendarIds": {calendar: True}, "start": "2026-01-05T10:00:00",
                        "timeZone": "Europe/Istanbul",
                        "organizerCalendarAddress": f"mailto:{c.email}",
                        "participants": {
                            "p1": {
                                "@type": "Participant", "calendarAddress": f"mailto:{c.email}",
                                **form,
                            },
                            "p2": {
                                **participants["optional"],
                                "role": "optional", "roles": {"optional": True},
                            },
                        },
                    }},
                    "sendSchedulingMessages": False,
                },
                CALENDARS,
            )
            check_order(get(uid))

            # Another program changes the guest. The server updates only the field it
            # goes by, and the order still has to tell which one that is.
            row = next(r for r in re.split(r"<(?:\w+:)?response>", report()) if uid in r)
            href = re.search(r"<(?:\w+:)?href>([^<]+)<", row)[1]
            ics = html.unescape(re.search(r"BEGIN:VCALENDAR.*END:VCALENDAR", row, re.S)[0])
            ics, changed = re.subn(
                r"ATTENDEE([^\n]*?);ROLE=OPT-PARTICIPANT", r"ATTENDEE\1;ROLE=REQ-PARTICIPANT", ics
            )
            assert changed == 1, f"CalDAV does not have the optional guest: {ics}"
            ics = re.sub(r"\r?\n", "\r\n", ics) + "\r\n"
            c.http(c.origin + href, ics.encode(), "text/calendar", "PUT").read()
            event = get(uid)
            guest = by_name(event)["optional"]
            now = guest.get("role") if uses_role else guest.get("roles")
            assert now == ("required" if uses_role else {"required": True}), (
                f"the change of another program is not there: {guest}"
            )
            check_order(event)
    finally:
        for uid in (ours, theirs, *owners):
            found = c.call("CalendarEvent/query", {"filter": {"uid": uid}}, CALENDARS)["ids"]
            if not found:
                continue
            c.call(
                "CalendarEvent/set",
                {"destroy": found, "sendSchedulingMessages": False},
                CALENDARS,
            )


def check_contacts(c):
    """Editing keeps a contact's details, and books are independent"""
    using = (CONTACTS, CONTACTS + ":parse")
    first = c.call("AddressBook/get", {"ids": None}, CONTACTS)["list"][0]["id"]
    second = c.call(
        "AddressBook/set", {"create": {"b": {"name": f"check {uuid.uuid4()}"}}}, CONTACTS
    )["created"]["b"]["id"]
    card = None
    try:
        vcard = (
            b"BEGIN:VCARD\r\nVERSION:4.0\r\nUID:check\r\nFN:Ann Changed\r\n"
            b"EMAIL:ann@x.test\r\nEND:VCARD\r\n"
        )
        blob = c.upload(vcard, "text/vcard")
        parsed = c.call("ContactCard/parse", {"blobIds": [blob]}, *using)["parsed"][blob]
        # The client accepts a list (Stalwart 1.2 and later) or a single card.
        parsed = parsed[0] if isinstance(parsed, list) else parsed
        assert parsed.get("name", {}).get("full") == "Ann Changed", f"name is lost: {parsed}"
        assert parsed.get("emails"), f"email address is lost: {parsed}"

        card = c.call(
            "ContactCard/set",
            {
                "create": {
                    "c": {
                        "@type": "Card", "version": "1.0", "uid": str(uuid.uuid4()),
                        "name": {"full": "Ann"},
                        "emails": {"e1": {"address": "ann@x.test"}},
                        "addressBookIds": {first: True, second: True},
                    }
                }
            },
            CONTACTS,
        )["created"]["c"]["id"]
        patch = {"name": parsed["name"], "addressBookIds/" + second: None}
        c.call("ContactCard/set", {"update": {card: patch}}, CONTACTS)
        cards = c.call("ContactCard/get", {"ids": [card]}, CONTACTS)["list"]
        assert cards, "removing a contact from one book deleted it"
        assert cards[0]["name"].get("full") == "Ann Changed", "the new name was not saved"
        assert cards[0].get("emails"), "editing the name removed the email address"
        assert set(cards[0]["addressBookIds"]) == {first}, cards[0]["addressBookIds"]
    finally:
        if card:
            c.call("ContactCard/set", {"destroy": [card]}, CONTACTS)
        c.call(
            "AddressBook/set",
            {"destroy": [second], "onDestroyRemoveContents": True},
            CONTACTS,
        )


def check_files(c):
    """More files than one request may return can be listed in pages"""
    core = c.session["capabilities"][CORE]
    limit = core["maxObjectsInGet"]
    folder = c.call(
        "FileNode/set",
        {"create": {"d": {"name": f"check {uuid.uuid4()}", "parentId": None, "@type": "Directory"}}},
        FILES,
    )["created"]["d"]["id"]
    try:
        blob = c.upload(b"x", "text/plain")
        names = [f"f{n}.txt" for n in range(limit + 5)]
        step = min(400, core["maxObjectsInSet"])
        for i in range(0, len(names), step):
            files = {
                name: {
                    "name": name, "parentId": folder, "@type": "File",
                    "blobId": blob, "mediaType": "text/plain",
                }
                for name in names[i:i + step]
            }
            c.call("FileNode/set", {"create": files}, FILES)
        seen = set()
        while True:
            page = c.call("FileNode/query", {"position": len(seen), "limit": limit}, FILES)["ids"]
            if not set(page) - seen:
                break
            seen.update(page)
            got = c.call("FileNode/get", {"ids": page, "properties": ["id"]}, FILES)["list"]
            assert len(got) == len(page), f"asked for {len(page)} files, got {len(got)}"
        assert len(seen) > len(names), f"listed {len(seen)} of {len(names) + 1} files"
    finally:
        c.call("FileNode/set", {"destroy": [folder], "onDestroyRemoveChildren": True}, FILES)


def check_settings(c):
    """Quota, Sieve and vacation settings can be read"""
    c.call("Quota/get", {"ids": None}, QUOTA, MAIL)
    c.call("SieveScript/get", {"ids": None}, SIEVE)
    c.call("VacationResponse/get", {"ids": None}, VACATION)


def check_push(c):
    """The event source for push opens"""
    url = c.session["eventSourceUrl"]
    for name, value in (("types", "*"), ("closeafter", "no"), ("ping", "30")):
        url = url.replace("{" + name + "}", urllib.parse.quote(value))
    with c.http(url) as stream:
        kind = stream.headers.get_content_type()
    assert kind == "text/event-stream", f"push replies with {kind}"


def check_oauth(c):
    """The server describes its OAuth sign-in"""
    data = json.load(c.http(f"{c.origin}/.well-known/oauth-authorization-server"))
    for key in ("issuer", "authorization_endpoint", "token_endpoint"):
        assert data.get(key), f"no {key}"
    assert "S256" in data.get("code_challenge_methods_supported", []), "no PKCE with S256"


def main():
    client = Client(json.loads(pathlib.Path(sys.argv[1]).read_text()))
    failed = 0
    for check in (
        check_session, check_mail, check_calendar, check_roles, check_contacts,
        check_files, check_settings, check_push, check_oauth,
    ):
        try:
            check(client)
            print(f"ok    {check.__doc__}")
        except AssertionError as error:
            failed += 1
            print(f"FAIL  {check.__doc__}: {error}")
        except Exception:
            failed += 1
            print(f"FAIL  {check.__doc__}:\n{traceback.format_exc()}")
    print(f"{failed} failed" if failed else "All checks passed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
