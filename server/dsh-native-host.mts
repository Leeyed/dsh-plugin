export type HostContext<S> = Partial<S> & { get?<K extends keyof S>(name: K): S[K] | undefined }
export type EnvironmentServices = { launchEnvironment: { get(name: string): { value?: unknown } | undefined } }

export function hostService<S, K extends keyof S>(ctx: HostContext<S>, name: K): S[K] | undefined {
  if (typeof ctx.get === 'function') return ctx.get(name)
  const services: Partial<S> = ctx
  return services[name]
}

export function nativeEnvValue(ctx: HostContext<EnvironmentServices>, name: string): unknown {
  const environment = hostService(ctx, 'launchEnvironment')
  return environment ? environment.get(name)?.value : process.env[name]
}
