import { MessageId, type BotTopicOrder, type BotTopicReceipt } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { BotTopicChat } from "./BotTopicChat";

it("only acknowledges the committed latest page in a focused conversation", async () => {
  const id = MessageId.make("package");
  const original = MessageId.make("original");
  const row: BotTopicReceipt = {
    messageId: id,
    topicId: original,
    replyTo: original,
    relation: "followup",
    status: "done",
    attempt: 1,
    progress: null,
    message: "¿Cuándo?",
    quote: { messageId: original, author: "user", text: "Paquete" },
    answerId: MessageId.make("bot-answer:eta"),
    answer: "El martes",
  };
  let focused = false;
  using _focus = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  const onRead = vi.fn();
  const wait = Promise.withResolvers<readonly BotTopicReceipt[]>();
  const mount = (version: string) => (
    <BotTopicChat
      name="Entrega"
      version={version}
      onRead={onRead}
      request={async (order: BotTopicOrder) => {
        if (order.kind === "status" && order.anchor) {
          return [{ ...row, messageId: original, message: "Paquete original" }];
        }
        if (version === "revoked") return "Access revoked";
        if (version === "loading") return wait.promise;
        return [row];
      }}
    />
  );
  await using screen = await render(mount("background"));
  await expect.element(page.getByText("El martes")).toBeVisible();
  expect(onRead).not.toHaveBeenCalled();
  focused = true;
  window.dispatchEvent(new Event("focus"));
  await expect.poll(() => onRead.mock.calls).toEqual([["background"]]);
  await userEvent.click(page.getByRole("button", { name: "You Paquete" }));
  await expect.element(page.getByText("Paquete original")).toBeVisible();
  await screen.rerender(mount("late"));
  expect(onRead).toHaveBeenCalledTimes(1);
  await userEvent.click(page.getByRole("button", { name: "Latest messages" }));
  await expect.poll(() => onRead.mock.calls).toEqual([["background"], ["late"]]);
  await screen.rerender(mount("loading"));
  await screen.rerender(mount("revoked"));
  wait.resolve([row]);
  await expect.element(page.getByRole("alert")).toHaveTextContent("Access revoked");
  await expect.element(page.getByText("El martes")).not.toBeInTheDocument();
  expect(onRead).toHaveBeenCalledTimes(2);
});

it("accepts the next message before an acknowledgement and retries the earlier one without losing the draft", async () => {
  const first = Promise.withResolvers<string>();
  const sent: BotTopicOrder[] = [];
  await using screen = await render(
    <BotTopicChat
      name="Compras"
      version="burst"
      request={async (order) => {
        if (order.kind !== "submit") return [];
        sent.push(order);
        return sent.length === 1 ? first.promise : [];
      }}
    />,
  );
  const input = screen.getByRole("textbox", { name: "Message" });
  const send = screen.getByRole("button", { name: "Send" });
  await userEvent.fill(input, "Rastrea el paquete");
  await userEvent.click(send);
  await expect.element(input).toHaveValue("");
  await userEvent.fill(input, "Reunión del viernes");
  await userEvent.click(send);
  await userEvent.fill(input, "Un borrador nuevo");
  expect(sent).toHaveLength(2);
  first.resolve("Disconnected");
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(sent[2]).toEqual(sent[0]);
  await expect.element(input).toHaveValue("Un borrador nuevo");
});
