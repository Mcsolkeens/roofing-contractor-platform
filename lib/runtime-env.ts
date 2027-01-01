/**
 * Which environment this deployment is, independent of the hosting platform.
 *
 * APP_ENV is the portable setting (production | preview | development; anything
 * else, such as "staging", counts as preview). VERCEL_ENV is only a fallback so
 * existing Vercel deployments keep working unchanged. On AWS, set APP_ENV.
 */
export type AppEnvironment = "production" | "preview" | "development"

export function appEnvironment(): AppEnvironment {
  const raw = (process.env.APP_ENV ?? process.env.VERCEL_ENV ?? "development").trim().toLowerCase()
  if (raw === "production") return "production"
  if (raw === "development" || raw === "local" || raw === "") return "development"
  return "preview"
}

export const isProductionEnv = () => appEnvironment() === "production"
