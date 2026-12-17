// rng.mjs: a small seeded pseudo-random generator, so every result in this folder is reproducible.
//
// Algorithm: xoshiro128** (Blackman and Vigna), state seeded through splitmix32.
// Only 32-bit integer operations (Math.imul, shifts, xor) are used, so the same seed gives the
// same stream on every JavaScript engine. Not for cryptography.
//
// Stable API:
//   createRng(seed)            seed: uint32 integer or string -> rng
//   rngFromState([s0,s1,s2,s3]) raw xoshiro128** state (for known-answer tests) -> rng
//   deriveSeed(...parts)       strings/integers -> uint32 seed (FNV-1a over the joined parts, then mixed)
//   hashString(str)            FNV-1a 32-bit -> uint32
//   rng.nextUint32()           next raw 32-bit output
//   rng.next()                 uniform in [0, 1) with 32-bit resolution
//   rng.int(n)                 uniform integer in [0, n), n a positive integer <= 2^32
//   rng.state()                copy of the four state words

function rotl(x, k) {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

export function hashString(str) {
  if (typeof str !== 'string') throw new TypeError('hashString: expected a string');
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function mix32(x) {
  // murmur3 finalizer: spreads the bits of x
  x = x >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

export function deriveSeed(...parts) {
  if (parts.length === 0) throw new TypeError('deriveSeed: give at least one part');
  for (const p of parts) {
    const ok = typeof p === 'string' || (Number.isInteger(p) && p >= 0);
    if (!ok) throw new TypeError('deriveSeed: parts must be strings or non-negative integers');
  }
  return mix32(hashString(parts.map(String).join('\u001f')));
}

function splitmix32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x9e3779b9) >>> 0;
    let t = a ^ (a >>> 16);
    t = Math.imul(t, 0x21f0aaad) >>> 0;
    t ^= t >>> 15;
    t = Math.imul(t, 0x735a2d97) >>> 0;
    t ^= t >>> 15;
    return t >>> 0;
  };
}

function makeRng(s0, s1, s2, s3) {
  s0 >>>= 0; s1 >>>= 0; s2 >>>= 0; s3 >>>= 0;
  if ((s0 | s1 | s2 | s3) === 0) throw new RangeError('rng: the all-zero state is not allowed');
  function nextUint32() {
    const result = Math.imul(rotl(Math.imul(s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (s1 << 9) >>> 0;
    s2 = (s2 ^ s0) >>> 0;
    s3 = (s3 ^ s1) >>> 0;
    s1 = (s1 ^ s2) >>> 0;
    s0 = (s0 ^ s3) >>> 0;
    s2 = (s2 ^ t) >>> 0;
    s3 = rotl(s3, 11);
    return result;
  }
  return {
    nextUint32,
    next() {
      return nextUint32() / 4294967296;
    },
    int(n) {
      if (!Number.isInteger(n) || n <= 0 || n > 4294967296) throw new RangeError('rng.int: n must be an integer in [1, 2^32]');
      return Math.floor((nextUint32() / 4294967296) * n);
    },
    state() {
      return [s0, s1, s2, s3];
    },
  };
}

export function rngFromState(state) {
  if (!Array.isArray(state) || state.length !== 4 || !state.every((w) => Number.isInteger(w) && w >= 0 && w <= 0xffffffff)) {
    throw new TypeError('rngFromState: expected four uint32 words');
  }
  return makeRng(state[0], state[1], state[2], state[3]);
}

export function createRng(seed) {
  let s;
  if (typeof seed === 'string') s = deriveSeed(seed);
  else if (Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff) s = seed >>> 0;
  else throw new TypeError('createRng: seed must be a uint32 integer or a string');
  const sm = splitmix32(s);
  let w = [sm(), sm(), sm(), sm()];
  if ((w[0] | w[1] | w[2] | w[3]) === 0) w = [1, 0, 0, 0];
  return makeRng(w[0], w[1], w[2], w[3]);
}
