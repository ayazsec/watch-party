// Wire validation and sender authentication for v4 rooms.
const VIDEO_ACTIONS = ['play', 'pause', 'seek'];
const HOST_ONLY = new Set(['tick', 'where', 'latr']);
const ORDERED_LANES = Object.freeze({ video: 'playback', cd: 'playback', tick: 'playback', buf: 'buffering', where: 'destination' });
const REACTIONS = ['😂', '😱', '❤️', '🔥', '👏', '😢'];
const MAX_CIPHERTEXT = 8192;
const MAX_SENDS = 2 ** 20;
const MAX_SENDERS = 64;
const REPLAY_WIDTH = 64n;
const REPLAY_MASK = (1n << REPLAY_WIDTH) - 1n;
const MAX_MESSAGE_AGE = 2 * 60 * 1000;
const CLOCK_SKEW = 30 * 1000;
const SIGNING = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGNATURE = { name: 'ECDSA', hash: 'SHA-256' };
const playTime = (value) => Number.isFinite(value) && value >= 0 && value <= 7 * 86400;
const isBool = (value) => typeof value === 'boolean';
const isName = (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 20;
const textWithin = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit;
const latencyId = (value) => typeof value === 'string' && /^[a-z0-9]{1,12}$/.test(value);

function validData(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return false;
  const empty = () => Object.keys(d).length === 1;
  switch (d.t) {
    case 'hello': case 'here': case 'bye': case 'ping': case 'typing':
      return empty();
    case 'chat': return Object.keys(d).length === 2 && textWithin(d.text, 500);
    case 'react': return Object.keys(d).length === 2 && REACTIONS.includes(d.e);
    case 'cd': return Object.keys(d).length === 2 && playTime(d.time);
    case 'buf': return Object.keys(d).length === 3 && isBool(d.on) && playTime(d.time);
    case 'tick': return Object.keys(d).length === 4 && playTime(d.time) && isBool(d.paused) && playTime(d.dur);
    case 'video':
      return Object.keys(d).every((k) => ['t', 'action', 'time', 'paused'].includes(k)) &&
        VIDEO_ACTIONS.includes(d.action) && playTime(d.time) && (d.paused == null || isBool(d.paused));
    case 'lat': return Object.keys(d).length === 2 && latencyId(d.id);
    case 'latr': return Object.keys(d).length === 3 && latencyId(d.id) && !!decode64(d.for, 65);
    case 'where': return Object.keys(d).length === 2 && !!safeDestination(d.url);
    default: return false;
  }
}

async function senderIdentity(saved) {
  if (saved) {
    const key = await crypto.subtle.importKey('jwk', saved.privateKey, SIGNING, false, ['sign']);
    return { key, saved, id: saved.id };
  }
  const keys = await crypto.subtle.generateKey(SIGNING, true, ['sign', 'verify']);
  const id = b64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
  const privateKey = await crypto.subtle.exportKey('jwk', keys.privateKey);
  return { key: keys.privateKey, saved: { id, privateKey }, id };
}

function signedBytes(room, fields) {
  return te.encode(JSON.stringify(['v4', room.topic, ...fields]));
}

function advanceReplay(previous, seq) {
  if (!previous) return { high: seq, bits: '1' };
  const bits = BigInt('0x' + previous.bits);
  const offset = Math.abs(seq - previous.high);
  if (seq > previous.high) {
    const shifted = offset >= Number(REPLAY_WIDTH) ? 0n : bits << BigInt(offset);
    return { high: seq, bits: ((shifted & REPLAY_MASK) | 1n).toString(16) };
  }
  if (offset >= Number(REPLAY_WIDTH)) return null;
  const bit = 1n << BigInt(offset);
  return bits & bit ? null : { high: previous.high, bits: (bits | bit).toString(16) };
}

async function verifyEnvelope(room, wire) {
  if (!Array.isArray(wire) || wire.length !== 6) return null;
  const [seq, at, from, n, d, signature] = wire;
  const now = Date.now();
  if (!Number.isSafeInteger(seq) || seq < 1 || seq > MAX_SENDS || !Number.isSafeInteger(at) ||
      at < now - MAX_MESSAGE_AGE || at > now + CLOCK_SKEW || from === room.myId || !isName(n) || !validData(d)) return null;
  if (HOST_ONLY.has(d.t) && from !== room.hostId) return null;
  const raw = decode64(from, 65);
  const sig = decode64(signature, 64);
  if (!raw || !sig || raw[0] !== 4) return null;
  const previous = room.replay.get(from);
  if ((!previous && room.replay.size >= MAX_SENDERS) || !advanceReplay(previous, seq)) return null;
  try {
    const key = room.verifyKeys.get(from) || await crypto.subtle.importKey('raw', raw, SIGNING, false, ['verify']);
    if (!await crypto.subtle.verify(SIGNATURE, key, sig, signedBytes(room, wire.slice(0, 5)))) return null;
    return { ...d, n, from, seq, key };
  } catch {
    return null;
  }
}
