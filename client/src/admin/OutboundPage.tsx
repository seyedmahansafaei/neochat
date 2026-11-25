import { useCallback, useEffect, useState } from "react";
import { get, post, put } from "../api";
import { Icon } from "../components/Icon";
import { errorText } from "../i18n";
import { useApp } from "../store";
import { useL } from "./l10n";

type Mode = "direct" | "proxy" | "v2ray";

interface OutboundStatus {
  mode: Mode;
  proxy: string;
  link: string;
  via?: string;
  summary?: {
    protocol?: string;
    address?: string;
    network?: string;
    security?: string;
    name?: string;
    error?: string;
  };
  xray: {
    installed: boolean;
    path?: string;
    version?: string;
    running?: boolean;
    error?: string;
    restarts?: number;
    logs?: string[];
  };
}

/** The international outbound: what the server itself fetches from abroad (push, Let's Encrypt,
 *  ads, map tiles) can leave through a proxy or a v2ray config. */
export function OutboundPage() {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const [st, setSt] = useState<OutboundStatus | null>(null);
  const [mode, setMode] = useState<Mode>("direct");
  const [proxy, setProxy] = useState("");
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState("");
  const [test, setTest] = useState<{ ok?: boolean; ms?: number; error?: string } | null>(null);

  const fail = useCallback(
    (e: unknown) => useApp.getState().toast(errorText(lang, e), "error"),
    [lang],
  );
  const apply = (s: OutboundStatus) => {
    setSt(s);
    setMode(s.mode);
    setProxy(s.proxy || "");
    setLink(s.link || "");
  };
  useEffect(() => {
    get<OutboundStatus>("/api/admin/outbound").then(apply).catch(fail);
  }, [fail]);

  const save = async () => {
    setBusy("save");
    setTest(null);
    try {
      apply(await put<OutboundStatus>("/api/admin/outbound", { mode, proxy, link }));
      useApp.getState().toast(L("ذخیره و اعمال شد", "Saved and applied"));
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
    }
  };
  const runTest = async () => {
    setBusy("test");
    try {
      setTest(await post("/api/admin/outbound/test"));
      setSt(await get<OutboundStatus>("/api/admin/outbound"));
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
    }
  };

  if (!st) return <span className="spinner" />;
  const modes: { id: Mode; icon: string; title: string; desc: string }[] = [
    {
      id: "direct",
      icon: "globe",
      title: L("مستقیم", "Direct"),
      desc: L("مثل قبل، بدون واسطه", "As before, no proxy"),
    },
    {
      id: "v2ray",
      icon: "shield",
      title: "v2ray / Xray",
      desc: L("لینک vless، vmess، trojan یا ss", "A vless, vmess, trojan or ss link"),
    },
    {
      id: "proxy",
      icon: "link",
      title: L("پروکسی SOCKS / HTTP", "SOCKS / HTTP proxy"),
      desc: L("پروکسی که جداگانه اجرا می‌کنید", "A proxy you run yourself"),
    },
  ];
  const sum = st.summary;
  const changed = mode !== st.mode || proxy !== (st.proxy || "") || link !== (st.link || "");

  return (
    <>
      <h1>{L("خروجی بین‌الملل", "International outbound")}</h1>
      <p className="lead">
        {L(
          "وقتی اینترنت بین‌الملل قطع یا محدود است، ارتباط‌های خود سرور با خارج از یک کانفیگ v2ray یا پروکسی رد می‌شود: اعلان‌های Push (گوگل، اپل)، گواهی Let's Encrypt، تبلیغات شبکه و نقشه. پیام‌رسانی بین کاربران همیشه مستقیم روی همین سرور است.",
          "When international internet is cut or filtered, the server's own connections abroad go through a v2ray config or a proxy: push notifications (Google, Apple), Let's Encrypt, network ads and map tiles. Messaging between users always stays on this server.",
        )}
      </p>

      <div className="settings-section">
        <h2>
          <Icon name="compass" size={18} />
          {L("وضعیت", "Status")}
          {st.mode === "direct" ? (
            <span className="chip">{L("مستقیم", "Direct")}</span>
          ) : st.mode === "v2ray" && st.xray.running === false ? (
            <span className="chip danger">{L("Xray متوقف", "Xray stopped")}</span>
          ) : (
            <span className="chip success">{L("فعال", "Active")}</span>
          )}
        </h2>
        <dl className="kv" style={{ margin: "12px 0 14px" }}>
          {st.via && (
            <>
              <dt>{L("مسیر", "Via")}</dt>
              <dd>
                <span className="code">{st.via}</span>
              </dd>
            </>
          )}
          {st.mode === "v2ray" && sum && !sum.error && (
            <>
              <dt>{L("کانفیگ", "Config")}</dt>
              <dd>
                {sum.name && <b>{sum.name} · </b>}
                {sum.protocol} · <span className="code">{sum.address}</span> · {sum.network}
                {sum.security && sum.security !== "none" ? ` · ${sum.security}` : ""}
              </dd>
            </>
          )}
          <dt>Xray-core</dt>
          <dd>
            {st.xray.installed ? (
              <>
                {st.xray.version || L("نصب شده", "installed")}{" "}
                <span className="muted">({st.xray.path})</span>
              </>
            ) : (
              <span className="muted">
                {L("نصب نیست؛ روی سرور اجرا کنید:", "not installed; run on the server:")}{" "}
                <span className="code">sudo neochat xray</span>
              </span>
            )}
          </dd>
        </dl>
        {st.xray.error && <div className="form-error">{st.xray.error}</div>}
        {test && (
          <div
            className={test.ok ? "dom-check ok" : "dom-check bad"}
            style={{ margin: "0 4px 12px", fontSize: 14 }}
          >
            {test.ok
              ? L(`اتصال برقرار است (${test.ms} میلی‌ثانیه)`, `Connected (${test.ms} ms)`)
              : `${L("اتصال برقرار نشد", "Could not connect")}: ${test.error || ""}`}
          </div>
        )}
        <div style={{ paddingBottom: 14 }}>
          <button className="btn" onClick={runTest} disabled={busy === "test"}>
            {busy === "test" ? <span className="spinner" /> : <Icon name="gauge" size={16} />}
            {L("آزمایش اتصال به خارج", "Test the connection abroad")}
          </button>
        </div>
        {st.mode === "v2ray" && st.xray.logs && st.xray.logs.length > 0 && (
          <details>
            <summary style={{ cursor: "pointer", fontSize: 13, paddingBottom: 10 }}>
              {L("گزارش Xray", "Xray log")}
            </summary>
            <div className="log-box">{st.xray.logs.join("\n")}</div>
          </details>
        )}
      </div>

      <div className="settings-section">
        <h2>
          <Icon name="sliders" size={18} />
          {L("تنظیم خروجی", "Outbound")}
        </h2>
        <div className="choice-grid">
          {modes.map((m) => (
            <button
              key={m.id}
              className="choice"
              aria-pressed={mode === m.id}
              onClick={() => setMode(m.id)}
            >
              <b>
                <Icon name={m.icon} size={16} />
                {m.title}
              </b>
              <span>{m.desc}</span>
            </button>
          ))}
        </div>
        {mode === "v2ray" && (
          <div className="field">
            <label>{L("لینک کانفیگ یا JSON", "Config link or JSON")}</label>
            <textarea
              className="textarea ltr code"
              dir="ltr"
              rows={5}
              value={link}
              onChange={(e) => setLink(e.target.value)}
              placeholder="vless://uuid@server:443?type=ws&security=tls&sni=…#name"
              spellCheck={false}
            />
            <span className="hint">
              {L(
                "vless (همراه Reality، WS، gRPC، XHTTP)، vmess، trojan، shadowsocks یا JSON کامل Xray. نئوچت Xray را خودش اجرا و نظارت می‌کند.",
                "vless (incl. Reality, WS, gRPC, XHTTP), vmess, trojan, shadowsocks, or a full Xray JSON. NeoChat runs and watches Xray itself.",
              )}
            </span>
          </div>
        )}
        {mode === "proxy" && (
          <div className="field">
            <label>{L("آدرس پروکسی", "Proxy address")}</label>
            <input
              className="input ltr"
              dir="ltr"
              value={proxy}
              onChange={(e) => setProxy(e.target.value)}
              placeholder="socks5://127.0.0.1:10808"
              spellCheck={false}
            />
            <span className="hint">socks5://host:port · http://user:pass@host:port</span>
          </div>
        )}
        <div style={{ display: "flex", gap: 10, paddingBottom: 14 }}>
          <button
            className="btn btn-primary"
            onClick={save}
            disabled={busy === "save" || (!changed && mode !== "v2ray")}
          >
            {busy === "save" ? <span className="spinner" /> : <Icon name="check" size={18} />}
            {L("ذخیره و اعمال", "Save and apply")}
          </button>
        </div>
        <p className="hint" style={{ margin: "0 4px 14px" }}>
          {L(
            "پیش‌نمایش لینک‌ها و وب‌هوک ربات‌ها مستقیم می‌مانند تا محافظ امنیتی آن‌ها (جلوگیری از دسترسی به شبکه داخلی سرور) کار کند.",
            "Link previews and bot webhooks stay direct so their guard against reaching the server's own network keeps working.",
          )}
        </p>
      </div>
    </>
  );
}
