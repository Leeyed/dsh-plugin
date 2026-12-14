import { authorizedKey } from './dsh-native-auth.mjs'
import { configuredDshNativeRoutes } from './dsh-native-catalog.mjs'

export async function resolveOfficialDeepSeekBalanceKey(
  ctx: Parameters<typeof configuredDshNativeRoutes>[0] & Parameters<typeof authorizedKey>[0], provider: string,
) {
  if (provider !== 'deepseek-official') return
  try {
    const route = configuredDshNativeRoutes(ctx, provider).get(provider)
    if (route?.kind === 'official' && route.baseURL && new URL(route.baseURL).origin === 'https://api.deepseek.com') {
      return await authorizedKey(ctx, route)
    }
  } catch { /* The official account capability is unavailable. */ }
}
