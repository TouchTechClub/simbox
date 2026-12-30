import { drizzle } from "drizzle-orm/d1";

import type { DatabaseConfig } from "./config";
import * as schema from "./schema";

export { schema };

export function createDb(env: DatabaseConfig) {
  return drizzle(env.DB);
}

export type Database = ReturnType<typeof createDb>;
