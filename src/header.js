// ==UserScript==
// @name         3CX Tools
// @namespace    https://github.com/78wesley/3cx-tools-script
// @version      4.10.0
// @description  Adds missing admin features to the 3CX V20 console: bulk queue/ring group members, user memberships with login status per queue, edit users in a sheet, copy settings from a template user, BLF keys, renumber and duplicate extensions, phone settings, firmware and RPS, phones per router phone, queue and ring group settings side by side, DID ranges, routing and names, office hours and holidays, outbound rules and emergency numbers manager, outbound rule tester, health check, where an extension is used, delete unused users, queues, ring groups and receptionists, audio files (usage, bulk upload, download, rename, delete unused), snapshot and compare. A preview before every bulk change, results, and undo
// @author       @78wesley
// @license      MIT
// @homepageURL  https://github.com/78wesley/3cx-tools-script
// @supportURL   https://github.com/78wesley/3cx-tools-script/issues
// @updateURL    https://raw.githubusercontent.com/78wesley/3cx-tools-script/master/3cx-tools.user.js
// @downloadURL  https://raw.githubusercontent.com/78wesley/3cx-tools-script/master/3cx-tools.user.js
// @match        https://*/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

// 3CX Tools
//  - Uses the XAPI (/xapi/v1) with a token from your existing admin console session.
//  - Only activates on the 3CX V20 admin console (#/office/...).
//  - Updates come from GitHub (@updateURL). An update replaces this file, so don't
//    edit "@match" here: limit the hosts in Tampermonkey instead (script → Settings →
//    User matches, e.g. https://pbx.example.com/*, and untick "Original matches").
//  - Built by build.js from the files in src/ (see Development in README.md): change
//    those, not this file.
