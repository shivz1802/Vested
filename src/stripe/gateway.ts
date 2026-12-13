/** Narrow Stripe surface used by Vested. Real impl wraps the official SDK; tests use FakeStripe. */
export interface StripeEvent { id: string; type: string; created: number; data: { object: any }; }
export class StripeApiError extends Error { constructor(message: string, public code?: string, public transient = false) { super(message); } }

import type { Currency } from '../domain/pricing.js';

export interface StripeGateway {
  /** One currency-neutral meter (sums minor units) and one metered price per currency, each 1 minor unit per meter unit. `priceId` = the USD price (back-compat). */
  ensureCatalog(): Promise<{ meterId: string; priceId: string; prices: Record<Currency, string> }>;
  createCustomer(args: { name: string; email: string; agreementId: string; testClock?: boolean }): Promise<{ id: string; testClockId?: string }>;
  createCheckoutSession(args: { customerId: string; priceId: string; agreementId: string; version: number; successUrl: string; cancelUrl: string; consentText: string }): Promise<{ id: string; url: string }>;
  createSetupSession(args: { customerId: string; subscriptionId: string; agreementId: string; successUrl: string; cancelUrl: string; currency: Currency }): Promise<{ id: string; url: string }>;
  retrieveSubscription(id: string): Promise<{ id: string; status: string; customer: string; currency: string; default_payment_method: string | null; current_period_start: number; current_period_end: number }>;
  sendMeterEvent(args: { identifier: string; customerId: string; valueCents: number; timestamp: number }): Promise<{ identifier: string; created: number }>;
  adjustMeterEvent(identifier: string): Promise<void>;
  meterEventTotal(customerId: string, from: number, to: number): Promise<number>;
  previewInvoice(args: { customerId: string; subscriptionId: string }): Promise<{ total: number; currency: string; lines: { description: string; amount: number }[]; period_end: number }>;
  createCreditNote(args: { invoiceId: string; amountCents: number; reason: string; idempotencyKey: string }): Promise<{ id: string }>;
  applySetupSession(sessionId: string, subscriptionId: string): Promise<void>;
  /** V2 close: cancel with invoice_now, then finalize + pay the final invoice (idempotent on already-paid). */
  closeAndCharge(args: { subscriptionId: string; customerId: string }): Promise<{ invoiceId: string; status: string; amountPaid: number }>;
  advanceTestClock(clockId: string, frozenTime: number): Promise<void>;
  /** Stripe's effective 'now' for a customer: the test clock's frozen time, or null when not on a test clock. */
  customerClockTime(customerId: string): Promise<number | null>;
  constructEvent(rawBody: Buffer, signature: string | undefined): StripeEvent;
}
