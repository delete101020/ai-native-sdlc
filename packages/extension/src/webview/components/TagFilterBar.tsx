import { useLayoutEffect, useRef, useState } from 'react';
import { Tag as TagIcon, X } from 'lucide-react';
import { cn } from '@/lib/utils';

const MAX_ROWS = 2;

/**
 * The tag chips above the epic list, held to two rows.
 *
 * A workspace with many epics collects more tags than fit, and shown whole they
 * pushed the list itself off the screen. How many fit depends on the panel
 * width and the tag names, so the wrapped rows are measured, not counted.
 */
export function TagFilterBar({
  tags,
  selected,
  onToggle,
  onClear,
}: {
  /** Tag and how many epics carry it, in display order. */
  tags: [string, number][];
  selected: string[];
  onToggle: (tag: string) => void;
  onClear: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  // `height` is the bottom of the last allowed row; null while everything fits.
  const [fit, setFit] = useState<{ count: number; height: number } | null>(null);

  // Selected tags lead while collapsed, so an active filter is never among the
  // hidden ones. The sort is stable: the rest keep their order.
  const shown = expanded
    ? tags
    : [...tags].sort((a, b) => Number(selected.includes(b[0])) - Number(selected.includes(a[0])));
  const layoutKey = shown.map(([tag, count]) => `${tag}:${count}`).join('|');

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) { return; }
    const measure = () => {
      let rows = 0;
      let top = -1;
      let bottom = 0;
      let next: { count: number; height: number } | null = null;
      const chips = Array.from(el.children) as HTMLElement[];
      for (let i = 0; i < chips.length; i++) {
        const chip = chips[i];
        if (chip.offsetTop > top) { rows++; top = chip.offsetTop; }
        if (rows > MAX_ROWS) { next = { count: i, height: bottom }; break; }
        bottom = Math.max(bottom, chip.offsetTop + chip.offsetHeight);
      }
      setFit((cur) => (cur?.count === next?.count && cur?.height === next?.height ? cur : next));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') { return; }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
    // The buttons beside the chips take width from them, so their coming and
    // going is measured in the same frame rather than left to the observer.
  }, [layoutKey, fit !== null, expanded, selected.length > 0]);

  const clamp = expanded ? null : fit;

  return (
    <div className="flex items-start gap-1.5">
      <TagIcon className="mt-1 h-3 w-3 shrink-0 text-muted-foreground" />
      <div
        ref={ref}
        className="relative flex min-w-0 flex-1 flex-wrap items-center gap-1.5 overflow-hidden"
        style={clamp ? { maxHeight: clamp.height } : undefined}
      >
        {shown.map(([tag, count], i) => {
          const on = selected.includes(tag);
          return (
            <button
              key={tag}
              type="button"
              onClick={() => onToggle(tag)}
              aria-pressed={on}
              title={on ? `Stop filtering by ${tag}` : `Show only epics tagged ${tag}`}
              className={cn(
                'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10.5px] font-semibold tracking-wide transition-colors',
                on
                  ? 'border-primary bg-primary/15 text-primary'
                  : 'border-border text-muted-foreground hover:border-primary/40 hover:text-foreground',
                // Still laid out, so it can be measured, but out of the tab order.
                clamp && i >= clamp.count && 'invisible',
              )}
            >
              {tag}
              <span className={cn('font-sans text-[9.5px] tabular-nums', on ? 'text-primary/70' : 'text-muted-foreground/70')}>
                {count}
              </span>
            </button>
          );
        })}
      </div>
      {selected.length > 0 && (
        <button
          type="button"
          onClick={onClear}
          title="Clear the tag filter"
          className="inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground"
        >
          <X className="h-2.5 w-2.5" />
          Clear
        </button>
      )}
      {fit && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          title={expanded ? 'Show only the first two rows of tags' : 'Show every tag'}
          className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground hover:text-foreground"
        >
          {expanded ? 'Show less' : `+${tags.length - fit.count} more`}
        </button>
      )}
    </div>
  );
}
