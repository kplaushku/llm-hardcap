import { setTimeout as sleep } from 'node:timers/promises';

export async function until(condition: () => unknown): Promise<void> {
  for (let attempt = 0; attempt < 2000; attempt++) {
    if (await condition()) return;
    await sleep(10);
  }
  throw new Error(`still not true after 20 seconds: ${condition}`);
}
