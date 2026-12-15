import { BOT_PROJECT_ID, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as Routing from "./BotRouting.ts";

const thread = (name: string) =>
  idleThreadProjection({
    ...liveThreadShell(ThreadId.make(name), { runtimeMode: "auto" }),
    projectId: BOT_PROJECT_ID,
  }).thread;

it("requires a human action, a verified scope and a matching specialist goal", () => {
  const task = Routing.assignment("Actualiza la web", "Aerocartas")!;
  expect(task).toEqual(Routing.assignment("Actualiza la página web de Aerocartas."));
  expect(
    Routing.matches({ name: "Diseño", goal: "Mantener el sitio web de Aerocartas" }, task),
  ).toBe(true);
  for (const goal of [
    "Actualizar la web de AeroCartasPro",
    "No actualices la web de Aerocartas",
    "Actualizar la web excepto la de Aerocartas",
    "Revisar facturas de Aerocartas",
    "Revisar la web de otro proyecto",
  ])
    expect(Routing.matches({ name: "Web", goal }, task)).toBe(false);
  expect(Routing.assignment("actualiza la web", undefined, "Aerocartas")).toBeUndefined();
  expect(Routing.assignment("actualiza la web", "Aerocartas", "Otro")).toBeUndefined();
  expect(Routing.assignment("actualiza la web", "clave privada")).toBeUndefined();
  for (const request of [
    "no actualices la web",
    "actualiza la web y publícala",
    "actualiza la web si puedo",
    "actualiza la web de sk-keydata",
    "actualiza la web\nToken:123",
  ])
    expect(Routing.assignment(request, "Aerocartas")).toBeUndefined();
});
it("keeps the effective runtime, plan and tool ceilings for both participants", () => {
  const source = thread("source");
  const target = thread("specialist");
  expect(Routing.withinLimits(source, target)).toBe(true);
  expect(Routing.withinLimits(source, source)).toBe(false);
  expect(Routing.withinLimits({ ...source, interactionMode: "plan" }, target)).toBe(false);
  expect(Routing.withinLimits(source, { ...target, runtimeMode: "full-access" })).toBe(false);
  expect(
    Routing.withinLimits({ ...source, toolOverrides: { mcpServers: { mail: false } } }, target),
  ).toBe(false);
  expect(
    Routing.withinLimits(source, { ...target, toolOverrides: { skills: { publish: true } } }),
  ).toBe(false);
  expect(
    Routing.withinLimits(source, { ...target, toolOverrides: { skills: { publish: false } } }),
  ).toBe(true);
});
it("relays a bounded status and never a specialist's arbitrary answer", () => {
  expect(Routing.summary("LISTO.")).toContain("informó");
  expect(Routing.summary("DECISION")).toContain("decisión");
  expect(Routing.summary("BLOQUEADO")).toContain("bloqueo");
  expect(Routing.summary("LISTO\nsecreto-sintético")).not.toContain("secreto");
});
