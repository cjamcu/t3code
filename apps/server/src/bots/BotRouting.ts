import {
  BOT_PROJECT_ID,
  isProviderNativeSubagentThread,
  isRuntimeModeAbove,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";

import { reusable } from "./BotTopicState.ts";
export type RouteResult = {
  status: "queued" | "settled" | "clarify" | "unavailable";
  specialist?: string;
  next: string;
};
export const clarify: RouteResult = {
  status: "clarify",
  next: "No work was sent. Ask which scope or specialist the user means. Do not guess or delegate elsewhere.",
};
export const unavailable: RouteResult = {
  status: "unavailable",
  next: "No eligible specialist is available. Do not forward this request or bypass restrictions.",
};

const fold = (text: string) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim().replace(/\s+/gu, " ");

// The second agent receives only these canonical verbs and nouns plus the
// independently matched project label. No transcript, arguments, notes or links.
const verbs = [
  ["actualiza", "actualizar", "actualizame", "update"],
  ["revisa", "revisar", "revisame", "review", "verifica", "comprueba"],
  ["analiza", "analizar", "analizame", "analyze"],
  ["consulta", "consultar", "check"],
  ["prepara", "preparar", "prepare"],
  ["compara", "comparar", "compare"],
];
const areas = [
  ["web", "sitio web", "pagina web", "pagina", "website", "frontend", "sitio", "landing"],
  ["agenda", "calendario", "calendar"],
  ["gastos", "finanzas", "expenses"],
  ["facturas", "facturacion", "invoices"],
  ["presupuesto", "budget"],
  ["inventario", "stock"],
  ["ventas", "sales"],
  ["pedidos", "orders"],
  ["soporte", "support"],
  ["documentación", "documentacion", "docs", "documentation"],
  ["informe", "reporte", "report"],
  ["correo", "correos", "email", "gmail"],
  ["aplicación", "aplicacion", "app", "mobile"],
  ["API", "api", "backend"],
];
const label = (s: string) =>
  /^[a-z][a-z0-9-]{1,31}(?: [a-z][a-z0-9-]{1,31})?$/u.test(s) &&
  !/\b(?:clave|secreto|token|password|contrasena|bearer|privado|api-key)\b|\d{5}/u.test(s);
export function assignment(message: string, context?: string, hint?: string, quoted = false) {
  if (message.length > 180) return;
  const normalized = fold(message)
    .replace(/^por favor,? /u, "")
    .replace(/[, ]+por favor[.!]?$/u, "")
    .replace(/[.!]$/u, "");
  const parts =
    /^([a-z]+) (?:(?:la|el|los|las|the) )?([a-z]+(?: web)?)(?: (?:de|para|del|for) (.+))?$/u.exec(
      normalized,
    );
  if (!parts) return;
  const verb = verbs.find((v) => v.includes(parts[1]!))?.[0];
  const area = areas.find((a) => a.includes(parts[2]!));
  const scope = parts[3] ?? fold(context ?? "");
  if (
    !verb ||
    !area ||
    !label(scope) ||
    !reusable(scope) ||
    (quoted && fold(context ?? "") !== scope) ||
    (hint !== undefined && fold(hint) !== scope)
  )
    return;
  return { scope, area, text: verb + " " + area[0] + " de " + scope };
}
export type Assignment = NonNullable<ReturnType<typeof assignment>>;
type Profile = { name: string; goal: string };
export function matches(profile: Profile, task: Assignment) {
  const words = (s: string) => " " + fold(s).replace(/[^\p{L}\p{N}]+/gu, " ") + " ";
  if (
    !reusable(profile.name) ||
    /\b(?:no|nunca|excepto|exclu\w*|salvo|prohibid\w*|never|except|avoid|not)\b/u.test(
      fold(profile.goal),
    )
  )
    return false;
  const goal = words(profile.goal);
  return (
    (goal.includes(words(task.scope)) || words(profile.name).includes(words(task.scope))) &&
    task.area.some((term) => goal.includes(words(term)))
  );
}

export function independent(t: OrchestrationV2AppThread) {
  return (
    t.projectId === BOT_PROJECT_ID &&
    !t.workflowRun &&
    !t.linkOrigin &&
    !t.guestShare &&
    !t.archivedAt &&
    !t.deletedAt &&
    !t.forkedFrom &&
    !t.delegatedFrom &&
    !t.lineage.parentThreadId &&
    !isProviderNativeSubagentThread(t)
  );
}
export function withinLimits(from: OrchestrationV2AppThread, to: OrchestrationV2AppThread) {
  if (
    !independent(from) ||
    !independent(to) ||
    from.id === to.id ||
    from.providerInstanceId !== to.providerInstanceId ||
    isRuntimeModeAbove(to.runtimeMode, "auto") ||
    isRuntimeModeAbove(to.runtimeMode, from.runtimeMode) ||
    (from.interactionMode === "plan" && to.interactionMode !== "plan")
  )
    return false;
  for (const section of ["mcpServers", "skills"] as const) {
    const source = from.toolOverrides?.[section] ?? {};
    const target = to.toolOverrides?.[section] ?? {};
    for (const [tool, enabled] of Object.entries(source))
      if (!enabled && target[tool] !== false) return false;
    for (const [tool, enabled] of Object.entries(target))
      if (enabled && source[tool] !== true) return false;
  }
  return true;
}

export const prompt = (task: Assignment) =>
  "Encargo único del coordinador. Limítate a la solicitud y a tus permisos vigentes. No delegues, envíes mensajes, publiques ni actives automatizaciones. Si necesitas acceso o autorización, responde DECISION. Devuelve solo un estado sin datos privados: LISTO, SIN_CAMBIOS, DECISION o BLOQUEADO.\n\n" +
  task.text;

// Even a specialist that ignores the instruction cannot exfiltrate its
// transcript, markdown, webhook tokens, or tool output into the coordinator.
export function summary(answer: string) {
  switch (answer.trim().toUpperCase().replace(/[.!]$/u, "")) {
    case "LISTO":
      return "El especialista informó que terminó el encargo.";
    case "SIN_CAMBIOS":
      return "El especialista no encontró cambios.";
    case "DECISION":
      return "El especialista necesita una decisión. Revisa su conversación.";
    case "BLOQUEADO":
      return "El especialista informó un bloqueo. Revisa su conversación.";
    default:
      return "El especialista terminó sin un estado verificable. Revisa su conversación.";
  }
}
