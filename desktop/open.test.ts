import { describe, expect, test } from "bun:test";
import open from "./open.js";
import { conversationLink } from "../plugin/links";

type SessionData = {
  id: string;
  title?: string;
  time: { created: number; archived?: number };
};

type ServerDef = {
  key: string;
  state?: string;
  current?: boolean;
  hostname?: string;
  pid?: number;
  info?: { hostname: string; pid: number } | "fail" | "throw" | "timeout";
  sessions?: Record<string, SessionData | "missing" | "fail" | "throw">;
  holdInfo?: Promise<void>;
};

type Call = {
  method: string;
  path: string;
  body: unknown;
  options: { server: string; timeout: number };
};

function makeHarness(servers: ServerDef[], options: { tab?: "ok" | "null" | "throw" } = {}) {
  const calls: Call[] = [];
  const opened: Array<{ server?: string; sessionId?: string }> = [];
  const toasts: Array<{ kind: string; title: string; description?: string }> = [];
  const byKey = new Map(servers.map((server) => [server.key, server]));

  const services = {
    Servers: {
      List: () =>
        servers.map((server) => ({
          key: server.key,
          name: server.key,
          state: server.state ?? "ready",
          isLocal: server.key === "local",
          current: server.current === true,
        })),
      Current: () => servers.find((server) => server.current)?.key ?? null,
    },
    Server: {
      RequestAsync: async (method: string, path: string, body: unknown, requestOptions: Call["options"]) => {
        calls.push({ method, path, body, options: requestOptions });
        const server = byKey.get(requestOptions.server);
        if (!server) throw new Error("unknown server");
        if (path === "/api/info") {
          if (server.holdInfo) await server.holdInfo;
          if (server.info === "throw") throw new Error("info failed");
          if (server.info === "timeout") return { ok: false, status: 0, text: "", error: "timeout" };
          if (server.info === "fail") return { ok: false, status: 500, text: "", error: "HTTP 500" };
          const info = server.info ?? { hostname: server.hostname!, pid: server.pid! };
          return { ok: true, status: 200, text: JSON.stringify(info), json: info };
        }
        if (path.startsWith("/api/session/")) {
          const id = path.slice("/api/session/".length);
          const session = server.sessions?.[id];
          if (session === "throw") throw new Error("session failed");
          if (session === "fail") return { ok: false, status: 500, text: "", error: "HTTP 500" };
          if (session === undefined || session === "missing") {
            return { ok: false, status: 404, text: JSON.stringify({ _tag: "NotFound" }), json: { _tag: "NotFound" } };
          }
          return { ok: true, status: 200, text: JSON.stringify({ data: session }), json: { data: session } };
        }
        throw new Error(`unexpected request ${method} ${path}`);
      },
    },
    Tabs: {
      Open: (spec: { server?: string; sessionId?: string }) => {
        opened.push(spec);
        if (options.tab === "throw") throw new Error("tab failed");
        if (options.tab === "null") return null;
        return `tab:${spec.server}:${spec.sessionId}`;
      },
    },
    Toast: {
      Error: (title: string, description?: string) => {
        toasts.push({ kind: "error", title, description });
        return {};
      },
      Info: (title: string, description?: string) => {
        toasts.push({ kind: "info", title, description });
        return {};
      },
      Success: (title: string, description?: string) => {
        toasts.push({ kind: "success", title, description });
        return {};
      },
      Show: (spec: { title: string; description?: string }) => {
        toasts.push({ kind: "show", title: spec.title, description: spec.description });
        return {};
      },
    },
  };

  return {
    services,
    calls,
    opened,
    toasts,
    handler: open.createLinkHandler(services),
  };
}

function link(sessionId: string, created: number, host: string) {
  return { href: `broski://conversation/${sessionId}?created=${created}&host=${host}` };
}

const HOST_A = open.hostTag("host-a");
const HOST_B = open.hostTag("host-b");
const HOST_SHARED = open.hostTag("shared-host");

function session(created: number, extra: Partial<SessionData> = {}): SessionData {
  return { id: "ses_shared", time: { created }, ...extra };
}

describe("host tags and links", () => {
  test("hosts hash FNV-1a over UTF-16 code units as 8 lowercase hex digits", () => {
    expect(open.hostTag("")).toBe("811c9dc5");
    expect(open.hostTag("a")).toBe("e40c292c");
    expect(open.hostTag("foobar")).toBe("bf9cf968");
    expect(open.hostTag("host-a")).toMatch(/^[0-9a-f]{8}$/);
  });

  test("opens links exactly as Broski writes them", () => {
    const hostname = "Büro-Mac.local";
    const href = conversationLink({ source: "ses_abc-1_Z", created: 1700000000000, hostname });
    expect(open.parseLink(href)).toEqual({
      sessionId: "ses_abc-1_Z", created: 1700000000000, host: open.hostTag(hostname),
    });
  });

  test("parses the fixed conversation link contract", () => {
    expect(open.parseLink(`broski://conversation/ses_abc-1_Z?created=1700000000000&host=${HOST_A}`)).toEqual({
      sessionId: "ses_abc-1_Z",
      created: 1700000000000,
      host: HOST_A,
    });
    expect(open.parseLink("broski://conversation/ses_abc?created=0&host=0123abcd")).toEqual({
      sessionId: "ses_abc",
      created: 0,
      host: "0123abcd",
    });
    for (const href of [
      "broski://",
      "broski://conversation/nope?created=1&host=0123abcd",
      "broski://conversation/ses_x?created=1",
      "broski://conversation/ses_x?host=0123abcd",
      "broski://conversation/ses_x?created=abc&host=0123abcd",
      "broski://conversation/ses_x?created=-1&host=0123abcd",
      "broski://conversation/ses_x?created=1&host=0123ABCD",
      "broski://conversation/ses_x?created=1&host=0123abc",
      "broski://conversation/ses_x?created=1&host=0123abcde",
      "broski://conversation/ses_x?created=1&host=0123abcd&extra=1",
      "broski://conversation/ses_x?host=0123abcd&created=1",
      "https://example.com/conversation/ses_x",
    ]) {
      expect(open.parseLink(href)).toBeNull();
    }
  });
});

describe("opening conversation links", () => {
  test("duplicate session ID on two servers opens the right one in both directions", async () => {
    const servers: ServerDef[] = [
      { key: "alpha", hostname: "host-a", pid: 11, sessions: { ses_shared: session(1700000000000, { title: "Alpha copy" }) } },
      { key: "beta", hostname: "host-b", pid: 22, sessions: { ses_shared: session(1700000000000, { title: "Beta copy" }) } },
    ];
    for (const [host, key] of [
      [HOST_A, "alpha"],
      [HOST_B, "beta"],
    ] as const) {
      const h = makeHarness(servers);
      await h.handler.open(link("ses_shared", 1700000000000, host));
      expect(h.opened).toEqual([{ server: key, sessionId: "ses_shared" }]);
      expect(h.toasts).toEqual([]);
      expect(
        h.calls
          .filter((call) => call.path === "/api/info")
          .map((call) => ({ method: call.method, server: call.options.server, timeout: call.options.timeout })),
      ).toEqual([
        { method: "GET", server: "alpha", timeout: 5 },
        { method: "GET", server: "beta", timeout: 5 },
      ]);
    }
  });

  test("same ID where the right server is unavailable opens nothing and never falls back", async () => {
    const variants: ServerDef[][] = [
      [
        { key: "right", state: "starting", hostname: "host-a", pid: 11, sessions: { ses_shared: session(1000) } },
        { key: "other", current: true, hostname: "host-b", pid: 22, sessions: { ses_shared: session(1000) } },
      ],
      [
        { key: "right", info: "timeout", hostname: "host-a", pid: 11, sessions: { ses_shared: session(1000) } },
        { key: "other", current: true, hostname: "host-b", pid: 22, sessions: { ses_shared: session(1000) } },
      ],
      [
        { key: "right", info: "throw", hostname: "host-a", pid: 11, sessions: { ses_shared: session(1000) } },
        { key: "other", current: true, hostname: "host-b", pid: 22, sessions: { ses_shared: session(1000) } },
      ],
      [
        { key: "right", hostname: "host-a", pid: 11, sessions: { ses_shared: "throw" } },
        { key: "other", current: true, hostname: "host-b", pid: 22, sessions: { ses_shared: session(1000) } },
      ],
    ];
    for (const servers of variants) {
      const h = makeHarness(servers);
      await h.handler.open(link("ses_shared", 1000, HOST_A));
      expect(h.opened).toEqual([]);
      expect(h.toasts.map((toast) => toast.kind)).toEqual(["error"]);
      expect(h.toasts.map((toast) => toast.title)).toEqual([open.MESSAGES.unavailable]);
    }
  });

  test("a link for a host with no connected server refuses without fallback", async () => {
    const h = makeHarness([
      { key: "other", current: true, hostname: "host-b", pid: 22, sessions: { ses_shared: session(1000) } },
    ]);
    await h.handler.open(link("ses_shared", 1000, HOST_A));
    expect(h.opened).toEqual([]);
    expect(h.toasts.map((toast) => toast.title)).toEqual([open.MESSAGES.unavailable]);
  });

  test("a verified match opens even when another server does not answer", async () => {
    const h = makeHarness([
      { key: "good", hostname: "host-a", pid: 11, sessions: { ses_shared: session(1000) } },
      { key: "down", state: "stopped", hostname: "host-b", pid: 22 },
      { key: "slow", info: "fail", hostname: "host-c", pid: 33 },
    ]);
    await h.handler.open(link("ses_shared", 1000, HOST_A));
    expect(h.opened).toEqual([{ server: "good", sessionId: "ses_shared" }]);
    expect(h.toasts).toEqual([]);
  });

  test("archived conversations are not opened", async () => {
    const h = makeHarness([
      {
        key: "only",
        hostname: "host-a",
        pid: 11,
        sessions: { ses_shared: { id: "ses_shared", time: { created: 1000, archived: 2000 } } },
      },
    ]);
    await h.handler.open(link("ses_shared", 1000, HOST_A));
    expect(h.opened).toEqual([]);
    expect(h.toasts.map((toast) => toast.title)).toEqual([open.MESSAGES.archived]);
  });

  test("a renamed conversation still opens", async () => {
    const h = makeHarness([
      {
        key: "only",
        hostname: "host-a",
        pid: 11,
        sessions: { ses_shared: session(1000, { title: "Completely different title" }) },
      },
    ]);
    await h.handler.open(link("ses_shared", 1000, HOST_A));
    expect(h.opened).toEqual([{ server: "only", sessionId: "ses_shared" }]);
    expect(h.toasts).toEqual([]);
  });

  test("a missing session is reported as no longer there", async () => {
    for (const sessions of [{}, { ses_shared: "missing" as const }]) {
      const h = makeHarness([{ key: "only", hostname: "host-a", pid: 11, sessions }]);
      await h.handler.open(link("ses_shared", 1000, HOST_A));
      expect(h.opened).toEqual([]);
      expect(h.toasts.map((toast) => toast.title)).toEqual([open.MESSAGES.gone]);
    }
  });

  test("a created mismatch is reported as no longer there", async () => {
    const h = makeHarness([
      { key: "only", hostname: "host-a", pid: 11, sessions: { ses_shared: session(1001) } },
    ]);
    await h.handler.open(link("ses_shared", 1000, HOST_A));
    expect(h.opened).toEqual([]);
    expect(h.toasts.map((toast) => toast.title)).toEqual([open.MESSAGES.gone]);
  });

  test("two distinct matches refuse to open anything", async () => {
    const h = makeHarness([
      { key: "one", hostname: "shared-host", pid: 1, sessions: { ses_shared: session(1000) } },
      { key: "two", hostname: "shared-host", pid: 2, sessions: { ses_shared: session(1000) } },
    ]);
    await h.handler.open(link("ses_shared", 1000, HOST_SHARED));
    expect(h.opened).toEqual([]);
    expect(h.toasts.map((toast) => toast.title)).toEqual([open.MESSAGES.multiple]);
  });

  test("the same service listed twice opens once, preferring local then current", async () => {
    const local = makeHarness([
      { key: "remote-url", current: true, hostname: "host-a", pid: 7, sessions: { ses_shared: session(1000) } },
      { key: "local", hostname: "host-a", pid: 7, sessions: { ses_shared: session(1000) } },
    ]);
    await local.handler.open(link("ses_shared", 1000, HOST_A));
    expect(local.opened).toEqual([{ server: "local", sessionId: "ses_shared" }]);
    expect(local.calls.filter((call) => call.path === "/api/session/ses_shared")).toHaveLength(1);
    expect(local.toasts).toEqual([]);

    const current = makeHarness([
      { key: "one", hostname: "host-b", pid: 8, sessions: { ses_shared: session(1000) } },
      { key: "two", current: true, hostname: "host-b", pid: 8, sessions: { ses_shared: session(1000) } },
    ]);
    await current.handler.open(link("ses_shared", 1000, HOST_B));
    expect(current.opened).toEqual([{ server: "two", sessionId: "ses_shared" }]);
    expect(current.calls.filter((call) => call.path === "/api/session/ses_shared")).toHaveLength(1);
    expect(current.toasts).toEqual([]);
  });

  test("malformed broski links are matched, rejected with an error toast and never sent onward", async () => {
    for (const href of [
      "broski://",
      "broski://conversation/ses_x?created=1",
      "broski://conversation/ses_x?host=0123abcd",
      "broski://conversation/bad?created=1&host=0123abcd",
      "broski://conversation/ses_x?created=abc&host=0123abcd",
      "broski://conversation/ses_x?created=1&host=ABCDEF12",
      "broski://conversation/ses_x?created=1&host=abcdef12&extra=1",
      "broski://something-else",
    ]) {
      const h = makeHarness([]);
      const malformed = { href };
      expect(h.handler.match(malformed)).toBe(true);
      await h.handler.open(malformed);
      expect(h.calls).toEqual([]);
      expect(h.opened).toEqual([]);
      expect(h.toasts.map((toast) => toast.kind)).toEqual(["error"]);
      expect(h.toasts.map((toast) => toast.title)).toEqual([open.MESSAGES.malformed]);
    }

    const h = makeHarness([]);
    for (const href of [
      "https://example.com",
      "broski:/conversation/ses_x?created=1&host=abcdef12",
      "BROSKI://conversation/ses_x?created=1&host=abcdef12",
      "opencode://session/ses_x",
      "file:///tmp/example",
      "",
    ]) {
      expect(h.handler.match({ href })).toBe(false);
    }
  });

  test("Tabs.Open returning null or throwing reports that the conversation could not be opened", async () => {
    for (const tab of ["null", "throw"] as const) {
      const h = makeHarness(
        [{ key: "only", hostname: "host-a", pid: 11, sessions: { ses_shared: session(1000) } }],
        { tab },
      );
      await h.handler.open(link("ses_shared", 1000, HOST_A));
      expect(h.opened).toEqual([{ server: "only", sessionId: "ses_shared" }]);
      expect(h.toasts.map((toast) => toast.kind)).toEqual(["error"]);
      expect(h.toasts.map((toast) => toast.title)).toEqual([open.MESSAGES.openFailed]);
    }
  });

  test("a repeated click on the same link while one is in flight is ignored", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = makeHarness([
      { key: "only", hostname: "host-a", pid: 11, sessions: { ses_shared: session(1000) }, holdInfo: gate },
    ]);
    const conversation = link("ses_shared", 1000, HOST_A);
    const first = h.handler.open(conversation);
    const second = h.handler.open(conversation);
    expect(second).toBeUndefined();
    expect(h.calls.filter((call) => call.path === "/api/info")).toHaveLength(1);
    release();
    await first;
    expect(h.opened).toEqual([{ server: "only", sessionId: "ses_shared" }]);
    expect(h.toasts).toEqual([]);

    await h.handler.open(conversation);
    expect(h.opened).toHaveLength(2);
  });
});
