import type { Db } from '../db/client';
import { Router } from 'express';
import { CLOSED_DEAL_STAGES, DEAL_STAGES, type DealStage } from '@crm/shared';
import type { Filter } from 'mongodb';
import type { Activity } from '../db/schema';
import { joinedContactName } from '../lib/db';
import { tenantDb, tenantHandler } from '../lib/tenant';
import { requirePermission } from '../middleware/auth';

const OVERDUE_LIMIT = 5;
const isClosed = (stage: DealStage) => (CLOSED_DEAL_STAGES as readonly string[]).includes(stage);

interface Money {
  currency: string;
  value: number;
}

/** Adds amounts per currency: deals in different currencies are never summed together. */
function addMoney(totals: Map<string, number>, currency: string, value: number) {
  totals.set(currency, (totals.get(currency) ?? 0) + value);
}
const toList = (totals: Map<string, number>): Money[] =>
  [...totals]
    .map(([currency, value]) => ({ currency, value: value / 100 }))
    .sort((a, b) => a.currency.localeCompare(b.currency));

export function dashboardRouter(database: Db) {
  const r = Router();
  const wrap = tenantHandler(database);

  // everything the home page needs in one request: open pipeline, deals per stage, overdue tasks
  r.get(
    '/',
    requirePermission('data:read'),
    wrap(async (_req, res) => {
      const db = tenantDb();

      const overdue: Filter<Activity> = {
        type: 'task',
        completedAt: null,
        dueAt: { $lt: new Date() },
      };
      const dealRows = await db.records('deals').aggregate<{
        _id: { stage: DealStage; currency: string };
        count: number;
        cents: number;
      }>({}, [{ $group: { _id: { stage: '$stage', currency: '$currency' }, count: { $sum: 1 }, cents: { $sum: '$value' } } }]);
      const activities = db.records('activities');
      const overdueCount = await activities.count(overdue);
      const overdueItems = await activities.aggregate(overdue, [
        { $sort: { dueAt: 1, id: 1 } },
        { $limit: OVERDUE_LIMIT },
        db.lookup('contacts', 'contactId', 'contact', { firstName: 1, lastName: 1 }),
        db.lookup('deals', 'dealId', 'deal', { title: 1 }),
        {
          $project: {
            _id: 0,
            id: 1,
            content: 1,
            dueAt: 1,
            contactId: 1,
            dealId: 1,
            contactName: joinedContactName,
            dealTitle: { $ifNull: [{ $first: '$deal.title' }, null] },
          },
        },
      ]);

      const openTotals = new Map<string, number>();
      let openCount = 0;
      const stages = DEAL_STAGES.map((stage) => {
        const totals = new Map<string, number>();
        let count = 0;
        for (const row of dealRows) {
          if (row._id.stage !== stage) continue;
          count += row.count;
          addMoney(totals, row._id.currency, row.cents);
          if (!isClosed(stage)) addMoney(openTotals, row._id.currency, row.cents);
        }
        if (!isClosed(stage)) openCount += count;
        return { stage, count, totals: toList(totals) };
      });

      res.json({
        openDeals: { count: openCount, totals: toList(openTotals) },
        stages,
        overdueTasks: { count: overdueCount, items: overdueItems },
      });
    }),
  );

  return r;
}
