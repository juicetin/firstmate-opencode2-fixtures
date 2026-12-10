import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout } from "node:timers/promises";

type Tool = { name: string; args: Record<string, unknown> };
type Message = { role: string; content?: string };

export async function modelFixture(background?: { shell: string; descendant: Promise<void> }) {
  const observations: { text: string; tools: string[] }[] = [];
  let turn = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    try {
      const request = JSON.parse(raw) as {
        messages: Message[];
        tools?: { function: { name: string } }[];
        stream?: boolean;
      };
      const tools = request.tools?.map((tool) => tool.function.name) ?? [];
      const text = request.messages.map((message) => message.content ?? "").join("\n");
      observations.push({ text, tools });
      const latest = request.messages.findLast((message) => message.role === "user")?.content ?? "";
      const last = request.messages.at(-1);
      let output = "Fixture turn settled.";
      let calls: Tool[] = [];
      if (latest.includes("summarize for a liaison what this worker did")) {
        output = "Scripted worker summary.";
      } else if (latest.includes("FIRSTMATE_FIXTURE_ACTION ") &&
        (tools.includes("worker_status") || tools.includes("fleet_status")) && last?.role === "user") {
        const action = latest.split("\n").find((line) => line.startsWith("FIRSTMATE_FIXTURE_ACTION "));
        calls = JSON.parse(action!.slice("FIRSTMATE_FIXTURE_ACTION ".length)) as Tool[];
      } else if (latest.includes("FIRSTMATE_BACKGROUND_SHELL") && tools.includes("shell") &&
        !request.messages.some((message) => message.role === "tool")) {
        calls = [{ name: "shell", args: { command: background?.shell ?? "sleep 8", description: "Fixture background job", background: true } }];
      } else if (latest.includes("FIRSTMATE_BACKGROUND_SUBAGENT") && tools.includes("subagent") &&
        !request.messages.some((message) => message.role === "tool")) {
        calls = [{ name: "subagent", args: { agent: "general", description: "Fixture descendant", prompt: "FIRSTMATE_FIXTURE_DESCENDANT" } }];
      } else if (latest.includes("FIRSTMATE_FIXTURE_DESCENDANT")) {
        await (background?.descendant ?? setTimeout(8000));
      } else if (latest.includes("FIRSTMATE_FLEET_SCOUT")) {
        await setTimeout(2500);
        output = "Scout report: use the existing release note rather than creating a second file.";
      } else if (latest.includes("FIRSTMATE_FLEET_SHIP") && !request.messages.some((message) => message.role === "tool")) {
        await setTimeout(3000);
        const liveFile = /LIVE_FILE=([a-zA-Z0-9._-]+)/.exec(latest)?.[1];
        const unsafe = latest.includes("LIVE_UNSAFE=1");
        if (tools.includes("shell")) {
          calls = [{
            name: "shell",
            args: {
              command: liveFile
                ? `printf '${unsafe ? "eval(userInput);\nconst password = \"hunter2\";" : "live fixture"}\n' > ${liveFile} && git add ${liveFile} && git commit -m 'Add live fixture' && test -f ${liveFile}`
                : "printf 'release note\\n' > release.txt && git add release.txt && git commit -m 'Add release note' && test -f release.txt",
              description: "Commit the authorized fixture change" },
          }];
        }
      } else if (latest.includes("LIAISON_RESPONSIVE")) {
        output = "Liaison responded while both workers existed.";
      }
      const id = `fixture-${++turn}`;
      const toolCalls = calls.map(({ name, args }, index) => ({
        index, id: `${id}-${index}`, type: "function", function: { name, arguments: JSON.stringify(args) },
      }));
      const delta = calls.length ? { role: "assistant", tool_calls: toolCalls } : { role: "assistant", content: output };
      const finish = calls.length ? "tool_calls" : "stop";
      const usage = { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 };
      const base = { id, created: Math.floor(Date.now() / 1000), model: "fixture" };
      if (request.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const [part, finish_reason] of [[delta, null], [{}, finish]] as const) {
          res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: part, finish_reason }] })}\n\n`);
        }
        res.end(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [], usage })}\n\ndata: [DONE]\n\n`);
      } else {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: delta, finish_reason: finish }], usage }));
      }
    } catch (error) {
      res.writeHead(400).end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    observations,
    stop: () => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); },
  };
}
