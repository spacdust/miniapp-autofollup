import { settingsRepo } from "../database/repositories.js";
import { logger } from "../utils/logger.js";

interface AiQueueItem<T> {
  task: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

const aiQueue: Array<AiQueueItem<unknown>> = [];
let isDraining = false;
let lastAiCompletedAtMs = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getAiCooldownMs(): number {
  const raw = Number(settingsRepo.get("ai_queue_cooldown_ms") ?? 1000);
  const cooldown = Number.isFinite(raw) ? Math.min(15_000, Math.max(0, raw)) : 1000;
  if (cooldown <= 0 || lastAiCompletedAtMs === 0) return 0;
  return Math.max(0, lastAiCompletedAtMs + cooldown - Date.now());
}

async function drainAiQueue(): Promise<void> {
  if (isDraining) return;
  isDraining = true;

  try {
    while (aiQueue.length > 0) {
      const next = aiQueue.shift();
      if (!next) break;

      const waitMs = getAiCooldownMs();
      if (waitMs > 0) {
        logger.debug({ waitMs, pendingAi: aiQueue.length }, "Global AI queue cooldown");
        await sleep(waitMs);
      }

      try {
        const result = await next.task();
        lastAiCompletedAtMs = Date.now();
        next.resolve(result);
      } catch (err) {
        next.reject(err);
      }
    }
  } finally {
    isDraining = false;
  }
}

export function enqueueGlobalAi<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    aiQueue.push({
      task,
      resolve: resolve as (value: unknown) => void,
      reject,
    });
    void drainAiQueue();
  });
}

export function getGlobalAiQueueLength(): number {
  return aiQueue.length;
}
