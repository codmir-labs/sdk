/** The methods the API has nothing behind, each with a call of it and the sentence its error says. */
import type { CodmirClient } from "../../client";

const AGENT = "the API has no agent tasks. Create a ticket with createTicket() and follow it with getTicket().";
const FRAMEWORK = "the API does not run framework tasks. Create a ticket with createTicket() and follow it with getTicket().";
const CHAT = "the API has no chat that answers for a project. Use the chat in the Codmir app.";

const run = { projectId: "p", testRunId: "r", totalTests: 1, passed: 1, failed: 0, skipped: 0, duration: 1 };
const task = { title: "t", description: "d", type: "documentation" as const, context: { projectId: "p", userId: "u" } };

export const NOT_AVAILABLE: { method: keyof CodmirClient; why: string; call: (client: CodmirClient) => Promise<unknown> }[] = [
  { method: "submitTestRunSummary", why: "the API takes no test run summaries. Keep the report of your test runner.", call: (c) => c.submitTestRunSummary(run) },
  { method: "getCoverageInsights", why: "the API has no coverage insights. Read the coverage report of your test runner.", call: (c) => c.getCoverageInsights({ projectId: "p", coverage: 80 }) },
  { method: "listAgentTasks", why: AGENT, call: (c) => c.listAgentTasks("p") },
  { method: "getAgentTask", why: AGENT, call: (c) => c.getAgentTask("t") },
  { method: "createAgentTask", why: AGENT, call: (c) => c.createAgentTask({ type: "code_review", prompt: "x" }) },
  { method: "runAgentTask", why: AGENT, call: (c) => c.runAgentTask({ taskId: "t" }) },
  { method: "cancelAgentTask", why: AGENT, call: (c) => c.cancelAgentTask("t") },
  { method: "executeFrameworkTask", why: FRAMEWORK, call: (c) => c.executeFrameworkTask(task) },
  { method: "getFrameworkTaskStatus", why: FRAMEWORK, call: (c) => c.getFrameworkTaskStatus("t") },
  { method: "cancelFrameworkTask", why: FRAMEWORK, call: (c) => c.cancelFrameworkTask("t") },
  { method: "retryFrameworkTask", why: FRAMEWORK, call: (c) => c.retryFrameworkTask("t") },
  { method: "getFrameworkResources", why: FRAMEWORK, call: (c) => c.getFrameworkResources() },
  { method: "getFrameworkMetrics", why: FRAMEWORK, call: (c) => c.getFrameworkMetrics() },
  { method: "subscribeToFrameworkEvents", why: FRAMEWORK, call: (c) => c.subscribeToFrameworkEvents(() => undefined) },
  { method: "createFrameworkTaskStream", why: FRAMEWORK, call: (c) => c.createFrameworkTaskStream("t") },
  { method: "chat", why: CHAT, call: (c) => c.chat("hello", { projectId: "p" }) },
  { method: "streamChat", why: CHAT, call: (c) => c.streamChat("hello", { onChunk: () => undefined }) },
];
