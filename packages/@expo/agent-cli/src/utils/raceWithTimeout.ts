/** Await a promise, resolving to null when it takes longer than `timeoutMs`. */
export async function raceWithTimeoutAsync<T>(
  work: Promise<T>,
  timeoutMs: number
): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    // An unreferenced timer never keeps the process alive on its own.
    timer.unref?.();
  });

  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
