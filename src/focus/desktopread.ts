// Read detection for a Claude Desktop session. The app writes the
// time `lastFocusedAt` to its session record when the user selects
// the session. A later time than the first one that the watch saw
// means that the user looked at the session. The field is an internal
// detail of the app: see research/claude-desktop-sessions.md,
// section 4. When the field is absent, no session is marked as read.
//
// A second rule covers a turn that ends while the user looks at the
// session: the session with the latest time is the selected one, and
// it is read while the app window has focus.

import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseHostSessionId } from "./desktop.js";

/**
 * The directory where the Claude Desktop app keeps its session
 * records. The Linux path was read on a real machine. The macOS path
 * is the usual one for such an app, and it is not verified.
 */
export function desktopStoreDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const home = env.HOME ?? homedir();
  const config =
    platform === "darwin"
      ? join(home, "Library", "Application Support")
      : (env.XDG_CONFIG_HOME ?? join(home, ".config"));
  return join(config, "Claude", "claude-code-sessions");
}

const entries = async (dir: string): Promise<string[]> => {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
};

const lastFocusedAtOf = async (file: string): Promise<number | undefined> => {
  try {
    const record: unknown = JSON.parse(await readFile(file, "utf8"));
    if (typeof record !== "object" || record === null) return undefined;
    const at = (record as Record<string, unknown>).lastFocusedAt;
    return typeof at === "number" ? at : undefined;
  } catch {
    return undefined;
  }
};

/** All record directories: `<root>/<account>/<organization>`. */
const recordDirs = async (root: string): Promise<string[]> => {
  const dirs: string[] = [];
  for (const account of await entries(root)) {
    for (const organization of await entries(join(root, account))) {
      dirs.push(join(root, account, organization));
    }
  }
  return dirs;
};

/**
 * Reads when the user last selected a session in the app, in
 * milliseconds. The record is at `<root>/<account>/<organization>/
 * <id>.json`. Returns `undefined` for no record and for any failure.
 */
export async function readLastFocusedAt(
  hostSessionId: string,
  root: string = desktopStoreDir(),
): Promise<number | undefined> {
  // The id becomes a file name, so the shape check is the guard.
  const id = parseHostSessionId(hostSessionId);
  if (id === undefined) return undefined;
  for (const dir of await recordDirs(root)) {
    const at = await lastFocusedAtOf(join(dir, `${id}.json`));
    if (at !== undefined) return at;
  }
  return undefined;
}

/**
 * Returns the session that the user selected last in the app: the
 * record with the latest `lastFocusedAt`. The app does not record
 * that the user left a session for a different view, so this session
 * is possibly not on the screen.
 *
 * A record is large. The app writes the time into the file, so a
 * file that was written before the best time cannot contain a later
 * time. The read thus stops early, usually after one or two files.
 */
export async function readSelectedDesktopSession(
  root: string = desktopStoreDir(),
): Promise<string | undefined> {
  const files: { id: string; file: string; writtenAtMs: number }[] = [];
  for (const dir of await recordDirs(root)) {
    for (const name of await entries(dir)) {
      const id = parseHostSessionId(name.replace(/\.json$/, ""));
      if (id === undefined || !name.endsWith(".json")) continue;
      try {
        const file = join(dir, name);
        files.push({ id, file, writtenAtMs: (await stat(file)).mtimeMs });
      } catch {
        // The app removed the record between the two calls.
      }
    }
  }
  files.sort((a, b) => b.writtenAtMs - a.writtenAtMs);
  let best: { id: string; at: number } | undefined;
  for (const { id, file, writtenAtMs } of files) {
    if (best !== undefined && writtenAtMs < best.at) break;
    const at = await lastFocusedAtOf(file);
    if (at !== undefined && (best === undefined || at > best.at)) {
      best = { id, at };
    }
  }
  return best?.id;
}

/** One unread session of the Claude Desktop app. */
export interface UnreadDesktopSession {
  readonly sessionId: string;
  readonly hostSessionId: string;
}

export interface ReadWatchOptions {
  /** When the user last selected this session in the app. */
  readonly focusedAt: (hostSessionId: string) => Promise<number | undefined>;
  /**
   * The session that the user selected last in the app. Together
   * with `appFocused`, it marks a session as read while the user
   * looks at it. Without both, only a new selection does.
   */
  readonly selected?: () => Promise<string | undefined>;
  /** True while the window of the app has the focus. */
  readonly appFocused?: () => Promise<boolean>;
  /** Applies the mark-as-read rule to one session. */
  readonly markRead: (sessionId: string) => Promise<void> | void;
}

export interface ReadWatch {
  /**
   * Looks at each unread session once. Call it at an interval, each
   * time with all sessions that are unread at that moment.
   */
  check(unread: readonly UnreadDesktopSession[]): Promise<void>;
}

export function createReadWatch(options: ReadWatchOptions): ReadWatch {
  // The selection time at the first check of each unread session.
  const baselines = new Map<string, number>();

  // The session on the screen, or `undefined`. A failure means that
  // the watch does not know, and it then marks nothing.
  const onScreen = async (): Promise<string | undefined> => {
    if (options.selected === undefined) return undefined;
    if (options.appFocused === undefined) return undefined;
    try {
      if (!(await options.appFocused())) return undefined;
      return await options.selected();
    } catch {
      return undefined;
    }
  };

  return {
    check: async (unread) => {
      const current = new Set(unread.map((session) => session.sessionId));
      for (const sessionId of baselines.keys()) {
        if (!current.has(sessionId)) baselines.delete(sessionId);
      }
      if (unread.length === 0) return;
      const looking = await onScreen();
      for (const { sessionId, hostSessionId } of unread) {
        if (hostSessionId === looking) {
          baselines.delete(sessionId);
          await options.markRead(sessionId);
          continue;
        }
        let at: number | undefined;
        try {
          at = await options.focusedAt(hostSessionId);
        } catch {
          at = undefined;
        }
        if (at === undefined) continue;
        const baseline = baselines.get(sessionId);
        if (baseline === undefined) {
          baselines.set(sessionId, at);
        } else if (at > baseline) {
          baselines.delete(sessionId);
          await options.markRead(sessionId);
        }
      }
    },
  };
}
