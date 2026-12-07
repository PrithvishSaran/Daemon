import { HandsClient, type HandsTarget } from '@daemon/core'

/** One short control connection to a hands daemon (this machine's or a site's) for `fn`, closed afterwards. */
export async function withHands<T>(target: HandsTarget, fn: (hands: HandsClient) => Promise<T>): Promise<T> {
  const hands = await HandsClient.connect(target)
  try {
    return await fn(hands)
  } finally {
    hands.close()
  }
}
