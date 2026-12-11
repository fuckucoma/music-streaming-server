const assert = require('node:assert/strict');
const { createHmac, randomBytes, randomInt, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { test } = require('node:test');

const database = process.env.TEST_DATABASE_URL;

// Use a migrated disposable PostgreSQL database. The default API suite needs no database.
test('linked devices share a queue, receive remote controls and hand off one output', {
  skip: !database && 'Set TEST_DATABASE_URL to a migrated disposable PostgreSQL database',
  timeout: 20_000,
}, async (t) => {
  process.env.DATABASE_URL = database;
  process.env.DIRECT_URL = database;
  process.env.JWT_SECRET = 'shared-playback-integration-signing-fixture';
  process.env.TELEGRAM_BOT_TOKEN = '12345:shared-playback-test-fixture';
  process.env.SUPABASE_URL = 'https://storage.example.test';
  process.env.SUPABASE_SERVICE_KEY = 'test-fixture';

  const prisma = require('../lib/prisma');
  const { createApp } = require('../app');
  const { issueToken } = require('../services/tokens');
  const connection = createApp({ logRequests: false }).listen(0, '127.0.0.1');
  await once(connection, 'listening');
  const base = `http://127.0.0.1:${connection.address().port}`;
  const username = `test-${randomUUID()}`;
  const telegramId = String(randomInt(1_000_000_000, 2_000_000_000));
  const password = 'fixture-password-only';
  const trackIds = [];
  const events = new AbortController();

  t.after(async () => {
    events.abort();
    connection.closeAllConnections();
    await new Promise((resolve) => connection.close(resolve));
    try {
      const users = await prisma.user.findMany({
        where: { OR: [{ username }, { telegramId }, { username: `${username}-other` }] },
        select: { id: true },
      });
      const ids = users.map((user) => user.id);
      await prisma.favorite.deleteMany({ where: { userId: { in: ids } } });
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
      await prisma.track.deleteMany({ where: { id: { in: trackIds } } });
    } finally {
      await prisma.$disconnect();
    }
  });

  async function api(path, { token, body, method = body ? 'POST' : 'GET', status } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5_000),
    });
    const payload = await response.json();
    if (status != null) assert.equal(response.status, status, JSON.stringify(payload));
    else assert.ok(response.ok, `${path}: ${JSON.stringify(payload)}`);
    return payload;
  }

  const { token: browser } = await api('/users/register', { body: { username, password } });
  const initData = signedTelegramLaunch(telegramId);
  const { token: oldTelegram } = await api('/auth/telegram', { body: { initData } });
  const [{ id: first }, { id: second }] = await prisma.track.createManyAndReturn({
    data: ['One', 'Two'].map((title) => ({
      title, artist: 'Playback fixture', duration: 180, filename: 'unused.mp3',
    })),
    select: { id: true },
  });
  trackIds.push(first, second);

  await api('/favorites/add', { token: browser, body: { trackId: first } });
  await api('/favorites/add', { token: oldTelegram, body: { trackId: first } });
  await api('/favorites/add', { token: oldTelegram, body: { trackId: second } });
  const { code } = await api('/auth/telegram/link-code', { token: browser, body: { password } });
  const preview = await api('/auth/telegram/link/preview', { body: { code, initData } });
  assert.equal(preview.mergeRequired, true);
  const { token: telegram } = await api('/auth/telegram/link', {
    body: { code, initData, confirmMerge: true },
  });
  const [siteProfile, telegramProfile] = await Promise.all([
    api('/users/profile', { token: browser }),
    api('/users/profile', { token: telegram }),
  ]);
  assert.equal(telegramProfile.id, siteProfile.id);
  await api('/users/profile', { token: oldTelegram, status: 401 });
  const list = await api('/favorites/get', { token: telegram });
  assert.deepEqual(list.favorites.map((item) => item.trackId).sort(), [first, second].sort());

  const desktop = device('Desktop', 'browser');
  const phone = device('Telegram', 'telegram');
  const initial = await api('/playback/session', { token: browser });
  assert.deepEqual(initial.devices, []);
  assert.equal(initial.session.trackId, null);
  assert.equal(initial.session.version, 0);
  assert.equal(initial.session.timelineRevision, null);
  await api('/playback/devices', { token: browser, body: desktop });
  const home = await api('/playback/devices', { token: telegram, body: phone });
  assert.equal(home.devices.length, 2);
  assert.ok(home.devices.every((device) => device.online && Number.isSafeInteger(device.lastSeenAt)));
  assert.ok(home.devices.every((device) => !('keyHash' in device)));
  const stream = await fetch(base + '/playback/events', {
    headers: { Authorization: `Bearer ${telegram}`, Accept: 'text/event-stream' },
    signal: events.signal,
  });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
  const read = readSessionEvent(stream.body);

  function command(token, credentials, expectedVersion, details, status) {
    const { deviceId, deviceKey } = credentials;
    return api('/playback/command', {
      token, body: { deviceId, deviceKey, expectedVersion, command: details }, status,
    });
  }

  const start = await command(browser, desktop, home.session.version, {
    type: 'play', trackId: first, queue: [first, second], position: 12,
  });
  assert.ok(start.session.leaseUntil - start.serverTime > 25_000);
  assert.ok(start.session.leaseUntil - start.serverTime <= 30_000);
  assert.ok(start.session.timelineRevision);
  const streamed = await read((snapshot) => snapshot.session.version === start.session.version);
  assert.equal(streamed.session.activeDeviceId, desktop.deviceId);
  assert.equal(streamed.session.timelineRevision, start.session.timelineRevision);
  assert.deepEqual(streamed.session.queue, [first, second]);
  assert.ok(streamed.session.position >= 12);
  const corrected = await api('/playback/heartbeat', {
    token: browser,
    body: { ...desktop, report: { trackId: first, version: start.session.version, position: 15 } },
  });
  assert.equal(corrected.session.version, start.session.version);
  assert.equal(corrected.session.timelineRevision, start.session.timelineRevision);
  assert.ok(corrected.session.position >= 15);

  const sampledAtServerTime = corrected.serverTime;
  const timed = await api('/playback/heartbeat', {
    token: browser,
    body: { ...desktop, report: { trackId: first, version: start.session.version, position: 16, sampledAtServerTime } },
  });
  assert.equal(timed.session.positionAt, sampledAtServerTime);
  assert.ok(timed.session.position >= 16);
  const delayed = await api('/playback/heartbeat', {
    token: browser,
    body: { ...desktop, report: {
      trackId: first, version: start.session.version, position: 1,
      sampledAtServerTime: sampledAtServerTime - 3000,
    } },
  });
  assert.equal(delayed.session.positionAt, timed.session.positionAt);
  assert.equal(delayed.session.anchorPosition, 16);
  assert.ok(delayed.session.leaseUntil >= timed.session.leaseUntil);

  const pause = await command(telegram, phone, start.session.version, { type: 'pause' });
  assert.equal((await api('/playback/session', { token: browser })).session.playing, false);
  assert.equal(pause.session.activeDeviceId, desktop.deviceId);
  assert.equal(pause.session.leaseUntil, delayed.session.leaseUntil);
  assert.equal(pause.session.timelineRevision, start.session.timelineRevision);
  const resume = await command(telegram, phone, pause.session.version, { type: 'play' });
  assert.equal(resume.session.activeDeviceId, desktop.deviceId);
  assert.equal(resume.session.leaseUntil, delayed.session.leaseUntil);
  assert.equal(resume.session.timelineRevision, start.session.timelineRevision);
  const shuffled = await command(telegram, phone, resume.session.version, { type: 'setShuffle', shuffle: true });
  const repeated = await command(telegram, phone, shuffled.session.version, { type: 'setRepeat', repeat: 'one' });
  assert.equal(shuffled.session.timelineRevision, start.session.timelineRevision);
  assert.equal(repeated.session.timelineRevision, start.session.timelineRevision);
  const seekId = randomUUID();
  const seek = await command(telegram, phone, repeated.session.version, { type: 'seek', position: 35, seekId });
  assert.equal(seek.session.activeDeviceId, desktop.deviceId);
  assert.equal(seek.session.leaseUntil, delayed.session.leaseUntil);
  assert.equal(seek.session.timelineRevision, seekId);
  assert.ok(seek.session.position >= 35);
  assert.equal((await read(snapshot => snapshot.session.version === seek.session.version)).session.timelineRevision, seekId);
  const staleReport = await api('/playback/heartbeat', {
    token: browser,
    body: { ...desktop, report: { trackId: first, version: repeated.session.version, position: 60 } },
  });
  assert.equal(staleReport.session.timelineRevision, seekId);
  assert.equal(staleReport.session.positionAt, seek.session.positionAt);
  const legacySeek = await command(telegram, phone, seek.session.version, { type: 'seek', position: 42 });
  assert.ok(legacySeek.session.timelineRevision);
  assert.notEqual(legacySeek.session.timelineRevision, seekId);
  const restarted = await command(telegram, phone, legacySeek.session.version, { type: 'previous' });
  assert.equal(restarted.session.trackId, first);
  assert.equal(restarted.session.nextTrackId, second);
  assert.ok(restarted.session.position < 3);
  assert.notEqual(restarted.session.timelineRevision, seekId);
  assert.equal(restarted.session.previousTrackId, first);
  const secondOnDesktop = await command(telegram, phone, restarted.session.version, { type: 'next' });
  assert.equal(secondOnDesktop.session.previousTrackId, first);
  assert.equal(secondOnDesktop.session.shuffle, true);
  const secondAtThirty = await command(telegram, phone, secondOnDesktop.session.version, { type: 'seek', position: 30 });
  const legacyPrevious = await command(telegram, phone, secondAtThirty.session.version, { type: 'previous' });
  assert.equal(legacyPrevious.session.trackId, second);
  assert.equal(legacyPrevious.session.anchorPosition, 0);
  const latePreviousBase = await command(telegram, phone, legacyPrevious.session.version, { type: 'seek', position: 30 });
  const latePrevious = await command(telegram, phone, latePreviousBase.session.version, {
    type: 'previous', skipRestart: true,
  });
  assert.equal(latePrevious.session.trackId, first);
  assert.equal(latePrevious.session.anchorPosition, 0);
  assert.equal(latePrevious.session.activeDeviceId, desktop.deviceId);
  assert.equal(latePrevious.session.leaseUntil, latePreviousBase.session.leaseUntil);
  assert.equal(latePrevious.session.playing, true);
  const pausedForPrevious = await command(telegram, phone, latePrevious.session.version, { type: 'pause' });
  const firstInOrder = await command(telegram, phone, pausedForPrevious.session.version, {
    type: 'previous', skipRestart: true,
  });
  assert.equal(firstInOrder.session.trackId, first);
  assert.equal(firstInOrder.session.anchorPosition, 0);
  assert.equal(firstInOrder.session.activeDeviceId, desktop.deviceId);
  assert.equal(firstInOrder.session.playing, false);
  const next = await command(telegram, phone, firstInOrder.session.version, { type: 'next' });
  assert.equal(next.session.trackId, second);
  assert.equal(next.session.anchorPosition, 0);
  assert.equal(next.session.activeDeviceId, desktop.deviceId);
  assert.equal(next.session.leaseUntil, staleReport.session.leaseUntil);
  assert.notEqual(next.session.timelineRevision, seekId);
  const handoff = await command(telegram, phone, next.session.version, {
    type: 'transfer', targetDeviceId: phone.deviceId,
  });
  assert.equal(handoff.session.activeDeviceId, desktop.deviceId);
  assert.equal(handoff.session.pendingDeviceId, phone.deviceId);
  assert.equal(handoff.session.playing, false);
  const pending = await api('/playback/heartbeat', { token: telegram, body: phone });
  assert.equal(pending.session.activeDeviceId, desktop.deviceId);
  assert.equal(pending.session.leaseUntil, handoff.session.leaseUntil);
  assert.equal(pending.session.playing, false);
  await api('/playback/ack', {
    token: telegram,
    body: { ...phone, expectedVersion: handoff.session.version },
    status: 403,
  });
  const { subscribe } = require('../services/playback');
  let stopWaiting;
  const receiverWaiting = new Promise(resolve => {
    stopWaiting = subscribe(siteProfile.id, snapshot => {
      if (snapshot?.session.pendingDeviceId === phone.deviceId) resolve();
    });
  });
  t.after(() => stopWaiting());
  const incoming = api('/playback/heartbeat', {
    token: telegram, body: { ...phone, waitForHandoff: true },
  });
  await receiverWaiting;
  stopWaiting();
  const switched = await api('/playback/ack', {
    token: browser,
    body: {
      deviceId: desktop.deviceId, deviceKey: desktop.deviceKey,
      expectedVersion: handoff.session.version, position: 16,
    },
  });
  assert.equal(switched.session.activeDeviceId, phone.deviceId);
  assert.equal(switched.session.pendingDeviceId, null);
  assert.equal(switched.session.playing, true);
  assert.equal(switched.session.anchorPosition, 16);
  const confirmation = await incoming;
  assert.equal(confirmation.session.version, switched.session.version);
  assert.equal(confirmation.session.activeDeviceId, phone.deviceId);
  assert.notEqual(switched.session.timelineRevision, next.session.timelineRevision);
  assert.ok(switched.session.position >= 16);
  await command(browser, desktop, resume.session.version, { type: 'pause' }, 409);

  const waiting = await command(browser, desktop, switched.session.version, {
    type: 'transfer', targetDeviceId: desktop.deviceId,
  });
  assert.equal(waiting.session.activeDeviceId, phone.deviceId);
  // Simulate the outgoing device losing its connection until its lease expired.
  await prisma.playbackSession.update({
    where: { userId: siteProfile.id },
    data: { leaseUntil: new Date(Date.now() - 1_000) },
  });
  const recovered = await api('/playback/heartbeat', { token: browser, body: desktop });
  assert.equal(recovered.session.activeDeviceId, desktop.deviceId);
  assert.equal(recovered.session.pendingDeviceId, null);
  assert.equal(recovered.session.playing, true);

  const otherUser = await prisma.user.create({ data: { username: `${username}-other` } });
  const otherToken = issueToken(otherUser);
  const isolated = await api('/playback/session', { token: otherToken });
  assert.equal(isolated.session.trackId, null);
  assert.deepEqual(isolated.devices, []);
  await command(otherToken, desktop, recovered.session.version, { type: 'pause' }, 403);

  const stale = device('Old tab', 'browser');
  await api('/playback/devices', { token: browser, body: stale });
  const removePath = '/playback/devices/' + stale.deviceId;
  await api(removePath, { token: otherToken, method: 'DELETE', status: 404 });
  await api(removePath, { token: browser, method: 'DELETE', status: 409 });
  await prisma.playbackDevice.update({
    where: { userId_id: { userId: siteProfile.id, id: stale.deviceId } },
    data: { lastSeenAt: new Date(Date.now() - 70_000) },
  });
  const pruned = await api(removePath, { token: browser, method: 'DELETE' });
  assert.equal(pruned.devices.some((device) => device.id === stale.deviceId), false);
  assert.equal(pruned.session.activeDeviceId, desktop.deviceId);
  assert.equal(pruned.session.leaseUntil, recovered.session.leaseUntil);

  await api('/auth/telegram/link', { token: browser, body: { password }, method: 'DELETE' });
  await api('/playback/session', { token: telegram, status: 401 });
  const changed = await command(browser, desktop, pruned.session.version, { type: 'pause' });
  await assert.rejects(read((snapshot) => snapshot.session.version === changed.session.version),
    /The event stream closed before the expected state arrived/);

  await prisma.playbackSession.update({
    where: { userId: siteProfile.id },
    data: { leaseUntil: new Date(Date.now() - 1_000) },
  });
  await prisma.playbackDevice.update({
    where: { userId_id: { userId: siteProfile.id, id: desktop.deviceId } },
    data: { lastSeenAt: new Date(Date.now() - 70_000) },
  });
  const removedExpired = await api('/playback/devices/' + desktop.deviceId, { token: browser, method: 'DELETE' });
  assert.equal(removedExpired.session.activeDeviceId, null);
  assert.equal(removedExpired.session.leaseUntil, null);
  assert.equal(removedExpired.session.playing, false);
  assert.equal(removedExpired.session.ownerEpoch, null);

  await t.test('modern connections are tombstoned and owner epochs fence late requests', async () => {
    const make = name => ({ ...device(name, 'browser'), supportsOwnerEpoch: true });
    const register = (credentials, status) => api('/playback/devices', { token: browser, body: credentials, status });
    const detach = (credentials, proof = {}, status) => api('/playback/detach', {
      token: browser, body: { ...credentials, ...proof }, status,
    });
    const send = (credentials, base, details, ownerEpoch, status) => api('/playback/command', {
      token: browser,
      body: { ...credentials, expectedVersion: base.session.version, command: details, ownerEpoch },
      status,
    });
    const beat = (credentials, ownerEpoch, report, status, observedDeviceIds) => api('/playback/heartbeat', {
      token: browser, body: { ...credentials, ownerEpoch, report, observedDeviceIds }, status,
    });
    const ack = (credentials, base, ownerEpoch, position, status) => api('/playback/ack', {
      token: browser, body: { ...credentials, expectedVersion: base.session.version, ownerEpoch, position }, status,
    });

    const preclosed = make('Unloaded before registration');
    const preclosedSnap = await detach(preclosed);
    assert.equal(preclosedSnap.session.version, removedExpired.session.version);
    assert.equal(preclosedSnap.devices.some(d => d.id === preclosed.deviceId), false);
    await register(preclosed, 410);
    await detach({ ...preclosed, deviceKey: randomBytes(32).toString('hex') }, {}, 403);

    const a = make('Page A');
    const b = make('Page B');
    const controller = make('Controller');
    const freshA = await register(a);
    await register(b);
    await register(controller);
    assert.equal(freshA.session.activeDeviceId, null);
    const onA = await send(a, freshA, { type: 'play', trackId: first, queue: [first, second], position: 11 });
    const epochA = onA.session.ownerEpoch;
    assert.equal(onA.session.activeDeviceId, a.deviceId);
    assert.match(epochA, /^[0-9a-f-]{36}$/);

    const controllerClose = await detach(controller);
    assert.equal(controllerClose.session.version, onA.session.version);
    assert.equal(controllerClose.session.leaseUntil, onA.session.leaseUntil);
    assert.equal(controllerClose.session.ownerEpoch, epochA);
    assert.equal(controllerClose.devices.some(d => d.id === controller.deviceId), false);
    await send(controller, onA, { type: 'pause' }, undefined, 410);
    await beat(controller, undefined, undefined, 410);
    await register(controller, 410);

    const inFlightController = make('Racing controller');
    await register(inFlightController);
    let lateCommand;
    await prisma.$transaction(async tx => {
      // Hold the exact row serialize-detach and commands share. Observe the
      // request blocked at it, then establish a winning close without changing
      // the public version. A credential check before this lock is insufficient.
      await tx.$queryRaw`SELECT 1 FROM "PlaybackSession" WHERE "userId" = ${siteProfile.id} FOR UPDATE`;
      lateCommand = send(inFlightController, onA, { type: 'pause' }, undefined, 410)
        .then(value => ({ value }), error => ({ error }));
      let waiting;
      for (let attempt = 0; attempt < 75; attempt++) {
        const [row] = await tx.$queryRaw`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
          ) AS waiting`;
        if (row.waiting) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(waiting, true, 'controller command read credentials before waiting for the session lock');
      await tx.playbackDevice.update({
        where: { userId_id: { userId: siteProfile.id, id: inFlightController.deviceId } },
        data: { disconnectedAt: new Date() },
      });
    });
    const raced = await lateCommand;
    if (raced.error) throw raced.error;
    const afterRace = await api('/playback/session', { token: browser });
    assert.equal(afterRace.session.version, onA.session.version);
    assert.equal(afterRace.session.playing, true);
    assert.equal(afterRace.session.activeDeviceId, a.deviceId);

    const joining = make('New page');
    const unknownProof = await beat(a, epochA, undefined, undefined, [joining.deviceId]);
    assert.equal(unknownProof.confirmsOwnerPresence, true);
    assert.equal(unknownProof.ownerPresence, undefined);
    const joined = await register(joining);
    assert.equal(joined.confirmsOwnerPresence, true);
    assert.equal(joined.ownerPresence, undefined);
    const controllerProof = await beat(joining, epochA, undefined, undefined, [a.deviceId]);
    assert.equal(controllerProof.ownerPresence, undefined, 'an ordinary controller cannot prove owner presence');
    const observed = await beat(a, epochA, undefined, undefined, [joining.deviceId, a.deviceId, joining.deviceId, randomUUID()]);
    assert.deepEqual(observed.ownerPresence, {
      deviceId: a.deviceId, ownerEpoch: epochA, observedDeviceIds: [joining.deviceId],
    });
    const readOnly = await api('/playback/session', { token: browser });
    assert.equal(readOnly.ownerPresence, undefined, 'ordinary snapshot reads cannot confirm presence');
    await beat(a, epochA, undefined, 400, ['not-a-device-id']);
    await beat(a, epochA, undefined, 400, Array(21).fill(joining.deviceId));

    const toB = await send(b, onA, { type: 'transfer', targetDeviceId: b.deviceId });
    const pendingProof = await beat(a, epochA, undefined, undefined, [joining.deviceId]);
    assert.equal(pendingProof.ownerPresence, undefined, 'the outgoing owner cannot prove presence during handoff');
    await ack(a, toB, null, 17, 409);
    const onB = await ack(a, toB, epochA, 17);
    assert.equal(onB.session.activeDeviceId, b.deviceId);
    assert.notEqual(onB.session.ownerEpoch, epochA);
    const backToA = await send(a, onB, { type: 'transfer', targetDeviceId: a.deviceId });
    const againA = await ack(b, backToA, onB.session.ownerEpoch, 19);
    const epochAgainA = againA.session.ownerEpoch;
    assert.equal(againA.session.activeDeviceId, a.deviceId);
    assert.notEqual(epochAgainA, epochA);
    assert.notEqual(epochAgainA, onB.session.ownerEpoch);

    const sample = { version: againA.session.version, trackId: first, position: 30 };
    const stale = await beat(a, epochA, sample, undefined, [joining.deviceId]);
    assert.equal(stale.ownerPresence, undefined, 'an obsolete owner epoch cannot prove presence');
    assert.equal(stale.session.leaseUntil, againA.session.leaseUntil);
    assert.equal(stale.session.anchorPosition, 19);
    const unfenced = await beat(a, null, sample);
    assert.equal(unfenced.session.leaseUntil, againA.session.leaseUntil);
    assert.equal(unfenced.session.anchorPosition, 19);
    const verified = await beat(a, epochAgainA, sample);
    assert.ok(verified.session.leaseUntil >= againA.session.leaseUntil);
    assert.equal(verified.session.anchorPosition, 30);
    await send(a, verified, { type: 'pause' }, epochA, 409);

    // Closing the destination of a pending transfer keeps the current fence
    // but cannot make the already-stopped source start playing again.
    const queuedB = await send(b, verified, { type: 'transfer', targetDeviceId: b.deviceId });
    const canceled = await detach(b, { expectedVersion: queuedB.session.version });
    assert.equal(canceled.session.pendingDeviceId, null);
    assert.equal(canceled.session.activeDeviceId, a.deviceId);
    assert.equal(canceled.session.ownerEpoch, epochAgainA);
    assert.equal(canceled.session.leaseUntil, queuedB.session.leaseUntil);
    assert.equal(canceled.session.playing, false);
    await ack(a, queuedB, epochAgainA, 32, 409);
    await register(b, 410);
    const resumed = await send(a, canceled, { type: 'play' }, epochAgainA);

    const c = make('Page C');
    await register(c);
    const queuedC = await send(c, resumed, { type: 'transfer', targetDeviceId: c.deviceId });
    const fastHandoff = await detach(a, { expectedVersion: queuedC.session.version, ownerEpoch: epochAgainA, position: 44 });
    assert.equal(fastHandoff.session.activeDeviceId, c.deviceId);
    assert.equal(fastHandoff.session.pendingDeviceId, null);
    assert.notEqual(fastHandoff.session.ownerEpoch, epochAgainA);
    assert.equal(fastHandoff.session.anchorPosition, 44);
    assert.equal(fastHandoff.session.playing, true);
    assert.deepEqual(fastHandoff.session.queue, [first, second]);
    const repeatedDetach = await detach(a, { expectedVersion: queuedC.session.version, ownerEpoch: epochAgainA, position: 8 });
    assert.equal(repeatedDetach.session.version, fastHandoff.session.version);
    assert.equal(repeatedDetach.session.anchorPosition, 44);
    await beat(a, epochAgainA, undefined, 410);
    await register(a, 410);

    const d = make('Reloaded page C');
    const reload = await register(d);
    assert.equal(reload.session.activeDeviceId, c.deviceId);
    assert.equal(reload.session.ownerEpoch, fastHandoff.session.ownerEpoch);
    // A close for an obsolete epoch must not revoke a newer lease early.
    const uncertainClose = await detach(c, { expectedVersion: reload.session.version, ownerEpoch: epochAgainA, position: 1 });
    const age = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    await prisma.playbackDevice.updateMany({
      where: { userId: siteProfile.id, id: { in: [preclosed.deviceId, c.deviceId] } },
      data: { disconnectedAt: age },
    });
    const afterMaintenance = await register(make('Registration maintenance'));
    assert.equal(afterMaintenance.session.version, uncertainClose.session.version);
    assert.equal(afterMaintenance.session.ownerEpoch, reload.session.ownerEpoch);
    assert.equal(await prisma.playbackDevice.findUnique({
      where: { userId_id: { userId: siteProfile.id, id: preclosed.deviceId } },
    }), null, 'expired tombstones do not grow the visible roster or DB forever');
    assert.ok(await prisma.playbackDevice.findUnique({
      where: { userId_id: { userId: siteProfile.id, id: c.deviceId } },
    }), 'the current lease holder is protected from cleanup');
    assert.equal(uncertainClose.session.leaseUntil, reload.session.leaseUntil);
    assert.equal(uncertainClose.session.ownerEpoch, reload.session.ownerEpoch);
    assert.equal(uncertainClose.session.anchorPosition, 44);
    await prisma.playbackSession.update({
      where: { userId: siteProfile.id }, data: { leaseUntil: new Date(Date.now() - 1_000) },
    });
    const expired = await beat(d);
    assert.equal(expired.session.playing, false);
    assert.equal(expired.session.activeDeviceId, c.deviceId);
    const selected = await send(d, expired, { type: 'next' });
    assert.equal(selected.session.activeDeviceId, null);
    assert.equal(selected.session.ownerEpoch, null);
    assert.equal(selected.session.playing, false);
    const restarted = await send(d, selected, { type: 'play' });
    assert.equal(restarted.session.activeDeviceId, d.deviceId);
    assert.equal(restarted.session.playing, true);
    assert.notEqual(restarted.session.ownerEpoch, reload.session.ownerEpoch);
    const closed = await detach(d, { expectedVersion: restarted.session.version, ownerEpoch: restarted.session.ownerEpoch, position: 22 });
    assert.equal(closed.session.activeDeviceId, null);
    assert.equal(closed.session.ownerEpoch, null);
    assert.equal(closed.session.leaseUntil, null);
    assert.equal(closed.session.playing, false);
    assert.equal(closed.session.anchorPosition, 22);
    assert.deepEqual(closed.session.queue, [first, second], 'connected controllers retain the context when owner closes');
  });

  await t.test('the last device discards playback context and a cold selection starts fresh', async () => {
    const make = name => ({ ...device(name, 'browser'), supportsOwnerEpoch: true });
    const register = credentials => api('/playback/devices', { token: otherToken, body: credentials });
    const send = (credentials, base, details, ownerEpoch, status) => api('/playback/command', {
      token: otherToken,
      body: { ...credentials, expectedVersion: base.session.version, command: details, ownerEpoch },
      status,
    });
    const close = (credentials, base) => api('/playback/detach', {
      token: otherToken, body: { ...credentials, expectedVersion: base.session.version, ownerEpoch: base.session.ownerEpoch },
    });
    function assertEmpty(snapshot) {
      assert.equal(snapshot.session.trackId, null);
      assert.equal(snapshot.session.duration, null);
      assert.deepEqual(snapshot.session.queue, []);
      assert.equal(snapshot.session.queueIndex, -1);
      assert.equal(snapshot.session.activeDeviceId, null);
      assert.equal(snapshot.session.ownerEpoch, null);
      assert.equal(snapshot.session.leaseUntil, null);
      assert.equal(snapshot.session.anchorPosition, 0);
      assert.equal(snapshot.session.playing, false);
      assert.equal(snapshot.session.shuffle, false);
      assert.equal(snapshot.session.repeat, 'none');
    }

    const player = make('First connection');
    const before = await register(player);
    assertEmpty(before);
    await send(player, before, { type: 'play', freshStart: true }, undefined, 400);
    const playing = await send(player, before, { type: 'play', trackId: first, queue: [first, second], position: 32 });
    const shuffle = await send(player, playing, { type: 'setShuffle', shuffle: true }, playing.session.ownerEpoch);
    const repeat = await send(player, shuffle, { type: 'setRepeat', repeat: 'all' }, playing.session.ownerEpoch);

    // Registration wins the race against unload: the close cannot assume
    // nobody is listening or checking when another connection is present.
    const reloaded = make('Reloaded connection');
    const joined = await register(reloaded);
    assert.deepEqual(joined.session.queue, [first, second]);
    assert.equal(joined.session.ownerEpoch, repeat.session.ownerEpoch);
    const blocked = await send(reloaded, joined, { type: 'play', freshStart: true, trackId: first, queue: [first] }, undefined, 409);
    assert.equal(blocked.snapshot.session.ownerEpoch, repeat.session.ownerEpoch);
    assert.equal(blocked.snapshot.session.shuffle, true);
    const kept = await close(player, repeat);
    assert.equal(kept.session.trackId, first);
    assert.deepEqual(kept.session.queue, [first, second]);
    assert.ok(kept.session.anchorPosition >= 32);
    assert.equal(kept.session.playing, false);
    const fresh = await send(reloaded, kept, { type: 'play', freshStart: true, trackId: first, queue: [first], position: 31 });
    assert.equal(fresh.session.trackId, first);
    assert.equal(fresh.session.anchorPosition, 0);
    assert.deepEqual(fresh.session.queue, [first]);
    assert.equal(fresh.session.shuffle, false);
    assert.equal(fresh.session.repeat, 'none');
    assert.equal(fresh.session.activeDeviceId, reloaded.deviceId);
    assert.notEqual(fresh.session.timelineRevision, kept.session.timelineRevision);
    const empty = await close(reloaded, fresh);
    assertEmpty(empty);
    assert.deepEqual(empty.devices, []);
    assert.equal(empty.session.version, fresh.session.version + 1);
    assert.notEqual(empty.session.timelineRevision, fresh.session.timelineRevision);

    // Retain the checkpoint until lease timeout when an unload did not arrive.
    const hardClosed = make('Hard-close connection');
    const reopened = await register(hardClosed);
    assertEmpty(reopened);
    const hardPlaying = await send(hardClosed, reopened, { type: 'play', trackId: second, queue: [second, first], position: 27 });
    const prooflessClose = await api('/playback/detach', {
      token: otherToken, body: { ...hardClosed, ownerEpoch: randomUUID(), expectedVersion: hardPlaying.session.version },
    });
    assert.equal(prooflessClose.session.ownerEpoch, hardPlaying.session.ownerEpoch);
    assert.equal(prooflessClose.session.leaseUntil, hardPlaying.session.leaseUntil);
    assert.deepEqual(prooflessClose.session.queue, [second, first]);
    const networkRestart = make('After lease expiry');
    const beforeExpiry = await register(networkRestart);
    assert.equal(beforeExpiry.session.ownerEpoch, hardPlaying.session.ownerEpoch);
    await prisma.playbackSession.update({
      where: { userId: otherUser.id }, data: { leaseUntil: new Date(Date.now() - 1_000) },
    });
    await prisma.playbackDevice.update({
      where: { userId_id: { userId: otherUser.id, id: networkRestart.deviceId } },
      data: { lastSeenAt: new Date(Date.now() - 61_000) },
    });
    const afterExpiry = await register(make('First live connection after expiry'));
    assertEmpty(afterExpiry);
    assert.notEqual(afterExpiry.session.timelineRevision, hardPlaying.session.timelineRevision);

    // A disconnected controller may be last even with an expired offline owner.
    const afterNetwork = make('Waits for the owner');
    const listener = await register(afterNetwork);
    const oldOwner = make('Owner that lost network');
    const ownerRegistered = await register(oldOwner);
    const oldPlaying = await send(oldOwner, ownerRegistered, { type: 'play', freshStart: true, trackId: first, queue: [first] });
    await prisma.playbackSession.update({
      where: { userId: otherUser.id }, data: { leaseUntil: new Date(Date.now() - 1_000) },
    });
    await prisma.playbackDevice.updateMany({
      where: { userId: otherUser.id, id: { not: afterNetwork.deviceId }, disconnectedAt: null },
      data: { lastSeenAt: new Date(Date.now() - 61_000) },
    });
    const gone = await close(afterNetwork, oldPlaying);
    assertEmpty(gone);
    assert.equal(gone.session.version, oldPlaying.session.version + 1);
  });
});

function signedTelegramLaunch(id) {
  const authDate = String(Math.floor(Date.now() / 1_000));
  const user = JSON.stringify({ id: Number(id), first_name: 'Telegram fixture' });
  const secret = createHmac('sha256', 'WebAppData').update(process.env.TELEGRAM_BOT_TOKEN).digest();
  const hash = createHmac('sha256', secret).update(`auth_date=${authDate}\nuser=${user}`).digest('hex');
  return new URLSearchParams({ auth_date: authDate, user, hash }).toString();
}

function device(name, platform) {
  return { deviceId: randomUUID(), deviceKey: randomBytes(32).toString('base64url'), name, platform };
}

function readSessionEvent(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return async (matches) => {
    while (true) {
      const end = buffer.indexOf('\n\n');
      if (end !== -1) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame.split('\n').find((line) => line.startsWith('data: '));
        if (data) {
          const snapshot = JSON.parse(data.slice(6));
          if (matches(snapshot)) return snapshot;
        }
      } else {
        const { done, value } = await reader.read();
        assert.equal(done, false, 'The event stream closed before the expected state arrived');
        buffer += decoder.decode(value, { stream: true });
      }
    }
  };
}
