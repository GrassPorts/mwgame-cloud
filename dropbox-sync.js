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

    async function signOut() {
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
    };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { createDropboxSync: createDropboxSync, DROPBOX_APP_KEY: DROPBOX_APP_KEY };
    return;
  }
  root.createDropboxSync = createDropboxSync;
})(typeof self !== "undefined" ? self : this);
