import { emailLayout, escapeHtml } from "./email-layout.template";

export function notificationEmailTemplate(input: { name: string; title: string; message: string; actionUrl?: string; actionLabel?: string }): string {
  const action = input.actionUrl
    ? `<p style="margin:24px 0"><a href="${escapeHtml(input.actionUrl)}" style="display:inline-block;padding:12px 18px;border-radius:6px;background:#243b32;color:#ffffff;text-decoration:none">${escapeHtml(input.actionLabel || "Continue")}</a></p>`
    : "";
  return emailLayout(input.title, `<p>Hello ${escapeHtml(input.name)},</p><p>${escapeHtml(input.message)}</p>${action}<p style="color:#6b6762;font-size:13px">You can view this update in your Journey Home notifications.</p>`);
}
