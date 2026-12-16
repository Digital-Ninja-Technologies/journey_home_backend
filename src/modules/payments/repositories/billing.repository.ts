import { Types } from "mongoose";
import { Plan, PlanStatus, IPlan } from "../../plans/models/plan.model";
import { CardAuthorization, ICardAuthorization } from "../models/card-authorization.model";
import { IPayment, Payment, PaymentPurpose, PaymentStatus } from "../models/payment.model";

/** All persistence for scheduled billing lives here; BillingService owns policy and provider orchestration. */
export class BillingRepository {
  async ensureIndexes(): Promise<void> {
    await Promise.all([Plan.createIndexes(), CardAuthorization.createIndexes()]);
  }

  claimNextDuePlan(now: Date, ownerToken: string, leaseMs: number) {
    return Plan.findOneAndUpdate(
      {
        status: { $in: [PlanStatus.ACTIVE, PlanStatus.PAYMENT_DUE, PlanStatus.OVERDUE] },
        nextPaymentDate: { $lte: now },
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

  deactivateAuthorization(id: Types.ObjectId) {
    return CardAuthorization.updateOne({ _id: id }, { $set: { active: false } }).exec();
  }

  saveReusableAuthorization(data: Partial<ICardAuthorization>) {
    return CardAuthorization.updateOne({ owner: data.owner }, { $set: data }, { upsert: true }).exec();
  }

  async listOperationalStatus(now: Date) {
    const [duePlans, claimedPlans, failedCharges, unresolvedCharges] = await Promise.all([
      Plan.find({ status: { $in: [PlanStatus.ACTIVE, PlanStatus.PAYMENT_DUE, PlanStatus.OVERDUE] }, nextPaymentDate: { $lte: now } })
        .select("_id owner nextPaymentDate billingRetryAt billingCycleExhaustedFor status").limit(100).lean(),
      Plan.find({ billingClaimToken: { $exists: true } })
        .select("_id nextPaymentDate billingLeaseUntil billingVersion status").limit(100).lean(),
      Payment.find({ purpose: PaymentPurpose.RECURRING, status: PaymentStatus.FAILED })
        .sort({ updatedAt: -1 }).select("_id owner plan reference providerReference billingCycle amount currency failureMessage createdAt updatedAt").limit(50).lean(),
      Payment.find({ purpose: PaymentPurpose.RECURRING, status: { $in: [PaymentStatus.PENDING, PaymentStatus.PROCESSING] } })
        .sort({ createdAt: 1 }).select("_id owner plan reference providerReference billingCycle amount currency status createdAt updatedAt metadata.dispatchStartedAt").limit(100).lean(),
    ]);
    return { duePlans, claimedPlans, staleClaims: claimedPlans.filter((plan) => !plan.billingLeaseUntil || plan.billingLeaseUntil <= now), failedCharges, unresolvedCharges };
  }
}
