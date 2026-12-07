/** The ChatGPT account id a Codex access token (a JWT) carries in its auth claim. */
const ACCOUNT_CLAIM = 'https://api.openai.com/auth'

export function accountIdOf(jwt: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, { chatgpt_account_id?: string } | undefined>
    return payload[ACCOUNT_CLAIM]?.chatgpt_account_id ?? null
  } catch {
    return null
  }
}
