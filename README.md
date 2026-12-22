# 3CX Tools

[![Install with Tampermonkey](https://img.shields.io/badge/Install-Tampermonkey-00485B?logo=tampermonkey&logoColor=white)](https://raw.githubusercontent.com/78wesley/3cx-tools-script/master/3cx-tools.user.js)

A Tampermonkey userscript that adds missing bulk configuration features to the **3CX V20** admin console. A small pencil icon in the bottom-right corner opens the menu.

| Tool | What it does |
|---|---|
| **Queue & ring group members** | Add or remove many users at once. Filter on department, phone, registration, name or number prefix (`1xx`). |
| **User memberships** | See which queues and ring groups each user is in, find users without any, and log users in to or out of their queues. |
| **Phone settings** | See the provisioning settings of every user's IP phone side by side (transfer type, screensaver and backlight timeout, power LED, language, time zone, date and time format, ring tones), change them for many phones at once, and reprovision phones. |
| **Outbound rules** | Create, edit, multi edit, duplicate, reorder and delete rules. Export and import them, also between PBXes. |
| **Outbound rule tester** | Enter a number and an extension (user, call flow app, queue, ring group or digital receptionist) to see which rule applies, what each trunk dials, which caller ID is used, and why other rules don't match. |
| **Department holidays** | Edit holidays for all departments in one matrix and copy them between departments. |

It uses your existing admin session, asks for confirmation before bulk changes, and has a light, dark and automatic theme. Internal `___FAVORITES___` departments are filtered out.

## Installation

1. Install [Tampermonkey](https://www.tampermonkey.net/).
2. In Chrome or Edge, turn on **Allow User Scripts** in the extension details.
3. Click **[Install with Tampermonkey](https://raw.githubusercontent.com/78wesley/3cx-tools-script/master/3cx-tools.user.js)**. Tampermonkey opens and offers to install the script.
4. Recommended: limit the script to your own PBX hostnames. In the Tampermonkey dashboard, open the script, go to **Settings**, add your hosts under **User matches** (for example `https://pbx.example.com/*`) and untick **Original matches**. Don't edit `@match` in the code itself: an update replaces the code and would undo that.

### Updates

Tampermonkey checks GitHub for a new version (once a day by default, or right away via **Utilities → Check for userscript updates**). It installs an update when the `@version` in `3cx-tools.user.js` on `master` is higher than the installed one.

The script only starts on pages of the 3CX admin console (URLs with `#/office/...`). On other sites it does nothing, and it only ever talks to the site it runs on.

## Good to know

- **Queue login/logout** sets the user's overall queue status, so it applies to all queues of that user.
- **Phone settings** only offers the values that the template of each phone allows. When the selected phones use different templates, a value that some of them don't support is marked *not on all models*, and those phones are left as they are. If the templates can't be read, only values that phones with the same template already use are offered.
- **Saving phone settings** reads each user again and sends the user's complete phone list back with only the marked settings changed, as the 3CX API has no way to change one phone on its own. Afterwards the tool reads everything again and tells you which phones don't have the new settings yet; those stay marked.
- **Reprovision** asks 3CX to send the phone its configuration again. Use it when a phone doesn't pick up a change. Some phones restart to apply it, which ends calls in progress.
- **Rule order** is saved by changing each rule's `Priority`. The tool then reloads the rules and tells you if 3CX did not keep the order.
- **A user's department** is the one where the user has a real role. Departments with only the `observers` role, such as all the others for a system owner, are not counted. If several are left, the main department (`PrimaryGroupId`) is used.
- **Department** in the tester starts at the user's current one. Pick another to see which rule would apply after a move, next to the current result. This changes nothing in 3CX, unless you click **Move user to …** and confirm. A move keeps the user's role; the tool reads the user again afterwards and tells you if the result is not as expected.
- **Call flow apps** are system-wide and not in a department, so only rules for everyone or for their extension number apply.
- **Caller ID** in the tester follows the order 3CX documents: outbound rule, user, default caller ID of the trunk, main trunk number. It does not cover forwarded calls, or users who picked their own number in the 3CX app (3CX then skips the outbound rules). The trunk template or provider can also change the caller ID.
- **Import** matches departments and trunks by name and shows what doesn't match before anything is created. If none of a rule's departments match, the rule could apply to everyone; the check warns about this.
- **The tester is a simulation.** It takes the first rule, from top to bottom, whose prefix and length match, and whose extension or department matches. Emergency rules are checked first and only for the exact emergency number; they are always the first rows of the rule list. It never places a call and does not cover other 3CX settings that can block or change a call.

## API used

All calls go to `/xapi/v1` with a token from `POST /connect/token`. Requests use `$select`, `$expand` and `$filter` to fetch only the fields a tool needs, 100 records per page. Your PBX serves the full API description at `/xapi/v1/swagger.yaml`.

| Tool | Reads | Writes |
|---|---|---|
| Members | `Users`, `Groups`, `Queues`, `RingGroups` | `PATCH Queues`, `PATCH RingGroups` |
| User memberships | `Users`, `Groups`, `Queues`, `RingGroups` | `PATCH Users` (`QueueStatus`) |
| Phone settings | `Users` (`Phones`), `Groups`, `PhoneTemplates` | `PATCH Users` (`Phones`), `POST Users/Pbx.ReprovisionPhone` |
| Outbound rules | `OutboundRules`, `Trunks`, `Groups` | `POST`, `PATCH`, `DELETE OutboundRules` |
| Tester | `OutboundRules`, `OutboundRules/Pbx.GetEmergencyOutboundRules()`, `Trunks`, `Groups`, `Users`, `Peers` (`CallFlowApps` on versions without `Peers`) | `PATCH Users` (`Groups`, `PrimaryGroupId`), only for **Move user** |
| Holidays | `Groups`, `Holidays` | `PATCH Groups` |

A 3CX update can change these fields. If saving returns an error, make the same change in the 3CX console with DevTools open (F12 → Network) and compare the request. Try changes on a test PBX first, and export your outbound rules before bulk changes.

## Adding a tool

Add an entry to the `TOOLS` array with `id`, `icon`, `title` and `mount(container, ctx)`.

- `icon` is a key of the `ICONS` object. For a new icon, add its SVG paths there (for example from Feather).
- `ctx` has `openTool(id)` to switch to another tool and `setTitle(text)` to change the window title.
- `mount` returns `{ isDirty() }`, so the window can warn about unsaved changes.

## Disclaimer

Use at your own risk. Not affiliated with or endorsed by 3CX. Icons: [Feather](https://feathericons.com) (MIT).

## License

MIT