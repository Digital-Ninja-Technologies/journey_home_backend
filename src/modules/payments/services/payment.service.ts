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
import { PaymentRepository } from "../repositories/payment.repository";
import { BillingRepository } from "../repositories/billing.repository";
import { SubscriptionRepository } from "../../subscriptions/repositories/subscription.repository";
import { SubscriptionStatus } from "../../subscriptions/models/subscription.model";
import { ISubscription } from "../../subscriptions/models/subscription.model";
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
import { requestSubscriptionCancellation } from "./subscription-cancellation.service";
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

interface PaystackExpiringCardItem {
  expiry_date?: string;
  description?: string;
  brand?: string;
  subscription?: {
    subscription_code?: string;
    next_payment_date?: string;
    amount?: number;
    plan?: { plan_code?: string; name?: string; id?: number };
  };
  customer?: {
    email?: string;
    customer_code?: string;
    first_name?: string;
    last_name?: string;
  };
}

interface PaystackWebhookData {
  reference?: string;
  id?: string | number;
  gateway_response?: string;
  customer?: { customer_code?: string; email?: string } | number;
  plan?: { plan_code?: string } | number;
  subscription_code?: string;
  subscription?: { subscription_code?: string; next_payment_date?: string };
  next_payment_date?: string;
  createdAt?: string;
  status?: string;
  invoice_code?: string;
  amount?: number;
  currency?: string;
  description?: string;
  metadata?: Record<string, unknown>;
  authorization?: PaystackTransactionData["authorization"];
}

interface PaystackWebhookPayload {
  event: string;
  // Most Paystack events use an object; expiring_cards is a monthly batch array.
  data?: PaystackWebhookData | PaystackExpiringCardItem[];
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
            failureMessage: successful
              ? undefined
              : providerData.gateway_response ||
                `Paystack transaction ${status}`,
            processedAt: paymentDate,
            metadata: {
              ...(current.metadata || {}),
              providerStatus: providerData.status,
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
          // that was charged, never from webhook arrival time or Paystack subscription fields.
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
                : "Scheduled contribution could not be collected";
        const notificationMessage = reconciliationRequired
          ? updated.purpose === PaymentPurpose.CARD_UPDATE
            ? `${amount} was credited to your plan, but Paystack did not return a reusable card authorization. Your previous card remains active; please try updating it again or contact support.`
            : `${amount} was received, but another initial payment already claimed this plan. The extra charge is being reviewed; your total contribution was not increased twice.`
          : successful
            ? updated.purpose === PaymentPurpose.CARD_UPDATE
              ? `${amount} was credited to your plan and your reusable card was updated.`
              : `${amount} was confirmed for your plan. Your contribution history has been updated.`
            : updated.purpose === PaymentPurpose.CARD_UPDATE
              ? `We could not complete the ${amount} card update charge. Your existing card remains active.`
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
    // Only subscription.expiring_cards uses a batch array; accepting arrays for other events would hide malformed input.
    if (
      (payload.event === "subscription.expiring_cards" &&
        !Array.isArray(payload.data)) ||
      (payload.event !== "subscription.expiring_cards" &&
        Array.isArray(payload.data))
    ) {
      throw new BadRequestError("Invalid Paystack webhook payload");
    }
    if (
      Array.isArray(payload.data) &&
      !payload.data.every(
        (item) => item && typeof item === "object" && !Array.isArray(item),
      )
    ) {
      throw new BadRequestError("Invalid Paystack expiring-cards payload");
    }

    // Build a stable deduplication key from provider identifiers; hash the raw body as a fallback.
    const data: PaystackWebhookData = Array.isArray(payload.data)
      ? {}
      : payload.data || {};
    const reference =
      typeof data.reference === "string" ? data.reference : undefined;
    const stableId =
      reference ||
      (data.id !== undefined ? String(data.id) : undefined) ||
      data.invoice_code ||
      data.subscription_code ||
      data.subscription?.subscription_code;
    const eventKey = `${payload.event}:${stableId || crypto.createHash("sha256").update(rawBody!).digest("hex")}`;
    // Store only fields needed by supported handlers, then acknowledge quickly; a worker processes the durable row.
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
    // Keep only provider fields used by our handlers; webhook payloads can include unrelated customer data.
    const pickObject = (value: unknown, keys: string[]) => {
      if (!value || typeof value !== "object" || Array.isArray(value))
        return undefined;
      const source = value as Record<string, unknown>;
      return Object.fromEntries(
        keys
          .filter((key) => source[key] !== undefined)
          .map((key) => [key, source[key]]),
      );
    };
    if (Array.isArray(payload.data)) {
      // Paystack batches expiring cards, so preserve only the card summary and identifiers needed for notifications.
      const data = payload.data.map((item) => ({
        expiry_date: item.expiry_date,
        description: item.description,
        brand: item.brand,
        subscription: item.subscription
          ? {
              ...(pickObject(item.subscription, [
                "subscription_code",
                "next_payment_date",
                "amount",
              ]) || {}),
              plan: pickObject(item.subscription.plan, [
                "plan_code",
                "name",
                "id",
              ]),
            }
          : undefined,
        customer: pickObject(item.customer, [
          "email",
          "customer_code",
          "first_name",
          "last_name",
        ]),
      }));
      return { event: payload.event, data };
    }

    // Normalize ordinary events to an object before applying their field allowlist.
    const data: PaystackWebhookData = payload.data || {};
    return {
      event: payload.event,
      data: {
        reference: data.reference,
        id: data.id,
        gateway_response: data.gateway_response,
        customer: pickObject(data.customer, ["customer_code", "email"]),
        plan: pickObject(data.plan, ["plan_code"]),
        subscription_code: data.subscription_code,
        subscription: pickObject(data.subscription, [
          "subscription_code",
          "next_payment_date",
        ]),
        next_payment_date: data.next_payment_date,
        createdAt: data.createdAt,
        status: data.status,
        invoice_code: data.invoice_code,
        amount: data.amount,
        currency: (data as Record<string, unknown>).currency,
        description: data.description,
        metadata: data.metadata,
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
    const webhookData: PaystackWebhookData = Array.isArray(payload.data)
      ? {}
      : payload.data || {};
    const reference = webhookData.reference;
    const event = {
      status: "Processing" as "Processing" | "Processed" | "Ignored",
    };

    try {
      if (payload.event === "subscription.expiring_cards") {
        // Each batch entry is handled independently so one customer's notice cannot suppress another's.
        if (!Array.isArray(payload.data)) {
          throw new BadRequestError(
            "Paystack expiring-cards event must contain a data array",
          );
        }
        const subscriptions = new SubscriptionRepository();
        for (const card of payload.data) {
          const subscriptionCode = card.subscription?.subscription_code;
          const expiryMatch = /^(0?[1-9]|1[0-2])\/(\d{4})$/.exec(
            card.expiry_date || "",
          );
          if (!subscriptionCode || !expiryMatch) {
            throw new BadRequestError(
              "Paystack expiring-card entry is missing its subscription code or expiry month",
            );
          }
          const month = expiryMatch[1].padStart(2, "0");
          const year = expiryMatch[2];
          const local =
            await subscriptions.findByProviderCode(subscriptionCode);
          if (!local) {
            // Paystack can include subscriptions not represented locally; keep an operator breadcrumb and continue the batch.
            logger.warn(
              { subscriptionCode, expiryDate: card.expiry_date },
              "Expiring Paystack card did not match a local subscription",
            );
            continue;
          }
          const cardNeedsRenewal =
            local.status === SubscriptionStatus.ACTIVE ||
            local.status === SubscriptionStatus.ATTENTION;
          if (!cardNeedsRenewal) {
            continue;
          }

          const cardDescription =
            card.description || card.brand || "saved card";
          const expiryLabel = new Date(
            Number(year),
            Number(month),
            0,
          ).toLocaleDateString("en-NG", {
            month: "long",
            year: "numeric",
            timeZone: "Africa/Lagos",
          });
          const dedupeKey = `subscription-card-expiring:${local._id}:${year}-${month}`;
          // Insert one durable notification job per subscription and expiry month; webhook redeliveries are harmless.
          await this.repository.enqueuePaymentNotification({
                dedupeKey,
                userId: local.owner,
                event: NotificationEvent.PAYMENT_METHOD_EXPIRING,
                title: "Payment card expiring soon",
                message: `The ${cardDescription} saved for your subscription expires in ${expiryLabel}. Update your payment method to avoid an interruption.`,
                providerSubscriptionCode: subscriptionCode,
                status: "Pending",
                attempts: 0,
                emailStatus: "Pending",
                inAppStatus: "Pending",
              });
        }
        event.status = "Processed";
      } else if (payload.event === "subscription.create") {
        // Link Paystack's subscription to exactly one pending local subscription using customer and plan identifiers.
        const data = webhookData;

        const customer =
          data.customer && typeof data.customer === "object"
            ? data.customer
            : {};

        const providerPlan =
          data.plan && typeof data.plan === "object" ? data.plan : {};
        if (
          (customer.customer_code !== undefined &&
            typeof customer.customer_code !== "string") ||
          (customer.email !== undefined &&
            typeof customer.email !== "string") ||
          (providerPlan.plan_code !== undefined &&
            typeof providerPlan.plan_code !== "string")
        )
          throw new BadRequestError(
            "Paystack subscription customer or plan data is invalid",
          );

        const existing = data.subscription_code
          ? await new SubscriptionRepository().findByProviderCode(
              data.subscription_code,
            )
          : null;
        const ownerRecord = customer.customer_code
          ? await this.repository.findOwnerByProviderCustomerCode(
              customer.customer_code,
            )
          : null;
        const matchedOwnerId =
          ownerRecord?.owner ||
          (customer.email
            ? (await this.repository.findOwnerByEmail(customer.email))?._id
            : null);

        const subscriptions = new SubscriptionRepository();
        const candidates =
          !existing && matchedOwnerId && providerPlan.plan_code
            ? await subscriptions.findUnlinkedForOwnerPlanCode(
                matchedOwnerId,
                providerPlan.plan_code,
              )
            : [];

        let matchedCandidate: ISubscription | undefined;
        // Prefer Paystack metadata's exact local plan ID, including if charge.success already activated it.
        const metadataPlanId =
          typeof data.metadata?.planId === "string"
            ? data.metadata.planId
            : undefined;
        if (metadataPlanId) {
          matchedCandidate = candidates.find(
            (c) => c.plan.toString() === metadataPlanId,
          );
          if (!matchedCandidate && !existing) {
            // Metadata can identify the exact row even when customer matching did not return candidates.
            const byPlan = await subscriptions.findByPlan(metadataPlanId);
            const statusCanBeLinked =
              !!byPlan &&
              [SubscriptionStatus.PENDING, SubscriptionStatus.ACTIVE].includes(
                byPlan.status,
              );
            const ownerMatches =
              !matchedOwnerId ||
              (byPlan && byPlan.owner.toString() === matchedOwnerId.toString());
            const providerPlanMatches =
              !providerPlan.plan_code ||
              byPlan?.providerPlanCode === providerPlan.plan_code;
            if (
              byPlan &&
              statusCanBeLinked &&
              !byPlan.providerSubscriptionCode &&
              ownerMatches &&
              providerPlanMatches
            ) {
              matchedCandidate = byPlan;
            }
          }
        }

        if (!matchedCandidate && candidates.length === 1) {
          matchedCandidate = candidates[0];
        } else if (!matchedCandidate && candidates.length > 1 && !existing) {
          throw new BadRequestError(
            "Paystack subscription cannot be matched to a unique unlinked Journey Home plan",
          );
        }

        if (
          data.subscription_code !== undefined &&
          typeof data.subscription_code !== "string"
        )
          throw new BadRequestError("Paystack subscription code is invalid");
        const matchedSubscription = existing || matchedCandidate;
        if (!matchedSubscription || !data.subscription_code)
          throw new BadRequestError(
            "Paystack subscription cannot yet be matched to an unlinked local plan",
          );
        const next = data.next_payment_date
          ? new Date(data.next_payment_date)
          : matchedSubscription.nextPaymentDate;
        const startedAt =
          matchedSubscription.startedAt ||
          (data.createdAt ? new Date(data.createdAt) : new Date());
        if (
          (next && Number.isNaN(next.getTime())) ||
          Number.isNaN(startedAt.getTime())
        )
          throw new BadRequestError(
            "Paystack subscription schedule date is invalid",
          );

        const attached = await subscriptions.attachProvider({
          id: matchedSubscription._id,
          code: data.subscription_code,
          customerCode:
            typeof customer.customer_code === "string"
              ? customer.customer_code
              : matchedSubscription.providerCustomerCode,
          nextPaymentDate: next,
          startedAt,
        });
        if (!attached) {
          // Another event may have linked this row concurrently; accept the same code, but never overwrite a different one.
          const current = await subscriptions.findByPlan(
            matchedSubscription.plan,
          );
          if (current?.providerSubscriptionCode !== data.subscription_code) {
            throw new BadRequestError(
              "Local subscription was linked to a different Paystack subscription",
            );
          }
        }
        if (next)
          await this.repository.updatePlanNextPaymentDate(
            matchedSubscription.plan,
            next,
          );
        const linkedPlan = await this.repository.findPlanById(
          matchedSubscription.plan,
        );
        if (
          linkedPlan &&
          [
            PlanStatus.APPROVED,
            PlanStatus.SERVICE_SCHEDULED,
            PlanStatus.COMPLETED,
          ].includes(linkedPlan.status)
        ) {
          await requestSubscriptionCancellation(matchedSubscription.plan);
        }
        event.status = "Processed";
      } else if (payload.event === "charge.success") {
        logger.info(
          { event: payload.event, reference, amount: webhookData.amount },
          "WEBHOOK_HANDLER: Handling charge.success",
        );
        // Charge success is the authoritative event for applying an initial or recurring payment.
        if (!reference || !payload.data || Array.isArray(payload.data))
          throw new BadRequestError(
            "Paystack successful charge is missing its reference or data",
          );
        await this.applyChargeSuccess(webhookData);
        event.status = "Processed";
      } else if (
        [
          "invoice.update",
          "invoice.create",
          "invoice.payment_failed",
          "subscription.not_renew",
          "subscription.disable",
        ].includes(payload.event)
      ) {
        // Invoice/subscription lifecycle events update schedules and subscription state, not plan lifecycle state.
        const data = webhookData;

        const code =
          data.subscription?.subscription_code || data.subscription_code;

        const local = code
          ? await new SubscriptionRepository().findByProviderCode(code)
          : null;
        if (local) {
          let invoicePlan;
          // A failed invoice is persisted as a separate recurring payment, so validate its invoice identity and value first.
          if (payload.event === "invoice.payment_failed") {
            if (!data.invoice_code)
              throw new BadRequestError(
                "Failed Paystack invoice is missing its invoice code",
              );
            invoicePlan = await this.repository.findPlanById(local.plan);
            if (!invoicePlan)
              throw new NotFoundError("Plan not found for Paystack invoice");
            if (
              typeof data.amount !== "number" ||
              !Number.isSafeInteger(data.amount) ||
              data.amount < 1 ||
              data.currency !== invoicePlan.currency
            )
              throw new BadRequestError(
                "Paystack invoice amount or currency is invalid",
              );
          }
          const nextDate =
            data.subscription?.next_payment_date || data.next_payment_date;

          if (nextDate) {
            // Paystack schedule updates are copied to both subscription and plan for consistent display.
            local.nextPaymentDate = new Date(nextDate);
            if (Number.isNaN(local.nextPaymentDate.getTime()))
              throw new BadRequestError(
                "Paystack subscription schedule date is invalid",
              );
            await this.repository.updatePlanNextPaymentDate(
              local.plan,
              local.nextPaymentDate,
            );
          }

          if (payload.event === "invoice.payment_failed")
            local.status = SubscriptionStatus.ATTENTION;

          if (payload.event === "subscription.not_renew")
            local.status = SubscriptionStatus.NON_RENEWING;

          if (payload.event === "subscription.disable") {
            local.status =
              data.status?.toLowerCase() === "complete"
                ? SubscriptionStatus.COMPLETED
                : SubscriptionStatus.CANCELLED;
            if (local.status === SubscriptionStatus.CANCELLED)
              local.cancelledAt = new Date();
          }

          await local.save();

          // Invoice IDs are not transaction references; prefix them to keep this record in a separate identifier namespace.
          if (
            payload.event === "invoice.payment_failed" &&
            invoicePlan &&
            data.invoice_code
          ) {
            await this.repository.upsertFailedInvoicePayment({
              owner: local.owner,
              plan: local.plan,
              amount: data.amount!,
              currency: data.currency!,
              reference: `paystack_invoice_${data.invoice_code}`,
              providerReference: `invoice:${data.invoice_code}`,
              provider: PaymentProvider.PAYSTACK,
              purpose: PaymentPurpose.RECURRING,
              status: PaymentStatus.FAILED,
              failureMessage:
                data.description ||
                "Paystack subscription invoice payment failed",
              processedAt: new Date(),
              metadata: { invoiceCode: data.invoice_code },
            });

            // Queue a customer-facing update-card email; the worker generates a fresh Paystack link at send time.
            const amountLabel = new Intl.NumberFormat("en-NG", {
              style: "currency",
              currency: data.currency!,
            }).format(data.amount! / 100);
            const dedupeKey = `subscription-payment-method-update:${local._id}:${data.invoice_code}`;
            await this.repository.enqueuePaymentNotification({
                  dedupeKey,
                  userId: local.owner,
                  event: NotificationEvent.PAYMENT_METHOD_UPDATE_REQUIRED,
                  title: "Update your payment method",
                  message: `Paystack could not collect ${amountLabel} for your subscription${data.description ? ` (${data.description})` : ""}. Update your payment method to keep your subscription current.`,
                  providerSubscriptionCode: code,
                  status: "Pending",
                  attempts: 0,
                  emailStatus: "Pending",
                  inAppStatus: "Pending",
                });
          }
        } else
          throw new BadRequestError(
            "Paystack subscription is not linked locally; reconciliation is required",
          );
        event.status = "Processed";
      } else if (payload.event === "charge.failed") {
        // Treat charge.failed as supplemental information; never overwrite a payment already recorded as successful.
        if (!reference)
          throw new BadRequestError(
            "Failed Paystack charge is missing its reference",
          );
        const result = await this.repository.markProviderFailure(
          reference,
          webhookData.gateway_response,
        );
        if (!result.matchedCount) {
          const known =
            await this.repository.findByProviderReference(reference);
          if (known?.status !== PaymentStatus.SUCCESSFUL)
            throw new BadRequestError(
              "Failed charge has no matching local payment; reconciliation is required",
            );
        }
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
    // Existing references belong to a known payment, so verify and apply them through the standard idempotent path.
    const reference = String(data.reference || "");
    if (!reference) throw new BadRequestError("Provider reference is missing");
    const exists = await this.repository.findByProviderReference(reference);
    if (exists) {
      await this.verifyAndApply(reference);
      return;
    }
    const code = data.subscription?.subscription_code || data.subscription_code;
    const subscription = code
      ? await new SubscriptionRepository().findByProviderCode(code)
      : null;
    if (!subscription) {
      // The first charge webhook can arrive before subscription.create; verify and defer reconciliation.
      throw new BadRequestError(
        "Paystack subscription is not yet linked to a local plan; webhook will be retried",
      );
    }
    // Unknown charge references are considered recurring only after Paystack verification ties them to this subscription.
    const providerData = await new PaystackService().verifyTransaction(
      reference,
    );
    const verifiedCode =
      typeof providerData.subscription_code === "string"
        ? providerData.subscription_code
        : undefined;
    if (
      !subscription.providerSubscriptionCode ||
      verifiedCode !== subscription.providerSubscriptionCode
    ) {
      throw new BadRequestError(
        "Verified charge does not identify the exact linked recurring subscription; reconciliation is required",
      );
    }
    await this.createAndApplyRecurring(providerData, subscription);
  }

  private async createAndApplyRecurring(
    data: PaystackTransactionData,
    subscription: ISubscription,
  ) {
    // A recurring payment row is created only from a verified success matching the linked plan's value.
    if (data.status?.toLowerCase() !== "success")
      throw new BadRequestError(
        "Recurring payment can only be created for a verified successful transaction",
      );
    if (!data.reference || !Number.isSafeInteger(data.amount) || !data.currency)
      throw new BadRequestError("Incomplete Paystack transaction data");
    const plan = await this.repository.findPlanById(subscription.plan);
    if (!plan) throw new NotFoundError("Plan not found");
    if (data.amount !== plan.amount || data.currency !== plan.currency)
      throw new BadRequestError(
        "Verified recurring transaction does not match the linked plan amount and currency",
      );
    const cancellationJob = await this.repository.getCancellationRequest(subscription.plan);
    const cancellationAlreadyRequested =
      !!cancellationJob &&
      (!data.paid_at ||
        Number.isNaN(Date.parse(data.paid_at)) ||
        new Date(data.paid_at) >= cancellationJob.requestedAt);
    const existing = await this.repository.findByProviderReference(
      data.reference,
    );
    if (existing) {
      // Duplicate webhook deliveries reuse the existing record, but a reference linked elsewhere is an integrity error.
      if (
        existing.plan.toString() !== subscription.plan.toString() ||
        existing.purpose !== PaymentPurpose.RECURRING
      )
        throw new BadRequestError(
          "Provider transaction is already linked to a different payment purpose or plan",
        );
      if (cancellationAlreadyRequested) {
        await this.repository.updatePayment(existing._id, {
          $set: {
            "metadata.billingCancellationRequestedAt":
              cancellationJob!.requestedAt,
            "metadata.manualReconciliationRequired": true,
            "metadata.reconciliationReason": "charge_after_service_approval",
          },
        });
        await alertAdminsOfPostApprovalCharge(
          subscription.plan,
          data.reference,
        );
      }
      await this.applyProviderTransaction(data);
      return;
    }
    try {
      // A unique provider reference protects against simultaneous deliveries that both found no existing row.
      await this.repository.createPayment({
        owner: subscription.owner,
        plan: subscription.plan,
        amount: data.amount,
        currency: data.currency,
        reference: data.reference,
        providerReference: data.reference,
        providerTransactionId: data.id?.toString(),
        provider: PaymentProvider.PAYSTACK,
        purpose: PaymentPurpose.RECURRING,
        status: PaymentStatus.PROCESSING,
        ...(cancellationAlreadyRequested
          ? {
              metadata: {
                billingCancellationRequestedAt:
                  cancellationJob?.requestedAt || new Date(),
                manualReconciliationRequired: true,
                reconciliationReason: "charge_after_service_approval",
              },
            }
          : {}),
      });
    } catch (error) {
      // Treat a duplicate-key race as idempotent only if the winning row belongs to this same recurring plan.
      if ((error as { code?: number }).code !== 11000) throw error;
      const raced = await this.repository.findByProviderReference(
        data.reference,
      );
      if (
        !raced ||
        raced.plan.toString() !== subscription.plan.toString() ||
        raced.purpose !== PaymentPurpose.RECURRING
      )
        throw error;
    }
    if (cancellationAlreadyRequested) {
      logger.error(
        {
          reference: data.reference,
          planId: subscription.plan.toString(),
          subscriptionId: subscription._id.toString(),
        },
        "Recurring Paystack charge arrived after service approval requested billing cancellation; payment recorded for manual review",
      );
      await alertAdminsOfPostApprovalCharge(subscription.plan, data.reference);
    }
    await this.applyProviderTransaction(data);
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
