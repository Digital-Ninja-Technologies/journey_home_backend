import { PaystackTransactionData } from "./paystack.service";

export type PaymentFailureCategory =
  | "expired_card"
  | "insufficient_funds"
  | "authorization_invalid"
  | "card_restricted"
  | "card_declined"
  | "fraud_check"
  | "temporary_processor_issue"
  | "payment_failed";

export interface PaymentFailureClassification {
  category: PaymentFailureCategory;
  providerCode?: string;
  providerMessage?: string;
  requiresCardUpdate: boolean;
  retryAfterMs?: number;
  customerMessage: string;
}

export function classifyPaymentFailure(
  data: PaystackTransactionData,
): PaymentFailureClassification {
  const gatewayCode = normalize(data.gateway_response_code);
  const errorCode = normalize(data.provider_error_code);
  const message = data.gateway_response || data.message || "";
  const normalizedMessage = String(message).trim().toLowerCase();
  const processorCode = String(data.response_code || "").trim();
  const providerCode =
    data.provider_error_code || data.gateway_response_code || processorCode || undefined;

  if (
    gatewayCode === "expired_card" ||
    ["33", "54", "101"].includes(processorCode) ||
    normalizedMessage.includes("expired card") ||
    normalizedMessage.includes("card has expired")
  ) {
    return {
      category: "expired_card",
      providerCode,
      providerMessage: message,
      requiresCardUpdate: true,
      customerMessage:
        "Your saved card has expired. Update your payment method to continue. Automatic collection is paused until you add a valid card.",
    };
  }

  if (
    gatewayCode === "insufficient_funds" ||
    processorCode === "51" ||
    normalizedMessage.includes("insufficient funds")
  ) {
    return {
      category: "insufficient_funds",
      providerCode,
      providerMessage: message,
      requiresCardUpdate: false,
      customerMessage:
        "Your bank reported insufficient funds. Please fund the account or update your payment method.",
    };
  }

  if (
    ["invalid_authorization", "authorization_code_invalid"].includes(errorCode) ||
    normalizedMessage.includes("authorization code is invalid") ||
    normalizedMessage.includes("authorization may be inactive") ||
    normalizedMessage.includes("email address does not match authorization")
  ) {
    return {
      category: "authorization_invalid",
      providerCode,
      providerMessage: message,
      requiresCardUpdate: true,
      customerMessage:
        "Your saved card authorization is no longer valid. Update your payment method to continue. Automatic collection is paused until you add a valid card.",
    };
  }

  if (
    [
      "pickup_card",
      "pickup_card_special",
      "pickup_lost_card",
      "pickup_stolen_card",
      "restricted_card",
      "card_blocked_first_use",
    ].includes(gatewayCode) ||
    ["04", "07", "36", "41", "43", "62", "78", "200"].includes(processorCode) ||
    normalizedMessage.includes("card has been blocked") ||
    normalizedMessage.includes("card was reported as lost") ||
    normalizedMessage.includes("card was reported as stolen")
  ) {
    return {
      category: "card_restricted",
      providerCode,
      providerMessage: message,
      requiresCardUpdate: true,
      customerMessage:
        "Your bank did not allow this card to be charged. Please contact your bank or update your payment method. Automatic collection is paused until you add a valid card.",
    };
  }

  if (
    gatewayCode === "suspected_fraud" ||
    ["34", "59"].includes(processorCode) ||
    normalizedMessage.includes("denied by fraud system") ||
    normalizedMessage.includes("fraud system")
  ) {
    return {
      category: "fraud_check",
      providerCode,
      providerMessage: message,
      requiresCardUpdate: false,
      retryAfterMs: 24 * 60 * 60 * 1000,
      customerMessage:
        "Paystack's security checks blocked this payment. Please contact your bank or support if you believe this is an error.",
    };
  }

  if (
    [
      "processing_error",
      "issuer_or_switch_inoperative",
      "system_malfunction",
      "transaction_timeout",
      "bank_unavailable",
    ].includes(gatewayCode) ||
    ["06", "68", "80", "91", "96", "97", "911", "912"].includes(processorCode)
  ) {
    return {
      category: "temporary_processor_issue",
      providerCode,
      providerMessage: message,
      requiresCardUpdate: false,
      customerMessage:
        "The payment processor could not complete this charge.",
    };
  }

  if (
    [
      "do_not_honor",
      "declined",
      "refer_to_card_issuer",
      "refer_to_card_issuer_special",
    ].includes(gatewayCode) ||
    ["01", "02", "05", "100"].includes(processorCode) ||
    normalizedMessage === "declined"
  ) {
    return {
      category: "card_declined",
      providerCode,
      providerMessage: message,
      requiresCardUpdate: false,
      customerMessage:
        "Your bank declined this payment. Please contact your bank or update your payment method.",
    };
  }

  return {
    category: "payment_failed",
    providerCode,
    providerMessage: message,
    requiresCardUpdate: false,
    customerMessage:
      "Please check your payment method.",
  };
}

function normalize(value?: string): string {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}
