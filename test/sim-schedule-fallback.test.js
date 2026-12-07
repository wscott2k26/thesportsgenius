import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAlternateSchedule } from '../src/sim/service.js';
test('alternate schedule keeps provider IDs separate and rejects unknown or past games', () => {
  const now = Date.parse('2026-12-07T00:00:00Z');
  const ratings = {teams:{DAL:{abbr:'DAL',name:'Dallas Cowboys',wins:5,losses:7},SEA:{abbr:'SEA',name:'Seattle Seahawks',wins:8,losses:4}}};
  const event={id:'external-1',homeTeam:'Seattle Seahawks',awayTeam:'Dallas Cowboys',commence:'2026-12-08T01:15:00Z'};
  const result = normalizeAlternateSchedule({events:[event,{...event,id:'bad',homeTeam:'Unknown'},{...event,id:'past',commence:'2026-12-01T00:00:00Z'}]},ratings,now);
  assert.equal(result.length,1); assert.equal(result[0].id,'odds-external-1'); assert.equal(result[0].home.abbr,'SEA'); assert.equal(result[0].source,'odds_api_schedule');
});
