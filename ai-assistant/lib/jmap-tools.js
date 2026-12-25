/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { SETTINGS_TOOLS } from "./jmap-settings-tools.js";
import { MASKED_TOOLS } from "./jmap-masked-tools.js";
import { FILES_TOOLS } from "./jmap-files-tools.js";
import { CONTACT_TOOLS } from "./jmap-contacts-tools.js";
import { MAIL_TOOLS } from "./jmap-mail-tools.js";

import { CALENDAR_TOOLS } from "./jmap-calendar-tools.js";
import { UNSUBSCRIBE_TOOL } from "./jmap-unsubscribe.js";

export const JMAP_TOOLS = [
  ...SETTINGS_TOOLS, ...MASKED_TOOLS, ...FILES_TOOLS, ...CONTACT_TOOLS, ...MAIL_TOOLS, ...CALENDAR_TOOLS,
  UNSUBSCRIBE_TOOL,
];
