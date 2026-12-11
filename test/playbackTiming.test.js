const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createPlaybackTiming, measurePhase } = require('../lib/playbackTiming');

test('playback timing reports fixed phases including repeated and unsuccessful work', async () => {
  let time = 20;
  const timing = createPlaybackTiming(() => time);
  time += 4;
  timing.authDone();
  timing.attempt();
  await measurePhase(timing, 'tx', async () => {
    await measurePhase(timing, 'catalog', () => { time += 2.5; return 3; });
    await assert.rejects(measurePhase(timing, 'catalog', () => { time += 3; throw Error('test details'); }));
    time += 1;
  });
  const result = await measurePhase(undefined, 'write', () => 5);
  assert.equal(result, 5);
  timing.add('untrusted-name', 0);
  assert.equal(timing.header(), 'auth;dur=4.0, tx;dur=6.5, catalog;dur=5.5, total;dur=10.5, attempts;desc="1"');
});
