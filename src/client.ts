import {
  type CodmirClientConfig,
  type PaginatedResponse,
  type Project,
  type CreateProjectInput,
  type Ticket,
  type TicketPriority,
  type TicketStatus,
  type TicketType,
  type CreateTicketInput,
  type UpdateTicketInput,
  type TestCase,
  type TestCasePriority,
  type TestCaseStep,
  type CreateTestCaseInput,
  type UpdateTestCaseInput,
  type AgentTask,
  type CreateAgentTaskInput,
  type RunTaskInput,
  type TaskExecution,
  type TestRunSummaryInput,
  type CoverageInsightRequest,
  type CoverageInsight,
  type User,
  type FrameworkTaskRequest,
  type FrameworkTaskResponse,
  type FrameworkTaskStatus,
  type FrameworkResourceStatus,
  type FrameworkMetrics,
} from "./types";
import { CodmirApiError } from "./api-error";
import { readApiError } from "./api-error-body";

// `www`, not the apex: the apex redirects, and `fetch` drops `Authorization` when a redirect leaves the host.
const DEFAULT_BASE_URL = "https://www.codmir.com/api";
const DEFAULT_TIMEOUT = 30000;

// ============================================
// What the API answers (only the fields the client reads)
// ============================================

interface UserRow {
  id: string;
  email: string;
  name: string | null;
  image: string | null;
  createdAt: string;
}

interface ProjectRow {
  id: string;
  name: string;
  key: string | null;
  description: string | null;
  accountId: string;
  createdAt: string;
  updatedAt: string;
}

/** The four ticket answers differ: `Label` and `due_date` are the words of an update's answer only. */
interface TicketRow {
  id: string;
  title: string;
  description?: string | null;
  status?: string | null;
  priority?: string | null;
  type?: string | null;
  projectId?: string | null;
  assigneeId?: string | null;
  reporterId?: string | null;
  labels?: { name: string }[] | null;
  Label?: { name: string }[] | null;
  dueDate?: string | null;
  due_date?: string | null;
  createdAt: string;
  updatedAt: string;
}

interface TestCaseRow {
  title: string;
  status: string;
  priority?: string | null;
  suiteId?: string | null;
}

interface TestCaseListRow extends TestCaseRow {
  id: string;
}

/** One case, read on its own. Its `id` is an internal one: the number people see is `ud`. */
interface TestCaseFullRow extends TestCaseRow {
  ud: number;
  preconditions?: string | null;
  stepsText?: string | null;
  steps?: { action: string; expected?: string | null }[] | null;
}

// ============================================
// Helpers
// ============================================

/** The base every path is added to. Paths start with `/v1/`, so a base that ends in it must not say it twice. */
function apiBase(baseUrl: string): string {
  return baseUrl
    .replace(/\/+$/, "")
    .replace(/\/v1$/, "")
    .replace(/\/+$/, "")
    .replace(/^https?:\/\/codmir\.com(?=\/|$)/i, "https://www.codmir.com");
}

const invalidInput = (message: string) => new CodmirApiError("INVALID_INPUT", message);

/** An id as one part of an address. `.` and `..` would make `fetch` ask for another address. */
function idPart(id: unknown, name: string): string {
  if (typeof id !== "string" || id === "" || id === "." || id === "..") throw invalidInput(`${name} is required`);
  return encodeURIComponent(id);
}

/** `TC-7`, `tc-7` and `7` are all the case `7` of an address. */
function caseNumber(id: unknown): string {
  const number = typeof id === "string" ? /^(?:tc-)?(\d+)$/i.exec(id)?.[1] : undefined;
  if (!number) throw invalidInput("testCaseId must look like TC-7");
  return number;
}

function expectObject<T>(value: unknown): T {
  if (typeof value !== "object" || value === null) {
    throw new CodmirApiError("INVALID_RESPONSE", "The API answered without the expected data");
  }
  return value as T;
}

/** The `data` of an envelope. */
const dataOf = <T>(body: unknown): T => expectObject<T>(expectObject<{ data?: unknown }>(body).data);

/** The `data` of an envelope that holds a list. */
function listOf<T>(body: unknown): T[] {
  const data = dataOf<unknown>(body);
  return Array.isArray(data) ? data : expectObject<T[]>(undefined);
}

/** The object without the keys that hold null or undefined: the published types say "absent", the API says null. */
function present<T extends object>(fields: { [K in keyof T]: T[K] | null | undefined }): T {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null)) as T;
}

const lower = <T extends string>(word: string | null | undefined, fallback: T): T => (word ? (word.toLowerCase() as T) : fallback);

function toProject({ description, ...row }: ProjectRow): Project {
  return {
    // The row's own fields stay: whoever had set a base that ends in `/v1` got this answer as it is, and reads `key`
    // and `accountId` from it.
    ...row,
    ...(description != null && { description }),
    ...(row.key != null && { slug: row.key }),
    organizationId: row.accountId,
  };
}

/** The API's status words that are not simply the published one in capitals. */
const STATUS_FROM_API = new Map<string, TicketStatus>([
  ["in_progress", "in_progress"],
  ["needs_review", "review"],
  ["review", "review"],
  ["done", "done"],
  ["canceled", "closed"],
  ["closed", "closed"],
]);

/** The word an update takes. The API refuses a word it does not know, so an unknown one goes out as it is, in capitals. */
function statusForApi(status: string): string {
  if (status === "review") return "NEEDS_REVIEW";
  if (status === "closed") return "CANCELED";
  return status.toUpperCase();
}

function toTicket(row: TicketRow, projectId: string): Ticket {
  return present<Ticket>({
    id: row.id,
    title: row.title,
    description: row.description || null,
    // `backlog`, `todo`, `open` and every word that is not known are `open`.
    status: STATUS_FROM_API.get(lower(row.status, "")) ?? "open",
    priority: lower<TicketPriority>(row.priority, "medium"),
    type: lower<TicketType>(row.type, "task"),
    projectId: row.projectId || projectId,
    assigneeId: row.assigneeId,
    reporterId: row.reporterId,
    labels: (row.labels ?? row.Label ?? []).map((label) => label.name),
    dueDate: row.dueDate ?? row.due_date,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

function dateForApi(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw invalidInput("dueDate must be a valid date");
  return date.toISOString();
}

function toTestCase(id: string, row: TestCaseRow, projectId: string): TestCase {
  return present<TestCase>({
    id,
    title: row.title,
    status: row.status,
    priority: lower<TestCasePriority>(row.priority, "medium"),
    projectId,
    suiteId: row.suiteId,
  });
}

function casePriorityForApi(priority: string): string {
  if (!/^(?:low|medium|high)$/i.test(priority)) throw invalidInput("priority must be low, medium or high for a test case");
  return priority[0].toUpperCase() + priority.slice(1).toLowerCase();
}

const sortedSteps = (steps: TestCaseStep[]): TestCaseStep[] =>
  [...steps].sort((a, b) => a.order - b.order).map(({ action, expectedResult }, index) => ({ order: index + 1, action, expectedResult }));

const stepsForApi = (steps: TestCaseStep[]) =>
  sortedSteps(steps).map(({ action, expectedResult }) => ({ action, expected: expectedResult }));

const casesPath = (projectId: string) => `/v1/project/${idPart(projectId, "projectId")}/test-cases`;

const NO_TEST_RUNS = "the API takes no test run summaries. Keep the report of your test runner.";
const NO_COVERAGE = "the API has no coverage insights. Read the coverage report of your test runner.";
const NO_AGENT_TASKS = "the API has no agent tasks. Create a ticket with createTicket() and follow it with getTicket().";
const NO_FRAMEWORK = "the API does not run framework tasks. Create a ticket with createTicket() and follow it with getTicket().";
const NO_CHAT = "this client has no chat. Use the chat in the Codmir app.";

/** For a method that does not work through this client. It takes the arguments the method was given, and does nothing with them. */
function notAvailable(method: string, why: string, ...unused: unknown[]): never {
  void unused;
  throw new CodmirApiError("NOT_AVAILABLE", `${method} is not available: ${why}`);
}

export class CodmirClient {
  private baseUrl: string;
  private apiKey?: string;
  private timeout: number;
  private headers: Record<string, string>;

  constructor(config: CodmirClientConfig = {}) {
    this.baseUrl = apiBase(config.baseUrl || DEFAULT_BASE_URL);
    this.apiKey = config.apiKey || process.env.CODMIR_API_KEY;
    this.timeout = config.timeout || DEFAULT_TIMEOUT;
    this.headers = {
      "Content-Type": "application/json",
      ...config.headers,
    };

    if (this.apiKey) {
      this.headers["Authorization"] = `Bearer ${this.apiKey}`;
    }
  }

  // ============================================
  // HTTP Methods
  // ============================================

  private async request<T>(
    method: string,
    path: string,
    body?: unknown
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const response = await fetch(url, {
        method,
        headers: this.headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorBody: unknown = await response.json().catch(() => undefined);
        const { code, message, details } = readApiError(response.status, errorBody, response.headers.get("Retry-After"));
        throw new CodmirApiError(code, message, response.status, details);
      }

      return (await response.json().catch((error: unknown) => {
        // A connection that breaks here is a network error, not an answer that is no JSON.
        if (!(error instanceof Error) || error.name !== "SyntaxError") throw error;
        throw new CodmirApiError("INVALID_RESPONSE", "The API answered with something that is not JSON", response.status);
      })) as T;
    } catch (error) {
      clearTimeout(timeoutId);
      
      if (error instanceof CodmirApiError) {
        throw error;
      }
      
      if (error instanceof Error && error.name === "AbortError") {
        throw new CodmirApiError("TIMEOUT", "Request timed out", 408);
      }
      
      throw new CodmirApiError(
        "NETWORK_ERROR",
        error instanceof Error ? error.message : "Unknown error"
      );
    }
  }

  private get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  private post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("POST", path, body);
  }

  private patch<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("PATCH", path, body);
  }

  private delete<T>(path: string): Promise<T> {
    return this.request<T>("DELETE", path);
  }

  // ============================================
  // Auth
  // ============================================

  async whoami(): Promise<User> {
    const user = dataOf<UserRow>(await this.get("/v1/user/profile"));
    return present<User>({ id: user.id, email: user.email, name: user.name, avatar: user.image, createdAt: user.createdAt });
  }

  // ============================================
  // Projects
  // ============================================

  async listProjects(): Promise<Project[]> {
    return listOf<ProjectRow>(await this.get("/v1/projects")).map(toProject);
  }

  async getProject(projectId: string): Promise<Project> {
    return toProject(dataOf<ProjectRow>(await this.get(`/v1/projects/${idPart(projectId, "projectId")}`)));
  }

  /**
   * Creates the project, then reads it once: the answer to the first request has no dates. When that read fails, the
   * error says that the project exists and `details.projectId` is its id, so do not create it again.
   */
  async createProject(input: CreateProjectInput): Promise<Project> {
    // An old page of the docs called the organization `accountId`.
    const accountId = input.organizationId || (input as { accountId?: string }).accountId;
    if (!accountId) throw invalidInput("organizationId is required");
    const body: Record<string, unknown> = { ...input, accountId };
    delete body.organizationId;
    delete body.slug;

    const { id } = dataOf<{ id: string }>(await this.post("/v1/projects", body));
    try {
      return await this.getProject(id);
    } catch (error) {
      if (!(error instanceof CodmirApiError)) throw error;
      throw new CodmirApiError(
        error.code,
        `Project ${id} was created, but reading it back failed: ${error.message}`,
        error.statusCode,
        { ...error.details, projectId: id }
      );
    }
  }

  // ============================================
  // Tickets
  // ============================================

  /** One page of a project's tickets. The API cuts `pageSize` at 500; `pagination.pageSize` is the size it really used. */
  async listTickets(
    projectId: string,
    options?: { page?: number; pageSize?: number; status?: string }
  ): Promise<PaginatedResponse<Ticket>> {
    // Without a project the API answers with an empty list, which reads like a project without tickets.
    idPart(projectId, "projectId");
    // Always with `page`: without it the API leaves `pagination` out.
    const params = new URLSearchParams({ projectId, page: String(options?.page || 1) });
    if (options?.pageSize) params.set("limit", String(options.pageSize));
    if (options?.status) params.set("status", options.status);

    const body = await this.get<{ pagination?: unknown }>(`/v1/tickets?${params.toString()}`);
    // The rows are under `data`; those under `tickets` in the same answer hold fewer fields.
    const rows = listOf<TicketRow>(body);
    const { total, page, limit, totalPages } = expectObject<{ total: number; page: number; limit: number; totalPages: number }>(
      body.pagination
    );
    return { data: rows.map((row) => toTicket(row, projectId)), pagination: { total, page, pageSize: limit, totalPages } };
  }

  /** `ticketId` is the ticket's id, its key such as `T-5`, or its number. */
  async getTicket(projectId: string, ticketId: string): Promise<Ticket> {
    // `ticket`, not `tickets`: the API reads one ticket at an address of its own.
    const path = `/v1/ticket/${idPart(ticketId, "ticketId")}?projectId=${idPart(projectId, "projectId")}`;
    return toTicket(expectObject<TicketRow>(await this.get(path)), projectId);
  }

  /**
   * A label must already exist in the project, else the call fails with `Unknown labels: ...`. Without `assigneeId` the
   * server may choose somebody.
   */
  async createTicket(input: CreateTicketInput): Promise<Ticket> {
    idPart(input.projectId, "projectId");
    return toTicket(expectObject<TicketRow>(await this.post("/v1/tickets", input)), input.projectId);
  }

  /**
   * `ticketId` is the ticket's id, not a key such as `T-5`. The API goes by that id alone and does not check that the
   * ticket belongs to `projectId`.
   *
   * `labels` means "these and no others". A list that is not empty costs one more request, for the labels the ticket has
   * now, and a name the project does not have is created.
   *
   * Send `status` only to change it: `open` also stands for the API's `BACKLOG` and `TODO`, and sending it back moves such
   * a ticket to open.
   */
  async updateTicket(
    projectId: string,
    ticketId: string,
    input: UpdateTicketInput
  ): Promise<Ticket> {
    idPart(projectId, "projectId");
    const path = `/v1/tickets/${idPart(ticketId, "ticketId")}`;
    const { labels, ...fields } = input;
    const body: Record<string, unknown> = { ...fields };
    // This address takes only the API's own words, unlike the one that creates a ticket.
    if (fields.status) body.status = statusForApi(fields.status);
    if (fields.priority) body.priority = fields.priority.toUpperCase();
    if (fields.type) body.type = fields.type.toUpperCase();
    // The API refuses a plain `2026-02-01`. A null, which clears the date, goes out as it is.
    if (fields.dueDate != null) body.dueDate = dateForApi(fields.dueDate);
    if (labels) Object.assign(body, await this.labelChange(projectId, ticketId, labels));
    return toTicket(expectObject<TicketRow>(await this.patch(path, body)), projectId);
  }

  /** The API has no field that replaces the labels by name: it takes the names to add and the names to remove. */
  private async labelChange(projectId: string, ticketId: string, labels: string[]): Promise<Record<string, string[]>> {
    if (labels.length === 0) return { labelIds: [] };
    const same = (name: string) => name.trim().toLowerCase();
    const wanted = new Set(labels.map(same));
    const { labels: current = [] } = await this.getTicket(projectId, ticketId);
    const removeLabels = current.filter((name) => !wanted.has(same(name)));
    return { addLabels: labels, ...(removeLabels.length > 0 && { removeLabels }) };
  }

  /**
   * `ticketId` is the ticket's id, not a key such as `T-5`. The API goes by that id alone and does not check that the
   * ticket belongs to `projectId`. A ticket with linked history can not be deleted: the error code is `CONFLICT`.
   */
  async deleteTicket(projectId: string, ticketId: string): Promise<void> {
    idPart(projectId, "projectId");
    await this.delete(`/v1/tickets/${idPart(ticketId, "ticketId")}`);
  }

  // ============================================
  // Test Cases
  // ============================================

  /** Every case of the project, without its steps. One request for each 500 cases. */
  async listTestCases(projectId: string): Promise<TestCase[]> {
    const path = casesPath(projectId);
    const cases: TestCase[] = [];
    let offset = 0;
    for (;;) {
      const page = await this.get<{ hasMore?: unknown; nextOffset?: unknown }>(`${path}?limit=500&offset=${offset}`);
      for (const row of listOf<TestCaseListRow>(page)) cases.push(toTestCase(row.id, row, projectId));
      const next = page.nextOffset;
      // An offset that does not grow would ask for the same page for ever.
      if (page.hasMore !== true || typeof next !== "number" || !(next > offset)) return cases;
      offset = next;
    }
  }

  /** `testCaseId` is `TC-7` or `7`. */
  async getTestCase(projectId: string, testCaseId: string): Promise<TestCase> {
    const row = dataOf<TestCaseFullRow>(await this.get(`${casesPath(projectId)}/${caseNumber(testCaseId)}`));
    return {
      ...toTestCase(`TC-${row.ud}`, row, projectId),
      ...(row.preconditions && { preconditions: row.preconditions }),
      ...(row.stepsText && { stepsText: row.stepsText }),
      steps: (row.steps ?? []).map((step, index) => ({ order: index + 1, action: step.action, expectedResult: step.expected ?? "" })),
    };
  }

  /** `suiteId` is required. The result is made from the input and the new id: the case is not read back. */
  async createTestCase(input: CreateTestCaseInput): Promise<TestCase> {
    const path = casesPath(input.projectId);
    if (typeof input.suiteId !== "string" || input.suiteId === "") {
      throw invalidInput("suiteId is required: the id of the test suite the case belongs to");
    }
    const { id, title } = dataOf<{ id: string; title: string }>(
      await this.post(path, { ...this.testCaseBody(input), suiteId: input.suiteId })
    );
    return {
      ...toTestCase(id, { title, status: "Not Started", priority: input.priority, suiteId: input.suiteId }, input.projectId),
      ...(input.preconditions !== undefined && { preconditions: input.preconditions }),
      steps: sortedSteps(input.steps ?? []),
    };
  }

  /**
   * Changes the case, then reads it once for the result. `testCaseId` is `TC-7` or `7`. Steps that are not empty turn a
   * case written as one text into a case of steps, and its text is dropped.
   */
  async updateTestCase(
    projectId: string,
    testCaseId: string,
    input: UpdateTestCaseInput
  ): Promise<TestCase> {
    const path = `${casesPath(projectId)}/${caseNumber(testCaseId)}`;
    // The API stores any text here, so the three words of the old type would end up on the case.
    if (input.status && ["draft", "active", "deprecated"].includes(input.status)) {
      throw invalidInput("status is the state of the last run, for example Not Started or Passed");
    }
    await this.patch(path, {
      ...this.testCaseBody(input),
      status: input.status,
      // A case that is kept as one text would drop the steps otherwise. An empty list has nothing to drop, and "steps"
      // beside it would delete the text of such a case: `getTestCase` answers `steps: []` for it, so a case that is read,
      // changed and sent back whole would lose its text.
      ...(input.steps?.length ? { template: "steps" } : {}),
    });
    return this.getTestCase(projectId, testCaseId);
  }

  /** The fields that creating and changing a case share, in the API's words. */
  private testCaseBody({ title, preconditions, priority, steps }: UpdateTestCaseInput): Record<string, unknown> {
    return {
      title,
      preconditions,
      ...(priority !== undefined && { priority: casePriorityForApi(priority) }),
      ...(steps && { steps: stepsForApi(steps) }),
    };
  }

  // ============================================
  // Not available: the API has nothing behind these, and the two chat methods are switched off, because each answer
  // costs the account's credits
  // ============================================

  /** @deprecated `submitTestRunSummary` is not available: the API takes no test run summaries. Keep the report of your test runner. */
  async submitTestRunSummary(input: TestRunSummaryInput): Promise<void> {
    return notAvailable("submitTestRunSummary", NO_TEST_RUNS, input);
  }

  /** @deprecated `getCoverageInsights` is not available: the API has no coverage insights. Read the coverage report of your test runner. */
  async getCoverageInsights(request: CoverageInsightRequest): Promise<CoverageInsight> {
    return notAvailable("getCoverageInsights", NO_COVERAGE, request);
  }

  /** @deprecated `listAgentTasks` is not available: the API has no agent tasks. Create a ticket with createTicket() and follow it with getTicket(). */
  async listAgentTasks(projectId?: string): Promise<AgentTask[]> {
    return notAvailable("listAgentTasks", NO_AGENT_TASKS, projectId);
  }

  /** @deprecated `getAgentTask` is not available: the API has no agent tasks. Create a ticket with createTicket() and follow it with getTicket(). */
  async getAgentTask(taskId: string): Promise<AgentTask> {
    return notAvailable("getAgentTask", NO_AGENT_TASKS, taskId);
  }

  /** @deprecated `createAgentTask` is not available: the API has no agent tasks. Create a ticket with createTicket() and follow it with getTicket(). */
  async createAgentTask(input: CreateAgentTaskInput): Promise<AgentTask> {
    return notAvailable("createAgentTask", NO_AGENT_TASKS, input);
  }

  /** @deprecated `runAgentTask` is not available: the API has no agent tasks. Create a ticket with createTicket() and follow it with getTicket(). */
  async runAgentTask(input: RunTaskInput): Promise<TaskExecution> {
    return notAvailable("runAgentTask", NO_AGENT_TASKS, input);
  }

  /** @deprecated `cancelAgentTask` is not available: the API has no agent tasks. Create a ticket with createTicket() and follow it with getTicket(). */
  async cancelAgentTask(taskId: string): Promise<AgentTask> {
    return notAvailable("cancelAgentTask", NO_AGENT_TASKS, taskId);
  }

  /** @deprecated `executeFrameworkTask` is not available: the API does not run framework tasks. Create a ticket with createTicket() and follow it with getTicket(). */
  async executeFrameworkTask(input: FrameworkTaskRequest): Promise<FrameworkTaskResponse> {
    return notAvailable("executeFrameworkTask", NO_FRAMEWORK, input);
  }

  /** @deprecated `getFrameworkTaskStatus` is not available: the API does not run framework tasks. Create a ticket with createTicket() and follow it with getTicket(). */
  async getFrameworkTaskStatus(taskId: string): Promise<FrameworkTaskStatus> {
    return notAvailable("getFrameworkTaskStatus", NO_FRAMEWORK, taskId);
  }

  /** @deprecated `cancelFrameworkTask` is not available: the API does not run framework tasks. Create a ticket with createTicket() and follow it with getTicket(). */
  async cancelFrameworkTask(taskId: string): Promise<{ success: boolean; taskId: string; status: string }> {
    return notAvailable("cancelFrameworkTask", NO_FRAMEWORK, taskId);
  }

  /** @deprecated `retryFrameworkTask` is not available: the API does not run framework tasks. Create a ticket with createTicket() and follow it with getTicket(). */
  async retryFrameworkTask(taskId: string): Promise<FrameworkTaskResponse> {
    return notAvailable("retryFrameworkTask", NO_FRAMEWORK, taskId);
  }

  /** @deprecated `getFrameworkResources` is not available: the API does not run framework tasks. Create a ticket with createTicket() and follow it with getTicket(). */
  async getFrameworkResources(): Promise<FrameworkResourceStatus> {
    return notAvailable("getFrameworkResources", NO_FRAMEWORK);
  }

  /** @deprecated `getFrameworkMetrics` is not available: the API does not run framework tasks. Create a ticket with createTicket() and follow it with getTicket(). */
  async getFrameworkMetrics(): Promise<FrameworkMetrics> {
    return notAvailable("getFrameworkMetrics", NO_FRAMEWORK);
  }

  /** @deprecated `subscribeToFrameworkEvents` is not available: the API does not run framework tasks. Create a ticket with createTicket() and follow it with getTicket(). */
  async subscribeToFrameworkEvents(
    callback: (event: { type: string; taskId?: string; timestamp: string; data: any }) => void
  ): Promise<() => void> {
    return notAvailable("subscribeToFrameworkEvents", NO_FRAMEWORK, callback);
  }

  /** @deprecated `createFrameworkTaskStream` is not available: the API does not run framework tasks. Create a ticket with createTicket() and follow it with getTicket(). */
  async createFrameworkTaskStream(taskId: string): Promise<{
    subscribe: (callback: (event: any) => void) => void;
    unsubscribe: () => void;
    close: () => void;
  }> {
    return notAvailable("createFrameworkTaskStream", NO_FRAMEWORK, taskId);
  }

  /** @deprecated `chat` is not available: this client has no chat. Use the chat in the Codmir app. */
  async chat(
    message: string,
    options?: {
      projectId?: string;
      context?: Record<string, unknown>;
      model?: string;
    }
  ): Promise<string> {
    return notAvailable("chat", NO_CHAT, message, options);
  }

  /** @deprecated `streamChat` is not available: this client has no chat. Use the chat in the Codmir app. */
  async streamChat(
    message: string,
    options?: {
      projectId?: string;
      context?: Record<string, unknown>;
      model?: string;
      onChunk?: (chunk: string) => void;
    }
  ): Promise<string> {
    return notAvailable("streamChat", NO_CHAT, message, options);
  }
}

// Default export for convenience
export default CodmirClient;
