// Start/stop rules for the one Android foreground service that live sharing
// and location history share. No Expo or Supabase dependency, so
// `pnpm test:mobile` can load it directly.
//
// expo-location runs a single service for all tasks, and unregistering any
// task takes that service out of the foreground. Every start and stop goes
// through one queue here, and whichever feature still needs the service is
// registered again afterwards.

export type LiveDriver = {
  // Running in this process, in either delivery mode.
  isActive: () => Promise<boolean>;
  // Running through the OS task, so it needs the service.
  usesService: () => Promise<boolean>;
  // Resolves true if an OS task was unregistered.
  stop: () => Promise<boolean>;
  restart: () => Promise<void>;
};

export type HistoryDriver = {
  // The setting is on.
  isWanted: () => Promise<boolean>;
  isActive: () => Promise<boolean>;
  usesService: () => Promise<boolean>;
  stop: () => Promise<boolean>;
  restart: () => Promise<void>;
};

// Android may hold back a new service's notification for up to 10 seconds,
// so a missing one says nothing this soon after a start.
export const NOTIFICATION_SETTLE_MS = 15 * 1000;

export function createLocationService(now: () => number = Date.now) {
  let live: LiveDriver | null = null;
  let history: HistoryDriver | null = null;
  let lastStartAt = -Infinity;
  let queue: Promise<unknown> = Promise.resolve();

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = queue.then(work);
    queue = result.catch(() => undefined);
    return result;
  }

  async function restartLive(): Promise<void> {
    await live?.restart();
    lastStartAt = now();
  }

  async function restartHistoryIfWanted(): Promise<void> {
    if (!history || !(await history.isWanted())) return;
    await history.restart();
    lastStartAt = now();
  }

  async function stopHistoryKeepingLive(): Promise<void> {
    const interrupted = (await history?.stop()) ?? false;
    if (interrupted && (await live?.usesService())) await restartLive();
  }

  return {
    setLive(driver: LiveDriver): void {
      live = driver;
    },

    setHistory(driver: HistoryDriver): void {
      history = driver;
    },

    // Live sharing records history from its own fixes, so the history task
    // goes first: stopping it later would take the service down.
    startLive(begin: () => Promise<void>): Promise<void> {
      return enqueue(async () => {
        await history?.stop();
        try {
          await begin();
          lastStartAt = now();
        } catch (err) {
          await restartHistoryIfWanted().catch(() => undefined);
          throw err;
        }
      });
    },

    // A failed history restart must not fail the stop; the next health
    // check tries again.
    stopLive({ resumeHistory }: { resumeHistory: boolean }): Promise<void> {
      return enqueue(async () => {
        const interrupted = (await live?.stop()) ?? false;
        if (!resumeHistory) return;
        if (!interrupted && (await history?.isActive())) return;
        await restartHistoryIfWanted().catch(() => undefined);
      });
    },

    startHistory(begin: () => Promise<void>): Promise<void> {
      return enqueue(async () => {
        if (await live?.isActive()) {
          await stopHistoryKeepingLive();
          return;
        }
        await begin();
      });
    },

    // Called by the history driver when it registers its task.
    noteStarted(): void {
      lastStartAt = now();
    },

    stopHistory(): Promise<void> {
      return enqueue(stopHistoryKeepingLive);
    },

    // Puts back whatever should be running but is not. Only useful while
    // the app is on screen: Android refuses a background service start.
    checkHealth(isServiceVisible: () => Promise<boolean>): Promise<void> {
      return enqueue(async () => {
        const isServiceMissing = async () =>
          now() - lastStartAt >= NOTIFICATION_SETTLE_MS && !(await isServiceVisible());

        if (await live?.isActive()) {
          if ((await live?.usesService()) && (await isServiceMissing())) await restartLive();
          return;
        }
        if (!history || !(await history.isWanted())) return;
        if (!(await history.isActive())) {
          await restartHistoryIfWanted();
          return;
        }
        if ((await history.usesService()) && (await isServiceMissing())) {
          await restartHistoryIfWanted();
        }
      });
    },
  };
}
