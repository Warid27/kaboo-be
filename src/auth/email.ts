type EmailType = 'signup' | 'login';

/**
 * Best-effort security email. Always resolves — send failure must NOT block auth.
 * Contract: if the email provider is not configured, silently succeeds.
 */
export async function sendSecurityEmail(
  type: EmailType,
  to: string
): Promise<void> {
  try {
    // TODO: integrate email provider (Resend, Postmark, etc.)
    // For now: log only. The contract is "best-effort, never fails."
    console.log(`[email:${type}] security notification to ${to} (stub — no provider configured)`);
  } catch (err) {
    // Swallow — send failure must still count as success
    console.warn(`[email:${type}] send failed (swallowed):`, err);
  }
}
