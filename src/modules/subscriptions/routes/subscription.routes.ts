import { Router } from "express";
import { authRequired } from "../../../api/middlewares/auth";
import { SubscriptionController } from "../controllers/subscription.controller";
import { createRateLimiter } from "../../../api/middlewares/rateLimit";
const router = Router();
const controller = new SubscriptionController();
router.use(authRequired);
router.get("/", controller.list);

router.post(
  "/:id/payment-method/update-link",
  createRateLimiter(
    5,
    15 * 60 * 1000,
    "Too many payment method update requests. Please try again later.",
  ),
  controller.updatePaymentMethodLink,
);

router.get("/:id", controller.get);
export default router;
