(() => {
  window.__rtcMon?.stop();
  const samples = [];
  const marks = [];
  const pcs = new Set();
  const senders = new Set();
  const hits = {};
  const restores = [];

  // Find Meet's connections and video senders by noting `this` whenever Meet
  // calls a WebRTC method or reads a property, in this window and in any
  // same-origin iframe.
  const METHODS = {
    RTCPeerConnection: ['getStats', 'getSenders', 'getReceivers', 'getTransceivers', 'addTrack', 'addTransceiver', 'createOffer', 'createAnswer', 'setLocalDescription', 'setRemoteDescription', 'addIceCandidate', 'getConfiguration', 'setConfiguration'],
    RTCRtpSender: ['getStats', 'getParameters', 'setParameters', 'replaceTrack', 'setStreams'],
    RTCRtpTransceiver: ['setCodecPreferences'],
  };
  const GETTERS = {
    RTCPeerConnection: ['connectionState', 'iceConnectionState', 'signalingState', 'localDescription', 'remoteDescription', 'currentLocalDescription', 'currentRemoteDescription', 'sctp'],
    RTCRtpSender: ['track', 'transport', 'dtmf'],
    RTCRtpTransceiver: ['sender', 'mid', 'direction', 'currentDirection'],
  };
  const origs = new WeakMap(); // window -> { RTCPeerConnection: { getStats, getSenders }, RTCRtpSender: { getStats } }

  // `senderGet` is the original (unhooked) RTCRtpTransceiver sender getter.
  function note(cls, obj, senderGet) {
    if (cls === 'RTCPeerConnection') pcs.add(obj);
    else if (cls === 'RTCRtpSender') senders.add(obj);
    else if (cls === 'RTCRtpTransceiver' && senderGet) {
      try { const s = senderGet.call(obj); if (s) senders.add(s); } catch { /* ignore */ }
    }
  }

  function hookWindow(w) {
    if (origs.has(w)) return;
    const saved = {};
    for (const cls of Object.keys(METHODS)) {
      const proto = w[cls]?.prototype;
      if (!proto) continue;
      saved[cls] = {};
      const senderGet = cls === 'RTCRtpTransceiver' ? Object.getOwnPropertyDescriptor(proto, 'sender')?.get : null;
      for (const name of METHODS[cls]) {
        const fn = proto[name];
        if (typeof fn !== 'function') continue;
        saved[cls][name] = fn;
        proto[name] = function (...args) {
          hits[`${cls}.${name}`] = (hits[`${cls}.${name}`] || 0) + 1;
          note(cls, this, senderGet);
          return fn.apply(this, args);
        };
        restores.push(() => { proto[name] = fn; });
      }
      for (const name of GETTERS[cls]) {
        const d = Object.getOwnPropertyDescriptor(proto, name);
        if (!d?.get || !d.configurable) continue;
        Object.defineProperty(proto, name, {
          ...d,
          get() {
            hits[`${cls}.${name}`] = (hits[`${cls}.${name}`] || 0) + 1;
            note(cls, this, senderGet);
            return d.get.call(this);
          },
        });
        restores.push(() => Object.defineProperty(proto, name, d));
      }
    }
    origs.set(w, saved);
  }

  function hookAll() {
    hookWindow(window);
    for (let i = 0; i < window.frames.length; i++) {
      try { hookWindow(window.frames[i]); } catch { /* cross-origin frame */ }
    }
  }

  // Original (unhooked) methods for an object, from the window it came from.
  function orig(obj, cls, name) {
    for (const w of [window, ...Array.from({ length: window.frames.length }, (_, i) => window.frames[i])]) {
      try {
        if (obj instanceof w[cls]) return origs.get(w)?.[cls]?.[name];
      } catch { /* cross-origin */ }
    }
    return origs.get(window)?.[cls]?.[name];
  }

  async function scan() {
    hookAll(); // pick up iframes created later
    const outbound = {};
    const sources = {};
    let pair = null;
    const reports = [];
    for (const pc of [...pcs]) {
      try {
        if (pc.connectionState === 'closed') { pcs.delete(pc); continue; }
        for (const s of orig(pc, 'RTCPeerConnection', 'getSenders').call(pc)) senders.delete(s); // covered by the pc report
        reports.push(await orig(pc, 'RTCPeerConnection', 'getStats').call(pc));
      } catch (err) { console.warn('[rtc] pc stats failed', err); }
    }
    for (const s of [...senders]) {
      try {
        if (s.track && s.track.kind !== 'video') continue;
        reports.push(await orig(s, 'RTCRtpSender', 'getStats').call(s));
      } catch { senders.delete(s); }
    }
    for (const report of reports) {
      for (const r of report.values()) {
        if (r.type === 'outbound-rtp' && r.kind === 'video') {
          outbound[`${r.ssrc}${r.rid ? '/' + r.rid : ''}`] = {
            contentType: r.contentType || '', active: r.active, src: r.mediaSourceId,
            framesEncoded: r.framesEncoded, framesSent: r.framesSent,
            totalEncodeTime: r.totalEncodeTime, bytesSent: r.bytesSent,
            w: r.frameWidth, h: r.frameHeight, fps: r.framesPerSecond,
            qlr: r.qualityLimitationReason, qld: r.qualityLimitationDurations,
            enc: r.encoderImplementation,
          };
        } else if (r.type === 'media-source' && r.kind === 'video') {
          sources[r.id] = { frames: r.frames, fps: r.framesPerSecond, w: r.width, h: r.height };
        } else if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded' && r.availableOutgoingBitrate) {
          pair = { availOutKbps: Math.round(r.availableOutgoingBitrate / 1000), rttMs: Math.round((r.currentRoundTripTime || 0) * 1000) };
        }
      }
    }
    return { outbound, sources, pair };
  }

  // The screen share: streams marked contentType=screenshare, else the largest active video.
  function shareKeys(s) {
    const keys = Object.keys(s.outbound).filter((k) => s.outbound[k].active !== false);
    const marked = keys.filter((k) => s.outbound[k].contentType === 'screenshare');
    if (marked.length) return marked;
    const size = (k) => (s.outbound[k].w || 0) * (s.outbound[k].h || 0);
    return keys.length ? [keys.reduce((a, b) => (size(b) > size(a) ? b : a))] : [];
  }

  // Rates between two samples. The counters are cumulative, so this is exact
  // even if timers were throttled.
  function rates(a, b, key) {
    const x = a.outbound[key];
    const y = b.outbound[key];
    if (!x || !y) return null;
    const dt = (b.t - a.t) / 1000;
    const df = (y.framesEncoded ?? 0) - (x.framesEncoded ?? 0);
    const sa = a.sources[y.src];
    const sb = b.sources[y.src];
    const capFps = sa && sb && sb.frames != null ? (sb.frames - sa.frames) / dt : sb?.fps;
    const lim = (r) => +(((y.qld?.[r] ?? 0) - (x.qld?.[r] ?? 0))).toFixed(1);
    return {
      captureFps: capFps != null ? +capFps.toFixed(1) : '',
      encodedFps: +(df / dt).toFixed(1),
      sentFps: +(((y.framesSent ?? 0) - (x.framesSent ?? 0)) / dt).toFixed(1),
      kbps: Math.round((((y.bytesSent ?? 0) - (x.bytesSent ?? 0)) * 8) / dt / 1000),
      encodeMsPerFrame: df ? +((((y.totalEncodeTime ?? 0) - (x.totalEncodeTime ?? 0)) * 1000) / df).toFixed(1) : '',
      cpuLimitedSec: lim('cpu'),
      bwLimitedSec: lim('bandwidth'),
      limitReason: y.qlr,
      resolution: `${y.w}x${y.h}`,
      availOutKbps: b.pair?.availOutKbps ?? '',
    };
  }

  let liveFrom = null;
  let busy = false;
  async function sample() {
    if (busy) return;
    busy = true;
    try {
      const s = await scan();
      s.t = performance.now();
      s.clock = new Date().toLocaleTimeString();
      samples.push(s);
      liveFrom ??= s;
      if (s.t - liveFrom.t >= 5000) {
        const keys = shareKeys(s);
        if (!keys.length) {
          console.log(`[rtc] ${s.clock} waiting for outbound video · connections: ${pcs.size} · senders: ${senders.size} · iframes: ${window.frames.length} · hooks hit:`, JSON.stringify(hits));
        }
        for (const k of keys) {
          const r = rates(liveFrom, s, k);
          if (r) console.log(`[rtc] ${s.clock} ${k}: capture ${r.captureFps} · encoded ${r.encodedFps} · sent ${r.sentFps} fps · ${r.kbps} kbps · ${r.encodeMsPerFrame} ms/frame · limit ${r.limitReason} (cpu ${r.cpuLimitedSec}s)`);
        }
        liveFrom = s;
      }
    } catch (err) {
      console.warn('[rtc] sample failed', err);
    } finally {
      busy = false;
    }
  }

  // Table of the screen share in `seconds`-long buckets, with any marks.
  function summary(seconds = 10, { all = false } = {}) {
    const rows = [];
    let start = samples[0];
    for (const s of samples.slice(1)) {
      if (s.t - start.t < seconds * 1000 && s !== samples[samples.length - 1]) continue;
      const keys = all ? Object.keys(s.outbound) : shareKeys(s);
      const mk = marks.filter((m) => m.t > start.t && m.t <= s.t).map((m) => m.label).join(', ');
      for (const k of keys) {
        const r = rates(start, s, k);
        if (r) rows.push({ from: start.clock, to: s.clock, stream: k, ...r, mark: mk });
      }
      start = s;
    }
    console.table(rows);
    return rows;
  }

  // One row per mark: the share's rates from `skip` s after the mark (to let
  // the switch settle) up to the next mark. End a session with mark('end').
  function byMark(skip = 5) {
    const rows = [];
    marks.forEach((m, i) => {
      const end = marks[i + 1]?.t ?? Infinity;
      const inside = samples.filter((s) => s.t >= m.t + skip * 1000 && s.t <= end);
      if (inside.length < 2) return;
      const a = inside[0];
      const b = inside[inside.length - 1];
      for (const k of shareKeys(b)) {
        const r = rates(a, b, k);
        if (r) rows.push({ mark: m.label, sec: Math.round((b.t - a.t) / 1000), stream: k, ...r });
      }
    });
    console.table(rows);
    return rows;
  }

  function download() {
    const blob = new Blob([JSON.stringify({ samples, marks, hits, summary: summary(5), byMark: byMark() }, null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `share-stats-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    a.click();
  }

  hookAll();
  const timer = setInterval(sample, 1000);
  window.__rtcMon = {
    mark: (label) => { marks.push({ t: performance.now(), clock: new Date().toLocaleTimeString(), label }); },
    summary, byMark, download, samples, marks, pcs, senders, hits,
    stop: () => { clearInterval(timer); restores.forEach((r) => r()); },
  };
  console.log(`[rtc] Started (console context: ${location.href.slice(0, 60)}). Live line every 5 s. When done: __rtcMon.summary()  ·  __rtcMon.byMark()  ·  __rtcMon.download()  ·  __rtcMon.stop()`);
})();
