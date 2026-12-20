import mongoose, { Document, Schema, Types } from "mongoose";

export enum PaymentProvider {
  PAYSTACK = "paystack",
}

export enum PaymentPurpose {
  INITIAL = "initial_contribution",
  RECURRING = "recurring_contribution",
  CARD_UPDATE = "card_authorization_update",
}

export enum PaymentStatus {
  PENDING = "Pending",
  PROCESSING = "Processing",
  SUCCESSFUL = "Successful",
  FAILED = "Failed",
  CANCELLED = "Cancelled",
}

export interface IPayment extends Document {
  owner: Types.ObjectId;
  plan: Types.ObjectId;
  amount: number;
  currency: string;
  reference: string;
  providerReference?: string;
  provider: PaymentProvider;
  purpose: PaymentPurpose;
  status: PaymentStatus;
  billingCycle?: string;
  failureCode?: string;
  failureMessage?: string;
  providerTransactionId?: string;
  processedAt?: Date;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const PaymentSchema = new Schema<IPayment>(
  {
    owner: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    plan: {
      type: Schema.Types.ObjectId,
      ref: "Plan",
      required: true,
    },

    amount: { type: Number, required: true, min: 1 },

    currency: { type: String, required: true, uppercase: true },

    reference: { type: String, required: true, unique: true, index: true },

    // Reusable provider references are unique when present; most local attempts start without one.
    providerReference: { type: String, unique: true, sparse: true },

    provider: {
      type: String,
      enum: Object.values(PaymentProvider),
      default: PaymentProvider.PAYSTACK,
    },

    purpose: {
      type: String,
      enum: Object.values(PaymentPurpose),
      required: true,
    },

    status: {
      type: String,
      enum: Object.values(PaymentStatus),
      default: PaymentStatus.PENDING,
      index: true,
    },

    billingCycle: { type: String },

    // Attempt count belongs to the payment cycle; payment retries do not share notification retry state.
    metadata: { type: Schema.Types.Mixed },

    failureCode: { type: String },

    failureMessage: { type: String },

    providerTransactionId: { type: String },

    processedAt: { type: Date },

  },
  { timestamps: true },
);

PaymentSchema.index({ plan: 1, purpose: 1, billingCycle: 1, createdAt: 1 });
PaymentSchema.index({ purpose: 1, status: 1, updatedAt: -1 }, { name: "billing_status_updated" });
PaymentSchema.index({ "metadata.manualReconciliationRequired": 1, updatedAt: -1 }, { name: "payment_manual_reconciliation" });

export const Payment = mongoose.model<IPayment>("Payment", PaymentSchema);
