import mongoose, { Document, Schema, Types } from "mongoose";

export enum NotificationEvent {
  PLAN_CREATED = "PlanCreated",
  INITIAL_PAYMENT_SUCCESS = "InitialPaymentSuccess",
  INITIAL_PAYMENT_FAILURE = "InitialPaymentFailure",
  RECURRING_PAYMENT_SUCCESS = "RecurringPaymentSuccess",
  RECURRING_PAYMENT_FAILURE = "RecurringPaymentFailure",
  RECURRING_PAYMENT_ACTION_REQUIRED = "RecurringPaymentActionRequired",
  UPCOMING_CONTRIBUTION = "UpcomingContribution",
  GRACE_PERIOD_STARTED = "GracePeriodStarted",
  PAYMENT_OVERDUE = "PaymentOverdue",
  PAYMENT_RECOVERY_SUCCESS = "PaymentRecoverySuccess",
  PAYMENT_METHOD_EXPIRING = "PaymentMethodExpiring",
  PAYMENT_METHOD_UPDATE_REQUIRED = "PaymentMethodUpdateRequired",
  SERVICE_REQUEST_RECEIVED = "ServiceRequestReceived",
  SERVICE_DOCUMENTS_APPROVED = "ServiceDocumentsApproved",
  SERVICE_DOCUMENTS_REJECTED = "ServiceDocumentsRejected",
  SERVICE_REQUEST_APPROVED = "ServiceRequestApproved",
  SERVICE_REQUEST_REJECTED = "ServiceRequestRejected",
  SERVICE_MORE_INFO_REQUIRED = "ServiceMoreInfoRequired",
  SERVICE_PROVIDER_ASSIGNED = "ServiceProviderAssigned",
  SERVICE_SCHEDULED = "ServiceScheduled",
  SERVICE_COMPLETED = "ServiceCompleted",
  PRODUCT_NEWS_OFFERS = "ProductNewsOffers",
  ADMIN_PLAN_CREATED = "AdminPlanCreated",
  ADMIN_SERVICE_REQUEST_CREATED = "AdminServiceRequestCreated",
  ADMIN_SERVICE_DOCUMENT_SUBMITTED = "AdminServiceDocumentSubmitted",
  ADMIN_CONTACT_SUBMITTED = "AdminContactSubmitted",
  ADMIN_BILLING_CANCELLATION_ISSUE = "AdminBillingCancellationIssue",
}

export enum NotificationChannel {
  IN_APP = "in_app",
  EMAIL = "email",
}

export const ADMIN_NOTIFICATION_EVENTS: NotificationEvent[] = [
  NotificationEvent.ADMIN_PLAN_CREATED,
  NotificationEvent.ADMIN_SERVICE_REQUEST_CREATED,
  NotificationEvent.ADMIN_SERVICE_DOCUMENT_SUBMITTED,
  NotificationEvent.ADMIN_CONTACT_SUBMITTED,
  NotificationEvent.ADMIN_BILLING_CANCELLATION_ISSUE,
];

export interface INotification extends Document {
  userId: Types.ObjectId;
  title: string;
  message: string;
  event: NotificationEvent;
  dedupeKey: string;
  actionUrl?: string;
  actionLabel?: string;
  channel: NotificationChannel;
  isRead: boolean;
  createdAt: Date;
}

const NotificationSchema = new Schema<INotification>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    message: { type: String, required: true, trim: true, maxlength: 2000 },
    event: { type: String, enum: Object.values(NotificationEvent), required: true },
    dedupeKey: { type: String, required: true, unique: true },
    actionUrl: { type: String },
    actionLabel: { type: String },
    channel: { type: String, enum: Object.values(NotificationChannel), required: true, default: NotificationChannel.IN_APP },
    isRead: { type: Boolean, default: false, index: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

NotificationSchema.index({ userId: 1, createdAt: -1 });
NotificationSchema.index({ userId: 1, isRead: 1, createdAt: -1 });
NotificationSchema.index({ userId: 1, title: 1, createdAt: -1 });

export const Notification = mongoose.model<INotification>("Notification", NotificationSchema);
