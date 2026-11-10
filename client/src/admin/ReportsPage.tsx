import { useCallback, useEffect, useState } from "react";
import { get, post } from "../api";
import { Avatar } from "../components/ui";
import { dateOf, timeOf } from "../format";
import { errorText } from "../i18n";
import { useApp } from "../store";
import type { Message, User } from "../types";
import { useL } from "./l10n";

// Reports from people about messages, accounts and groups: act on them or dismiss them, and the
// reporter gets the answer from the server's account.

interface Report {
  id: number;
  reporter: User;
  type: "message" | "user" | "chat";
  targetId: number;
  reason: string;
  note?: string;
  status: string;
  createdAt: number;
  response?: string;
  message?: Message;
  user?: User;
  chatTitle?: string;
  chatType?: string;
  reportsFor: number;
}

const REASONS: Record<string, [string, string]> = {
  spam: ["هرزنامه", "Spam"],
  abuse: ["توهین و آزار", "Abuse"],
  violence: ["خشونت", "Violence"],
  porn: ["محتوای جنسی", "Sexual content"],
  fake: ["جعل هویت", "Impersonation"],
  copyright: ["حق نشر", "Copyright"],
  other: ["دیگر", "Other"],
};

export function ReportsPage() {
  const L = useL();
  const lang = useApp((s) => s.lang);
  const [status, setStatus] = useState<"open" | "resolved">("open");
  const [list, setList] = useState<Report[] | null>(null);
  const [answer, setAnswer] = useState<Record<number, string>>({});
  const load = useCallback(() => {
    get<Report[]>(`/api/admin/reports?status=${status}`)
      .then(setList)
      .catch(() => setList([]));
  }, [status]);
  useEffect(load, [load]);
  const act = (r: Report, action: string) => {
    if (action !== "dismiss" && !confirm(L("این کار انجام شود؟", "Do this?"))) return;
    post(`/api/admin/reports/${r.id}`, { action, response: answer[r.id] || "" })
      .then(load)
      .catch((e) => useApp.getState().toast(errorText(lang, e), "error"));
  };
  return (
    <>
      <h1>{L("گزارش‌ها", "Reports")}</h1>
      <p className="lead">
        {L(
          "گزارش کاربران درباره‌ی پیام‌ها، حساب‌ها و گروه‌ها. پاسخ شما برای گزارش‌دهنده از حساب سرور فرستاده می‌شود.",
          "What people reported about messages, accounts and groups. Your answer reaches the reporter from the server's account.",
        )}
      </p>
      <div className="toolbar">
        <div className="seg">
          <button aria-pressed={status === "open"} onClick={() => setStatus("open")}>
            {L("باز", "Open")}
          </button>
          <button aria-pressed={status === "resolved"} onClick={() => setStatus("resolved")}>
            {L("بررسی‌شده", "Resolved")}
          </button>
        </div>
      </div>
      {list?.length === 0 && <p className="lead">{L("گزارشی نیست.", "No reports.")}</p>}
      <div className="rp-list">
        {list?.map((r) => (
          <div className="rp-card" key={r.id}>
            <div className="rp-top">
              <span className="chip">
                {L(REASONS[r.reason]?.[0] || r.reason, REASONS[r.reason]?.[1] || r.reason)}
              </span>
              <span className="chip">
                {r.type === "message"
                  ? L("پیام", "Message")
                  : r.type === "user"
                    ? L("حساب", "Account")
                    : L("گروه/کانال", "Group/channel")}
              </span>
              {r.reportsFor > 1 && (
                <span className="chip warn">
                  {L(`${r.reportsFor} گزارش`, `${r.reportsFor} reports`)}
                </span>
              )}
              <span className="grow" />
              <span className="rp-when">
                {dateOf(r.createdAt, lang)} {timeOf(r.createdAt, lang)}
              </span>
            </div>
            <div className="rp-target">
              {r.message ? (
                <>
                  <b>
                    {r.message.sender.displayName}
                    {r.chatTitle ? ` · ${r.chatTitle}` : ""}
                  </b>
                  <p dir="auto">
                    {r.message.text || (r.message.media ? `[${r.message.kind}]` : "—")}
                  </p>
                </>
              ) : r.user ? (
                <div className="user">
                  <Avatar
                    id={r.user.id}
                    name={r.user.displayName}
                    media={r.user.avatar}
                    size={32}
                  />
                  <div>
                    <b>{r.user.displayName}</b>
                    <div className="ltr" style={{ fontSize: 12.5 }}>
                      @{r.user.username}
                      {r.user.banned ? L(" · معلق", " · suspended") : ""}
                    </div>
                  </div>
                </div>
              ) : (
                <b>{r.chatTitle || L("حذف شده", "Removed")}</b>
              )}
            </div>
            <div className="rp-by">
              {L("گزارش از", "Reported by")} {r.reporter.displayName}
              {r.note ? ` — “${r.note}”` : ""}
            </div>
            {status === "open" ? (
              <>
                <input
                  className="input"
                  placeholder={L(
                    "پاسخ به گزارش‌دهنده (اختیاری)",
                    "Answer to the reporter (optional)",
                  )}
                  value={answer[r.id] || ""}
                  onChange={(e) => setAnswer({ ...answer, [r.id]: e.target.value })}
                />
                <div className="rp-actions">
                  {r.type === "message" && (
                    <button className="btn btn-sm" onClick={() => act(r, "delete_message")}>
                      {L("حذف پیام", "Delete message")}
                    </button>
                  )}
                  {(r.type === "message" || r.type === "user") && (
                    <button className="btn btn-sm btn-danger" onClick={() => act(r, "ban_user")}>
                      {L("تعلیق حساب", "Suspend account")}
                    </button>
                  )}
                  {(r.type === "chat" ||
                    (r.type === "message" && r.chatType && r.chatType !== "direct")) && (
                    <button className="btn btn-sm btn-danger" onClick={() => act(r, "delete_chat")}>
                      {L("حذف گروه/کانال", "Delete group/channel")}
                    </button>
                  )}
                  <button className="btn btn-sm btn-ghost" onClick={() => act(r, "dismiss")}>
                    {L("رد گزارش", "Dismiss")}
                  </button>
                </div>
              </>
            ) : (
              r.response && <div className="rp-by">{L("پاسخ: ", "Answer: ") + r.response}</div>
            )}
          </div>
        ))}
      </div>
    </>
  );
}
