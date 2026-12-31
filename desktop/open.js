// Managed by broski setup
"use strict";

const LINK_SCHEME = "broski://";
const LINK_PATTERN = /^broski:\/\/conversation\/(ses_[A-Za-z0-9_-]+)\?created=([0-9]+)&host=([0-9a-f]{8})$/;
const REQUEST_TIMEOUT_SECONDS = 5;

const MESSAGES = {
    malformed: "This Broski link is not valid.",
    archived: "This conversation is archived.",
    openFailed: "This conversation could not be opened.",
    multiple: "This conversation exists on more than one server.",
    unavailable: "This conversation's server is unavailable or not connected in OpenCode.",
    gone: "This conversation is no longer there.",
};

function matchesLink(link) {
    return Boolean(link) && typeof link.href === "string" && link.href.startsWith(LINK_SCHEME);
}

function parseLink(href) {
    if (typeof href !== "string") return null;
    const match = LINK_PATTERN.exec(href);
    if (!match || match[0] !== href) return null;
    const created = Number(match[2]);
    if (!Number.isFinite(created) || Math.floor(created) !== created || created < 0) return null;
    return { sessionId: match[1], created, host: match[3] };
}

// FNV-1a 32-bit over the hostname's UTF-16 code units, as 8 lowercase hex digits.
function hostTag(hostname) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < hostname.length; i += 1) {
        hash ^= hostname.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, "0");
}

function toastError(services, message) {
    services.Toast.Error(message);
}

function pickPreferred(services, group) {
    const local = group.find((entry) => entry.key === "local");
    if (local) return local;
    const current = group.find((entry) => entry.current);
    if (current) return current;
    let currentKey = null;
    try {
        currentKey = typeof services.Servers.Current === "function" ? services.Servers.Current() : null;
    } catch (error) {
        currentKey = null;
    }
    if (typeof currentKey === "string") {
        const match = group.find((entry) => entry.key === currentKey);
        if (match) return match;
    }
    return group[0];
}

async function requestInfo(services, server) {
    try {
        const response = await services.Server.RequestAsync(
            "GET",
            "/api/info",
            undefined,
            { server: server.key, timeout: REQUEST_TIMEOUT_SECONDS },
        );
        if (!response || !response.ok) return { failed: true };
        const info = response.json;
        if (
            !info ||
            typeof info !== "object" ||
            typeof info.hostname !== "string" ||
            typeof info.pid !== "number" ||
            !Number.isFinite(info.pid)
        ) {
            return { failed: true };
        }
        return {
            failed: false,
            entry: {
                key: server.key,
                current: server.current === true,
                hostname: info.hostname,
                pid: info.pid,
            },
        };
    } catch (error) {
        return { failed: true };
    }
}

async function requestSession(services, entry, parsed) {
    try {
        const response = await services.Server.RequestAsync(
            "GET",
            `/api/session/${parsed.sessionId}`,
            undefined,
            { server: entry.key, timeout: REQUEST_TIMEOUT_SECONDS },
        );
        if (!response) return { failed: true };
        if (!response.ok) {
            if (response.status === 404) return { answered: true };
            return { failed: true };
        }
        const data = response.json && response.json.data;
        if (!data || typeof data !== "object") return { answered: true };
        if (data.id !== parsed.sessionId) return { answered: true };
        const time = data.time;
        if (!time || typeof time !== "object") return { answered: true };
        if (time.created !== parsed.created) return { answered: true };
        const archived = time.archived !== undefined && time.archived !== null;
        return { verified: true, key: entry.key, archived };
    } catch (error) {
        return { failed: true };
    }
}

async function resolveTarget(services, parsed) {
    let servers;
    try {
        servers = services.Servers.List();
    } catch (error) {
        return { kind: "unavailable" };
    }
    if (!Array.isArray(servers)) return { kind: "unavailable" };

    let unavailable = false;
    const ready = [];
    for (const server of servers) {
        if (!server || typeof server.key !== "string") {
            unavailable = true;
            continue;
        }
        if (server.state !== "ready") {
            unavailable = true;
            continue;
        }
        ready.push(server);
    }

    const infoResults = await Promise.all(ready.map((server) => requestInfo(services, server)));
    const matching = [];
    for (const result of infoResults) {
        if (result.failed) {
            unavailable = true;
            continue;
        }
        if (hostTag(result.entry.hostname) !== parsed.host) continue;
        matching.push(result.entry);
    }
    if (matching.length === 0) return { kind: "unavailable" };

    // Entries naming the same service (same hostname and pid) collapse to one entry.
    const groups = new Map();
    for (const entry of matching) {
        const serviceKey = `${entry.hostname}\u0000${entry.pid}`;
        let group = groups.get(serviceKey);
        if (!group) {
            group = [];
            groups.set(serviceKey, group);
        }
        group.push(entry);
    }
    const targets = [];
    for (const group of groups.values()) targets.push(pickPreferred(services, group));

    const sessionResults = await Promise.all(
        targets.map((entry) => requestSession(services, entry, parsed)),
    );
    const verified = [];
    for (const result of sessionResults) {
        if (result.verified) verified.push(result);
        else if (result.failed) unavailable = true;
    }

    if (verified.length > 1) return { kind: "multiple" };
    if (verified.length === 1) {
        return { kind: verified[0].archived ? "archived" : "open", key: verified[0].key };
    }
    if (unavailable) return { kind: "unavailable" };
    return { kind: "gone" };
}

async function openLink(services, link) {
    const parsed = parseLink(link && link.href);
    if (!parsed) {
        toastError(services, MESSAGES.malformed);
        return;
    }
    let outcome;
    try {
        outcome = await resolveTarget(services, parsed);
    } catch (error) {
        outcome = { kind: "unavailable" };
    }
    if (outcome.kind === "unavailable") {
        toastError(services, MESSAGES.unavailable);
        return;
    }
    if (outcome.kind === "gone") {
        toastError(services, MESSAGES.gone);
        return;
    }
    if (outcome.kind === "multiple") {
        toastError(services, MESSAGES.multiple);
        return;
    }
    if (outcome.kind === "archived") {
        toastError(services, MESSAGES.archived);
        return;
    }
    if (outcome.kind === "open") {
        let tab = null;
        try {
            tab = services.Tabs.Open({ server: outcome.key, sessionId: parsed.sessionId });
        } catch (error) {
            tab = null;
        }
        if (!tab) toastError(services, MESSAGES.openFailed);
    }
}

function createLinkHandler(services) {
    const inFlight = new Set();

    function match(link) {
        return matchesLink(link);
    }

    function open(link) {
        const href = link && typeof link.href === "string" ? link.href : "";
        if (inFlight.has(href)) return;
        inFlight.add(href);
        return (async () => {
            try {
                await openLink(services, link);
            } finally {
                inFlight.delete(href);
            }
        })();
    }

    return { id: "conversation", match, open };
}

module.exports = {
    LINK_SCHEME,
    MESSAGES,
    matchesLink,
    parseLink,
    hostTag,
    openLink,
    createLinkHandler,
};
