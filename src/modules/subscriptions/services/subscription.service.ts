import { NotFoundError } from "../../../common/errors/NotFoundError";
import { SubscriptionRepository } from "../repositories/subscription.repository";
import { ISubscription } from "../models/subscription.model";
import { SubscriptionStatus } from "../models/subscription.model";
import { BadRequestError } from "../../../common/errors/BadRequestError";
import { PaystackService } from "../../payments/services/paystack.service";
export class SubscriptionService {
  private repository = new SubscriptionRepository();
  list(ownerId: string): Promise<ISubscription[]> {
    return this.repository.listForOwner(ownerId);
  }
  
  async get(id: string, ownerId: string): Promise<ISubscription> {
    const subscription = await this.repository.findByIdForOwner(id, ownerId);
    if (!subscription) throw new NotFoundError("Subscription not found");
    return subscription;
  }

  async createPaymentMethodUpdateLink(
    id: string,
    ownerId: string,
  ): Promise<{ url: string }> {
    // Resolve by both subscription ID and owner so callers cannot request another customer's Paystack link.
    const subscription = await this.repository.findByIdForOwner(id, ownerId);
    if (!subscription) throw new NotFoundError("Subscription not found");

    // Paystack needs a provider subscription code, which is attached after subscription.create arrives.
    if (!subscription.providerSubscriptionCode) {
      throw new BadRequestError(
        "Payment method update is not available until the subscription is linked with Paystack",
      );
    }
    const canUpdatePaymentMethod =
      subscription.status === SubscriptionStatus.ACTIVE ||
      subscription.status === SubscriptionStatus.ATTENTION ||
      subscription.status === SubscriptionStatus.NON_RENEWING;
    if (!canUpdatePaymentMethod) {
      throw new BadRequestError(
        "Payment method cannot be updated for this subscription status",
      );
    }

    // Return Paystack's hosted page; Journey Home never receives or stores raw card details.
    const url = await new PaystackService().getSubscriptionManageLink(
      subscription.providerSubscriptionCode,
    );
    return { url };
  }
}
