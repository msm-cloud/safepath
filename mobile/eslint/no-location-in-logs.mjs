// Keeps location values out of logs. Release-build logs end up in adb
// output, bug reports and testers' screenshots, so a log call may not
// reference coordinates or a location object, in any build. The names are
// matched anywhere inside the call's arguments (`location.coords.latitude`,
// `point.payload.lat`, a bare `coords`).

const LOCATION_NAMES = /^(lat|lng|latitude|longitude|coords|location)$/;
const LOG_CALLS = [
  'CallExpression[callee.object.name="console"]',
  'CallExpression[callee.name="devLog"]',
];
const message =
  'Do not log location values (lat, lng, coords, location). Log counts, ages or accuracy instead.';

/** @type {import('eslint').Linter.RulesRecord} */
export const noLocationInLogsRules = {
  'no-restricted-syntax': [
    'error',
    ...LOG_CALLS.map((call) => ({
      selector: `${call} Identifier[name=${LOCATION_NAMES}]`,
      message,
    })),
  ],
};
