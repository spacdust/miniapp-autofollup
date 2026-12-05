import { accountRepo } from "../database/repositories.js";
import { logger } from "../utils/logger.js";

interface QueueItem {
  task: () => Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
}

interface AccountQueueState {
  queue: QueueItem[];
  isDraining: boolean;
  lastCompletedAtMs: number;
}

const accountQueues = new Map<number, AccountQueueState>();

function getOrCreateQueue(accountId: number): AccountQueueState {
  let state = accountQueues.get(accountId);
  if (!state) {
    state = { queue: [], isDraining: false, lastCompletedAtMs: 0 };
    accountQueues.set(accountId, state);
  }
  return state;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getCooldownMs(accountId: number, lastCompletedAtMs: number): number {
  const account = accountRepo.findById(accountId);
  const raw = account?.followup_cooldown_seconds ?? 8;
  const sec = Number.isFinite(raw) ? Math.min(120, Math.max(0, raw)) : 8;
  if (sec <= 0 || lastCompletedAtMs === 0) return 0;

  const wait = Math.max(0, lastCompletedAtMs + sec * 1000 - Date.now());
  if (wait <= 0) return 0;
  return wait + 150 + Math.floor(Math.random() * 500);
}

async function drainAccountQueue(accountId: number): Promise<void> {
  const state = getOrCreateQueue(accountId);
  if (state.isDraining) return;
  state.isDraining = true;

  try {
    while (state.queue.length > 0) {
      const next = state.queue.shift();
      if (!next) break;

      const waitMs = getCooldownMs(accountId, state.lastCompletedAtMs);
      if (waitMs > 0) {
        logger.debug(
          { accountId, waitMs, pending: state.queue.length },
          "Per-account follow-up cooldown active"
        );
        await sleep(waitMs);
      }

      try {
        await next.task();
        state.lastCompletedAtMs = Date.now();
        next.resolve();
      } catch (err) {
        next.reject(err);
      }
    }
  } finally {
    state.isDraining = false;
  }
}

export function enqueueFollowUp(accountId: number, task: () => Promise<void>): Promise<void> {
  const state = getOrCreateQueue(accountId);
  return new Promise<void>((resolve, reject) => {
    state.queue.push({ task, resolve, reject });
    void drainAccountQueue(accountId);
  });
}

export function clearAccountQueue(accountId: number): void {
  accountQueues.delete(accountId);
}
