/**
 * The test-network command stream (Phase 15, ADR 027): the api appends a command after a person's
 * request (or an admin's), and the broker's test-network desk applies them in order. Fields: `type`,
 * `user` (the requester), and `orderId` or `on`.
 *
 * Only the api's test-network module and the broker may import this module (a dependency rule):
 * setups, alerts, the AI and scheduled jobs cannot place, change or cancel a test-network order.
 */
export const TESTNET_COMMANDS_STREAM = 'testnet:commands';

/**
 * `place` and `cancel` an order; `check` it against the venue; `key`: the user's key changed (sign
 * in again, or disconnect); `kill`: the kill switch changed (`on` = "1" or "0"); `sync`: reconcile
 * the user's orders and balances with the venue now; `stop_auto`: the user pressed "Stop automatic
 * trading", so the desk cancels their automatic test-network buys and exits (ADR 028).
 */
export type TestnetCommandType = 'place' | 'cancel' | 'check' | 'key' | 'kill' | 'sync' | 'stop_auto';
