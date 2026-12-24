# Changelog

All notable changes to 3CX Tools. Newest first. Tampermonkey installs a new version when the `@version` on `master` is higher than the installed one (see [Updates](README.md#updates)).

## 4.10.2 – 2026-12-24

### Changed
- **Router phones**: the columns end with Local IP, Provisioning, MAC address, and the number of phones and **Connection information** of each router are at the far right of its line.

## 4.10.1 – 2026-12-24

### Fixed
- **Router phones**: **Local IP** also works for phones behind a router. For those, 3CX registers `127.0.0.1` (the tunnel of the router), so the tool now takes the address 3CX saw when it detected the phone (`DeviceInfos`); hover over it to see when that was. A router that doesn't report its own address gets the one its phones connect to.

## 4.10.0 – 2026-12-24

### Added
- **Router phones**: a **Local IP** column with the address of each phone, and in the same column that of the router (phone) itself, also when its phones are folded. You can sort on it, search for an address, and export it. An address that is not a private one is marked *(public)*.

## 4.9.0 – 2026-12-24

### Added
- **Outbound rules**: emergency numbers can be put in order too: drag a row or use ↑ ↓, then **Save order**, with a preview and undo. This uses the same call as the 3CX console (`Pbx.MoveUpDown`). The **never used** mark follows the order on screen, so you can see the effect before saving.

- **Router phones**: **Connection information** per router: whether it is connected (also on its header), how long, latency, registered phones, calls, CPU, memory, disk, UDP, public and local IP, version, its router phone, and the provisioning link and authentication key (hidden until **Show**). Read from 3CX when the window opens. A router phone is now also matched to its router by its MAC address.

### Changed
- **Undo last change** after deleting an outbound rule or emergency number creates it again at the bottom and moves it back to its old place, with a priority no rule has.

## 4.8.0 – 2026-12-24

### Added
- **Outbound rules**: **emergency numbers** (3CX's System › Emergency page), picked with **Rules** at the top. New, Edit (also many at once, such as one trunk or caller ID for all), Duplicate (also one copy per department), Delete, Export and Import work on them as on outbound rules, with a preview, results and undo. The list marks an emergency number that is never used because one for everyone with the same number is above it, and the previews warn before creating one there, before extensions overlap, and before deleting the last emergency number for a number. The number length is set from the number. Their order is left to 3CX.

### Changed
- For development, the code is split into files in `src/`, which `build.js` puts together into `3cx-tools.user.js` (see [Development](README.md#development)). The installed script and its updates stay the same. `dev/3cx-tools-dev.user.js` runs your local build in Tampermonkey.

### Fixed
- **Users**: after clicking a cell, typing in **Search** no longer jumps into that cell. Leaving a cell keeps what was typed and leaves the focus where you clicked.

## 4.7.0 – 2026-12-24

### Added
- **DID numbers**: give numbers a name without going to each destination in 3CX. The **Name** column (was Rule) can be edited in place, and a column of names copied from Excel can be pasted into it. **Set name** names the ticked numbers at once, with one name or a pattern such as `{dest}` (the name of the user, queue or other destination the number goes to), `{ext}` and `{number}`. **Paste names** takes a list of numbers and names from Excel or a CSV. **Save names** shows a preview, changes only the name of each number's inbound rule, reads it back, and can be undone. A number needs a route before it can have a name.
- **DID numbers**: **Show: Changed names**, and search also finds names.

## 4.6.1 – 2026-12-23

### Fixed
- **Renumber** and **Duplicate** check that a new number has as many digits as the extensions of this PBX (3CX's extension number length), before anything is created. 3CX refuses other lengths ("Number: WARNINGS.INVALID").

## 4.6.0 – 2026-12-23

### Changed
- The tools are grouped per thing, with every action on its page:
  - **Users** (was Edit users) also has **Renumber** and **Delete unused**.
  - **Call handling** (was Queue & ring group settings) has queues, ring groups and now digital receptionists, with **Change setting**, **Copy settings**, **Duplicate**, **Renumber** and **Delete unused**. The agents or members count opens them in Queue & ring group members.
  - **Renumber extensions** is no longer a separate tool, and **Where is it used** is back to finding places and **Replace**.
- **Renumber** asks for the new numbers in one form that shows each old and new number and any problem, instead of a plan column in the list.

## 4.5.0 – 2026-12-23

### Added
- **Where is it used**: **Delete** also takes queues, ring groups and digital receptionists that nothing points to, next to users. **Undo last change** creates them again with the same number, settings and agents, members or keys.

## 4.4.0 – 2026-12-23

### Added
- **Renumber extensions**: also queues, ring groups and digital receptionists, picked under **Type**. It works the same way as for users: a new one is created with the settings, agents, members or keys of the old one, every place is pointed to it, and the old one is deleted last.
- **Renumber extensions**: duplicate queues, ring groups and digital receptionists with a new number and name, with or without their agents or members. **Undo last change** deletes the copy again.

### Changed
- **Renumber extensions** asks before you leave it with a plan that hasn't run.

## 4.3.0 – 2026-12-23

### Added
- **Where is it used**: delete users nothing uses. A user is only deleted when nothing points to it, it has no IP phone and it isn't registered with a phone or app; system owners and admins are left out. The tool reads every place again first. A copy of the users (without passwords) is saved first, and **Undo last change** creates them again with the same number, settings and logins.

## 4.2.0 – 2026-12-23

### Added
- **Audio files**: delete the files nothing uses, many at once. The tool reads every place again first, and deletes nothing when one of them can't be read (a part your 3CX version doesn't have doesn't count). Each file is downloaded first, so **Undo last change** can upload it again, and a ZIP file with them is saved too (you can turn that off).

### Changed
- **Renumber extensions** now does the work itself through the API, without exporting and importing a CSV file. Per user it creates a new user with the new number and the same settings, points everything to it, moves the phones, and deletes the old user only when all of that worked. You choose whether the users keep their passwords or get new ones with the welcome e-mail.

## 4.1.0 – 2026-12-23

### Added
- **Audio files**: upload many files at once. The preview shows the format of each file, and warns when it isn't what 3CX asks for (WAV, PCM, 8 kHz, 16 bit, mono). A file with a name that exists can replace the old one.
- **Audio files**: download the ticked files in one ZIP file.
- **Audio files**: rename files. 3CX can't rename a file, so the tool downloads it, uploads it under the new name, points every place that uses it to that name, and deletes the old file. **Undo last change** puts it all back.

## 4.0.0 – 2026-12-23

Every tool now works the same way, and there are four new tools. The major version changed because every tool's buttons and confirmations changed.

### Added
- **Edit users**: names, e-mail, mobile, outbound caller ID and department of all users in one sheet.
  - Click a cell to change it; Enter and Tab go to the next cell.
  - Paste a block of cells from Excel into a cell, or paste a list with column titles (English or Dutch), matched by extension number.
  - Set one value for all ticked users.
  - A new department keeps the user's role.
- **Where is it used**: every place that points to an extension, such as queue agents, ring group members, menu keys, forwarding rules, BLF keys and routes. It also shows the extensions nothing uses, and numbers that are used but don't exist. **Replace** points the places you pick to another extension. Type a number in the menu's search box to open it for that number.
- **Snapshot & compare**: save the configuration to a file, and compare two snapshots, a snapshot with the PBX now, or two PBXs. It never saves passwords or PINs, and saves users only when you tick them. It only compares: nothing is put back.
- **Renumber extensions**: 3CX can't change the number of a user, and advises to export, delete and import. This tool helps in three steps:
  1. Plan the new numbers and save a plan file with every place that points to the old numbers.
  2. Make the import file from 3CX's own export, with only the number column changed.
  3. After the import, put back the queue memberships, forwarding, BLF keys, routes and each user's own settings.

  It deletes nothing itself.
- **Copy settings** in **Queue & ring group settings**: make one queue or ring group the template, and copy chosen parts of its settings to others.
- **Undo last change** in every tool that changes something. It puts back what 3CX had before the last run, but leaves alone what was changed in 3CX since. The old values are kept in memory only, until you reload the page. Firmware upgrades, RPS requests and reprovisioning can't be undone.
- **Health check**: each finding links to the tool where you fix it, already filtered. **Back** returns to the health check.
- The menu has a line about each tool and a search box.

### Changed
- Before a bulk change, a preview lists every change with its current and new value. Long lists are no longer cut short, and you can export the preview as CSV. It replaces the browser's confirmation box.
- After a run, a results panel lists what went well and what didn't, with 3CX's own reason for each failure. **Copy** puts the results on the clipboard, and clicking an item finds it in the list.
- In every list you can click a column title to sort, show **Selected only** and **Export CSV**. A run can be stopped with **Stop**.
- Each tool remembers its filters and sort order while the browser tab is open. **Clear filters** resets them.
- Changes that could not be saved stay marked or selected, so the next **Save** tries them again.

## 3.12.1 – 2026-12-23

### Fixed
- **DID numbers** and **Health check** leave out the web meeting bridge trunk. Its numbers are dial-in numbers for web meetings, not DIDs to route. They no longer show in the DID list, in the trunk filter or under **Add numbers**, and no longer count as "DID numbers without a route". A note says how many numbers were left out.

## 3.12.0 – 2026-12-23

### Added
- **Health check**, read-only. It lists:
  - phones that are offline, have a firmware update, or have an expired RPS entry
  - users without an email address, or without a phone or app
  - queues without agents and ring groups without members
  - disabled users who are still in queues or ring groups
  - forwarding to external numbers
  - destinations that point to a number that doesn't exist
  - DID numbers without a route

  You can export the report as CSV.
- **Copy from a template user**: copy chosen settings of one user to many users. The settings are:
  - forwarding rules for every status
  - office hours and breaks
  - voicemail, options, app permissions, language
  - call recording

  If a forwarding rule points to the template user's own extension or voicemail, each user gets their own. Call recording is off by default.
- **Phone firmware**: see which phones have a firmware update and upgrade many at once, one phone at a time with a wait in between. You can stop a run at any point.
- **DID numbers**:
  - Add many numbers to a trunk with ranges such as `3100001000-999`.
  - Route many numbers at once, all to one destination or each to the extension in its last digits.
  - Optionally make each number the outbound caller ID of the user it goes to.
  - Remove routes.
- **Queue & ring group settings**: the settings of all queues or ring groups side by side, with one setting changed for many at once.
- **Office hours**: office hours and break times of all departments side by side. You can set or copy a week for many departments at once.
- **Audio files**: every uploaded audio file and where it is used. Shows the files nothing uses, and files that are used but missing from the list. You can export the list as CSV.
- The 3CX XAPI spec (`swagger.yaml`, 3CX 20.0.10.1821), included in the repository as a reference.

### Changed
- The window is larger, and the menu groups the tools under **Users**, **Phones**, **Call routing** and **Overview**.
- If an older 3CX version doesn't have a field, the new tools leave it out and say so.

## 3.11.1 – 2026-12-23

### Fixed
- **Router phones**: you can now tick phones that aren't behind a router yet and move them to one; their provisioning method changes to 3CX SBC. Phones set to SBC without a router chosen are no longer skipped. A phone that 3CX marks as a router itself is left alone.

### Added
- **Router phones**: a Provisioning column.

## 3.11.0 – 2026-12-23

### Added
- **Router phones**: move phones to another router phone or SBC. You can reprovision them afterwards so they use the new router right away.

## 3.10.0 – 2026-12-23

### Added
- **Router phones**: which phones are behind each router phone or SBC, and how many of them are online.

## 3.9.1 – 2026-12-23

### Added
- **Phone RPS**: a wait between phones, because the RPS server refuses requests that come too fast. Your choice is remembered.
- **Phone RPS**: **Stop** ends a run, and so does closing the tool. Phones that failed or were not sent stay selected.

## 3.9.0 – 2026-12-23

### Added
- **Phone RPS**: see until when each IP phone is registered with the RPS server of its maker, and register many phones again at once.

## 3.8.1 – 2026-12-22

### Fixed
- **Outbound rules**: saving the rule order works again. 3CX ignored a changed priority. The tool now moves rules one place up or down, as the 3CX console does, and reports whether 3CX kept the order.

## 3.8.0 – 2026-12-22

### Added
- **User memberships**: shows, live, whether each user is logged in to each queue. You can log users in to or out of a single queue.
- **BLF keys**: see every user's BLF keys, edit one user's keys, and copy one user's keys to many users.

### Changed
- **User memberships**: the global buttons are now **Log in to all queues** and **Log out of all queues**.

## 3.7.0 – 2026-12-22

### Added
- **Phone settings**: the provisioning settings of all users' IP phones side by side, changed for many phones at once. Selected phones can be reprovisioned.

## 3.6.2 – 2026-12-22

### Added
- Install link, and automatic updates from GitHub through Tampermonkey.

### Changed
- The README recommends limiting the script to your own PBX with Tampermonkey's **User matches** instead of editing `@match`, because an update replaces the code.

## 3.6.1 – 2026-12-22

First version in this repository. It has these tools: **Queue & ring group members**, **User memberships**, **Outbound rules**, **Outbound rule tester** and **Department holidays**.
