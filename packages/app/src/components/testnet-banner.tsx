import { Network } from 'lucide-react';
import { TESTNET_BANNER } from '@cip/contracts';
import { cn } from '@cip/ui';

/**
 * The label every test-network screen carries (TRD-17, criterion 15.8), in the test network's own
 * colour, unlike the practice banner: these orders are real orders on Binance's test exchange, paid
 * for with test funds.
 */
export function TestnetBanner({ className }: { className?: string }) {
  return (
    <p
      role="note"
      data-testnet-banner=""
      className={cn(
        'flex items-center gap-2 rounded-md border border-testnet/60 bg-testnet/10 px-3 py-2 text-sm font-medium text-testnet',
        className,
      )}
    >
      <Network className="size-4 shrink-0" aria-hidden />
      {TESTNET_BANNER}
    </p>
  );
}
