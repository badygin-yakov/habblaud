import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tempDir } from '../../test/fixtures';
import { findAgyBin, parseAntigravityUsage } from './usage';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

const SAMPLE_USAGE_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.503783226,
              reset_time: '2026-12-21T05:09:48Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.885974824,
              reset_time: '2026-12-18T09:45:11Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.75 },
            { id: '3p-5h', window: '5h', remaining_fraction: 0.9 },
          ],
        },
      ],
    },
  },
});

describe('antigravity usage parser', () => {
  it('converte remaining_fraction para utilization (5h + semanal) e guarda grupos extras', () => {
    const now = Date.parse('2026-12-18T06:00:00Z');
    const u = parseAntigravityUsage(SAMPLE_USAGE_JSON, now);
    expect(u).toEqual({
      source: 'antigravity',
      fetchedAt: now,
      fiveHour: { utilization: 11.4, resetsAt: Date.parse('2026-12-18T09:45:11Z') },
      sevenDay: { utilization: 49.6, resetsAt: Date.parse('2026-12-21T05:09:48Z') },
      windows: [
        { windowMinutes: 300, usedPercent: 11.4, resetsAt: Date.parse('2026-12-18T09:45:11Z') },
        { windowMinutes: 10_080, usedPercent: 49.6, resetsAt: Date.parse('2026-12-21T05:09:48Z') },
      ],
      extraGroups: [
        {
          name: 'Claude and GPT models',
          fiveHour: { utilization: 10 },
          sevenDay: { utilization: 25 },
        },
      ],
    });
  });

  it('suporta plano só semanal (sem 5h) e devolve undefined para saída inválida ou sem cotas', () => {
    const now = 1_700_000_000_000;
    const weeklyOnly = parseAntigravityUsage(
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.2 }] }],
          },
        },
      }),
      now,
    );
    expect(weeklyOnly).toEqual({
      source: 'antigravity',
      fetchedAt: now,
      sevenDay: { utilization: 80 },
      windows: [{ windowMinutes: 10_080, usedPercent: 80 }],
    });

    expect(parseAntigravityUsage('', now)).toBeUndefined();
    expect(parseAntigravityUsage('not-json', now)).toBeUndefined();
    expect(parseAntigravityUsage(JSON.stringify({ status: 'ERROR', command: { data: { groups: [] } } }), now)).toBeUndefined();
    expect(parseAntigravityUsage(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [] } } }), now)).toBeUndefined();
  });

  it('findAgyBin respeita HABBLAUD_ANTIGRAVITY_BIN executável', () => {
    const t = tempDir();
    cleanups.push(t.cleanup);
    const fakeBin = join(t.dir, 'agy');
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n');
    chmodSync(fakeBin, 0o755);

    expect(findAgyBin({ HABBLAUD_ANTIGRAVITY_BIN: fakeBin, PATH: '' }, t.dir)).toBe(fakeBin);
    expect(findAgyBin({ HABBLAUD_ANTIGRAVITY_BIN: join(t.dir, 'missing'), PATH: '' }, t.dir)).toBeUndefined();
  });
});
