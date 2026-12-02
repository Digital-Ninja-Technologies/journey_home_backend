import mongoose, { Document, Schema, Types } from "mongoose";

export type SubscriptionCancellationStatus =
  | "Pending"
  | "Processing"
  | "Failed"
  | "Processed"
  | "Exhausted";

export interface ISubscriptionCancellationOutbox extends Document {
  planId: Types.ObjectId;
  serviceRequestId: Types.ObjectId;
  requestedAt: Date;
  status: SubscriptionCancellationStatus;
  attempts: number;
  nextAttemptAt?: Date;
  lockToken?: string;
  leaseExpiresAt?: Date;
  lastError?: string;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<ISubscriptionCancellationOutbox>(
  {
    planId: { type: Schema.Types.ObjectId, required: true, unique: true },
    serviceRequestId: {
      type: Schema.Types.ObjectId,
      ref: "ServiceRequest",
      required: true,
      index: true,
    },
    requestedAt: { type: Date, required: true, index: true },
    status: {
      type: String,
      enum: ["Pending", "Processing", "Failed", "Processed", "Exhausted"],
      default: "Pending",
      required: true,
      index: true,
    },
    attempts: { type: Number, default: 0, required: true },
    nextAttemptAt: { type: Date, index: true },
    lockToken: { type: String },
    leaseExpiresAt: { type: Date, index: true },
    lastError: { type: String },
    completedAt: { type: Date },
  },
  { timestamps: true },
);

schema.index({ status: 1, nextAttemptAt: 1, createdAt: 1 });

export const SubscriptionCancellationOutbox =
  mongoose.model<ISubscriptionCancellationOutbox>(
    "SubscriptionCancellationOutbox",
    schema,
  );
