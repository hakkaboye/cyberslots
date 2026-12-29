/**
 * distillEventBus — 移动端轻量 `race.distill` 事件分发总线（避免向 `remoteStore.ts` 塞入提炼状态树）。
 */

import type { RaceDistillEvent } from '@shared/raceDistill';

type Listener = (event: RaceDistillEvent) => void;
const listeners = new Set<Listener>();

export function emitRaceDistillEvent(event: RaceDistillEvent): void {
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      /* isolate single listener error */
    }
  }
}

export function onRaceDistillEvent(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
