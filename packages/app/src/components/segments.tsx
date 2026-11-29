/**
 * A choice of a few options shown as a row of segments (a side, an order type, a leverage). They are
 * native radio buttons: Tab reaches the group, the arrow keys move between its options, and the
 * segment of the focused option shows a focus ring. The legend names the group; `hint` describes it.
 */
export function Segments<T extends string | number>({
  legend,
  name,
  options,
  value,
  onChange,
  hint,
}: {
  legend: string;
  /** The radio group's name; each option's id is `${name}-${value}`. */
  name: string;
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
  hint?: string;
}) {
  return (
    <fieldset className="space-y-1" aria-describedby={hint ? `${name}-hint` : undefined}>
      <legend className="text-sm text-fg-muted">{legend}</legend>
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => (
          <label key={String(o.value)} className="relative">
            <input
              id={`${name}-${String(o.value)}`}
              type="radio"
              name={name}
              value={String(o.value)}
              checked={value === o.value}
              onChange={() => onChange(o.value)}
              className="peer sr-only"
            />
            <span className="inline-flex h-8 min-w-11 cursor-pointer items-center justify-center rounded-md border border-border-strong px-3 text-sm text-fg-muted peer-checked:border-practice peer-checked:bg-practice/15 peer-checked:font-medium peer-checked:text-practice peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-practice">
              {o.label}
            </span>
          </label>
        ))}
      </div>
      {hint ? (
        <p id={`${name}-hint`} className="text-xs text-fg-muted">
          {hint}
        </p>
      ) : null}
    </fieldset>
  );
}
