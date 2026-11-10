import { useEffect, useState } from "react";
import { get, post, put } from "../api";
import { Icon } from "../components/Icon";
import { Avatar, Modal, Toggle } from "../components/ui";
import { num } from "../format";
import { errorText, useT } from "../i18n";
import { useApp } from "../store";
import type { Message, PollData, TodoData, User } from "../types";

// Polls (anonymous or public, one or several answers, quizzes with an explanation, a closing
// time) and checklists (ticked by the author or by everyone), like Telegram.

const fail = (e: unknown) => {
  const s = useApp.getState();
  s.toast(errorText(s.lang, e), "error");
};

async function sendExtra(chatId: number, body: Record<string, unknown>) {
  const m = await post<Message>(`/api/chats/${chatId}/messages`, body);
  useApp.getState().applyMessage(m);
}

export function PollComposer({
  chatId,
  topicId,
  onClose,
}: {
  chatId: number;
  topicId?: number;
  onClose: () => void;
}) {
  const t = useT();
  const [q, setQ] = useState("");
  const [opts, setOpts] = useState(["", ""]);
  const [anon, setAnon] = useState(true);
  const [multi, setMulti] = useState(false);
  const [quiz, setQuiz] = useState(false);
  const [correct, setCorrect] = useState(0);
  const [expl, setExpl] = useState("");
  const [revote, setRevote] = useState(true);
  const [close, setClose] = useState(0);
  const [busy, setBusy] = useState(false);
  const filled = opts.map((o) => o.trim()).filter(Boolean);
  const ok = q.trim() && filled.length >= 2 && (!quiz || opts[correct]?.trim());
  const setOpt = (i: number, v: string) => {
    const next = opts.map((o, j) => (j === i ? v : o));
    // A new empty row appears as soon as the last one is used (up to 10 answers).
    if (i === next.length - 1 && v && next.length < 10) next.push("");
    setOpts(next);
  };
  const submit = async () => {
    setBusy(true);
    // Answers keep their order; the quiz answer index follows the empty rows dropped.
    const idx = quiz ? opts.slice(0, correct).filter((o) => o.trim()).length : 0;
    try {
      await sendExtra(chatId, {
        topicId,
        poll: {
          q: q.trim(),
          opts: filled,
          anon,
          multi: quiz ? false : multi,
          quiz,
          correct: quiz ? [idx] : undefined,
          expl: quiz ? expl.trim() : undefined,
          revote: quiz ? false : revote,
          closeAt: close ? Date.now() + close : 0,
        },
      });
      onClose();
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };
  return (
    <Modal
      title={t("poll.new")}
      onClose={onClose}
      footer={
        <button className="btn btn-primary btn-block" disabled={!ok || busy} onClick={submit}>
          {t("poll.create")}
        </button>
      }
    >
      <input
        className="input"
        placeholder={t("poll.question")}
        value={q}
        maxLength={300}
        onChange={(e) => setQ(e.target.value)}
        autoFocus
      />
      <div className="section-label">{t("poll.options")}</div>
      <div className="poll-edit">
        {opts.map((o, i) => (
          <div className="poll-edit-row" key={i}>
            {quiz && (
              <button
                type="button"
                className={`poll-radio${correct === i ? " on" : ""}`}
                aria-label={t("poll.correct")}
                onClick={() => setCorrect(i)}
              >
                {correct === i && <Icon name="check" size={12} stroke={3} />}
              </button>
            )}
            <input
              className="input"
              placeholder={t("poll.option", { n: i + 1 })}
              value={o}
              maxLength={100}
              onChange={(e) => setOpt(i, e.target.value)}
            />
            {opts.length > 2 && (
              <button
                type="button"
                className="icon-btn"
                aria-label={t("common.remove")}
                onClick={() => {
                  setOpts(opts.filter((_, j) => j !== i));
                  if (correct >= i && correct > 0) setCorrect(correct - 1);
                }}
              >
                <Icon name="x" size={16} />
              </button>
            )}
          </div>
        ))}
      </div>
      <div className="card-group">
        <div className="item">
          <div className="grow">{t("poll.anon")}</div>
          <Toggle checked={anon} onChange={setAnon} label={t("poll.anon")} />
        </div>
        {!quiz && (
          <div className="item">
            <div className="grow">{t("poll.multi")}</div>
            <Toggle checked={multi} onChange={setMulti} label={t("poll.multi")} />
          </div>
        )}
        <div className="item">
          <div className="grow">
            {t("poll.quiz")}
            <div className="muted">{t("poll.quizHint")}</div>
          </div>
          <Toggle checked={quiz} onChange={setQuiz} label={t("poll.quiz")} />
        </div>
        {!quiz && (
          <div className="item">
            <div className="grow">{t("poll.revote")}</div>
            <Toggle checked={revote} onChange={setRevote} label={t("poll.revote")} />
          </div>
        )}
      </div>
      {quiz && (
        <textarea
          className="input ga-text"
          rows={2}
          maxLength={200}
          placeholder={t("poll.expl")}
          value={expl}
          onChange={(e) => setExpl(e.target.value)}
        />
      )}
      <div className="section-label">{t("poll.closeIn")}</div>
      <div className="ga-chips">
        {[
          [0, "ga.never"],
          [3600_000, "ga.1h"],
          [86400_000, "ga.1d"],
          [7 * 86400_000, "ga.1w"],
        ].map(([ms, key]) => (
          <button
            key={key}
            className={close === ms ? "on" : ""}
            onClick={() => setClose(ms as number)}
          >
            {t(key as "ga.never")}
          </button>
        ))}
      </div>
    </Modal>
  );
}

/** My answers per poll, kept for the session so scrolling back does not ask again. */
const mine = new Map<number, { my: number[]; correct?: number[]; expl?: string }>();

export function PollContent({ m }: { m: Message }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const meId = useApp((s) => s.me?.id);
  const role = useApp((s) => s.chats[m.chatId]?.role);
  const p = m.extra as PollData;
  const [state, setState] = useState(mine.get(m.id));
  const [pick, setPick] = useState<number[]>([]);
  const [voters, setVoters] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const closed = !!p.closed || (!!p.closeAt && Date.now() >= p.closeAt);
  useEffect(() => {
    if (m.id < 0 || mine.has(m.id)) return;
    get<{ my: number[]; correct?: number[]; expl?: string }>(`/api/messages/${m.id}/poll`)
      .then((r) => {
        mine.set(m.id, r);
        setState(r);
      })
      .catch(() => {});
  }, [m.id, p.voters]);
  const voted = !!state?.my.length;
  const showResults = voted || closed;
  const vote = async (options: number[]) => {
    setBusy(true);
    try {
      const r = await put<{ my: number[]; correct?: number[]; expl?: string }>(
        `/api/messages/${m.id}/vote`,
        { options },
      );
      mine.set(m.id, r);
      setState(r);
      setPick([]);
      if (r.correct && r.my.length) {
        const right = r.my.every((o) => r.correct!.includes(o));
        if (!right && r.expl) useApp.getState().toast(r.expl);
      }
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  const total = Math.max(
    1,
    p.votes.reduce((a, b) => a + b, 0),
  );
  const kind = p.quiz ? t("poll.kindQuiz") : p.anon ? t("poll.kindAnon") : t("poll.kindPublic");
  const correct = state?.correct || p.correct;
  return (
    <div className="poll">
      <div className="poll-q" dir="auto">
        {p.q}
      </div>
      <div className="poll-kind">
        {kind}
        {closed ? ` · ${t("poll.closed")}` : ""}
      </div>
      <div className="poll-opts">
        {p.opts.map((o, i) => {
          const pct = Math.round(((p.votes[i] || 0) / total) * 100);
          const chosen = state?.my.includes(i);
          const right = correct?.includes(i);
          if (!showResults) {
            const on = pick.includes(i);
            return (
              <button
                key={i}
                className="poll-opt"
                disabled={busy || m.id < 0}
                onClick={() => {
                  if (!p.multi) return vote([i]);
                  setPick(on ? pick.filter((x) => x !== i) : [...pick, i]);
                }}
              >
                <span className={`poll-radio${p.multi ? " sq" : ""}${on ? " on" : ""}`}>
                  {on && <Icon name="check" size={12} stroke={3} />}
                </span>
                <span className="grow" dir="auto">
                  {o}
                </span>
              </button>
            );
          }
          return (
            <button
              key={i}
              className={`poll-opt res${chosen ? " mine" : ""}${correct ? (right ? " right" : chosen ? " wrong" : "") : ""}`}
              disabled={p.anon}
              onClick={() => !p.anon && setVoters(i)}
            >
              <span className="poll-pct">{num(pct, lang)}%</span>
              <span className="grow">
                <bdi>{o}</bdi>
                <span className="poll-bar" style={{ width: `${pct}%` }} />
              </span>
              {chosen && <Icon name={correct && !right ? "x" : "check"} size={14} stroke={3} />}
            </button>
          );
        })}
      </div>
      <div className="poll-foot">
        <span>{p.voters ? t("poll.voters", { n: num(p.voters, lang) }) : t("poll.noVotes")}</span>
        {p.multi && !showResults && pick.length > 0 && (
          <button className="poll-act" disabled={busy} onClick={() => vote(pick)}>
            {t("poll.vote")}
          </button>
        )}
        {voted && p.revote && !p.quiz && !closed && (
          <button className="poll-act" onClick={() => vote([])}>
            {t("poll.retract")}
          </button>
        )}
        {!closed && (m.senderId === meId || role === "owner" || role === "admin") && m.id > 0 && (
          <button
            className="poll-act"
            onClick={() => post(`/api/messages/${m.id}/close`).catch(fail)}
          >
            {t("poll.stop")}
          </button>
        )}
      </div>
      {voted && state?.expl && correct && <div className="poll-expl">💡 {state.expl}</div>}
      {voters !== null && <VotersModal m={m} option={voters} onClose={() => setVoters(null)} />}
    </div>
  );
}

function VotersModal({ m, option, onClose }: { m: Message; option: number; onClose: () => void }) {
  const t = useT();
  const [list, setList] = useState<User[] | null>(null);
  const p = m.extra as PollData;
  useEffect(() => {
    get<User[]>(`/api/messages/${m.id}/voters?option=${option}`)
      .then(setList)
      .catch(() => setList([]));
  }, [m.id, option]);
  return (
    <Modal title={p.opts[option]} onClose={onClose}>
      {list === null && <span className="spinner" />}
      {list?.length === 0 && <div className="empty-line">{t("poll.noVotes")}</div>}
      <div className="card-group">
        {list?.map((u) => (
          <button
            className="item"
            key={u.id}
            onClick={() => {
              onClose();
              useApp.getState().openDirect(u.id);
            }}
          >
            <Avatar id={u.id} name={u.displayName} media={u.avatar} size={34} />
            <div className="grow">{u.displayName}</div>
          </button>
        ))}
      </div>
    </Modal>
  );
}

export function TodoComposer({
  chatId,
  topicId,
  onClose,
}: {
  chatId: number;
  topicId?: number;
  onClose: () => void;
}) {
  const t = useT();
  const [title, setTitle] = useState("");
  const [items, setItems] = useState([""]);
  const [othersAdd, setOthersAdd] = useState(true);
  const [othersMark, setOthersMark] = useState(true);
  const [busy, setBusy] = useState(false);
  const filled = items.map((x) => x.trim()).filter(Boolean);
  const setItem = (i: number, v: string) => {
    const next = items.map((x, j) => (j === i ? v : x));
    if (i === next.length - 1 && v && next.length < 30) next.push("");
    setItems(next);
  };
  return (
    <Modal
      title={t("todo.new")}
      onClose={onClose}
      footer={
        <button
          className="btn btn-primary btn-block"
          disabled={!title.trim() || !filled.length || busy}
          onClick={async () => {
            setBusy(true);
            try {
              await sendExtra(chatId, {
                topicId,
                todo: {
                  title: title.trim(),
                  items: filled.map((x) => ({ t: x })),
                  othersAdd,
                  othersMark,
                },
              });
              onClose();
            } catch (e) {
              fail(e);
              setBusy(false);
            }
          }}
        >
          {t("todo.create")}
        </button>
      }
    >
      <input
        className="input"
        placeholder={t("todo.title")}
        value={title}
        maxLength={200}
        onChange={(e) => setTitle(e.target.value)}
        autoFocus
      />
      <div className="section-label">{t("todo.items")}</div>
      <div className="poll-edit">
        {items.map((x, i) => (
          <div className="poll-edit-row" key={i}>
            <span className="poll-radio sq" />
            <input
              className="input"
              placeholder={t("todo.item")}
              value={x}
              maxLength={200}
              onChange={(e) => setItem(i, e.target.value)}
            />
          </div>
        ))}
      </div>
      <div className="card-group">
        <div className="item">
          <div className="grow">{t("todo.othersAdd")}</div>
          <Toggle checked={othersAdd} onChange={setOthersAdd} label={t("todo.othersAdd")} />
        </div>
        <div className="item">
          <div className="grow">{t("todo.othersMark")}</div>
          <Toggle checked={othersMark} onChange={setOthersMark} label={t("todo.othersMark")} />
        </div>
      </div>
    </Modal>
  );
}

export function TodoContent({ m }: { m: Message }) {
  const t = useT();
  const lang = useApp((s) => s.lang);
  const meId = useApp((s) => s.me?.id);
  const d = m.extra as TodoData;
  const [add, setAdd] = useState("");
  const author = m.senderId === meId;
  const canMark = (author || d.othersMark) && m.id > 0;
  const canAdd = (author || d.othersAdd) && m.id > 0 && d.items.length < 30;
  const done = d.items.filter((x) => x.done).length;
  const send = (body: { toggle?: number; add?: string }) =>
    put<Message>(`/api/messages/${m.id}/todo`, body)
      .then((x) => useApp.getState().applyEdit(x))
      .catch(fail);
  return (
    <div className="todo">
      <div className="poll-q" dir="auto">
        {d.title}
      </div>
      <div className="poll-kind">
        {t("todo.progress", { done: num(done, lang), n: num(d.items.length, lang) })}
      </div>
      <div className="todo-items">
        {d.items.map((x) => (
          <button
            key={x.id}
            className={`todo-item${x.done ? " done" : ""}`}
            disabled={!canMark}
            onClick={() => send({ toggle: x.id })}
          >
            <span className={`poll-radio sq${x.done ? " on" : ""}`}>
              {x.done ? <Icon name="check" size={12} stroke={3} /> : null}
            </span>
            <span className="grow" dir="auto">
              {x.t}
            </span>
          </button>
        ))}
      </div>
      {canAdd && (
        <form
          className="todo-add"
          onSubmit={(e) => {
            e.preventDefault();
            if (!add.trim()) return;
            send({ add: add.trim() });
            setAdd("");
          }}
        >
          <Icon name="plus" size={15} />
          <input
            value={add}
            maxLength={200}
            placeholder={t("todo.add")}
            onChange={(e) => setAdd(e.target.value)}
          />
        </form>
      )}
    </div>
  );
}
