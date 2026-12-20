import { EmailService } from "../../../common/services/email.service";
import { BadRequestError } from "../../../common/errors/BadRequestError";
import { NotFoundError } from "../../../common/errors/NotFoundError";
import {
  PageOptions,
  pageResult,
  PaginatedResult,
} from "../../../common/utils/pagination";
import { Types } from "mongoose";
import { notificationEmailTemplate } from "../../auth/templates/notification-email.template";
import { NotificationEvent, INotification, ADMIN_NOTIFICATION_EVENTS } from "../models/notification.model";
import {
  NotificationFilters,
  NotificationRepository,
} from "../repositories/notification.repository";

export interface NotificationContent {
  userId: string;
  event: NotificationEvent;
  dedupeKey: string;
  title?: string;
  message?: string;
  emailHtml?: string;
  actionUrl?: string;
  actionLabel?: string;
}

export interface NotificationListResult extends PaginatedResult<INotification> {
  counts: { totalNotifications: number; totalUnreadNotifications: number };
}

export type EmailNotificationResult = "sent" | "skipped" | "failed";

const eventCopy: Record<NotificationEvent, { title: string; message: string }> =
  {
    [NotificationEvent.PLAN_CREATED]: {
      title: "Plan created",
      message: "Your plan has been created and is ready for the next step.",
    },
    [NotificationEvent.INITIAL_PAYMENT_SUCCESS]: {
      title: "Initial payment confirmed",
      message:
        "Your initial plan contribution was confirmed and coverage is now active.",
    },
    [NotificationEvent.INITIAL_PAYMENT_FAILURE]: {
      title: "Initial payment not completed",
      message:
        "We could not confirm your initial plan contribution. Please review the payment status and try again.",
    },
    [NotificationEvent.RECURRING_PAYMENT_SUCCESS]: {
      title: "Contribution received",
      message: "Your scheduled plan contribution was received successfully.",
    },
    [NotificationEvent.RECURRING_PAYMENT_FAILURE]: {
      title: "Contribution could not be collected",
      message:
        "Paystack could not collect your scheduled contribution. Please check your payment method or contact support.",
    },
    [NotificationEvent.RECURRING_PAYMENT_ACTION_REQUIRED]: {
      title: "Authorize your scheduled payment",
      message:
        "Your bank needs you to approve a scheduled card payment. Complete the secure Paystack authorization to finish it.",
    },
    [NotificationEvent.UPCOMING_CONTRIBUTION]: {
      title: "Upcoming contribution",
      message:
        "Your next plan contribution is coming up. Paystack will handle the collection on the scheduled date.",
    },
    [NotificationEvent.GRACE_PERIOD_STARTED]: {
      title: "Payment support period started",
      message:
        "A payment support period has started for your plan. Please review your account or contact support for help.",
    },
    [NotificationEvent.PAYMENT_OVERDUE]: {
      title: "Plan payment needs attention",
      message:
        "A plan contribution is overdue. Please review your payment status or contact support.",
    },
    [NotificationEvent.PAYMENT_RECOVERY_SUCCESS]: {
      title: "Plan payments are up to date",
      message:
        "A contribution was received and your plan payment status has been updated.",
    },
    [NotificationEvent.PAYMENT_METHOD_EXPIRING]: {
      title: "Payment card expiring soon",
      message:
        "The card saved for your subscription is due to expire soon. Update your payment method to avoid an interruption.",
    },
    [NotificationEvent.PAYMENT_METHOD_UPDATE_REQUIRED]: {
      title: "Payment method needs attention",
      message:
        "We could not collect a scheduled contribution. Update your payment method to keep your subscription current.",
    },
    [NotificationEvent.SERVICE_REQUEST_RECEIVED]: {
      title: "Service request received",
      message:
        "We received your service request. Our team will review the details and documents.",
    },
    [NotificationEvent.SERVICE_DOCUMENTS_APPROVED]: {
      title: "Documents approved",
      message:
        "The documents for your service request have been reviewed and approved.",
    },
    [NotificationEvent.SERVICE_DOCUMENTS_REJECTED]: {
      title: "Document update needed",
      message:
        "One or more documents need to be replaced. Please review the request details and upload a clearer or correct document.",
    },
    [NotificationEvent.SERVICE_REQUEST_APPROVED]: {
      title: "Service request approved",
      message:
        "Your service request has been approved. Our team will share the next steps with you.",
    },
    [NotificationEvent.SERVICE_REQUEST_REJECTED]: {
      title: "Service request declined",
      message:
        "Your service request was declined. Review the reason in your request details or contact support.",
    },
    [NotificationEvent.SERVICE_MORE_INFO_REQUIRED]: {
      title: "More information required",
      message:
        "Our team needs additional information before continuing with your service request. Review the request for details.",
    },
    [NotificationEvent.SERVICE_PROVIDER_ASSIGNED]: {
      title: "Service provider assigned",
      message:
        "A provider has been assigned to your service request. We will share relevant service details with you.",
    },
    [NotificationEvent.SERVICE_SCHEDULED]: {
      title: "Service scheduled",
      message:
        "Your requested service has been scheduled. Review your request for the confirmed details.",
    },
    [NotificationEvent.SERVICE_COMPLETED]: {
      title: "Service completed",
      message:
        "Your requested service has been marked complete. Contact support if you need any follow-up.",
    },
    [NotificationEvent.PRODUCT_NEWS_OFFERS]: {
      title: "Product news and offers",
      message: "See the latest Journey Home packages and features.",
    },
    [NotificationEvent.ADMIN_PLAN_CREATED]: {
      title: "New plan created",
      message: "A new plan has been created on the platform.",
    },
    [NotificationEvent.ADMIN_SERVICE_REQUEST_CREATED]: {
      title: "New service request",
      message: "A user just requested a service",
    },
    [NotificationEvent.ADMIN_SERVICE_DOCUMENT_SUBMITTED]: {
      title: "Service document submitted",
      message: "A document has been submitted for a service request.",
    },
    [NotificationEvent.ADMIN_CONTACT_SUBMITTED]: {
      title: "New contact message",
      message: "A new contact message has been received",
    },
    [NotificationEvent.ADMIN_BILLING_CANCELLATION_ISSUE]: {
      title: "Billing cancellation needs review",
      message: "A Paystack subscription cancellation needs staff attention.",
    },
  };

export class NotificationService {
  private repository = new NotificationRepository();

  async sendEmailNotification(content: NotificationContent): Promise<boolean> {
    return (await this.sendEmailNotificationWithResult(content)) === "sent";
  }

  async sendEmailNotificationWithResult(
    content: NotificationContent,
  ): Promise<EmailNotificationResult> {
    const user = await this.repository.findUserContact(content.userId);
    if (!user?.email) return "skipped";
    const preferenceRecord = await this.repository.getUserPreferences(
      content.userId,
    );
    const prefs = preferenceRecord?.notificationPreferences;
    const paymentEvents = [
      NotificationEvent.UPCOMING_CONTRIBUTION,
      NotificationEvent.INITIAL_PAYMENT_SUCCESS,
      NotificationEvent.INITIAL_PAYMENT_FAILURE,
      NotificationEvent.RECURRING_PAYMENT_SUCCESS,
      NotificationEvent.RECURRING_PAYMENT_FAILURE,
      NotificationEvent.RECURRING_PAYMENT_ACTION_REQUIRED,
      NotificationEvent.PAYMENT_OVERDUE,
      NotificationEvent.GRACE_PERIOD_STARTED,
      NotificationEvent.PAYMENT_RECOVERY_SUCCESS,
    ];
    // Card-expiry and payment-method-recovery notices intentionally bypass reminder preferences because billing action is required.
    const serviceEvents = Object.values(NotificationEvent).filter((event) =>
      event.startsWith("Service"),
    );
    if (
      prefs &&
      ((paymentEvents.includes(content.event) && !prefs.paymentReminders) ||
        (content.event === NotificationEvent.PAYMENT_OVERDUE &&
          !prefs.deficitAlerts) ||
        (serviceEvents.includes(content.event) &&
          !prefs.serviceRequestUpdates) ||
        (content.event === NotificationEvent.PRODUCT_NEWS_OFFERS &&
          !prefs.productNewsOffers))
    )
      return "skipped";
    const { title, message } = this.resolveContent(content);
    const sent = await new EmailService().sendEmail(
      user.email,
      `Journey Home: ${title}`,
      content.emailHtml ||
        notificationEmailTemplate({
          name: user.name || "there",
          title,
          message,
          actionUrl: content.actionUrl,
          actionLabel: content.actionLabel,
        }),
    );
    return sent ? "sent" : "failed";
  }

  async createInAppNotification(
    content: NotificationContent,
  ): Promise<INotification> {
    const { title, message } = this.resolveContent(content);
    return this.repository.createInApp({
      userId: content.userId,
      event: content.event,
      dedupeKey: content.dedupeKey,
      title,
      message,
      actionUrl: content.actionUrl,
      actionLabel: content.actionLabel,
    });
  }

  /** Sends email first (without persisting an email record), then creates the durable in-app notification. */
  async notifyUser(content: NotificationContent): Promise<INotification> {
    const existing = await this.repository.findByDedupeKey(content.dedupeKey);
    if (existing) {
      return this.createInAppNotification(content);
    }
    await this.sendEmailNotification(content);
    return this.createInAppNotification(content);
  }

  async notifyAdmins(content: Omit<NotificationContent, "userId">): Promise<void> {
    const adminIds = await this.repository.findAdminIds();
    await Promise.all(adminIds.map((adminId) => this.createInAppNotification({
      ...content,
      userId: adminId,
      dedupeKey: `${content.dedupeKey}:${adminId}`,
    })));
  }

  async listForOwner(
    userId: string,
    options: PageOptions,
    filters: NotificationFilters,
  ): Promise<NotificationListResult> {
    const result = await this.repository.listForOwner(userId, options, filters);
    return {
      ...pageResult(result.items, result.filteredTotal, options),
      counts: {
        totalNotifications: result.totalNotifications,
        totalUnreadNotifications: result.totalUnreadNotifications,
      },
    };
  }

  async listAdminNotifications(
    userId: string,
    options: PageOptions,
    filters: Omit<NotificationFilters, "events">,
  ): Promise<NotificationListResult> {
    const result = await this.repository.listForOwner(userId, options, {
      ...filters,
      events: ADMIN_NOTIFICATION_EVENTS,
    });
    return {
      ...pageResult(result.items, result.filteredTotal, options),
      counts: {
        totalNotifications: result.totalNotifications,
        totalUnreadNotifications: result.totalUnreadNotifications,
      },
    };
  }

  async markRead(id: string, userId: string): Promise<INotification | null> {
    if (!Types.ObjectId.isValid(id))
      throw new BadRequestError("Invalid notification id");

    const notification = await this.repository.markReadForOwner(id, userId);

    if (!notification) throw new NotFoundError("Notification not found");

    return notification;
  }

  async delete(id: string, userId: string): Promise<INotification | null> {
    if (!Types.ObjectId.isValid(id))
      throw new BadRequestError("Invalid notification id");

    const notification = await this.repository.deleteForOwner(id, userId);

    if (!notification) throw new NotFoundError("Notification not found");

    return notification;
  }

  private resolveContent(content: NotificationContent): {
    title: string;
    message: string;
  } {
    const defaults = eventCopy[content.event];
    return {
      title: content.title?.trim() || defaults.title,
      message: content.message?.trim() || defaults.message,
    };
  }
}
