/* eslint-disable @typescript-eslint/no-var-requires */
const assert = require('node:assert/strict');
const test = require('node:test');
require('ts-node').register({
  transpileOnly: true,
  compilerOptions: { module: 'commonjs' },
});
const { completeActivityToGeoJson } = require('../tools/strava');

function convert(data) {
  return completeActivityToGeoJson({
    activity: { id: '1', type: 'Ride' },
    streams: [{ type: 'latlng', data }],
  });
}

test('drops isolated points without joining lines across gaps', () => {
  const trip = convert([
    [42.36, -71.1],
    [42.38, -71.1],
    [42.3801, -71.1001],
    [42.39, -71.1],
    [42.4, -71.1],
    [42.4001, -71.1001],
    [42.42, -71.1],
  ]);
  assert.deepEqual(trip.features[0].geometry.coordinates, [
    [
      [-71.1, 42.38],
      [-71.1001, 42.3801],
    ],
    [
      [-71.1, 42.4],
      [-71.1001, 42.4001],
    ],
  ]);
});

test('skips activities with no valid lines', () => {
  assert.equal(convert([]), undefined);
  assert.equal(convert([[42.38, -71.1]]), undefined);
  assert.equal(
    convert([
      [42.38, -71.1],
      [42.4, -71.1],
    ]),
    undefined
  );
});
