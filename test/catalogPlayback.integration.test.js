const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');

const database = process.env.TEST_DATABASE_URL;
test('deleting a track updates shared queues and stops a deleted current track', {
  skip: !database && 'Set TEST_DATABASE_URL to a migrated disposable PostgreSQL database',
  timeout: 20_000,
}, async () => {
  process.env.DATABASE_URL = database;
  process.env.DIRECT_URL = database;
  const prisma = require('../lib/prisma');
  const { deleteTrack } = require('../services/tracks');
  let userId;
  let ids = [];

  try {
    const user = await prisma.user.create({ data: { username: `catalog-audit-${randomUUID()}` } });
    userId = user.id;
    const tracks = await prisma.track.createManyAndReturn({
      data: ['A', 'B', 'C'].map(title => ({ title, artist: 'Audit fixture', filename: 'fixture.mp3' })),
    });
    ids = tracks.map(track => track.id);
    const [first, middle, last] = ids;
    const timelineRevision = randomUUID();
    await prisma.playbackSession.create({
      data: {
        userId, trackId: first, queue: ids, queueIndex: 0, playing: true, timelineRevision,
        shuffle: true, shuffleOrder: [2, 0, 1],
      },
    });

    await deleteTrack(middle);
    const afterRemoval = await prisma.playbackSession.findUniqueOrThrow({ where: { userId } });
    assert.deepEqual(afterRemoval.queue, [first, last]);
    assert.deepEqual(afterRemoval.shuffleOrder, [1, 0]);
    assert.equal(afterRemoval.queueIndex, 0);
    assert.equal(afterRemoval.trackId, first);
    assert.equal(afterRemoval.playing, true);
    assert.equal(afterRemoval.version, 1);
    assert.equal(afterRemoval.timelineRevision, timelineRevision);

    await deleteTrack(first);
    const afterStop = await prisma.playbackSession.findUniqueOrThrow({ where: { userId } });
    assert.deepEqual(afterStop.queue, [last]);
    assert.deepEqual(afterStop.shuffleOrder, [0]);
    assert.equal(afterStop.queueIndex, -1);
    assert.equal(afterStop.trackId, null);
    assert.equal(afterStop.playing, false);
    assert.equal(afterStop.position, 0);
    assert.equal(afterStop.version, 2);
    assert.notEqual(afterStop.timelineRevision, timelineRevision);
  } finally {
    try {
      if (userId) await prisma.user.delete({ where: { id: userId } });
      if (ids.length) await prisma.track.deleteMany({ where: { id: { in: ids } } });
    } finally {
      await prisma.$disconnect();
    }
  }
});

test('navigation locks only the first existing track in playback order', {
  skip: !database && 'Set TEST_DATABASE_URL to a migrated disposable PostgreSQL database',
  timeout: 20_000,
}, async t => {
  process.env.DATABASE_URL = database;
  process.env.DIRECT_URL = database;
  const { Prisma } = require('@prisma/client');
  const prisma = require('../lib/prisma');
  const { registerDevice, applyCommand } = require('../services/playback');
  const { createPlaybackTiming } = require('../lib/playbackTiming');
  let userId;
  let ids = [];

  try {
    const user = await prisma.user.create({ data: { username: `navigation-lock-${randomUUID()}` } });
    userId = user.id;
    const titles = ['Current', 'Far', 'Next by shuffle', 'Fallback'];
    const created = await prisma.track.createManyAndReturn({
      data: titles.map((title, index) => ({
        title, artist: 'Navigation fixture', filename: 'fixture.mp3', duration: 60 + index,
      })),
    });
    ids = titles.map(title => created.find(track => track.title === title).id);
    const [current, far, next, fallback] = ids;
    const actor = {
      deviceId: randomUUID(), deviceKey: randomUUID(), platform: 'browser', name: 'Local test',
      supportsOwnerEpoch: true,
    };
    const register = await registerDevice(userId, actor);
    const playing = await applyCommand(userId, {
      ...actor, expectedVersion: register.session.version, command: { type: 'play', trackId: current, queue: ids },
    });
    await prisma.playbackSession.update({
      where: { userId }, data: { shuffle: true, shuffleOrder: [0, 2, 3, 1] },
    });
    const advance = (snapshot, timing) => applyCommand(userId, {
      ...actor, expectedVersion: snapshot.session.version, ownerEpoch: snapshot.session.ownerEpoch,
      command: { type: 'next' },
    }, timing);

    let advanced;
    await prisma.$transaction(async lock => {
      await lock.$queryRaw`SELECT id FROM "Track" WHERE id = ${far} FOR UPDATE`;
      // This matches the former bulk lock: the far row times out even though
      // the shuffle order would have picked a different track.
      await assert.rejects(prisma.$transaction(async bulk => {
        await bulk.$executeRaw`SET LOCAL lock_timeout = '150ms'`;
        await bulk.$queryRaw(Prisma.sql`
          SELECT "id", "duration" FROM "Track" WHERE "id" IN (${Prisma.join(ids)})
          ORDER BY "id" FOR KEY SHARE
        `);
      }), error => error.meta?.code === '55P03');
      let timer;
      const start = performance.now();
      const timing = createPlaybackTiming();
      try {
        advanced = await Promise.race([
          advance(playing, timing),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Next waited for a nonchosen catalog row')), 2_000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      t.diagnostic(`Held far-row lock: old bulk lookup timed out; Next completed in ${Math.round(performance.now() - start)} ms before unlock.`);
      assert.match(timing.header(), /catalog;dur=\d/);
      assert.match(timing.header(), /attempts;desc="1"/);
      t.diagnostic(`Next isolated server phases: ${timing.header()}`);
      assert.equal(advanced.session.trackId, next);
      assert.equal(advanced.session.duration, 62);
      assert.equal(advanced.session.queueIndex, 2);
    });

    let waitingAdvance;
    await prisma.$transaction(async lock => {
      await lock.$queryRaw`SELECT id FROM "Track" WHERE id = ${fallback} FOR UPDATE`;
      waitingAdvance = advance(advanced).then(value => ({ value }), error => ({ error }));
      let waiting;
      for (let attempt = 0; attempt < 75; attempt++) {
        const [row] = await lock.$queryRaw`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
          ) AS waiting`;
        if (row.waiting) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(waiting, true, 'the chosen track itself remains locked against concurrent deletion');
      // Keep the stale queue intentionally: this exercises lookup fallback
      // when a selected row disappears while PostgreSQL acquires its lock.
      await lock.track.delete({ where: { id: fallback } });
    });
    const settled = await waitingAdvance;
    if (settled.error) throw settled.error;
    assert.equal(settled.value.session.trackId, far);
    assert.equal(settled.value.session.duration, 61);
    assert.equal(settled.value.session.queueIndex, 1);
    assert.equal(settled.value.session.activeDeviceId, actor.deviceId);
    assert.equal(settled.value.session.ownerEpoch, playing.session.ownerEpoch);
  } finally {
    try {
      if (userId) await prisma.user.delete({ where: { id: userId } });
      if (ids.length) await prisma.track.deleteMany({ where: { id: { in: ids } } });
    } finally {
      await prisma.$disconnect();
    }
  }
});
