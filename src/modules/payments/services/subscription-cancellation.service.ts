import { randomUUID } from "crypto";
import { Types } from "mongoose";
import { logger } from "../../../common/logger/logger";
import { NotificationEvent } from "../../notifications/models/notification.model";
import { NotificationService } from "../../notifications/services/notification.service";
import { PaymentWorkerLease } from "../models/payment-worker-lease.model";
import { SubscriptionCancellationOutbox } from "../models/subscription-cancellation-outbox.model";
import { ServiceRequest, ServiceRequestStatus } from "../../service-requests/models/service-request.model";
import { Subscription, SubscriptionStatus } from "../../subscriptions/models/subscription.model";
import { PaystackService } from "./paystack.service";

const WORKER_LEASE_NAME = "paystack-subscription-cancellation-worker";
const WORKER_LEASE_MS = 90_000;
const MAX_ATTEMPTS = 20;
const JOB_LEASE_MS = 120_000;

async function alertAdmins(planId: Types.ObjectId, reason: string): Promise<void> {
  await new NotificationService().notifyAdmins({
    event: NotificationEvent.ADMIN_BILLING_CANCELLATION_ISSUE,
    dedupeKey: `billing-cancellation-issue:${planId}`,
    title: "Billing cancellation needs review",
    message: `A Paystack cancellation for plan ${planId.toString()} needs staff attention: ${reason}`,
  });
}

/** Persist the stop-billing intent before attempting the Paystack API call. */
export async function requestSubscriptionCancellation(
  planId: Types.ObjectId,
  serviceRequestId?: Types.ObjectId,
): Promise<void> {
  const approvedRequest = await ServiceRequest.findOne({
    ...(serviceRequestId ? { _id: serviceRequestId } : {}),
    plan: planId,
    status: { $in: [ServiceRequestStatus.APPROVED, ServiceRequestStatus.CLOSED] },
  })
    .sort({ createdAt: -1 })
    .select("_id approvedAt")
    .exec();
  if (!approvedRequest) {
    throw new Error("Approved service request not found for subscription cancellation");
  }
  const now = new Date();
  await SubscriptionCancellationOutbox.findOneAndUpdate(
    { planId },
    {
      $set: {
        serviceRequestId: approvedRequest._id,
        status: "Pending",
        attempts: 0,
        nextAttemptAt: now,
      },
      $setOnInsert: {
        requestedAt: approvedRequest.approvedAt || now,
      },
      $unset: { lockToken: 1, leaseExpiresAt: 1, completedAt: 1, lastError: 1 },
    },
    { upsert: true, returnDocument: "after" },
  ).exec();
}

async function acquireWorkerLease(ownerToken: string): Promise<boolean> {
  const now = new Date();
  const lease = await PaymentWorkerLease.findOneAndUpdate(
    {
      name: WORKER_LEASE_NAME,
      $or: [{ ownerToken }, { expiresAt: { $lte: now } }],
    },
    {
      $set: { ownerToken, expiresAt: new Date(now.getTime() + WORKER_LEASE_MS) },
    },
    { returnDocument: "after" },
  ).exec();
  if (lease) return true;

  try {
    await PaymentWorkerLease.create({
      name: WORKER_LEASE_NAME,
      ownerToken,
      expiresAt: new Date(now.getTime() + WORKER_LEASE_MS),
    });
    return true;
  } catch (error) {
    if ((error as { code?: number }).code === 11000) return false;
    throw error;
  }
}

async function renewWorkerLease(ownerToken: string): Promise<boolean> {
  const result = await PaymentWorkerLease.updateOne(
    { name: WORKER_LEASE_NAME, ownerToken },
    { $set: { expiresAt: new Date(Date.now() + WORKER_LEASE_MS) } },
  ).exec();
  return result.matchedCount === 1;
}

async function claimNextCancellation() {
  const now = new Date();
  const lockToken = randomUUID();
  const job = await SubscriptionCancellationOutbox.findOneAndUpdate(
    {
      $or: [
        {
          status: { $in: ["Pending", "Failed"] },
          $or: [
            { nextAttemptAt: { $exists: false } },
            { nextAttemptAt: { $lte: now } },
          ],
        },
        { status: "Processing", leaseExpiresAt: { $lte: now } },
      ],
    },
    {
      $set: {
        status: "Processing",
        lockToken,
        leaseExpiresAt: new Date(now.getTime() + JOB_LEASE_MS),
      },
      $inc: { attempts: 1 },
    },
    { sort: { createdAt: 1 }, returnDocument: "after" },
  ).exec();
  return job ? { job, lockToken } : null;
}

async function completeCancellation(jobId: Types.ObjectId, lockToken: string) {
  await SubscriptionCancellationOutbox.updateOne(
    { _id: jobId, lockToken },
    {
      $set: { status: "Processed", completedAt: new Date() },
      $unset: { lockToken: 1, leaseExpiresAt: 1, nextAttemptAt: 1, lastError: 1 },
    },
  ).exec();
}

async function processOneCancellation(): Promise<boolean> {
  const claimed = await claimNextCancellation();
  if (!claimed) return false;
  const { job, lockToken } = claimed;

  if (job.attempts > MAX_ATTEMPTS) {
    await SubscriptionCancellationOutbox.updateOne(
      { _id: job._id, lockToken },
      {
        $set: { status: "Exhausted", lastError: "Cancellation retry limit exceeded" },
        $unset: { lockToken: 1, leaseExpiresAt: 1, nextAttemptAt: 1 },
      },
    ).exec();
    logger.error(
      { planId: job.planId.toString(), serviceRequestId: job.serviceRequestId.toString() },
      "Paystack subscription cancellation exhausted retries and needs manual review",
    );
    try {
      await alertAdmins(job.planId, "The cancellation retry limit was exceeded.");
    } catch (error) {
      logger.error({ error, planId: job.planId.toString() }, "Could not create billing cancellation admin alert");
    }
    return true;
  }

  try {
    const serviceRequest = await ServiceRequest.findById(job.serviceRequestId)
      .select("status")
      .exec();
    if (
      !serviceRequest ||
      ![ServiceRequestStatus.APPROVED, ServiceRequestStatus.CLOSED].includes(serviceRequest.status)
    ) {
      throw new Error("Service request is not approved for billing cancellation");
    }

    const subscription = await Subscription.findOne({ plan: job.planId }).exec();

    if (!subscription) {
      await completeCancellation(job._id, lockToken);
      return true;
    }
    if (
      subscription.status === SubscriptionStatus.CANCELLED ||
      subscription.status === SubscriptionStatus.COMPLETED
    ) {
      await completeCancellation(job._id, lockToken);
      return true;
    }
    if (!subscription.providerSubscriptionCode) {
      throw new Error("Paystack subscription code is not linked yet");
    }

    const paystack = new PaystackService();
    const providerSubscription = await paystack.fetchSubscription(
      subscription.providerSubscriptionCode,
    );
    const providerStatus = providerSubscription.status.toLowerCase();
    if (providerStatus !== "cancelled" && providerStatus !== "complete" && providerStatus !== "completed") {
      if (!providerSubscription.email_token) {
        throw new Error("Paystack subscription response did not include its management token");
      }
      await paystack.disableSubscription(
        subscription.providerSubscriptionCode,
        providerSubscription.email_token,
      );
    }

    subscription.status =
      providerStatus === "complete" || providerStatus === "completed"
        ? SubscriptionStatus.COMPLETED
        : SubscriptionStatus.CANCELLED;
    subscription.cancelledAt = new Date();
    await subscription.save();
    await completeCancellation(job._id, lockToken);
    logger.info(
      { planId: job.planId.toString(), serviceRequestId: job.serviceRequestId.toString() },
      "Paystack subscription disabled after service request approval",
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown cancellation error";
    const delay = Math.min(60_000 * 2 ** Math.min(job.attempts - 1, 6), 3_600_000);
    const exhausted = job.attempts >= MAX_ATTEMPTS;
    await SubscriptionCancellationOutbox.updateOne(
      { _id: job._id, lockToken },
      {
        $set: {
          status: exhausted ? "Exhausted" : "Failed",
          lastError: message,
          ...(!exhausted ? { nextAttemptAt: new Date(Date.now() + delay) } : {}),
        },
        $unset: {
          lockToken: 1,
          leaseExpiresAt: 1,
          ...(exhausted ? { nextAttemptAt: 1 } : {}),
        },
      },
    ).exec();
    logger.error(
      { error, planId: job.planId.toString(), attempts: job.attempts },
      exhausted
        ? "Paystack subscription cancellation needs manual review"
        : "Paystack subscription cancellation failed and will be retried",
    );
    if (exhausted || job.attempts === 1) {
      try {
        await alertAdmins(job.planId, message);
      } catch (alertError) {
        logger.error(
          { error: alertError, planId: job.planId.toString() },
          "Could not create billing cancellation admin alert",
        );
      }
    }
  }
  return true;
}

export function startSubscriptionCancellationWorker(): void {
  let running = false;
  const ownerToken = randomUUID();

  const poll = async () => {
    if (running) return;
    running = true;
    try {
      if (!(await acquireWorkerLease(ownerToken))) return;
      for (let count = 0; count < 10; count += 1) {
        if (!(await processOneCancellation())) break;
        if (!(await renewWorkerLease(ownerToken))) return;
      }
    } catch (error) {
      logger.error({ error }, "Subscription cancellation worker failed");
    } finally {
      running = false;
    }
  };

  void poll();
  setInterval(() => void poll(), 30_000).unref();
}

export async function initializeSubscriptionCancellationPersistence(): Promise<void> {
  try {
    await SubscriptionCancellationOutbox.createCollection();
  } catch (error) {
    if ((error as { code?: number }).code !== 48) throw error;
  }
  await SubscriptionCancellationOutbox.createIndexes();
  await PaymentWorkerLease.createIndexes();
}

export async function enqueueApprovedServiceRequestCancellations(): Promise<number> {
  let queued = 0;
  const requests = ServiceRequest.find({
    status: { $in: [ServiceRequestStatus.APPROVED, ServiceRequestStatus.CLOSED] },
  })
    .select("_id plan")
    .cursor();

  for await (const request of requests) {
    const subscription = await Subscription.findOne({ plan: request.plan })
      .select("status")
      .exec();
    if (
      !subscription ||
      [SubscriptionStatus.CANCELLED, SubscriptionStatus.COMPLETED].includes(
        subscription.status,
      )
    ) {
      continue;
    }

    const existingJob = await SubscriptionCancellationOutbox.findOne({
      planId: request.plan,
    })
      .select("status")
      .lean()
      .exec();
    if (existingJob?.status === "Pending" || existingJob?.status === "Processing") {
      continue;
    }

    await requestSubscriptionCancellation(request.plan, request._id);
    queued += 1;
  }

  if (queued > 0) {
    logger.warn(
      { queued },
      "Queued Paystack subscription cancellations for previously approved service requests",
    );
  }
  return queued;
}
