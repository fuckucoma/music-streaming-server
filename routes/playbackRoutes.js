const express = require('express');
const { authenticateToken, readAuthenticatedUser } = require('../middlewares/auth');
const {
  getSnapshot, registerDevice, removeDevice, detachDevice, heartbeat, acknowledge, applyCommand, PlaybackError,
} = require('../services/playback');
const { watchPlayback } = require('../services/playbackFeed');
const { createPlaybackTiming, measurePhase } = require('../lib/playbackTiming');

const router = express.Router();
const owners = new Map();
const MAX_STREAMS = 64;
const MAX_OWNER_STREAMS = 8;
const KEEPALIVE_INTERVAL = 12_000;
const STREAM_DURATION = 60_000;
let openStreams = 0;

router.use((req, _res, next) => {
  if (req.method === 'POST' && /^\/command\/?$/i.test(req.path)) req.playbackTiming = createPlaybackTiming();
  next();
});
router.use(authenticateToken, (req, res, next) => {
  req.playbackTiming?.authDone();
  res.set('Cache-Control', 'no-store');
  next();
});

function sendPlaybackTiming(req, res) {
  if (!req.playbackTiming) return;
  res.set('Server-Timing', req.playbackTiming.header());
  // JavaScript may read this header only on the already allowlisted origin.
  // Don't grant wildcard Timing-Allow-Origin access to this authenticated path.
  const origin = req.get('Origin');
  if (origin && res.get('Access-Control-Allow-Origin') === origin) {
    res.append('Access-Control-Expose-Headers', 'Server-Timing');
  }
}

function playbackEndpoint(handler) {
  return async (req, res, next) => {
    const { userId } = req.user;
    try {
      const snapshot = await handler(userId, req.body, req.params, req.playbackTiming);
      sendPlaybackTiming(req, res);
      res.json(snapshot);
    } catch (error) {
      if (error instanceof PlaybackError && error.status === 409) {
        try {
          const snapshot = await measurePhase(req.playbackTiming, 'snapshot', () => getSnapshot(userId));
          sendPlaybackTiming(req, res);
          return res.status(409).json({ error: error.message, snapshot });
        } catch (readError) {
          sendPlaybackTiming(req, res);
          return next(readError);
        }
      }
      sendPlaybackTiming(req, res);
      if (error instanceof PlaybackError) return res.status(error.status).json({ error: error.message });
      return next(error);
    }
  };
}

router.get('/session', playbackEndpoint(getSnapshot));
router.post('/devices', playbackEndpoint(registerDevice));
router.delete('/devices/:deviceId', playbackEndpoint((userId, body, params) => removeDevice(userId, params.deviceId)));
router.post('/detach', playbackEndpoint(detachDevice));
router.post('/heartbeat', playbackEndpoint(heartbeat));
router.post('/ack', playbackEndpoint(acknowledge));
router.post('/command', playbackEndpoint((userId, body, _params, timing) => applyCommand(userId, body, timing)));

router.get('/events', (req, res) => {
  const { userId } = req.user;
  const count = owners.get(userId) ?? 0;
  if (openStreams >= MAX_STREAMS || count >= MAX_OWNER_STREAMS) {
    return res.set('Retry-After', '5').status(429).json({ error: 'Too many open playback streams' });
  }
  owners.set(userId, count + 1);
  openStreams++;
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'private, no-store, no-transform',
    'X-Accel-Buffering': 'no',
  });
  let closed = false;
  let lastEvent;
  let pendingFrame;
  let delivering = false;
  let unsubscribe = () => {};

  function finish() {
    if (closed) return;
    closed = true;
    clearInterval(keepaliveTimer);
    clearTimeout(expiryTimer);
    unsubscribe();
    openStreams--;
    const remaining = owners.get(userId) - 1;
    if (remaining) owners.set(userId, remaining);
    else owners.delete(userId);
    if (!res.destroyed && !res.writableEnded) res.end();
  }

  function send(value) {
    if (closed) return;
    if (res.destroyed || !res.write(value)) finish();
  }

  async function deliver(frame) {
    pendingFrame = frame;
    if (closed || delivering) return;
    delivering = true;
    try {
      while (pendingFrame && !closed) {
        const { key, payload } = pendingFrame;
        pendingFrame = undefined;
        if (key === lastEvent) continue;
        const auth = await readAuthenticatedUser(req.headers.authorization);
        if (closed) return;
        if (auth?.userId !== userId) return finish();
        lastEvent = key;
        send(payload);
      }
    } catch (error) {
      console.warn('Playback event stream delivery failed:', error.code || error.name);
      finish();
    } finally {
      delivering = false;
    }
  }

  const keepaliveTimer = setInterval(() => send(': keepalive\n\n'), KEEPALIVE_INTERVAL);
  const expiryTimer = setTimeout(finish, STREAM_DURATION);
  res.once('close', finish);
  if (res.destroyed) return finish();
  res.flushHeaders();
  send('retry: 2000\n\n');
  if (!closed) unsubscribe = watchPlayback(userId, deliver);
});

module.exports = router;
