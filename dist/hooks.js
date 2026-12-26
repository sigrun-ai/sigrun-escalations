import { arr, bool, lit, map, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import { changedInbox } from "./keys.js";
import { TransitionError, claim, raise, resolve } from "./lifecycle.js";
import { notifyRaised, notifyReopened } from "./notify.js";
import { bucketFor } from "./store.js";
// Bounds mirror the escalate tool's parameters (tools.ts OptionSchema).
const CallSchema = obj({
    tool: str({ minLength: 1, maxLength: 200 }),
    arguments: map(unknown()),
}, { open: true });
const OptionSchema = obj({
    id: str({
        minLength: 1,
        maxLength: 64,
        pattern: "^[a-z0-9][a-z0-9_-]{0,63}$",
    }),
    label: str({ minLength: 1, maxLength: 200 }),
    detail: opt(str({ maxLength: 2000 })),
    calls: opt(arr(CallSchema, { maxItems: 16 })),
}, { open: true });
const KeySchema = str({ minLength: 1, maxLength: 200 });
const JobIdSchema = opt(str({ minLength: 1 }));
const StatusSchema = str();
async function context(deps, call, jobId) {
    if (call.conversationId === undefined) {
        throw new Error("escalation hooks need a conversation");
    }
    const meta = await deps.host.conversations.meta(call.conversationId);
    const effectiveJobId = jobId ?? meta.jobId;
    return {
        namespace: effectiveJobId === undefined ? "user" : `job:${effectiveJobId}`,
        bucket: await bucketFor(deps.host, meta.owner),
    };
}
/** Build the three published escalation hooks over one shared store. */
export function createPublishedHooks(deps) {
    const now = deps.now ?? (() => new Date());
    const raiseHook = {
        name: "escalation.raise",
        description: "Raise an asynchronous decision for the user. Dedups by namespace+key among unresolved items.",
        input: obj({
            key: KeySchema,
            title: str({ minLength: 1, maxLength: 200 }),
            body: str({ minLength: 1, maxLength: 20_000 }),
            options: arr(OptionSchema, { minItems: 1, maxItems: 8 }),
            allowInstruction: opt(bool({ default: false })),
            onAnswer: opt(union([
                lit("next-run"),
                lit("immediate"),
            ])),
            jobId: JobIdSchema,
        }, { open: true }),
        output: obj({
            id: str(),
            created: bool(),
            status: StatusSchema,
        }, { open: true }),
        async run(payload, call) {
            const args = payload;
            if (call.conversationId === undefined) {
                throw new Error("escalation hooks need a conversation");
            }
            const meta = await deps.host.conversations.meta(call.conversationId);
            const effectiveJobId = args.jobId ?? meta.jobId;
            const namespace = effectiveJobId === undefined ? "user" : `job:${effectiveJobId}`;
            const bucket = await bucketFor(deps.host, meta.owner);
            const onAnswer = args.onAnswer ?? (effectiveJobId === undefined ? "immediate" : "next-run");
            if (onAnswer === "next-run" && effectiveJobId === undefined) {
                throw new Error("escalation.raise: next-run needs a scheduled job run; use immediate");
            }
            const uniqueIds = new Set(args.options.map((option) => option.id));
            if (uniqueIds.size !== args.options.length) {
                throw new Error("escalation.raise: option ids must be unique");
            }
            const owner = bucket.kind === "user" ? bucket.user : undefined;
            // The lookup and insertion share the store's one serialized callback.
            const result = await deps.store.update(bucket, (items) => {
                const existing = items.find((item) => item.namespace === namespace &&
                    item.key === args.key &&
                    item.status !== "resolved");
                if (existing !== undefined) {
                    return { items, result: { item: existing, created: false } };
                }
                const item = raise({
                    ...(owner === undefined ? {} : { owner }),
                    namespace,
                    key: args.key,
                    title: args.title,
                    body: args.body,
                    options: [...args.options],
                    allowInstruction: args.allowInstruction ?? false,
                    onAnswer,
                    source: {
                        ...(effectiveJobId === undefined ? {} : { jobId: effectiveJobId }),
                        conversationId: call.conversationId,
                    },
                }, now());
                return { items: [...items, item], result: { item, created: true } };
            });
            if (result.created) {
                await notifyRaised(deps.host, result.item);
                changedInbox(deps.host, result.item.id);
            }
            return {
                id: result.item.id,
                created: result.created,
                status: result.item.status,
            };
        },
    };
    const takeHook = {
        name: "escalation.take",
        description: "Claim an answered escalation for the calling conversation, or report its current status.",
        input: obj({ key: KeySchema, jobId: JobIdSchema }, { open: true }),
        output: obj({
            status: StatusSchema,
            id: opt(str()),
            option: opt(str()),
        }, { open: true }),
        async run(payload, call) {
            const args = payload;
            const { namespace, bucket } = await context(deps, call, args.jobId);
            const conversationId = call.conversationId;
            // Take stays in the caller's bucket: another user's item is never
            // claimable (and its runSettled release sweep must not reach it).
            const found = await deps.store.update(bucket, (items) => {
                const item = items.find((entry) => entry.namespace === namespace &&
                    entry.key === args.key &&
                    entry.status !== "resolved");
                if (item === undefined)
                    return { items, result: undefined };
                if (item.status === "answered" ||
                    (item.status === "claimed" && item.claim?.conversationId === conversationId)) {
                    const claimed = claim(item, conversationId, now());
                    // Idempotent re-claim returns the item unchanged: keep the
                    // original array so the store's no-write fast path applies.
                    const next = claimed === item
                        ? items
                        : items.map((entry) => (entry === item ? claimed : entry));
                    return {
                        items: next,
                        result: {
                            status: "claimed",
                            id: claimed.id,
                            ...(claimed.answer?.option === undefined
                                ? {}
                                : { option: claimed.answer.option }),
                        },
                    };
                }
                return {
                    items,
                    result: {
                        status: item.status,
                        id: item.id,
                        ...(item.answer?.option === undefined
                            ? {}
                            : { option: item.answer.option }),
                    },
                };
            });
            return found ?? { status: "none" };
        },
    };
    const resolveHook = {
        name: "escalation.resolve",
        description: "Resolve an escalation claimed by the calling conversation after carrying out its answer.",
        input: obj({
            id: str({ minLength: 1 }),
            outcome: union([lit("done"), lit("failed")]),
            note: opt(str({ maxLength: 4000, default: "" })),
        }, { open: true }),
        output: obj({ status: StatusSchema }, { open: true }),
        async run(payload, call) {
            const args = payload;
            const { bucket } = await context(deps, call, undefined);
            const conversationId = call.conversationId;
            // A TransitionError (wrong claimant / not claimed) propagates: the
            // caller sees `failed` with the code as the message.
            const item = await deps.store.update(bucket, (items) => {
                const index = items.findIndex((candidate) => candidate.id === args.id);
                if (index < 0)
                    throw new TransitionError("not_found");
                const resolved = resolve(items[index], conversationId, args.outcome, args.note ?? "", now());
                const next = [...items];
                next[index] = resolved;
                return { items: next, result: resolved };
            });
            // Mirrors escalation_resolve: a failed claim reopens for the owner.
            if (args.outcome === "failed")
                await notifyReopened(deps.host, item);
            changedInbox(deps.host, item.id);
            return { status: item.status };
        },
    };
    const approvedCallsHook = {
        name: "escalation.approved-calls",
        description: "The tool calls authorized by the chosen options of escalations the calling conversation has claimed.",
        input: obj({ jobId: JobIdSchema }, { open: true }),
        output: obj({
            calls: arr(obj({
                id: str(),
                tool: str(),
                arguments: map(unknown()),
            })),
        }, { open: true }),
        async run(payload, call) {
            const args = payload;
            const { namespace, bucket } = await context(deps, call, args.jobId);
            const conversationId = call.conversationId;
            const items = await deps.store.list(bucket);
            const calls = items.flatMap((item) => {
                if (item.namespace !== namespace ||
                    item.status !== "claimed" ||
                    item.claim?.conversationId !== conversationId) {
                    return [];
                }
                const chosen = item.options.find((option) => option.id === item.answer?.option);
                return (chosen?.calls ?? []).map((entry) => ({
                    id: item.id,
                    tool: entry.tool,
                    arguments: entry.arguments,
                }));
            });
            return { calls };
        },
    };
    return [raiseHook, takeHook, resolveHook, approvedCallsHook];
}
