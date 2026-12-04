"use strict";
// The converter is checked against an independent upgrader that writes format 41 the way
// upstream OpenMW's writers do (components/esm3: npcstats, creaturestats, player, weatherstate,
// loadnpc, loadcrea, loadclas, loadbook, projectilestate). A real save made by this engine
// (format 38) is upgraded and must come back byte-for-byte.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const SC = require("../save-compat.js");

const FIXTURE = fs.readFileSync(path.join(__dirname, "fixtures/web-format38.omwsave"));

const { parse, build, S, ref, i32, f32, upgrade } = require("./fakes/esm-upgrade.js");

const header = (ver) => ({ name: "TES3", subs: [S("FORM", i32(ver)), S("HEDR", Buffer.alloc(300))] });
const convert = (recs) => parse(Buffer.from(SC.downgrade(new Uint8Array(build(recs)))));
const recOf = (recs, name) => recs.find((r) => r.name === name);

// ---- tests -------------------------------------------------------------------------------------
test("the fixture is a format 38 save as this engine writes it", () => {
  assert.equal(SC.formatOf(new Uint8Array(FIXTURE)), 38);
  const names = new Set(parse(FIXTURE).map((r) => r.name));
  for (const n of ["NPC_", "PLAY", "CSTA", "WTHR"]) assert.ok(names.has(n), n);
});

test("format 38 and older are left alone", () => {
  assert.equal(SC.downgrade(new Uint8Array(FIXTURE)), null);
  assert.equal(SC.downgrade(new Uint8Array(build([header(30)]))), null);
  assert.equal(SC.downgrade(new Uint8Array(Buffer.from("not a save at all, just text"))), null);
});

test("a format 41 save converts back to exactly the format 38 bytes", () => {
  const v41 = upgrade(FIXTURE);
  assert.equal(SC.formatOf(new Uint8Array(v41)), 41);
  assert.notDeepEqual(v41, FIXTURE); // the upgrade really changed the layout
  const back = Buffer.from(SC.downgrade(new Uint8Array(v41)));
  assert.equal(back.length, FIXTURE.length);
  assert.ok(back.equals(FIXTURE), "converted save differs from the original");
});

test("a format 40 save (id-keyed stats, index weather) converts back exactly", () => {
  const v40 = parse(upgrade(FIXTURE));
  const orig = parse(FIXTURE);
  recOf(v40, "TES3").subs[0] = S("FORM", i32(40));
  v40[v40.findIndex((r) => r.name === "WTHR")] = recOf(orig, "WTHR"); // 40 still stores weather by index
  const back = Buffer.from(SC.downgrade(new Uint8Array(build(v40))));
  assert.ok(back.equals(FIXTURE));
});

test("format 39: only the projectile WIND field goes", () => {
  const proj = { name: "PROJ", subs: [S("POS_", f32(1, 2, 3)), S("STR_", f32(1)), S("WIND", f32(0.5)), S("SPEE", f32(9))] };
  const npc = { name: "NPC_", subs: [S("NAME", Buffer.from("x\0")), S("NPDT", Buffer.alloc(52, 7))] };
  const out = convert([header(39), proj, npc]);
  assert.equal(recOf(out, "TES3").subs[0].data.readInt32LE(0), 38);
  assert.deepEqual(recOf(out, "PROJ").subs.map((s) => s.name), ["POS_", "STR_", "SPEE"]);
  assert.ok(recOf(out, "NPC_").subs[1].data.equals(Buffer.alloc(52, 7))); // 39 kept the old NPC layout
});

test("custom class: CLDT and its id subrecords become the 60-byte struct", () => {
  const cldt = Buffer.concat([i32(2), Buffer.from([1]), i32(0x2a)]); // stealth, playable, services
  const clas = { name: "CLAS", subs: [S("NAME", Buffer.from("mine\0")), S("FNAM", Buffer.from("Mine\0")), S("CLDT", cldt),
    S("ATTR", ref("Agility")), S("ATTR", ref("luck")),
    ...["Sneak", "Security", "Acrobatics", "ShortBlade", "Marksman"].map((n) => S("MASK", ref(n))),
    ...["Block", "Alchemy", "Speechcraft", "Athletics", "CustomModSkill"].map((n) => S("MISK", ref(n))),
    S("DESC", Buffer.from("d"))] };
  const out = recOf(convert([header(41), clas]), "CLAS");
  assert.deepEqual(out.subs.map((s) => s.name), ["NAME", "FNAM", "CLDT", "DESC"]);
  const d = out.subs[2].data;
  assert.equal(d.length, 60);
  const v = Array.from({ length: 15 }, (_, i) => d.readInt32LE(4 * i));
  // attr0, attr1, spec, then [minor, major] x5, playable, services; an unknown skill becomes -1
  assert.deepEqual(v, [3, 7, 2, 0, 19, 16, 18, 25, 20, 8, 22, -1, 23, 1, 0x2a]);
});

test("book: BKDT plus optional skill id becomes the 20-byte struct", () => {
  const bkdt = Buffer.concat([f32(1.5), i32(100, 0, 5)]); // weight, value, isScroll, enchant
  const withSkill = { name: "BOOK", subs: [S("BKDT", bkdt), S("SKIL", ref("Mysticism")), S("SCRI", Buffer.from("s\0"))] };
  const without = { name: "BOOK", subs: [S("BKDT", bkdt), S("TEXT", Buffer.from("t"))] };
  const out = convert([header(41), withSkill, without]).filter((r) => r.name === "BOOK");
  assert.deepEqual(out[0].subs.map((s) => s.name), ["BKDT", "SCRI"]);
  assert.ok(out[0].subs[0].data.equals(Buffer.concat([f32(1.5), i32(100, 0, 14, 5)])));
  assert.ok(out[1].subs[0].data.equals(Buffer.concat([f32(1.5), i32(100, 0, -1, 5)])));
});

test("creature: NPDT plus attribute ids becomes the 96-byte struct", () => {
  const rest = i32(...Array.from({ length: 14 }, (_, i) => 100 + i));
  const crea = { name: "CREA", subs: [S("NPDT", Buffer.concat([i32(1, 9), rest])), S("ATTR", Buffer.concat([i32(50), ref("Speed")])),
    S("ATTR", Buffer.concat([i32(30), ref("Strength")])), S("FLAG", i32(0))] };
  const out = recOf(convert([header(41), crea]), "CREA");
  assert.deepEqual(out.subs.map((s) => s.name), ["NPDT", "FLAG"]);
  assert.ok(out.subs[0].data.equals(Buffer.concat([i32(1, 9, 30, 0, 0, 0, 50, 0, 0, 0), rest])));
});

test("stats for skills or attributes this engine doesn't have are dropped, missing ones default", () => {
  const play = { name: "PLAY", subs: [S("DISP", i32(0)),
    S("SKIL", ref("ModdedSkill")), S("STBA", f32(99)), S("STPR", f32(0.5)),
    S("SKIL", ref("Block")), S("STBA", f32(12)),
    S("DRTI", f32(20)),
    S("ATTR", ref("Luck")), S("STBA", f32(40)), S("STBA", f32(1)), S("STBA", f32(2)), S("STBA", f32(3)),
    S("BOUN", ref("a")), S("PREV", ref("b"))] };
  const subs = recOf(convert([header(41), play]), "PLAY").subs;
  const names = subs.map((s) => s.name);
  assert.equal(names.filter((n) => n === "STPR").length, 0); // the modded skill's progress went with it
  const skills = subs.slice(1, 28);
  assert.equal(skills[0].data.readFloatLE(0), 12);
  assert.ok(skills.slice(1).every((s) => s.name === "STBA" && s.data.readFloatLE(0) === 0));
  assert.equal(names[28], "DRTI");
  const attrs = subs.slice(29, 37); // 8 attributes, then the 3 dynamic stats untouched
  assert.equal(attrs[7].data.readFloatLE(0), 40);
  assert.deepEqual(subs.slice(37, 40).map((s) => s.data.readFloatLE(0)), [1, 2, 3]);
  // no werewolf arrays in the 41 save: format 38 still needs both, zero-filled
  assert.deepEqual(names.slice(-2), ["WWAT", "WWSK"]);
  assert.equal(subs.at(-2).data.length, 32);
  assert.equal(subs.at(-1).data.length, 108);
});

test("weather: absent next/queued weather means none (-1); unknown region weathers drop", () => {
  const wthr = { name: "WTHR", subs: [S("CREG", Buffer.from("r")), S("TMPS", f32(0)), S("FAST", Buffer.from([0])),
    S("WUPD", f32(1)), S("TRFC", f32(0)), S("CWTH", ref("Ashstorm")),
    S("RGNN", ref("bitter coast region")), S("RGNW", ref("Foggy")),
    S("RGNC", Buffer.concat([Buffer.from([20]), ref("Cloudy")])), S("RGNC", Buffer.concat([Buffer.from([5]), ref("ModFog")])),
    S("RGNC", Buffer.concat([Buffer.from([80]), ref("Clear")]))] };
  const subs = recOf(convert([header(41), wthr]), "WTHR").subs;
  assert.deepEqual(subs.slice(5, 8).map((s) => [s.name, s.data.readInt32LE(0)]), [["CWTH", 6], ["NWTH", -1], ["QWTH", -1]]);
  assert.equal(subs[9].data.readInt32LE(0), 2);
  assert.deepEqual(subs.slice(10).map((s) => s.data[0]), [80, 20, 0, 0, 0, 0, 0, 0, 0, 0]);
});

test("formats newer than the converter knows are refused, not mangled", () => {
  assert.throws(() => SC.downgrade(new Uint8Array(build([header(42)]))), { name: "UnsupportedSave" });
});

test("a truncated save is refused", () => {
  const v41 = upgrade(FIXTURE);
  assert.throws(() => SC.downgrade(new Uint8Array(v41.subarray(0, v41.length - 10))), { name: "UnsupportedSave" });
});
