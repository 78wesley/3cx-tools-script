// ==UserScript==
// @name         3CX Tools (development)
// @namespace    https://github.com/78wesley/3cx-tools-script/dev
// @version      1.0.0
// @description  Runs your local build of 3CX Tools instead of the version from GitHub, for development
// @match        https://*/*
// @grant        none
// @run-at       document-idle
// @require      file:///C:/3cx-tools-dev/3cx-tools.user.js
// ==/UserScript==

// How to use it (see "Development" in README.md):
//  1. In Chrome or Edge, open the extensions page, click Details at Tampermonkey and turn on "Allow access to file URLs".
//  2. Change the @require line above to where your build is, then paste this whole file into a new Tampermonkey script:
//       - build in Windows, or copied there:  file:///C:/3cx-tools-dev/3cx-tools.user.js
//         (in WSL: node build.js --watch --copy-to /mnt/c/3cx-tools-dev/3cx-tools.user.js)
//       - the build in WSL itself:  file://wsl.localhost/<distro>/home/<you>/<path>/3cx-tools-script/3cx-tools.user.js
//  3. Turn off the 3CX Tools script installed from GitHub while you use this one: with both on, the one that runs first
//     draws the button and the other does nothing.
//  4. Run node build.js --watch while you work, and reload the 3CX console to get your changes. If Tampermonkey keeps an
//     old copy of the file, set Settings → Externals → Update interval to Always.
// The code is all in the file that @require loads; this script itself does nothing.
