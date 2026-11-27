import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createFactChecker, type FactChecker } from "./content/fact-check";
import { createOutreachPlanner } from "./content/outreach";
import { after, before, test } from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { createTestStore } from "../../scripts/fga-model";
import { noModelCall } from "../../scripts/no-model-call";
import { createHandoffAgent } from "./a2a/handoff";
import { createTaskStore, TaskReviews } from "./a2a/tasks";
import { createApp } from "./app";
import { createAuth } from "./auth";
import { createPool, migrate } from "./db";
import { env } from "./env";
import { InlineQueue, MemoryEventStore } from "./events/store";
import type { Turn } from "./graph";
import type { StreamEvent } from "../shared/messages";
import { createApi } from "../cli/api";
import { CliError } from "../cli/config";
import { runTurn as readTurn } from "../cli/turn";
import type { MedinfoAgent } from "./medinfo-agent";
import { contentKey, ReviewStore, type ReviewItem } from "./reviews";
import type { SessionStore } from "./sessions";
import { testSweep } from "./test-desk";
import { scriptUser } from "./users";

// Lesson 13. The inbox routes against a real Postgres and a real OpenFGA store made for the test.
// The tokens are signed by a key the test made, so every reviewer here is a token, not a body field.
// The agent is a stand-in that records what the decision route asks it to resume: no model calls.

if (!env.testDatabaseUrl) throw new Error("TEST_DATABASE_URL is not set. Run npm run identity:setup (lesson 11).");
if (!env.fgaApiToken) throw new Error("FGA_API_TOKEN is not set. Run npm run identity:setup (lesson 11).");

const ISSUER = "https://keycloak.test/realms/medinfo";
const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "kc-1", alg: "RS256", use: "sig" };
const auth = createAuth({
  issuer: ISSUER,
  audience: "medinfo-api",
  clientId: "medinfo-chat",
  clientSecret: "test-client-secret",
  appUrl: "http://127.0.0.1:3333",
  sessions: {} as SessionStore,
  keys: createLocalJWKSet({ keys: [jwk] }),
  client: async () => {
    throw new Error("not used");
  }
});

const person = (sub: string, tenant: string, roles: string[] = []): JWTPayload => ({
  sub,
  name: sub,
  email: `${sub}@example.com`,
  organization: [tenant],
  country: "US",
  realm_access: { roles: ["default-roles-medinfo", ...roles] }
});
const rivera = person("kc-rivera", "pharma_a");
const chen = person("kc-chen", "pharma_a", ["medical-reviewer"]);
const haddad = person("kc-haddad", "pharma_a", ["safety-reviewer"]);
const rossi = person("kc-rossi", "pharma_b", ["medical-reviewer"]);
const nair = person("kc-nair", "pharma_a", ["sales-rep"]);
const fischer = person("kc-fischer", "pharma_a", ["sales-rep"]);

const token = (claims: JWTPayload) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "kc-1" }).setIssuer(ISSUER).setAudience("medinfo-api").setIssuedAt().setExpirationTime("5m").sign(privateKey);

const pool = createPool(env.testDatabaseUrl);
const resumed: Turn[] = [];
const scored: ReviewItem[] = [];
// Each stand-in thread waits on one draft, as a real one does: draftA2 is an older draft thread a left behind.
const waitsOn = new Map<string, string>();
const agent = {
  // A new question (lesson 19's CLI asks one) gets one stand-in reply; a decision records the resume.
  runTurn: async (turn: Turn, emit: (event: StreamEvent) => void) => {
    if (turn.resume) resumed.push(turn);
    else emit({ event: "values", data: { messages: [...(turn.messages ?? []), { id: "ai-cli", type: "ai", content: [{ type: "text", text: `Answered for ${turn.user.tenantId}.` }], tool_calls: [] }] } });
    return { messages: [], waitingForApproval: false };
  },
  readThread: async (threadId: string) => ({ messages: [], interrupts: waitsOn.has(threadId) ? [{ value: { kind: "approval", itemId: waitsOn.get(threadId) } }] : [] })
};
let reviews: ReviewStore;
let checker: FactChecker;
const cliThreads: string[] = [];
let base = "";
let close = () => {};
let dropStore = async () => {};
const run = crypto.randomUUID().slice(0, 8);
const ids = { draftA: `draft-${run}-a`, draftA2: `draft-${run}-a2`, eventA: `ae-${run}-a`, draftB: `draft-${run}-b`, draftC: `draft-${run}-c`, stepA: `outreach-${run}-a`, emailA: `email-${run}-a` };
const threads = { a: `thread-${run}-a`, b: `thread-${run}-b`, c: `thread-${run}-c`, rep: `thread-${run}-rep`, lena: `thread-${run}-lena`, maya: `thread-${run}-maya`, checkOne: `thread-${run}-check-1`, checkTwo: `thread-${run}-check-2` };

before(async () => {
  await migrate(pool);
  const store = await createTestStore(env.fgaApiUrl, env.fgaApiToken);
  dropStore = async () => void (await store.client.deleteStore());
  reviews = new ReviewStore(pool, () => store.client);
  checker = createFactChecker({ client: () => store.client, model: noModelCall });
  const tasks = createTaskStore(pool);
  const desk = { agent: agent as unknown as MedinfoAgent, factChecker: createFactChecker({ client: () => store.client }), outreachPlanner: createOutreachPlanner({ client: () => store.client }), reviews, recordDecision: async (item: ReviewItem) => void scored.push(item), a2a: { store: tasks, links: new TaskReviews(pool, tasks), handoff: createHandoffAgent() }, events: { store: new MemoryEventStore(), queue: new InlineQueue(), secrets: {} }, sweep: testSweep() };
  const server = createApp(auth, desk).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();

  const doctor = { userId: "kc-rivera", name: "", email: "", tenantId: "pharma_a", country: "US", roles: [] };
  await reviews.createThread(threads.a, doctor);
  await reviews.createThread(threads.b, { ...doctor, userId: "kc-okafor", tenantId: "pharma_b" });
  // Maya Chen asks a question of her own: she holds the reviewer role, but this item is hers.
  await reviews.createThread(threads.c, { ...doctor, userId: "kc-chen" });
  const item = { question: "Draft a reply", body: "REVIEW_REQUIRED\n\nDraft", traceId: "trace-1" };
  await reviews.submit({ ...item, id: ids.draftA, kind: "draft", threadId: threads.a, tenantId: "pharma_a" });
  await reviews.submit({ ...item, id: ids.draftA2, kind: "draft", threadId: threads.a, tenantId: "pharma_a" });
  await reviews.submit({ ...item, id: ids.eventA, kind: "adverse_event", threadId: threads.a, tenantId: "pharma_a" });
  await reviews.submit({ ...item, id: ids.draftB, kind: "draft", threadId: threads.b, tenantId: "pharma_b" });
  await reviews.submit({ ...item, id: ids.draftC, kind: "draft", threadId: threads.c, tenantId: "pharma_a" });
  // Lesson 14: Priya Nair asks the planner for a step; it waits for a sales rep.
  await reviews.createThread(threads.rep, { ...doctor, userId: "kc-nair", roles: ["sales-rep"] });
  await reviews.submit({ ...item, id: ids.stepA, kind: "outreach", threadId: threads.rep, tenantId: "pharma_a" });
  // Lena Fischer checks an email and it is flagged; then Maya Chen checks the same text. One item,
  // two requests: Maya asked for it too, so she may not decide it.
  await reviews.createThread(threads.lena, { ...doctor, userId: "kc-fischer", roles: ["sales-rep"] });
  await reviews.createThread(threads.maya, { ...doctor, userId: "kc-chen", roles: ["medical-reviewer"] });
  await reviews.submit({ ...item, id: ids.emailA, kind: "email", threadId: threads.lena, tenantId: "pharma_a" });
  await reviews.submit({ ...item, id: ids.emailA, kind: "email", threadId: threads.maya, tenantId: "pharma_a" });
  waitsOn.set(threads.a, ids.draftA).set(threads.b, ids.draftB).set(threads.c, ids.draftC);
});
after(async () => {
  close();
  await pool.query("DELETE FROM review_items WHERE thread_id = ANY($1)", [Object.values(threads)]);
  await pool.query("DELETE FROM threads WHERE thread_id = ANY($1)", [[...Object.values(threads), ...cliThreads]]);
  await pool.end();
  await dropStore();
});

async function call(claims: JWTPayload, path: string, body?: unknown) {
  const response = await fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${await token(claims)}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}
const inboxIds = async (claims: JWTPayload) =>
  ((await call(claims, "/api/inbox")).json.items as ReviewItem[]).map((item) => item.id).filter((id) => id.includes(run)).sort();

test("a medical reviewer's inbox holds their company's drafts, not safety reports or another company's", async () => {
  assert.deepEqual(await inboxIds(chen), [ids.draftA, ids.draftA2].sort());
  assert.deepEqual(await inboxIds(haddad), [ids.eventA]);
  assert.deepEqual(await inboxIds(rossi), [ids.draftB]);
});

test("a doctor sees what their own questions raised, and may decide none of it", async () => {
  const mine = await call(rivera, "/api/inbox");
  assert.equal(mine.json.reviewer, false);
  assert.deepEqual(await inboxIds(rivera), [ids.draftA, ids.draftA2, ids.eventA].sort());
  assert.equal((await call(rivera, `/api/inbox/${ids.draftA}/decision`, { decision: "approved" })).status, 403);
});

test("a reviewer from another company, or of the other kind, is refused", async () => {
  assert.equal((await call(rossi, `/api/inbox/${ids.draftA}/decision`, { decision: "approved" })).status, 403);
  assert.equal((await call(haddad, `/api/inbox/${ids.draftA}/decision`, { decision: "approved" })).status, 403);
  assert.equal((await call(chen, `/api/inbox/${ids.draftA}/decision`, { decision: "filed" })).status, 400);
});

test("the approver is the signed-in reviewer, whatever the body says, and the thread resumes", async () => {
  const response = await call(chen, `/api/inbox/${ids.draftA}/decision`, { decision: "approved", decidedBy: "kc-someone-else", reviewer: "kc-rossi" });
  assert.equal(response.status, 200);
  assert.equal(response.json.decidedBy, "kc-chen");
  assert.deepEqual(
    resumed.map((turn) => [turn.threadId, turn.resume, turn.user.userId]),
    [[threads.a, { itemId: ids.draftA, decision: "approve" }, "kc-chen"]]
  );
  assert.deepEqual(scored.map((item) => [item.id, item.status, item.decidedBy, item.traceId]), [[ids.draftA, "approved", "kc-chen", "trace-1"]]);
  assert.equal((await call(chen, `/api/inbox/${ids.draftA}/decision`, { decision: "rejected" })).status, 409);
  assert.deepEqual(await inboxIds(chen), [ids.draftA2]);
});

test("nobody approves a draft their own question raised, and it is not in their inbox", async () => {
  assert.ok(!(await inboxIds(chen)).includes(ids.draftC));
  assert.equal((await call(chen, `/api/inbox/${ids.draftC}/decision`, { decision: "approved" })).status, 403);
});

test("a draft its conversation no longer waits on cannot be decided, and stays waiting", async () => {
  const response = await call(chen, `/api/inbox/${ids.draftA2}/decision`, { decision: "approved" });
  assert.equal(response.status, 409);
  assert.equal((await reviews.get(ids.draftA2))?.status, "waiting");
});

test("a conversation that waits for a reviewer takes no new question", async () => {
  waitsOn.set(threads.a, ids.draftA2);
  const response = await fetch(`${base}/api/threads/${threads.a}/runs/stream`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await token(rivera)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [{ id: "q2", type: "human", content: "And the maximum dose?" }] })
  });
  assert.equal(response.status, 409);
  waitsOn.set(threads.a, ids.draftA);
});

test("a safety reviewer files a report without resuming any thread", async () => {
  const before = resumed.length;
  const response = await call(haddad, `/api/inbox/${ids.eventA}/decision`, { decision: "filed", note: "Sent to the safety database." });
  assert.equal(response.status, 200);
  assert.equal(response.json.status, "filed");
  assert.equal(resumed.length, before);
});

test("an item submitted twice is one row with one deadline", async () => {
  const again = await reviews.submit({ id: ids.draftA2, kind: "draft", threadId: threads.a, tenantId: "pharma_a", question: "x", body: "x" });
  const { rows } = await pool.query("SELECT count(*)::int AS n, min(due_at) AS due FROM review_items WHERE id = $1", [ids.draftA2]);
  assert.equal(rows[0].n, 1);
  assert.equal(again.dueAt.getTime(), new Date(rows[0].due).getTime());
  const hours = (again.dueAt.getTime() - Date.now()) / 3_600_000;
  assert.ok(hours > 47 && hours <= 48, `a draft is due in 48 hours, got ${hours.toFixed(1)}`);
});

test("an outreach step waits for another sales rep: not the rep who asked, not a medical reviewer", async () => {
  assert.ok(!(await inboxIds(nair)).includes(ids.stepA));
  assert.ok(!(await inboxIds(chen)).includes(ids.stepA));
  assert.equal((await call(nair, `/api/inbox/${ids.stepA}/decision`, { decision: "approved" })).status, 403);
  assert.equal((await call(chen, `/api/inbox/${ids.stepA}/decision`, { decision: "approved" })).status, 403);
  assert.deepEqual(await inboxIds(fischer), [ids.stepA]);
  const response = await call(fischer, `/api/inbox/${ids.stepA}/decision`, { decision: "approved" });
  assert.equal(response.status, 200);
  assert.equal(response.json.decidedBy, "kc-fischer");
});

test("nobody decides an item any of their requests raised, not only the first request", async () => {
  assert.ok(!(await inboxIds(chen)).includes(ids.emailA));
  assert.equal((await call(chen, `/api/inbox/${ids.emailA}/decision`, { decision: "approved" })).status, 403);
  const { rows } = await pool.query("SELECT thread_id FROM review_requests WHERE item_id = $1 ORDER BY thread_id", [ids.emailA]);
  assert.deepEqual(rows.map((row) => row.thread_id), [threads.lena, threads.maya]);
});

// Lesson 19. The medinfo CLI is a client of these same routes with a Bearer token: it asks, reads
// the stream, and lists the inbox as the token's company sees it, and the server refuses it what
// it refuses the browser.
test("the CLI asks and reads the inbox with a token, and is refused what the browser is refused", async () => {
  const cli = (claims: JWTPayload) => createApi(base, () => token(claims));
  const threadId = await cli(rivera).startThread();
  cliThreads.push(threadId);
  const view = await readTurn(cli(rivera).ask(threadId, "What is the CardioNex dose?"), () => {});
  assert.equal(view.text, "Answered for pharma_a.");

  const seen = (await cli(rossi).inbox()).items.map((item) => item.id).filter((id) => id.includes(run));
  assert.ok(seen.length > 0 && seen.every((id) => id === ids.draftB), "a pharma_b reviewer sees only pharma_b items");
  await assert.rejects(cli(rivera).decide(ids.draftA, "approved"), new CliError("You cannot decide this item."));
  await assert.rejects(readTurn(cli(rivera).ask(threads.a, "Another question"), () => {}), /waits for a reviewer/);
});

// Week 2. The email test above submits a fixed id, so it would pass even if the fact-checker made
// one item per thread. This one runs the fact-checker itself: the same flagged email, checked from
// two threads, must raise one inbox item with two requests. The flagged sentence is approved in the
// US only, so no model is called for a suggestion.
test("the same flagged email checked from two threads raises one inbox item with two requests", async () => {
  const user = scriptUser("pharma_a", "US", ["sales-rep"]);
  const sentence = "Start CardioNex at 20mg once daily in adults with HFrEF.";
  // The id comes from the email's words, so an item left by an earlier run would be reused.
  await pool.query("DELETE FROM review_items WHERE id = $1", [`email-${contentKey("pharma_a", "DE", sentence)}`]);
  for (const threadId of [threads.checkOne, threads.checkTwo]) await reviews.createThread(threadId, user);

  const request = { text: sentence, country: "DE" };
  const first = await checker({ request, user, inbox: reviews, threadId: threads.checkOne });
  const second = await checker({ request, user, inbox: reviews, threadId: threads.checkTwo });

  assert.equal(first.checks[0].verdict, "NOT_APPROVED_IN_COUNTRY");
  assert.match(first.report, /REVIEW_REQUIRED/);
  assert.ok(first.itemId, "a flagged email goes to the inbox");
  assert.equal(second.itemId, first.itemId, "the second check names the same item");
  const items = await pool.query("SELECT count(*)::int AS n FROM review_items WHERE id = $1", [first.itemId]);
  assert.equal(items.rows[0].n, 1);
  const requests = await pool.query("SELECT thread_id FROM review_requests WHERE item_id = $1 ORDER BY thread_id", [first.itemId]);
  assert.deepEqual(requests.rows.map((row) => row.thread_id), [threads.checkOne, threads.checkTwo].sort());
});
