import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

const ask = tool("ask", "Ask the operator a question", { question: z.string() }, async ({ question }) => {
  console.log("ask:", question, "— holding 130s");
  await new Promise((r) => setTimeout(r, 130_000));
  return { content: [{ type: "text", text: "answer: blue" }] };
});

const env = { ...process.env, MCP_TOOL_TIMEOUT: "86400000" };
delete env.ANTHROPIC_API_KEY;

const started = Date.now();
for await (const m of query({
  prompt:
    "List the tools you have, by exact name, in one line. Then call the ask tool with question 'favourite colour?'. Then reply with the answer you got.",
  options: {
    model: "haiku",
    effort: "low",
    tools: ["Read", "Grep", "Glob"],
    mcpServers: { factory: createSdkMcpServer({ name: "factory", version: "1.0.0", tools: [ask] }) },
    allowedTools: ["mcp__factory__ask"],
    settingSources: [],
    env,
    cwd: process.cwd(),
  },
})) {
  if (m.type === "system" && m.subtype === "init") console.log("init", { apiKeySource: m.apiKeySource, tools: m.tools, model: m.model });
  if (m.type === "result") console.log("result", m.subtype, (Date.now() - started) / 1000, "s", "cost", m.total_cost_usd, "\n", "result" in m ? m.result : "");
}
