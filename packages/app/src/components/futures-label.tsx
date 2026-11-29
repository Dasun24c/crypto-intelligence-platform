import { ArrowUpDown } from 'lucide-react';
import { FUTURES_LABEL, FUTURES_LIMITS } from '@cip/contracts';
import { cn } from '@cip/ui';

/**
 * What every futures screen adds to the practice banner (TRD-26, criterion 18.8): leverage multiplies
 * gains and losses, and the simulation's limits (spot prices, no funding, one maintenance margin rate).
 */
export function FuturesLabel({ className }: { className?: string }) {
  return (
    <div
      role="note"
      data-futures-label=""
      className={cn('space-y-1 rounded-md border border-practice/60 bg-practice/5 px-3 py-2', className)}
    >
      <p className="flex items-center gap-2 text-sm font-medium text-practice">
        <ArrowUpDown className="size-4 shrink-0" aria-hidden />
        {FUTURES_LABEL}
      </p>
      <p className="text-xs text-fg-muted">{FUTURES_LIMITS}</p>
    </div>
  );
}
