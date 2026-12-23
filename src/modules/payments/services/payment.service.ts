import mongoose, { Types } from "mongoose";
import { v4 as uuidv4 } from "uuid";
import { BadRequestError } from "../../../common/errors/BadRequestError";
import { ConflictError } from "../../../common/errors/ConflictError";
import { UnauthorizedError } from "../../../common/errors/UnauthorizedError";
import { ForbiddenError } from "../../../common/errors/ForbiddenError";
import { NotFoundError } from "../../../common/errors/NotFoundError";
import { PlanStatus } from "../../plans/models/plan.model";
import {
  Notification,
  NotificationEvent,
} from "../../notifications/models/notification.model";
import { NotificationService } from "../../notifications/services/notification.service";
import {
  PaymentPurpose,
  PaymentProvider,
  PaymentStatus,
  IPayment,
} from "../models/payment.model";
import { PaystackService, PaystackTransactionData } from "./paystack.service";
import { classifyPaymentFailure } from "./payment-failure.service";
import { PaymentRepository } from "../repositories/payment.repository";
import { BillingRepository } from "../repositories/billing.repository";
import { SubscriptionRepository } from "../../subscriptions/repositories/subscription.repository";
import { SubscriptionStatus } from "../../subscriptions/models/subscription.model";
import {
  PageOptions,
  pageResult,
  PaginatedResult,
} from "../../../common/utils/pagination";
import { env } from "@/config/application";
import {
  addOneMonthPreservingBillingDay,
  nextAnchoredBillingDate,
} from "../../plans/services/date.service";
import crypto from "crypto";
import { logger } from "../../../common/logger/logger";
import { IPaymentCheckoutLock } from "../models/payment-checkout-lock.model";
import { BillingService } from "./billing.service";

const MAX_NOTIFICATION_ATTEMPTS = 10;
const INITIAL_CHECKOUT_URL_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;
const COMPLETED_RECORD_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const CARD_AUTHORIZATION_CREDIT_MINOR = 5_000;

async function alertAdminsOfPostApprovalCharge(
  planId: Types.ObjectId,
  reference: string,
): Promise<void> {
  try {
    await new NotificationService().notifyAdmins({
      event: NotificationEvent.ADMIN_BILLING_CANCELLATION_ISSUE,
      dedupeKey: `post-approval-charge:${reference}`,
      title: "Charge received after service approval",
      message: `Paystack reported charge ${reference} for plan ${planId.toString()} after billing cancellation was requested. The payment was recorded and needs review.`,
    });
  } catch (error) {
    logger.error(
      { error, planId: planId.toString(), reference },
      "Could not create admin alert for a post-approval charge",
    );
  }
}

interface PaystackWebhookData {
  reference?: string;
  id?: string | number;
  gateway_response?: string;
  gateway_response_code?: string;
  response_code?: string;
  message?: string;
  amount?: number;
  currency?: string;
}

interface PaystackWebhookPayload {
  event: string;
  data?: PaystackWebhookData;
}

export class PaymentService {
  private repository = new PaymentRepository();

  // Generates a unique payment reference with a purpose-specific prefix.
  private reference(prefix: string): string {
    return `${prefix}_${uuidv4().replace(/-/g, "")}`;
  }

  async initializeInitialCheckout(
    planId: string,
    ownerId: string,
  ): Promise<{
    payment: IPayment;
    authorizationUrl: string;
    accessCode: string;
    reference: string;
    alreadyPaid?: boolean;
  }> {
    // Pre-validate that the plan exists and belongs to the requester BEFORE claiming the checkout lock.
    // This prevents Denial-of-Payment attacks where an attacker acquires locks on other users' plans.
    const plan = await this.repository.findPlanForOwner(planId, ownerId);
    if (!plan) throw new NotFoundError("Plan not found");

    // Serialize checkout creation per plan, so two Render instances cannot create parallel replacements.
    const lockKey = `initial:${planId}`;
    const lock = await this.acquireInitialCheckoutLock(lockKey);
    try {
      return await this.initializeInitialCheckoutWithLock(
        planId,
        ownerId,
        lock,
      );
    } finally {
      // Release only this exact owner/version; if the lease was taken over, this cannot release the new owner's lock.
      try {
        await this.repository.releaseInitialCheckoutLock(lock);
      } catch (error) {
        // The lease still expires automatically, so a release outage must not hide a successfully created checkout.
        logger.warn(
          { error, planId, fencingVersion: lock.fencingVersion },
          "Could not release initial checkout lock",
        );
      }
    }
  }

  async initializeCardAuthorizationUpdate(planId: string, ownerId: string) {
    const plan = await this.repository.findPlanForOwner(planId, ownerId);
    if (!plan) throw new NotFoundError("Plan not found");
    if (plan.currency !== "NGN") {
      throw new BadRequestError("Card update checkout is currently available for NGN plans only");
    }
    const lock = await this.acquireInitialCheckoutLock(`card-update:${plan._id}`);
    try {
    const existing = await this.repository.findLatestCardAuthorizationUpdate(plan._id, ownerId);
    const existingUrl = existing?.metadata?.authorizationUrl;
    const initializedAt = existing?.metadata?.checkoutInitializedAt;
    const initializedDate = initializedAt ? new Date(String(initializedAt)) : undefined;
    if (
      existing?.status === PaymentStatus.PENDING &&
      typeof existingUrl === "string" &&
      initializedDate &&
      !Number.isNaN(initializedDate.getTime()) &&
      Date.now() - initializedDate.getTime() < INITIAL_CHECKOUT_URL_MAX_AGE_MS
    ) {
      return {
        paymentId: existing._id,
        reference: existing.providerReference || existing.reference,
        authorizationUrl: existingUrl,
        accessCode: String(existing.metadata?.accessCode || ""),
        amount: existing.amount,
        currency: existing.currency,
        amountCreditedToPlan: existing.amount,
      };
    }
    if (existing?.status === PaymentStatus.PENDING) {
      await this.repository.updatePayment(existing._id, {
        $set: {
          status: PaymentStatus.FAILED,
          failureMessage: "Card authorization checkout expired",
          processedAt: new Date(),
        },
      });
    }
    const user = await this.repository.findUserEmail(ownerId);
    if (!user?.email) throw new NotFoundError("Account email not found");

    const payment = await this.repository.createPayment({
      owner: plan.owner,
      plan: plan._id,
      amount: CARD_AUTHORIZATION_CREDIT_MINOR,
      currency: "NGN",
      reference: this.reference("jh_card_update"),
      provider: PaymentProvider.PAYSTACK,
      purpose: PaymentPurpose.CARD_UPDATE,
      status: PaymentStatus.PENDING,
      metadata: { cardAuthorizationUpdate: true, creditedToPlan: true },
    });

    try {
      const initialized = await new PaystackService().initializeTransaction({
        email: user.email,
        amount: payment.amount,
        currency: payment.currency,
        reference: payment.reference,
        callback_url: env.PAYSTACK_CALLBACK_URL,
        channels: ["card"],
        metadata: {
          planId: plan._id.toString(),
          paymentId: payment._id.toString(),
          purpose: PaymentPurpose.CARD_UPDATE,
        },
      });
      await this.repository.updatePayment(payment._id, {
        $set: {
          providerReference: initialized.reference,
          "metadata.authorizationUrl": initialized.authorization_url,
          "metadata.accessCode": initialized.access_code,
          "metadata.checkoutInitializedAt": new Date(),
        },
      });
      return {
        paymentId: payment._id,
        reference: initialized.reference,
        authorizationUrl: initialized.authorization_url,
        accessCode: initialized.access_code,
        amount: payment.amount,
        currency: payment.currency,
        amountCreditedToPlan: payment.amount,
      };
    } catch (error) {
      await this.repository.updatePayment(payment._id, {
        $set: {
          status: PaymentStatus.FAILED,
          failureMessage: "Card authorization checkout could not be initialized",
          processedAt: new Date(),
        },
      });
      throw error;
    }
    } finally {
      try {
        await this.repository.releaseInitialCheckoutLock(lock);
      } catch (error) {
        logger.warn({ error, planId, fencingVersion: lock.fencingVersion }, "Could not release card update checkout lock");
      }
    }
  }

  private async acquireInitialCheckoutLock(
    key: string,
  ): Promise<IPaymentCheckoutLock> {
    const ownerToken = uuidv4();
    const deadline = Date.now() + 25_000;
    // Briefly wait for another request to finish; every attempt is an atomic database claim.
    while (Date.now() < deadline) {
      const lock = await this.repository.acquireInitialCheckoutLock(
        key,
        ownerToken,
        new Date(),
      );
      if (lock) return lock;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new ConflictError(
      "Another checkout is being initialized; please retry shortly",
    );
  }

  private async initializeInitialCheckoutWithLock(
    planId: string,
    ownerId: string,
    lock: IPaymentCheckoutLock,
  ): Promise<{
    payment: IPayment;
    authorizationUrl: string;
    accessCode: string;
    reference: string;
    alreadyPaid?: boolean;
  }> {
    // Only the plan owner can start checkout, and the plan must exist before we can create a payment.
    const plan = await this.repository.findPlanForOwner(planId, ownerId);
    if (!plan) throw new NotFoundError("Plan not found");

    const existingPayment = await this.repository.findLatestInitialPayment(
      plan._id,
      ownerId,
    );

    // Measure URL lifetime from Paystack initialization; older records without this timestamp are unsafe to reuse.
    const checkoutInitializedAt =
      existingPayment?.metadata?.checkoutInitializedAt;
    const checkoutInitializedAtDate = checkoutInitializedAt
      ? new Date(
          checkoutInitializedAt instanceof Date
            ? checkoutInitializedAt.getTime()
            : (checkoutInitializedAt as string | number),
        )
      : undefined;
    const existingCheckoutExpiredByAge =
      !!existingPayment &&
      (!checkoutInitializedAtDate ||
        Number.isNaN(checkoutInitializedAtDate.getTime()) ||
        Date.now() - checkoutInitializedAtDate.getTime() >=
          INITIAL_CHECKOUT_URL_MAX_AGE_MS);
    let replaceExpiredCheckout = false;

    // A previous successful payment means checkout is complete. Return the saved payment instead of charging again.
    if (
      plan.status === PlanStatus.ACTIVE ||
      existingPayment?.status === PaymentStatus.SUCCESSFUL
    ) {
      if (existingPayment) {
        return {
          payment: existingPayment,
          authorizationUrl: "",
          accessCode: "",
          reference: existingPayment.reference,
          alreadyPaid: true,
        };
      }
    }

    // Initial payment is a setup step, so active/cancelled/etc. plans cannot begin it again.
    if (plan.status !== PlanStatus.PENDING) {
      throw new BadRequestError(
        "Initial checkout is only available for pending plans",
      );
    }

    // Use the exact customer email attached to the saved card authorization.
    const user = await this.repository.findUserEmail(ownerId);
    if (!user?.email)
      throw new BadRequestError(
        "User email is required for payment initialization",
      );

    // Reconcile an existing local checkout with Paystack before reusing it; local state may be stale after a callback failure.
    if (existingPayment) {
      const refToCheck =
        existingPayment.providerReference || existingPayment.reference;
      if (refToCheck) {
        let providerData: PaystackTransactionData | undefined;
        try {
          providerData = await new PaystackService().verifyTransaction(
            refToCheck,
          );
        } catch {
          // Reuse a young checkout during an outage; replace an expired URL even when verification fails.
          if (existingCheckoutExpiredByAge) replaceExpiredCheckout = true;
        }

        if (providerData) {
          // Apply every recognized provider status, then make decisions from the persisted local state.
          const applied = await this.applyProviderTransaction(providerData);
          const providerStatus = String(providerData.status).toLowerCase();
          if (applied.status === PaymentStatus.SUCCESSFUL) {
            return {
              payment: applied,
              authorizationUrl: "",
              accessCode: "",
              reference: applied.reference,
              alreadyPaid: true,
            };
          }
          if (providerStatus === "failed" || providerStatus === "reversed") {
            // Definitive failures cannot reuse the old checkout, even if its URL is younger than two days.
            replaceExpiredCheckout = true;
          } else if (existingCheckoutExpiredByAge) {
            // Replace old URLs for pending, abandoned, and processing transactions regardless of verification outcome.
            replaceExpiredCheckout = true;
          } else {
            // Refresh the in-memory document from the committed status before considering its saved URL reusable.
            existingPayment.status = applied.status;
            existingPayment.failureMessage = applied.failureMessage;
            existingPayment.processedAt = applied.processedAt;
            existingPayment.metadata = applied.metadata;
          }
        }
      } else if (existingCheckoutExpiredByAge) {
        // Without a provider reference, an old checkout cannot be verified, so replace its expired URL.
        replaceExpiredCheckout = true;
      }

      // Reuse the saved authorization URL only while it is inside the two-day validity window.
      const savedAuthUrl = existingPayment.metadata?.authorizationUrl as
        | string
        | undefined;

      const savedAccessCode =
        (existingPayment.metadata?.accessCode as string | undefined) || "";

      if (
        !replaceExpiredCheckout &&
        existingPayment.status !== PaymentStatus.FAILED &&
        savedAuthUrl
      ) {
        return {
          payment: existingPayment,
          authorizationUrl: savedAuthUrl,
          accessCode: savedAccessCode,
          reference:
            existingPayment.providerReference || existingPayment.reference,
          alreadyPaid: false,
        };
      }
    }

    // Reuse a pending record only when its checkout is still reusable; otherwise create a fresh payment record.
    const newOwnerId = new Types.ObjectId(ownerId);
    const replacingPayment = replaceExpiredCheckout
      ? existingPayment
      : undefined;
    let payment =
      existingPayment &&
      existingPayment.status === PaymentStatus.PENDING &&
      !replaceExpiredCheckout
        ? existingPayment
        : await this.repository.createInitialPaymentWithLock(lock, {
            owner: newOwnerId,
            plan: plan._id,
            amount: plan.amount,
            currency: plan.currency,
            reference: this.reference("jh_init"),
            providerReference: undefined,
            provider: PaymentProvider.PAYSTACK,
            purpose: PaymentPurpose.INITIAL,
            status: PaymentStatus.PENDING,
            metadata: replacingPayment
              ? { replacesPaymentId: replacingPayment._id.toString() }
              : undefined,
          });

    // Send IDs in Paystack metadata so callbacks can be matched to the exact local plan and payment.
    // Renew first because Paystack's request timeout is bounded and must fit inside this lock lease.
    if (!(await this.repository.renewInitialCheckoutLock(lock))) {
      throw new ConflictError(
        "Checkout initialization lock expired; please retry",
      );
    }
    const initialized = await new PaystackService().initializeTransaction({
      email: user.email,
      amount: payment.amount,
      currency: payment.currency,
      reference: payment.reference,
      callback_url: env.PAYSTACK_CALLBACK_URL,
      // Omitting Paystack's plan code makes this a one-time charge. Our Mongo-backed scheduler
      // will charge each target's saved card authorization independently after confirmation.
      channels: ["card"],
      metadata: {
        planId: plan._id.toString(),
        paymentId: payment._id.toString(),
        purpose: payment.purpose,
      },
    });

    // Save Paystack's reference and checkout details locally before returning the checkout link to the caller.
    const metadata = {
      ...(payment.metadata || {}),
      planId: plan._id.toString(),
      paymentId: payment._id.toString(),
      purpose: payment.purpose,
      authorizationUrl: initialized.authorization_url,
      accessCode: initialized.access_code,
      checkoutInitializedAt: new Date(),
    };

    // Commit Paystack's response and retire the old record under the same fencing check.
    const saved = await this.repository.saveInitializedInitialCheckout(
      lock,
      payment._id,
      initialized.reference,
      metadata,
      replacingPayment?._id,
    );
    payment.providerReference = initialized.reference;
    payment.status = saved.replacedPaymentSucceeded
      ? PaymentStatus.FAILED
      : PaymentStatus.PENDING;
    payment.metadata = metadata;
    if (saved.replacedPaymentSucceeded && saved.replacedPayment) {
      // A delayed success may have landed while Paystack initialized the replacement; never hand out the new URL then.
      return {
        payment: saved.replacedPayment,
        authorizationUrl: "",
        accessCode: "",
        reference: saved.replacedPayment.reference,
        alreadyPaid: true,
      };
    }

    return {
      payment,
      authorizationUrl: initialized.authorization_url,
      accessCode: initialized.access_code,
      reference: initialized.reference,
      alreadyPaid: false,
    };
  }

  // Fetches the transaction status from Paystack before applying its result locally.
  async verifyAndApply(
    reference: string,
    expectedOwnerId?: string,
    isAdmin?: boolean,
  ): Promise<IPayment> {
    if (expectedOwnerId && !isAdmin) {
      const existing = await this.repository.findByProviderReference(reference);
      if (existing && existing.owner.toString() !== expectedOwnerId) {
        throw new ForbiddenError(
          "You do not have permission to verify this payment",
        );
      }
    }
    const providerData = await new PaystackService().verifyTransaction(
      reference,
    );
    return this.applyProviderTransaction(
      providerData,
      expectedOwnerId,
      isAdmin,
    );
  }

  async applyProviderTransaction(
    providerData: PaystackTransactionData,
    expectedOwnerId?: string,
    isAdmin?: boolean,
  ): Promise<IPayment> {
    // Validate the provider response before using any value to locate or mutate a local payment.
    if (
      typeof providerData.reference !== "string" ||
      !providerData.reference.trim()
    )
      throw new BadRequestError("Provider reference is missing or invalid");

    if (
      typeof providerData.amount !== "number" ||
      !Number.isSafeInteger(providerData.amount) ||
      providerData.amount <= 0 ||
      typeof providerData.currency !== "string" ||
      !/^[A-Z]{3}$/.test(providerData.currency)
    )
      throw new BadRequestError("Provider amount or currency is invalid");

    const payment = await this.repository.findByProviderReference(
      providerData.reference,
    );

    if (!payment) throw new NotFoundError("Payment not found");

    if (
      expectedOwnerId &&
      !isAdmin &&
      payment.owner.toString() !== expectedOwnerId
    ) {
      throw new ForbiddenError(
        "You do not have permission to verify this payment",
      );
    }

    // Validate the full charge identity before persisting any returned authorization data.
    if (
      providerData.amount !== payment.amount ||
      providerData.currency !== payment.currency
    ) {
      throw new BadRequestError("Payment verification mismatch");
    }

    // Validate status and payment identity before persisting any authorization data.
    if (typeof providerData.status !== "string" || !providerData.status.trim())
      throw new BadRequestError("Provider transaction status is missing");
    const status = providerData.status.toLowerCase();
    const successful = status === "success";
    const definitiveFailure = status === "failed" || status === "reversed";
    const nonFinal = ["pending", "abandoned", "ongoing", "processing", "queued"].includes(status);
    if (!successful && !definitiveFailure && !nonFinal)
      throw new BadRequestError(`Unsupported Paystack transaction status: ${providerData.status}`);

    const failure = successful ? undefined : classifyPaymentFailure(providerData);

    let reusableAuthorizationSaved = false;

    // Save a reusable card only after Paystack confirms a successful matching card transaction.
    // Encryption is authenticated (AES-GCM); exact checkout email is retained because Paystack binds it to AUTH.
    if (
      successful &&
      providerData.authorization?.authorization_code
    ) {
      const auth = providerData.authorization;
      const key = env.PAYSTACK_AUTH_ENCRYPTION_KEY;

      if (!key || !/^[a-f0-9]{64}$/i.test(key)) {
        logger.error(
          { paymentId: payment._id.toString() },
          "Reusable authorization received but PAYSTACK_AUTH_ENCRYPTION_KEY is missing or invalid",
        );
      } else if (
        auth.reusable === true &&
        auth.channel?.toLowerCase() === "card"
      ) {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv(
          "aes-256-gcm",
          Buffer.from(key, "hex"),
          iv,
        );

        const authorization_code = auth.authorization_code ;
        if (!authorization_code) {
          logger.error("authorization code is missing");
        } else {
          const ciphertext = Buffer.concat([
            cipher.update(authorization_code, "utf8"),
            cipher.final(),
          ]);

          const encrypted = [
            iv.toString("hex"),
            cipher.getAuthTag().toString("hex"),
            ciphertext.toString("hex"),
          ].join(":");

          const email = providerData.customer?.email;

          if (email)
            await this.repository.saveReusableCardAuthorization({
              owner: payment.owner,
              email,
              customerCode: providerData.customer?.customer_code,
              authorizationCodeEncrypted: encrypted,
              reusable: true,
              channel: "card",
              signature: auth.signature,
              cardType: auth.card_type,
              last4: auth.last4,
              expMonth: auth.exp_month,
              expYear: auth.exp_year,
              providerDetails: Object.fromEntries(
                Object.entries(auth).filter(([key]) => key !== "authorization_code"),
              ),
              active: true,
            });
          if (email) reusableAuthorizationSaved = true;
        }
      }
    }

    // Successful payments are immutable here: a later reversal suspends coverage and updates plan and payment status
    if (payment.status === PaymentStatus.SUCCESSFUL) {
      if (status === "reversed") {

        const session = await mongoose.startSession();
        let contributionAdjustmentApplied = false;
        let reconciliationRequired = false;

        try {
          await session.withTransaction(async () => {
            contributionAdjustmentApplied = false;
            reconciliationRequired = false;
            const current = await this.repository.findCurrentPayment(
              payment._id,
              session,
            );

            if (!current || current.status !== PaymentStatus.SUCCESSFUL) return;

            const plan = await this.repository.findPlanById(
              current.plan,
              session,
            );
            if (plan && plan.totalContributedAmount >= current.amount) {
              const adjusted = await this.repository.applyProviderReversalToPlan(
                current.plan,
                current.amount,
                session,
              );
              contributionAdjustmentApplied = adjusted.modifiedCount === 1;
            }

            if (plan && !contributionAdjustmentApplied) {
              await this.repository.markPlanUnderReview(current.plan, session);
            }

            reconciliationRequired = !contributionAdjustmentApplied;
            await this.repository.markPaymentReversed(current._id, {
                  status: PaymentStatus.FAILED,
                  failureMessage:
                    providerData.gateway_response ||
                    "Payment was reversed by provider",
                  "metadata.providerReversal": {
                    detectedAt: new Date(),
                    status,
                    gatewayResponse: providerData.gateway_response,
                    contributionAdjustmentApplied,
                    ...(reconciliationRequired
                      ? { reconciliationRequired: true }
                      : {}),
                  },
                  ...(reconciliationRequired
                    ? {
                        "metadata.manualReconciliationRequired": true,
                        "metadata.reconciliationReason":
                          "reversal_contribution_adjustment_failed",
                      }
                    : {}),
                }, session);
          });
        } finally {
          await session.endSession();
        }

        if (reconciliationRequired) {
          logger.error(
            {
              paymentId: payment._id.toString(),
              reference: providerData.reference,
              amount: payment.amount,
            },
            "Paystack reversal was recorded but the plan contribution could not be safely deducted; manual reconciliation is required",
          );
        } else if (contributionAdjustmentApplied) {
          logger.error(
            {
              paymentId: payment._id.toString(),
              reference: providerData.reference,
              amount: payment.amount,
            },
            "Paystack reversal was recorded and the plan contribution was deducted",
          );
        }
      }
      return (await this.repository.findById(payment._id)) || payment;
    }
    if (nonFinal) {
      // Pending-like statuses update provider details without applying plan contributions or emitting final notifications.
      const nextStatus =
        status === "pending" || status === "abandoned"
          ? PaymentStatus.PENDING
          : PaymentStatus.PROCESSING;
      const changed = await this.repository.updateNonFinalProviderStatus(
        payment._id,
        nextStatus,
        {
          providerTransactionId: providerData.id?.toString(),
          metadata: {
            ...(payment.metadata || {}),
            providerStatus: providerData.status,
          },
        },
        status === "abandoned" && payment.purpose === PaymentPurpose.INITIAL,
      );
      return (
        changed || (await this.repository.findById(payment._id)) || payment
      );
    }
    const subscriptions = new SubscriptionRepository();
    const session = await mongoose.startSession();
    let reconciliationRequired = false;

    // Final payment state, plan totals/dates, subscription state, and notification intent must commit together.
    try {
      await session.withTransaction(async () => {
        // Reset this flag because MongoDB may retry the transaction callback after a write conflict.
        reconciliationRequired = false;
        // Re-read inside the transaction because a webhook and frontend verification may race on this same payment.
        const current = await this.repository.findCurrentPayment(
          payment._id,
          session,
        );
        if (!current || current.status === PaymentStatus.SUCCESSFUL) return;
        const nextStatus = successful
          ? PaymentStatus.SUCCESSFUL
          : PaymentStatus.FAILED;
        // Prefer Paystack's payment timestamp; use server time only when the provider omitted an invalid date.
        const providerDateRaw = providerData.paid_at || providerData.created_at;
        const providerDate = providerDateRaw
          ? new Date(providerDateRaw)
          : undefined;
        const paymentDate =
          providerDate && !Number.isNaN(providerDate.getTime())
            ? providerDate
            : new Date();
        const updated = await this.repository.claimPaymentTransition(
          payment._id,
          nextStatus,
          {
            providerTransactionId: providerData.id?.toString(),
            failureCode: successful
              ? undefined
              : failure?.providerCode || failure?.category,
            failureMessage: successful
              ? undefined
              : providerData.gateway_response ||
                `Paystack transaction ${status}`,
            processedAt: paymentDate,
            metadata: {
              ...(current.metadata || {}),
              providerStatus: providerData.status,
              ...(failure
                ? {
                    failureCategory: failure.category,
                    providerGatewayResponseCode:
                      providerData.gateway_response_code,
                    providerProcessorResponseCode: providerData.response_code,
                    providerErrorCode: providerData.provider_error_code,
                    providerErrorType: providerData.provider_error_type,
                    providerErrorMeta: providerData.provider_error_meta,
                    providerErrorHttpStatus:
                      providerData.provider_error_http_status,
                    retryAfterMs: failure.retryAfterMs,
                  }
                : {}),
            },
          },
          session,
        );
        if (!updated) return;

        if (successful) {
          // Only one initial payment can claim the plan's first contribution, even if two references succeed.
          const plan = await this.repository.findPlanById(
            current.plan,
            session,
          );
          if (!plan) throw new NotFoundError("Plan not found");

          // The local schedule is authoritative. For recurring attempts, advance from the due date
          // that was charged, never from webhook arrival time or provider schedule fields.
          const nextPaymentDate =
            updated.purpose === PaymentPurpose.RECURRING
              ? nextAnchoredBillingDate(
                  plan.billingAnchorDate ||
                    plan.nextPaymentDate ||
                    plan.startDate,
                  plan.nextPaymentDate || plan.startDate,
                )
              : updated.purpose === PaymentPurpose.INITIAL
                ? addOneMonthPreservingBillingDay(paymentDate)
                : undefined;

          let shouldActivateSubscription =
            updated.purpose === PaymentPurpose.RECURRING;
          if (updated.purpose === PaymentPurpose.INITIAL) {
            // Detect older successful records too, because pre-migration plans have no initialPaymentId yet.
            const otherSuccess =
              await this.repository.findOtherSuccessfulInitialPayment(
                plan._id,
                updated._id,
                session,
              );
            const alreadyClaimedBy = plan.initialPaymentId;
            const initialSlotAlreadyTaken =
              !!otherSuccess ||
              (!!alreadyClaimedBy && !alreadyClaimedBy.equals(updated._id));

            if (initialSlotAlreadyTaken) {
              reconciliationRequired = true;
              // Preserve the real successful charge, but don't count or activate a second initial contribution.
              const winningPaymentId = otherSuccess?._id || alreadyClaimedBy;
              await this.repository.updatePayment(
                updated._id,
                {
                  $set: {
                    "metadata.manualReconciliationRequired": true,
                    "metadata.reconciliationReason":
                      "multiple_successful_initial_payments",
                    ...(winningPaymentId
                      ? { "metadata.winningInitialPaymentId": winningPaymentId }
                      : {}),
                  },
                },
                session,
              );
              logger.error(
                {
                  paymentId: updated._id.toString(),
                  planId: plan._id.toString(),
                  winningPaymentId: winningPaymentId?.toString(),
                },
                "Multiple initial Paystack payments succeeded; the extra charge requires reconciliation",
              );
            } else {
              // This conditional plan update is the database-level exactly-once gate for the first contribution.
              const claim = await this.repository.claimInitialPlanPayment(
                plan._id,
                updated._id,
                updated.amount,
                nextPaymentDate,
                paymentDate,
                session,
              );
              if (claim.modifiedCount === 1) {
                shouldActivateSubscription = true;
                const replacementId = current.metadata?.replacedByPaymentId;
                if (
                  replacementId &&
                  Types.ObjectId.isValid(String(replacementId))
                ) {
                  // If this older checkout wins late, prevent its unpaid replacement from remaining payable locally.
                  await this.repository.supersedePendingReplacement(
                    new Types.ObjectId(String(replacementId)),
                    updated._id,
                    session,
                  );
                }
              } else {
                reconciliationRequired = true;
                // Another transaction may have claimed the plan between our read and conditional update.
                const latestPlan = await this.repository.findPlanById(
                  plan._id,
                  session,
                );
                const winningPaymentId = latestPlan?.initialPaymentId;
                await this.repository.updatePayment(
                  updated._id,
                  {
                    $set: {
                      "metadata.manualReconciliationRequired": true,
                      "metadata.reconciliationReason":
                        "initial_payment_claim_lost",
                      ...(winningPaymentId
                        ? {
                            "metadata.winningInitialPaymentId":
                              winningPaymentId,
                          }
                        : {}),
                    },
                  },
                  session,
                );
                logger.error(
                  {
                    paymentId: updated._id.toString(),
                    planId: plan._id.toString(),
                    winningPaymentId: winningPaymentId?.toString(),
                  },
                  "Initial payment succeeded but could not claim the plan contribution; reconciliation is required",
                );
              }
            }
          } else if (updated.purpose === PaymentPurpose.RECURRING) {
            // Recurring payments continue to add a contribution after the initial payment established the plan.
            await this.repository.updatePlanAfterPayment(
              plan._id,
              updated.amount,
              nextPaymentDate,
              paymentDate,
              session,
            );
          } else if (updated.purpose === PaymentPurpose.CARD_UPDATE) {
            await this.repository.creditCardAuthorizationContribution(
              plan._id,
              updated.amount,
              paymentDate,
              session,
            );

            if (reusableAuthorizationSaved) {
              await this.repository.clearPlanRequiresCustomerAction(
                plan._id,
                session,
              );
            }

            if (!reusableAuthorizationSaved) {
              reconciliationRequired = true;
              await this.repository.updatePayment(
                updated._id,
                {
                  $set: {
                    "metadata.manualReconciliationRequired": true,
                    "metadata.reconciliationReason":
                      "card_update_authorization_not_reusable",
                  },
                },
                session,
              );
            }
          }

          if (shouldActivateSubscription) {
            const sub = await subscriptions.findByPlan(updated.plan, session);
            // Keep the subscription schedule aligned with the confirmed payment and plan schedule.
            if (sub) {
              if (sub.status === SubscriptionStatus.PENDING) {
                sub.status = SubscriptionStatus.ACTIVE;
              }
              sub.lastPaymentAt = paymentDate;
              sub.nextPaymentDate = nextPaymentDate;
              await sub.save({ session });
            }
          }
        } else if (
          updated.purpose === PaymentPurpose.RECURRING &&
          failure?.requiresCardUpdate
        ) {
          await this.repository.deactivateCardAuthorization(
            updated.owner,
            session,
          );

          await this.repository.markPlanRequiresCustomerAction(
            updated.plan,
            session,
          );
        }
        // Store a durable notification instruction in the same transaction, so a committed payment cannot lose its notice.
        const event =
          updated.purpose === PaymentPurpose.INITIAL
            ? successful
              ? NotificationEvent.INITIAL_PAYMENT_SUCCESS
              : NotificationEvent.INITIAL_PAYMENT_FAILURE
            : successful
              ? NotificationEvent.RECURRING_PAYMENT_SUCCESS
              : NotificationEvent.RECURRING_PAYMENT_FAILURE;
        const amount = new Intl.NumberFormat("en-NG", {
          style: "currency",
          currency: updated.currency,
        }).format(updated.amount / 100);
        const notificationTitle = reconciliationRequired
          ? "Payment received; reconciliation required"
          : successful
            ? updated.purpose === PaymentPurpose.INITIAL
              ? "Initial contribution confirmed"
              : updated.purpose === PaymentPurpose.CARD_UPDATE
                ? "Card updated and contribution credited"
                : "Plan contribution received"
            : updated.purpose === PaymentPurpose.INITIAL
              ? "Initial contribution needs attention"
              : updated.purpose === PaymentPurpose.CARD_UPDATE
                ? "Card update could not be completed"
              : failure?.requiresCardUpdate
                ? "Update your payment method"
                : "Scheduled contribution could not be collected";
        const notificationMessage = reconciliationRequired
          ? updated.purpose === PaymentPurpose.CARD_UPDATE
            ? `${amount} was credited to your plan, but Paystack did not return a reusable card authorization. Automatic collection remains paused; please update your payment method or contact support.`
            : `${amount} was received, but another initial payment already claimed this plan. The extra charge is being reviewed; your total contribution was not increased twice.`
          : successful
            ? updated.purpose === PaymentPurpose.CARD_UPDATE
              ? `${amount} was credited to your plan and your reusable card was updated.`
              : `${amount} was confirmed for your plan. Your contribution history has been updated.`
            : failure
              ? `${amount} could not be collected. ${failure.customerMessage}${
                  updated.purpose === PaymentPurpose.RECURRING &&
                  !failure.requiresCardUpdate
                    ? failure.retryAfterMs
                      ? " We will retry this scheduled payment after 24 hours."
                      : " We will retry this scheduled payment automatically."
                    : ""
                }`
              : `We could not confirm ${amount} for your plan. Please review the payment status or contact support if you need help.`;
        await this.repository.enqueuePaymentNotification({
              dedupeKey: `${updated._id}:${event}`,
              userId: updated.owner,
              event,
              title: notificationTitle,
              message: notificationMessage,
              status: "Pending",
              attempts: 0,
              emailStatus: "Pending",
              inAppStatus: "Pending",
            }, session);
      });
    } finally {
      // Release the session whether the transaction succeeds or fails.
      await session.endSession();
    }

    const updated = await this.repository.findById(payment._id);
    if (!updated) throw new NotFoundError("Payment not found");

    return updated;
  }

  // Validates and processes a Paystack webhook, recording its outcome for retry and deduplication.
  async processWebhook(
    payload: PaystackWebhookPayload,
    rawBody: Buffer | undefined,
    signature: string | string[] | undefined,
    timestampedSignature?: string | string[] | undefined,
  ): Promise<{ status: string }> {
    const paystack = new PaystackService();
    // Reject untrusted requests before saving anything for asynchronous processing.
    if (!paystack.verifySignature(rawBody, signature, timestampedSignature)) {
      throw new UnauthorizedError("Invalid Paystack signature");
    }
    if (
      !payload ||
      typeof payload.event !== "string" ||
      !payload.event.trim() ||
      (payload.data !== undefined &&
        (!payload.data || typeof payload.data !== "object"))
    ) {
      throw new BadRequestError("Invalid Paystack webhook payload");
    }
    if (Array.isArray(payload.data)) {
      throw new BadRequestError("Invalid Paystack webhook payload");
    }

    // Build a stable deduplication key from charge identifiers; hash the raw body as a fallback.
    const data: PaystackWebhookData = payload.data || {};
    const reference =
      typeof data.reference === "string" ? data.reference : undefined;
    const stableId =
      reference || (data.id !== undefined ? String(data.id) : undefined);

    const eventKey = `${payload.event}:${
      stableId || crypto.createHash("sha256").update(rawBody!).digest("hex")
    }`;

    // Store only fields needed by charge handlers, then acknowledge quickly.
    const safePayload = this.sanitizeWebhookPayload(payload);

    await this.repository.createPaystackEvent(
      eventKey,
      payload.event,
      reference,
      safePayload,
    );

    return { status: "accepted" };
  }

  private sanitizeWebhookPayload(
    payload: PaystackWebhookPayload,
  ): Record<string, unknown> {
    // Store only the transaction identifiers and values used by local charge handlers.
    const data: PaystackWebhookData = payload.data || {};

    return {
      event: payload.event,
      data: {
        reference: data.reference,
        id: data.id,
        gateway_response: data.gateway_response,
        gateway_response_code: data.gateway_response_code,
        response_code: data.response_code,
        message: data.message,
        amount: data.amount,
        currency: data.currency,
      },
    };
  }

  async processNextWebhookEvent(): Promise<boolean> {
    // Atomically claim one eligible event with a lease so competing app instances cannot process it simultaneously.
    const now = new Date();
    const lockToken = uuidv4();
    const event = await this.repository.claimPaystackEvent(
      now,
      new Date(now.getTime() + 120_000),
      lockToken,
    );
    if (!event) return false;
    logger.info(
      {
        eventKey: event.eventKey,
        event: event.event,
        reference: event.reference,
        attempt: event.attempts,
      },
      "WEBHOOK_WORKER: Claimed event from queue for processing",
    );
    // A malformed stored row cannot be replayed safely; mark it for operator reconciliation instead of retrying forever.
    if (!event.payload || typeof event.payload.event !== "string") {
      await this.repository.finishPaystackEvent(
        event._id,
        lockToken,
        "Exhausted",
        "Stored webhook has no replayable payload; manual reconciliation is required",
      );
      logger.error(
        { eventKey: event.eventKey },
        "Paystack webhook record cannot be replayed and requires reconciliation",
      );
      return true;
    }
    try {
      // Event handlers throw on retryable/unmatched cases; only a completed handler gets a terminal success state.
      const result = await this.processVerifiedWebhook(
        event.payload as unknown as PaystackWebhookPayload,
      );
      await this.repository.finishPaystackEvent(
        event._id,
        lockToken,
        result === "Ignored" ? "Ignored" : "Processed",
      );
      logger.info(
        {
          eventKey: event.eventKey,
          event: event.event,
          reference: event.reference,
          outcome: result,
        },
        "WEBHOOK_WORKER: Finished processing event successfully",
      );
    } catch (error: unknown) {
      // Back off repeated failures and stop after 20 claims, leaving an exhausted row visible for reconciliation.
      const message = error instanceof Error ? error.message : String(error);
      const exhausted = event.attempts >= 20;
      const delayMs = Math.min(
        60_000 * 2 ** Math.min(event.attempts - 1, 6),
        3_600_000,
      );
      if (exhausted)
        logger.error(
          {
            eventKey: event.eventKey,
            attempts: event.attempts,
            error: message,
          },
          "Paystack webhook exhausted retries and requires reconciliation",
        );
      await this.repository.finishPaystackEvent(
        event._id,
        lockToken,
        exhausted ? "Exhausted" : "Failed",
        message,
        exhausted ? undefined : new Date(Date.now() + delayMs),
      );
    }
    return true;
  }

  async processNextPaymentNotification(): Promise<boolean> {
    // Claim one ready or lease-expired notification. The atomic update increments attempts and prevents duplicate workers.
    const now = new Date();
    const lockToken = uuidv4();
    const item = await this.repository.claimPaymentNotification(
      now,
      lockToken,
      MAX_NOTIFICATION_ATTEMPTS,
      120_000,
    );
    if (!item) return false;
    // The retry limit is a safety cap; exhausted rows remain available for investigation.
    if (item.attempts > MAX_NOTIFICATION_ATTEMPTS) {
      await this.repository.updatePaymentNotification(item._id, lockToken, {
          $set: { status: "Exhausted" },
          $unset: { lockToken: 1, leaseExpiresAt: 1, nextAttemptAt: 1 },
        });
      logger.error(
        { outboxId: item._id.toString(), attempts: item.attempts },
        "Payment notification exceeded its retry limit and requires review",
      );
      return true;
    }
    try {
      // Track email and in-app delivery separately so a retry only repeats the channel that still needs work.
      const notifications = new NotificationService();
      const content = {
        userId: item.userId.toString(),
        event: item.event,
        dedupeKey: item.dedupeKey,
        title: item.title,
        message: item.message,
        actionUrl: item.actionUrl,
        actionLabel: item.actionUrl ? "Authorize payment" : undefined,
      };
      let emailStatus = item.emailStatus;
      // Email providers may fail or be disabled; persist the channel result before attempting in-app delivery.
      if (emailStatus === "Pending" || emailStatus === "Failed") {
        const result =
          await notifications.sendEmailNotificationWithResult(content);
        emailStatus =
          result === "sent"
            ? "Sent"
            : result === "skipped"
              ? "Skipped"
              : "Failed";
        await this.repository.updatePaymentNotification(item._id, lockToken, { $set: { emailStatus } });
      }
      // The notification service uses the dedupe key to make in-app creation safe to retry.
      if (item.inAppStatus !== "Sent") {
        await notifications.createInAppNotification(content);
        await this.repository.updatePaymentNotification(item._id, lockToken, { $set: { inAppStatus: "Sent" } });
      }
      if (emailStatus === "Failed")
        throw new Error("Payment notification email delivery failed");
      // Retain successful outbox rows temporarily for diagnostics, then let the TTL index clean them up.
      await this.repository.updatePaymentNotification(item._id, lockToken, {
          $set: {
            status: "Sent",
            expiresAt: new Date(Date.now() + COMPLETED_RECORD_RETENTION_MS),
          },
          $unset: { lockToken: 1, leaseExpiresAt: 1, nextAttemptAt: 1 },
        });
    } catch (error) {
      // Retry with capped exponential backoff; after the maximum attempts, require manual review instead.
      const delay = Math.min(
        60_000 * 2 ** Math.min(item.attempts - 1, 6),
        3_600_000,
      );
      await this.repository.updatePaymentNotification(item._id, lockToken, {
          $set: {
            status:
              item.attempts >= MAX_NOTIFICATION_ATTEMPTS
                ? "Exhausted"
                : "Failed",
            ...(item.attempts < MAX_NOTIFICATION_ATTEMPTS
              ? { nextAttemptAt: new Date(Date.now() + delay) }
              : {}),
          },
          $unset: {
            lockToken: 1,
            leaseExpiresAt: 1,
            ...(item.attempts >= MAX_NOTIFICATION_ATTEMPTS
              ? { nextAttemptAt: 1 }
              : {}),
          },
        });
      logger.error(
        { error, outboxId: item._id.toString() },
        item.attempts >= MAX_NOTIFICATION_ATTEMPTS
          ? "Payment notification exhausted retries and requires review"
          : "Payment notification delivery failed",
      );
    }
    return true;
  }

  private async processVerifiedWebhook(
    payload: PaystackWebhookPayload,
  ): Promise<"Processed" | "Ignored"> {
    // This method runs only after signature verification and durable event claiming have happened.
    const webhookData: PaystackWebhookData = payload.data || {};
    const reference = webhookData.reference;
    const event = {
      status: "Processing" as "Processing" | "Processed" | "Ignored",
    };

    try {
      if (payload.event === "charge.success") {
        logger.info(
          { event: payload.event, reference, amount: webhookData.amount },
          "WEBHOOK_HANDLER: Handling charge.success",
        );

        if (!reference) {
          throw new BadRequestError(
            "Paystack successful charge is missing its reference",
          );
        }

        await this.applyChargeSuccess(webhookData);

        event.status = "Processed";
      } else if (payload.event === "charge.failed") {
        // Verify failures by their local reference and route them through the same transition/outbox path.
        if (!reference) {
          throw new BadRequestError(
            "Failed Paystack charge is missing its reference",
          );
        }

        await this.verifyAndApply(reference);

        event.status = "Processed";
      } else {
        // Unsupported events are intentionally ignored and acknowledged so Paystack will not retry them.
        event.status = "Ignored";
      }

      return event.status;
    } catch (error: unknown) {
      // Bubble failures to the queue processor, which records retry timing and eventual exhaustion.
      throw error;
    }
  }

  private async applyChargeSuccess(data: PaystackWebhookData): Promise<void> {
    const reference = String(data.reference || "");

    if (!reference) {
      throw new BadRequestError("Provider reference is missing");
    }

    const payment = await this.repository.findByProviderReference(reference);

    if (!payment) {
      throw new BadRequestError(
        "Successful charge has no matching local payment; reconciliation is required",
      );
    }

    await this.verifyAndApply(reference);
  }

  async listForOwner(
    ownerId: string,
    options: PageOptions,
    filters: {
      status?: PaymentStatus;
      purpose?: PaymentPurpose;
      planId?: string;
      from?: Date;
      to?: Date;
    },
  ): Promise<PaginatedResult<IPayment>> {
    // Apply the repository's ownership and filter rules, then wrap results in the shared pagination response shape.
    const [items, total] = await this.repository.listForOwner(
      ownerId,
      options,
      filters,
    );
    return pageResult(items, total, options);
  }

  async listAll(
    options: PageOptions,
    filters: {
      status?: PaymentStatus;
      purpose?: PaymentPurpose;
      from?: Date;
      to?: Date;
      search?: string;
    },
  ) {
    // Admin listing includes aggregate totals alongside the paginated payment rows.
    const result = await this.repository.listAll(options, filters);
    return {
      ...pageResult(result.items as IPayment[], result.total, options),
      summary: result.summary,
    };
  }

  async getForOwner(paymentId: string, ownerId: string): Promise<IPayment> {
    // Scope lookup to the owner so one customer's payment ID cannot expose another customer's record.
    const payment = await this.repository.findForOwner(paymentId, ownerId);
    if (!payment) throw new NotFoundError("Payment not found");
    return payment;
  }

  async getOperationalStatus() {
    const [webhook, billing] = await Promise.all([
      this.repository.getWebhookAndOutboxStatus(),
      new BillingRepository().listOperationalStatus(new Date()),
    ]);
    return { ...webhook, billing };
  }
}

const PAYMENT_WORKER_LEASE_NAME = "paystack-webhook-and-notification-worker";
// Lease is longer than normal work batches, and is refreshed after each job to recover if a process dies.
const PAYMENT_WORKER_LEASE_MS = 90_000;

async function acquirePaymentWorkerLease(ownerToken: string): Promise<boolean> {
  // Take over only when the lease expired or this process already owns it.
  const now = new Date();
  return new PaymentRepository().claimPaymentWorkerLease(
    PAYMENT_WORKER_LEASE_NAME,
    ownerToken,
    now,
    PAYMENT_WORKER_LEASE_MS,
  );
}

async function renewPaymentWorkerLease(ownerToken: string): Promise<boolean> {
  return new PaymentRepository().renewPaymentWorkerLease(
    PAYMENT_WORKER_LEASE_NAME,
    ownerToken,
    new Date(Date.now() + PAYMENT_WORKER_LEASE_MS),
  );
}

export function startPaystackWebhookWorker(): void {
  // The local flag prevents overlapping polls within this process; the Mongo lease coordinates across processes.
  let running = false;
  const ownerToken = uuidv4();
  const service = new PaymentService();
  const billing = new BillingService((data) =>
    service.applyProviderTransaction(data),
  );
  const poll = async () => {
    if (running) return;
    running = true;
    try {
      // Only the lease holder drains queues, in bounded batches, so polling does not monopolize the database.
      if (!(await acquirePaymentWorkerLease(ownerToken))) return;
      logger.info(
        { ownerToken },
        "WEBHOOK_POLL: Lease acquired, checking queue for pending events",
      );
      // Handle webhook events first so payment state changes and their outbox instructions are produced promptly.
      for (let count = 0; count < 25; count += 1) {
        if (!(await service.processNextWebhookEvent())) break;
        if (!(await renewPaymentWorkerLease(ownerToken))) return;
      }
      // Then send pending customer notifications created by the payment transactions.
      for (let count = 0; count < 25; count += 1) {
        if (!(await service.processNextPaymentNotification())) break;
        if (!(await renewPaymentWorkerLease(ownerToken))) return;
      }
      // Billing uses the same 30-second Mongo worker cadence and only runs while this
      // process owns the global lease; the per-plan claim remains the final concurrency gate.
      if (await billing.processNextDueCharge())
        await renewPaymentWorkerLease(ownerToken);
    } catch (error) {
      // Keep a transient job/database error from terminating future polling cycles.
      logger.error({ error }, "Paystack webhook worker failed");
    } finally {
      running = false;
    }
  };
  // Run once during startup, then poll every 30 seconds to limit idle database reads.
  void poll();
  setInterval(() => void poll(), 30_000).unref();
}

export async function initializePaystackWebhookPersistence(): Promise<void> {
  // Persistence setup is delegated to repositories so schema and index interactions stay out of services.
  await new PaymentRepository().ensureWorkerPersistence();
  await new BillingRepository().ensureIndexes();
}
