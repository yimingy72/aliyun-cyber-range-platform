import { Prisma } from '@aliyun-cyber-range/database/generated/client';

import { environments, type TeachingBillingScope } from './teaching-billing-query';

type OptionQuery = { kind: 'classes' | 'learners' | 'tasks'; classId?: string; search?: string; page: number; pageSize: number };
type Option = { id: string; name: string; className?: string };

export async function readTeachingBillingOptions(tx: Prisma.TransactionClient, scope: TeachingBillingScope, query: OptionQuery) {
  const { kind, classId, search, page, pageSize } = query;
  const base = environments(scope, { view: 'items', classId, page, pageSize });
  const fields = {
    classes: Prisma.sql`"classId" AS id, "className" AS name, NULL::text AS "className" FROM env`,
    learners: Prisma.sql`"learnerId" AS id, username AS name, "className" FROM env WHERE owned`,
    tasks: Prisma.sql`"taskId" AS id, "taskTitle" AS name, "className" FROM env WHERE owned`,
  };
  const [result] = await tx.$queryRaw<{ items: Option[]; total: number }[]>(Prisma.sql`
    WITH env AS (${base}), labels AS (SELECT "createdAt", "instanceId", ${fields[kind]}),
    matched AS (SELECT DISTINCT ON (id) id, name, "className" FROM labels
      ${search ? Prisma.sql`WHERE strpos(lower(name), lower(${search})) > 0` : Prisma.empty}
      ORDER BY id, "createdAt" DESC, "instanceId" DESC),
    paged AS (SELECT id, name, "className" FROM matched ORDER BY name, id LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize})
    SELECT COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(to_jsonb(paged)) ORDER BY name, id) FROM paged), '[]'::jsonb) AS items,
      (SELECT count(*)::int FROM matched) AS total`);
  return { ...result, page, pageSize };
}
