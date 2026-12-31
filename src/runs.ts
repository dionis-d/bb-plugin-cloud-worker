import { z } from "zod";
import {
  CLOUD_BACKENDS,
  EFFORT_LEVELS,
  TASK_TIERS,
  type CloudBackend,
  type CloudRun,
} from "./cloud.ts";

export interface RunKvStore {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  list(prefix?: string): Promise<string[]>;
}

const RUN_KEY_PREFIX = "run:";
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;

export const cloudRunSchema = z.object({
  sessionId: z.string().min(1),
  backend: z.enum(CLOUD_BACKENDS).default("claude"),
  url: z.string().url().nullable(),
  envId: z.string().nullable().default(null),
  name: z.string().min(1),
  repoPath: z.string().min(1),
  commit: z.string().min(1),
  branch: z.string().nullable(),
  tier: z.enum(TASK_TIERS),
  model: z.string().min(1),
  effort: z.enum(EFFORT_LEVELS),
  parentThreadId: z.string().nullable(),
  relayThreadId: z.string().nullable(),
  startedAt: z.string().min(1),
});

export function runKey(sessionId: string): string {
  return `${RUN_KEY_PREFIX}${sessionId}`;
}

export async function saveRun(kv: RunKvStore, run: CloudRun): Promise<void> {
  const validated = cloudRunSchema.parse(run);
  await kv.set(runKey(validated.sessionId), validated);
}

export async function getRun(
  kv: RunKvStore,
  sessionId: string,
): Promise<CloudRun | undefined> {
  const raw = await kv.get<unknown>(runKey(sessionId));
  const parsed = cloudRunSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export async function listRuns(
  kv: RunKvStore,
  options?: { limit?: number; backend?: CloudBackend },
): Promise<CloudRun[]> {
  const requested = options?.limit ?? DEFAULT_LIST_LIMIT;
  const limit = Math.max(1, Math.min(MAX_LIST_LIMIT, Math.trunc(requested)));

  const keys = await kv.list(RUN_KEY_PREFIX);
  const rows = await Promise.all(keys.map((key) => kv.get<unknown>(key)));

  const runs: CloudRun[] = [];
  for (const row of rows) {
    const parsed = cloudRunSchema.safeParse(row);
    if (!parsed.success) {
      continue;
    }
    if (options?.backend && parsed.data.backend !== options.backend) {
      continue;
    }
    runs.push(parsed.data);
  }

  runs.sort((a, b) => {
    const timeDiff = Date.parse(b.startedAt) - Date.parse(a.startedAt);
    if (!Number.isNaN(timeDiff) && timeDiff !== 0) {
      return timeDiff;
    }
    if (a.startedAt !== b.startedAt) {
      return b.startedAt.localeCompare(a.startedAt);
    }
    return b.sessionId.localeCompare(a.sessionId);
  });

  return runs.slice(0, limit);
}
