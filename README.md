# 3CX Tools

[![Install with Tampermonkey](https://img.shields.io/badge/Install-Tampermonkey-00485B?logo=tampermonkey&logoColor=white)](https://raw.githubusercontent.com/78wesley/3cx-tools-script/master/3cx-tools.user.js)

A Tampermonkey userscript that adds missing bulk configuration features to the **3CX V20** admin console. A small pencil icon in the bottom-right corner opens the menu.

The menu groups the tools in **Users**, **Phones**, **Call routing** and **Overview**.

| Tool | What it does |
|---|---|
| **Queue & ring group members** | Add or remove many users at once. Filter on department, phone, registration, name or number prefix (`1xx`). |
| **User memberships** | See which queues and ring groups each user is in and whether they are logged in to each queue, find users without any, and log users in to or out of all their queues or one queue. |
| **Copy from a template user** | Copy chosen settings of one user to many users: forwarding rules of every status, office hours and breaks, voicemail, options, app permissions, language, call recording. |
| **Phone settings** | See the provisioning settings of every user's IP phone side by side (transfer type, screensaver and backlight timeout, power LED, language, time zone, date and time format, ring tones), change them for many phones at once, and reprovision phones. |
| **Phone firmware** | See which IP phones have a firmware update and upgrade many at once, one phone at a time with a wait in between. |
| **Phone RPS** | See until when each IP phone is registered with the RPS server of its maker (such as Yealink RPS), and register many phones again at once, so they find your PBX when they start without a configuration (new, or after a factory reset). |
| **Router phones** | See which phones are behind each router phone (a phone that works as SBC for other phones) or SBC, and whether they are online, and move phones to another router. |
| **BLF keys** | See every user's BLF keys, edit one user's keys, and copy one user's keys to many users, with the option to leave out the key for each user's own extension. |
| **Outbound rules** | Create, edit, multi edit, duplicate, reorder and delete rules. Export and import them, also between PBXes. |
| **Outbound rule tester** | Enter a number and an extension (user, call flow app, queue, ring group or digital receptionist) to see which rule applies, what each trunk dials, which caller ID is used, and why other rules don't match. |
| **Queue & ring group settings** | See the settings of all queues or ring groups side by side (ring strategy, ring and wait times, maximum callers, wrap-up, SLA, announcements, callback, recording, where unanswered calls go, intro and music on hold) and change one setting for many at once. |
| **DID numbers** | See every DID number with its trunk and where it goes. Add many numbers to a trunk at once with ranges such as `3100001000-999`, route many numbers at once (all to one destination, or each to the extension in its last digits), make them the users' outbound caller ID, and remove routes. |
| **Office hours** | See the office hours and break times of all departments side by side, and set or copy a week for many departments at once. |
| **Department holidays** | Edit holidays for all departments in one matrix and copy them between departments. |
| **Health check** | One read-only report: phones offline, firmware updates, expired RPS, users without email or without a phone, queues without agents, empty ring groups, disabled users still in queues, forwarding to external numbers, destinations that don't exist, DID numbers without a route. Export as CSV. |
| **Audio files** | Every uploaded audio file and where it is used (queues, ring groups, digital receptionists, departments, holidays, music on hold, conference, playlists), the files nothing uses, and files that are used but not in the list. Export as CSV. |

It uses your existing admin session, asks for confirmation before bulk changes, and has a light, dark and automatic theme. Internal `___FAVORITES___` departments are filtered out.

## Installation

1. Install [Tampermonkey](https://www.tampermonkey.net/).
2. In Chrome or Edge, turn on **Allow User Scripts** in the extension details.
3. Click **[Install with Tampermonkey](https://raw.githubusercontent.com/78wesley/3cx-tools-script/master/3cx-tools.user.js)**. Tampermonkey opens and offers to install the script.
4. Recommended: limit the script to your own PBX hostnames. In the Tampermonkey dashboard, open the script, go to **Settings**, add your hosts under **User matches** (for example `https://pbx.example.com/*`) and untick **Original matches**. Don't edit `@match` in the code itself: an update replaces the code and would undo that.

### Updates

Tampermonkey checks GitHub for a new version (once a day by default, or right away via **Utilities → Check for userscript updates**). It installs an update when the `@version` in `3cx-tools.user.js` on `master` is higher than the installed one. What changed in each version is in the [changelog](CHANGELOG.md).

The script only starts on pages of the 3CX admin console (URLs with `#/office/...`). On other sites it does nothing, and it only ever talks to the site it runs on.

## Good to know

- **Log in to / out of all queues** sets the user's overall queue status, so it applies to all queues of that user.
- **Log in to / out of one queue**: click a queue in a user's row to log that user in to or out of that queue, or pick the queue under **Member of**, tick users and use **Log in to …** / **Log out of …**. Their other queues stay as they are. This works the way a queue manager does it in the 3CX web client, so your account needs that right; the tool waits up to 5 seconds for 3CX to show each change and reports the users where it didn't. According to 3CX, a user logged out of one queue stays logged out of it when they log in to all queues again.
- **Status per queue** in User memberships: a green dot on a queue means the user is logged in to that queue. A grey dot means logged out of that queue, or of all queues. Hover over the dot to see which. The XAPI doesn't have this status, so the tool gets it the way the 3CX web client does (see [API used](#api-used)). It updates live while the tool is open; the overall queue status updates when you click **Reload**. Pick a queue under **Member of** and the **Queue status** filter looks at that queue only. You only see the status of queues you (the user logged in to the console) are an agent or manager of; other queues have no dot.
- **Phone settings** only offers the values that the template of each phone allows. When the selected phones use different templates, a value that some of them don't support is marked *not on all models*, and those phones are left as they are. If the templates can't be read, only values that phones with the same template already use are offered.
- **Saving phone settings** reads each user again and sends the user's complete phone list back with only the marked settings changed, as the 3CX API has no way to change one phone on its own. Afterwards the tool reads everything again and tells you which phones don't have the new settings yet; those stay marked.
- **Reprovision** asks 3CX to send the phone its configuration again. Use it when a phone doesn't pick up a change. Some phones restart to apply it, which ends calls in progress.
- **Phone RPS** lists the IP phones of the users (`SipDevices`), with a row per phone and extension. Only phones that 3CX marks as RPS capable can be ticked. **RPS expires** shows until when the phone's RPS entry is valid: red when it has expired, orange when it expires within 7 days. An entry only lasts a limited time, so resend shortly before phones are installed or reset. To find the phones that need it, filter on **Expired or no date** and **Offline**.
- **Resend RPS** sends one request per phone, also when a phone has lines for several extensions; if 3CX refuses it for one extension, the tool tries the next. The RPS server refuses requests that come too fast ("too many requests"), so pick a **Wait between phones**. The tool remembers your choice, and a change during a run counts from the next phone. **Stop** ends a run, and so does closing the tool. Afterwards the tool reads the list again and reports how many phones have a later expiry date in 3CX. Phones that failed or were not sent stay selected, so **Resend RPS** tries them again.
- **Router phones** groups the phones from `SipDevices` by the router phone or SBC that provisions them (`ProvType` SBC and `SbcName`). The router phone itself is the phone 3CX marks with `IsRouter`. The tool matches it to its group by name, or by the extension in the group's name, such as `Yealink T57W (700)`. A group without a router phone is an SBC that is not a phone, or a router phone the tool could not match. Searching for a router shows all its phones. If your 3CX has `Sbcs`, routers that no phone is behind yet are listed too (the tool asks for their name only).
- **Moving phones to another router** sets the router (`Settings.SbcName`) of each ticked phone. Tick phones, or tick a router to take all its phones, and use **Move to router**. To give a router to phones that are not behind one yet, choose **Show: Also phones not behind a router** and tick them there; their provisioning method (`Settings.ProvisionType`, for example Local LAN) changes to 3CX SBC. Phones without a MAC address (such as the 3CX apps) can't be ticked, and a phone that 3CX marks as a router itself (`Settings.IsSBC`) is left alone. As with phone settings, the tool reads the user again and sends the whole phone list back with only the router (and provisioning method) changed, then reads it once more and reports which phones 3CX did not keep. Phones use the new router after they are provisioned again; tick **Reprovision** to do that right away (some phones restart). A phone reaches 3CX through the router phone on its own network, so only move phones to the router of the network they are on.
- **Copy from a template user** reads each user again, sends only the chosen settings (`PATCH Users`), and reads them once more to report what 3CX did not keep. Forwarding rules go per status (matched by name) into the user's own statuses; a destination that is the template user's own extension or voicemail becomes the user's own. A status the template doesn't have stays as it is. Settings your 3CX version doesn't have are left out. Call recording is off by default: recording has legal requirements.
- **Phone firmware** upgrades the way the console's **Upgrade firmware** does (`SipDevices/Pbx.BulkUpdateFirmware`), but one phone per request with a **Wait between phones** (default 10 s), because each phone downloads the firmware from the PBX and restarts, which ends calls in progress. **Stop** and closing the tool end a run. DECT devices can't be upgraded this way. Phones show the new version after they restart; **Reload** later.
- **DID numbers**: a range `3100001000-999` is 3100001000 to 3100001999 (the end replaces the last digits); `3100001000-3100001999` works too, up to 10,000 numbers per range. Adding sends the trunk's whole list back with the new numbers. **Route** changes the inbound rule of a number that has one, or creates a rule shaped like the PBX's other DID rules. **Each to the extension in its last digits** sends 3100001101 to extension 101 (with 3 digits) and skips numbers without such an extension; the preview shows each number before anything is changed. Every change is read back from 3CX and reported. The web meeting bridge (the trunk 3CX tags `WM`) is left out, here and in the health check: its numbers are dial-in numbers for web meetings. On versions without tags the tool recognises it by *web meeting* in its gateway name or template.
- **Queue & ring group settings** and **Office hours** collect your changes first (marked in green); **Save** sends only the changed fields and reads them back. Office hours keep each department's own schedule type and *ignore holidays* setting; a department set to *all hours* or *never* in 3CX is named, because its periods have no effect there. Times are per day, such as `09:00-12:30, 13:00-17:30`; `24:00` is the end of the day.
- **Health check** and **Audio files** only read. A source the tool can't read is named at the top, and the other checks still run. Audio files doesn't look at call flow apps or users' voicemail greetings, so a file used only there shows as not used.
- **BLF keys**: 3CX keeps a user's whole key layout as one XML text (`Blfs`), so saving writes all keys of a user at once. Before writing, the tool reads the user again and skips users whose keys were changed in 3CX in the meantime; afterwards it reads everything again and reports what 3CX has. A layout the tool can't fully read is left alone, so nothing in it can get lost.
- **Copying BLF keys** gives each selected user the source's keys on the same buttons and replaces their own keys. A key that watches or dials the user's own extension can be removed with the next keys moving up one button, removed with that button left empty, or kept. In the editor, BLF and speed dial keys point at users only, and shared parking offers the parking spots already used on other phones. Phones show new keys after they are provisioned again; use **Reprovision** in Phone settings if a phone doesn't.
- **Rule order** is saved the way the 3CX console does it: rules move one place up or down at a time. The tool reads the order in 3CX first, makes the fewest moves needed, then reloads the rules and tells you if 3CX did not keep the order.
- **A user's department** is the one where the user has a real role. Departments with only the `observers` role, such as all the others for a system owner, are not counted. If several are left, the main department (`PrimaryGroupId`) is used.
- **Department** in the tester starts at the user's current one. Pick another to see which rule would apply after a move, next to the current result. This changes nothing in 3CX, unless you click **Move user to …** and confirm. A move keeps the user's role; the tool reads the user again afterwards and tells you if the result is not as expected.
- **Call flow apps** are system-wide and not in a department, so only rules for everyone or for their extension number apply.
- **Caller ID** in the tester follows the order 3CX documents: outbound rule, user, default caller ID of the trunk, main trunk number. It does not cover forwarded calls, or users who picked their own number in the 3CX app (3CX then skips the outbound rules). The trunk template or provider can also change the caller ID.
- **Import** matches departments and trunks by name and shows what doesn't match before anything is created. If none of a rule's departments match, the rule could apply to everyone; the check warns about this.
- **The tester is a simulation.** It takes the first rule, from top to bottom, whose prefix and length match, and whose extension or department matches. Emergency rules are checked first and only for the exact emergency number; they are always the first rows of the rule list. It never places a call and does not cover other 3CX settings that can block or change a call.

## API used

All calls go to `/xapi/v1` with a token from `POST /connect/token`. Requests use `$select`, `$expand` and `$filter` to fetch only the fields a tool needs, 100 records per page. When 3CX refuses a field (an older version), the newer tools leave that field out and say so. Your PBX serves the full API description at `/xapi/v1/swagger.yaml`; the field names here follow 3CX 20.0.10.

| Tool | Reads | Writes |
|---|---|---|
| Members | `Users`, `Groups`, `Queues`, `RingGroups` | `PATCH Queues`, `PATCH RingGroups` |
| User memberships | `Users`, `Groups`, `Queues`, `RingGroups`, status per queue from the web client connection (below) | `PATCH Users` (`QueueStatus`), login per queue over the web client connection |
| Phone settings | `Users` (`Phones`), `Groups`, `PhoneTemplates` | `PATCH Users` (`Phones`), `POST Users/Pbx.ReprovisionPhone` |
| Phone RPS | `SipDevices` (`Registrar`, `DN`) | `POST Users(id)/Pbx.ResendRps` |
| Router phones | `SipDevices` (`Registrar`, `DN`), `Users` (`Phones`), `Sbcs` (`Name`, `DisplayName`) if available | `PATCH Users` (`Phones`), `POST Users/Pbx.ReprovisionPhone` |
| BLF keys | `Users` (`Blfs`), `Groups` | `PATCH Users` (`Blfs`) |
| Outbound rules | `OutboundRules`, `Trunks`, `Groups` | `POST`, `PATCH`, `DELETE OutboundRules`, `POST OutboundRules/Pbx.MoveUpDown` |
| Tester | `OutboundRules`, `OutboundRules/Pbx.GetEmergencyOutboundRules()`, `Trunks`, `Groups`, `Users`, `Peers` (`CallFlowApps` on versions without `Peers`) | `PATCH Users` (`Groups`, `PrimaryGroupId`), only for **Move user** |
| Holidays | `Groups`, `Holidays` | `PATCH Groups` |
| Copy from a template user | `Users` (chosen fields, `ForwardingProfiles`), `Groups`, `Peers` | `PATCH Users` |
| Phone firmware | `SipDevices` (`Registrar`, `DN`), `Firmwares` | `POST SipDevices/Pbx.BulkUpdateFirmware` |
| Queue & ring group settings | `Queues`, `RingGroups`, `Peers`, `CustomPrompts` | `PATCH Queues`, `PATCH RingGroups` |
| DID numbers | `Trunks` (`DidNumbers`, `Tags`), `DidNumbers`, `InboundRules`, `Peers` | `PATCH Trunks` (`DidNumbers`), `POST`, `PATCH`, `DELETE InboundRules`, `PATCH Users` (`OutboundCallerID`) |
| Office hours | `Groups` (`Hours`, `BreakTime`) | `PATCH Groups` |
| Health check | `SipDevices`, `Users`, `Queues`, `RingGroups`, `Receptionists`, `InboundRules`, `DidNumbers`, `Trunks`, `Peers` | nothing |
| Audio files | `CustomPrompts`, `Queues`, `RingGroups`, `Receptionists`, `Groups`, `Holidays`, `MusicOnHoldSettings`, `ConferenceSettings`, `Playlists` | nothing |

**Status per queue** comes from the connection the 3CX web client uses, which is not documented. While User memberships is open, the tool opens a web client session for your own user (`POST /webclient/api/MyPhone/session`), sends one request to `/MyPhone/MPWebService.asmx` and reads the queue list and its changes from the websocket `/ws/webclient`. It sends another request only when you log users in to or out of one queue. It closes the connection when you leave the tool. If 3CX changes this connection, the tool goes on without the status per queue and says so.

A 3CX update can change these fields. If saving returns an error, make the same change in the 3CX console with DevTools open (F12 → Network) and compare the request. Try changes on a test PBX first, and export your outbound rules before bulk changes.

## Adding a tool

Add an entry to the `TOOLS` array with `id`, `group` (one of `TOOL_GROUPS`), `icon`, `title` and `mount(container, ctx)`.

- `icon` is a key of the `ICONS` object. For a new icon, add its SVG paths there (for example from Feather).
- `ctx` has `openTool(id)` to switch to another tool and `setTitle(text)` to change the window title.
- `mount` returns `{ isDirty() }`, so the window can warn about unsaved changes. Add `destroy()` to stop what the tool keeps running (such as a live connection) when it is closed.

## Disclaimer

Use at your own risk. Not affiliated with or endorsed by 3CX. Icons: [Feather](https://feathericons.com) (MIT).

## License

MIT