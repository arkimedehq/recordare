// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright © 2026 Andrea Genovese

/**
 * Intents and initiatives (D53, WORK_PLAN 8.12c): the agent's own things to do, and what it decides to say or do about
 * them, pushed to the clients. This first cut needs no model (the economy level): the intents come from what the memory
 * already holds —
 * - an open plan past its date: an `ask` ("did it happen?") the day after, kept for a week;
 * - no reminder of a plan nobody asked to be reminded of (the maintainer's rule, 2026-11-03: a reminder only when asked —
 *   a request, or a promise of mine; "tomorrow Chloé has a test" is told, not asked);
 * - a question the agent holds (a thought of kind `question`): a `lookup` for the host agent, kept two weeks.
 * An intent is armed once per source (a plan asked about once, a question looked up once); it fires when due, outside
 * the memory's quiet hours and within the daily limit per person; what the client reports steers it (declined →
 * cancelled; ignored → asked again a week later, then cancelled; nobody came in time → expired, quietly — the maintainer's
 * rule: speak when someone who can answer is there, and presence is the host's knowledge). Private plans are left alone
 * (D52: an initiative addresses a person; a private plan would be told to the wrong one). All SQL is parameterised; the
 * only interpolations are constant column lists and the privacy predicate.
 */
import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, type EntityManager } from 'typeorm';
import { type Env } from '../config/env';
import { LLM_PORT, type LlmPort } from '../llm/llm.port';
import { qualityProfile, type QualityProfileName } from '../engine/quality-profile';
import { localDate, type Precision } from '../engine/time';
import { INITIATIVE_SYSTEM, INITIATIVE_VERSION, type InitiativeOutput, initiativeSchema } from './initiative.prompt';
import { ACCEPTED, REJECTED, LEARNING, acceptance, dayPart, experience, preferredChannel, type Experience } from './learning';
import { initiativeText } from '../lang/initiative';
import { saysRelativeDay } from '../lang/periods';
import { overlap } from '../lang/overlap';
import { containsPhrase, normalize, RELATION_GROUPS } from '../lang';
import { episodeVisible, noteVisible, PUBLIC_ONLY } from '../recall/privacy';
import { TelemetryService } from '../telemetry/telemetry.service';
import { DELIVERY_CHANNELS } from './initiative.responses';
import { episodeInformant, householdAnswerer, informantTrust, itemSource, learningStage, type LearningStage, TEACH_TRUST } from '../engine/learning';
import { WebhooksService } from './webhooks.service';

export type InitiativeKind = 'say' | 'ask' | 'lookup' | 'do';
export type InitiativeStatus = 'pending' | 'offered' | 'said' | 'asked' | 'ignored' | 'declined' | 'done' | 'failed' | 'expired';
export const OUTCOMES = ['said', 'asked', 'ignored', 'declined', 'done', 'failed', 'expired'] as const;
/** Where an initiative reached the person (D55): in a turn (the memory context), a chat, messaging, by voice, on a panel. */
export { DELIVERY_CHANNELS } from './initiative.responses';
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number];
export type Reaction = 'positive' | 'neutral' | 'negative';

/** A way to reach a person (D55 §5c): one of their verified identities on a channel — `homeassistant` / `person.chloe`, `telegram` / a chat id. */
export interface Address { channel: string; id: string }

/** The first address on each channel (`for.addressOn`): a template that cannot index a list (a Hermes webhook route,
 * `{data.for.addressOn.telegram}`) still finds the person. Addresses come oldest first. */
export function addressOn(addresses: Address[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of addresses) if (!(a.channel in out)) out[a.channel] = a.id;
  return out;
}

export interface InitiativeView {
  id: string; seq: number; kind: InitiativeKind; for: { personId: string; name: string; addresses: Address[]; addressOn: Record<string, string> } | null; text: string; reason: string; worth: number | null;
  episodeIds: string[]; dueAt: string; expiresAt: string; status: InitiativeStatus; outcomeAt: string | null; reply: string | null;
  createdAt: string;
  /** D55: timed (a time was asked for) or flexible (a window, the moment chosen by Recordare). */
  timing: 'timed' | 'flexible';
  window: { notBefore: string; notAfter: string };
  /** Where it was offered, or will be delivered (a client's declared channel); null: at the person's next presence or turn. */
  channel: string | null;
  /** The acceptable channels in order (D55 §5b): the client delivers on the first that reaches the person now. */
  channels: DeliveryChannel[];
  /** How surely the person must be recognised before hearing it (D55: medium, or high for what came from a private message). */
  identity: { required: 'medium' | 'high' };
  /** The client's own ids of the messages its intent came from: a host recognises a reminder it scheduled itself. */
  source: { conversation: string; messageIds: string[] } | null;
  offeredAt: string | null;
  /** When Recordare pushed it to its channel (event `initiative.deliver`: deliver it now there). */
  pushedAt: string | null;
}

interface Row {
  id: string; seq: string; kind: InitiativeKind; for_person_id: string | null; for_name: string | null; text: string; reason: string; worth: number | null;
  episode_ids: string[]; due_at: Date; expires_at: Date; status: InitiativeStatus; outcome_at: Date | null; reply: string | null; created_at: Date;
  timing: 'timed' | 'flexible'; identity_required: 'medium' | 'high'; channel: string | null; channels: DeliveryChannel[]; offered_at: Date | null;
  for_addresses: Address[] | null;
  source_conversation: string | null; source_messages: string[]; pushed_at: Date | null;
}

const COLUMNS = `i.id, i.seq::text, i.kind::text, i.for_person_id, (SELECT display_name FROM persons WHERE id = i.for_person_id) AS for_name,
  i.text, i.reason, i.worth, i.episode_ids, i.due_at, i.expires_at, i.status::text, i.outcome_at, i.reply, i.created_at,
  i.timing, i.identity_required, i.channel, i.channels, i.offered_at, i.pushed_at,
  (SELECT json_agg(json_build_object('channel', x.channel, 'id', x.external_id) ORDER BY x.created_at) FROM external_identities x
     WHERE x.person_id = i.for_person_id AND x.kind = 'participant' AND x.channel IS NOT NULL AND x.verified_at IS NOT NULL) AS for_addresses,
  (SELECT c.external_id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.id = i.source_message_ids[1]) AS source_conversation,
  ARRAY(SELECT m.external_id FROM messages m WHERE m.id = ANY(i.source_message_ids) ORDER BY m.sent_at) AS source_messages`;

/**
 * The confidence a person must be recognised with (D55), by the initiative's sensitivity: a platform account or a link
 * code is 1; a declared name, a voiceprint or a face comes with the agent's own number.
 */
export const IDENTITY_THRESHOLD: Record<'medium' | 'high', number> = { medium: 0.6, high: 0.85 };

/** Who is there to receive an initiative: an identified person (or the memory's self), with how surely; or nobody known. */
export interface Recipient {
  /** The person recognised (the memory's own id for its self); null: someone not identified. */
  personId: string | null;
  confidence: number;
  /** The conversation the person is talking in (a turn), when there is one. */
  conversationId?: string;
}

/** How far back a past plan is still asked about, how far ahead a plan is reminded of; the ask waits two days after the
 * plan's end — people tell how it went the day after on their own, and asking first is a nag. */
/**
 * The local days an intent may be said on: from its due day (today at the earliest) to the last before it lapses. A
 * timed request or promise is said at the moment the person chose (pushed then, quiet hours or not): that day alone.
 */
function sayDays(t: { kind: string; timed: boolean; due_at: Date; expires_at: Date }, now: Date, tz: string): { from: string; to: string } {
  const from = localDate(t.due_at > now ? t.due_at : now, tz);
  return { from, to: t.timed && (t.kind === 'request' || t.kind === 'promise') ? from : localDate(new Date(t.expires_at.getTime() - 1), tz) };
}

const ASK_BACK_DAYS = 30;
const ASK_AFTER_DAYS = 2;
const ASK_KEEP_DAYS = 7;
const LOOKUP_KEEP_DAYS = 14;
/** An ignored initiative is asked again after this, then no more. */
const RETRY_AFTER_DAYS = 7;
const MAX_ATTEMPTS = 2;
const DAY_MS = 86_400_000;
/** A learning question to a person at most once a day: less than 24 h, so one given at the same hour each day is not pushed later and later. */
const LEARN_GAP_HOURS = 20;
/** 8.16 F3: a young memory asks more — up to two learning questions a day per person. */
const LEARN_GAP_HOURS_YOUNG = 8;
/** 8.16 F3: a failed step of a procedure is asked about within this many days of the run. */
const STEP_ASK_DAYS = 7;
/**
 * A question put in a turn (offered there) that no answer has closed after this many hours is ignored — not kept open to
 * its end (two weeks), where it held every other learning question to that person (Kinox, 2026-11-23 → 12-07: one
 * "who is X?" heard by someone else, never answered, stopped them all). By then the extraction of that conversation has
 * run (it closes the intent of an answered question), the idle trigger being minutes.
 */
const TURN_ASK_HOURS = 6;
/** Below this worth (the model's, balanced and full) an initiative is not said — and its intent is dropped, not postponed. */
const WORTH_FLOOR = 0.3;

/** The rows of an UPDATE … RETURNING as TypeORM hands them back (`[rows, count]`). */
function updated<T>(res: unknown): T[] {
  return Array.isArray(res) && Array.isArray(res[0]) ? (res[0] as T[]) : (res as T[]);
}

export function view(r: Row): InitiativeView {
  return {
    id: r.id, seq: Number(r.seq), kind: r.kind,
    for: r.for_person_id
      ? { personId: r.for_person_id, name: r.for_name ?? '', addresses: r.for_addresses ?? [], addressOn: addressOn(r.for_addresses ?? []) }
      : null,
    text: r.text, reason: r.reason, worth: r.worth, episodeIds: r.episode_ids, dueAt: r.due_at.toISOString(), expiresAt: r.expires_at.toISOString(),
    status: r.status, outcomeAt: r.outcome_at?.toISOString() ?? null, reply: r.reply, createdAt: r.created_at.toISOString(),
    timing: r.timing, window: { notBefore: r.due_at.toISOString(), notAfter: r.expires_at.toISOString() }, channel: r.channel, channels: r.channels,
    identity: { required: r.identity_required },
    source: r.source_conversation ? { conversation: r.source_conversation, messageIds: r.source_messages } : null,
    offeredAt: r.offered_at?.toISOString() ?? null,
    pushedAt: r.pushed_at?.toISOString() ?? null,
  };
}

/**
 * Identities that recognise a person present — a voiceprint, a face, a Home Assistant person (D55 §5c.1) — not addresses
 * a message can reach: an initiative goes by messaging only to an address on another channel (dev_timing b7, 2026-11-06).
 */
export const PRESENCE_IDENTITY_CHANNELS = ['voice', 'face', 'homeassistant'] as const;

/**
 * Timing v0 (D55 F2a; RESEARCH_NOTES H14): the clock's decision to push an initiative now on a channel that always
 * reaches the person — an explicit cost-sensitive gate (PRISM-like): deliver when p ≥ the kind's threshold. A timed one
 * is pushed at its time (within a grace); a flexible one when p = prior (the model's worth, or a default) × the fit of the
 * hour (the kind's preferred local hours) × fatigue (what this person already got today) passes the threshold; an owed
 * one (a request, a promise) at the last chance before its window ends. Constants are a first guess, logged with every
 * decision so the learner (F4) replaces them.
 */
export const TIMING = {
  timedPushGraceMs: 2 * 3_600_000,
  lastChanceMs: 2 * 3_600_000,
  preferred: { say: [9, 21], ask: [10, 20], do: [9, 21], lookup: [0, 24] } as Record<InitiativeKind, [number, number]>,
  threshold: { say: 0.5, ask: 0.6, do: 0.6, lookup: 0.5 } as Record<InitiativeKind, number>,
  defaultPrior: 0.7,
  offHoursFit: 0.3,
};

export interface MomentInput {
  kind: InitiativeKind;
  timing: 'timed' | 'flexible';
  worth: number | null;
  /** A request they made or a promise I made: owed, so not left to lapse. */
  owed: boolean;
  localHour: number;
  preferred: [number, number];
  deliveredToday: number;
  sinceDueMs: number;
  untilEndMs: number;
  /** Timing v1 (F4): the fit of this moment learnt from the person's outcomes, in place of v0's fit of the hour. */
  fit?: number;
}

export function decideMoment(m: MomentInput): { p: number; threshold: number; deliver: boolean; reason: string } {
  const threshold = TIMING.threshold[m.kind];
  if (m.timing === 'timed') {
    const p = m.sinceDueMs >= 0 && m.sinceDueMs < TIMING.timedPushGraceMs ? 1 : 0;
    return { p, threshold, deliver: p >= threshold, reason: p ? 'timed' : 'timed_missed' };
  }
  const [from, to] = m.preferred;
  const fits = from <= to ? m.localHour >= from && m.localHour < to : m.localHour >= from || m.localHour < to;
  const fit = m.fit ?? (fits ? 1 : TIMING.offHoursFit);
  const p = Math.min(1, Math.max(0, (m.worth ?? TIMING.defaultPrior) * fit / (1 + m.deliveredToday)));
  if (p >= threshold) return { p, threshold, deliver: true, reason: 'moment' };
  if (m.owed && m.untilEndMs <= TIMING.lastChanceMs) return { p, threshold, deliver: true, reason: 'last_chance' };
  return { p, threshold, deliver: false, reason: fits ? 'low' : 'off_hours' };
}

/** The timing policies (D55): which of them learn from outcomes (F4) and which weigh the moment's context (F6). */
export type TimingPolicy = 'v0' | 'v1' | 'v2' | 'due';
export function timingPolicy(config: ConfigService<Env, true>): { policy: TimingPolicy; learns: boolean; learn: boolean; context: boolean; v2: boolean } {
  const policy = (config.get('INITIATIVE_TIMING', { infer: true }) ?? 'v0') as TimingPolicy;
  const shadow = policy === 'v0' && !!config.get('INITIATIVE_TIMING_SHADOW', { infer: true });
  const v2 = policy === 'v2';
  const learns = policy === 'v1' || v2;
  // learn / context: worked out — applied by the policy, only logged beside v0 in shadow.
  return { policy, learns, learn: learns || shadow, context: v2 || shadow, v2 };
}

/**
 * Timing v2 (F6): why the moment's context holds a flexible initiative back — the person just declined or ignored one
 * (`cooldown`), is busy (`busy`, a client said so), is in a conversation with others (`conversation`), or has often not
 * taken one in company (`learnt_company`). Never a time the person chose: a timed request or promise goes anyway.
 */
export type MomentHold = 'cooldown' | 'busy' | 'conversation' | 'learnt_company';

@Injectable()
export class InitiativeService {
  private readonly log = new Logger(InitiativeService.name);

  constructor(
    private readonly db: DataSource,
    private readonly config: ConfigService<Env, true>,
    private readonly webhooks: WebhooksService,
    private readonly telemetry: TelemetryService,
    @Inject(LLM_PORT) private readonly llm: LlmPort,
  ) {}

  /** Every memory with something that could be due: arm, fire, expire. Hourly (the initiative processor) and on demand. */
  async sweepAll(now: Date): Promise<void> {
    const memories: Array<{ person_id: string }> = await this.db.query(
      `SELECT o.person_id FROM memories o WHERE EXISTS (SELECT 1 FROM episodes e WHERE e.memory_id = o.person_id AND e.kind IN ('plan', 'event'))
         OR EXISTS (SELECT 1 FROM notes n WHERE n.memory_id = o.person_id AND n.category = 'question')
         OR EXISTS (SELECT 1 FROM intents t WHERE t.memory_id = o.person_id AND t.status IN ('armed', 'fired'))
         -- someone heard named whom it does not know (a gap, D55 F2b)
         OR EXISTS (SELECT 1 FROM persons p JOIN episode_people ep ON ep.person_id = p.id WHERE p.memory_id = o.person_id AND p.relation IS NULL)
         -- 8.16 F3: something read still pending, a step of a procedure that failed
         OR EXISTS (SELECT 1 FROM notes n WHERE n.memory_id = o.person_id AND n.origin = 'learned' AND n.pending AND n.status = 'current')
         OR EXISTS (SELECT 1 FROM procedure_runs r WHERE r.memory_id = o.person_id AND r.outcome = 'failed')
         -- what was given or waits to be (D55): settled, pushed or lapsed even when no intent is open any more
         OR EXISTS (SELECT 1 FROM initiatives i WHERE i.memory_id = o.person_id AND i.status IN ('pending', 'offered'))`);
    for (const { person_id } of memories) {
      try { await this.sweep(person_id, now); } catch (err) { this.log.warn(`initiative sweep failed for ${person_id}: ${(err as Error).name}`); }
    }
  }

  async sweep(memoryId: string, now: Date): Promise<{ armed: number; fired: number; expired: number }> {
    const armed = await this.arm(memoryId, now);
    await this.settle(memoryId, now);
    const expired = await this.expire(memoryId, now);
    const fired = await this.fire(memoryId, now);
    await this.push(memoryId, now);
    return { armed, fired, expired };
  }

  /** Intents from what the memory holds; sources that moved on (a plan confirmed or cancelled, a question retired) close theirs. */
  private async arm(memoryId: string, now: Date): Promise<number> {
    let armed = 0;
    // Plans, and events told ahead of their day ("tomorrow Chloé has her geometry test": an appointment, recorded as an event).
    const plans: Array<{ id: string; kind: string; content: string; occurred_at: Date; ends_at: Date; date_precision: Precision; subject_person_id: string | null; past: boolean }> = await this.db.query(
      `SELECT e.id, e.kind::text, e.content, e.occurred_at, COALESCE(e.occurred_until, e.occurred_at) AS ends_at, e.date_precision::text,
         CASE WHEN e.subject_kind = 'contact' THEN e.subject_person_id END AS subject_person_id,
         e.occurred_at < $2 AS past
       FROM episodes e
       WHERE e.memory_id = $1 AND e.deleted_at IS NULL AND e.invalidated_at IS NULL AND e.duplicate_of IS NULL
         AND (e.kind = 'plan' OR (e.kind = 'event' AND EXISTS (SELECT 1 FROM episode_evidence pv JOIN messages pm ON pm.id = pv.message_id
           WHERE pv.episode_id = e.id AND pm.sent_at < e.occurred_at)))
         AND e.occurred_at IS NOT NULL AND e.author_role <> 'tool' AND e.origin NOT IN ('assistant_stated', 'learned')
         AND (e.kind = 'event' OR e.plan_status IN ('open', 'confirmed'))
         AND COALESCE(e.occurred_until, e.occurred_at) < $2::timestamptz - make_interval(days => $4) AND e.occurred_at > $2::timestamptz - make_interval(days => $3)
         AND ${episodeVisible('e', PUBLIC_ONLY)}
         -- a plan nobody told ahead of its day is a decision, not an appointment: nothing to ask "how did it go" about
         AND NOT (e.occurred_at < $2 AND EXISTS (SELECT 1 FROM episode_evidence pv WHERE pv.episode_id = e.id)
           AND NOT EXISTS (SELECT 1 FROM episode_evidence pv JOIN messages pm ON pm.id = pv.message_id WHERE pv.episode_id = e.id AND pm.sent_at < e.occurred_at))
         -- a plan confirmed by a telling at or after its start: they said how it went, nothing to ask
         AND NOT (e.occurred_at < $2 AND EXISTS (SELECT 1 FROM plan_events pe JOIN messages pm ON pm.id = pe.evidence_message_id
           WHERE pe.plan_id = e.id AND pe.patch = 'confirm' AND pm.sent_at >= e.occurred_at AND pm.sent_at <= $2))`, [memoryId, now, ASK_BACK_DAYS, ASK_AFTER_DAYS]);
    // A request or a promise about the same thing, for the same person, around the same days: that one speaks, not the plan.
    const owed: Array<{ content: string; for_person_id: string | null; due_at: Date }> = plans.length ? await this.db.query(
      `SELECT content, for_person_id, due_at FROM intents WHERE memory_id = $1 AND kind IN ('promise', 'request')`, [memoryId]) : []; // any state: said, lapsed or withdrawn, it was the one
    // An appointment told as an event has no outcome patch: a later episode of the same person on the same thing is its outcome.
    const after: Array<{ id: string; subject_person_id: string | null; content: string; occurred_at: Date }> = plans.some((p) => p.kind === 'event' && p.past)
      ? await this.db.query(`SELECT id, CASE WHEN subject_kind = 'contact' THEN subject_person_id END AS subject_person_id, content, occurred_at
          FROM episodes WHERE memory_id = $1 AND kind = 'event' AND deleted_at IS NULL AND occurred_at > $2::timestamptz - make_interval(days => $3)
            AND occurred_at <= $2`, [memoryId, now, ASK_BACK_DAYS]) : [];
    for (const p of plans) {
      if (p.kind === 'event' && p.past && after.some((a) => a.id !== p.id && a.subject_person_id === p.subject_person_id
        && a.occurred_at >= p.occurred_at && overlap(a.content, p.content))) continue;
      if (owed.some((o) => o.for_person_id === p.subject_person_id && Math.abs(o.due_at.getTime() - p.occurred_at.getTime()) < 3 * DAY_MS && overlap(o.content, p.content))) continue;
      const kind = 'open_plan';
      const due = new Date(p.ends_at.getTime() + ASK_AFTER_DAYS * DAY_MS);
      const expires = new Date(due.getTime() + ASK_KEEP_DAYS * DAY_MS);
      const r = await this.db.query(
        `INSERT INTO intents (memory_id, kind, content, for_person_id, episode_id, due_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (episode_id, kind) WHERE episode_id IS NOT NULL DO NOTHING RETURNING id`,
        [memoryId, kind, p.content, p.subject_person_id, p.id, due, expires]);
      armed += r.length;
    }
    // A question the agent holds becomes a look-up — unless it asks about the outcome of a plan (the ask the day after
    // covers it), or the question it supersedes (the thought pass revised it) was already looked up.
    const questions: Array<{ id: string; content: string; subject: string | null }> = await this.db.query(
      `SELECT n.id, n.content, CASE WHEN n.subject_kind = 'contact' THEN n.subject_person_id END AS subject FROM notes n
       WHERE n.memory_id = $1 AND n.category = 'question' AND n.status = 'current' AND n.deleted_at IS NULL AND NOT n.pending
         -- a question about an open plan's outcome is the ask after its day; once the plan is confirmed, asking more is fine
         AND NOT EXISTS (SELECT 1 FROM note_evidence x JOIN episodes e ON e.id = x.episode_id WHERE x.note_id = n.id AND e.kind = 'plan' AND e.plan_status = 'open')
         -- a question about my own doings (it rests on my replies: did I keep my promise?) is no look-up for the host
         AND NOT EXISTS (SELECT 1 FROM note_evidence x JOIN messages m ON m.id = x.message_id WHERE x.note_id = n.id AND m.role = 'assistant')
         AND NOT EXISTS (SELECT 1 FROM intents t WHERE t.kind IN ('lookup', 'own') AND t.note_id = n.supersedes)
         AND NOT EXISTS (SELECT 1 FROM intents t WHERE t.kind IN ('lookup', 'own') AND t.note_id = n.id)`, [memoryId]);
    const [mem]: Array<{ mode: string; learn_from_outside: boolean | null }> = await this.db.query(
      `SELECT mode, learn_from_outside FROM memories WHERE person_id = $1`, [memoryId]);
    // 8.16 F3: an entity memory that learns grows by stages — young, it asks more (two learning questions a day).
    const learns = mem?.mode === 'entity' && mem.learn_from_outside !== false;
    const stage: LearningStage | null = learns ? (await learningStage(this.db, memoryId, {
      young: this.config.get('LEARNING_STAGE_YOUNG', { infer: true }) ?? 30, grown: this.config.get('LEARNING_STAGE_GROWN', { infer: true }) ?? 150 })).stage : null;
    const gap = stage === 'young' ? LEARN_GAP_HOURS_YOUNG : LEARN_GAP_HOURS;
    for (const q of questions) {
      // D55 F2b: whom to ask. A question about the world goes to the agent's tools (a look-up); one about a person to
      // someone who could know — that person when they talk to me, else whoever told me most about them (the holder of a
      // personal memory, an identified contact in an entity memory); nobody to ask: not asked. One question at a time
      // for each person.
      const to = q.subject ? await this.answerer(memoryId, q.subject, mem?.mode === 'entity') : null;
      if (q.subject && to === undefined) continue;
      if (to !== null && to !== undefined) {
        if (await this.learningBusy(memoryId, to === 'holder' ? null : to, now, gap)) continue;
      }
      const r = await this.db.query(
        `INSERT INTO intents (memory_id, kind, content, for_person_id, note_id, due_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (note_id, kind) WHERE note_id IS NOT NULL DO NOTHING RETURNING id`,
        [memoryId, q.subject ? 'own' : 'lookup', q.content, to && to !== 'holder' ? to : null, q.id, now, new Date(now.getTime() + LOOKUP_KEEP_DAYS * DAY_MS)]);
      armed += r.length;
    }
    armed += await this.armGaps(memoryId, now, mem?.mode === 'entity', gap);
    if (stage) {
      // 8.16 F3, in this order: what I read touching someone ahead; then the learning questions — a contradiction, a
      // failed step, something read to confirm — before the confirmations of what I heard.
      armed += await this.armLearned(memoryId, now, stage);
      armed += await this.armChecks(memoryId, now, stage, gap, true);
      armed += await this.armSteps(memoryId, now, gap);
      armed += await this.armChecks(memoryId, now, stage, gap, false);
    }
    armed += await this.armConfirms(memoryId, now, mem?.mode === 'entity', gap);
    // A source that moved on closes its intent: the plan confirmed, cancelled or rescheduled; the question answered or forgotten.
    await this.db.query(
      `UPDATE intents t SET status = 'done', updated_at = now() FROM episodes e
       WHERE t.memory_id = $1 AND t.status IN ('armed', 'fired') AND t.episode_id = e.id
         AND ((t.kind = 'open_plan' AND e.plan_status NOT IN ('open', 'confirmed'))
              OR e.deleted_at IS NOT NULL OR e.invalidated_at IS NOT NULL)`, [memoryId]);
    await this.db.query(
      `UPDATE intents t SET status = 'done', updated_at = now() FROM notes n
       WHERE t.memory_id = $1 AND t.status IN ('armed', 'fired') AND t.note_id = n.id AND (n.status <> 'current' OR n.deleted_at IS NOT NULL
         OR (t.kind = 'check' AND NOT n.pending))`, [memoryId]);
    // 8.16 F3: a failed step whose household way was taught since — nothing to ask.
    await this.db.query(
      `UPDATE intents t SET status = 'done', updated_at = now() FROM procedure_runs r
       WHERE t.memory_id = $1 AND t.kind = 'step' AND t.status = 'armed' AND r.id = t.procedure_run_id
         AND EXISTS (SELECT 1 FROM procedure_variants v WHERE v.procedure_id = r.procedure_id AND v.step = r.step AND v.at >= r.at AND v.retired_at IS NULL)`,
      [memoryId]);
    return armed;
  }

  /**
   * Gaps (D55 F2b): someone the memory heard named (in an episode) but does not know who they are — no relation, nothing
   * held about them (a fact, a note), and not a speaker of their own — is asked about once, of whoever named them most:
   * "Who is Elena?". No model. One question at a time per person asked; never twice about the same person (an answer
   * or a "don't know" alike: the intent is done). Closed when the gap closes before it is asked.
   */
  private async armGaps(memoryId: string, now: Date, entity: boolean, gap = LEARN_GAP_HOURS): Promise<number> {
    const gaps: Array<{ id: string; display_name: string }> = await this.db.query(
      `SELECT p.id, p.display_name FROM persons p
       WHERE p.memory_id = $1 AND p.id <> $1 AND p.relation IS NULL
         AND EXISTS (SELECT 1 FROM episodes e WHERE e.memory_id = $1 AND e.deleted_at IS NULL AND e.invalidated_at IS NULL
           AND (e.subject_person_id = p.id OR EXISTS (SELECT 1 FROM episode_people ep WHERE ep.episode_id = e.id AND ep.person_id = p.id)))
         AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.memory_id = $1 AND m.author_person_id = p.id)
         AND NOT EXISTS (SELECT 1 FROM external_identities x WHERE x.person_id = p.id)
         AND NOT EXISTS (SELECT 1 FROM facts f WHERE f.memory_id = $1 AND f.subject_person_id = p.id AND f.status = 'current' AND f.deleted_at IS NULL)
         AND NOT EXISTS (SELECT 1 FROM notes n WHERE n.memory_id = $1 AND n.subject_person_id = p.id AND n.status = 'current'
           AND n.deleted_at IS NULL AND n.category <> 'question')
         AND NOT EXISTS (SELECT 1 FROM intents t WHERE t.kind = 'who' AND t.about_person_id = p.id)
       ORDER BY p.created_at, p.display_name`, [memoryId]);
    let armed = 0;
    const names: Array<{ id: string; display_name: string }> = gaps.length
      ? await this.db.query(`SELECT id, display_name FROM persons WHERE memory_id = $1`, [memoryId]) : [];
    for (const g of gaps) {
      if (relationInName(g, names)) continue;
      const to = await this.answerer(memoryId, g.id, entity);
      if (to === undefined || to === g.id) continue; // nobody to ask (they would be asked who they are themselves)
      if (await this.learningBusy(memoryId, to === 'holder' ? null : to, now, gap)) continue;
      const r = await this.db.query(
        `INSERT INTO intents (memory_id, kind, content, for_person_id, about_person_id, due_at, expires_at) VALUES ($1, 'who', $2, $3, $4, $5, $6)
         ON CONFLICT (about_person_id, kind) WHERE about_person_id IS NOT NULL DO NOTHING RETURNING id`,
        [memoryId, g.display_name, to === 'holder' ? null : to, g.id, now, new Date(now.getTime() + LOOKUP_KEEP_DAYS * DAY_MS)]);
      armed += r.length;
    }
    // The gap closed before it was asked (a relation set, something learnt about them): nothing to ask.
    await this.db.query(
      `UPDATE intents t SET status = 'done', updated_at = now() FROM persons p
       WHERE t.memory_id = $1 AND t.kind = 'who' AND t.status = 'armed' AND p.id = t.about_person_id
         AND (p.relation IS NOT NULL
           OR EXISTS (SELECT 1 FROM facts f WHERE f.subject_person_id = p.id AND f.status = 'current' AND f.deleted_at IS NULL)
           OR EXISTS (SELECT 1 FROM notes n WHERE n.subject_person_id = p.id AND n.status = 'current' AND n.deleted_at IS NULL AND n.category <> 'question'))`,
      [memoryId]);
    return armed;
  }

  /**
   * Confirmations (D55 F2b, the household curve: most of what the memory half-knows is a note heard once — "Giada goes
   * swimming on Wednesdays", not Mondays too): a note about a person — a habit, a preference, their profile, a
   * relation — that the memory guessed (inferred) or heard once, at least a day old, is asked about once of who could
   * know: "I understood this: … Is that right, or is there more?". No model. Not a note learnt from an answer to one of
   * my questions (that is the answer), not a private one, not one revising a note already asked about. After the gaps;
   * one learning question at a time per person, at most one a day (`learningBusy`).
   */
  private async armConfirms(memoryId: string, now: Date, entity: boolean, gap = LEARN_GAP_HOURS): Promise<number> {
    // A note's versions (the patterns pass rewrites a guess every night) count as one: its age is the first version's,
    // and a confirmation asked about any version covers them all (D55 F2b confirm1: a guess rewritten nightly never
    // turned a day old).
    const notes: Array<{ id: string; content: string; subject: string }> = await this.db.query(
      `WITH RECURSIVE chain AS (
         SELECT n.id AS head, n.id, n.supersedes, COALESCE(n.valid_from, n.recorded_at) AS since, 0 AS depth FROM notes n
         WHERE n.memory_id = $1 AND n.status = 'current' AND n.deleted_at IS NULL
         UNION ALL
         SELECT c.head, o.id, o.supersedes, COALESCE(o.valid_from, o.recorded_at), c.depth + 1 FROM chain c JOIN notes o ON o.id = c.supersedes
         WHERE c.depth < 50)
       SELECT n.id, n.content, n.subject_person_id AS subject FROM notes n
       WHERE n.memory_id = $1 AND n.status = 'current' AND n.deleted_at IS NULL AND NOT n.pending
         AND n.category IN ('habit', 'preference', 'profile', 'relationship') AND n.subject_kind = 'contact' AND n.subject_person_id IS NOT NULL
         AND (n.stance = 'inferred' OR n.support_count <= 1) AND n.origin <> 'assistant_stated'
         AND (SELECT min(c.since) FROM chain c WHERE c.head = n.id) <= $2::timestamptz - interval '1 day'
         AND ${noteVisible('n', PUBLIC_ONLY)}
         AND NOT EXISTS (SELECT 1 FROM intents t JOIN chain c ON c.id = t.note_id WHERE t.kind = 'confirm' AND c.head = n.id)
         -- learnt from an answer to one of my questions: the answer itself, nothing to confirm
         AND NOT EXISTS (SELECT 1 FROM note_evidence x JOIN messages m ON m.id = x.message_id JOIN initiatives i ON i.memory_id = n.memory_id
           AND i.kind = 'ask' AND i.status = 'asked' AND i.for_person_id IS NOT DISTINCT FROM m.author_person_id
           AND m.sent_at BETWEEN i.due_at AND COALESCE(i.outcome_at, i.due_at) + interval '30 minutes' WHERE x.note_id = n.id)
       ORDER BY n.stance = 'inferred' DESC, COALESCE(n.valid_from, n.recorded_at), n.content`, [memoryId, now]);
    let armed = 0;
    for (const n of notes) {
      const to = await this.answerer(memoryId, n.subject, entity);
      if (to === undefined) continue;
      const forId = to === 'holder' ? null : to;
      if (await this.learningBusy(memoryId, forId, now, gap)) continue;
      const r = await this.db.query(
        `INSERT INTO intents (memory_id, kind, content, for_person_id, note_id, due_at, expires_at) VALUES ($1, 'confirm', $2, $3, $4, $5, $6)
         ON CONFLICT (note_id, kind) WHERE note_id IS NOT NULL DO NOTHING RETURNING id`,
        [memoryId, n.content, forId, n.id, now, new Date(now.getTime() + LOOKUP_KEEP_DAYS * DAY_MS)]);
      armed += r.length;
    }
    return armed;
  }

  /**
   * 8.16 F3: something I read (an episode of origin `learned`) that touches a known life and is still ahead — within
   * LEARNED_AHEAD_DAYS, not over — is for the person it touches (or whoever could tell them: `answerer`), said with its
   * source and the day I read it: told when the source is trusted to teach and I am past my first stage, else asked as
   * unchecked. Once per episode; a retraction closes it (the episode invalidated). Not a learning question.
   */
  private async armLearned(memoryId: string, now: Date, stage: LearningStage): Promise<number> {
    // The news's own day (`happens_on`, learn.v3), in the memory's time zone: from today to LEARNED_AHEAD_DAYS ahead;
    // said until that day ends.
    const rows: Array<{ id: string; content: string; touched: string; ends_at: Date }> = await this.db.query(
      `SELECT e.id, e.content,
         COALESCE(CASE WHEN e.subject_kind = 'contact' THEN e.subject_person_id END,
           (SELECT ep.person_id FROM episode_people ep WHERE ep.episode_id = e.id AND ep.person_id <> $1 ORDER BY ep.person_id LIMIT 1)) AS touched,
         ((e.happens_on + 1)::timestamp AT TIME ZONE m.timezone) AS ends_at
       FROM episodes e JOIN memories m ON m.person_id = e.memory_id
       WHERE e.memory_id = $1 AND e.origin = 'learned' AND e.deleted_at IS NULL AND e.invalidated_at IS NULL AND e.duplicate_of IS NULL
         AND e.happens_on IS NOT NULL
         AND e.happens_on >= ($2::timestamptz AT TIME ZONE m.timezone)::date
         AND e.happens_on <= ($2::timestamptz AT TIME ZONE m.timezone)::date + $3::int
         AND ((e.subject_kind = 'contact' AND e.subject_person_id IS NOT NULL)
           OR EXISTS (SELECT 1 FROM episode_people ep WHERE ep.episode_id = e.id AND ep.person_id <> $1))
         AND ${episodeVisible('e', PUBLIC_ONLY)}
         AND NOT EXISTS (SELECT 1 FROM intents t WHERE t.episode_id = e.id AND t.kind = 'learned')
       ORDER BY e.occurred_at`, [memoryId, now, this.config.get('LEARNED_AHEAD_DAYS', { infer: true }) ?? 3]);
    if (!rows.length) return 0;
    const own = (this.config.get('LEARNING_OWN_TOOLS', { infer: true }) ?? '').trim();
    const ownTools = own ? new RegExp(own, 'i') : null;
    let armed = 0;
    for (const e of rows) {
      const to = await this.answerer(memoryId, e.touched, true);
      if (to === undefined) continue;
      const informant = await episodeInformant(this.db, e.id, ownTools);
      if (!informant) continue;
      const trusted = stage !== 'young' && (await informantTrust(this.db, memoryId, informant)) >= TEACH_TRUST;
      const r = await this.db.query(
        `INSERT INTO intents (memory_id, kind, content, for_person_id, episode_id, due_at, expires_at, source, trusted)
         VALUES ($1, 'learned', $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (episode_id, kind) WHERE episode_id IS NOT NULL DO NOTHING RETURNING id`,
        [memoryId, e.content, to === 'holder' ? null : to, e.id, now, e.ends_at, informant.kind === 'site' ? informant.key : null, trusted]);
      armed += r.length;
    }
    return armed;
  }

  /**
   * 8.16 F3, the learning loop: something I read and still hold pending, asked of the household member I trust most
   * (`householdAnswerer`). `contradictions`: it proposes to replace or correct what I hold ("I had …, but I read …: which
   * holds?"); else knowledge to confirm ("I read …: is that how it is here?") — not perishable news, at least a day old,
   * only lasting knowledge once I am grown. The answer is the household's word on it (the extraction confirms it, or a
   * trusted person holding to what I had retires it: `refuteProposals`). Once per note; a learning question (one at a time).
   */
  private async armChecks(memoryId: string, now: Date, stage: LearningStage, gap: number, contradictions: boolean): Promise<number> {
    const notes: Array<{ id: string; content: string }> = await this.db.query(
      `SELECT n.id, n.content FROM notes n
       WHERE n.memory_id = $1 AND n.origin = 'learned' AND n.pending AND n.status = 'current' AND n.deleted_at IS NULL
         AND n.category <> 'question' AND (n.expires_at IS NULL OR n.expires_at > $2)
         AND ${contradictions
    ? `EXISTS (SELECT 1 FROM notes o WHERE o.id IN (n.supersedes, n.corrects) AND o.status = 'current' AND NOT o.pending AND o.deleted_at IS NULL)`
    : `NOT EXISTS (SELECT 1 FROM notes o WHERE o.id IN (n.supersedes, n.corrects) AND o.status = 'current' AND o.deleted_at IS NULL)
           AND n.lasts IS DISTINCT FROM 'perishable' ${stage === 'grown' ? `AND n.lasts = 'lasting'` : ''}
           AND COALESCE(n.valid_from, n.recorded_at) <= $2::timestamptz - interval '1 day'`}
         AND ${noteVisible('n', PUBLIC_ONLY)}
         AND NOT EXISTS (SELECT 1 FROM intents t WHERE t.note_id = n.id AND t.kind = 'check')
       ORDER BY n.recorded_at, n.id`, [memoryId, now]);
    if (!notes.length) return 0;
    const to = await householdAnswerer(this.db, memoryId);
    if (to === undefined) return 0;
    let armed = 0;
    for (const n of notes) {
      if (await this.learningBusy(memoryId, to, now, gap)) break;
      const source = await itemSource(this.db, { table: 'notes', id: n.id });
      const r = await this.db.query(
        `INSERT INTO intents (memory_id, kind, content, for_person_id, note_id, due_at, expires_at, source) VALUES ($1, 'check', $2, $3, $4, $5, $6, $7)
         ON CONFLICT (note_id, kind) WHERE note_id IS NOT NULL DO NOTHING RETURNING id`,
        [memoryId, n.content, to, n.id, now, new Date(now.getTime() + LOOKUP_KEEP_DAYS * DAY_MS), source?.kind === 'site' ? source.key : null]);
      armed += r.length;
    }
    return armed;
  }

  /**
   * 8.16 F3, the learning loop: a step of a procedure that failed in a run (in the last STEP_ASK_DAYS) is asked of the
   * household member I trust most — "at step N of … I did not manage: how is it done here?" —; the answer becomes the
   * household's way of that step (the extraction's PROCEDURES, B1). Once per run; closed when that way is taught.
   */
  private async armSteps(memoryId: string, now: Date, gap: number): Promise<number> {
    const runs: Array<{ id: string; text: string }> = await this.db.query(
      `SELECT r.id, p.steps->>(r.step - 1) AS text FROM procedure_runs r JOIN procedures p ON p.id = r.procedure_id
       WHERE r.memory_id = $1 AND r.outcome = 'failed' AND r.step IS NOT NULL AND p.status = 'current'
         AND r.at > $2::timestamptz - make_interval(days => $3) AND r.at <= $2
         AND NOT EXISTS (SELECT 1 FROM procedure_variants v WHERE v.procedure_id = p.id AND v.step = r.step AND v.at >= r.at AND v.retired_at IS NULL)
         -- the same step asked about after an earlier failure: once is enough
         AND NOT EXISTS (SELECT 1 FROM intents t JOIN procedure_runs o ON o.id = t.procedure_run_id
           WHERE t.kind = 'step' AND o.procedure_id = r.procedure_id AND o.step = r.step)
       ORDER BY r.at`, [memoryId, now, STEP_ASK_DAYS]);
    if (!runs.length) return 0;
    const to = await householdAnswerer(this.db, memoryId);
    if (to === undefined) return 0;
    let armed = 0;
    for (const r of runs) {
      if (!r.text || await this.learningBusy(memoryId, to, now, gap)) break;
      const ins = await this.db.query(
        `INSERT INTO intents (memory_id, kind, content, for_person_id, procedure_run_id, due_at, expires_at) VALUES ($1, 'step', $2, $3, $4, $5, $6)
         ON CONFLICT (procedure_run_id, kind) WHERE procedure_run_id IS NOT NULL DO NOTHING RETURNING id`,
        [memoryId, r.text, to, r.id, now, new Date(now.getTime() + LOOKUP_KEEP_DAYS * DAY_MS)]);
      armed += ins.length;
    }
    return armed;
  }

  /**
   * Learning questions (a question of mine about someone, a gap, a confirmation) go one at a time to each person and at
   * most one a day (D55 F2b confirm1: a child who answers once a day was asked twice in an evening once the first was
   * answered): busy while one is open, or one was given in the last LEARN_GAP_HOURS. One ignored and waiting for its
   * second try (`reconsider_at` ahead) is not open: the others go on meanwhile.
   */
  private async learningBusy(memoryId: string, forId: string | null, now: Date, gap = LEARN_GAP_HOURS): Promise<boolean> {
    const [busy] = await this.db.query(
      `SELECT 1 FROM intents t WHERE t.memory_id = $1 AND t.kind IN ('own', 'who', 'confirm', 'check', 'step') AND t.for_person_id IS NOT DISTINCT FROM $2
         AND (t.status = 'fired' OR (t.status = 'armed' AND (t.reconsider_at IS NULL OR t.reconsider_at <= $3)) OR EXISTS (SELECT 1 FROM initiatives i WHERE i.intent_id = t.id
           AND i.status NOT IN ('failed', 'expired') AND i.due_at > $3::timestamptz - make_interval(hours => $4)))
       LIMIT 1`, [memoryId, forId, now, gap]);
    return !!busy;
  }

  /**
   * Who could answer a question about `subject` (D55 F2b): the subject when they talk to me (a message of theirs in this
   * memory); else whoever told me most about them (episodes about them or naming them) — 'holder' (a personal memory's
   * own turns) or an identified contact; in
   * an entity memory only an identified contact. undefined: nobody to ask.
   */
  private async answerer(memoryId: string, subject: string, entity: boolean): Promise<string | 'holder' | undefined> {
    const [talks] = await this.db.query(
      `SELECT 1 FROM messages WHERE memory_id = $1 AND author_kind = 'contact' AND author_person_id = $2 LIMIT 1`, [memoryId, subject]);
    if (talks) return subject;
    const [teller]: Array<{ who: string }> = await this.db.query(
      `SELECT CASE WHEN m.author_kind = 'self' THEN 'holder' ELSE m.author_person_id::text END AS who
       FROM episodes e JOIN episode_evidence v ON v.episode_id = e.id JOIN messages m ON m.id = v.message_id
       WHERE e.memory_id = $1 AND e.deleted_at IS NULL
         AND (e.subject_person_id = $2 OR EXISTS (SELECT 1 FROM episode_people ep WHERE ep.episode_id = e.id AND ep.person_id = $2))
         AND ((m.author_kind = 'self' AND NOT $3) OR (m.author_kind = 'contact' AND m.author_person_id IS NOT NULL AND m.author_person_id <> $2))
       GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1`, [memoryId, subject, entity]);
    return teller?.who;
  }

  /** Pending initiatives nobody answered in time lapse, quietly; their intents lapse with them. */
  private async expire(memoryId: string, now: Date): Promise<number> {
    const rows = updated<Row>(await this.db.query(
      `UPDATE initiatives i SET status = 'expired', outcome_at = $2, updated_at = now() WHERE i.memory_id = $1 AND i.status = 'pending' AND i.expires_at < $2
       RETURNING ${COLUMNS}`, [memoryId, now]));
    for (const r of rows) {
      await this.db.query(`UPDATE intents SET status = 'expired', updated_at = now() WHERE id = (SELECT intent_id FROM initiatives WHERE id = $1) AND status = 'fired'`, [r.id]);
      await this.webhooks.notify(memoryId, 'initiative.expired', view(r), r.id);
    }
    await this.db.query(`UPDATE intents SET status = 'expired', updated_at = now() WHERE memory_id = $1 AND status = 'armed' AND expires_at < $2`, [memoryId, now]);
    return rows.length;
  }

  /** Armed intents that are due become initiatives — outside the quiet hours, within the day's limit per person. */
  private async fire(memoryId: string, now: Date): Promise<number> {
    const [memory]: Array<{ timezone: string; locale: string; quiet_from: number; quiet_to: number; quality_profile: string | null; display_name: string; mode: string }> = await this.db.query(
      `SELECT o.timezone, o.locale, o.quiet_from, o.quiet_to, o.quality_profile, o.mode, p.display_name FROM memories o JOIN persons p ON p.id = o.person_id WHERE o.person_id = $1`, [memoryId]);
    if (!memory) return 0;
    const due: Array<{ id: string; kind: string; content: string; for_person_id: string | null; for_name: string | null; episode_id: string | null; note_id: string | null; expires_at: Date; due_at: Date; occurred_at: Date | null;
      timed: boolean; message_id: string | null; private: boolean; note_subject: string | null;
      source: string | null; trusted: boolean; read_at: Date | null; had: string | null; run_title: string | null; run_step: number | null }> =
      await this.db.query(
        `SELECT t.id, t.kind::text, t.content, t.for_person_id, (SELECT display_name FROM persons WHERE id = t.for_person_id) AS for_name,
           t.episode_id, t.note_id, t.expires_at, t.due_at, e.occurred_at, t.timed, t.message_id,
           COALESCE((SELECT m.private FROM messages m WHERE m.id = t.message_id), false) AS private,
           (SELECT CASE WHEN n.subject_kind = 'contact' THEN n.subject_person_id END FROM notes n WHERE n.id = t.note_id) AS note_subject,
           t.source, t.trusted,
           CASE WHEN t.kind = 'learned' THEN (SELECT max(m.sent_at) FROM episode_evidence v JOIN messages m ON m.id = v.message_id WHERE v.episode_id = t.episode_id) END AS read_at,
           CASE WHEN t.kind = 'check' THEN (SELECT o.content FROM notes n JOIN notes o ON o.id IN (n.supersedes, n.corrects)
             WHERE n.id = t.note_id AND o.status = 'current' AND NOT o.pending LIMIT 1) END AS had,
           (SELECT p.title FROM procedure_runs r JOIN procedures p ON p.id = r.procedure_id WHERE r.id = t.procedure_run_id) AS run_title,
           (SELECT r.step FROM procedure_runs r WHERE r.id = t.procedure_run_id) AS run_step
         FROM intents t LEFT JOIN episodes e ON e.id = t.episode_id
         WHERE t.memory_id = $1 AND t.status = 'armed' AND t.due_at <= $2 AND (t.reconsider_at IS NULL OR t.reconsider_at <= $2)
         ORDER BY t.due_at`, [memoryId, now]);
    if (!due.length) return 0;
    const text = initiativeText(memory.locale);
    const channels = await this.declaredChannels(memoryId);
    const day = (d: Date) => new Intl.DateTimeFormat(memory.locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: memory.timezone }).format(d);
    const when = afterQuiet(now, memory.timezone, memory.quiet_from, memory.quiet_to);
    const limit = this.config.get('INITIATIVE_DAILY_LIMIT', { infer: true }) ?? 3; // counted on the day they are due (the memory's clock)
    const profile = qualityProfile(memory.quality_profile, this.config.get('QUALITY_PROFILE', { infer: true }) as QualityProfileName,
      undefined, undefined, undefined, undefined, undefined, undefined, this.config.get('INITIATIVE_WORDING', { infer: true }));
    const worded = profile.initiativeWording ? await this.word(memoryId, memory, due, now)
      : new Map<string, { text: string | null; worth: number; skip: boolean; hours: [number, number] | null }>();
    let fired = 0;
    for (const t of due) {
      // A time the person chose (a timed request or promise) is kept, quiet hours or not: they asked for that moment.
      const at = t.timed && (t.kind === 'request' || t.kind === 'promise') ? now : when;
      if (t.expires_at <= at) continue; // due only after it lapses: left to expire
      const w = worded.get(t.id);
      if (w && (w.skip || w.worth < WORTH_FLOOR)) {
        // Not worth saying: dropped, not postponed (a request or a promise is never skipped: the prompt says so, the code too).
        // Nor a gap or a confirmation (D55 F2b run 1: "Who is Elena?" judged not worth asking Giada, who surely knows — that
        // is why she is asked).
        if (t.kind === 'promise' || t.kind === 'request' || t.kind === 'who' || t.kind === 'confirm' || t.kind === 'check' || t.kind === 'step') { /* owed, or asked once anyway */ } else {
          await this.db.query(`UPDATE intents SET status = 'cancelled', updated_at = now() WHERE id = $1`, [t.id]);
          this.telemetry.emit({ type: 'initiative.outcome', memoryId, id: t.id, status: 'not_worth' });
          continue;
        }
      }
      const counted: Array<{ n: number }> = await this.db.query(
        `SELECT count(*)::int AS n FROM initiatives WHERE memory_id = $1 AND for_person_id IS NOT DISTINCT FROM $2
           AND (due_at AT TIME ZONE $3)::date = ($4::timestamptz AT TIME ZONE $3)::date`, [memoryId, t.for_person_id, memory.timezone, when]);
      // The day's share is spent: tomorrow — except a time the person chose (dev_timing b7, 2026-11-06: a reminder asked
      // for 18:00 waited for the next day because three other things had been said that day).
      const chosen = t.timed && (t.kind === 'request' || t.kind === 'promise');
      // Nor what is owed on its last day: held, it would lapse unsaid — the clock's last chance only sees initiatives
      // (held-out timing set, 2026-11-09).
      const owedLastDay = (t.kind === 'request' || t.kind === 'promise') && sayDays(t, now, memory.timezone).to === localDate(when, memory.timezone);
      if (!chosen && !owedLastDay && (counted[0]?.n ?? 0) >= limit) continue;
      const plan = t.content.trim().replace(/([^.!?])$/, '$1.');
      const source = t.source ?? text.ownTool;
      const [kind, fallback, reason] = t.kind === 'open_plan' ? ['ask', text.askPlan(plan, day(t.occurred_at!)), 'a plan past its date without an outcome']
          : t.kind === 'lookup' ? ['lookup', text.lookup(t.content), 'a question I hold']
            // A follow-up's content is already the question, in the memory's language (the extraction wrote it so).
            : t.kind === 'followup' ? ['ask', t.content.trim(), 'something they left unfinished']
              // A question of mine for someone who could know (D55 F2b): the question as the thought pass wrote it.
              : t.kind === 'own' ? ['ask', t.content.trim(), 'a question I hold, for someone who could know']
                // Someone heard named whom I do not know (a gap): the service's own sentence, the name only.
                : t.kind === 'who' ? ['ask', text.whoIs(t.content.trim()), 'someone I heard named and do not know']
                  // Something I believe about someone, heard once or guessed: is it so, or is there more?
                  : t.kind === 'confirm' ? ['ask', text.confirm(plan), 'something I believe about them, heard once or guessed']
                    // 8.16 F3: something I read that touches them — told from a trusted source, else asked as unchecked.
                    : t.kind === 'learned' ? (t.trusted ? ['say', text.readSay(plan, source, day(t.read_at ?? t.due_at)), 'something I read that touches them']
                      : ['ask', text.readAsk(plan, source, day(t.read_at ?? t.due_at)), 'something I read that touches them, not checked'])
                      : t.kind === 'check' ? ['ask', t.had ? text.contradiction(t.had.trim().replace(/([^.!?])$/, '$1.'), plan, source) : text.checkRead(plan, source),
                        t.had ? 'something I read that contradicts what I hold' : 'something I read about the place, not confirmed']
                        : t.kind === 'step' ? ['ask', text.failedStep(t.run_title ?? '', t.run_step ?? 0, t.content.trim()), 'a step of a task I did not manage']
            : ['say', text.remindPlan(plan, day(t.due_at)), t.kind === 'promise' ? 'a promise I made' : 'a request they made to me'];
      // A day relative to now ("yesterday") is true only today: in a text that may be said on a later day (an ask, a
      // look-up: days of window), the service's own sentence, which names the day.
      const said = w?.text?.trim();
      const days = sayDays(t, now, memory.timezone);
      const todayOnly = days.from === days.to && days.from === localDate(now, memory.timezone);
      // 8.16 F3: what I read keeps its source — a wording that lost the site is not said (one of my own tools: no site to keep).
      const keepsSource = !(t.kind === 'learned' || t.kind === 'check') || !t.source || (!!said && said.toLowerCase().includes(t.source.toLowerCase()));
      const content = said && keepsSource && (todayOnly || !saysRelativeDay(said)) ? said : fallback;
      const acceptable = acceptableChannels(kind as InitiativeKind, t.kind);
      const rows: Row[] = await this.db.transaction(async (tx: EntityManager) => {
        const inserted: Row[] = await tx.query(
          `WITH i AS (INSERT INTO initiatives (memory_id, intent_id, kind, for_person_id, text, reason, episode_ids, due_at, expires_at, worth,
               timing, identity_required, channel, source_message_ids, preferred_from, preferred_to, channels)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING *)
           SELECT ${COLUMNS} FROM i`,
          [memoryId, t.id, kind, t.for_person_id, content, reason, t.episode_id ? [t.episode_id] : [], t.due_at > at ? t.due_at : at, t.expires_at, w?.worth ?? null,
            // High: from a private message, or a question about someone asked to another person (it tells what I know of them).
            t.timed ? 'timed' : 'flexible', t.private || ((t.kind === 'own' || t.kind === 'confirm') && t.for_person_id && t.note_subject !== t.for_person_id) ? 'high' : 'medium', pickChannel(channels, acceptable),
            t.message_id ? [t.message_id] : [], w?.hours?.[0] ?? null, w?.hours?.[1] ?? null, acceptable]);
        await tx.query(`UPDATE intents SET status = 'fired', attempts = attempts + 1, updated_at = now() WHERE id = $1`, [t.id]);
        return inserted;
      });
      const v = view(rows[0]!);
      this.telemetry.emit({ type: 'initiative.created', memoryId, id: v.id, kind: v.kind });
      await this.webhooks.notify(memoryId, 'initiative.created', v, v.id);
      fired++;
    }
    return fired;
  }

  /** The model words each due intent as the agent would say it and weighs it (balanced, full); on a failure, the templates. */
  private async word(memoryId: string, memory: { locale: string; timezone: string; display_name: string; mode: string },
    due: Array<{ id: string; kind: string; content: string; for_name: string | null; due_at: Date; expires_at: Date; timed: boolean; occurred_at: Date | null;
      source?: string | null; trusted?: boolean; read_at?: Date | null; had?: string | null; run_title?: string | null; run_step?: number | null }>, now: Date,
  ): Promise<Map<string, { text: string | null; worth: number; skip: boolean; hours: [number, number] | null }>> {
    const out = new Map<string, { text: string | null; worth: number; skip: boolean; hours: [number, number] | null }>();
    if (!due.length) return out;
    const kindOf = (k: string, trusted?: boolean) => (k === 'open_plan' || k === 'followup' || k === 'own' || k === 'who' || k === 'confirm' || k === 'check'
      || k === 'step' || (k === 'learned' && !trusted) ? 'ask' : k === 'lookup' ? 'lookup' : 'say');
    // 8.16 F3: what I read carries where and when; a contradiction both versions; a failed step its task.
    const whatOf = (t: (typeof due)[number]) => {
      const site = t.source ?? 'one of my tools';
      if (t.kind === 'learned') return `${t.content} (read on ${site}, ${localDate(t.read_at ?? t.due_at, memory.timezone)})`;
      if (t.kind === 'check') return t.had ? `I hold: ${t.had} — but read on ${site}: ${t.content}` : `${t.content} (read on ${site})`;
      if (t.kind === 'step') return `step ${t.run_step ?? '?'} of "${t.run_title ?? ''}": ${t.content}`;
      return t.content;
    };
    const sourceOf = (k: string) => (k === 'open_plan' ? 'a plan of theirs past its date'
      : k === 'promise' ? 'a promise I made' : k === 'request' ? 'a request they made to me'
        : k === 'followup' ? 'something they started and left to finish (WHAT is the question to check it)'
          : k === 'own' ? 'a question I hold, to ask the person FOR, who could know (WHAT is the question)'
            : k === 'who' ? 'someone I heard named and do not know (WHAT is their name): ask the person FOR who they are'
              : k === 'confirm' ? 'something I believe about someone, heard once or guessed (WHAT): ask the person FOR whether it is so or there is more'
                : k === 'learned' ? 'something I read that touches them (keep where and when I read it)'
                  : k === 'check' ? 'something I read about the place, not confirmed: ask the person FOR whether it is so here (or which holds)'
                    : k === 'step' ? 'a step of a task I did not manage when I did it: ask the person FOR how it is done here'
                      : 'a question I hold');
    // The days it may be said on: one day alone when it is said today or lapses.
    const said = (t: { kind: string; timed: boolean; due_at: Date; expires_at: Date }) => { const d = sayDays(t, now, memory.timezone); return d.from === d.to ? d.from : `${d.from} to ${d.to}`; };
    const user = [
      `ME: ${memory.display_name}${memory.mode === 'entity' ? ' (a shared agent several people talk to)' : ''}`,
      `MEMORY LANGUAGE: ${memory.locale}`,
      `TODAY: ${localDate(now, memory.timezone)}`,
      `CANDIDATES:\n${due.map((t, i) => `C${i + 1}. kind ${kindOf(t.kind, t.trusted)} · FOR ${t.for_name ?? (memory.mode === 'entity' ? 'anyone' : 'holder')} · WHAT ${whatOf(t)} · WHEN ${localDate(t.occurred_at ?? t.due_at, memory.timezone)} · SOURCE ${sourceOf(t.kind)} · SAID ${said(t)}`).join('\n')}`,
    ].join('\n\n');
    try {
      const res: InitiativeOutput = await this.llm.completeJson({ promptId: INITIATIVE_VERSION, system: INITIATIVE_SYSTEM, user, schema: initiativeSchema, maxTokens: 1500, task: 'initiative' }, { memoryId });
      for (const r of res.initiatives) {
        const n = Number(String(r.candidate).replace(/^\s*C/i, ''));
        const t = due[n - 1];
        if (t) out.set(t.id, { text: r.text ?? null, worth: r.worth, skip: r.skip, hours: r.hours ?? null });
      }
    } catch (err) {
      this.log.warn(`initiative wording skipped: ${(err as Error).name}`);
    }
    return out;
  }

  /**
   * D55: the one initiative to give now to who is there — a turn of theirs (the memory context) or a presence impulse —
   * marked `offered` so it is given once; or, in an entity memory with nobody identified, whom to ask "are you …?"
   * (something waits for them; nothing of it is told). An initiative for a person reaches only that person, recognised
   * at least as surely as it requires; one for nobody in particular reaches the holder of a personal memory, and in an
   * entity memory anyone identified — or whoever talks in the conversation it came from (the one who asked is there).
   * A look-up goes to the agent (its tools) only when the host says it has some. By voice only what accepts voice
   * (§5b); `timedOwedOnly`: only a timed request or promise (a refresh of a presence, the pace, the quiet hours — §5c);
   * `open`: others are in the room — the initiative is not given, only marked opened (the agent says the opening, and a
   * "yes" in the next turn gets it).
   */
  async offer(memoryId: string, who: Recipient, channel: DeliveryChannel, now: Date,
    opts: { lookups?: boolean; timedOwedOnly?: boolean; open?: boolean; features?: Record<string, unknown>; moment?: MomentHold | null } = {}):
    Promise<{ initiative: InitiativeView | null; askWho: { personId: string; name: string } | null; opened: boolean; held?: MomentHold }> {
    const [memory]: Array<{ mode: string }> = await this.db.query(`SELECT mode FROM memories WHERE person_id = $1`, [memoryId]);
    if (!memory) return { initiative: null, askWho: null, opened: false };
    const entity = memory.mode === 'entity';
    const self = who.personId === memoryId;
    const contact = who.personId && !self ? who.personId : null;
    const [hit]: Array<{ id: string; for_person_id: string | null; timing: string; intent_kind: string | null }> = await this.db.query(
      `SELECT i.id, i.for_person_id, i.timing, t.kind::text AS intent_kind FROM initiatives i LEFT JOIN intents t ON t.id = i.intent_id
       WHERE i.memory_id = $1 AND i.status = 'pending' AND i.due_at <= $2 AND i.expires_at > $2
         AND (t.id IS NULL OR t.status = 'fired')
         AND (i.kind <> 'lookup' OR $3)
         AND (NOT $11 OR (i.timing = 'timed' AND t.kind IN ('request', 'promise')))
         AND ($12::text IS NULL OR $12 = ANY(i.channels))
         AND (
           (i.kind = 'lookup' AND i.for_person_id IS NULL)
           OR (i.for_person_id IS NOT NULL AND i.for_person_id = $4 AND $5 >= CASE i.identity_required WHEN 'high' THEN $8 ELSE $7 END)
           OR (i.for_person_id IS NULL AND NOT $6 AND $9 AND $5 >= CASE i.identity_required WHEN 'high' THEN $8 ELSE $7 END)
           OR (i.for_person_id IS NULL AND $6 AND $4 IS NOT NULL AND $5 >= CASE i.identity_required WHEN 'high' THEN $8 ELSE $7 END)
           OR (i.for_person_id IS NULL AND $6 AND $10::uuid IS NOT NULL
               AND EXISTS (SELECT 1 FROM messages m WHERE m.id = ANY(i.source_message_ids) AND m.conversation_id = $10))
         )
       -- what is owed first (a request, a promise), then what has a time, then the worth (dev_timing g5, 2026-11-04)
       ORDER BY (t.kind IN ('request', 'promise')) DESC NULLS LAST, (i.timing = 'timed') DESC, i.worth DESC NULLS LAST, i.due_at LIMIT 1`,
      [memoryId, now, !!opts.lookups, contact, who.confidence, entity, IDENTITY_THRESHOLD.medium, IDENTITY_THRESHOLD.high, self, who.conversationId ?? null,
        !!opts.timedOwedOnly, channel === 'voice' ? 'voice' : null]);
    // Timing v2 (F6): the moment's context — what the caller saw (a conversation, company), else a pause after a refusal
    // or (not in a turn: they are talking to the agent) a busy person; held with v2, only logged beside v0 in shadow. A
    // time the person chose goes anyway.
    const t = timingPolicy(this.config);
    const chosen = hit && hit.timing === 'timed' && (hit.intent_kind === 'request' || hit.intent_kind === 'promise');
    const moment = hit && t.context && !chosen ? opts.moment ?? (await this.momentHold(memoryId, hit.for_person_id, entity, now, { busy: channel !== 'turn' })) : null;
    const features = { ...opts.features, ...(moment ? { moment } : {}) };
    if (hit && moment && t.v2) {
      await this.logDecision(memoryId, hit.id, channel === 'turn' ? 'turn' : 'presence', now, 0, 0, false,
        { channel, confidence: who.confidence, reason: moment, ...features });
      return { initiative: null, askWho: null, opened: false, held: moment };
    }
    if (hit && opts.open) {
      // Others in the room: only the opening is said; the initiative stays pending for a "yes" in the next turn.
      const rows = updated<Row>(await this.db.query(
        `UPDATE initiatives i SET opened_at = $3, updated_at = now() WHERE i.memory_id = $1 AND i.id = $2 AND i.status = 'pending' RETURNING ${COLUMNS}`,
        [memoryId, hit.id, now]));
      if (rows[0]) {
        await this.logDecision(memoryId, rows[0].id, 'presence', now, 1, 0, false, { channel, confidence: who.confidence, reason: 'opening', ...features });
        return { initiative: view(rows[0]), askWho: null, opened: true };
      }
    }
    if (hit && !opts.open) {
      const rows = updated<Row>(await this.db.query(
        `UPDATE initiatives i SET status = 'offered', offered_at = $3, channel = $4, offered_conversation_id = $5, updated_at = now()
         WHERE i.memory_id = $1 AND i.id = $2 AND i.status = 'pending' RETURNING ${COLUMNS}`,
        [memoryId, hit.id, now, channel, channel === 'turn' ? who.conversationId ?? null : null]));
      const r = rows[0];
      if (r) {
        const v = view(r);
        // The person is there (a turn, a presence): v0 takes the moment; logged like the clock's decisions (F4 learns from all).
        await this.logDecision(memoryId, v.id, channel === 'turn' ? 'turn' : 'presence', now, 1, 0, true,
          { channel, confidence: who.confidence, reason: 'present', ...features });
        this.telemetry.emit({ type: 'initiative.outcome', memoryId, id: v.id, status: 'offered' });
        await this.webhooks.notify(memoryId, 'initiative.updated', v, v.id);
        return { initiative: v, askWho: null, opened: false };
      }
    }
    if (!entity || who.personId) return { initiative: null, askWho: null, opened: false };
    const [waiting]: Array<{ person_id: string; name: string }> = await this.db.query(
      `SELECT i.for_person_id AS person_id, p.display_name AS name FROM initiatives i JOIN persons p ON p.id = i.for_person_id
       LEFT JOIN intents t ON t.id = i.intent_id
       WHERE i.memory_id = $1 AND i.status = 'pending' AND i.due_at <= $2 AND i.expires_at > $2 AND (t.id IS NULL OR t.status = 'fired')
       ORDER BY i.worth DESC NULLS LAST, i.due_at LIMIT 1`, [memoryId, now]);
    return { initiative: null, askWho: waiting ? { personId: waiting.person_id, name: waiting.name } : null, opened: false };
  }

  /**
   * Offered or pending initiatives whose intent moved on (D55, no LLM call): done in a conversation (the extraction saw
   * the reminder given, the plan's outcome told, the question answered) closes an offered one as said / asked / done and
   * a pending one as done (no longer needed); withdrawn closes it as declined. An offered one nobody followed up by its
   * end is ignored (an ask is offered once more a week later) — or expired, for a reminder (moot after its day). A
   * question offered in a turn and still unanswered TURN_ASK_HOURS later is ignored then (the person had it in that turn).
   */
  private async settle(memoryId: string, now: Date): Promise<void> {
    const moved: Array<{ id: string; status: InitiativeStatus }> = await this.db.query(
      `SELECT i.id, CASE WHEN t.status = 'cancelled' THEN 'declined'
                         WHEN i.status = 'pending' THEN 'done'
                         WHEN i.kind = 'ask' THEN 'asked' WHEN i.kind = 'say' THEN 'said' ELSE 'done' END AS status
       FROM initiatives i JOIN intents t ON t.id = i.intent_id
       WHERE i.memory_id = $1 AND i.status IN ('pending', 'offered') AND t.status IN ('done', 'cancelled')`, [memoryId]);
    for (const m of moved) await this.close(memoryId, m.id, m.status, now);
    const lapsed: Array<{ id: string; kind: InitiativeKind }> = await this.db.query(
      `SELECT id, kind::text FROM initiatives WHERE memory_id = $1 AND status = 'offered' AND expires_at < $2`, [memoryId, now]);
    for (const l of lapsed) await this.outcome(memoryId, l.id, l.kind === 'say' ? 'expired' : 'ignored', now);
    const unanswered: Array<{ id: string }> = await this.db.query(
      `SELECT id FROM initiatives WHERE memory_id = $1 AND status = 'offered' AND kind = 'ask' AND channel = 'turn'
         AND offered_at < $2::timestamptz - make_interval(hours => $3)`, [memoryId, now, TURN_ASK_HOURS]);
    for (const u of unanswered) await this.outcome(memoryId, u.id, 'ignored', now, undefined, { channel: 'turn' });
  }

  /** Closes an initiative whose intent is already settled (no intent bookkeeping), and tells the clients. */
  private async close(memoryId: string, id: string, status: InitiativeStatus, now: Date): Promise<void> {
    const rows = updated<Row>(await this.db.query(
      `UPDATE initiatives i SET status = $3, outcome_at = $4, outcome_channel = COALESCE(i.outcome_channel, i.channel), updated_at = now()
       WHERE i.memory_id = $1 AND i.id = $2 AND i.status IN ('pending', 'offered') RETURNING ${COLUMNS}`, [memoryId, id, status, now]));
    const r = rows[0];
    if (!r) return;
    this.telemetry.emit({ type: 'initiative.outcome', memoryId, id, status });
    await this.webhooks.notify(memoryId, 'initiative.updated', view(r), id);
  }

  /**
   * The clock's trigger (D55 F2a): pending initiatives with a channel that reaches the person now, decided one by one
   * (`decideMoment`), every decision logged; pushed ones become `offered` and go out as `initiative.deliver`. Never in the
   * memory's quiet hours; look-ups stay with the turn (they are for the agent's tools). The channel (§5b–§5c): a timed
   * request or promise whose person is live in a room goes by voice; in an entity memory, what is for one person never
   * goes on its shared channels (a panel, the agent's own chat) — only by voice so, or by messaging to an address of
   * theirs; otherwise the first acceptable channel a client declared as always reaching.
   */
  private async push(memoryId: string, now: Date): Promise<void> {
    const [memory]: Array<{ timezone: string; quiet_from: number; quiet_to: number; mode: string }> = await this.db.query(
      `SELECT timezone, quiet_from, quiet_to, mode FROM memories WHERE person_id = $1`, [memoryId]);
    if (!memory) return;
    const { policy, learns, learn, context, v2 } = timingPolicy(this.config);
    const entity = memory.mode === 'entity';
    const listed: Array<{ id: string; kind: InitiativeKind; timing: 'timed' | 'flexible'; worth: number | null; due_at: Date; expires_at: Date;
      for_person_id: string | null; channel: string | null; channels: string[]; preferred_from: number | null; preferred_to: number | null;
      intent_kind: string | null; live_room: boolean; addressed: boolean }> = await this.db.query(
      `SELECT i.id, i.kind::text, i.timing, i.worth, i.due_at, i.expires_at, i.for_person_id, i.channel, i.channels, i.preferred_from, i.preferred_to,
         t.kind::text AS intent_kind,
         EXISTS (SELECT 1 FROM presences p WHERE p.memory_id = i.memory_id AND p.person_id = COALESCE(i.for_person_id, CASE WHEN NOT $3 THEN i.memory_id END)
           AND p.channel IN ('voice', 'camera') AND p.seen_at <= $2 AND p.expires_at > $2) AS live_room,
         EXISTS (SELECT 1 FROM external_identities x WHERE x.person_id = i.for_person_id AND x.kind = 'participant' AND x.channel IS NOT NULL
           AND x.verified_at IS NOT NULL AND NOT (x.channel = ANY($4))) AS addressed
       FROM initiatives i LEFT JOIN intents t ON t.id = i.intent_id
       WHERE i.memory_id = $1 AND i.status = 'pending' AND i.pushed_at IS NULL AND i.kind <> 'lookup'
         AND i.due_at <= $2 AND i.expires_at > $2 AND (t.id IS NULL OR t.status = 'fired')
       ORDER BY i.due_at`, [memoryId, now, entity, [...PRESENCE_IDENTITY_CHANNELS]]);
    const declared = await this.declaredChannels(memoryId);
    const messaging = declared.some((c) => c.kind === 'messaging' && c.reach === 'always');
    const candidates = listed.flatMap((c) => {
      const owed = c.intent_kind === 'request' || c.intent_kind === 'promise';
      const channel = c.timing === 'timed' && owed && c.live_room && c.channels.includes('voice') ? 'voice'
        : entity && c.for_person_id ? (c.channels.includes('messaging') && messaging && c.addressed ? 'messaging' : null)
          : c.channel;
      return channel ? [{ ...c, channel }] : [];
    });
    if (!candidates.length) return;
    const quiet = afterQuiet(now, memory.timezone, memory.quiet_from, memory.quiet_to).getTime() !== now.getTime();
    // The window ends for the clock where the quiet hours begin: a last chance at 22:30 would be no chance (dev_timing g5).
    const quietStart = quiet ? now : nextLocalHour(now, memory.timezone, memory.quiet_from);
    const localHour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: memory.timezone }).format(now)) % 24;
    // Timing v1 (F4): each person's outcomes — applied with `v1` / `v2`, only logged beside v0 in shadow.
    const part = dayPart(localHour);
    const experiences = new Map<string, Experience>();
    const always = declared.filter((d) => d.reach === 'always').map((d) => d.kind);
    for (const c of candidates) {
      const counted: Array<{ n: number }> = await this.db.query(
        `SELECT count(*)::int AS n FROM initiatives WHERE memory_id = $1 AND for_person_id IS NOT DISTINCT FROM $2 AND offered_at IS NOT NULL
           AND (offered_at AT TIME ZONE $3)::date = ($4::timestamptz AT TIME ZONE $3)::date`, [memoryId, c.for_person_id, memory.timezone, now]);
      const n = counted[0]?.n ?? 0;
      const preferred: [number, number] = c.preferred_from !== null && c.preferred_to !== null ? [c.preferred_from, c.preferred_to] : TIMING.preferred[c.kind];
      const input: MomentInput = { kind: c.kind, timing: c.timing, worth: c.worth, owed: c.intent_kind === 'request' || c.intent_kind === 'promise',
        localHour, preferred, deliveredToday: n, sinceDueMs: now.getTime() - c.due_at.getTime(),
        untilEndMs: Math.min(c.expires_at.getTime(), memory.quiet_from === memory.quiet_to ? Infinity : quietStart.getTime()) - now.getTime() };
      // v1: the fit of this moment and the channel from the person's own outcomes (a flexible one; a chosen time is kept).
      let learnt: { fit: number; channel: string; outcomes: number } | null = null;
      if (learn && c.timing === 'flexible') {
        const key = c.for_person_id ?? '';
        const exp = experiences.get(key) ?? await this.experienceOf(memoryId, c.for_person_id, memory.timezone, now, { company: v2 });
        experiences.set(key, exp);
        const [from, to] = preferred;
        const fits = from <= to ? localHour >= from && localHour < to : localHour >= from || localHour < to;
        const prior = fits ? 1 : TIMING.offHoursFit;
        // Another channel only where the channel is not the room's or the person's address (§5c): a shared one, by choice.
        const switchable = !(entity && c.for_person_id) && c.channel !== 'voice';
        const channel = switchable
          ? preferredChannel(exp, part, [c.channel, ...c.channels.filter((ch) => ch !== c.channel && ch !== 'voice' && always.includes(ch))], prior) ?? c.channel
          : c.channel;
        const a = acceptance(exp, part, channel, prior);
        learnt = { fit: a.estimate, channel, outcomes: a.outcomes };
      }
      const v1 = learnt && policy !== 'due' ? decideMoment({ ...input, fit: learnt.fit }) : null;
      const d = policy === 'due' ? { p: 1, threshold: 0, deliver: true, reason: 'due' } : learns && v1 ? v1 : decideMoment(input);
      const channelNow = learns && learnt ? learnt.channel : c.channel;
      // Quiet hours hold everything but a time the person chose themselves (a timed request or promise).
      const chosen = c.timing === 'timed' && input.owed;
      const held = quiet && !chosen;
      // Timing v2 (F6): a pause after a refusal, a busy person — held with v2, only logged beside v0 in shadow.
      const moment = context && !chosen && d.deliver && !held ? await this.momentHold(memoryId, c.for_person_id, entity, now) : null;
      const deliver = d.deliver && !held && !(v2 && moment);
      await this.logDecision(memoryId, c.id, 'clock', now, d.p, d.threshold, deliver,
        { reason: held && d.deliver ? 'quiet_hours' : v2 && moment ? moment : d.reason, channel: channelNow, localHour, deliveredToday: n, timing: c.timing, kind: c.kind, policy,
          ...(moment ? { moment } : {}),
          ...(learnt ? { learnt: { fit: learnt.fit, outcomes: learnt.outcomes, channel: learnt.channel } } : {}),
          ...(policy === 'v0' && v1 && learnt ? { shadow: { policy: 'v1', p: v1.p, deliver: v1.deliver && !held, channel: learnt.channel } } : {}) });
      if (!deliver) continue;
      c.channel = channelNow;
      const rows = updated<Row>(await this.db.query(
        `UPDATE initiatives i SET status = 'offered', offered_at = $3, pushed_at = $3, channel = $4, updated_at = now()
         WHERE i.memory_id = $1 AND i.id = $2 AND i.status = 'pending' RETURNING ${COLUMNS}`, [memoryId, c.id, now, c.channel]));
      const r = rows[0];
      if (!r) continue;
      const v = view(r);
      this.telemetry.emit({ type: 'initiative.outcome', memoryId, id: v.id, status: 'offered' });
      await this.webhooks.notify(memoryId, 'initiative.deliver', v, v.id);
    }
  }

  /**
   * A person's outcomes of the last weeks (F4): accepted (said, asked, done) or rejected (ignored, declined), by part of
   * their day and the channel they reached them on. `personId` null: the initiatives for nobody in particular.
   */
  async experienceOf(memoryId: string, personId: string | null, timezone: string, now: Date, opts: { company?: boolean } = {}): Promise<Experience> {
    const rows: Array<{ status: string; hour: number; channel: string | null; others: boolean }> = await this.db.query(
      `SELECT status::text, extract(hour FROM (offered_at AT TIME ZONE $3))::int AS hour, COALESCE(outcome_channel, channel) AS channel,
         opened_at IS NOT NULL AS others
       FROM initiatives WHERE memory_id = $1 AND for_person_id IS NOT DISTINCT FROM $2 AND offered_at IS NOT NULL
         AND offered_at > $4::timestamptz - make_interval(days => $5) AND status::text = ANY($6)`,
      [memoryId, personId, timezone, now, LEARNING.windowDays, [...ACCEPTED, ...REJECTED]]);
    return experience(rows.map((r) => ({ status: r.status, localHour: r.hour, channel: r.channel, others: r.others })), opts);
  }

  /**
   * Timing v2 (F6): whether the moment's context holds a flexible initiative for this person back (`forPersonId` as on an
   * initiative: null is the holder of a personal memory, nobody in particular in an entity memory). A pause after a
   * refusal: a declined one or a negative reaction within `INITIATIVE_COOLDOWN_DECLINED_MINUTES`, one given and ignored
   * within `INITIATIVE_COOLDOWN_IGNORED_MINUTES` (an ignore settled long after it was given — its window lapsed — is not
   * "just"). Busy: a live presence of theirs a client marked busy (`busy: false` lets the caller skip it — it saw the
   * presence itself).
   */
  async momentHold(memoryId: string, forPersonId: string | null, entity: boolean, now: Date, opts: { busy?: boolean } = {}): Promise<MomentHold | null> {
    const declined = this.config.get('INITIATIVE_COOLDOWN_DECLINED_MINUTES', { infer: true }) ?? 180;
    const ignored = this.config.get('INITIATIVE_COOLDOWN_IGNORED_MINUTES', { infer: true }) ?? 60;
    const [cool] = await this.db.query(
      `SELECT 1 FROM initiatives WHERE memory_id = $1 AND for_person_id IS NOT DISTINCT FROM $2 AND outcome_at IS NOT NULL AND outcome_at <= $3
         AND (((status = 'declined' OR outcome_context->>'reaction' = 'negative') AND outcome_at > $3::timestamptz - make_interval(mins => $4))
           OR (status = 'ignored' AND outcome_at > $3::timestamptz - make_interval(mins => $5) AND offered_at > $3::timestamptz - make_interval(mins => $5 * 2)))
       LIMIT 1`, [memoryId, forPersonId, now, declined, ignored]);
    if (cool) return 'cooldown';
    const person = forPersonId ?? (entity ? null : memoryId);
    if (opts.busy === false || !person) return null;
    const [busy] = await this.db.query(
      `SELECT 1 FROM presences WHERE memory_id = $1 AND person_id = $2 AND busy AND seen_at <= $3 AND expires_at > $3 LIMIT 1`, [memoryId, person, now]);
    return busy ? 'busy' : null;
  }

  private async logDecision(memoryId: string, initiativeId: string, trigger: 'clock' | 'presence' | 'turn', at: Date, p: number, threshold: number,
    delivered: boolean, features: Record<string, unknown>): Promise<void> {
    await this.db.query(
      `INSERT INTO initiative_decisions (memory_id, initiative_id, trigger, at, p, threshold, delivered, features) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [memoryId, initiativeId, trigger, at, p, threshold, delivered, JSON.stringify(features)]);
  }

  /**
   * Timed intents and initiatives due before the next hourly sweep (D55 F2a): the processor sweeps their memory at that
   * minute, so a reminder asked for 09:00 goes out at 09:00, not at the next hour.
   */
  async timedSoon(now: Date, horizonMs = 3_600_000): Promise<Array<{ key: string; memoryId: string; at: Date }>> {
    const rows: Array<{ key: string; memory_id: string; at: Date }> = await this.db.query(
      `SELECT 'intent-' || id AS key, memory_id, due_at AS at FROM intents WHERE status = 'armed' AND timed AND due_at > $1 AND due_at <= $2
       UNION ALL
       SELECT 'initiative-' || id, memory_id, due_at FROM initiatives WHERE status = 'pending' AND timing = 'timed' AND pushed_at IS NULL
         AND due_at > $1 AND due_at <= $2`, [now, new Date(now.getTime() + horizonMs)]);
    return rows.map((r) => ({ key: r.key, memoryId: r.memory_id, at: r.at }));
  }

  /** The channels the memory's clients declared (D55), from the clients that open this memory. */
  private async declaredChannels(memoryId: string): Promise<Array<{ kind: string; reach: string }>> {
    const rows: Array<{ channels: Array<{ kind: string; reach: string }> }> = await this.db.query(
      `SELECT c.channels FROM clients c JOIN external_identities x ON x.client_id = c.id AND x.person_id = $1 AND x.kind = 'account'
       WHERE c.disabled_at IS NULL ORDER BY c.created_at`, [memoryId]);
    return rows.flatMap((r) => r.channels ?? []);
  }

  /** The feed: initiatives after `since` (seq), in order; `next` goes back as `since`, `more` when a page was full. */
  async list(memoryId: string, query: { since?: number; limit?: number; status?: InitiativeStatus }): Promise<{ items: InitiativeView[]; next: number; more: boolean }> {
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
    const rows: Row[] = await this.db.query(
      `SELECT ${COLUMNS} FROM initiatives i WHERE i.memory_id = $1 AND i.seq > $2 AND ($3::text IS NULL OR i.status::text = $3)
       ORDER BY i.seq LIMIT $4`, [memoryId, query.since ?? 0, query.status ?? null, limit + 1]);
    const page = rows.slice(0, limit);
    return { items: page.map(view), next: page.length ? Number(page[page.length - 1]!.seq) : query.since ?? 0, more: rows.length > limit };
  }

  /** What became of an initiative (the client's report); its intent follows. */
  async outcome(memoryId: string, id: string, status: (typeof OUTCOMES)[number], at: Date, reply?: string,
    context: { channel?: DeliveryChannel; reaction?: Reaction } = {}): Promise<InitiativeView> {
    // The outcome's context is what timing learns from (D55): where it reached the person, how late, how it was taken.
    const rows = updated<Row>(await this.db.query(
      `UPDATE initiatives i SET status = $3, outcome_at = $4, reply = COALESCE($5, i.reply), updated_at = now(),
         outcome_channel = COALESCE($6, i.outcome_channel, i.channel),
         outcome_context = jsonb_strip_nulls(jsonb_build_object('reaction', $7::text,
           'latencyMs', (extract(epoch FROM ($4::timestamptz - i.due_at)) * 1000)::bigint))
       WHERE i.memory_id = $1 AND i.id = $2 RETURNING ${COLUMNS}`, [memoryId, id, status, at, reply ?? null, context.channel ?? null, context.reaction ?? null]));
    if (!rows.length) throw new NotFoundException();
    const linked: Array<{ intent_id: string | null }> = await this.db.query(`SELECT intent_id FROM initiatives WHERE id = $1`, [id]);
    const intent_id = linked[0]?.intent_id;
    if (intent_id) {
      if (status === 'said' || status === 'asked' || status === 'done') {
        await this.db.query(`UPDATE intents SET status = 'done', updated_at = now() WHERE id = $1`, [intent_id]);
        // A look-up done: the question it came from is answered — retired, like the thought pass would.
        if (status === 'done') {
          await this.db.query(
            `UPDATE notes SET status = 'superseded' WHERE id = (SELECT note_id FROM intents WHERE id = $1 AND kind = 'lookup') AND status = 'current'`, [intent_id]);
          await this.db.query(
            `UPDATE episode_promotions SET status = 'retired', updated_at = now() WHERE note_id = (SELECT note_id FROM intents WHERE id = $1 AND kind = 'lookup') AND status = 'active'`, [intent_id]);
        }
      } else if (status === 'declined') {
        await this.db.query(`UPDATE intents SET status = 'cancelled', updated_at = now() WHERE id = $1`, [intent_id]);
      } else if (status === 'ignored' || status === 'expired') {
        // Offered once; asked again a week later, then left alone (no nagging).
        await this.db.query(
          `UPDATE intents SET status = CASE WHEN attempts >= $3 THEN 'cancelled'::intent_status ELSE 'armed'::intent_status END,
             reconsider_at = $2::timestamptz + make_interval(days => $4), updated_at = now() WHERE id = $1`, [intent_id, at, MAX_ATTEMPTS, RETRY_AFTER_DAYS]);
      } else if (status === 'failed') {
        await this.db.query(`UPDATE intents SET status = 'armed', reconsider_at = $2::timestamptz + interval '1 day', updated_at = now() WHERE id = $1`, [intent_id, at]);
      }
    }
    const v = view(rows[0]!);
    this.telemetry.emit({ type: 'initiative.outcome', memoryId, id, status });
    await this.webhooks.notify(memoryId, 'initiative.updated', v, id);
    return v;
  }
}

/** `now`, or the end of the quiet hours when `now` falls inside them (the memory's local hours `from` → `to`). */
export function afterQuiet(now: Date, tz: string, from: number, to: number): Date {
  const hour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: tz }).format(now)) % 24;
  const quiet = from === to ? false : from < to ? hour >= from && hour < to : hour >= from || hour < to;
  if (!quiet) return now;
  return nextLocalHour(now, tz, to);
}

/** The local hour `hour` (the memory's timezone) at `isoDay`. */
function localHourAt(isoDay: string, hour: number, tz: string): Date {
  const utcMidnight = new Date(`${isoDay}T00:00:00Z`);
  const offset = utcMidnight.getTime() - new Date(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .format(utcMidnight).replace(/(\d+)\/(\d+)\/(\d+), (\d+):(\d+):(\d+)/, '$3-$1-$2T$4:$5:$6Z')).getTime();
  return new Date(utcMidnight.getTime() + offset + hour * 3_600_000);
}

/** The next time it is the local hour `hour` after `now`: today, or tomorrow. */
export function nextLocalHour(now: Date, tz: string, hour: number): Date {
  const today = localDate(now, tz);
  const end = localHourAt(today, hour, tz);
  return end > now ? end : localHourAt(new Date(new Date(`${today}T12:00:00Z`).getTime() + DAY_MS).toISOString().slice(0, 10), hour, tz);
}

/**
 * The acceptable channels of an initiative, in order (D55 §5b, maintainer 2026-11-05): messaging interrupts, so only what
 * was asked or promised — a request, a promise (a timed reminder is one of them) — may go there: voice → messaging → chat;
 * anything else waits for a voice presence, a turn or the chat: voice → chat; a look-up is for the agent's tools: the turn
 * only (none). The turn is always acceptable and never listed. The client delivers on the first that reaches the person now.
 */
export function acceptableChannels(kind: InitiativeKind, intentKind: string | null): DeliveryChannel[] {
  if (kind === 'lookup') return [];
  return intentKind === 'request' || intentKind === 'promise' ? ['voice', 'messaging', 'chat'] : ['voice', 'chat'];
}

/**
 * Where the clock may push an initiative (D55): the first acceptable channel some client declared as reaching the person
 * at any time (`always`); none: at their next presence impulse or turn.
 */
export function pickChannel(declared: Array<{ kind: string; reach: string }>, acceptable: string[]): string | null {
  const always = new Set(declared.filter((c) => c.reach === 'always').map((c) => c.kind));
  return acceptable.find((c) => always.has(c)) ?? null;
}

/**
 * A card whose name already says who they are, through someone known ("la mamma di Luca", "Marta's grandmother"): a
 * relation word and another person's name — not a gap (asking who it is would ask what the name says). Any language.
 */
export function relationInName(card: { id: string; display_name: string }, people: Array<{ id: string; display_name: string }>): boolean {
  const name = normalize(card.display_name);
  if (!RELATION_GROUPS.some((g) => g.words.some((w) => containsPhrase(name, w)))) return false;
  return people.some((p) => p.id !== card.id && !!p.display_name.trim() && normalize(p.display_name) !== name && containsPhrase(name, normalize(p.display_name)));
}
