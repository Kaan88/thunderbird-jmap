/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  action, bind, choice, escapePath, get, one, report, requireThat, set, str,
} from "./jmap-action.js";

const addr = value => typeof value == "string" && /^mailto:[^\s<>:;,?]+@[^\s<>:;,?]+$/i.test(value)
  ? value.slice(7).toLowerCase() : null;

export const CALENDAR_TOOLS = [
  action("respond_to_invitation", "Send an invitation response to the JMAP event's organizer.", "confirm", "calendars",
    { id: str("JMAP CalendarEvent id from jmap_request (not a Thunderbird local event UID)."),
      response: choice("accept", "decline", "maybe") }, ["id", "response"],
    async (binding, args) => {
      requireThat(binding.stalwart, "Server-side invitation responses here require Stalwart.");
      const status = new Map([["accept", "accepted"], ["decline", "declined"], ["maybe", "tentative"]]).get(args.response);
      requireThat(status, "Choose accept, decline or maybe.");
      const submission = await bind(binding.server, "submission");
      requireThat(submission.identity == binding.identity && submission.id === binding.id,
        "The calendar and sending identity accounts differ.");
      const { list: identities } = await get(submission, "Identity");
      const emails = new Set(identities.map(x => x.email?.toLowerCase()).filter(Boolean));
      const { state, list } = await get(binding, "CalendarEvent", [args.id]);
      const event = one(list, args.id, "calendar event");
      const organizer = event.organizerCalendarAddress ?? event.replyTo?.imip;
      requireThat(addr(organizer) && !emails.has(addr(organizer)) && !event.isDraft &&
        event.status !== "cancelled" && event.status !== "canceled" && !event.recurrenceId,
      "This is not an active invitation from another organizer.");
      requireThat(!Object.keys(event.recurrenceOverrides ?? {}).length,
        "Invitations with recurrence exceptions must be answered in Calendar.");
      const own = Object.entries(event.participants ?? {}).filter(([, p]) => {
        const address = p.calendarAddress ?? p.sendTo?.imip ?? (p.email && "mailto:" + p.email);
        // Stalwart has isOwner since 1.4.0, and before that a role.
        return !p.isOwner && !p.roles?.owner && emails.has(addr(address));
      });
      requireThat(own.length === 1, "No unique attendee matches this account's sending identities.");
      const [participantId, attendee] = own[0];
      requireThat(attendee.participationStatus !== status, "The invitation already has that response.");
      return { state, id: event.id, organizer, participantId, status, show: {
        to: organizer, replyingAs: attendee, event, participationStatus: status,
        scope: event.recurrenceRules?.length || event.recurrenceRule ? "Entire recurring series" : "This event",
        sendSchedulingMessages: true,
      } };
    },
    async (binding, plan) => {
      const patch = { ["participants/" + escapePath(plan.participantId) + "/participationStatus"]: plan.status };
      const result = await set(binding, "CalendarEvent", plan.state, "update", plan.id, patch, async () => {
        const item = (await get(binding, "CalendarEvent", [plan.id])).list[0];
        const observed = item?.participants?.[plan.participantId]?.participationStatus;
        return { ok: observed === plan.status, observed };
      }, { sendSchedulingMessages: true });
      return report("Stalwart saved the approved response. It handles delivery to the organizer.", result.recovered);
    }),
];
