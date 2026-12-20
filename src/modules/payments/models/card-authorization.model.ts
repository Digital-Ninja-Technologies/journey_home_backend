import mongoose, { Schema, Types } from "mongoose";

// The authorization code is encrypted at rest and never returned through API serializers.
export interface ICardAuthorization {
  owner: Types.ObjectId;
  email: string;
  customerCode?: string;
  authorizationCodeEncrypted: string;
  reusable: boolean;
  channel: string;
  signature?: string;
  cardType?: string;
  last4?: string;
  expMonth?: string;
  expYear?: string;
  providerDetails?: Record<string, unknown>;
  active: boolean;
  updatedAt: Date;
}
const schema = new Schema<ICardAuthorization>(
  {
    owner: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
    },

    email: { type: String, required: true },
    customerCode: String,

    authorizationCodeEncrypted: { type: String, required: true, select: false },

    reusable: { type: Boolean, required: true },

    channel: { type: String, required: true },

    signature: String,

    cardType: String,

    last4: String,

    expMonth: String,

    expYear: String,
    // Keep provider authorization context while the actual authorization code remains encrypted separately.
    providerDetails: { type: Schema.Types.Mixed },
    
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);
export const CardAuthorization = mongoose.model<ICardAuthorization>(
  "CardAuthorization",
  schema,
);
