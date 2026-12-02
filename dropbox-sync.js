// Dropbox save sync for OpenMW-web. Each player links their own Dropbox (App folder); saves sync
// automatically: pulled at boot, pushed a few seconds after the engine writes them.
// All side effects are injected (deps) so this runs under Node tests against fakes.
(function (root) {
  "use strict";

  var DROPBOX_APP_KEY = "7zp5vzuq541dybr"; // public by design; PKCE needs no secret
  var TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";
  var RPC = "https://api.dropboxapi.com/2/";
  var CONTENT = "https://content.dropboxapi.com/2/";
  var REFRESH_MARGIN_MS = 300000;
  var MAX_ATTEMPTS = 6;
  var DEBOUNCE_MS = 10000;
  var MAX_UPLOAD = 150 * 1024 * 1024;
  var SAVES_DIR = "/userdata/data-home/openmw/saves";
  var REMOTE_ROOT = "/saves";
  var LOCK = "omw-dbx-sync";
  var K_AUTH = "omw_dbx_auth",
    K_MANIFEST = "omw_dbx_manifest",
    K_PKCE = "omw_dbx_pkce";

  var Core =
    typeof module !== "undefined" && module.exports ? require("./dbx-core.js") : root.DbxCore;

  function Disconnected(msg) {
    var e = new Error(msg || "Dropbox disconnected");
    e.name = "Disconnected";
    return e;
  }

  function createDropboxSync(deps) {
    var state = "idle",
      detail = "",
      lastSync = null;

    function log(s) {
      try {
        deps.log("[dropbox] " + s);
      } catch (e) {}
    }
    function emit(evt) {
      try {
        deps.onEvent(evt);
      } catch (e) {}
    }
    function setState(s, d) {
      state = s;
      detail = d || "";
      emit({ type: "status" });
    }
    function readJson(store, key, fallback) {
      try {
        var v = store.getItem(key);
        return v ? JSON.parse(v) : fallback;
      } catch (e) {
        return fallback;
      }
    }
    function writeJson(store, key, val) {
      try {
        if (val == null) store.removeItem(key);
        else store.setItem(key, JSON.stringify(val));
      } catch (e) {
        log("storage write failed: " + e);
      }
    }
    function getAuth() {
      return readJson(deps.storage, K_AUTH, null);
    }

    function isConfigured() {
      return !!deps.appKey;
    }
    function isSignedIn() {
      var a = isConfigured() && getAuth();
      return !!(a && a.refresh);
    }
    function status() {
      var s = !isConfigured() ? "unconfigured" : !isSignedIn() ? "signed-out" : state;
      return { state: s, detail: s === state ? detail : "", lastSync: lastSync };
    }

    async function tokenRequest(fields) {
      fields.client_id = deps.appKey;
      return deps.fetch(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      });
    }

    async function beginConnect() {
      var p = await Core.pkcePair(deps.randomBytes(32));
      try {
        deps.session.setItem(K_PKCE, p.verifier);
      } catch (e) {}
      return Core.authorizeUrl(deps.appKey, p.challenge);
    }

    async function finishConnect(code) {
      var verifier = null;
      try {
        verifier = deps.session.getItem(K_PKCE);
      } catch (e) {}
      if (!verifier) throw new Error("Start by pressing Connect Dropbox.");
      var r = await tokenRequest({
        grant_type: "authorization_code",
        code: String(code || "").trim(),
        code_verifier: verifier,
      });
      var body = await r.json().catch(function () { return {}; });
      if (!r.ok || !body.refresh_token) throw new Error(body.error_description || body.error || "HTTP " + r.status);
      writeJson(deps.storage, K_AUTH, {
        access: body.access_token,
        refresh: body.refresh_token,
        expiresAt: deps.now() + body.expires_in * 1000,
      });
      try {
        deps.session.removeItem(K_PKCE);
      } catch (e) {}
      log("connected");
      setState("idle");
    }

    function disconnect(why) {
      writeJson(deps.storage, K_AUTH, null);
      log("disconnected: " + why);
      setState("idle");
      emit({ type: "disconnected" });
      return Disconnected(why);
    }

    async function refresh() {
      var a = getAuth();
      if (!a) throw Disconnected("signed out");
      var r = await tokenRequest({ grant_type: "refresh_token", refresh_token: a.refresh });
      var body = await r.json().catch(function () { return {}; });
      if (r.status === 400 || r.status === 401) throw disconnect(body.error || "refresh rejected");
      if (!r.ok) throw new Error("token refresh HTTP " + r.status);
      a.access = body.access_token;
      a.expiresAt = deps.now() + body.expires_in * 1000;
      writeJson(deps.storage, K_AUTH, a);
      return a;
    }

    async function retryAfterOf(r) {
      var h = r.headers.get("Retry-After");
      if (h != null && h !== "" && isFinite(+h)) return +h;
      try {
        var b = await r.clone().json();
        if (b && b.error && b.error.retry_after != null) return +b.error.retry_after;
      } catch (e) {}
      return null;
    }

    // One Dropbox API request with token refresh, a single 401 retry and 429/5xx/network backoff.
    // Returns the Response for anything else (including 409 API errors) so callers decide.
    async function call(kind, path, opts) {
      opts = opts || {};
      if (!isSignedIn()) throw Disconnected("signed out");
      var a = getAuth();
      if (a.expiresAt - deps.now() < REFRESH_MARGIN_MS) a = await refresh();
      var refreshed = false;
      for (var attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        var headers = { Authorization: "Bearer " + a.access };
        var init = { method: "POST", headers: headers };
        if (kind === "content") {
          headers["Dropbox-API-Arg"] = Core.apiArg(opts.arg || {});
          if (opts.body !== undefined) {
            headers["Content-Type"] = "application/octet-stream";
            init.body = opts.body;
          }
        } else if (opts.json !== undefined) {
          headers["Content-Type"] = "application/json";
          init.body = JSON.stringify(opts.json);
        }
        var r = null,
          wait = null;
        try {
          r = await deps.fetch((kind === "content" ? CONTENT : RPC) + path, init);
        } catch (e) {
          log(path + ": network error " + e);
        }
        if (r && r.status === 401) {
          if (refreshed) throw disconnect("401 after refresh");
          refreshed = true;
          a = await refresh();
          attempt--;
          continue;
        }
        if (r && r.status !== 429 && r.status < 500) {
          if (state === "backoff") setState("syncing");
          return r;
        }
        if (r) wait = await retryAfterOf(r);
        if (attempt === MAX_ATTEMPTS - 1) break;
        var ms = Core.retryDelayMs(attempt, wait, deps.random());
        log(path + ": " + (r ? "HTTP " + r.status : "offline") + ", retrying in " + ms + " ms");
        setState("backoff", Math.round(ms / 1000) + "");
        await deps.sleep(ms);
      }
      throw new Error(path + ": gave up after " + MAX_ATTEMPTS + " attempts");
    }

    // ---- sync engine -------------------------------------------------------------------------
    var savesDir = deps.savesDir || SAVES_DIR;
    var debounceTimer = null;

    function getManifest() {
      return readJson(deps.storage, K_MANIFEST, {});
    }
    function saveManifest(m) {
      writeJson(deps.storage, K_MANIFEST, m);
    }

    function walkLocal() {
      var fs = deps.fs,
        out = {};
      if (!fs || !fs.analyzePath(savesDir).exists) return out;
      (function walk(dir, rel) {
        fs.readdir(dir).forEach(function (name) {
          if (name === "." || name === "..") return;
          var p = dir + "/" + name,
            st = fs.stat(p),
            r = rel ? rel + "/" + name : name;
          if (fs.isDir(st.mode)) walk(p, r);
          else out[r] = { mtime: st.mtime.getTime(), size: st.size };
        });
      })(savesDir, "");
      return out;
    }

    async function listRemote() {
      var out = {},
        r = await call("rpc", "files/list_folder", { json: { path: REMOTE_ROOT, recursive: true } });
      if (r.status === 409) return out; // nothing uploaded yet
      for (;;) {
        if (!r.ok) throw new Error("list_folder HTTP " + r.status);
        var b = await r.json();
        b.entries.forEach(function (e) {
          if (e[".tag"] !== "file") return;
          out[e.path_display.slice(REMOTE_ROOT.length + 1)] = {
            clientModified: Date.parse(e.client_modified),
            size: e.size,
            hash: e.content_hash,
          };
        });
        if (!b.has_more) return out;
        r = await call("rpc", "files/list_folder/continue", { json: { cursor: b.cursor } });
      }
    }

    async function download(rel, manifest) {
      var r = await call("content", "files/download", { arg: { path: REMOTE_ROOT + "/" + rel } });
      if (!r.ok) throw new Error("download " + rel + ": HTTP " + r.status);
      var meta = JSON.parse(r.headers.get("Dropbox-API-Result"));
      var bytes = new Uint8Array(await r.arrayBuffer());
      var p = savesDir + "/" + rel,
        cm = Date.parse(meta.client_modified);
      deps.fs.mkdirTree(p.slice(0, p.lastIndexOf("/")));
      deps.fs.writeFile(p, bytes);
      deps.fs.utime(p, cm, cm);
      manifest[rel] = { mtime: cm, size: bytes.length, hash: meta.content_hash };
      saveManifest(manifest);
    }

    async function upload(rel, l, manifest) {
      if (l.size > MAX_UPLOAD) {
        log("skipping " + rel + ": too big (" + l.size + " bytes)");
        return false;
      }
      var bytes = deps.fs.readFile(savesDir + "/" + rel);
      var r = await call("content", "files/upload", {
        arg: { path: REMOTE_ROOT + "/" + rel, mode: "overwrite", client_modified: Core.isoSec(l.mtime), mute: true },
        body: bytes,
      });
      if (!r.ok) throw new Error("upload " + rel + ": HTTP " + r.status);
      var meta = await r.json();
      manifest[rel] = { mtime: l.mtime, size: l.size, hash: meta.content_hash };
      saveManifest(manifest);
      return true;
    }

    function applyAdopt(manifest, adopt) {
      var any = false;
      Object.keys(adopt).forEach(function (k) {
        manifest[k] = adopt[k];
        any = true;
      });
      if (any) saveManifest(manifest);
    }

    function failed(e) {
      if (e && e.name === "Disconnected") return;
      log(String(e && e.message ? e.message : e));
      setState("error", String(e && e.message ? e.message : e));
    }

    async function runPull() {
      setState("syncing");
      var manifest = getManifest();
      var plan = Core.planSync(walkLocal(), await listRemote(), manifest);
      applyAdopt(manifest, plan.adopt);
      for (var i = 0; i < plan.download.length; i++) await download(plan.download[i], manifest);
      if (plan.download.length) deps.persist();
      if (plan.upload.length) armDebounce();
      lastSync = deps.now();
      setState("idle");
      return plan.download.length;
    }

    async function runPush() {
      setState("syncing");
      var manifest = getManifest();
      var local = walkLocal();
      var plan = Core.planSync(local, await listRemote(), manifest);
      applyAdopt(manifest, plan.adopt);
      var n = 0;
      for (var i = 0; i < plan.upload.length; i++)
        if (await upload(plan.upload[i], local[plan.upload[i]], manifest)) n++;
      lastSync = deps.now();
      setState("idle");
      return n;
    }

    // Resolves within timeoutMs at the latest; a pull still running then keeps going in the
    // background and reports {type: "arrived"} if it brought saves in. Never rejects.
    function pull(timeoutMs) {
      if (!isSignedIn()) return Promise.resolve({ done: true, downloaded: 0 });
      var late = false;
      var run = deps.lock(LOCK, runPull).then(
        function (n) {
          if (late && n > 0) emit({ type: "arrived", count: n });
          return { done: true, downloaded: n };
        },
        function (e) {
          failed(e);
          return { done: false, downloaded: 0 };
        },
      );
      if (!(timeoutMs < Infinity)) return run;
      return new Promise(function (resolve) {
        var t = deps.setTimeout(function () {
          late = true;
          resolve({ done: false, downloaded: 0 });
        }, timeoutMs);
        run.then(function (res) {
          if (late) return;
          deps.clearTimeout(t);
          resolve(res);
        });
      });
    }

    function push() {
      if (!isSignedIn()) return Promise.resolve({ uploaded: 0 });
      return deps.lock(LOCK, runPush).then(
        function (n) {
          return { uploaded: n };
        },
        function (e) {
          failed(e);
          return { uploaded: 0 };
        },
      );
    }

    function cancelDebounce() {
      if (debounceTimer != null) deps.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    function armDebounce() {
      cancelDebounce();
      debounceTimer = deps.setTimeout(function () {
        debounceTimer = null;
        push();
      }, DEBOUNCE_MS);
    }

    // Called after every IDBFS flush (the engine flushes right after each save).
    function notifyFlushed() {
      if (isSignedIn()) armDebounce();
    }

    async function syncNow() {
      if (!isSignedIn()) return { downloaded: 0, uploaded: 0 };
      cancelDebounce();
      var p = await pull(Infinity);
      cancelDebounce();
      var u = await push();
      return { downloaded: p.downloaded, uploaded: u.uploaded };
    }

    async function signOut() {
      cancelDebounce();
      if (isSignedIn()) {
        try {
          await call("rpc", "auth/token/revoke");
        } catch (e) {
          log("revoke failed: " + e);
        }
      }
      writeJson(deps.storage, K_AUTH, null);
      writeJson(deps.storage, K_MANIFEST, null);
      lastSync = null;
      setState("idle");
    }

    return {
      isConfigured: isConfigured,
      isSignedIn: isSignedIn,
      status: status,
      beginConnect: beginConnect,
      finishConnect: finishConnect,
      signOut: signOut,
      call: call,
      pull: pull,
      push: push,
      notifyFlushed: notifyFlushed,
      syncNow: syncNow,
    };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { createDropboxSync: createDropboxSync, DROPBOX_APP_KEY: DROPBOX_APP_KEY };
    return;
  }
  root.createDropboxSync = createDropboxSync;
  if (root.__omwDbxNoAuto || typeof window === "undefined") return;

  // localStorage/sessionStorage can throw (private mode, blocked site data): degrade to no-ops.
  function safe(getStore) {
    function s() {
      try {
        return getStore();
      } catch (e) {
        return null;
      }
    }
    return {
      getItem: function (k) {
        try {
          return s() ? s().getItem(k) : null;
        } catch (e) {
          return null;
        }
      },
      setItem: function (k, v) {
        try {
          if (s()) s().setItem(k, v);
        } catch (e) {}
      },
      removeItem: function (k) {
        try {
          if (s()) s().removeItem(k);
        } catch (e) {}
      },
    };
  }
  var deps = {
    appKey: DROPBOX_APP_KEY,
    fetch: function (u, i) {
      return window.fetch(u, i);
    },
    storage: safe(function () { return window.localStorage; }),
    session: safe(function () { return window.sessionStorage; }),
    lock: function (name, fn) {
      try {
        if (navigator.locks && navigator.locks.request) return navigator.locks.request(name, fn);
      } catch (e) {}
      return Promise.resolve().then(fn);
    },
    now: Date.now,
    setTimeout: function (f, ms) { return window.setTimeout(f, ms); },
    clearTimeout: function (id) { window.clearTimeout(id); },
    sleep: function (ms) { return new Promise(function (r) { window.setTimeout(r, ms); }); },
    random: Math.random,
    randomBytes: function (n) { return crypto.getRandomValues(new Uint8Array(n)); },
    persist: function () {
      if (window.__omwSyncfs) window.__omwSyncfs();
    },
    log: function (s) {
      try {
        console.log(s);
      } catch (e) {}
    },
    onEvent: function (e) {
      window.dispatchEvent(new CustomEvent("omw-dbx", { detail: e }));
    },
  };
  // Emscripten's FS global appears once openmw.js has loaded; read it at call time.
  Object.defineProperty(deps, "fs", { get: function () { return window.FS; } });
  window.OmwDropbox = createDropboxSync(deps);
})(typeof self !== "undefined" ? self : this);
