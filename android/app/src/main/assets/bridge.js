// Runs in the page before the NeoChat client, on the chosen server's origin only. It gives the
// client what a WebView lacks (notifications, sharing, saving files) through the app, and works
// with servers of any version. NeoNative is the channel to PageBridge.kt.
(function () {
  "use strict";
  if (window.top !== window || window.__neoApp || !window.NeoNative) return;
  const send = (t, d) => window.NeoNative.postMessage(JSON.stringify({ t: t, d: d || {} }));
  const read = (k) => {
    try {
      return localStorage.getItem(k) || "";
    } catch (e) {
      return "";
    }
  };

  // The app counts as installed: no "add to home screen" guide, and back asks before leaving.
  try {
    Object.defineProperty(navigator, "standalone", { value: true, configurable: true });
    localStorage.setItem("neochat.installSeen", "1");
  } catch (e) {
    /* storage is off */
  }
  try {
    delete window.PushManager; // there is no Web Push here; the client must not try it
  } catch (e) {
    /* not there */
  }

  try {
    // Passkeys belong to a web site; a WebView cannot use them for a server chosen by the person.
    delete window.PublicKeyCredential;
  } catch (e) {
    /* not there */
  }

  // --- sign-in, language and the notification switch, for the background connection ---
  let lastState = "";
  function sync() {
    const state = {
      token: read("neochat.token"),
      notify: read("neochat.notify") !== "0",
      lang: read("neochat.lang"),
    };
    const key = JSON.stringify(state);
    if (key === lastState) return;
    lastState = key;
    send("state", state);
  }
  for (const name of ["setItem", "removeItem", "clear"]) {
    const original = Storage.prototype[name];
    Storage.prototype[name] = function () {
      const r = original.apply(this, arguments);
      if (this === window.localStorage) sync();
      return r;
    };
  }
  sync();

  // --- system bar color follows the page ---
  let lastColor = "";
  function theme() {
    const m = document.querySelector('meta[name="theme-color"]');
    if (!m || m.content === lastColor) return;
    lastColor = m.content;
    send("theme", { color: m.content });
  }
  document.addEventListener("DOMContentLoaded", () => {
    theme();
    new MutationObserver(theme).observe(document.head, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["content"],
    });
  });

  // --- notifications the page shows itself (servers without /api/push/stream) ---
  let permission = window.__neoPermission || "default";
  let asking = [];
  const shown = new Map();
  class AppNotification extends EventTarget {
    constructor(title, options) {
      super();
      const o = options || {};
      this.title = String(title);
      this.body = o.body || "";
      this.tag = o.tag || "";
      this.onclick = null;
      if (this.tag) shown.set(this.tag, this);
      const chat = /^chat-(\d+)$/.exec(this.tag);
      send("notify", {
        title: this.title,
        body: this.body,
        tag: this.tag,
        silent: !!o.silent,
        chatId: chat ? Number(chat[1]) : 0,
      });
    }
    close() {
      if (shown.get(this.tag) === this) shown.delete(this.tag);
      send("unnotify", { tag: this.tag });
    }
    static get permission() {
      return permission;
    }
    static requestPermission(callback) {
      return new Promise((resolve) => {
        asking.push((p) => {
          if (callback) callback(p);
          resolve(p);
        });
        send("askNotify");
      });
    }
  }
  Object.defineProperty(window, "Notification", {
    value: AppNotification,
    configurable: true,
    writable: true,
  });

  // --- calls: keep the microphone alive in the background, ring when the page is hidden ---
  const NativePC = window.RTCPeerConnection;
  const open = new Set();
  let inCall = false;
  function callState() {
    const now = open.size > 0;
    if (now === inCall) return;
    inCall = now;
    send("call", { active: now });
  }
  if (NativePC) {
    window.RTCPeerConnection = class extends NativePC {
      constructor(...args) {
        super(...args);
        open.add(this);
        callState();
        this.addEventListener("connectionstatechange", () => {
          if (this.connectionState === "closed") this.__gone();
        });
      }
      __gone() {
        open.delete(this);
        // A moment later, so replacing a connection is not the end of the call.
        setTimeout(callState, 1500);
      }
      close() {
        super.close();
        this.__gone();
      }
    };
  }
  const NativeWS = window.WebSocket;
  const ringing = new Map(); // callId -> chatId
  window.WebSocket = class extends NativeWS {
    constructor(...args) {
      super(...args);
      this.addEventListener("message", (e) => {
        if (typeof e.data !== "string" || !/"t":"call_(incoming|ended|handled)"/.test(e.data))
          return;
        let m;
        try {
          m = JSON.parse(e.data);
        } catch (err) {
          return;
        }
        if (m.t === "call_incoming") {
          ringing.set(m.d.callId, m.d.chatId);
          send("ring", {
            chatId: m.d.chatId,
            title: (m.d.from && m.d.from.displayName) || "",
            video: !!m.d.video,
          });
        } else if (ringing.has(m.d.callId)) {
          send("unnotify", { tag: "call-" + ringing.get(m.d.callId) });
          ringing.delete(m.d.callId);
        }
      });
    }
  };

  // --- saving files the page made (blob: and data: links) ---
  // The server's CSP lets the page fetch neither kind, so the blob behind a link is remembered for
  // as long as the page keeps the link.
  const blobs = new Map();
  const createURL = URL.createObjectURL;
  const revokeURL = URL.revokeObjectURL;
  URL.createObjectURL = function (o) {
    const url = createURL.call(URL, o);
    if (o instanceof Blob) blobs.set(url, o);
    return url;
  };
  URL.revokeObjectURL = function (url) {
    blobs.delete(String(url));
    revokeURL.call(URL, url);
  };
  function dataBlob(href) {
    const m = /^data:([^,]*?)(;base64)?,(.*)$/s.exec(href);
    if (!m) return null;
    const raw = decodeURIComponent(m[3]);
    const bytes = m[2]
      ? Uint8Array.from(atob(raw), (c) => c.charCodeAt(0))
      : new TextEncoder().encode(raw);
    return new Blob([bytes], { type: m[1] });
  }
  let saveId = 0;
  const CHUNK = 768 * 1024; // a multiple of 3, so the base64 pieces join without padding
  async function save(href, name) {
    const id = String(++saveId);
    try {
      // Looked up at once: the page may revoke the link right after the click.
      const blob = blobs.get(href) || dataBlob(href);
      if (!blob) throw new Error("no such file");
      send("saveStart", { id: id, name: name, type: blob.type });
      for (let at = 0; at < blob.size; at += CHUNK) {
        const data = await new Promise((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(String(r.result).split(",")[1] || "");
          r.onerror = () => reject(r.error);
          r.readAsDataURL(blob.slice(at, at + CHUNK));
        });
        send("saveChunk", { id: id, data: data });
      }
      send("saveEnd", { id: id });
    } catch (e) {
      send("saveFail", { id: id });
    }
  }
  const isLocal = (a) => a.hasAttribute("download") && /^(blob|data):/.test(a.href);
  document.addEventListener(
    "click",
    (e) => {
      const a = e.target && e.target.closest && e.target.closest("a[download]");
      if (!a || !isLocal(a)) return;
      e.preventDefault();
      save(a.href, a.download);
    },
    true,
  );
  const nativeClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    // A link that is not in the page sends no click event through the document.
    if (!this.isConnected && isLocal(this)) save(this.href, this.download);
    else nativeClick.call(this);
  };

  // --- leaving with the back key: the client's last step back has nowhere to go in a WebView ---
  const nativeBack = History.prototype.back;
  History.prototype.back = function () {
    if (!history.state || history.state.nc !== -1) return nativeBack.call(this);
    history.pushState({ nc: 0 }, "");
    send("exit");
  };

  // --- sharing text and links ---
  if (!navigator.share) {
    navigator.share = async (d) => {
      if (!d || (!d.text && !d.url)) throw new TypeError("nothing to share");
      send("share", { title: d.title || "", text: [d.text, d.url].filter(Boolean).join("\n") });
    };
    navigator.canShare = (d) => !!d && !d.files && !!(d.text || d.url);
  }

  // --- called by the app ---
  window.__neoApp = Object.freeze({
    /** For the client's own screens: opens the "change server" screen. */
    changeServer: () => send("changeServer"),
    setPermission(p) {
      permission = p;
      const waiting = asking;
      asking = [];
      waiting.forEach((fn) => fn(p));
    },
    /** A tapped notification, delivered the way the service worker does it. */
    open(d) {
      const n = d.tag && shown.get(d.tag);
      if (n) shown.delete(d.tag);
      if (!navigator.serviceWorker) return false;
      const data = d.url
        ? { type: "open-url", url: d.url }
        : { type: "open-chat", chatId: d.chatId };
      navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: data }));
      return true;
    },
    background(on) {
      window.dispatchEvent(new Event(on ? "neochat:suspend" : "neochat:resume"));
    },
  });
})();
