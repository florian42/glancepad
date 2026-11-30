// Read detection for a Claude Desktop session. The app writes
// `lastFocusedAt` to its session record when the user selects the
// session: see research/claude-desktop-sessions.md, section 4.

import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createReadWatch,
  desktopStoreDir,
  readLastFocusedAt,
  readSelectedDesktopSession,
} from "../src/focus/index.js";

const HOST = "local_01234567-89ab-4cde-8f01-23456789abcd";
const OTHER = "local_11111111-89ab-4cde-8f01-23456789abcd";
let dir: string | undefined;

afterEach(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("desktopStoreDir", () => {
  it("is below the configuration directory on Linux", () => {
    expect(desktopStoreDir({ HOME: "/home/u" }, "linux")).toBe(
      "/home/u/.config/Claude/claude-code-sessions",
    );
    expect(
      desktopStoreDir({ HOME: "/home/u", XDG_CONFIG_HOME: "/x" }, "linux"),
    ).toBe("/x/Claude/claude-code-sessions");
  });

  it("is below Application Support on macOS", () => {
    expect(desktopStoreDir({ HOME: "/Users/u" }, "darwin")).toBe(
      "/Users/u/Library/Application Support/Claude/claude-code-sessions",
    );
  });
});

describe("readLastFocusedAt", () => {
  it("reads the time from the record, two directories down", async () => {
    dir = await mkdtemp(join(tmpdir(), "glancepad-"));
    await mkdir(join(dir, "account", "organization"), { recursive: true });
    await writeFile(
      join(dir, "account", "organization", `${HOST}.json`),
      JSON.stringify({ sessionId: HOST, lastFocusedAt: 1796034845057 }),
    );
    expect(await readLastFocusedAt(HOST, dir)).toBe(1796034845057);
  });

  it("returns nothing for no record, a bad record, and a bad id", async () => {
    dir = await mkdtemp(join(tmpdir(), "glancepad-"));
    await mkdir(join(dir, "a", "o"), { recursive: true });
    await writeFile(join(dir, "a", "o", `${HOST}.json`), "not json");
    await writeFile(
      join(dir, "a", "o", `${OTHER}.json`),
      JSON.stringify({ lastFocusedAt: "soon" }),
    );
    expect(await readLastFocusedAt(HOST, dir)).toBeUndefined();
    expect(await readLastFocusedAt(OTHER, dir)).toBeUndefined();
    expect(await readLastFocusedAt("../../x", dir)).toBeUndefined();
    expect(await readLastFocusedAt(HOST, join(dir, "absent"))).toBeUndefined();
  });
});

describe("createReadWatch", () => {
  const session = { sessionId: "s1", hostSessionId: HOST };

  const watchWith = (times: Map<string, number | undefined>) => {
    const read: string[] = [];
    const watch = createReadWatch({
      focusedAt: async (id) => times.get(id),
      markRead: (sessionId) => {
        read.push(sessionId);
      },
    });
    return { watch, read };
  };

  it("marks a session as read when the app selects it later", async () => {
    const times = new Map([[HOST, 100]]);
    const { watch, read } = watchWith(times);
    await watch.check([session]);
    await watch.check([session]);
    expect(read).toEqual([]);

    times.set(HOST, 200);
    await watch.check([session]);
    expect(read).toEqual(["s1"]);
  });

  it("ignores a selection from before the session became unread", async () => {
    const times = new Map([[HOST, 100]]);
    const { watch, read } = watchWith(times);
    await watch.check([session]);
    // The session works again, then becomes unread a second time.
    times.set(HOST, 200);
    await watch.check([]);
    await watch.check([session]);
    expect(read).toEqual([]);
  });

  it("waits while the record has no time", async () => {
    const times = new Map<string, number | undefined>([[HOST, undefined]]);
    const { watch, read } = watchWith(times);
    await watch.check([session]);
    times.set(HOST, 100);
    await watch.check([session]);
    expect(read).toEqual([]);
    times.set(HOST, 200);
    await watch.check([session]);
    expect(read).toEqual(["s1"]);
  });
});

describe("readSelectedDesktopSession", () => {
  const record = async (
    root: string,
    id: string,
    lastFocusedAt: number | undefined,
    writtenAtMs: number,
  ) => {
    const file = join(root, "a", "o", `${id}.json`);
    await writeFile(file, JSON.stringify({ sessionId: id, lastFocusedAt }));
    await utimes(file, writtenAtMs / 1000, writtenAtMs / 1000);
  };

  it("returns the session with the latest selection", async () => {
    dir = await mkdtemp(join(tmpdir(), "glancepad-"));
    await mkdir(join(dir, "a", "o"), { recursive: true });
    // OTHER was written later, but HOST was selected later.
    await record(dir, HOST, 5000, 6000);
    await record(dir, OTHER, 3000, 9000);
    await writeFile(join(dir, "a", "o", "notes.json"), "{}");
    expect(await readSelectedDesktopSession(dir)).toBe(HOST);
  });

  it("returns nothing with no record that has a time", async () => {
    dir = await mkdtemp(join(tmpdir(), "glancepad-"));
    await mkdir(join(dir, "a", "o"), { recursive: true });
    await record(dir, HOST, undefined, 6000);
    expect(await readSelectedDesktopSession(dir)).toBeUndefined();
    expect(
      await readSelectedDesktopSession(join(dir, "absent")),
    ).toBeUndefined();
  });
});

describe("createReadWatch, with the selected session and the app focus", () => {
  const session = { sessionId: "s1", hostSessionId: HOST };

  const watchWith = (state: { selected?: string; appFocused: boolean }) => {
    const read: string[] = [];
    let asked = 0;
    const watch = createReadWatch({
      focusedAt: async () => 100,
      selected: async () => {
        asked += 1;
        return state.selected;
      },
      appFocused: async () => state.appFocused,
      markRead: (sessionId) => {
        read.push(sessionId);
      },
    });
    return { watch, read, asked: () => asked };
  };

  it("marks the selected session as read while the app has focus", async () => {
    const { watch, read } = watchWith({ selected: HOST, appFocused: true });
    await watch.check([session]);
    expect(read).toEqual(["s1"]);
  });

  it("waits until the app gets focus", async () => {
    const state = { selected: HOST, appFocused: false };
    const { watch, read } = watchWith(state);
    await watch.check([session]);
    expect(read).toEqual([]);
    state.appFocused = true;
    await watch.check([session]);
    expect(read).toEqual(["s1"]);
  });

  it("leaves a session that is not the selected one", async () => {
    const { watch, read } = watchWith({ selected: OTHER, appFocused: true });
    await watch.check([session]);
    await watch.check([session]);
    expect(read).toEqual([]);
  });

  it("asks nothing with no unread session", async () => {
    const { watch, asked } = watchWith({ selected: HOST, appFocused: true });
    await watch.check([]);
    expect(asked()).toBe(0);
  });
});
