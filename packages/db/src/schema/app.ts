import { sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type {
  BootedDevice,
  DeviceProfile,
  RepoState,
  RunState,
  RunnerTarget,
  WorkflowSpec,
} from "@simbox/shared";
import { user } from "./auth";

/**
 * App tables — snake_case names/properties matching the original hand-written
 * SQL (migrations/0001+0003). Timestamps are unix SECONDS as integers (not
 * timestamp_ms) — the API does `created_at * 1000` when emitting contracts.
 */

/** No longer read or written; dropping the table needs a migration. */
export const installations = sqliteTable("installations", {
  installation_id: integer("installation_id").primaryKey(),
  account_login: text("account_login"),
  user_id: text("user_id").references(() => user.id),
  created_at: integer("created_at").notNull(),
});

/**
 * Account defaults survive repository disconnects; null means GitHub default
 * (runners) or the runner's own default device (devices).
 */
export const runnerSettings = sqliteTable("runner_settings", {
  user_id: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  ios_runner: text("ios_runner", { mode: "json" }).$type<RunnerTarget>(),
  android_runner: text("android_runner", { mode: "json" }).$type<RunnerTarget>(),
  ios_device: text("ios_device", { mode: "json" }).$type<DeviceProfile>(),
  android_device: text("android_device", { mode: "json" }).$type<DeviceProfile>(),
});

export const repos = sqliteTable(
  "repos",
  {
    user_id: text("user_id")
      .primaryKey()
      .references(() => user.id),
    repo_id: integer("repo_id").notNull(),
    full_name: text("full_name").notNull(),
    private: integer("private").notNull().default(0),
    default_branch: text("default_branch").notNull().default("main"),
    installation_id: integer("installation_id").notNull(),
    state: text("state").$type<RepoState>().notNull().default("ok"),
    pr_url: text("pr_url"),
    simbox_token_hash: text("simbox_token_hash"),
    ios_runner: text("ios_runner", { mode: "json" }).$type<RunnerTarget>(),
    android_runner: text("android_runner", { mode: "json" }).$type<RunnerTarget>(),
    ios_device: text("ios_device", { mode: "json" }).$type<DeviceProfile>(),
    android_device: text("android_device", { mode: "json" }).$type<DeviceProfile>(),
    // User steps around the locked Simbox steps; null is the default workflow.
    workflow: text("workflow", { mode: "json" }).$type<WorkflowSpec>(),
    // Schema version of the committed workflow file (1 = before simbox_run).
    workflow_version: integer("workflow_version").notNull().default(1),
    created_at: integer("created_at").notNull(),
  },
  (table) => [index("idx_repos_token_hash").on(table.simbox_token_hash)],
);

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    user_id: text("user_id")
      .notNull()
      .references(() => user.id),
    repo_full_name: text("repo_full_name").notNull(),
    gh_run_id: integer("gh_run_id").unique(),
    state: text("state").$type<RunState>().notNull().default("dispatching"),
    platform: text("platform").$type<"ios" | "android">().notNull().default("ios"),
    runner: text("runner", { mode: "json" }).$type<RunnerTarget>(),
    // Device beyond the platform default (foldable, Xcode); null for defaults.
    device: text("device", { mode: "json" }).$type<DeviceProfile>(),
    // What the runner reported booting; null until it reports.
    booted_device: text("booted_device", { mode: "json" }).$type<BootedDevice>(),
    tunnel_url: text("tunnel_url"),
    daemon_token: text("daemon_token"),
    // Named Cloudflare tunnel provisioned for this run; null for quick tunnels
    // and once cleanup has deleted it.
    tunnel_id: text("tunnel_id"),
    tunnel_hostname: text("tunnel_hostname"),
    tunnel_dns_record_id: text("tunnel_dns_record_id"),
    active_devices: integer("active_devices").notNull().default(0),
    /** Devices the runner runs at once: estimated at dispatch, then reported by the runner. */
    max_devices: integer("max_devices"),
    /** The caller that dispatched it (`EnsureRunRequest.holder`); null for none. */
    holder: text("holder"),
    android_ready: integer("android_ready").notNull().default(0),
    /** Agents that report readiness for both platforms; null for older agents. */
    devices_ready: integer("devices_ready"),
    created_at: integer("created_at").notNull(),
    dispatched_at: integer("dispatched_at"),
    live_at: integer("live_at"),
    ended_at: integer("ended_at"),
    expires_at: integer("expires_at"),
    end_reason: text("end_reason"),
  },
  (table) => [
    index("idx_runs_user_created").on(table.user_id, sql`${table.created_at} desc`),
    // Several runs per platform may be live, but each caller starts at most one
    // at a time per platform: the database settles a caller's racing ensures.
    uniqueIndex("uniq_runs_starting_holder")
      .on(table.user_id, table.platform, table.holder)
      .where(sql`${table.state} in ('dispatching', 'queued', 'booting')`),
  ],
);

/** Callers a run is reserved for, refreshed by each `ensure` that returns it. */
export const runHolders = sqliteTable(
  "run_holders",
  {
    run_id: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    holder: text("holder").notNull(),
    seen_at: integer("seen_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.run_id, table.holder] })],
);
