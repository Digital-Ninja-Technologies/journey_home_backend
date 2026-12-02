import { CookieOptions, Response } from "express";
import { env } from "../../config/application";
import { REFRESH_TOKEN_TTL_MS } from "./auth-session";

export const refreshCookieName = "journey_home_refresh";

const refreshCookieOptions: CookieOptions = {
  httpOnly: true,
  secure: env.NODE_ENV === "production",
  sameSite: env.NODE_ENV === "production" ? "none" : "lax",
  path: "/api/v1",
  maxAge: REFRESH_TOKEN_TTL_MS,
};

export function setRefreshCookie(res: Response, token: string): void {
  res.cookie(refreshCookieName, token, refreshCookieOptions);
}

export function clearRefreshCookie(res: Response): void {
  res.clearCookie(refreshCookieName, refreshCookieOptions);
}
