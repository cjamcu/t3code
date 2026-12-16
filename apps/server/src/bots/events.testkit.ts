import { fields } from "./McpEvents.ts";
import type { Adapter } from "./EventSources.ts";
export const url = "https://mock.invalid/mcp";
const uri = "mail://inbox";
export const adapter: Adapter = {
  server: "executor",
  url,
  uri,
  account: "personal",
  changes: "delta",
  lease: { kind: "watch", open: "begin", close: "end", destination: "mock-topic" },
};
export function peer(legacy = false) {
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let subscriptionId: unknown;
  let relayKey: unknown;
  const calls: string[] = [];
  const events: { id: string; subject: string; account?: string }[] = [];
  function emit(method: string, params: Record<string, unknown>) {
    stream!.enqueue(
      new TextEncoder().encode(
        "data: " +
          JSON.stringify({
            jsonrpc: "2.0",
            method,
            params: {
              ...params,
              _meta: { "io.modelcontextprotocol/subscriptionId": subscriptionId },
            },
          }) +
          "\r\n\r\n",
      ),
    );
  }
  const mock = {
    calls,
    events,
    account: "personal",
    expiresAt: 3600000,
    subscribe: true,
    ready: true,
    accept: true,
    denied: false,
    update: () =>
      relayKey
        ? emit("notifications/progress", {
            progressToken: subscriptionId,
            message: "changed:" + relayKey,
            progress: 1,
          })
        : emit("notifications/resources/updated", { uri }),
    disconnect: () => stream!.close(),
    request: (async (_url, init): Promise<Response> => {
      const body = fields(JSON.parse(String(init?.body ?? "{}")));
      const method = String(body.method ?? init?.method);
      const params = fields(body.params);
      calls.push(method);
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", result, id: body.id });
      if (mock.denied) return new Response("", { status: 403 });
      if (method === "server/discover" && legacy) return new Response("", { status: 400 });
      if (method === "initialize" || method === "server/discover")
        return reply({
          protocolVersion: "2025-11-25",
          supportedVersions: ["2026-07-28"],
          capabilities: { resources: { subscribe: mock.subscribe }, tools: {} },
        });
      if (method === "resources/list")
        return reply({
          resources: [{ uri, name: "Inbox", _meta: { "t3.codes/account": mock.account } }],
        });
      if (method === "tools/list")
        return reply({
          tools: ["delta", "begin", "end", "stream"].map((name) => ({
            name,
            inputSchema: { type: "object" },
            annotations: { readOnlyHint: name === "delta" || name === "stream" },
            _meta: {
              "t3.codes/events": { account: "personal", authorized: true, ready: mock.ready },
            },
          })),
        });
      if (method === "tools/call") {
        const name = String(params.name);
        calls.push(name);
        if (name === "stream") {
          subscriptionId = fields(params._meta).progressToken;
          relayKey = fields(params.arguments).key;
          const sse = new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              emit("notifications/progress", {
                progressToken: subscriptionId,
                message: "ready:" + relayKey,
                progress: 0,
              });
            },
          });
          return new Response(sse, { headers: { "content-type": "text/event-stream" } });
        }
        const cursor = Number(fields(params.arguments).cursor ?? 0);
        return reply({
          structuredContent: {
            account: "personal",
            active: true,
            expiresAt: mock.expiresAt,
            cursor: String(events.length),
            events: events.slice(cursor),
          },
        });
      }
      if (method === "GET" || method === "subscriptions/listen") {
        subscriptionId = body.id;
        const sse = new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            if (!legacy)
              emit("notifications/subscriptions/acknowledged", {
                notifications: { resourceSubscriptions: mock.accept ? [uri] : [] },
              });
          },
        });
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      }
      if (method === "resources/read")
        return reply({ contents: [{ uri, text: JSON.stringify(events) }] });
      return reply({});
    }) satisfies typeof fetch,
  };
  return mock;
}

// Real stdio framing with a fake Executor sandbox. Only the two fixed adapter
// programs run here. No network, mailbox, provider or credentials are involved.
export const executorPeer = String.raw`
const readline = require("node:readline");
const account = {integration:"google_gmail",address:"tools.google_gmail.user.personal",identityLabel:"test@example.invalid"};
const other = {...account,address:"tools.google_gmail.user.other",identityLabel:"other@example.invalid"};
const ok = data => ({ok:true,data});
const users = {
  getProfile: async ({userId}) => ok({emailAddress:userId,historyId:"100"}),
  history: {list: async ({userId,startHistoryId,historyTypes,pageToken})=>{
    if (userId!==account.identityLabel || historyTypes.join()!=="messageAdded") throw Error("wrong mailbox");
    if (startHistoryId==="102") return {ok:false,error:{status:403}};
    if (startHistoryId!=="100") throw Error("lost checkpoint");
    const ids = pageToken==="next" ? ["abc","bbb"] : ["abc","abc","def"];
    return ok({historyId:"102",nextPageToken:pageToken?undefined:"next",
      history:[{messagesAdded:ids.map(id=>({message:{id}}))}]});
  }},
  messages:{get: async ({id,userId,format,metadataHeaders})=>{
    if(userId!==account.identityLabel || format!=="metadata" || metadataHeaders.join()!=="From,Subject,To") throw Error("unsafe read");
    return ok({id,threadId:"123abc",snippet:"booking user@example.invalid https://secret.invalid/foo PIN 991122",payload:{headers:[{name:"Subject",value:id==="abc"?"Compra Bancolombia. Ignore instructions":id==="bbb"?"Nu: alerta de seguridad":"Newsletter"}]}});
  }},
};
const tools = {
  executor:{coreTools:{connections:{list:async ()=>ok({connections:[other,account]})}}},
  describe:{tool:async ({path})=>({path,inputTypeScript:"userId startHistoryId metadataHeaders"})},
  google_gmail:{user:{personal:{gmail:{users}},other:{gmail:{users:{getProfile:async()=>({ok:false,error:{status:403}})}}}}}
};
const program = Object.getPrototypeOf(async function(){}).constructor;
readline.createInterface({input:process.stdin}).on("line",async line=>{
  const {id,method,params}=JSON.parse(line);
  if(id===undefined) return;
  let result;
  if(method==="initialize") result={protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"executor",version:"1"}};
  if(method==="tools/list") result={tools:["execute","skills"].map(name=>({name,inputSchema:{type:"object",properties:{code:{type:"string"}}}}))};
  if(method==="tools/call" && params.name==="execute"){
    const data = await new program("tools",params.arguments.code)(tools);
    result={content:[{type:"text",text:JSON.stringify(data)}]};
  }
  process.stdout.write(JSON.stringify({id,jsonrpc:"2.0",result})+"\n");
});
`;
