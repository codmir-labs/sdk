/** What the API answers, whole: with the fields the client does not read, so a test sees what it does with them. */
export const PROJECT_ID = "cjld2cjxh0000qzrmn831i7rn";
export const TICKET_ID = "cm1a2b3c4d5e6f7g8h9i0j1k2";

export const PROFILE = {"data":{"id":"user_1","email":"ada@example.com","name":"Ada","firstName":"Ada","lastName":null,"image":"https://example.com/ada.png","plan":"Pro","planStatus":"active","planInterval":"month","planCurrentPeriodEnd":null,"role":"USER","createdAt":"2026-01-02T03:04:05.000Z","updatedAt":"2026-01-02T03:04:05.000Z"},"meta":{"timestamp":"2026-12-22T00:00:00.000Z","requestId":"req_1"}};

export const PROJECTS = {"data":[{"id":"cjld2cjxh0000qzrmn831i7rn","name":"Web","key":"web","description":null,"accountId":"org_1","createdAt":"2026-01-02T03:04:05.000Z","updatedAt":"2026-01-03T03:04:05.000Z"}],"meta":{"timestamp":"2026-12-22T00:00:00.000Z","requestId":"req_1"}};

/** One project: a row of the list under `data`. */
export const PROJECT = { data: PROJECTS.data[0], meta: PROJECTS.meta };

export const PROJECT_CREATED = {"data":{"id":"cjld2cjxh0000qzrmn831i7rn","name":"Web","description":null,"key":"web","accountId":"org_1"},"meta":{"timestamp":"2026-12-22T00:00:00.000Z","requestId":"req_1"}};

export const TICKETS = {"tickets":[{"id":"cm1a2b3c4d5e6f7g8h9i0j1k2","status":"needs_review"}],"hasMore":false,"nextCursor":null,"data":[{"id":"cm1a2b3c4d5e6f7g8h9i0j1k2","title":"Fix login","description":"","status":"review","statusId":null,"priority":"high","stage":null,"run":null,"acceptanceCriteria":[],"proposedCriteriaSummary":{"pending":0},"type":"story","createdAt":"2026-01-02T03:04:05.000Z","updatedAt":"2026-01-03T03:04:05.000Z","assigneeId":null,"assignee":null,"reporter":{"name":"Ada","email":"ada@example.com","image":null},"labels":[{"id":"lab_1","name":"auth","color":"#888888"}],"comments":0,"linkedPRs":0,"prs":[],"ticketNumber":5,"orderIndex":0,"dependencies":[],"dependents":[],"parentId":null,"dueDate":null,"estimatedMinutes":null,"sprintId":null,"boardId":null,"groupId":null,"complexity":null,"executionConfig":null,"key":"T-5","projectId":"cjld2cjxh0000qzrmn831i7rn","assigneeName":null,"reporterName":"Ada","sprintName":null}],"pagination":{"page":2,"limit":50,"total":51,"totalPages":2},"sprints":[]};

export const TICKET = {"id":"cm1a2b3c4d5e6f7g8h9i0j1k2","title":"Fix login","description":"Steps","acceptanceCriteria":[],"proposedCriteriaSummary":{"pending":0},"status":"needs_review","priority":"high","type":"bug","createdAt":"2026-01-02T03:04:05.000Z","updatedAt":"2026-01-03T03:04:05.000Z","assigneeId":"user_2","assignee":{"id":"user_2","name":"Bo","email":"bo@example.com","image":null,"isBot":false},"reporterId":"user_1","reporter":{"id":"user_1","name":"Ada","email":"ada@example.com","image":null},"labels":[{"id":"lab_1","name":"auth","color":"#888888"}],"comments":0,"linkedPRs":0,"ticketNumber":5,"key":"T-5","orderIndex":0,"dependencies":[],"dependents":[],"links":[],"parentId":null,"dueDate":"2026-02-01T00:00:00.000Z","estimatedMinutes":null,"sprintId":null,"boardId":null,"groupId":null,"conversationSnapshotId":null,"commentList":[]};

export const TICKET_CREATED = {"id":"cm1a2b3c4d5e6f7g8h9i0j1k2","title":"Fix login","stage":null,"assigneeId":null,"description":"","status":"open","priority":"medium","type":"bug","createdAt":"2026-01-02T03:04:05.000Z","updatedAt":"2026-01-02T03:04:05.000Z","assignee":null,"reporter":{"name":"Ada","email":"ada@example.com","image":null},"labels":[{"id":"lab_1","name":"auth","color":"#888888"}],"comments":0,"linkedPRs":0,"ticketNumber":5,"key":"T-5","orderIndex":0,"complexity":null,"executionConfig":null,"dependencies":[],"links":[],"parentId":null,"dueDate":null,"estimatedMinutes":null,"sprintId":null,"boardId":null,"groupId":null};

export const TICKET_UPDATED = {"id":"cm1a2b3c4d5e6f7g8h9i0j1k2","projectId":"cjld2cjxh0000qzrmn831i7rn","accountId":"org_1","title":"Fix login","description":null,"status":"DONE","priority":"HIGH","type":"BUG","stage":null,"assigneeId":null,"reporterId":"user_1","due_date":"2026-02-01T00:00:00.000Z","ticketNumber":5,"key":"T-5","createdAt":"2026-01-02T03:04:05.000Z","updatedAt":"2026-01-04T03:04:05.000Z","Label":[{"id":"lab_1","name":"auth","color":"#888888"}],"Comment":[],"Project":{"id":"cjld2cjxh0000qzrmn831i7rn","name":"Web"},"project":{"id":"cjld2cjxh0000qzrmn831i7rn","name":"Web","members":[]}};

export const TICKET_DELETED = {"success":true,"id":"cm1a2b3c4d5e6f7g8h9i0j1k2"};

export const DELETE_REFUSED = {"error":{"code":"HTTP_409","message":"This ticket has linked dependencies or history and can't be deleted. Archive it instead.","requestId":"req_1"}};

export const TEST_CASES = {"data":[{"id":"TC-7","title":"Login works","status":"Not Started","priority":"Medium","estimate":"—","suiteId":"suite_1","suiteName":"Smoke","sectionId":null}],"hasMore":false,"nextOffset":null};

export const TEST_CASE = {"data":{"id":"x1y2z3","ud":7,"title":"Login works","suiteId":"suite_1","sectionId":null,"status":"Passed","priority":"High","template":"steps","type":"Functional","estimate":"","preconditions":"A user exists","steps":[{"action":"Open /login","expected":"The form shows"}],"stepsText":""}};

/** The answer to creating a case and to changing one. */
export const TEST_CASE_SAVED = {"data":{"id":"TC-7","title":"Login works"}};
