// Managed by broski setup
"use strict";

// FNV-1a 32-bit over the hostname's UTF-16 code units, as 8 lowercase hex digits.
// The server writes this tag into links and the desktop checks it.
/** @param {string} hostname */
function hostTag(hostname) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < hostname.length; i += 1) {
        hash ^= hostname.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, "0");
}

module.exports = { hostTag };
