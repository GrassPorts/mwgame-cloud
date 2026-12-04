// Writes format 41 the way upstream OpenMW's writers do (components/esm3: npcstats, creaturestats,
// player, weatherstate, loadnpc), starting from a format 38 save this engine wrote. Independent of
// save-compat.js, so the converter can be checked against it. Not a test file (no .test.js).
"use strict";

const ATTRS = ["Strength", "Intelligence", "Willpower", "Agility", "Speed", "Endurance", "Personality", "Luck"];
const SKILLS = ["Block", "Armorer", "MediumArmor", "HeavyArmor", "BluntWeapon", "LongBlade", "Axe", "Spear",
  "Athletics", "Enchant", "Destruction", "Alteration", "Illusion", "Conjuration", "Mysticism", "Restoration",
  "Alchemy", "Unarmored", "Security", "Sneak", "Acrobatics", "LightArmor", "ShortBlade", "Marksman", "Mercantile",
  "Speechcraft", "HandToHand"];
const WEATHERS = ["Clear", "Cloudy", "Foggy", "Overcast", "Rain", "Thunderstorm", "Ashstorm", "Blight", "Snow", "Blizzard"];

// ---- a tiny ESM reader/writer for the tests ---------------------------------------------------
function parse(buf) {
  const recs = [];
  for (let p = 0; p < buf.length; ) {
    const size = buf.readUInt32LE(p + 4);
    const data = buf.subarray(p + 16, p + 16 + size);
    const subs = [];
    for (let q = 0; q < data.length; ) {
      const s = data.readUInt32LE(q + 4);
      subs.push({ name: data.toString("latin1", q, q + 4), data: Buffer.from(data.subarray(q + 8, q + 8 + s)) });
      q += 8 + s;
    }
    recs.push({ name: buf.toString("latin1", p, p + 4), head: Buffer.from(buf.subarray(p + 8, p + 16)), subs });
    p += 16 + size;
  }
  return recs;
}
function build(recs) {
  const parts = [];
  for (const r of recs) {
    const body = Buffer.concat(r.subs.map((s) => {
      const h = Buffer.alloc(8);
      h.write(s.name, 0, "latin1");
      h.writeUInt32LE(s.data.length, 4);
      return Buffer.concat([h, s.data]);
    }));
    const h = Buffer.alloc(8);
    h.write(r.name, 0, "latin1");
    h.writeUInt32LE(body.length, 4);
    parts.push(h, r.head || Buffer.alloc(8), body);
  }
  return Buffer.concat(parts);
}
const S = (name, data) => ({ name, data: Buffer.from(data) });
const ref = (id) => Buffer.concat([Buffer.from([2]), Buffer.from(id, "latin1")]); // unsized string RefId
const i32 = (...v) => { const b = Buffer.alloc(4 * v.length); v.forEach((x, i) => b.writeInt32LE(x, 4 * i)); return b; };
const f32 = (...v) => { const b = Buffer.alloc(4 * v.length); v.forEach((x, i) => b.writeFloatLE(x, 4 * i)); return b; };
const byId = (a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0);
const sortedIdx = (names) => names.map((n, i) => [n, i]).sort((a, b) => byId(a[0], b[0]));
const STAT = new Set(["STMO", "STCU", "STDF", "STPR"]);

// Splits subs[i..] into `n` StatState groups.
function takeGroups(subs, i, n) {
  const groups = [];
  for (let k = 0; k < n; k++) {
    const g = [subs[i++]];
    while (i < subs.length && STAT.has(subs[i].name)) g.push(subs[i++]);
    groups.push(g);
  }
  return [groups, i];
}
function groupRunLength(subs, i) {
  let n = 0;
  while (i < subs.length && subs[i].name === "STBA") {
    n++;
    i++;
    while (i < subs.length && STAT.has(subs[i].name)) i++;
  }
  return n;
}

// ---- format 38 -> 41, as upstream writes it --------------------------------------------------
function upgrade(buf) {
  const recs = parse(buf);
  for (const r of recs) {
    if (r.name === "TES3") r.subs = r.subs.map((s) => (s.name === "FORM" ? S("FORM", i32(41)) : s));
    else if (r.name === "NPC_") r.subs = r.subs.flatMap((s) => {
      if (s.name !== "NPDT" || s.data.length !== 52) return [s];
      const d = s.data;
      const out = [S("NPDT", Buffer.concat([d.subarray(0, 2), d.subarray(38, 44), d.subarray(44, 47), d.subarray(48, 52)]))];
      for (const [n, i] of sortedIdx(ATTRS)) if (d[2 + i]) out.push(S("ATTR", Buffer.concat([Buffer.from([d[2 + i]]), ref(n)])));
      for (const [n, i] of sortedIdx(SKILLS)) if (d[10 + i]) out.push(S("SKIL", Buffer.concat([Buffer.from([d[10 + i]]), ref(n)])));
      return out;
    });
    else if (r.name === "WTHR") {
      const out = [];
      for (let i = 0; i < r.subs.length; i++) {
        const s = r.subs[i];
        if (["CWTH", "NWTH", "QWTH"].includes(s.name)) {
          const at = s.data.readInt32LE(0);
          if (at >= 0) out.push(S(s.name, ref(WEATHERS[at])));
        } else if (s.name === "RGNW") {
          const w = s.data.readInt32LE(0); // -1 = not chosen yet: an empty RefId
          out.push(S("RGNW", w >= 0 ? ref(WEATHERS[w]) : Buffer.from([0])));
          const chances = [];
          while (i + 1 < r.subs.length && r.subs[i + 1].name === "RGNC") chances.push(r.subs[++i].data[0]);
          for (const [n, k] of sortedIdx(WEATHERS)) if (chances[k]) out.push(S("RGNC", Buffer.concat([Buffer.from([chances[k]]), ref(n)])));
        } else out.push(s);
      }
      r.subs = out;
    } else if (r.name === "CSTA" || r.name === "PLAY") {
      const out = [];
      let i = 0;
      while (i < r.subs.length) {
        const s = r.subs[i];
        const run = s.name === "STBA" ? groupRunLength(r.subs, i) : 0;
        if (run === 27) {
          const [g, next] = takeGroups(r.subs, i, 27);
          for (const [n, k] of sortedIdx(SKILLS)) out.push(S("SKIL", ref(n)), ...g[k]);
          i = next;
        } else if (run === 11) {
          const [g, next] = takeGroups(r.subs, i, 8);
          for (const [n, k] of sortedIdx(ATTRS)) out.push(S("ATTR", ref(n)), ...g[k]);
          i = next;
        } else if (run) {
          const [, next] = takeGroups(r.subs, i, run);
          out.push(...r.subs.slice(i, next));
          i = next;
        } else if (s.name === "INCR" && s.data.length === 32) {
          for (const [n, k] of sortedIdx(ATTRS)) {
            const v = s.data.readInt32LE(4 * k);
            if (v) out.push(S("INCR", Buffer.concat([i32(v), ref(n)])));
          }
          i++;
        } else if (r.name === "PLAY" && (s.name === "WWAT" || s.name === "WWSK")) {
          const names = s.name === "WWAT" ? ATTRS : SKILLS;
          for (const [n, k] of sortedIdx(names)) out.push(S(s.name, Buffer.concat([f32(s.data.readFloatLE(4 * k)), ref(n)])));
          i++;
        } else out.push(r.subs[i++]);
      }
      r.subs = out;
    }
  }
  return build(recs);
}

module.exports = { ATTRS, SKILLS, WEATHERS, parse, build, S, ref, i32, f32, upgrade };
