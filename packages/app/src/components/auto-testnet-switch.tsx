import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import {
  AUTO_TESTNET_UNAVAILABLE_TEXT,
  type PracticeStrategy,
  PracticeStrategySchema,
  TESTNET_AUTO_MAX_GAP_PCT,
  TESTNET_QUOTE,
} from '@cip/contracts';
import { Button, Label, Switch } from '@cip/ui';
import { ApiError } from '../api/client.js';
import { autoTestnetUnavailableText, isAutoTestnetUnavailable } from '../lib/testnet.js';
import { PRACTICE_KEYS } from '../live/practice.js';
import { TESTNET_KEYS } from '../live/testnet.js';
import { useSession } from '../session.js';

/** What switching came to, for the card to show: the card may outlive this switch. */
export interface AutoTestnetResult {
  tone: 'ok' | 'warn' | 'crit';
  title: string;
  body?: string;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : 'Please try again.');

/**
 * The second switch of automatic trading (Phase 17, ADR 028), in the automatic trading card and on
 * the test-network page: "Also on the test network". When it is on, each automatic practice buy is
 * also placed on Binance's test network with test funds, and once it fills the test exchange holds
 * its stop and target. It decides nothing itself: the practice rules do. Switching it on asks first
 * and names the rules' version the user saw; switching it off stops new buys only.
 */
export function AutoTestnetSwitch({
  strategy: s,
  blocked = null,
  onAnnounce,
  onResult,
}: {
  strategy: PracticeStrategy;
  /** Why it cannot be switched on just now besides the server's reason: unsaved rule changes. */
  blocked?: string | null;
  onAnnounce: (text: string) => void;
  onResult: (result: AutoTestnetResult | null) => void;
}) {
  const { client } = useSession();
  const queryClient = useQueryClient();
  const id = useId();
  const switchId = `${id}-switch`;
  const noteId = `${id}-note`;
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState<'on' | 'off' | null>(null);
  // Back to the switch once a request is answered, unless the user has moved on: it was disabled
  // meanwhile, and the confirmation's buttons are gone. (In the automatic trading card, a change
  // re-creates the card's form, this switch included.)
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current || busy !== null) return;
    refocus.current = false;
    const active = document.activeElement;
    if (active?.isConnected && active !== document.body && active.id !== switchId) return;
    document.getElementById(switchId)?.focus();
  }, [busy, switchId]);
  const t = s.testnet;
  const canSwitchOn = t.available && !blocked;
  const note = !t.available
    ? `${t.enabled ? 'Nothing is sent to the test network for now. ' : ''}${autoTestnetUnavailableText(t.unavailableReason)}`
    : t.enabled
      ? null
      : blocked;

  // The answer is the strategy as it now stands; one that cannot be read is read again instead.
  const settle = (raw: unknown) => {
    const parsed = PracticeStrategySchema.safeParse(raw);
    if (parsed.success) queryClient.setQueryData(PRACTICE_KEYS.automatic, parsed.data);
    else void queryClient.invalidateQueries({ queryKey: PRACTICE_KEYS.automatic });
    void queryClient.invalidateQueries({ queryKey: TESTNET_KEYS.overview });
  };

  const back = () => {
    setConfirming(false);
    document.getElementById(switchId)?.focus();
  };

  const switchOn = async () => {
    onResult(null);
    setBusy('on');
    try {
      settle(
        await client.request<unknown>('POST', '/api/v1/practice/automatic/testnet/on', {
          version: s.version,
        }),
      );
      onAnnounce(
        'Automatic trading on the test network is on. Each automatic practice buy is also placed there, with test funds.',
      );
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.status === 422))
        void queryClient.invalidateQueries({ queryKey: PRACTICE_KEYS.automatic });
      if (err instanceof ApiError && err.status === 409)
        onResult({
          tone: 'warn',
          title: 'The rules changed',
          body: 'Your automatic trading changed in another tab or device and has been loaded again. Check its rules, then switch it on again.',
        });
      else if (err instanceof ApiError && err.status === 422) {
        const reason = err.problem?.reason;
        onResult({
          tone: 'warn',
          title: 'Automatic trading on the test network could not be switched on',
          body: isAutoTestnetUnavailable(reason)
            ? AUTO_TESTNET_UNAVAILABLE_TEXT[reason]
            : (err.problem?.detail ?? 'It is not available right now.'),
        });
      } else
        onResult({
          tone: 'crit',
          title: 'Automatic trading on the test network could not be switched on',
          body: errorText(err),
        });
    } finally {
      refocus.current = true;
      setBusy(null);
      setConfirming(false);
    }
  };

  const switchOff = async () => {
    onResult(null);
    setConfirming(false);
    setBusy('off');
    try {
      settle(await client.request<unknown>('POST', '/api/v1/practice/automatic/testnet/off'));
      onAnnounce('Automatic trading on the test network is off. Buys already sent, and their exits, stay.');
    } catch (err) {
      onResult({
        tone: 'crit',
        title: 'Automatic trading on the test network could not be switched off',
        body: errorText(err),
      });
    } finally {
      refocus.current = true;
      setBusy(null);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <Switch
          id={switchId}
          checked={t.enabled}
          disabled={busy !== null || (!t.enabled && !canSwitchOn)}
          aria-describedby={note ? noteId : undefined}
          onCheckedChange={(on) => {
            if (!on) void switchOff();
            else {
              onResult(null);
              setConfirming(true);
            }
          }}
        />
        <Label htmlFor={switchId}>Also on the test network</Label>
      </div>
      {note ? (
        <p id={noteId} className="text-xs text-fg-muted">
          {note}
        </p>
      ) : null}
      {confirming && !t.enabled && canSwitchOn ? (
        <div
          className="space-y-2 rounded-md border border-testnet/50 p-3"
          role="group"
          aria-label="Switch on automatic trading on the test network"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && busy === null) back();
          }}
        >
          <p className="text-sm">
            Switch on automatic trading on the test network? Each automatic practice buy is then also placed
            on Binance&apos;s test network, with test funds: the same limit buy at the setup&apos;s entry,{' '}
            {s.rules.sizing === 'fixed'
              ? `for about ${s.rules.amount} ${TESTNET_QUOTE}`
              : 'for the same quantity, within the test network’s order value limit'}
            . Once it fills, the test exchange holds its stop and target, one cancelling the other. Switching
            it off stops new buys only: buys already sent, and their exits, stay.
          </p>
          <p className="text-xs text-fg-muted">
            A buy is not sent when the test network&apos;s price is more than {TESTNET_AUTO_MAX_GAP_PCT} %
            from the live market&apos;s, or a test-network limit refuses it: the decision log says why.
            Stopping automatic trading switches this off too, and cancels its test-network orders, exits
            included.
          </p>
          <div className="flex gap-2">
            <Button size="sm" busy={busy === 'on'} onClick={() => void switchOn()}>
              Switch on for the test network
            </Button>
            <Button size="sm" variant="secondary" disabled={busy !== null} onClick={back}>
              Keep it off
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
