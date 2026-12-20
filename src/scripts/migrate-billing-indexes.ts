import dotenv from "dotenv";
dotenv.config();

import mongoose from "mongoose";
import dbConnect from "../config/database";
import { BillingRepository } from "../modules/payments/repositories/billing.repository";

async function main() {
  await dbConnect();
  await new BillingRepository().migrateIndexes();
  console.log("Billing indexes are ready.");
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error("Billing index migration failed:", error);
  await mongoose.disconnect();
  process.exit(1);
});
