// Tests for the shared location service start/stop rules. Run with
// `pnpm test:mobile`.

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { createLocationService, NOTIFICATION_SETTLE_MS } from '../lib/location-service-rules.ts';

// Models the Android side: one service, taken out of the foreground by any
// task's unregistration and put back by a registration.
function makeDevice() {
  const device = {
    clock: 1_000_000,
    serviceRunning: false,
    liveTask: false,
    historyTask: false,
    liveActive: false,
    historyWanted: false,
    failHistoryStart: false,
    historyStarts: 0,
    liveStarts: 0,
  };
  const service = createLocationService(() => device.clock);

  const startLiveTask = async () => {
    device.liveTask = device.liveActive = device.serviceRunning = true;
    device.liveStarts += 1;
  };
  const startHistoryTask = async () => {
    if (device.failHistoryStart) throw new Error('app in background');
    device.historyTask = device.serviceRunning = true;
    device.historyStarts += 1;
  };

  service.setLive({
    isActive: async () => device.liveActive,
    usesService: async () => device.liveTask && device.liveActive,
    stop: async () => {
      const registered = device.liveTask;
      device.liveTask = device.liveActive = false;
      if (registered) device.serviceRunning = false;
      return registered;
    },
    restart: startLiveTask,
  });
  service.setHistory({
    isWanted: async () => device.historyWanted,
    isActive: async () => device.historyTask,
    usesService: async () => device.historyTask,
    stop: async () => {
      const registered = device.historyTask;
      device.historyTask = false;
      if (registered) device.serviceRunning = false;
      return registered;
    },
    restart: startHistoryTask,
  });

  const settle = () => {
    device.clock += NOTIFICATION_SETTLE_MS;
  };
  const check = () => service.checkHealth(async () => device.serviceRunning);
  return { device, service, startLiveTask, startHistoryTask, settle, check };
}

let d: ReturnType<typeof makeDevice>;
beforeEach(() => {
  d = makeDevice();
});

async function historyOn() {
  d.device.historyWanted = true;
  await d.service.startHistory(d.startHistoryTask);
}

describe('starting live sharing', () => {
  it('keeps the service running and hands history over', async () => {
    await historyOn();
    await d.service.startLive(d.startLiveTask);
    assert.equal(d.device.serviceRunning, true);
    assert.equal(d.device.historyTask, false);
  });

  it('survives history reconciling afterwards', async () => {
    await historyOn();
    await d.service.startLive(d.startLiveTask);
    await d.service.startHistory(d.startHistoryTask);
    assert.equal(d.device.serviceRunning, true);
    assert.equal(d.device.historyTask, false);
  });

  it('brings history back when live sharing fails to start', async () => {
    await historyOn();
    await assert.rejects(
      d.service.startLive(async () => {
        throw new Error('no location');
      }),
      /no location/
    );
    assert.equal(d.device.historyTask, true);
    assert.equal(d.device.serviceRunning, true);
  });
});

describe('stopping live sharing', () => {
  it('restarts history when the setting is on', async () => {
    await historyOn();
    await d.service.startLive(d.startLiveTask);
    await d.service.stopLive({ resumeHistory: true });
    assert.equal(d.device.historyTask, true);
    assert.equal(d.device.serviceRunning, true);
  });

  it('leaves everything off when the setting is off', async () => {
    await d.service.startLive(d.startLiveTask);
    await d.service.stopLive({ resumeHistory: true });
    assert.equal(d.device.historyStarts, 0);
    assert.equal(d.device.serviceRunning, false);
  });

  it('does not restart history on sign-out', async () => {
    await historyOn();
    await d.service.startLive(d.startLiveTask);
    await d.service.stopLive({ resumeHistory: false });
    assert.equal(d.device.serviceRunning, false);
  });

  it('puts history back after a leftover live task is removed', async () => {
    await historyOn();
    d.device.liveTask = true;
    await d.service.stopLive({ resumeHistory: true });
    assert.equal(d.device.historyTask, true);
    assert.equal(d.device.serviceRunning, true);
  });

  it('does not touch running history when nothing was stopped', async () => {
    await historyOn();
    await d.service.stopLive({ resumeHistory: true });
    assert.equal(d.device.historyStarts, 1);
  });

  it('still stops when history cannot restart, and a later check recovers', async () => {
    await historyOn();
    await d.service.startLive(d.startLiveTask);
    d.device.failHistoryStart = true;
    await d.service.stopLive({ resumeHistory: true });
    assert.equal(d.device.liveTask, false);
    d.device.failHistoryStart = false;
    await d.check();
    assert.equal(d.device.historyTask, true);
  });
});

describe('stopping history', () => {
  it('stops the service when live sharing is off', async () => {
    await historyOn();
    await d.service.stopHistory();
    assert.equal(d.device.serviceRunning, false);
  });

  it('keeps the service for live sharing', async () => {
    await d.service.startLive(d.startLiveTask);
    d.device.historyTask = true;
    await d.service.stopHistory();
    assert.equal(d.device.serviceRunning, true);
    assert.equal(d.device.liveTask, true);
  });
});

describe('health check', () => {
  it('restarts history whose task is registered but service is gone', async () => {
    await historyOn();
    d.device.serviceRunning = false;
    d.settle();
    await d.check();
    assert.equal(d.device.serviceRunning, true);
  });

  it('restarts live sharing whose service is gone', async () => {
    await d.service.startLive(d.startLiveTask);
    d.device.serviceRunning = false;
    d.settle();
    await d.check();
    assert.equal(d.device.liveStarts, 2);
    assert.equal(d.device.serviceRunning, true);
  });

  it('leaves a running service alone', async () => {
    await historyOn();
    d.settle();
    await d.check();
    assert.equal(d.device.historyStarts, 1);
  });

  it('does not judge the notification right after a start', async () => {
    await d.service.startLive(d.startLiveTask);
    d.device.serviceRunning = false;
    await d.check();
    assert.equal(d.device.liveStarts, 1);
  });

  it('starts nothing when both features are off', async () => {
    d.settle();
    await d.check();
    assert.equal(d.device.serviceRunning, false);
  });
});

describe('the queue', () => {
  it('runs overlapping calls one at a time, in order', async () => {
    await historyOn();
    await Promise.all([
      d.service.startLive(d.startLiveTask),
      d.service.startHistory(d.startHistoryTask),
      d.service.stopLive({ resumeHistory: true }),
    ]);
    assert.equal(d.device.liveTask, false);
    assert.equal(d.device.historyTask, true);
    assert.equal(d.device.serviceRunning, true);
  });

  it('keeps working after a call fails', async () => {
    await assert.rejects(
      d.service.startHistory(async () => {
        throw new Error('denied');
      })
    );
    await historyOn();
    assert.equal(d.device.serviceRunning, true);
  });
});
