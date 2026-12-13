import process from "node:process";

// `node --test` does not forward argv to the test files, so env vars are the
// reproducible way to fix the seed and the iteration budget (see docs/fuzz.md).
function positiveEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

const defaultIterations = process.env.FUZZ_PROFILE === "deep" ? 2000 : process.env.CI ? 50 : 200;

export const config = Object.freeze({
  seed: positiveEnv("FUZZ_SEED", Date.now()),
  iterations: positiveEnv("FUZZ_ITERATIONS", defaultIterations),
  profile: process.env.FUZZ_PROFILE || "default",
});

export const WEIRD_STRINGS = Object.freeze([
  "", " ", "   ", "001", "A1", "a'b", 'a"b', "a,b", "a;b", "a&b", "a=b",
  "línea\n", "tab\t", "áéíóú", "😀", "x".repeat(21), "x".repeat(300), "0", "null",
]);

export const WEIRD_NUMBERS = Object.freeze([
  0, -1, 1, 1.5, 1e12, Number.MAX_SAFE_INTEGER, "10", "abc", "NaN", "Infinity", "-0", -0,
]);

export const WEIRD_BOOLEANS = Object.freeze([true, false, "true", "false", 1, 0, "sí", null]);

export const WEIRD_DATES = Object.freeze([
  "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00-03:00",
  "2026-01-01_00.00.00.000-0300", "2026-01-01", "not-a-date", "", 0, "2026-13-99",
]);

export const WEIRD_IDS = Object.freeze([1, 999999, 0, -1, "001", "1", "abc", "%2F", "", "x".repeat(200)]);

const DEFAULT_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789áéíóú_-.";

export function deriveSeed(base, label) {
  let hash = 2166136261 >>> 0;
  for (const character of String(label)) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash ^ base) >>> 0;
}

export function createRandom(seed = config.seed) {
  let state = Number(seed) >>> 0;
  const next = () => {
    state = (state + 0x6D2B79F5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };

  const random = {
    seed: Number(seed) >>> 0,
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    bool: () => next() < 0.5,
    oneOf: (values) => values[Math.floor(next() * values.length)],
    string(chars = DEFAULT_CHARS, min = 1, max = 12) {
      const length = min + Math.floor(next() * (max - min + 1));
      let result = "";
      for (let index = 0; index < length; index++) result += chars[Math.floor(next() * chars.length)];
      return result;
    },
    date: () => random.oneOf(WEIRD_DATES),
    code: (index) => `FU${String(index).padStart(4, "0")}`,
    validFor(type, index = 0) {
      switch (type) {
        case "integer": return random.int(1, 5);
        case "decimal":
        case "number": return Number((index + 1 + next()).toFixed(2));
        case "boolean": return random.bool();
        case "date": return new Date(Date.UTC(2026, 0, 1 + index)).toISOString();
        default: return `fuzz-${index}-${random.string("abcdefghijklmnopqrstuvwxyz", 3, 8)}`;
      }
    },
    invalidFor(type) {
      switch (type) {
        case "integer": return random.oneOf(["abc", 1.5, null, ""]);
        case "decimal":
        case "number": return random.oneOf(["abc", null, ""]);
        case "boolean": return random.oneOf(["sí", 2, null]);
        case "date": return random.oneOf(["not-a-date", "", null, 0]);
        default: return random.oneOf([null, 123, {}, []]);
      }
    },
    subset(values) {
      return values.filter(() => random.bool());
    },
  };
  return random;
}

export function forEachIteration(seed, label, run) {
  const random = createRandom(deriveSeed(seed, label));
  const total = config.iterations;
  return { random, total, async run(body) {
    for (let index = 0; index < total; index++) await body(index, random, deriveSeed(seed, `${label}/${index}`));
  } };
}
