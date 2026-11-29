// The public privacy policy page, linked from sign-up and the background
// location disclosure. Comes from config because the address differs per
// deployment; empty hides both links.
export const PRIVACY_POLICY_URL = process.env.EXPO_PUBLIC_PRIVACY_POLICY_URL?.trim() ?? '';
