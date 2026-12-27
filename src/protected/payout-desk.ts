export interface PayoutRequest {
  readonly recipient: string;
  readonly amount: string;
  readonly amountWei: bigint;
}
export type RequestValidation =
  | { readonly ok: true; readonly request: PayoutRequest }
  | { readonly ok: false; readonly recipientError: string; readonly amountError: string };

export function validatePayoutRequest(recipient: string, amount: string, operation: 'payment' | 'exit' = 'payment'): RequestValidation {
  const recipientError = operation === 'payment'
    ? /^bp1[023456789acdefghjklmnpqrstuvwxyz]{100,200}$/.test(recipient) ? '' : 'Enter a Tacit private bp1 recipient; an EVM address cannot receive a private note.'
    : /^0x[0-9a-fA-F]{40}$/.test(recipient) && !/^0x0{40}$/.test(recipient)
      ? '' : 'Enter a nonzero public EVM address with exactly 40 hexadecimal digits.';
  let amountError = 'Enter a positive decimal with up to 18 fractional digits; no spaces or exponent notation.';
  let amountWei = 0n;
  if (amount.length <= 56 && /^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,18})?$/.test(amount)) {
    const [whole, fraction = ''] = amount.split('.');
    amountWei = BigInt(whole) * 10n ** 18n + BigInt(fraction.padEnd(18, '0'));
    if (amountWei > 0n && amountWei < 1n << 120n) amountError = '';
    else amountError = 'Amount must be positive and below the local 120-bit value bound.';
  }
  if (recipientError || amountError) return { ok: false, recipientError, amountError };
  const [whole, fraction = ''] = amount.split('.');
  const trimmedFraction = fraction.replace(/0+$/, '');
  return { ok: true, request: Object.freeze({ recipient, amount: whole + (trimmedFraction ? '.' + trimmedFraction : ''), amountWei }) };
}

export type DeskState =
  | { readonly view: 'request' }
  | { readonly view: 'review'; readonly request: PayoutRequest }
  | { readonly view: 'progress'; readonly request: PayoutRequest; readonly generation: number }
  | { readonly view: 'blocked'; readonly request: PayoutRequest }
  | { readonly view: 'cancelled'; readonly cancelFailed: boolean }
  | { readonly view: 'recovery' }
  | { readonly view: 'exit' };

export class PayoutDesk {
  private generation = 0;
  private current: DeskState = Object.freeze({ view: 'request' });
  state(): DeskState { return this.current; }
  open(view: 'request' | 'recovery' | 'exit'): void {
    this.generation++;
    this.current = Object.freeze({ view });
  }
  review(recipient: string, amount: string, operation: 'payment' | 'exit' = 'payment'): RequestValidation {
    if (this.current.view !== 'request') throw new Error('DESK_STATE');
    const validation = validatePayoutRequest(recipient, amount, operation);
    if (validation.ok) {
      this.generation++;
      this.current = Object.freeze({ view: 'review', request: validation.request });
    }
    return validation;
  }
  checkRuntime(): number {
    if (this.current.view !== 'review') throw new Error('DESK_STATE');
    const generation = ++this.generation;
    this.current = Object.freeze({ view: 'progress', request: this.current.request, generation });
    return generation;
  }
  blockRuntime(generation: number): boolean {
    if (generation !== this.generation || this.current.view !== 'progress') return false;
    this.current = Object.freeze({ view: 'blocked', request: this.current.request });
    return true;
  }
  cancel(cancelFailed: boolean): void {
    this.generation++;
    this.current = Object.freeze({ view: 'cancelled', cancelFailed });
  }
}
