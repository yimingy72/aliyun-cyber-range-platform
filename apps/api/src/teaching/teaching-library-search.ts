import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import type { PrismaService } from '../database/prisma.service';
import type { contentListQuery } from './theory-content-input';

export async function searchLibrary(db: PrismaService, resource: 'questions' | 'papers',
  scope: { workspaceId: string; actorId: string }, query: ReturnType<typeof contentListQuery>) {
  const questions = resource === 'questions';
  const root = questions ? Prisma.sql`"TheoryQuestion"` : Prisma.sql`"TheoryPaper"`;
  const version = questions ? Prisma.sql`"TheoryQuestionVersion"` : Prisma.sql`"TheoryPaperVersion"`;
  const questionMetadata = questions ? Prisma.sql`,
    v.prompt, v."knowledgeType", array_to_string(v.tags, ' '),
    CASE v.type WHEN 'single_choice' THEN '单选题 理论' WHEN 'multiple_choice' THEN '多选题 理论'
      WHEN 'true_false' THEN '判断题 理论' WHEN 'practical' THEN '实操题 附件' END`
    : Prisma.sql`, CASE WHEN v."practicalQuestionCount" = 0 THEN '理论' WHEN v."practicalQuestionCount" = v."questionCount" THEN '实操' ELSE '混合 理论 实操' END`;
  const questionCount = questions ? Prisma.sql`NULL::integer` : Prisma.sql`v."questionCount"`;
  const points = questions ? Prisma.sql`v."defaultPoints"` : Prisma.sql`v."totalPoints"`;
  const conditions = [Prisma.sql`r."cloudWorkspaceId" = ${scope.workspaceId} AND r."deletedAt" IS NULL`,
    query.view === 'platform' ? Prisma.sql`r.visibility = 'public'` : Prisma.sql`r."createdByUserId" = ${scope.actorId}`];
  if (query.search) {
    const pattern = `%${query.search}%`;
    const stem = questions ? Prisma.sql` OR v.prompt ILIKE ${pattern}` : Prisma.empty;
    conditions.push(Prisma.sql`(v.title ILIKE ${pattern} OR v.description ILIKE ${pattern}${stem})`);
  }
  if (query.view === 'platform' && query.authorId) conditions.push(Prisma.sql`r."createdByUserId" = ${query.authorId}`);
  if (query.view === 'mine' && query.visibility) conditions.push(Prisma.sql`r.visibility::text = ${query.visibility}`);
  if (questions && query.type) conditions.push(Prisma.sql`v.type::text = ${query.type}`);
  if (query.category) {
    if (questions) {
      conditions.push(query.category === 'practical' ? Prisma.sql`v.type = 'practical'` : Prisma.sql`v.type <> 'practical'`);
    } else if (query.category === 'theory') {
      conditions.push(Prisma.sql`v."practicalQuestionCount" = 0`);
    } else if (query.category === 'practical') {
      conditions.push(Prisma.sql`v."practicalQuestionCount" = v."questionCount"`);
    } else {
      conditions.push(Prisma.sql`v."practicalQuestionCount" > 0 AND v."practicalQuestionCount" < v."questionCount"`);
    }
  }
  if (questions && query.knowledgeType) conditions.push(Prisma.sql`v."knowledgeType" = ${query.knowledgeType}`);
  if (questions && query.tag) conditions.push(Prisma.sql`${query.tag} = ANY(v.tags)`);
  const terms = query.keyword?.replace(/(\d)\s+([题分])(?=\s|$)/gu, '$1$2').split(/\s+/u) ?? [];
  const timeZone = /^[+-]/u.test(query.timeZone) ? Prisma.sql`${query.timeZone}::interval` : Prisma.sql`${query.timeZone}`;
  const [found] = await db.$queryRaw<{ ids: string[]; total: number }[]>(Prisma.sql`
    WITH catalog AS (
      SELECT r.id, r."createdAt",
        lower(concat_ws(' ', v.title, v.description, coalesce(nullif(a."displayName", ''), a."loginUsername"),
          CASE r.visibility WHEN 'public' THEN '公开' ELSE '私有' END ${questionMetadata})) AS searchable,
        (r."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${timeZone} AS local_created_at,
        ${questionCount} AS question_count, ${points} AS points
      FROM ${root} r JOIN ${version} v ON v.id = r."currentVersionId" JOIN "PlatformUser" a ON a.id = r."createdByUserId"
      WHERE ${Prisma.join(conditions, ' AND ')}
    ), matched AS (SELECT id, "createdAt" FROM catalog WHERE ${terms.length ? Prisma.join(terms.map(termMatch), ' AND ') : Prisma.sql`TRUE`})
    SELECT ARRAY(SELECT id FROM matched ORDER BY "createdAt" DESC, id ASC LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}) AS ids,
      (SELECT count(*)::int FROM matched) AS total`);
  return found;
}

function termMatch(term: string) {
  const numeric = /^(\d+(?:\.\d+)?)([题分]?)$/u.exec(term);
  if (numeric?.[2] === '题') return Prisma.sql`question_count = ${numeric[1]}::numeric`;
  if (numeric?.[2] === '分') return Prisma.sql`points = ${numeric[1]}::numeric`;
  const textMatch = numeric
    ? Prisma.sql`searchable ~ ${`(^|[^0-9])${term.replace('.', '[.]')}([^0-9]|$)`}`
    : Prisma.sql`strpos(searchable, lower(${term})) > 0`;
  const matches = [textMatch];
  if (numeric) {
    const value = numeric[1];
    matches.push(Prisma.sql`points = ${value}::numeric`);
    if (!value.includes('.')) matches.push(Prisma.sql`question_count = ${value}::numeric`);
  }
  const date = dateMatch(term);
  if (date) matches.push(date);
  const time = /^([01]?\d|2[0-3]):([0-5]\d)$/u.exec(term);
  if (time) matches.push(Prisma.sql`to_char(local_created_at, 'HH24:MI') = ${`${time[1].padStart(2, '0')}:${time[2]}`}`);
  return Prisma.sql`(${Prisma.join(matches, ' OR ')})`;
}

function dateMatch(term: string) {
  const delimited = /^(\d{4})(?:([/-])(\d{1,2})(?:\2(\d{1,2}))?)?$/u.exec(term);
  const chinese = /^(?:(\d{4})年)?(?:(\d{1,2})月(?:(\d{1,2})[日号])?)?$/u.exec(term);
  const year = delimited?.[1] ?? chinese?.[1];
  const month = (delimited?.[3] ?? chinese?.[2])?.padStart(2, '0');
  const day = (delimited?.[4] ?? chinese?.[3])?.padStart(2, '0');
  if ((!year && !month) || year === '0000' || month && (+month < 1 || +month > 12)) return;
  if (day && new Date(`${year ?? '2000'}-${month}-${day}T00:00:00Z`).getUTCDate() !== +day) return;
  const prefix = [year, month, day].filter(Boolean).join('-');
  return year ? Prisma.sql`starts_with(to_char(local_created_at, 'YYYY-MM-DD'), ${prefix})`
    : Prisma.sql`starts_with(to_char(local_created_at, 'MM-DD'), ${prefix})`;
}
