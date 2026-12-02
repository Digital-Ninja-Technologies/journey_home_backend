import { createHash, randomUUID } from "crypto";
import { Types } from "mongoose";
import { AuthSession } from "../../modules/auth/models/auth-session.model";
import { IUser, UserRole } from "../../modules/auth/models/auth.model";
import { generateAccessToken, generateRefreshToken } from "./jwt";

export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function tokenClaims(user: IUser) {
  return {
    userId: user._id.toString(),
    email: user.email,
    role: user.role,
    isSuperAdmin: Boolean(user.isSuperAdmin || user.role === UserRole.SUPER_ADMIN),
    tokenVersion: user.tokenVersion || 0,
  };
}

export async function createRefreshSession(user: IUser): Promise<string> {
  const refreshToken = generateRefreshToken({
    ...tokenClaims(user),
    tokenType: "refresh",
    jti: randomUUID(),
  });
  await AuthSession.create({
    userId: user._id,
    tokenHash: tokenHash(refreshToken),
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
  });
  return refreshToken;
}

export async function isActiveRefreshSession(
  userId: string | Types.ObjectId,
  refreshToken: string,
): Promise<boolean> {
  return Boolean(
    await AuthSession.exists({
      userId,
      tokenHash: tokenHash(refreshToken),
      expiresAt: { $gt: new Date() },
    }),
  );
}

export function issueAccessToken(user: IUser): string {
  return generateAccessToken(tokenClaims(user));
}
