import { useCallback, useEffect, useState } from "react";
import { del, get, getToken, post, put } from "../api";
import { Icon } from "../components/Icon";
import { Toggle } from "../components/ui";
import { fileSize, num } from "../format";
import { errorText } from "../i18n";
import { useApp } from "../store";
import { useL } from "./l10n";

const INSTALLER = "https://raw.githubusercontent.com/neoauroraproject/neochat/main/install.sh";

interface Manifest {
  version: string;
  createdAt: number;
  host?: string;
  media: boolean;
  users: number;
  messages: number;
  mediaFiles: number;
  mediaBytes: number;
}

interface BackupsInfo {
  settings: { auto: boolean; keep: number; hour: number };
  backups: { name: string; size: number; at: number }[];
  dir: string;
  restorePending: boolean;
  lastRestore?: Manifest | null;
  supervised: boolean;
}

function CopyBox({ text }: { text: string }) {
  const L = useL();
  return (
    <div className="cmd-box">
      <code>{text}</code>
      <button
        className="btn btn-sm"
        onClick={() => {
          navigator.clipboard?.writeText(text).then(
            () => useApp.getState().toast(L("کپی شد", "Copied")),
            () => {},
          );
        }}
        aria-label={L("کپی", "Copy")}
      >
        <Icon name="copy" size={15} />
      </button>
    </div>
  );
}

export function BackupPage() {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const [info, setInfo] = useState<BackupsInfo | null>(null);
  const [media, setMedia] = useState(true);
  const [busy, setBusy] = useState("");
  const [link, setLink] = useState<{ url: string; expires: number } | null>(null);
  const [upload, setUpload] = useState<{ p: number; name: string } | null>(null);
  const [restored, setRestored] = useState<{ manifest: Manifest; restarting: boolean } | null>(
    null,
  );

  const fail = useCallback(
    (e: unknown) => useApp.getState().toast(errorText(lang, e), "error"),
    [lang],
  );
  const load = useCallback(() => {
    get<BackupsInfo>("/api/admin/backups").then(setInfo).catch(fail);
  }, [fail]);
  useEffect(load, [load]);

  const fmt = (ms: number) =>
    new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en-US", {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(ms);

  const download = async (body: { media?: boolean; file?: string }) => {
    setBusy(body.file || "download");
    try {
      const t = await post<{ path: string }>("/api/admin/backup/ticket", body);
      // A plain navigation lets the browser stream the file to disk, whatever its size.
      const a = document.createElement("a");
      a.href = t.path;
      a.download = "";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      fail(e);
    } finally {
      setTimeout(() => setBusy(""), 1500);
    }
  };

  const makeLink = async () => {
    setBusy("link");
    try {
      const t = await post<{ path: string; expires: number }>("/api/admin/backup/ticket", {
        migrate: true,
      });
      setLink({ url: `${location.origin}${t.path}`, expires: t.expires });
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
    }
  };

  const saveSettings = async (next: BackupsInfo["settings"]) => {
    try {
      setInfo(await put<BackupsInfo>("/api/admin/backups", next));
    } catch (e) {
      fail(e);
    }
  };
  const backupNow = async () => {
    setBusy("now");
    try {
      setInfo(await post<BackupsInfo>("/api/admin/backups"));
      useApp.getState().toast(L("پشتیبان ساخته شد", "Backup created"));
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
    }
  };
  const remove = async (name: string) => {
    if (!confirm(L(`فایل ${name} حذف شود؟`, `Delete ${name}?`))) return;
    try {
      await del(`/api/admin/backups/${encodeURIComponent(name)}`);
      load();
    } catch (e) {
      fail(e);
    }
  };

  const waitForServer = () => {
    const started = Date.now();
    const tick = () => {
      fetch("/api/config", { cache: "no-store" })
        .then((r) => {
          if (r.ok && Date.now() - started > 4000) location.reload();
          else setTimeout(tick, 1500);
        })
        .catch(() => setTimeout(tick, 1500));
    };
    setTimeout(tick, 3000);
  };

  const restore = (file: File) => {
    if (
      !confirm(
        L(
          "همه گفتگوها، حساب‌ها و تنظیمات این سرور با پشتیبان جایگزین می‌شود (داده فعلی در پوشه .before-restore نگه داشته می‌شود). ادامه می‌دهید؟",
          "All chats, accounts and settings on this server will be replaced by the backup (the current data is kept in a .before-restore folder). Continue?",
        ),
      )
    )
      return;
    setUpload({ p: 0, name: file.name });
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/admin/restore");
    xhr.setRequestHeader("Authorization", `Bearer ${getToken()}`);
    xhr.setRequestHeader("Content-Type", "application/gzip");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) setUpload({ p: e.loaded / e.total, name: file.name });
    };
    xhr.onload = () => {
      setUpload(null);
      let data: { manifest?: Manifest; restarting?: boolean; message?: string } = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* not JSON */
      }
      if (xhr.status >= 200 && xhr.status < 300 && data.manifest) {
        setRestored({ manifest: data.manifest, restarting: !!data.restarting });
        if (data.restarting) waitForServer();
        else load();
      } else {
        useApp
          .getState()
          .toast(data.message || L("بازگردانی ناموفق بود", "Restore failed"), "error");
      }
    };
    xhr.onerror = () => {
      setUpload(null);
      useApp.getState().toast(L("ارتباط قطع شد", "Connection lost"), "error");
    };
    xhr.send(file);
  };

  const cancelRestore = async () => {
    try {
      await del("/api/admin/restore");
      setRestored(null);
      load();
    } catch (e) {
      fail(e);
    }
  };

  const summary = (m: Manifest) =>
    L(
      `نسخه ${m.version} · ${fmt(m.createdAt)} · ${num(m.users, lang)} کاربر · ${num(m.messages, lang)} پیام · ${m.media ? `${num(m.mediaFiles, lang)} فایل (${fileSize(m.mediaBytes, lang)})` : "بدون رسانه"}`,
      `Version ${m.version} · ${fmt(m.createdAt)} · ${num(m.users, lang)} users · ${num(m.messages, lang)} messages · ${m.media ? `${num(m.mediaFiles, lang)} files (${fileSize(m.mediaBytes, lang)})` : "no media"}`,
    );

  const cmd = link
    ? `curl -fsSL ${INSTALLER} | sudo bash -s -- install --restore '${link.url}'`
    : "";

  return (
    <>
      <h1>{L("پشتیبان و انتقال", "Backup & migration")}</h1>
      <p className="lead">
        {L(
          "از کل سرور پشتیبان بگیرید و اگر سرور مشکل خورد، همه‌چیز را روی سرور جدید برگردانید: کاربران، پیام‌ها، رسانه‌ها، برند، تنظیمات، دامنه‌ها و گواهی‌ها.",
          "Back up the whole server and, if it ever fails, bring everything back on a new one: accounts, messages, media, branding, settings, domains and certificates.",
        )}
      </p>

      {restored && (
        <div className="settings-section" style={{ borderColor: "var(--accent)" }}>
          <h2>
            <Icon name="check" size={18} />
            {L("پشتیبان بررسی و آماده شد", "Backup checked and ready")}
          </h2>
          <p>{summary(restored.manifest)}</p>
          <p>
            {restored.restarting
              ? L(
                  "سرور در حال ری‌استارت و بازگردانی است؛ صفحه خودکار تازه می‌شود. اگر حساب شما در پشتیبان نباشد، دوباره وارد شوید.",
                  "The server is restarting into the backup; this page reloads by itself. Sign in again if your account is not in the backup.",
                )
              : L(
                  "سرور زیر systemd اجرا نمی‌شود؛ NeoChat را دستی ری‌استارت کنید تا پشتیبان جایگزین شود.",
                  "NeoChat is not running under systemd; restart it by hand to switch to the backup.",
                )}
          </p>
          {restored.restarting ? (
            <div style={{ paddingBottom: 14 }}>
              <span className="spinner" />
            </div>
          ) : (
            <div style={{ paddingBottom: 14 }}>
              <button className="btn" onClick={cancelRestore}>
                {L("لغو بازگردانی", "Cancel the restore")}
              </button>
            </div>
          )}
        </div>
      )}

      <div className="settings-section">
        <h2>
          <Icon name="download" size={18} />
          {L("پشتیبان کامل", "Full backup")}
        </h2>
        <p>
          {L(
            "یک فایل .tar.gz شامل پایگاه داده، گواهی‌ها و (در صورت انتخاب) همه رسانه‌ها. فایل همان لحظه ساخته و دانلود می‌شود و سرور در این مدت کار می‌کند.",
            "One .tar.gz with the database, certificates and, if chosen, every media file. It is built while it downloads and the server keeps running.",
          )}
        </p>
        <div className="choice-grid">
          <button className="choice" aria-pressed={media} onClick={() => setMedia(true)}>
            <b>
              <Icon name="files" size={16} />
              {L("کامل، با رسانه", "Everything, with media")}
            </b>
            <span>{L("برای انتقال به سرور جدید", "For moving to a new server")}</span>
          </button>
          <button className="choice" aria-pressed={!media} onClick={() => setMedia(false)}>
            <b>
              <Icon name="database" size={16} />
              {L("فقط داده", "Data only")}
            </b>
            <span>
              {L(
                "پایگاه داده و گواهی‌ها؛ کوچک و سریع",
                "Database and certificates; small and fast",
              )}
            </span>
          </button>
        </div>
        <div style={{ paddingBottom: 14 }}>
          <button
            className="btn btn-primary"
            onClick={() => download({ media })}
            disabled={busy === "download"}
          >
            {busy === "download" ? (
              <span className="spinner" />
            ) : (
              <Icon name="download" size={18} />
            )}
            {L("دانلود پشتیبان", "Download backup")}
          </button>
        </div>
      </div>

      <div className="settings-section">
        <h2>
          <Icon name="server" size={18} />
          {L("انتقال به سرور جدید", "Move to a new server")}
        </h2>
        <p>
          {L(
            "وقتی این سرور هنوز روشن است، ساده‌ترین راه: یک لینک انتقال بسازید و دستور زیر را روی سرور جدید اجرا کنید. سرور جدید نئوچت را نصب می‌کند و پشتیبان کامل را مستقیم از همین سرور می‌کشد. لینک ۶ ساعت اعتبار دارد.",
            "While this server is still up, the easiest way: make a migration link and run the command below on the new server. It installs NeoChat and pulls the full backup straight from here. The link lasts six hours.",
          )}
        </p>
        {link ? (
          <>
            <CopyBox text={cmd} />
            <p className="hint" style={{ margin: "-6px 4px 12px" }}>
              {L("اعتبار تا", "Valid until")} {fmt(link.expires)}
              {" · "}
              {L(
                "این لینک کل داده سرور را می‌دهد؛ آن را فقط روی سرور خودتان استفاده کنید.",
                "This link gives out all of the server's data; use it only on your own server.",
              )}
            </p>
          </>
        ) : (
          <div style={{ paddingBottom: 14 }}>
            <button className="btn btn-primary" onClick={makeLink} disabled={busy === "link"}>
              {busy === "link" ? <span className="spinner" /> : <Icon name="link" size={18} />}
              {L("ساخت لینک انتقال", "Make a migration link")}
            </button>
          </div>
        )}
        <p>
          {L(
            "اگر این سرور از دسترس خارج شد، با فایل پشتیبانی که قبلاً گرفته‌اید روی سرور جدید اجرا کنید:",
            "If this server is gone, use a backup file you downloaded earlier on the new server:",
          )}
        </p>
        <CopyBox
          text={`curl -fsSL ${INSTALLER} | sudo bash -s -- install --restore /root/neochat-full.tar.gz`}
        />
        <ol className="steps">
          <li>
            {L(
              "نصب روی سرور جدید با یکی از دستورهای بالا.",
              "Install on the new server with one of the commands above.",
            )}
          </li>
          <li>
            {L(
              "رکورد A همه دامنه‌ها را به آی‌پی سرور جدید تغییر دهید.",
              "Point the A record of every domain to the new server's IP.",
            )}
          </li>
          <li>
            {L(
              "در «تماس و شبکه» آی‌پی عمومی رله تماس را بررسی کنید.",
              "Check the call relay's public IP in Calls & network.",
            )}
          </li>
          <li>
            {L(
              "کاربران لازم نیست دوباره وارد شوند؛ نشست‌ها همراه پشتیبان منتقل می‌شوند.",
              "Users stay signed in; their sessions move with the backup.",
            )}
          </li>
        </ol>
      </div>

      <div className="settings-section">
        <h2>
          <Icon name="flip" size={18} />
          {L("بازگردانی از فایل", "Restore from a file")}
        </h2>
        <p>
          {L(
            "فایل پشتیبان (.tar.gz) را آپلود کنید. ابتدا کامل بررسی می‌شود، سپس سرور ری‌استارت و جایگزین می‌شود؛ داده فعلی دور ریخته نمی‌شود و در پوشه .before-restore می‌ماند.",
            "Upload a backup (.tar.gz). It is fully checked first, then the server restarts into it; the current data is not thrown away but kept in a .before-restore folder.",
          )}
        </p>
        {upload ? (
          <div style={{ paddingBottom: 14 }}>
            <div className="muted" style={{ fontSize: 13 }}>
              {upload.name} · {Math.round(upload.p * 100)}%
            </div>
            <div className="progress">
              <i style={{ width: `${upload.p * 100}%` }} />
            </div>
          </div>
        ) : (
          <label className="btn" style={{ marginBottom: 14, display: "inline-flex" }}>
            <Icon name="arrow-up" size={18} />
            {L("انتخاب فایل پشتیبان", "Choose a backup file")}
            <input
              type="file"
              accept=".gz,.tgz,application/gzip"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) restore(f);
              }}
            />
          </label>
        )}
        {info?.restorePending && !restored && (
          <div className="form-error" style={{ marginBottom: 14 }}>
            {L(
              "یک پشتیبان آماده جایگزینی است و با ری‌استارت بعدی اعمال می‌شود.",
              "A backup is staged and replaces the data at the next restart.",
            )}{" "}
            <button className="btn btn-sm" onClick={cancelRestore}>
              {L("لغو", "Cancel")}
            </button>
          </div>
        )}
        {info?.lastRestore && (
          <p className="hint" style={{ margin: "0 4px 14px" }}>
            {L("آخرین بازگردانی:", "Last restore:")} {summary(info.lastRestore)}
          </p>
        )}
      </div>

      {info && (
        <div className="settings-section">
          <h2>
            <Icon name="clock" size={18} />
            {L("پشتیبان خودکار روزانه", "Automatic daily backup")}
          </h2>
          <p>
            {L(
              "هر روز یک نسخه از پایگاه داده و گواهی‌ها (بدون رسانه) روی همین سرور ذخیره می‌شود. برای امنیت، گاهی یک نسخه را جای دیگری هم نگه دارید.",
              "Every day a copy of the database and certificates (no media) is saved on this server. Keep a copy somewhere else from time to time too.",
            )}
          </p>
          <div className="switch-row">
            <div className="grow">
              <div>{L("فعال", "Enabled")}</div>
              <div className="muted">
                {L("ساعت", "At")} {info.settings.hour}:30 · {L("نگهداری", "keep")}{" "}
                {info.settings.keep} {L("نسخه", "copies")}
              </div>
            </div>
            <Toggle
              checked={info.settings.auto}
              onChange={(v) => saveSettings({ ...info.settings, auto: v })}
            />
          </div>
          <div className="form-grid">
            <div className="field">
              <label>{L("ساعت اجرا", "Hour")}</label>
              <select
                className="input"
                value={info.settings.hour}
                onChange={(e) => saveSettings({ ...info.settings, hour: +e.target.value })}
              >
                {Array.from({ length: 24 }, (_, h) => (
                  <option key={h} value={h}>
                    {h}:30
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>{L("تعداد نسخه نگهداری", "Copies to keep")}</label>
              <select
                className="input"
                value={info.settings.keep}
                onChange={(e) => saveSettings({ ...info.settings, keep: +e.target.value })}
              >
                {[3, 5, 7, 14, 30].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="kv-list" style={{ marginBottom: 12 }}>
            {info.backups.length === 0 && (
              <div className="ins-empty">{L("هنوز نسخه‌ای ساخته نشده.", "No copies yet.")}</div>
            )}
            {info.backups.map((b) => (
              <div className="bk-row" key={b.name}>
                <div className="grow">
                  <b>{b.name}</b>
                  <small>
                    {fmt(b.at)} · {fileSize(b.size, lang)}
                  </small>
                </div>
                <button
                  className="btn btn-sm"
                  onClick={() => download({ file: b.name })}
                  disabled={busy === b.name}
                  aria-label={L("دانلود", "Download")}
                >
                  <Icon name="download" size={15} />
                </button>
                <button
                  className="btn btn-sm btn-danger"
                  onClick={() => remove(b.name)}
                  aria-label={L("حذف", "Delete")}
                >
                  <Icon name="trash" size={15} />
                </button>
              </div>
            ))}
          </div>
          <div style={{ paddingBottom: 14 }}>
            <button className="btn" onClick={backupNow} disabled={busy === "now"}>
              {busy === "now" ? <span className="spinner" /> : <Icon name="plus" size={16} />}
              {L("ساخت نسخه همین حالا", "Make a copy now")}
            </button>
          </div>
        </div>
      )}

      <div className="settings-section">
        <h2>
          <Icon name="lock" size={18} />
          {L("از خط فرمان سرور", "From the server's terminal")}
        </h2>
        <CopyBox text="sudo neochat backup" />
        <CopyBox text="sudo neochat restore /root/neochat-full.tar.gz" />
      </div>
    </>
  );
}
