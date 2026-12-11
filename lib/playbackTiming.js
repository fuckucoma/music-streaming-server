const { performance } = require('node:perf_hooks');

const phases = ['auth', 'device', 'tx', 'catalog', 'session-lock', 'actor', 'write', 'snapshot'];

function createPlaybackTiming(now = () => performance.now()) {
  const started = now();
  const values = new Map();
  let attempts = 0;
  return {
    now,
    authDone() { this.add('auth', started); },
    add(phase, start) {
      if (!phases.includes(phase)) return;
      values.set(phase, (values.get(phase) ?? 0) + Math.max(0, now() - start));
    },
    attempt() { attempts++; },
    header() {
      const field = (phase, value) => phase + ';dur=' + value.toFixed(1);
      const fields = phases.filter(phase => values.has(phase)).map(phase => field(phase, values.get(phase)));
      fields.push(field('total', Math.max(0, now() - started)));
      if (attempts) fields.push('attempts;desc="' + attempts + '"');
      return fields.join(', ');
    },
  };
}

function measurePhase(timing, phase, operation) {
  if (!timing) return operation();
  return (async () => {
    const started = timing.now();
    try { return await operation(); }
    finally { timing.add(phase, started); }
  })();
}

module.exports = { createPlaybackTiming, measurePhase };
