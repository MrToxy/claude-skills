import type { Readable } from "node:stream";
import { microsandboxLocal } from "./providers/microsandbox-local.ts";
import type { Result } from "./run.ts";
import type { Secret } from "./secrets.ts";

export type Machine = { name: string; image: string; cpus: number; memory: string; disk: string; dockerDisk: string; secrets: Secret[]; brokerPort: number };
export type Exec = { name: string; user: string; command: string[]; env?: Record<string, string>; input?: Readable; stdoutTo?: NodeJS.WritableStream };

export type Provider = {
  /** Host name under which a VM reaches the broker on this Mac. */
  macHost: string;
  prepareImage(): Promise<string>;
  /** Starts the VM. A secret's value stays outside: the VM sees a `$MSB_…` placeholder, replaced only in requests to `secret.host`. */
  create(machine: Machine): Promise<{ orcaUrl: string }>;
  start(call: { name: string; secrets: Secret[] }): Promise<void>;
  /** Frees CPU and memory, keeps the disk. */
  stop(name: string): Promise<void>;
  /** Fine to call for a VM that does not exist. */
  remove(name: string): Promise<void>;
  checkExists(name: string): Promise<boolean>;
  exec(call: Exec): Promise<Result>;
};

export const PROVIDERS = { "microsandbox-local": microsandboxLocal } satisfies Record<string, Provider>;
export type ProviderName = keyof typeof PROVIDERS;
