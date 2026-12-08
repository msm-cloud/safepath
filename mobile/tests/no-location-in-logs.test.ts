// Tests for the lint rule that keeps location values out of logs.
// Run with `pnpm test:mobile`; `pnpm lint` applies the rule to the app.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Linter } from 'eslint';

import { noLocationInLogsRules } from '../eslint/no-location-in-logs.mjs';

const linter = new Linter();

function errorCount(code: string): number {
  return linter.verify(code, { rules: noLocationInLogsRules }).length;
}

describe('no-location-in-logs', () => {
  it('flags coordinates in console calls', () => {
    assert.equal(errorCount('console.log(`at ${location.coords.latitude}`);'), 3);
    assert.equal(errorCount('console.warn("point", point.payload.lat, point.payload.lng);'), 2);
    assert.equal(errorCount('console.error(coords);'), 1);
  });

  it('flags coordinates in devLog calls', () => {
    assert.equal(errorCount('devLog(`fix ${location.coords.longitude}`);'), 3);
  });

  it('allows logs without location values', () => {
    assert.equal(errorCount('console.log(`[live-sharing] queue: ${sent} uploaded`);'), 0);
    assert.equal(errorCount('devLog(`fixAge=${age}s acc=${accuracyM}m`);'), 0);
    assert.equal(errorCount('devLog(`locations=${data.locations.length}`);'), 0);
  });

  it('ignores location values outside log calls', () => {
    assert.equal(errorCount('const lat = location.coords.latitude; send(lat);'), 0);
  });
});
