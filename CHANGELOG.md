# Changelog

All notable changes to 3CX Tools. Newest first. Tampermonkey installs a new version when the `@version` on `master` is higher than the installed one (see [Updates](README.md#updates)).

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
