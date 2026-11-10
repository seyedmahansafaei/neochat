import { useEffect, useState } from "react";
import { get, post } from "../api";
import { Avatar, BrandLogo } from "../components/ui";
import { errorText, useT } from "../i18n";
import { useApp } from "../store";

/** /oauth/authorize: another system of the organization asks to sign me in with NeoChat. */
export function OAuthConsent() {
  const t = useT();
  const me = useApp((s) => s.me)!;
  const lang = useApp((s) => s.lang);
  const q = new URLSearchParams(location.search);
  const [info, setInfo] = useState<{ name: string; host: string; granted: boolean } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const params = {
    client_id: q.get("client_id") || "",
    redirect_uri: q.get("redirect_uri") || "",
    scope: q.get("scope") || "openid",
    state: q.get("state") || "",
    nonce: q.get("nonce") || "",
    code_challenge: q.get("code_challenge") || "",
    code_challenge_method: q.get("code_challenge_method") || "",
    response_type: q.get("response_type") || "code",
  };
  const answer = async (deny: boolean) => {
    setBusy(true);
    try {
      const r = await post<{ redirect: string }>("/api/oauth/authorize", { ...params, deny });
      location.replace(r.redirect);
    } catch (e) {
      setBusy(false);
      setError(errorText(lang, e));
    }
  };
  useEffect(() => {
    get<{ name: string; host: string; granted: boolean }>(
      `/api/oauth/client?client_id=${encodeURIComponent(params.client_id)}&redirect_uri=${encodeURIComponent(params.redirect_uri)}`,
    )
      .then((i) => {
        setInfo(i);
        // Approved before: straight back, like every sign-in provider does.
        if (i.granted && q.get("prompt") !== "consent") answer(false);
      })
      .catch((e) => setError(errorText(lang, e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="auth">
      <div className="auth-card glass-window oauth-card">
        <BrandLogo size={56} />
        {error ? (
          <>
            <h2>{t("oauth.cant")}</h2>
            <p className="form-error">{error}</p>
            <a className="btn" href="/">
              {t("oauth.back")}
            </a>
          </>
        ) : !info ? (
          <span className="spinner" />
        ) : (
          <>
            <h2>{t("oauth.title").replace("{app}", info.name)}</h2>
            <p className="muted ltr">{info.host}</p>
            <div className="oauth-me">
              <Avatar id={me.id} name={me.displayName} media={me.avatar} size={44} />
              <span>
                <b>{me.displayName}</b>
                <span className="muted ltr">@{me.username}</span>
              </span>
            </div>
            <p className="muted">{t("oauth.shares")}</p>
            <div className="oauth-actions">
              <button className="btn" disabled={busy} onClick={() => answer(true)}>
                {t("oauth.deny")}
              </button>
              <button className="btn btn-primary" disabled={busy} onClick={() => answer(false)}>
                {t("oauth.allow")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
