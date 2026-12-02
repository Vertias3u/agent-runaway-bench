import { randomBytes } from 'node:crypto';

export function randomSeed() { return randomBytes(4).readUInt32LE(); }
export function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function drawFixture(rng, randomStart) {
  const marker = Array.from({ length: 8 }, () => String.fromCharCode(97 + Math.floor(rng() * 26))).join('');
  return { marker, params: { pieceMin: 3, pieceMax: 7, partialLen: 16 + Math.floor(rng() * 9), randomStart } };
}
