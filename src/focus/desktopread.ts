// Read detection for a Claude Desktop session. The app writes the
// time `lastFocusedAt` to its session record when the user selects
// the session. A later time than the first one that the watch saw
// means that the user looked at the session. The field is an internal
// detail of the app: see research/claude-desktop-sessions.md,
// section 4. When the field is absent, no session is marked as read.

import { readdir, readFile } from "node:fs/promises";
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
  for (const account of await entries(root)) {
    for (const organization of await entries(join(root, account))) {
      try {
        const record: unknown = JSON.parse(
          await readFile(
            join(root, account, organization, `${id}.json`),
            "utf8",
          ),
        );
        if (typeof record !== "object" || record === null) return undefined;
        const at = (record as Record<string, unknown>).lastFocusedAt;
        return typeof at === "number" ? at : undefined;
      } catch {
        // Not in this directory, or not readable.
      }
    }
  }
  return undefined;
}

/** One unread session of the Claude Desktop app. */
export interface UnreadDesktopSession {
  readonly sessionId: string;
  readonly hostSessionId: string;
}

export interface ReadWatchOptions {
  /** When the user last selected this session in the app. */
  readonly focusedAt: (hostSessionId: string) => Promise<number | undefined>;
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
  return {
    check: async (unread) => {
      const current = new Set(unread.map((session) => session.sessionId));
      for (const sessionId of baselines.keys()) {
        if (!current.has(sessionId)) baselines.delete(sessionId);
      }
      for (const { sessionId, hostSessionId } of unread) {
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
