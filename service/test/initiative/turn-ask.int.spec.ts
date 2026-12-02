// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright © 2026 Andrea Genovese

/**
 * A question put in a turn and never answered (Kinox, 2026-11-23): it is ignored TURN_ASK_HOURS after it was offered —
 * not kept open to its end, two weeks during which it held every other learning question to that person — and, ignored
 * and waiting for its second try a week later, it no longer holds them.
 */
import { type INestApplication } from '@nestjs/common';
import { type Server } from 'node:http';
import { DataSource } from 'typeorm';
import { InitiativeService } from '../../src/initiative/initiative.service';
import { ADMIN_KEY, call, resetSchema, startApp, startFakeEmbeddings, testEnv } from '../helpers/app';

const OFFERED = new Date('2026-11-23T18:32:42Z');
const HOUR = 3_600_000;

describe('a question offered in a turn and not answered', () => {
  let app: INestApplication;
  let emb: Server;
  let db: DataSource;
  let svc: InitiativeService;
  let casa: string;
  let paolo: string;
  let initiative: string;
  let intent: string;

  beforeAll(async () => {
    const fake = await startFakeEmbeddings();
    emb = fake.server;
    testEnv({ EMBEDDING_BASE_URL: fake.url, CONSOLIDATION_SCHEDULE: 'false', INITIATIVE_WORDING: 'false', IDLE_DELAY_SECONDS: '3600' });
    await resetSchema();
    const started = await startApp();
    app = started.app;
    db = app.get(DataSource);
    svc = app.get(InitiativeService);
    casa = (await call(started.url, 'POST', '/api/v1/admin/memories', { token: ADMIN_KEY, body: { displayName: 'Casa Neri', mode: 'entity' } })).body.personId;
    [{ id: paolo }] = await db.query(`INSERT INTO persons (memory_id, display_name, relation) VALUES ($1, 'Paolo', 'padrone di casa') RETURNING id`, [casa]);
    const [{ id: bruno }] = await db.query(`INSERT INTO persons (memory_id, display_name) VALUES ($1, 'Bruno Ferri') RETURNING id`, [casa]);
    [{ id: intent }] = await db.query(
      `INSERT INTO intents (memory_id, kind, content, for_person_id, about_person_id, due_at, expires_at, status, attempts)
       VALUES ($1, 'who', 'Bruno Ferri', $2, $3, $4, $4::timestamptz + interval '14 days', 'fired', 1) RETURNING id`, [casa, paolo, bruno, OFFERED]);
    [{ id: initiative }] = await db.query(
      `INSERT INTO initiatives (memory_id, intent_id, kind, for_person_id, text, reason, due_at, expires_at, status, channel, offered_at)
       VALUES ($1, $2, 'ask', $3, 'Mi è stato nominato Bruno Ferri: chi è?', 'someone named I do not know', $4, $4::timestamptz + interval '14 days',
         'offered', 'turn', $4) RETURNING id`, [casa, intent, paolo, OFFERED]);
  });
  afterAll(async () => {
    await app?.close();
    emb?.close();
  });

  const busy = (at: Date) => (svc as unknown as { learningBusy(m: string, p: string, now: Date): Promise<boolean> }).learningBusy(casa, paolo, at);
  const state = async () => (await db.query(
    `SELECT i.status::text AS initiative, i.outcome_channel, t.status::text AS intent, t.reconsider_at FROM initiatives i JOIN intents t ON t.id = i.intent_id WHERE i.id = $1`,
    [initiative]))[0];

  it('still open a few hours later: left as it is, and other questions to that person wait', async () => {
    await svc.sweep(casa, new Date(OFFERED.getTime() + 5 * HOUR));
    expect((await state()).initiative).toBe('offered');
    expect(await busy(new Date(OFFERED.getTime() + 5 * HOUR))).toBe(true);
  });

  it('unanswered past TURN_ASK_HOURS: ignored on the turn, asked again a week later, and no longer holding the others', async () => {
    const now = new Date(OFFERED.getTime() + 7 * HOUR);
    await svc.sweep(casa, now);
    const s = await state();
    expect(s).toMatchObject({ initiative: 'ignored', outcome_channel: 'turn', intent: 'armed' });
    expect(new Date(s.reconsider_at).getTime()).toBeGreaterThan(now.getTime() + 6 * 24 * HOUR);
    // The day's gap still holds (one learning question a day); past it, the person can be asked something else.
    expect(await busy(new Date(OFFERED.getTime() + 10 * HOUR))).toBe(true);
    expect(await busy(new Date(OFFERED.getTime() + 21 * HOUR))).toBe(false);
    // Its second try, once due, holds them again.
    expect(await busy(new Date(OFFERED.getTime() + 8 * 24 * HOUR))).toBe(true);
  });
});
