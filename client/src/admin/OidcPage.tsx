import { useEffect, useState } from "react";
import { del, get, post } from "../api";
import { Icon } from "../components/Icon";
import { errorText } from "../i18n";
import { useApp } from "../store";
import { useL } from "./l10n";

interface Client {
  id: string;
  name: string;
  redirectUris: string[];
  createdAt: number;
  secret?: string;
}

/** Sign in with NeoChat: the organization's systems that use NeoChat accounts (OpenID Connect). */
export function OidcPage() {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const [data, setData] = useState<{ clients: Client[]; issuer: string } | null>(null);
  const [name, setName] = useState("");
  const [uris, setUris] = useState("");
  const load = () =>
    get<{ clients: Client[]; issuer: string }>("/api/admin/oauth-clients")
      .then(setData)
      .catch(() => {});
  useEffect(() => {
    load();
  }, []);
  const fail = (e: unknown) => useApp.getState().toast(errorText(lang, e), "error");
  const copy = (v: string) => {
    navigator.clipboard?.writeText(v);
    useApp.getState().toast(L("کپی شد", "Copied"));
  };
  return (
    <>
      <h1>{L("ورود با نئوچت", "Sign in with NeoChat")}</h1>
      <p className="lead">
        {L(
          "سامانه‌های سازمان (پرتال، ویکی، گیت‌لب، گرافانا و…) با استاندارد OpenID Connect با حساب نئوچت ورود می‌گیرند.",
          "Your organization's systems (portal, wiki, GitLab, Grafana…) let people in with their NeoChat account over OpenID Connect.",
        )}
      </p>
      {data && (
        <div className="chart-card">
          <h3>{L("نشانی برای تنظیم سامانه‌ها", "Address to configure in your systems")}</h3>
          <div className="kv-row">
            <span>Issuer / Discovery</span>
            <button className="btn btn-sm ltr" onClick={() => copy(data.issuer)}>
              {data.issuer}
              <Icon name="copy" size={14} />
            </button>
          </div>
          <p className="muted" style={{ fontSize: 13 }}>
            {data.issuer}/.well-known/openid-configuration · scopes: openid profile
          </p>
        </div>
      )}
      <div className="chart-card">
        <h3>{L("افزودن سامانه", "Add a system")}</h3>
        <div className="form-grid">
          <div className="field">
            <label>{L("نام", "Name")}</label>
            <input
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Wiki"
            />
          </div>
          <div className="field">
            <label>{L("نشانی‌های بازگشت (هر خط یکی)", "Return addresses (one per line)")}</label>
            <textarea
              className="input ltr"
              rows={2}
              value={uris}
              onChange={(e) => setUris(e.target.value)}
              placeholder="https://wiki.example.com/oauth/callback"
            />
          </div>
        </div>
        <button
          className="btn btn-primary"
          disabled={!name.trim() || !uris.trim()}
          onClick={() =>
            post<{ clients: Client[]; issuer: string }>("/api/admin/oauth-clients", {
              name,
              redirectUris: uris.split(/\s+/).filter(Boolean),
            })
              .then((d) => {
                setData(d);
                setName("");
                setUris("");
              })
              .catch(fail)
          }
        >
          {L("ساختن", "Create")}
        </button>
      </div>
      <div className="table-wrap">
        <table className="tbl">
          <thead>
            <tr>
              <th>{L("سامانه", "System")}</th>
              <th>Client ID</th>
              <th>Client secret</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data?.clients.map((c) => (
              <tr key={c.id}>
                <td>
                  <b>{c.name}</b>
                  <div className="muted ltr" style={{ fontSize: 12, textAlign: "start" }}>
                    {c.redirectUris.join(" · ")}
                  </div>
                </td>
                <td>
                  <button className="btn btn-sm ltr" onClick={() => copy(c.id)}>
                    {c.id}
                  </button>
                </td>
                <td>
                  {c.secret ? (
                    <button className="btn btn-sm ltr" onClick={() => copy(c.secret!)}>
                      {L("کپی (فقط همین بار)", "Copy (shown once)")}
                    </button>
                  ) : (
                    <span className="muted">••••••</span>
                  )}
                </td>
                <td>
                  <div className="actions">
                    <button
                      className="btn btn-sm btn-danger"
                      onClick={() =>
                        confirm(L(`«${c.name}» حذف شود؟`, `Remove “${c.name}”?`)) &&
                        del<{ clients: Client[]; issuer: string }>(
                          `/api/admin/oauth-clients?id=${c.id}`,
                        )
                          .then(setData)
                          .catch(fail)
                      }
                    >
                      <Icon name="trash" size={15} />
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {data?.clients.length === 0 && (
          <div className="empty">{L("هنوز سامانه‌ای نیست", "No systems yet")}</div>
        )}
      </div>
    </>
  );
}
