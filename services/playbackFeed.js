const { getSnapshot, subscribe } = require('./playback');

const feeds = new Map();
const COALESCE_MS = 40;
const FALLBACK_MS = 10_000;
const PRESENCE_TTL_MS = 3_000;

function eventKey(snapshot) {
  const { session, devices, serverTime, ownerPresence } = snapshot;
  const roster = devices
    .map(({ id, name, platform, online }) => [id, name, platform, online])
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([
    session.version, session.playing, session.positionAt,
    session.leaseUntil > serverTime, Math.floor((session.leaseUntil ?? 0) / 10_000), roster,
    ownerPresence ?? null,
  ]);
}

function isOlder(candidate, current) {
  if (!current) return false;
  for (const [a, b] of [
    [candidate.session.version, current.session.version],
    [candidate.session.leaseUntil ?? 0, current.session.leaseUntil ?? 0],
    [candidate.session.positionAt, current.session.positionAt],
    [candidate.serverTime, current.serverTime],
  ]) {
    if (a !== b) return a < b;
  }
  return false;
}

function createFeed(userId) {
  const listeners = new Set();
  let latest;
  let presence;
  let lastKey;
  let refreshing = false;
  let invalidated = false;
  let closed = false;
  let refreshTimer;
  let deliveryTimer;
  let immediateDelivery = false;

  function schedule(delay) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, delay);
  }

  function observePresence(incoming) {
    const { session, devices, serverTime } = latest;
    const valid = candidate => candidate && !session.pendingDeviceId && session.leaseUntil > serverTime &&
      candidate.deviceId === session.activeDeviceId && candidate.ownerEpoch === session.ownerEpoch &&
      devices.some(device => device.id === candidate.deviceId && device.online);
    if (!valid(presence)) presence = undefined;
    if (!valid(incoming.ownerPresence) || serverTime - incoming.serverTime > PRESENCE_TTL_MS) return false;

    const { deviceId, ownerEpoch, observedDeviceIds } = incoming.ownerPresence;
    presence ??= { deviceId, ownerEpoch, observed: new Map() };
    const expires = performance.now() + PRESENCE_TTL_MS;
    for (const id of observedDeviceIds) presence.observed.set(id, expires);
    return true;
  }

  function currentFrame() {
    // A plain snapshot racing a witness may win the coalescing window. Keep
    // valid witnesses briefly, but never carry them into another owner epoch.
    const { ownerPresence: _incoming, ...snapshot } = latest;
    if (presence) {
      const now = performance.now();
      const online = new Set(snapshot.devices.filter(device => device.online).map(device => device.id));
      for (const [id, expires] of presence.observed) {
        if (expires <= now || !online.has(id)) presence.observed.delete(id);
      }
      if (presence.observed.size) snapshot.ownerPresence = {
        deviceId: presence.deviceId, ownerEpoch: presence.ownerEpoch,
        observedDeviceIds: [...presence.observed.keys()].sort(),
      };
    }
    const key = eventKey(snapshot);
    return { key, payload: `event: session\ndata: ${JSON.stringify(snapshot)}\n\n` };
  }

  function deliver() {
    if (closed) return;
    const frame = currentFrame();
    if (frame.key === lastKey) return;
    lastKey = frame.key;
    for (const listener of listeners) listener(frame);
  }

  function queueDelivery(versionChanged) {
    if (immediateDelivery) return;
    if (versionChanged) {
      clearTimeout(deliveryTimer);
      deliveryTimer = undefined;
      immediateDelivery = true;
      queueMicrotask(() => {
        immediateDelivery = false;
        deliver();
      });
      return;
    }
    if (deliveryTimer) return;
    deliveryTimer = setTimeout(() => {
      deliveryTimer = undefined;
      deliver();
    }, COALESCE_MS);
  }

  function accept(snapshot) {
    if (closed) return;
    if (isOlder(snapshot, latest)) {
      if (observePresence(snapshot)) queueDelivery(false);
      return;
    }
    const versionChanged = latest && snapshot.session.version !== latest.session.version;
    latest = snapshot;
    observePresence(snapshot);
    queueDelivery(versionChanged);
    if (!refreshing && !invalidated) schedule(FALLBACK_MS);
  }

  async function refresh() {
    if (closed || refreshing) return;
    invalidated = false;
    refreshing = true;
    try {
      accept(await getSnapshot(userId));
    } catch (error) {
      console.warn('Playback event stream refresh failed:', error.code || error.name);
    } finally {
      refreshing = false;
      if (!closed) schedule(invalidated ? COALESCE_MS : FALLBACK_MS);
    }
  }

  const unsubscribe = subscribe(userId, snapshot => {
    if (snapshot) {
      accept(snapshot);
    } else {
      if (!invalidated && !refreshing) schedule(COALESCE_MS);
      invalidated = true;
    }
  });

  return listener => {
    listeners.add(listener);
    if (latest) {
      listener(currentFrame());
    } else if (!refreshing) {
      void refresh();
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size || closed) return;
      closed = true;
      clearTimeout(refreshTimer);
      clearTimeout(deliveryTimer);
      unsubscribe();
      feeds.delete(userId);
    };
  };
}

function watchPlayback(userId, listener) {
  if (!feeds.has(userId)) feeds.set(userId, createFeed(userId));
  return feeds.get(userId)(listener);
}

module.exports = { watchPlayback };
