import {
  Subscription,
  ISubscription,
  SubscriptionStatus,
} from "../models/subscription.model";
import { ClientSession, Types } from "mongoose";
export class SubscriptionRepository {
  create(data: Partial<ISubscription>) {
    return Subscription.create(data);
  }

  findByPlan(plan: Types.ObjectId | string, session?: ClientSession) {
    return Subscription.findOne({ plan }).session(session || null).exec();
  }

  findPendingForOwnerPlan(
    owner: Types.ObjectId | string,
    plan: Types.ObjectId | string,
  ) {
    return Subscription.findOne({
      owner,
      plan,
      status: SubscriptionStatus.PENDING,
    }).exec();
  }

  findUnlinkedForOwnerPlanCode(
    owner: Types.ObjectId | string,
    providerPlanCode: string,
  ) {
    return Subscription.find({
      owner,
      providerPlanCode,
      // A successful charge can activate the local row before subscription.create is processed.
      // Include Active rows, but only when no Paystack subscription has been attached yet.
      status: { $in: [SubscriptionStatus.PENDING, SubscriptionStatus.ACTIVE] },
      $or: [
        { providerSubscriptionCode: { $exists: false } },
        { providerSubscriptionCode: null },
      ],
    }).exec();
  }

  findOtherPendingForOwnerPlanCode(
    owner: Types.ObjectId | string,
    providerPlanCode: string,
    plan: Types.ObjectId | string,
  ) {
    return Subscription.findOne({
      owner,
      providerPlanCode,
      plan: { $ne: plan },
      status: SubscriptionStatus.PENDING,
    }).exec();
  }

  findByProviderCode(code: string) {
    return Subscription.findOne({ providerSubscriptionCode: code }).exec();
  }

  attachProvider(data: {
    id: Types.ObjectId;
    code: string;
    customerCode?: string;
    nextPaymentDate?: Date;
    startedAt?: Date;
  }) {
    return Subscription.findOneAndUpdate(
      {
        _id: data.id,
        // Do not let a late or duplicate event replace another Paystack subscription link.
        $or: [
          { providerSubscriptionCode: { $exists: false } },
          { providerSubscriptionCode: null },
          { providerSubscriptionCode: data.code },
        ],
      },
      {
        $set: {
          providerSubscriptionCode: data.code,
          providerCustomerCode: data.customerCode,
          status: SubscriptionStatus.ACTIVE,
          nextPaymentDate: data.nextPaymentDate,
          startedAt: data.startedAt || new Date(),
        },
      },
      { returnDocument: "after" },
    ).exec();
  }

  setActive(subscription: ISubscription, fields: Partial<ISubscription>) {
    Object.assign(subscription, fields, { status: SubscriptionStatus.ACTIVE });
    return subscription.save();
  }

  listForOwner(owner: string) {
    return Subscription.find({ owner }).sort({ createdAt: -1 }).exec();
  }

  findByIdForOwner(id: string, owner: string) {
    return Subscription.findOne({ _id: id, owner }).exec();
  }

  listReminders(date: Date) {
    return Subscription.find({
      status: SubscriptionStatus.ACTIVE,
      nextPaymentDate: date,
    })
      .populate("owner", "email name")
      .populate("plan", "packageDetails amount currency")
      .exec();
  }
  
  listRemindersBetween(start: Date, end: Date) {
    return Subscription.find({
      status: SubscriptionStatus.ACTIVE,
      nextPaymentDate: { $gte: start, $lt: end },
    })
      .populate("owner", "email name")
      .populate("plan", "packageDetails amount currency")
      .exec();
  }
}
