// Makes saves from newer OpenMW builds (e.g. a phone) loadable by this engine.
//
// The web engine reads save format 38 at most. Upstream OpenMW moved on:
//   39  projectiles gained a WIND (attack wind-up) field
//   40  skills and attributes are stored by id, not by fixed index (NPC/creature stats, the player,
//       and the NPC_, CREA, CLAS and BOOK records a save carries)
//   41  weathers are stored by id, not by index
// downgrade() rewrites such a save into format 38, mirroring what upstream's own readers do with
// the old layout. Anything only the newer formats can express (custom skills, attributes or
// weathers from mods) has no slot in format 38 and is dropped.
(function (root) {
  "use strict";

  var TARGET = 38; // the newest format this engine reads
  var NEWEST = 41; // the newest format this file knows how to convert

  var ATTRIBUTES = ["strength", "intelligence", "willpower", "agility", "speed", "endurance", "personality", "luck"];
  var SKILLS = [
    "block", "armorer", "mediumarmor", "heavyarmor", "bluntweapon", "longblade", "axe", "spear", "athletics",
    "enchant", "destruction", "alteration", "illusion", "conjuration", "mysticism", "restoration", "alchemy",
    "unarmored", "security", "sneak", "acrobatics", "lightarmor", "shortblade", "marksman", "mercantile",
    "speechcraft", "handtohand",
  ];
  var WEATHERS = ["clear", "cloudy", "foggy", "overcast", "rain", "thunderstorm", "ashstorm", "blight", "snow", "blizzard"];
  var STAT_PARTS = { STMO: 1, STCU: 1, STDF: 1, STPR: 1 }; // follow the STBA that opens a StatState

  function Unsupported(msg) {
    var e = new Error(msg);
    e.name = "UnsupportedSave";
    return e;
  }

  // ---- bytes ---------------------------------------------------------------------------------
  function name4(b, p) {
    return String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
  }
  function u32(b, p) {
    return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
  }
  function i32(b, p) {
    return b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24);
  }
  function latin1(b) {
    var s = "";
    for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return s;
  }
  function sub(name, data) {
    return { name: name, data: data };
  }
  function i32s(values) {
    var out = new Uint8Array(values.length * 4),
      v = new DataView(out.buffer);
    values.forEach(function (x, i) {
      v.setInt32(i * 4, x, true);
    });
    return out;
  }
  function f32s(values) {
    var out = new Uint8Array(values.length * 4),
      v = new DataView(out.buffer);
    values.forEach(function (x, i) {
      v.setFloat32(i * 4, x, true);
    });
    return out;
  }

  function parseSubs(data) {
    var subs = [],
      p = 0;
    while (p < data.length) {
      if (p + 8 > data.length) throw Unsupported("truncated subrecord");
      var size = u32(data, p + 4);
      if (p + 8 + size > data.length) throw Unsupported("subrecord " + name4(data, p) + " overruns its record");
      subs.push(sub(name4(data, p), data.subarray(p + 8, p + 8 + size)));
      p += 8 + size;
    }
    return subs;
  }

  function parseFile(bytes) {
    var recs = [],
      p = 0;
    while (p < bytes.length) {
      if (p + 16 > bytes.length) throw Unsupported("truncated record");
      var size = u32(bytes, p + 4);
      if (p + 16 + size > bytes.length) throw Unsupported("record " + name4(bytes, p) + " overruns the file");
      recs.push({ name: name4(bytes, p), head: bytes.subarray(p + 8, p + 16), data: bytes.subarray(p + 16, p + 16 + size) });
      p += 16 + size;
    }
    return recs;
  }

  function writeFile(recs) {
    var total = 0;
    recs.forEach(function (r) {
      if (r.subs) {
        r.size = 0;
        r.subs.forEach(function (s) {
          r.size += 8 + s.data.length;
        });
      } else r.size = r.data.length;
      total += 16 + r.size;
    });
    var out = new Uint8Array(total),
      v = new DataView(out.buffer),
      p = 0;
    function name(n) {
      for (var i = 0; i < 4; i++) out[p + i] = n.charCodeAt(i);
    }
    recs.forEach(function (r) {
      name(r.name);
      v.setUint32(p + 4, r.size, true);
      out.set(r.head, p + 8);
      p += 16;
      if (!r.subs) {
        out.set(r.data, p);
        p += r.data.length;
        return;
      }
      r.subs.forEach(function (s) {
        name(s.name);
        v.setUint32(p + 4, s.data.length, true);
        out.set(s.data, p + 8);
        p += 8 + s.data.length;
      });
    });
    return out;
  }

  // A serialised RefId (format >= 24): a type byte, then the value. Only string ids name skills,
  // attributes and weathers; anything else returns null (no slot in the old layout).
  function refId(b) {
    if (!b.length || b[0] === 0) return "";
    if (b[0] === 2) return latin1(b.subarray(1)).toLowerCase();
    if (b[0] === 1 && b.length >= 5) return latin1(b.subarray(5, 5 + u32(b, 1))).toLowerCase();
    return null;
  }
  function indexIn(list, b) {
    var id = refId(b);
    return id === null ? -1 : list.indexOf(id);
  }

  // ---- format 40: id-keyed stats -------------------------------------------------------------
  // StatState groups ("ATTR"/"SKIL" + id, then STBA [STMO STCU STDF STPR]) back to one group per
  // slot in index order. A missing slot gets a default StatState, as upstream writes for one.
  function statGroups(subs, i, tag, list, out) {
    var groups = [];
    while (i < subs.length && subs[i].name === tag) {
      var at = indexIn(list, subs[i].data);
      i++;
      var group = [];
      if (i < subs.length && subs[i].name === "STBA") {
        group.push(subs[i++]);
        while (i < subs.length && STAT_PARTS[subs[i].name]) group.push(subs[i++]);
      }
      if (at >= 0) groups[at] = group;
    }
    for (var k = 0; k < list.length; k++) {
      if (groups[k] && groups[k].length) groups[k].forEach(function (s) { out.push(s); });
      else out.push(sub("STBA", f32s([0])));
    }
    return i;
  }

  // Runs of "<tag>" subrecords holding [value][id] -> one array in index order (missing = 0).
  function valueRun(subs, i, tag, list, width, read) {
    var values = list.map(function () { return 0; });
    while (i < subs.length && subs[i].name === tag) {
      var d = subs[i].data,
        at = indexIn(list, d.subarray(width));
      if (at >= 0) values[at] = read(d);
      i++;
    }
    return { next: i, values: values };
  }
  function readI32(d) {
    return i32(d, 0);
  }
  function readF32(d) {
    return new DataView(d.buffer, d.byteOffset, 4).getFloat32(0, true);
  }

  // State records (cells' object states, the player, projectiles...). In these, ATTR only comes
  // from CreatureStats, SKIL and INCR only from NpcStats, WWAT/WWSK only from Player.
  function convertState(r, ver) {
    var subs = r.subs,
      out = [],
      wwat = null,
      wwsk = null;
    for (var i = 0; i < subs.length; ) {
      var s = subs[i];
      if (s.name === "WIND") {
        i++; // format 39: projectile attack wind-up; format 38 has no such field
        continue;
      }
      if (ver >= 40 && s.name === "ATTR") {
        i = statGroups(subs, i, "ATTR", ATTRIBUTES, out);
        continue;
      }
      if (ver >= 40 && s.name === "SKIL") {
        i = statGroups(subs, i, "SKIL", SKILLS, out);
        continue;
      }
      if (ver >= 40 && s.name === "INCR") {
        var inc = valueRun(subs, i, "INCR", ATTRIBUTES, 4, readI32);
        if (inc.values.some(function (x) { return x !== 0; })) out.push(sub("INCR", i32s(inc.values)));
        i = inc.next;
        continue;
      }
      if (ver >= 40 && r.name === "PLAY" && s.name === "WWAT") {
        var a = valueRun(subs, i, "WWAT", ATTRIBUTES, 4, readF32);
        wwat = a.values;
        i = a.next;
        continue;
      }
      if (ver >= 40 && r.name === "PLAY" && s.name === "WWSK") {
        var k = valueRun(subs, i, "WWSK", SKILLS, 4, readF32);
        wwsk = k.values;
        i = k.next;
        continue;
      }
      out.push(s);
      i++;
    }
    // Format 38 always ends the player with both arrays; 40+ writes nothing for an empty map.
    if (ver >= 40 && r.name === "PLAY") {
      out.push(sub("WWAT", f32s(wwat || ATTRIBUTES.map(function () { return 0; }))));
      out.push(sub("WWSK", f32s(wwsk || SKILLS.map(function () { return 0; }))));
    }
    r.subs = out;
  }

  // Content records a save carries (dynamic records). Each gained a short fixed struct followed by
  // id-keyed subrecords; rebuild the old fixed-size struct.
  function convertNpc(r) {
    var subs = r.subs,
      out = [];
    for (var i = 0; i < subs.length; ) {
      var s = subs[i];
      if (s.name !== "NPDT" || s.data.length !== 15) {
        out.push(s);
        i++;
        continue;
      }
      var d = s.data;
      var attrs = valueRun(subs, i + 1, "ATTR", ATTRIBUTES, 1, function (x) { return x[0]; });
      var skills = valueRun(subs, attrs.next, "SKIL", SKILLS, 1, function (x) { return x[0]; });
      // old: level i16, 8 attrs u8, 27 skills u8, pad, health/mana/fatigue u16, disp/rep/rank u8, pad, gold i32
      var o = new Uint8Array(52);
      o.set(d.subarray(0, 2), 0);
      o.set(attrs.values, 2);
      o.set(skills.values, 10);
      o.set(d.subarray(2, 8), 38); // health, mana, fatigue
      o.set(d.subarray(8, 11), 44); // disposition, reputation, rank
      o.set(d.subarray(11, 15), 48); // gold
      out.push(sub("NPDT", o));
      i = skills.next;
    }
    r.subs = out;
  }

  function convertCreature(r) {
    var subs = r.subs,
      out = [];
    for (var i = 0; i < subs.length; ) {
      var s = subs[i];
      if (s.name !== "NPDT" || s.data.length !== 64) {
        out.push(s);
        i++;
        continue;
      }
      var attrs = valueRun(subs, i + 1, "ATTR", ATTRIBUTES, 4, readI32);
      var o = new Uint8Array(96); // type, level, 8 attributes, then the remaining 14 ints
      o.set(s.data.subarray(0, 8), 0);
      o.set(i32s(attrs.values), 8);
      o.set(s.data.subarray(8, 64), 40);
      out.push(sub("NPDT", o));
      i = attrs.next;
    }
    r.subs = out;
  }

  function convertClass(r) {
    var subs = r.subs,
      out = [];
    for (var i = 0; i < subs.length; ) {
      var s = subs[i];
      if (s.name !== "CLDT" || s.data.length !== 9) {
        out.push(s);
        i++;
        continue;
      }
      var ids = { ATTR: [], MASK: [], MISK: [] };
      i++;
      while (i < subs.length && ids[subs[i].name]) {
        var tag = subs[i].name;
        ids[tag].push(indexIn(tag === "ATTR" ? ATTRIBUTES : SKILLS, subs[i].data));
        i++;
      }
      // old: attribute[2], specialization, 5 x [minor, major] skills, playable (i32), services
      var d = s.data,
        vals = [];
      vals.push(pick(ids.ATTR, 0), pick(ids.ATTR, 1), i32(d, 0));
      for (var k = 0; k < 5; k++) vals.push(pick(ids.MISK, k), pick(ids.MASK, k));
      vals.push(d[4] ? 1 : 0, i32(d, 5));
      out.push(sub("CLDT", i32s(vals)));
    }
    r.subs = out;
  }
  function pick(list, k) {
    return k < list.length ? list[k] : -1;
  }

  function convertBook(r) {
    var subs = r.subs,
      out = [];
    for (var i = 0; i < subs.length; ) {
      var s = subs[i];
      if (s.name !== "BKDT" || s.data.length !== 16) {
        out.push(s);
        i++;
        continue;
      }
      var skill = -1;
      i++;
      if (i < subs.length && subs[i].name === "SKIL") skill = indexIn(SKILLS, subs[i++].data);
      var o = new Uint8Array(20); // weight, value, isScroll, skillId, enchant
      o.set(s.data.subarray(0, 12), 0);
      o.set(i32s([skill]), 12);
      o.set(s.data.subarray(12, 16), 16);
      out.push(sub("BKDT", o));
    }
    r.subs = out;
  }

  // ---- format 41: id-keyed weather ---------------------------------------------------------------
  function convertWeather(r) {
    var subs = r.subs,
      out = [],
      i = 0;
    while (i < subs.length && subs[i].name !== "TRFC") out.push(subs[i++]);
    if (i < subs.length) out.push(subs[i++]);
    // Each is optional now (absent = none); format 38 always has all three, -1 meaning none.
    ["CWTH", "NWTH", "QWTH"].forEach(function (tag) {
      var at = -1;
      if (i < subs.length && subs[i].name === tag) at = indexIn(WEATHERS, subs[i++].data);
      out.push(sub(tag, i32s([at])));
    });
    while (i < subs.length) {
      var s = subs[i++];
      if (s.name === "RGNW") {
        // Empty (not chosen yet) or a weather this engine lacks: -1 makes the old engine pick one.
        out.push(sub("RGNW", i32s([indexIn(WEATHERS, s.data)])));
        var chances = WEATHERS.map(function () { return 0; });
        while (i < subs.length && subs[i].name === "RGNC") {
          var d = subs[i++].data,
            at = indexIn(WEATHERS, d.subarray(1));
          if (at >= 0) chances[at] = d[0];
        }
        chances.forEach(function (c) {
          out.push(sub("RGNC", new Uint8Array([c])));
        });
      } else out.push(s);
    }
    r.subs = out;
  }

  // ---- entry points --------------------------------------------------------------------------
  // The save's format version (its TES3 header's FORM), or null when this isn't an OpenMW save.
  function formatOf(bytes) {
    if (!bytes || bytes.length < 24 || name4(bytes, 0) !== "TES3") return null;
    if (name4(bytes, 16) !== "FORM" || u32(bytes, 20) !== 4) return 0;
    return u32(bytes, 24);
  }

  // Returns the save rewritten in format 38, or null when it needs no change (already readable,
  // or not an OpenMW save). Throws UnsupportedSave for formats newer than this file knows.
  function downgrade(bytes) {
    var ver = formatOf(bytes);
    if (ver === null || ver <= TARGET) return null;
    if (ver > NEWEST) throw Unsupported("save format " + ver + " is newer than " + NEWEST + " (the newest this page converts)");
    var recs = parseFile(bytes);
    recs.forEach(function (r) {
      if (r.name === "TES3") {
        r.subs = parseSubs(r.data).map(function (s) {
          return s.name === "FORM" ? sub("FORM", i32s([TARGET])) : s;
        });
        return;
      }
      if (ver >= 40 && r.name === "NPC_") return (r.subs = parseSubs(r.data)), convertNpc(r);
      if (ver >= 40 && r.name === "CREA") return (r.subs = parseSubs(r.data)), convertCreature(r);
      if (ver >= 40 && r.name === "CLAS") return (r.subs = parseSubs(r.data)), convertClass(r);
      if (ver >= 40 && r.name === "BOOK") return (r.subs = parseSubs(r.data)), convertBook(r);
      if (ver >= 41 && r.name === "WTHR") {
        r.subs = parseSubs(r.data);
        return convertWeather(r);
      }
      if (r.name === "CSTA" || r.name === "PLAY" || r.name === "PROJ" || r.name === "SPRJ" || r.name === "MPRJ") {
        r.subs = parseSubs(r.data);
        convertState(r, ver);
      }
    });
    return writeFile(recs);
  }

  var api = { TARGET: TARGET, NEWEST: NEWEST, formatOf: formatOf, downgrade: downgrade };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.OmwSaveCompat = api;
})(typeof self !== "undefined" ? self : this);
