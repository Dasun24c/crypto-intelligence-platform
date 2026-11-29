import { Link } from '@tanstack/react-router';
import { cn } from '@cip/ui';

const TAB =
  'rounded-t-md border-b-2 border-transparent px-3 py-1.5 text-sm font-medium text-fg-muted hover:text-fg';

/**
 * The kinds of practice account (Phase 15, Phase 18): the simulated practice balances, the simulated
 * futures account, and the user's own account on Binance's test exchange. Links, so each has its own
 * address.
 */
export function PracticeTabs() {
  return (
    <nav aria-label="Practice accounts" className="flex flex-wrap gap-1 border-b border-border">
      <Link
        to="/practice"
        activeOptions={{ exact: true }}
        className={TAB}
        activeProps={{ className: cn('border-practice text-practice'), 'aria-current': 'page' }}
      >
        Practice balances (simulated)
      </Link>
      <Link
        to="/practice/futures"
        activeOptions={{ exact: true, includeSearch: false }}
        className={TAB}
        activeProps={{ className: cn('border-practice text-practice'), 'aria-current': 'page' }}
      >
        Futures (simulated)
      </Link>
      <Link
        to="/practice/test-network"
        activeOptions={{ exact: true }}
        className={TAB}
        activeProps={{ className: cn('border-testnet text-testnet'), 'aria-current': 'page' }}
      >
        Binance test network
      </Link>
    </nav>
  );
}
