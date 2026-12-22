# Codmir SDK - AI Reference

This document is optimized for AI assistants to understand and use the Codmir SDK.

## Quick Reference

| Action | SDK Method | Example |
|--------|------------|---------|
| Create ticket | `client.createTicket(input)` | `client.createTicket({ title: 'Bug', projectId: 'p1' })` |
| List tickets | `client.listTickets(projectId)` | `client.listTickets('p1', { status: 'open' })` |
| Update ticket | `client.updateTicket(projectId, ticketId, input)` | `client.updateTicket('p1', ticket.id, { status: 'done' })` |
| Create project | `client.createProject(input)` | `client.createProject({ name: 'My App', organizationId: 'org1' })` |
| List projects | `client.listProjects()` | `const projects = await client.listProjects()` |
| Get user | `client.whoami()` | `const user = await client.whoami()` |

## Installation

```bash
npm install @codmir/sdk
```

## Initialization

```typescript
import { CodmirClient } from '@codmir/sdk';

const client = new CodmirClient({
  apiKey: process.env.CODMIR_API_KEY,
  // Optional:
  baseUrl: 'https://www.codmir.com/api',
  timeout: 30000,
});
```

## API Schema

### Projects

```typescript
// Create project
client.createProject({
  name: string,              // Required
  organizationId: string,    // Required
  description?: string,
}) => Project                // slug is the project's key; the server makes it from the name

// List projects
client.listProjects() => Project[]

// Get project
client.getProject(projectId: string) => Project
```

### Tickets

```typescript
// Create ticket
client.createTicket({
  title: string,             // Required
  projectId: string,         // Required
  description?: string,
  status?: 'open' | 'in_progress' | 'review' | 'done' | 'closed',
  type?: 'bug' | 'feature' | 'task' | 'improvement' | 'epic' | 'story' | 'research',
  priority?: 'low' | 'medium' | 'high' | 'critical',
  assigneeId?: string,       // Without it the server may choose somebody
  labels?: string[],         // Names that exist in the project, else the call fails
  dueDate?: string,          // ISO 8601, e.g. '2026-02-01T00:00:00.000Z'
}) => Ticket

// List tickets
client.listTickets(projectId: string, {
  page?: number,             // Default 1
  pageSize?: number,         // At most 500
  status?: string,           // e.g. 'in_progress'
}) => PaginatedResponse<Ticket>  // { data, pagination: { total, page, pageSize, totalPages } }

// Get ticket: by its id, a key such as T-5, or a number
client.getTicket(projectId: string, ticketId: string) => Ticket

// Update ticket: by its id only, not a key
client.updateTicket(projectId: string, ticketId: string, {
  status?: TicketStatus,     // Only to change it: 'open' moves a ticket out of the API's BACKLOG or TODO
  priority?: TicketPriority,
  type?: TicketType,
  assigneeId?: string,
  title?: string,
  description?: string,
  labels?: string[],         // These and no others; a new name is created. One more request
  dueDate?: string,          // Any date text, e.g. '2026-02-01'
}) => Ticket

// Delete ticket: by its id only. CONFLICT when it has linked history
client.deleteTicket(projectId: string, ticketId: string) => void
```

### Test Cases

```typescript
// Create test case
client.createTestCase({
  title: string,             // Required
  projectId: string,         // Required
  suiteId: string,           // Required: the id of the test suite
  steps: Array<{             // Required, sorted by order
    order: number,
    action: string,
    expectedResult: string,
  }>,
  preconditions?: string,
  priority?: 'low' | 'medium' | 'high',
}) => TestCase               // id is 'TC-<number>'

// List test cases, without their steps
client.listTestCases(projectId: string) => TestCase[]

// Get test case: 'TC-7' or '7'
client.getTestCase(projectId: string, testCaseId: string) => TestCase

// Update test case
client.updateTestCase(projectId: string, testCaseId: string, {
  title?: string,
  steps?: TestCaseStep[],
  preconditions?: string,
  priority?: 'low' | 'medium' | 'high',
  status?: string,           // The state of the last run, e.g. 'Not Started' or 'Passed'
}) => TestCase
```

### Not Available

Agent tasks, framework tasks, chat, test run summaries and coverage insights are not available: their methods (such as
`createAgentTask`, `runAgentTask`, `chat` and `streamChat`) send nothing and throw a `CodmirApiError` with the code
`NOT_AVAILABLE`. Do not call them.

## Error Handling

```typescript
import { CodmirApiError } from '@codmir/sdk';

try {
  await client.createTicket({ ... });
} catch (error) {
  if (error instanceof CodmirApiError) {
    // error.code - Error code (e.g., 'NOT_FOUND', 'UNAUTHORIZED')
    // error.message - Human-readable message
    // error.statusCode - HTTP status (e.g., 404, 401)
    // error.details - Additional error details
  }
}
```

### Common Error Codes

| Code | Status | Meaning |
|------|--------|---------|
| `VALIDATION_ERROR` | 400, 422 | Invalid input data; `details` names the fields when the API lists them. Also `createTicket` with a label the project does not have: the message is `Unknown labels: ...` |
| `INVALID_LABELS` | 400 | `updateTicket` could not change the labels; the message says why |
| `UNAUTHORIZED` | 401 | Missing or invalid API key |
| `FORBIDDEN` | 403 | No permission for this action, or the plan has no API access |
| `insufficient_scope` | 403 | The API key may only read |
| `api_key_route_not_allowed` | 403 | An API key can not be used for this call |
| `NOT_FOUND` | 404 | Resource doesn't exist |
| `CONFLICT` | 409 | The change is refused, e.g. deleting a ticket with linked history |
| `ticket_key_ambiguous` | 409 | The key names more than one ticket; see `details.candidates` |
| `RATE_LIMITED`, `api_key_rate_limited` | 429 | Too many calls; wait `details.retryAfterSec` seconds when it is there |
| `SERVICE_UNAVAILABLE` | 503 | Try again later |
| `API_ERROR` | other | Any other refusal without a code of its own |
| `TIMEOUT` | 408 | No answer within `timeout` |
| `NETWORK_ERROR` | none | The connection failed |
| `INVALID_INPUT` | none | An argument is missing or wrong; nothing was sent |
| `INVALID_RESPONSE` | the status, or none | The answer is not JSON, or not what the call expects |
| `NOT_AVAILABLE` | none | This method does not work through the client; nothing was sent |

## Platform-Specific Imports

| Platform | Import | Use Case |
|----------|--------|----------|
| API Client | `@codmir/sdk` | Server-side, CLI, scripts |
| Next.js | `@codmir/sdk/nextjs` | Error tracking, instrumentation |
| React Native | `@codmir/sdk/react-native` | Mobile error tracking |
| Browser | `@codmir/sdk/browser` | Vanilla JS error tracking |
| Node.js | `@codmir/sdk/overseer` | Server error tracking |
| Any (browser, React Native, worker, Node 20+) | `@codmir/sdk/feedback` | `sendFeedback(text \| { text, replyWhenFixed?, replayId?, eventId?, failedRequest?, pagePath?, userId?, storage?, timeoutMs? })` sends what a visitor says with the replay, the last error and the last failed request of the session (on a server only what is passed: one client serves every visitor); never throws, resolves `{ ok: true, id, reporterToken, known }` or `{ ok: false, reason, status?, retryAfterMs? }`; `deleteFeedback(id, token?)`, `listFeedback()`, `feedbackStatus(id, token?)` (resolves `{ ok: true, state: 'received'\|'known'\|'fixed', release, fixedAt, reply, answer }`, or `{ ok: false, reason: 'not_configured'\|'not_found'\|'unauthorized'\|'rate_limited'\|'unavailable' }`; never changes receipts), `answerFeedback(id, better, token?)` (the same, plus `not_fixed` and `refused`). Needs `init()` first. No UI |

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `CODMIR_API_KEY` | When `apiKey` is not passed | API key for authentication |

The client reads no other variable: pass `baseUrl`, and the project's and organization's ids, in code.

## TypeScript Types

```typescript
import type {
  // Core types
  Project,
  Ticket,
  TestCase,
  User,
  PaginatedResponse,

  // Input types
  CreateProjectInput,
  CreateTicketInput,
  UpdateTicketInput,
  CreateTestCaseInput,
  UpdateTestCaseInput,

  // Unions
  TicketStatus,
  TicketPriority,
  TicketType,
} from '@codmir/sdk';

// A class, not a type: import it as a value for `instanceof`
import { CodmirApiError } from '@codmir/sdk';
```

## Common Patterns

### Create project then ticket

```typescript
// 1. Create project, in an organization you already have
const project = await client.createProject({
  name: 'Mobile App',
  organizationId: 'org1',
});

// 2. Create ticket
const ticket = await client.createTicket({
  title: 'Add login screen',
  projectId: project.id,
  type: 'feature',
  priority: 'high',
});
```

### Iterate through paginated results

```typescript
let page = 1;
let hasMore = true;

while (hasMore) {
  const result = await client.listTickets(projectId, { page, pageSize: 50 });
  
  for (const ticket of result.data) {
    console.log(ticket.title);
  }
  
  hasMore = page < result.pagination.totalPages;
  page++;
}
```

## MCP Integration

For IDE/AI assistant integration, use the Codmir MCP server:

```json
// .windsurf/mcp.json or Claude desktop config
{
  "mcpServers": {
    "codmir": {
      "command": "npx",
      "args": ["codmir-mcp"]
    }
  }
}
```

Available MCP tools:
- `create_ticket` - Create tickets from conversation
- `get_sprint_tasks` - Get current sprint tasks
- `execute_task` - Run AI agent on a task
- `store_conversation` - Save context as documentation
- `get_project_context` - Get project overview
