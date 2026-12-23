import { Types } from "mongoose";
import { Plan, PlanStatus, IPlan } from "../../plans/models/plan.model";
import { CardAuthorization, ICardAuthorization } from "../models/card-authorization.model";
import { IPayment, Payment, PaymentPurpose, PaymentStatus } from "../models/payment.model";
import { NotificationEvent } from "../../notifications/models/notification.model";
import { PaymentNotificationOutbox } from "../models/payment-notification-outbox.model";

/** All persistence for scheduled billing lives here; BillingService owns policy and provider orchestration. */
export class BillingRepository {
  async migrateIndexes(): Promise<void> {
    // Older deployments may have created providerReference as a non-sparse unique index.
    // Replace only that exact legacy index, after confirming populated references are unique.
    try {
      await Payment.createCollection();
    } catch (error) {
      if ((error as { code?: number }).code !== 48) throw error;
    }
    const indexes = await Payment.collection.indexes();
    const legacy = indexes.find(
      (index) => index.key?.providerReference === 1 && index.unique && !index.sparse,
    );
    // Null and empty optional values are not usable provider references; omit them before building the sparse unique index.
    await Payment.updateMany(
      { providerReference: { $exists: true, $in: [null, ""] } },
      { $unset: { providerReference: 1 } },
    ).exec();
    if (legacy?.name) {
      const duplicates = await Payment.aggregate([
        { $match: { providerReference: { $exists: true, $ne: "" } } },
        { $group: { _id: "$providerReference", count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $limit: 1 },
      ]).exec();
      if (duplicates.length) {
        throw new Error(
          `Cannot migrate billing index ${legacy.name}: duplicate providerReference values exist. Resolve duplicate payment references before retrying.`,
        );
      }
      await Payment.collection.dropIndex(legacy.name);
    }
    await this.ensureIndexes();
  }

  async ensureIndexes(): Promise<void> {
    try {
      await Promise.all([
        Plan.createIndexes(),
        Payment.createIndexes(),
        CardAuthorization.createIndexes(),
      ]);
    } catch (error) {
      const indexError = error as { code?: number; codeName?: string; message?: string };
      if ([85, 86, 11000].includes(indexError.code || -1)) {
        throw new Error(
          `Billing index setup failed (${indexError.codeName || indexError.code}). Check the new billing indexes and existing duplicate values before starting workers: ${indexError.message || "unknown index error"}`,
        );
      }
      throw error;
    }
  }

  claimNextDuePlan(now: Date, ownerToken: string, leaseMs: number) {
    return Plan.findOneAndUpdate(
      {
        status: { $in: [PlanStatus.ACTIVE, PlanStatus.PAYMENT_DUE, PlanStatus.OVERDUE] },
        nextPaymentDate: { $lte: now },
        billingRequiresCustomerAction: { $ne: true },
        $expr: { $ne: ["$billingCycleExhaustedFor", "$nextPaymentDate"] },
        $and: [
          { $or: [{ billingLeaseUntil: { $exists: false } }, { billingLeaseUntil: { $lte: now } }] },
          { $or: [{ billingRetryAt: { $exists: false } }, { billingRetryAt: { $lte: now } }] },
        ],
      },
      { $set: { billingClaimToken: ownerToken, billingLeaseUntil: new Date(now.getTime() + leaseMs) }, $inc: { billingVersion: 1 } },
      { sort: { nextPaymentDate: 1 }, returnDocument: "after" },
    ).exec();
  }

  findAttempts(planId: Types.ObjectId, cycleKey: string) {
    return Payment.find({ plan: planId, purpose: PaymentPurpose.RECURRING, billingCycle: cycleKey }).sort({ createdAt: 1 }).exec();
  }

  findReusableAuthorization(ownerId: Types.ObjectId) {
    return CardAuthorization.findOne({ owner: ownerId, active: true, reusable: true, channel: "card" }).select("+authorizationCodeEncrypted").exec();
  }

  createPayment(data: Partial<IPayment>) { return Payment.create(data); }

  setPaymentFields(id: Types.ObjectId, update: Record<string, unknown>) {
    return Payment.updateOne({ _id: id }, update).exec();
  }

  async markAttemptRequiresCustomerAction(payment: IPayment, authorizationUrl: string) {
    await Payment.updateOne(
      { _id: payment._id, status: { $in: [PaymentStatus.PENDING, PaymentStatus.PROCESSING] } },
      { $set: { "metadata.requiresCustomerAction": true, "metadata.authorizationUrl": authorizationUrl } },
    ).exec();
    const amount = new Intl.NumberFormat("en-NG", { style: "currency", currency: payment.currency })
      .format(payment.amount / 100);
    const dedupeKey = `${payment._id}:${NotificationEvent.RECURRING_PAYMENT_ACTION_REQUIRED}`;
    await PaymentNotificationOutbox.updateOne(
      { dedupeKey },
      { $setOnInsert: {
        dedupeKey,
        userId: payment.owner,
        event: NotificationEvent.RECURRING_PAYMENT_ACTION_REQUIRED,
        title: "Authorize your scheduled payment",
        message: `Your bank needs you to approve the ${amount} scheduled card payment. Use the secure Paystack link to complete it.`,
        actionUrl: authorizationUrl,
        status: "Pending",
        attempts: 0,
        emailStatus: "Pending",
        inAppStatus: "Pending",
      } },
      { upsert: true },
    ).exec();
  }

  async markAttemptDispatched(id: Types.ObjectId, expectedStatus: PaymentStatus, dispatchedAt: Date): Promise<boolean> {
    const result = await Payment.updateOne(
      { _id: id, status: expectedStatus },
      { $set: { "metadata.dispatchStartedAt": dispatchedAt } },
    ).exec();
    return result.matchedCount === 1;
  }

  findPlan(id: Types.ObjectId) { return Plan.findById(id).exec(); }

  updatePlan(id: Types.ObjectId, ownerToken: string, version: number, set: Partial<IPlan> = {}, unset: Record<string, 1> = {}) {
    return Plan.updateOne(
      { _id: id, billingClaimToken: ownerToken, billingVersion: version },
      { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    ).exec();
  }

  renewPlanClaim(id: Types.ObjectId, ownerToken: string, version: number, now: Date, leaseMs: number) {
    return Plan.updateOne(
      { _id: id, billingClaimToken: ownerToken, billingVersion: version, billingLeaseUntil: { $gt: now } },
      { $set: { billingLeaseUntil: new Date(now.getTime() + leaseMs) } },
    ).exec();
  }

  releasePlanClaim(id: Types.ObjectId, ownerToken: string, version: number) {
    return Plan.updateOne(
      { _id: id, billingClaimToken: ownerToken, billingVersion: version },
      { $unset: { billingClaimToken: 1, billingLeaseUntil: 1 } },
    ).exec();
  }

  saveReusableAuthorization(data: Partial<ICardAuthorization>) {
    return CardAuthorization.updateOne({ owner: data.owner }, { $set: data }, { upsert: true }).exec();
  }

  async listOperationalStatus(now: Date) {
    const [duePlans, claimedPlans, failedCharges, unresolvedCharges, unreconciledCharges] = await Promise.all([
      Plan.find({ status: { $in: [PlanStatus.ACTIVE, PlanStatus.PAYMENT_DUE, PlanStatus.OVERDUE] }, nextPaymentDate: { $lte: now } })
        .select("_id owner nextPaymentDate billingRetryAt billingCycleExhaustedFor billingRequiresCustomerAction status").limit(100).lean(),
      Plan.find({ billingClaimToken: { $exists: true } })
        .select("_id nextPaymentDate billingLeaseUntil billingVersion status").limit(100).lean(),
      Payment.find({ purpose: PaymentPurpose.RECURRING, status: PaymentStatus.FAILED })
        .sort({ updatedAt: -1 }).select("_id owner plan reference providerReference billingCycle amount currency failureCode failureMessage createdAt updatedAt metadata.failureCategory metadata.providerGatewayResponseCode metadata.providerProcessorResponseCode metadata.providerErrorCode metadata.providerErrorType metadata.providerErrorHttpStatus").limit(50).lean(),
      Payment.find({ purpose: PaymentPurpose.RECURRING, status: { $in: [PaymentStatus.PENDING, PaymentStatus.PROCESSING] } })
        .sort({ createdAt: 1 }).select("_id owner plan reference providerReference billingCycle amount currency status createdAt updatedAt metadata.dispatchStartedAt metadata.requiresCustomerAction").limit(100).lean(),
      Payment.find({ "metadata.manualReconciliationRequired": true })
        .sort({ updatedAt: -1 }).select("_id owner plan reference providerReference purpose amount currency status failureMessage updatedAt metadata.reconciliationReason").limit(100).lean(),
    ]);
    const staleUnresolvedCharges = unresolvedCharges.filter((payment) =>
      payment.metadata?.dispatchStartedAt &&
      new Date(String(payment.metadata.dispatchStartedAt)).getTime() < now.getTime() - 90_000,
    );
    return {
      duePlans,
      exhaustedCycles: duePlans.filter((plan) => plan.billingCycleExhaustedFor),
      claimedPlans,
      staleClaims: claimedPlans.filter((plan) => !plan.billingLeaseUntil || plan.billingLeaseUntil <= now),
      failedCharges,
      unresolvedCharges,
      staleUnresolvedCharges,
      unreconciledCharges,
    };
  }
}
