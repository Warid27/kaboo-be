type EmailType = 'signup' | 'login';

/**
 * Best-effort security email. Always resolves — send failure must NOT block auth.
 * No email provider is configured; notifications are log-only stubs.
 * There is no delivery guarantee — do NOT claim signup/login emails are sent.
 * See docs/DEPLOYMENT.md "Remaining scope: email".
 */
export async function sendSecurityEmail(
  type: EmailType,
  to: string,
): Promise<void> {
  try {
    console.log(`[email:${type}] security notification to ${to} (log-only stub — no provider configured, not delivered)`);
  } catch (err) {
    console.warn(`[email:${type}] send failed (swallowed):`, err);
  }
}
