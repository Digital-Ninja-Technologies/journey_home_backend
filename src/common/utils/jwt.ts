import jwt from "jsonwebtoken";
import { JwtPayload } from "../../modules/auth/dto/auth.dto";
import { env } from "../../config/application";

export function generateAccessToken(payload: JwtPayload) {
  return jwt.sign(payload, env.JWT_SECRET, {
    expiresIn: "1h",
  });
}

