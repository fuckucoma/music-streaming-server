const { createHash, randomUUID, timingSafeEqual } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Prisma } = require('@prisma/client');
const prisma = require('../lib/prisma');
const { measurePhase } = require('../lib/playbackTiming');
const {
  ONLINE_MS, PlaybackError, emptySession, hasLiveLease, leaseDeadline, boundedPosition,
  projectedPosition, presentSession, optionalPosition, validatePlaybackCommand, validateDeviceId,
  validatePositionReport, positionReportChanges, shuffledOrder, navigationCandidates, validateOwnerEpoch,
} = require('./playbackState');

const MAX_DEVICES = 20;
const DEVICE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PRESENCE_WRITE_INTERVAL = 10_000;
const WRITE_TRANSACTION_OPTIONS = { timeout: 10_000 };
const platforms = new Set(['browser', 'telegram']);
const events = new EventEmitter();

function subscribe(userId, listener) {
  const key = String(userId);
  events.on(key, listener);
  return () => events.off(key, listener);
}

function publishPlaybackChange(userId, snapshot) {
  events.emit(String(userId), snapshot);
}

async function changedSnapshot(userId, ownerPresence) {
  try {
    const snapshot = await getSnapshot(userId);
    if (ownerPresence && snapshot.session.activeDeviceId === ownerPresence.deviceId &&
        snapshot.session.ownerEpoch === ownerPresence.ownerEpoch && !snapshot.session.pendingDeviceId &&
        snapshot.session.leaseUntil > snapshot.serverTime) {
      const connected = new Set(snapshot.devices.filter(device => device.online).map(device => device.id));
      const observedDeviceIds = ownerPresence.observedDeviceIds.filter(id =>
        id !== ownerPresence.deviceId && connected.has(id));
      if (connected.has(ownerPresence.deviceId) && observedDeviceIds.length) {
        snapshot.ownerPresence = { ...ownerPresence, observedDeviceIds };
      }
    }
    publishPlaybackChange(userId, snapshot);
    return snapshot;
  } catch (error) {
    publishPlaybackChange(userId);
    throw error;
  }
}

async function databaseTime(connection = prisma) {
  const [row] = await connection.$queryRaw`SELECT clock_timestamp() AS "now"`;
  return row.now;
}

function deviceWhere(userId, id) {
  return { userId_id: { userId, id } };
}

function deviceCredentials(body) {
  const id = validateDeviceId(body?.deviceId);
  const { deviceKey } = body;
  if (typeof deviceKey !== 'string' || !/^[a-z\d_-]{32,128}$/i.test(deviceKey)) {
    throw new PlaybackError(400, 'Invalid device key');
  }
  const keyHash = createHash('sha256').update(deviceKey).digest('hex');
  return { id, keyHash };
}

function matchesDevice(device, credentials) {
  return Boolean(device && device.keyHash.length === credentials.keyHash.length &&
    timingSafeEqual(Buffer.from(device.keyHash), Buffer.from(credentials.keyHash)));
}

function expectedVersion(body) {
  const version = body?.expectedVersion;
  if (!Number.isInteger(version) || version < 0 || version > 2147483647) {
    throw new PlaybackError(400, 'Invalid session version');
  }
  return version;
}

function isOnline(device, now) {
  return Boolean(device && !device.disconnectedAt && now.getTime() - device.lastSeenAt.getTime() < ONLINE_MS);
}

async function hasOnlineDevices(db, userId, now) {
  return Boolean(await db.playbackDevice.findFirst({
    where: { userId, disconnectedAt: null, lastSeenAt: { gt: new Date(now.getTime() - ONLINE_MS) } },
    select: { id: true },
  }));
}

function resetPlayback(session, now) {
  if (!session || !(session.trackId != null || session.duration != null || session.queue.length ||
      session.queueIndex !== -1 || session.shuffleOrder.length || session.activeDeviceId ||
      session.ownerEpoch || session.pendingDeviceId || session.leaseUntil || session.handoffResume ||
      session.playing || session.position || session.shuffle || session.repeat !== 'none')) return null;
  return {
    activeDeviceId: null, ownerEpoch: null, pendingDeviceId: null, leaseUntil: null, handoffResume: false,
    trackId: null, duration: null, queue: [], queueIndex: -1, shuffleOrder: [],
    playing: false, position: 0, positionAt: now, shuffle: false, repeat: 'none', timelineRevision: randomUUID(),
  };
}

async function lockSession(db, userId) {
  const [session] = await db.$queryRaw`
    SELECT * FROM "PlaybackSession" WHERE "userId" = ${userId} FOR UPDATE`;
  return session;
}

async function getSnapshot(userId) {
  // Read both parts of the response in one round trip and one PostgreSQL snapshot.
  const [{ now, devices, ...session }] = await prisma.$queryRaw`
    SELECT clock_timestamp() AS "now", session.*, COALESCE((
      SELECT json_agg(device ORDER BY device."lastSeenAt" DESC, device.id)
      FROM (
        SELECT id, name, platform, (EXTRACT(EPOCH FROM "lastSeenAt") * 1000)::bigint AS "lastSeenAt"
        FROM "PlaybackDevice"
        WHERE "userId" = ${userId} AND "disconnectedAt" IS NULL
        ORDER BY "lastSeenAt" DESC, id
        LIMIT ${MAX_DEVICES}
      ) device
    ), '[]'::json) AS devices
    FROM (VALUES (${userId}::integer)) AS owner(id)
    LEFT JOIN "PlaybackSession" session ON session."userId" = owner.id`;
  const serverTime = now.getTime();
  return {
    serverTime,
    confirmsOwnerPresence: true,
    session: presentSession(session.userId === null ? emptySession : session, now),
    devices: devices.map(device => ({
      ...device,
      online: serverTime - device.lastSeenAt < ONLINE_MS,
    })),
  };
}

async function registerDevice(userId, body) {
  const credentials = deviceCredentials(body);
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) {
    throw new PlaybackError(400, 'Invalid device name');
  }
  if (!platforms.has(body.platform)) throw new PlaybackError(400, 'Invalid device platform');
  if (body.supportsOwnerEpoch !== undefined && typeof body.supportsOwnerEpoch !== 'boolean') {
    throw new PlaybackError(400, 'Invalid owner epoch support');
  }

  await prisma.$transaction(async tx => {
    // Serialize registration and eviction for this owner to enforce the roster cap.
    const owners = await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    if (!owners.length) throw new PlaybackError(401, 'Account no longer exists');
    const currentSession = await lockSession(tx, userId);
    const now = await databaseTime(tx);
    const where = deviceWhere(userId, credentials.id);
    const device = await tx.playbackDevice.findUnique({ where });
    const data = { name, platform: body.platform, lastSeenAt: now, supportsOwnerEpoch: body.supportsOwnerEpoch === true };
    const staleContext = currentSession && !hasLiveLease(currentSession, now) ? resetPlayback(currentSession, now) : null;
    const coldReset = staleContext && !await hasOnlineDevices(tx, userId, now) ? staleContext : null;
    if (device) {
      if (!matchesDevice(device, credentials)) throw new PlaybackError(403, 'Device credentials do not match');
      if (device.disconnectedAt) throw new PlaybackError(410, 'Playback connection is detached');
      await tx.playbackDevice.update({ where, data: { ...data, supportsOwnerEpoch: device.supportsOwnerEpoch || data.supportsOwnerEpoch } });
      if (coldReset) await tx.playbackSession.update({
        where: { userId }, data: { ...coldReset, version: { increment: 1 } },
      });
      return;
    }

    const session = currentSession ?? await tx.playbackSession.create({ data: { userId } });
    const protectedIds = [session.activeDeviceId, session.pendingDeviceId].filter(Boolean);
    const cutoff = new Date(now.getTime() - DEVICE_RETENTION_MS);
    const unprotected = { userId, id: { notIn: protectedIds } };
    // Hidden tombstones fence late requests for the full retention window,
    // but do not accumulate indefinitely as connections are replaced.
    await tx.playbackDevice.deleteMany({
      where: { ...unprotected, disconnectedAt: { lt: cutoff } },
    });
    const eligible = { ...unprotected, disconnectedAt: null };
    const pruned = await tx.playbackDevice.deleteMany({
      where: { ...eligible, lastSeenAt: { lt: cutoff } },
    });
    let evicted = false;
    if (await tx.playbackDevice.count({ where: { userId, disconnectedAt: null } }) >= MAX_DEVICES) {
      const offline = { ...eligible, lastSeenAt: { lt: new Date(now.getTime() - ONLINE_MS) } };
      const oldest = await tx.playbackDevice.findFirst({ where: offline, orderBy: { lastSeenAt: 'asc' } });
      if (!oldest) throw new PlaybackError(409, 'Too many playback devices are online');
      const removed = await tx.playbackDevice.deleteMany({ where: { ...offline, id: oldest.id } });
      if (!removed.count) throw new PlaybackError(409, 'Device roster changed');
      evicted = true;
    }
    if (coldReset || pruned.count || evicted) {
      await tx.playbackSession.update({ where: { userId }, data: { ...coldReset, version: { increment: 1 } } });
    }
    await tx.playbackDevice.create({ data: { ...data, ...credentials, userId } });
  }, WRITE_TRANSACTION_OPTIONS);
  return changedSnapshot(userId);
}

async function removeDevice(userId, targetDeviceId) {
  const id = validateDeviceId(targetDeviceId);
  await prisma.$transaction(async tx => {
    const session = await lockSession(tx, userId);
    const now = await databaseTime(tx);
    const device = await tx.playbackDevice.findUnique({ where: deviceWhere(userId, id) });
    if (!device || device.disconnectedAt) throw new PlaybackError(404, 'Playback device not found');
    if (isOnline(device, now)) throw new PlaybackError(409, 'Only offline devices can be removed');
    const wasActive = session?.activeDeviceId === id;
    const wasPending = session?.pendingDeviceId === id;
    if ((wasActive || wasPending) && hasLiveLease(session, now)) {
      throw new PlaybackError(409, 'Finish the active device handoff before removing this device');
    }

    const result = await tx.playbackDevice.deleteMany({
      where: { userId, id, disconnectedAt: null, lastSeenAt: { lte: new Date(now.getTime() - ONLINE_MS) } },
    });
    if (!result.count) throw new PlaybackError(409, 'Playback device came online');
    if (session) {
      const data = { version: { increment: 1 } };
      if (wasActive) Object.assign(data, {
        activeDeviceId: null, ownerEpoch: null, leaseUntil: null, position: projectedPosition(session, now),
        positionAt: now, playing: false, timelineRevision: randomUUID(),
      });
      if (wasPending) Object.assign(data, { pendingDeviceId: null, handoffResume: false });
      await tx.playbackSession.update({ where: { userId }, data });
    }
  });
  return changedSnapshot(userId);
}

async function detachDevice(userId, body) {
  const credentials = deviceCredentials(body);
  const epoch = validateOwnerEpoch(body.ownerEpoch);
  const version = body.expectedVersion === undefined ? undefined : expectedVersion(body);
  const reported = optionalPosition(body.position);
  await prisma.$transaction(async tx => {
    // Registration and detach share the account lock so an unload that wins
    // the race with registration can still leave a tombstone.
    const owners = await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    if (!owners.length) throw new PlaybackError(401, 'Account no longer exists');
    const session = await lockSession(tx, userId);
    const now = await databaseTime(tx);
    const where = deviceWhere(userId, credentials.id);
    const device = await tx.playbackDevice.findUnique({ where });
    if (!device) {
      await tx.playbackDevice.create({ data: {
        ...credentials, userId, name: 'Detached connection', platform: 'browser',
        lastSeenAt: now, disconnectedAt: now, supportsOwnerEpoch: true,
      } });
      return;
    }
    if (!matchesDevice(device, credentials)) throw new PlaybackError(403, 'Device credentials do not match');
    if (device.disconnectedAt) return;
    await tx.playbackDevice.update({ where, data: { disconnectedAt: now } });
    if (!session) return;
    const live = hasLiveLease(session, now);
    const stoppedOwner = session.activeDeviceId === credentials.id && Boolean(epoch && epoch === session.ownerEpoch);
    let changes;
    if ((stoppedOwner || !live) && !await hasOnlineDevices(tx, userId, now)) {
      changes = resetPlayback(session, now);
    } else if (session.pendingDeviceId === credentials.id) {
      // The outgoing device may already have stopped while sending its ACK.
      // Keep its lease fence but don't spontaneously resume the audio.
      changes = {
        pendingDeviceId: null, handoffResume: false, playing: false,
        position: projectedPosition(session, now), positionAt: now, timelineRevision: randomUUID(),
      };
    } else if (session.activeDeviceId === credentials.id && (stoppedOwner || !live)) {
      // Only a close for this ownership epoch proves the current output stopped.
      const position = epoch && version === session.version ? reported : undefined;
      const target = session.pendingDeviceId
        ? await tx.playbackDevice.findUnique({ where: deviceWhere(userId, session.pendingDeviceId) })
        : undefined;
      changes = isOnline(target, now) ? finishHandoff(session, now, position) : {
        activeDeviceId: null, ownerEpoch: null, pendingDeviceId: null,
        leaseUntil: null, handoffResume: false, playing: false,
        position: boundedPosition(position ?? projectedPosition(session, now), session.duration),
        positionAt: now, timelineRevision: randomUUID(),
      };
    }
    if (changes) await tx.playbackSession.update({
      where: { userId }, data: { ...changes, version: { increment: 1 } },
    });
  }, WRITE_TRANSACTION_OPTIONS);
  return changedSnapshot(userId);
}

function requireConnectedActor(device, credentials) {
  if (!matchesDevice(device, credentials)) throw new PlaybackError(403, 'Unknown playback device');
  if (device.disconnectedAt) throw new PlaybackError(410, 'Playback connection is detached');
}

function hasCurrentOwnerEpoch(actor, session, epoch) {
  return !actor.supportsOwnerEpoch || (session.ownerEpoch != null && epoch === session.ownerEpoch);
}

async function readDeviceSession(userId, body, touch = false) {
  const credentials = deviceCredentials(body);
  const where = deviceWhere(userId, credentials.id);
  const [row] = await prisma.$queryRaw`
    SELECT session.*, device."keyHash", device."lastSeenAt", device."disconnectedAt", clock_timestamp() AS "now"
    FROM "PlaybackDevice" device
    LEFT JOIN "PlaybackSession" session ON session."userId" = device."userId"
    WHERE device."userId" = ${userId} AND device.id = ${credentials.id}::uuid`;
  requireConnectedActor(row, credentials);
  if (touch && row.now.getTime() - row.lastSeenAt.getTime() >= PRESENCE_WRITE_INTERVAL) {
    const touched = await prisma.playbackDevice.updateMany({
      where: { userId, id: credentials.id, keyHash: credentials.keyHash, disconnectedAt: null, lastSeenAt: { lt: row.now } },
      data: { lastSeenAt: row.now },
    });
    if (!touched.count) {
      const current = await prisma.playbackDevice.findUnique({ where });
      requireConnectedActor(current, credentials);
    }
    // A competing presence write may have held a row lock. Sample the timeline again.
    return { credentials };
  }
  return { credentials, session: row };
}

function sessionUnchanged(a, b) {
  return a.version === b.version && a.ownerEpoch === b.ownerEpoch &&
    a.leaseUntil?.getTime() === b.leaseUntil?.getTime() &&
    a.position === b.position && a.positionAt.getTime() === b.positionAt.getTime();
}

function checkSession(session, version) {
  if (session?.userId == null) throw new PlaybackError(403, 'No registered playback session');
  if (version !== undefined && session.version !== version) throw new PlaybackError(409, 'Playback session changed');
}

async function readActor(db, userId, credentials) {
  const [actor] = await db.$queryRaw`
    SELECT "keyHash", "disconnectedAt", "supportsOwnerEpoch", clock_timestamp() AS "now"
    FROM "PlaybackDevice" WHERE "userId" = ${userId} AND id = ${credentials.id}::uuid`;
  requireConnectedActor(actor, credentials);
  return actor;
}

async function mutateSession(userId, credentials, initialSession, version, transition, lockTracks = false, timing) {
  for (let attempt = 0; attempt < 5; attempt++) {
    timing?.attempt?.();
    const updated = await prisma.$transaction(async db => {
      let before;
      let mutation;
      let actor;
      if (lockTracks) {
        // Catalog deletion locks tracks before the playback row. Preserve that
        // order for track-selection commands, then recheck the inputs below.
        before = attempt === 0 ? initialSession : undefined;
        if (!before) {
          [before] = await db.$queryRaw`
            SELECT *, clock_timestamp() AS "now" FROM "PlaybackSession" WHERE "userId" = ${userId}`;
        }
        checkSession(before, version);
        actor = await measurePhase(timing, 'actor', () => readActor(db, userId, credentials));
        mutation = await transition(before, actor.now, db, actor);
      }
      const session = await measurePhase(timing, 'session-lock', () => lockSession(db, userId));
      checkSession(session, version);
      // A detached controller need not change session version. The credential
      // check AFTER taking the same row lock as detach fences its in-flight writes.
      const current = await measurePhase(timing, 'actor', () => readActor(db, userId, credentials));
      if (lockTracks) {
        if (!sessionUnchanged(before, session) || current.supportsOwnerEpoch !== actor.supportsOwnerEpoch ||
            hasLiveLease(before, actor.now) !== hasLiveLease(session, current.now)) return false;
      } else {
        mutation = await transition(session, current.now, db, current);
      }
      if (!mutation) return true;
      const { changes, extendOnly } = mutation;
      await measurePhase(timing, 'write', () => db.playbackSession.update({
        where: { userId }, data: extendOnly ? changes : { ...changes, version: { increment: 1 } },
      }));
      return true;
    }, WRITE_TRANSACTION_OPTIONS);
    if (updated) return;
  }
  throw new PlaybackError(409, 'Playback session changed');
}

function claim(session, now, deviceId) {
  if (hasLiveLease(session, now)) return {};
  return { activeDeviceId: deviceId, ownerEpoch: randomUUID(), pendingDeviceId: null, handoffResume: false, leaseUntil: leaseDeadline(now) };
}

function finishHandoff(session, now, position) {
  return {
    timelineRevision: randomUUID(),
    activeDeviceId: session.pendingDeviceId,
    ownerEpoch: randomUUID(),
    pendingDeviceId: null,
    leaseUntil: leaseDeadline(now),
    handoffResume: false,
    playing: session.handoffResume && Boolean(session.trackId),
    position: boundedPosition(position ?? projectedPosition(session, now), session.duration),
    positionAt: now,
  };
}

function observedDevices(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_DEVICES) {
    throw new PlaybackError(400, 'Invalid observed playback devices');
  }
  return [...new Set(value.map(validateDeviceId))];
}

async function heartbeat(userId, body) {
  const observedDeviceIds = observedDevices(body?.observedDeviceIds);
  const { credentials, session: initialSession } = await readDeviceSession(userId, body, true);
  const deviceId = credentials.id;
  const epoch = validateOwnerEpoch(body.ownerEpoch);
  const report = validatePositionReport(body.report);
  let ownerPresence;
  await mutateSession(userId, credentials, initialSession, undefined, (session, now, _db, actor) => {
    const live = hasLiveLease(session, now);
    if (!live && session.pendingDeviceId === deviceId) {
      return { changes: finishHandoff(session, now) };
    }
    if (live && session.activeDeviceId === deviceId && !session.pendingDeviceId && hasCurrentOwnerEpoch(actor, session, epoch)) {
      const deadline = leaseDeadline(now);
      const renewed = deadline > session.leaseUntil;
      if (renewed && epoch && epoch === session.ownerEpoch && observedDeviceIds.length) {
        ownerPresence = { deviceId, ownerEpoch: epoch, observedDeviceIds };
      }
      const changes = { leaseUntil: renewed ? deadline : session.leaseUntil };
      return { changes: { ...changes, ...positionReportChanges(session, now, report) }, extendOnly: true };
    }
    return null;
  });
  if (body.waitForHandoff !== true) return changedSnapshot(userId, ownerPresence);

  let grant;
  let wake;
  let pendingVersion;
  let timer;
  const unsubscribe = subscribe(userId, snapshot => {
    if (snapshot?.session.activeDeviceId !== deviceId || snapshot.session.pendingDeviceId) return;
    if (!grant || snapshot.session.version > grant.session.version) grant = snapshot;
    if (grant.session.version > pendingVersion) wake?.(grant);
  });
  try {
    const snapshot = await changedSnapshot(userId, ownerPresence);
    if (snapshot.session.pendingDeviceId !== deviceId) return snapshot;
    pendingVersion = snapshot.session.version;
    if (grant?.session.version > snapshot.session.version) return grant;
    // The receiver already has an authenticated request in flight while the old output stops.
    return await new Promise(resolve => {
      wake = resolve;
      timer = setTimeout(() => resolve(snapshot), 2_500);
    });
  } finally {
    clearTimeout(timer);
    unsubscribe();
  }
}

async function acknowledge(userId, body) {
  const { credentials, session: initialSession } = await readDeviceSession(userId, body);
  const version = expectedVersion(body);
  const epoch = validateOwnerEpoch(body.ownerEpoch);
  const position = optionalPosition(body.position);
  await mutateSession(userId, credentials, initialSession, version, async (session, now, db, actor) => {
    if (session.activeDeviceId !== credentials.id) throw new PlaybackError(403, 'Only the outgoing device may acknowledge');
    if (!hasCurrentOwnerEpoch(actor, session, epoch)) throw new PlaybackError(409, 'Playback ownership changed');
    if (!session.pendingDeviceId) throw new PlaybackError(409, 'No pending handoff');
    const target = await db.playbackDevice.findUnique({ where: deviceWhere(userId, session.pendingDeviceId) });
    if (!isOnline(target, now)) {
      return { changes: {
        pendingDeviceId: null, handoffResume: false, playing: false, timelineRevision: randomUUID(),
        position: boundedPosition(position ?? projectedPosition(session, now), session.duration), positionAt: now,
      } };
    }
    return { changes: finishHandoff(session, now, position) };
  });
  return changedSnapshot(userId);
}

async function catalogTracks(db, ids, timing) {
  if (!ids.length) return new Map();
  // Track deletion locks the same rows before touching playback sessions.
  const tracks = await measurePhase(timing, 'catalog', () => db.$queryRaw(Prisma.sql`
    SELECT "id", "duration"
    FROM "Track"
    WHERE "id" IN (${Prisma.join(ids)})
    ORDER BY "id"
    FOR KEY SHARE
  `));
  return new Map(tracks.map(track => [track.id, track]));
}

async function firstNavigationTrack(db, queue, candidates, timing) {
  if (!candidates.length) return null;
  const ids = candidates.map(index => queue[index]);
  // Use the already-computed queue order, but lock only the first matching
  // catalog row. An unrelated deletion further into the queue must not block
  // navigation. Keep track-before-session ordering with catalog deletion.
  const [selected] = await measurePhase(timing, 'catalog', () => db.$queryRaw(Prisma.sql`
    SELECT track."id", track."duration", candidate.ordinality::integer AS "ordinal"
    FROM unnest(ARRAY[${Prisma.join(ids)}]::integer[]) WITH ORDINALITY AS candidate(id, ordinality)
    JOIN "Track" AS track ON track."id" = candidate.id
    ORDER BY candidate.ordinality
    LIMIT 1
    FOR KEY SHARE OF track
  `));
  return selected ? { ...selected, queueIndex: candidates[selected.ordinal - 1] } : null;
}

async function playChanges(db, session, now, deviceId, command, timing) {
  const fresh = command.freshStart === true;
  if (fresh && hasLiveLease(session, now) && session.activeDeviceId !== deviceId) {
    throw new PlaybackError(409, 'Another playback device still holds playback');
  }
  let queue = command.queue ?? (fresh ? [command.trackId] : session.queue);
  const trackId = command.trackId ?? (command.queue ? queue[0] : session.trackId);
  if (!trackId) throw new PlaybackError(409, 'Select a track first');
  if (!queue.includes(trackId)) queue = [trackId];
  const tracks = await catalogTracks(db, queue, timing);
  if (!tracks.has(trackId)) throw new PlaybackError(404, 'Track no longer exists');
  queue = queue.filter(id => tracks.has(id));
  const index = queue.indexOf(trackId);
  const duration = tracks.get(trackId).duration;
  const sameTrack = session.trackId === trackId;
  const unchangedQueue = queue.length === session.queue.length && queue.every((id, i) => id === session.queue[i]);
  const position = fresh ? 0 : command.position ?? (sameTrack ? projectedPosition(session, now) : 0);
  const playingFrom = duration !== null && position >= duration ? 0 : position;
  const movesTimeline = fresh || !sameTrack || !hasLiveLease(session, now) ||
    command.position !== undefined || playingFrom !== position;
  return {
    ...claim(session, now, deviceId),
    trackId,
    duration,
    queue,
    queueIndex: index,
    ...(fresh && { shuffle: false, repeat: 'none' }),
    shuffleOrder: fresh ? [] : session.shuffle && !(sameTrack && unchangedQueue)
      ? shuffledOrder(queue, index)
      : session.shuffleOrder,
    playing: true,
    position: boundedPosition(playingFrom, duration),
    positionAt: now,
    ...(movesTimeline && { timelineRevision: randomUUID() }),
  };
}

async function navigationChanges(db, session, now, deviceId, command, canClaimByNavigation, timing) {
  const fromEnded = command.type === 'ended';
  const position = projectedPosition(session, now);
  const live = hasLiveLease(session, now);
  if (fromEnded && (session.activeDeviceId !== deviceId || !live)) {
    throw new PlaybackError(403, 'Only the active device may finish a track');
  }
  if (fromEnded && command.trackId !== undefined && command.trackId !== session.trackId) {
    throw new PlaybackError(409, 'Track already changed');
  }
  if (!session.trackId || (fromEnded && !session.playing)) return null;
  if (fromEnded && session.repeat === 'one') {
    return { playing: true, position: 0, positionAt: now, timelineRevision: randomUUID() };
  }
  if (command.type === 'previous' && !command.skipRestart && position > 3) {
    return { playing: live && session.playing, position: 0, positionAt: now, timelineRevision: randomUUID() };
  }

  const candidates = navigationCandidates(session, command.type, fromEnded);
  const selected = await firstNavigationTrack(db, session.queue, candidates, timing);
  if (!selected) {
    return { playing: false, position: fromEnded ? session.duration ?? position : position, positionAt: now };
  }
  const { id: trackId, duration, queueIndex } = selected;
  if (command.type === 'previous' && command.skipRestart && trackId === session.trackId) {
    // At the start of the queue, Previous restarts in place without resuming
    // a paused session or changing the output device.
    return { playing: live && session.playing, position: 0, positionAt: now, timelineRevision: randomUUID() };
  }
  return {
    ...(canClaimByNavigation || live ? claim(session, now, deviceId) : {
      activeDeviceId: null, ownerEpoch: null, leaseUntil: null,
    }),
    trackId, duration, queueIndex,
    playing: live || canClaimByNavigation, position: 0, positionAt: now, timelineRevision: randomUUID(),
  };
}

async function transferChanges(db, userId, session, now, targetDeviceId) {
  const live = hasLiveLease(session, now);
  if (live && targetDeviceId === session.pendingDeviceId) return null;
  if (live && session.pendingDeviceId) throw new PlaybackError(409, 'Handoff is already pending');
  if (live && targetDeviceId === session.activeDeviceId) return null;

  const target = await db.playbackDevice.findUnique({ where: deviceWhere(userId, targetDeviceId) });
  if (!target || target.disconnectedAt) throw new PlaybackError(403, 'Unknown handoff target');
  if (!isOnline(target, now)) throw new PlaybackError(409, 'Handoff device is offline');
  if (live) return { pendingDeviceId: targetDeviceId, handoffResume: session.playing };

  return finishHandoff({
    ...session,
    pendingDeviceId: targetDeviceId,
    handoffResume: session.pendingDeviceId ? session.handoffResume : false,
  }, now);
}

async function commandChanges(db, userId, session, now, deviceId, command, actor, timing) {
  if (command.type === 'transfer') return transferChanges(db, userId, session, now, command.targetDeviceId);

  const live = hasLiveLease(session, now);
  if (session.pendingDeviceId && (live || command.type !== 'play')) {
    throw new PlaybackError(409, 'Handoff is pending');
  }
  if (session.pendingDeviceId && deviceId !== session.pendingDeviceId) {
    const target = await db.playbackDevice.findUnique({ where: deviceWhere(userId, session.pendingDeviceId) });
    if (isOnline(target, now)) throw new PlaybackError(409, 'Handoff is pending');
  }

  switch (command.type) {
    case 'play':
      return playChanges(db, session, now, deviceId, command, timing);
    case 'pause':
    case 'release': {
      if (command.type === 'release' && session.activeDeviceId !== deviceId) {
        throw new PlaybackError(403, 'Only the active device may release playback');
      }
      const reported = session.activeDeviceId === deviceId ? command.position : undefined;
      const position = boundedPosition(reported ?? projectedPosition(session, now), session.duration);
      const released = command.type === 'release' ? { activeDeviceId: null, ownerEpoch: null, leaseUntil: null } : {};
      return { ...released, playing: false, position, positionAt: now };
    }
    case 'seek':
      if (!session.trackId) throw new PlaybackError(409, 'Select a track first');
      return {
        playing: live && session.playing,
        position: boundedPosition(command.position, session.duration),
        positionAt: now,
        // Both SSE and HTTP identify a seek that the originating device already applied.
        timelineRevision: command.seekId && command.seekId !== session.timelineRevision ? command.seekId : randomUUID(),
      };
    case 'next':
    case 'previous':
    case 'ended':
      return navigationChanges(db, session, now, deviceId, command, !actor.supportsOwnerEpoch, timing);
    case 'setShuffle':
      if (session.shuffle === command.shuffle) return null;
      return { shuffle: command.shuffle, shuffleOrder: command.shuffle ? shuffledOrder(session.queue, session.queueIndex) : [] };
    case 'setRepeat':
      return session.repeat === command.repeat ? null : { repeat: command.repeat };
  }
}

async function applyCommand(userId, body, timing) {
  const { credentials, session: initialSession } = await measurePhase(timing, 'device', () => readDeviceSession(userId, body, true));
  const version = expectedVersion(body);
  const epoch = validateOwnerEpoch(body.ownerEpoch);
  const command = validatePlaybackCommand(body.command);
  const lockTracks = ['play', 'next', 'previous', 'ended'].includes(command.type);
  const transition = async (session, now, db, actor) => {
    const own = session.activeDeviceId === credentials.id;
    if (own && (hasLiveLease(session, now) || command.type === 'release' || command.type === 'ended') &&
        !hasCurrentOwnerEpoch(actor, session, epoch)) throw new PlaybackError(409, 'Playback ownership changed');
    const changes = await commandChanges(db, userId, session, now, credentials.id, command, actor, timing);
    return changes ? { changes } : null;
  };
  await measurePhase(timing, 'tx', () =>
    mutateSession(userId, credentials, initialSession, version, transition, lockTracks, timing));
  return measurePhase(timing, 'snapshot', () => changedSnapshot(userId));
}

module.exports = {
  getSnapshot, registerDevice, removeDevice, detachDevice, heartbeat, acknowledge, applyCommand, subscribe,
  publishPlaybackChange, PlaybackError,
};
