// SPDX-License-Identifier: MIT
// Programs for differential testing of rung's simulator against PLCSIM Advanced (prove.mjs): seeded random function
// blocks within the subset the simulator claims (docs/testing.md), each with an instance DB and a test file.
//
//   node tools/prove/gen.mjs --seed 1 --count 20 --out tests/simdiff
//
// Every expression is typed by construction (operands of one type, explicit *_TO_* conversions), so TIA Portal
// compiles it without implicit conversions. A real converted to an integer is first limited to the integer's range:
// out of range the result is undefined on a CPU, and the simulator refuses it. Loops are bounded; divisors may be 0.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** mulberry32: the same programs for the same seed on every machine. */
export function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = (list) => list[Math.floor(next() * list.length)];
  return { next, int, pick };
}

const INTS = { SInt: [-128, 127], Int: [-32768, 32767], DInt: [-2147483648, 2147483647], USInt: [0, 255], UInt: [0, 65535], UDInt: [0, 4294967295] };
const BITS = { Byte: 8, Word: 16, DWord: 32 };
const REALS = ["Real", "LReal"];
const NUMERIC = [...Object.keys(INTS), ...REALS];
const TYPES = [...NUMERIC, ...Object.keys(BITS), "Bool"];
// a real limited to this range before it becomes the integer (inside every integer's range, with fractions)
const SAFE = { SInt: [-100, 100], Int: [-30000, 30000], DInt: [-2e9, 2e9], USInt: [0, 250], UInt: [0, 65000], UDInt: [0, 4e9] };
const signed = (t) => t === "SInt" || t === "Int" || t === "DInt";

export function program(seed, n) {
  const r = rng(seed * 1000 + n);
  const name = `FB_Sd${n}`;
  const inputs = [];
  const kinds = [...new Set([r.pick(Object.keys(INTS)), r.pick(Object.keys(INTS)), r.pick(REALS), r.pick(Object.keys(BITS)), "Bool", r.pick(TYPES)])];
  kinds.forEach((t, k) => inputs.push({ name: `in${k}`, type: t }), kinds.forEach((t, k) => r.next() < 0.5 && inputs.push({ name: `in${k}b`, type: t })));
  const of = (t) => inputs.filter((v) => v.type === t);
  const lit = (t) => {
    if (t === "Bool") return r.pick(["TRUE", "FALSE"]);
    if (t in BITS) return `${t.toUpperCase()}#16#${r.int(0, 2 ** BITS[t] - 1).toString(16).toUpperCase()}`;
    if (REALS.includes(t)) return r.pick(["0.5", "2.5", "-1.5", "0.1", "3.0", "1.0E3", "-0.25", "7.75"]);
    const [lo, hi] = INTS[t];
    const n = r.pick([r.int(Math.max(lo, -9), Math.min(hi, 9)), r.int(Math.max(lo, -1000), Math.min(hi, 1000)), hi, lo === 0 ? 1 : lo + 1]);
    return n < 0 ? `(${n})` : String(n);
  };
  // a divisor the compiler may fold to 0 (0, or literals with a division such as 1 / 159) is a compile error; a variable that is 0 is what
  // the test is after
  const nonZero = (t, e) => {
    const zero = /^\(?-?[\d.]+\)?$/.test(e) ? Number(e.replace(/[()]/g, "")) === 0 : !/#/.test(e) && /\/|MOD/.test(e);
    return zero ? (REALS.includes(t) ? "3.0" : "3") : e;
  };
  const BIT_FROM = { Byte: ["USInt", "SInt"], Word: ["Int", "UInt"], DWord: ["DInt", "UDInt"] };

  const expr = (t, depth) => {
    const leaf = () => {
      const vars = of(t);
      if (vars.length && r.next() < 0.7) return `#${r.pick(vars).name}`;
      if (t !== "Bool" && r.next() < 0.4) {
        const from = r.pick(t in BITS ? BIT_FROM[t] : t in INTS ? [...Object.keys(INTS), ...REALS] : [...Object.keys(INTS), ...REALS]);
        const src = of(from);
        if (src.length && from !== t) return conv(from, t, `#${r.pick(src).name}`);
      }
      return lit(t);
    };
    if (depth <= 0 || r.next() < 0.25) return leaf();
    const a = () => expr(t, depth - 1);
    // the left operand holds a variable: an expression of literals alone is folded (or refused) by the compiler
    const v = () => {
      const e = expr(t, depth - 1);
      return /#/.test(e) || !of(t).length ? e : `#${r.pick(of(t)).name}`;
    };
    if (t === "Bool") {
      const k = r.int(0, 4);
      if (k === 0) return `NOT (${v()})`;
      if (k === 1) return `(${v()} ${r.pick(["AND", "OR", "XOR"])} ${a()})`;
      if (k === 2) {
        const bt = r.pick(Object.keys(BITS));
        const v = of(bt);
        if (v.length) return `#${r.pick(v).name}.%X${r.int(0, BITS[bt] - 1)}`;
      }
      const ct = r.pick(NUMERIC.filter((x) => of(x).length));
      if (!ct) return leaf();
      const left = expr(ct, depth - 1);
      return `(${/#/.test(left) ? left : `#${r.pick(of(ct)).name}`} ${r.pick(["<", "<=", ">", ">=", "=", "<>"])} ${expr(ct, depth - 1)})`;
    }
    if (t in BITS) {
      const k = r.int(0, 4);
      if (k === 0) return `NOT ${v()}`;
      if (k === 1) return `${r.pick(["SHL", "SHR", "ROL", "ROR"])}(IN := ${v()}, N := ${r.int(0, BITS[t] + 2)})`;
      return `(${v()} ${r.pick(["AND", "OR", "XOR"])} ${a()})`;
    }
    const real = REALS.includes(t);
    const k = r.int(0, 9);
    if (k <= 4) {
      const op = r.pick(real ? ["+", "-", "*", "/"] : ["+", "-", "*", "/", "MOD"]);
      return `(${v()} ${op} ${op === "/" || op === "MOD" ? nonZero(t, a()) : a()})`;
    }
    if (k === 5 && (real || signed(t))) return `ABS(${v()})`;
    if (k === 6) return `${r.pick(["MIN", "MAX"])}(IN1 := ${v()}, IN2 := ${a()})`;
    if (k === 7) {
      const b = of("Bool");
      if (b.length) return `SEL(G := #${r.pick(b).name}, IN0 := ${a()}, IN1 := ${a()})`;
    }
    if (k === 8 && real) return r.pick(["SQRT(ABS(@))", "SIN(@)", "COS(@)", "LN(1.0 + ABS(@))"]).replace("@", v());
    if (k === 8 && !real) {
      const lo = Number(lit(t).replace(/[()]/g, "")), hi = Number(lit(t).replace(/[()]/g, ""));
      const paren = (x) => (x < 0 ? `(${x})` : String(x));
      return `LIMIT(MN := ${paren(Math.min(lo, hi))}, IN := ${v()}, MX := ${paren(Math.max(lo, hi))})`;
    }
    return leaf();
  };
  const conv = (from, to, e) => {
    if (REALS.includes(from) && to in INTS) {
      const [lo, hi] = SAFE[to];
      return `${from.toUpperCase()}_TO_${to.toUpperCase()}(LIMIT(MN := ${lo}.0, IN := ${e}, MX := ${hi}.0))`;
    }
    return `${from.toUpperCase()}_TO_${to.toUpperCase()}(${e})`;
  };

  const outputs = [];
  const body = [];
  const nOut = r.int(4, 7);
  for (let k = 0; k < nOut; k++) {
    const t = r.pick(TYPES);
    outputs.push({ name: `out${k}`, type: t });
    body.push(`   #out${k} := ${expr(t, r.int(1, 3))};`);
  }
  // statics that carry values from cycle to cycle: sums that wrap around, a toggling bit, a running minimum
  const statics = [];
  const acc = r.pick(Object.keys(INTS));
  statics.push({ name: "acc", type: acc });
  body.push(`   #acc := #acc + ${expr(acc, 1)};`);
  const st2 = r.pick(TYPES);
  statics.push({ name: "mem", type: st2 });
  body.push(`   #mem := ${expr(st2, 2)};`);
  if (st2 !== "Bool" && !(st2 in BITS)) body.push(`   #acc := #acc ${r.pick(["+", "-"])} ${st2 === acc ? "#mem" : conv(st2, acc, "#mem")};`);

  const decl = (vars) => vars.map((v) => `      ${v.name} : ${v.type};`).join("\n");
  const scl = `FUNCTION_BLOCK "${name}"
{ S7_Optimized_Access := 'TRUE' }
VERSION : 0.1
   VAR_INPUT
${decl(inputs)}
   END_VAR

   VAR_OUTPUT
${decl(outputs)}
   END_VAR

   VAR
${decl(statics)}
   END_VAR


BEGIN
${body.join("\n")}
END_FUNCTION_BLOCK
`;
  const value = (t) => {
    if (t === "Bool") return r.next() < 0.5;
    if (t in BITS) return r.pick([0, 2 ** BITS[t] - 1, r.int(0, 2 ** BITS[t] - 1), 1, 2 ** (BITS[t] - 1)]);
    if (REALS.includes(t)) return r.pick([0.5, 2.5, -2.5, 1.5, -0.5, 0.1, 1e10, -3.75, 100.25, 0, r.int(-100000, 100000) / 8]);
    const [lo, hi] = INTS[t];
    return r.pick([lo, hi, hi - 1, lo + 1, 0, r.int(lo, hi), r.int(Math.max(lo, -100), Math.min(hi, 100))]);
  };
  const steps = () => Array.from({ length: r.int(2, 4) }, () => ({ set: Object.fromEntries(inputs.filter(() => r.next() < 0.8).map((v) => [v.name, value(v.type)])), cycle: r.int(1, 3) }));
  const cases = [{ name: "a", steps: steps() }, { name: "b", steps: steps() }];
  return { name, db: `Sd${n}_DB`, scl, test: { block: name, cycle: "10ms", cases } };
}

/** A test file as rung reads it (YAML flow maps; booleans and numbers as they are). */
export function yaml(test) {
  const v = (x) => (typeof x === "string" ? JSON.stringify(x) : Object.is(x, -0) ? "-0.0" : String(x));
  const map = (o) => `{ ${Object.entries(o).map(([k, x]) => `${k}: ${v(x)}`).join(", ")} }`;
  return `block: ${test.block}\ncycle: ${test.cycle}\ncases:\n${test.cases.map((c) => `  - name: ${JSON.stringify(c.name)}\n    steps:\n${c.steps.map((s) => `      - ${s.set && Object.keys(s.set).length ? `set: ${map(s.set)}\n        ` : ""}${s.advance ? `advance: ${s.advance}` : `cycle: ${s.cycle}`}`).join("\n")}`).join("\n")}\n`;
}

export const instanceDb = (db, fb) => `DATA_BLOCK "${db}"\n{ S7_Optimized_Access := 'TRUE' }\nVERSION : 0.1\nNON_RETAIN\n"${fb}"\n\nBEGIN\n\nEND_DATA_BLOCK\n`;

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) {
  const arg = (k, d) => (process.argv.includes(`--${k}`) ? process.argv[process.argv.indexOf(`--${k}`) + 1] : d);
  const seed = Number(arg("seed", "1")), count = Number(arg("count", "20")), first = Number(arg("first", "1")), out = resolve(arg("out", "simdiff-out"));
  mkdirSync(join(out, "blocks"), { recursive: true });
  mkdirSync(join(out, "tests"), { recursive: true });
  for (let n = first; n < first + count; n++) {
    const p = program(seed, n);
    writeFileSync(join(out, "blocks", `${p.name}.scl`), p.scl);
    writeFileSync(join(out, "blocks", `${p.db}.db`), instanceDb(p.db, p.name));
    writeFileSync(join(out, "tests", `sd${n}.test.yaml`), yaml(p.test));
  }
  console.log(`${count} programs (seed ${seed}) in ${out}`);
}
