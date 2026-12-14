import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";

export type BotDestination =
  | { kind: "list" }
  | { kind: "create" }
  | { kind: "detail" | "edit"; name: string };
export const botDialogRequestAtom = Atom.make<{
  readonly destination: BotDestination;
  readonly environmentId: EnvironmentId | null;
} | null>(null).pipe(Atom.keepAlive, Atom.withLabel("bots:dialog"));

export function openBots(
  environmentId: EnvironmentId | null = null,
  destination: BotDestination = { kind: "list" },
): void {
  appAtomRegistry.set(botDialogRequestAtom, { environmentId, destination });
}

export function closeBots(): void {
  appAtomRegistry.set(botDialogRequestAtom, null);
}

export function groupBots<T extends { readonly groupName?: string | null }>(bots: readonly T[]) {
  const grouped = new Map<string, T[]>();
  for (const item of bots) {
    const key = item.groupName ?? "";
    const group = grouped.get(key);
    if (group) group.push(item);
    else grouped.set(key, [item]);
  }
  return grouped;
}
