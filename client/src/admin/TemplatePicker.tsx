import { useL } from "./l10n";

export type Template = "aurora" | "classic" | "glass" | "fluent";

/**
 * The looks a site (or a brand) can have, each shown as a small drawing of the app in that
 * style and the brand color, so the choice is visible before saving.
 */
export function TemplatePicker({
  value,
  accent,
  onChange,
}: {
  value: Template;
  accent: string;
  onChange: (t: Template) => void;
}) {
  const L = useL();
  const items: { id: Template; name: string; hint: string }[] = [
    {
      id: "aurora",
      name: L("شفق", "Aurora"),
      hint: L("نور زنده پشت برنامه", "Living light behind the app"),
    },
    {
      id: "classic",
      name: L("کلاسیک", "Classic"),
      hint: L("سطح‌های سفید و نرم", "Soft white surfaces"),
    },
    {
      id: "glass",
      name: L("شیشه‌ای", "Glass"),
      hint: L("سطح‌های شفاف روی پس‌زمینه", "Translucent panes over the backdrop"),
    },
    {
      id: "fluent",
      name: L("مینیمال (Fluent)", "Minimal (Fluent)"),
      hint: L("تمام‌صفحه و ساده، به سبک مایکروسافت", "Full-window and plain, Microsoft style"),
    },
  ];
  return (
    <div className="tpl-picker" role="radiogroup" aria-label={L("قالب", "Template")}>
      {items.map((t) => (
        <button
          key={t.id}
          type="button"
          role="radio"
          aria-checked={value === t.id}
          className="tpl-card"
          onClick={() => onChange(t.id)}
        >
          <span
            className={`tpl-mini tpl-${t.id}`}
            style={{ "--tpl-accent": accent } as React.CSSProperties}
            aria-hidden
          >
            <i className="r" />
            <i className="l">
              <b />
              <b className="on" />
              <b />
            </i>
            <i className="c">
              <b className="in" />
              <b className="out" />
              <b className="in" />
            </i>
          </span>
          <span className="tpl-name">{t.name}</span>
          <span className="tpl-hint">{t.hint}</span>
        </button>
      ))}
    </div>
  );
}
