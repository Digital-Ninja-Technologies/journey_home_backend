import { Request, Response, NextFunction } from "express";
import jwt, { TokenExpiredError } from "jsonwebtoken";
import { Types } from "mongoose";
import { env } from "../../config/application";
import { User } from "../../modules/auth/models/auth.model";
import { UserRole } from "../../modules/auth/models/auth.model";
import { logger } from "../../common/logger/logger";
import { verifyRefreshToken } from "../../common/utils/jwt";
import { issueAccessToken, isActiveRefreshSession } from "../../common/utils/auth-session";
import { refreshCookieName, setRefreshCookie } from "../../common/utils/auth-cookie";

// Extend Express Request to include user
declare global {
  namespace Express {
    interface Request {
      user?: {
        userId: string;
        email: string;
        role: UserRole;
        isSuperAdmin?: boolean;
      };
    }
  }
}

export interface TokenPayload {
  userId: string;
  email: string;
  role: UserRole;
  isSuperAdmin?: boolean;
  tokenVersion?: number;
}

interface AuthenticatedUser {
  _id: Types.ObjectId;
  role: UserRole;
  email: string;
  isSuperAdmin: boolean;
  isEmailVerified: boolean;
  tokenVersion?: number;
}

export async function authRequired(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader) {
    res.status(401).json({ success: false, message: "Token not found" });
    return;
  }

  if (!authHeader.startsWith("Bearer ")) {
    res
      .status(401)
      .json({ success: false, message: "Invalid authorization format" });
    return;
  }

  const token = authHeader.substring(7);
  if (!token) {
    res.status(401).json({ success: false, message: "Token not found" });
    return;
  }

  try {
    let decoded: TokenPayload;
    let user: AuthenticatedUser | null;
    try {
      decoded = jwt.verify(token, env.JWT_SECRET) as TokenPayload;
      user = await User.findById(decoded.userId)
        .select("_id role email isSuperAdmin isEmailVerified tokenVersion")
        .lean();
    } catch (error) {
      if (!(error instanceof TokenExpiredError)) throw error;
      const refreshToken = req.cookies?.[refreshCookieName];
      if (typeof refreshToken !== "string") throw error;

      const refresh = verifyRefreshToken(refreshToken);
      if (refresh.tokenType !== "refresh") throw error;
      user = await User.findById(refresh.userId)
        .select("_id role email isSuperAdmin isEmailVerified tokenVersion")
        .lean();
      if (
        !user ||
        (refresh.tokenVersion ?? 0) !== (user.tokenVersion || 0) ||
        !(await isActiveRefreshSession(user._id, refreshToken))
      ) throw error;

      decoded = {
        userId: user._id.toString(),
        email: user.email,
        role: user.role,
        tokenVersion: user.tokenVersion || 0,
      };
      setRefreshCookie(res, refreshToken);
      res.setHeader("X-Access-Token", issueAccessToken(user));
    }

    if (!user) {
      res.status(401).json({ success: false, message: "User not found" });
      return;
    }
    if ((decoded.tokenVersion ?? 0) !== (user.tokenVersion || 0)) {
      res.status(401).json({ success: false, message: "Session expired; please log in again" });
      return;
    }
    if (user.isEmailVerified === false) {
      res.status(403).json({ success: false, message: "Verify your email before accessing protected resources" });
      return;
    }

    req.user = {
      userId: decoded.userId,
      email: user.email,
      role: user.role,
      isSuperAdmin: Boolean(user.isSuperAdmin || user.role === UserRole.SUPER_ADMIN),
    };
    next();
  } catch (error) {
    logger.warn({ err: error }, "JWT verification failed");
    res.status(401).json({ success: false, message: "Invalid token" });
  }
}

export function requireRole(roles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }
    const hasPermission =
      roles.includes(req.user.role) ||
      req.user.isSuperAdmin ||
      req.user.role === UserRole.SUPER_ADMIN;
    if (!hasPermission) {
      res
        .status(403)
        .json({ success: false, message: "Insufficient permissions" });
      return;
    }
    next();
  };
}

export function requireSuperAdmin(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!req.user) {
    res.status(401).json({ success: false, message: "Unauthorized" });
    return;
  }
  if (!req.user.isSuperAdmin && req.user.role !== UserRole.SUPER_ADMIN) {
    res
      .status(403)
      .json({ success: false, message: "Unauthorized to perform action" });
    return;
  }
  next();
}

export function requireAdmin(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!req.user) {
    res.status(401).json({ success: false, message: "Unauthorized" });
    return;
  }
  if (req.user.role !== UserRole.ADMIN && req.user.role !== UserRole.SUPER_ADMIN) {
    res
      .status(403)
      .json({ success: false, message: "Unauthorized to perform action" });
    return;
  }
  next();
}
