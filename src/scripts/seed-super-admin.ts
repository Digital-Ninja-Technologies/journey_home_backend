import dotenv from "dotenv";
dotenv.config();

import mongoose from "mongoose";
import dbConnect from "../config/database";
import { hashPassword } from "../common/utils/password";
import { User, UserRole } from "../modules/auth/models/auth.model";

async function main(): Promise<void> {
  const email = process.env.SUPER_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.SUPER_ADMIN_PASSWORD;
  const name = process.env.SUPER_ADMIN_NAME?.trim();

  if (!email) throw new Error("SUPER_ADMIN_EMAIL must be set");

  await dbConnect();

  try {
    const existing = await User.findOne({ email });

    if (existing) {
      existing.role = UserRole.SUPER_ADMIN;
      existing.isSuperAdmin = true;
      existing.isEmailVerified = true;
      if (name) existing.name = name;
      await existing.save();
      console.log(`Promoted ${email} to super admin.`);
      return;
    }

    if (!password) {
      throw new Error("SUPER_ADMIN_PASSWORD must be set when creating a new super admin");
    }
    if (password.length < 8) {
      throw new Error("SUPER_ADMIN_PASSWORD must be at least 8 characters long");
    }

    await User.create({
      email,
      name: name || email.split("@")[0],
      passwordHash: await hashPassword(password),
      role: UserRole.SUPER_ADMIN,
      isSuperAdmin: true,
      isEmailVerified: true,
    });
    console.log(`Created super admin ${email}.`);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error: unknown) => {
  console.error("Failed to seed super admin:", error);
  process.exitCode = 1;
});
