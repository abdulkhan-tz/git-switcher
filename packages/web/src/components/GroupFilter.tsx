import { useState } from 'react';

export interface FilterOption {
  name: string;
  /** Keys (repo ids or service names) that belong to this option. */
  keys: string[];
}

/** The chosen filter, remembered per page so it survives reloads. '' means everything. */
export function useGroupFilter(storageKey: string): [string, (v: string) => void] {
  const [value, setValue] = useState(() => {
    try {
      return localStorage.getItem(`tidy.filter.${storageKey}`) ?? '';
    } catch {
      return '';
    }
  });
  const set = (v: string) => {
    setValue(v);
    try {
      localStorage.setItem(`tidy.filter.${storageKey}`, v);
    } catch {
      /* storage unavailable: the filter just is not remembered */
    }
  };
  return [value, set];
}

/** Keeps only the items in the chosen option; an unknown or empty choice keeps everything. */
export function applyFilter<T>(items: T[], keyOf: (t: T) => string, options: FilterOption[], value: string): T[] {
  const o = options.find((x) => x.name === value);
  if (!o) return items;
  const keys = new Set(o.keys);
  return items.filter((i) => keys.has(keyOf(i)));
}

export function GroupFilter({ options, value, onChange, total }: { options: FilterOption[]; value: string; onChange(v: string): void; total: number }) {
  if (options.length === 0) return null;
  const active = options.some((o) => o.name === value) ? value : '';
  return (
    <div className="groups" role="group" aria-label="Filter by group">
      <span className="muted small">Show</span>
      <button className={`ghost small ${active === '' ? 'on' : ''}`} aria-pressed={active === ''} onClick={() => onChange('')}>
        all ({total})
      </button>
      {options.map((o) => (
        <button key={o.name} className={`ghost small ${active === o.name ? 'on' : ''}`} aria-pressed={active === o.name} onClick={() => onChange(o.name)}>
          {o.name} ({o.keys.length})
        </button>
      ))}
    </div>
  );
}
