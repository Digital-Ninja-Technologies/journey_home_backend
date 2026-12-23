import crypto from "crypto";
import { v4 as uuidv4 } from "uuid";
import { Types } from "mongoose";
import { env } from "../../../config/application";
import { logger } from "../../../common/logger/logger";
import { AppError } from "../../../common/errors/AppError";
import { Plan, PlanStatus } from "../../plans/models/plan.model";
import {
  PaymentPurpose,
  PaymentProvider,
  PaymentStatus,
  IPayment,
} from "../models/payment.model";
import { ICardAuthorization } from "../models/card-authorization.model";
import { BillingRepository } from "../repositories/billing.repository";
import {
  PaystackApiError,
  PaystackService,
  PaystackTransactionData,
} from "./paystack.service";
import { nextAnchoredBillingDate } from "../../plans/services/date.service";

const CLAIM_MS = 90_000;
const RETRY_INTERVAL_MS = 12 * 60 * 60 * 1000;
const RETRY_WINDOW_MS = 48 * 60 * 60 * 1000;
const MAX_CYCLE_ATTEMPTS = 5;

type ApplyProviderResult = (data: PaystackTransactionData) => Promise<IPayment>;

/**
 * Durable recurring billing for one Journey Home target at a time. Plans are the
 * schedule rows; Payment records are immutable charge attempts. Provider calls
 * happen outside database transactions, and an unresolved attempt is verified
 * by its existing reference before another attempt can ever be created.
 */
export class BillingService {
  private readonly repository = new BillingRepository();
  constructor(private readonly applyProviderTransaction: ApplyProviderResult) {}

  async processNextDueCharge(): Promise<boolean> {
    const now = new Date();
    const ownerToken = uuidv4();
    // Claim one due target atomically. The lease plus incrementing version fences
    // off a worker that resumes after its lease was taken over by another instance.
    const plan = await this.repository.claimNextDuePlan(now, ownerToken, CLAIM_MS);
    if (!plan) return false;
    const fencingVersion = plan.billingVersion || 0;
    const cycleDate = plan.nextPaymentDate || now;
    const cycleKey = cycleDate.toISOString();

    try {
      // A customer may have multiple targets, each with its own schedule and payment history.
      // Find attempts by both plan and scheduled cycle; never infer a target from email or amount.
      const attempts = await this.repository.findAttempts(plan._id, cycleKey);
      const unresolved = attempts.find((item) =>
        [PaymentStatus.PENDING, PaymentStatus.PROCESSING].includes(item.status),
      );
      if (unresolved) {
        // The process may have died after Paystack received the request. Reconcile the stable
        // provider reference first; a verification outage never becomes a second debit.
        if (!unresolved.metadata?.dispatchStartedAt) {
          // A crash before the dispatch marker proves the provider request was never started;
          // resume this same persisted attempt and reference instead of making a new one.
          const saved = await this.repository.findReusableAuthorization(plan.owner);
          if (saved) {
            this.decryptAuthorization(saved.authorizationCodeEncrypted);
            if (
              !(await this.renewPlanClaim(plan._id, ownerToken, fencingVersion))
            )
              return true;
            if (!(await this.repository.markAttemptDispatched(unresolved._id, unresolved.status, new Date()))) return true;
            await this.chargeAttempt(plan, unresolved, saved);
          } else {
            await this.applyProviderTransaction({
              reference: unresolved.reference,
              amount: unresolved.amount,
              currency: unresolved.currency,
              status: "failed",
              gateway_response:
                "Reusable card authorization became unavailable before the charge was dispatched",
              provider_error_code: "invalid_authorization",
              provider_error_type: "authorization_error",
            });
          }
        } else {
          await this.reconcileAttempt(unresolved);
        }
        return true;
      }

      if (attempts.some((item) => item.status === PaymentStatus.SUCCESSFUL))
        return true;
      const latest = attempts[attempts.length - 1];
      const cycleAge = now.getTime() - cycleDate.getTime();
      // Allow the fifth scheduled attempt at the 48-hour boundary despite one poll interval of jitter.
      if (
        cycleAge > RETRY_WINDOW_MS + 30_000 ||
        attempts.length >= MAX_CYCLE_ATTEMPTS
      ) {
        // Preserve the original due date and mark this cycle for operator/customer action.
        await this.repository.updatePlan(plan._id, ownerToken, fencingVersion,
          { status: PlanStatus.PAYMENT_DUE, billingCycleExhaustedFor: cycleDate }, { billingRetryAt: 1 });
        logger.error(
          {
            planId: plan._id.toString(),
            dueDate: cycleKey,
            attempts: attempts.length,
          },
          "Recurring billing retry window exhausted; plan requires resolution",
        );
        return true;
      }
      const requestedRetryDelay = Number(latest?.metadata?.retryAfterMs || 0);
      const minimumRetryInterval = Math.max(
        RETRY_INTERVAL_MS,
        Number.isFinite(requestedRetryDelay) ? requestedRetryDelay : 0,
      );

      if (
        latest &&
        now.getTime() - latest.createdAt.getTime() < minimumRetryInterval
      ) {
        await this.repository.updatePlan(plan._id, ownerToken, fencingVersion,
          { billingRetryAt: new Date(latest.createdAt.getTime() + minimumRetryInterval) });
        return true;
      }

      const authorization = await this.repository.findReusableAuthorization(plan.owner);
      if (!authorization) {
        await this.recordAuthorizationFailure(
          plan,
          cycleKey,
          attempts.length + 1,
          "No active reusable card authorization is available.",
          "invalid_authorization",
        );

        return true;
      }
      if (
        authorization.expMonth &&
        authorization.expYear &&
        this.authorizationExpired(
          authorization.expMonth,
          authorization.expYear,
          now,
        )
      ) {
        await this.recordAuthorizationFailure(
          plan,
          cycleKey,
          attempts.length + 1,
          "The saved card has expired.",
          "expired_card",
        );

        return true;
      }
      // Validate configuration and ciphertext before creating an attempt row or marking a provider call as dispatched.
      this.decryptAuthorization(authorization.authorizationCodeEncrypted);

      const reference = `jh_rec_${uuidv4().replace(/-/g, "")}`;
      const payment = await this.repository.createPayment({
        owner: plan.owner,
        plan: plan._id,
        amount: plan.amount,
        currency: plan.currency,
        reference,
        providerReference: reference,
        provider: PaymentProvider.PAYSTACK,
        purpose: PaymentPurpose.RECURRING,
        status: PaymentStatus.PROCESSING,
        billingCycle: cycleKey,
        metadata: {
          cycleAttempt: attempts.length + 1,
          scheduledFor: cycleKey,
          billingMode: "charge_authorization",
        },
      });
      await this.repository.updatePlan(plan._id, ownerToken, fencingVersion, {}, { billingRetryAt: 1 });

      // Mark dispatch before the network call. If this process crashes at this boundary,
      // the next worker verifies this reference instead of creating another payment record.
      if (!(await this.renewPlanClaim(plan._id, ownerToken, fencingVersion)))
        return true;
      if (!(await this.repository.markAttemptDispatched(payment._id, PaymentStatus.PROCESSING, new Date()))) return true;
      await this.chargeAttempt(plan, payment, authorization);
      return true;
    } finally {
      // A stale worker can release only the exact lease it acquired; a takeover's version survives.
      await this.repository.releasePlanClaim(plan._id, ownerToken, fencingVersion);
    }
  }

  private async recordAuthorizationFailure(
    plan: InstanceType<typeof Plan>,
    cycleKey: string,
    cycleAttempt: number,
    gatewayResponse: string,
    providerErrorCode: string,
  ): Promise<void> {
    const reference = `jh_rec_${uuidv4().replace(/-/g, "")}`;
    const payment = await this.repository.createPayment({
      owner: plan.owner,
      plan: plan._id,
      amount: plan.amount,
      currency: plan.currency,
      reference,
      providerReference: reference,
      provider: PaymentProvider.PAYSTACK,
      purpose: PaymentPurpose.RECURRING,
      status: PaymentStatus.PROCESSING,
      billingCycle: cycleKey,
      metadata: {
        cycleAttempt,
        scheduledFor: cycleKey,
        billingMode: "charge_authorization",
        providerChargeDispatched: false,
      },
    });

    await this.applyProviderTransaction({
      reference: payment.reference,
      amount: payment.amount,
      currency: payment.currency,
      status: "failed",
      gateway_response: gatewayResponse,
      provider_error_code: providerErrorCode,
      provider_error_type: "authorization_error",
    });
  }

  private async reconcileAttempt(payment: IPayment): Promise<void> {
    const reference = payment.providerReference || payment.reference;
    try {
      const verified = await new PaystackService().verifyTransaction(reference);
      await this.applyProviderTransaction(verified);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const dispatchedAt = payment.metadata?.dispatchStartedAt
        ? new Date(String(payment.metadata.dispatchStartedAt))
        : undefined;
      // If Paystack explicitly says the reference does not exist after a grace period,
      // retry the same persisted attempt and same reference. Provider reference uniqueness
      // prevents this recovery call from becoming a second logical payment.
      if (
        error instanceof AppError &&
        error.statusCode === 400 &&
        /not found|does not exist/i.test(message) &&
        dispatchedAt &&
        Date.now() - dispatchedAt.getTime() >= 2 * 60_000
      ) {
        const plan = await this.repository.findPlan(payment.plan);
        const saved = await this.repository.findReusableAuthorization(payment.owner);
        if (plan && saved) await this.chargeAttempt(plan, payment, saved);
        return;
      }
      // Not-found, timeout, and provider outages are all unresolved here. Keep the same
      // payment and reference visible for later reconciliation; never label it failed.
      logger.warn(
        { paymentId: payment._id.toString(), reference, error: message },
        "Recurring charge result remains unresolved; will verify again",
      );
    }
  }

  private async chargeAttempt(
    plan: InstanceType<typeof Plan>,
    payment: IPayment,
    saved: ICardAuthorization & { _id: Types.ObjectId },
  ): Promise<void> {
    const authorizationCode = this.decryptAuthorization(
      saved.authorizationCodeEncrypted,
    );
    let response: PaystackTransactionData & {
      paused?: boolean;
      authorization_url?: string;
    };
    try {
      response = await new PaystackService().chargeAuthorization({
        email: saved.email,
        amount: payment.amount,
        authorization_code: authorizationCode,
        currency: payment.currency,
        reference: payment.reference,
        metadata: {
          planId: plan._id.toString(),
          paymentId: payment._id.toString(),
          billingCycle: payment.billingCycle,
          purpose: payment.purpose,
        },
      });
    } catch (error) {
      const duplicateReference =
        error instanceof AppError &&
        /duplicate|already exists|reference.{0,30}(used|exists)|reference.{0,30}already/i.test(
          error.message,
        );

      if (duplicateReference) {
        // The existing reference may already identify a Paystack-side transaction; verify again.
        logger.warn(
          { paymentId: payment._id.toString(), reference: payment.reference },
          "Paystack rejected a repeated reference; leaving the attempt unresolved for verification",
        );

        return;
      }

      if (
        error instanceof PaystackApiError &&
        (["api_error", "validation_error"].includes(
          String(error.provider.type || "").toLowerCase(),
        ) ||
          [401, 403, 429].includes(error.provider.httpStatus || -1) ||
          (error.provider.httpStatus || 0) >= 500)
      ) {
        logger.error(
          {
            paymentId: payment._id.toString(),
            reference: payment.reference,
            providerErrorCode: error.provider.code,
            providerErrorType: error.provider.type,
          },
          "Paystack rejected the charge request before card processing; leaving it unresolved for operational review",
        );

        return;
      }

      if (error instanceof PaystackApiError) {
        // A definitive provider rejection is a failed attempt and enters the bounded retry policy.
        const providerFailure = error instanceof PaystackApiError
          ? error.provider
          : undefined;
        const failureData: PaystackTransactionData = {
          reference: payment.reference,
          amount: payment.amount,
          currency: payment.currency,
          status: "failed",
          gateway_response: providerFailure?.message || error.message,
          provider_error_code: providerFailure?.code,
          provider_error_type: providerFailure?.type,
          provider_error_meta: providerFailure?.meta,
          provider_error_http_status: providerFailure?.httpStatus,
        };
        await this.applyProviderTransaction(failureData);
        return;
      }
      // Timeout/network errors may have reached Paystack. Leave PROCESSING and reconcile by ref.
      logger.warn(
        { paymentId: payment._id.toString(), reference: payment.reference },
        "Paystack charge outcome is uncertain; preserving attempt for verification",
      );
      return;
    }

    if (response.reference && response.reference !== payment.reference) {
      logger.error(
        {
          paymentId: payment._id.toString(),
          expectedReference: payment.reference,
          providerReference: response.reference,
        },
        "Paystack returned a different reference; payment requires reconciliation",
      );
      return;
    }
    if (response.paused) {
      if (!response.authorization_url) {
        logger.error({ paymentId: payment._id.toString() }, "Paystack paused a recurring charge without an authorization URL");
        return;
      }
      await this.repository.markAttemptRequiresCustomerAction(payment, response.authorization_url);
      return;
    }
    const resultStatus = String(response.status || "").toLowerCase();
    if (
      ![
        "success",
        "failed",
        "reversed",
        "pending",
        "abandoned",
        "ongoing",
        "processing",
        "queued",
      ].includes(resultStatus)
    ) {
      // An unfamiliar or incomplete response is unresolved, never converted into a failure.
      await this.repository.setPaymentFields(payment._id, { $set: { "metadata.unrecognizedProviderResponse": true } });
      logger.error(
        {
          paymentId: payment._id.toString(),
          reference: payment.reference,
          providerStatus: response.status,
        },
        "Paystack returned an unresolved charge status",
      );
      return;
    }
    try {
      await this.applyProviderTransaction(response);
    } catch (error) {
      // A local verification/application error cannot prove the provider charge failed.
      logger.error(
        {
          paymentId: payment._id.toString(),
          reference: payment.reference,
          error: error instanceof Error ? error.message : String(error),
        },
        "Could not apply Paystack charge response; attempt remains unresolved",
      );
    }
  }

  private decryptAuthorization(encrypted: string): string {
    const key = env.PAYSTACK_AUTH_ENCRYPTION_KEY;
    if (!key || !/^[a-f0-9]{64}$/i.test(key))
      throw new Error("PAYSTACK_AUTH_ENCRYPTION_KEY must be a 32-byte hex key");
    const [ivHex, tagHex, dataHex] = encrypted.split(":");
    if (!ivHex || !tagHex || !dataHex)
      throw new Error("Saved card authorization is malformed");
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      Buffer.from(key, "hex"),
      Buffer.from(ivHex, "hex"),
    );
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    return Buffer.concat([
      decipher.update(Buffer.from(dataHex, "hex")),
      decipher.final(),
    ]).toString("utf8");
  }

  private authorizationExpired(
    expMonth: string,
    expYear: string,
    now: Date,
  ): boolean {
    const month = Number(expMonth);
    const year = Number(expYear.length === 2 ? `20${expYear}` : expYear);
    return (
      !Number.isInteger(month) ||
      month < 1 ||
      month > 12 ||
      !Number.isInteger(year) ||
      year < now.getUTCFullYear() ||
      (year === now.getUTCFullYear() && month < now.getUTCMonth() + 1)
    );
  }

  private async renewPlanClaim(
    planId: Types.ObjectId,
    ownerToken: string,
    fencingVersion: number,
  ): Promise<boolean> {
    const now = new Date();
    const result = await this.repository.renewPlanClaim(planId, ownerToken, fencingVersion, now, CLAIM_MS);
    return result.matchedCount === 1;
  }
}
