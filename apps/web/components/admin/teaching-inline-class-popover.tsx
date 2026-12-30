'use client';

import { ChevronDown, Plus, Search, X } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { getErrorMessage } from '@/lib/ui-utils';
import { AdminNotice } from './shared/admin-notice';
import { AdminRouteLink } from './shared/admin-route-link';

export type InlineClassOption = { id: string; name: string; code?: string; expiresAt?: string | null };

interface TeachingInlineClassPopoverProps {
  entityName: string;
  kind: 'learner' | 'teacher';
  classes: readonly { id: string; name: string }[];
  availableClasses: readonly InlineClassOption[];
  canManage: boolean;
  canRemoveClass?: (classId: string) => boolean;
  canAddClass?: (classId: string) => boolean;
  canOpenClass?: (classId: string) => boolean;
  onOpenClass?: (item: { id: string; name: string }, triggerId?: string) => void;
  triggerId?: string;
  classHref?: (classId: string) => string | undefined;
  emptyLabel?: string;
  onAdd: (classId: string) => Promise<void>;
  onRemove: (classId: string) => Promise<void>;
  onOpen?: () => void;
}

export function TeachingInlineClassPopover({
  entityName,
  kind,
  classes,
  availableClasses,
  canManage,
  canRemoveClass,
  canAddClass,
  canOpenClass,
  onOpenClass,
  triggerId,
  classHref,
  emptyLabel = '—',
  onAdd,
  onRemove,
  onOpen,
}: TeachingInlineClassPopoverProps) {
  const autoTriggerId = useId();
  const resolvedTriggerId = triggerId ?? autoTriggerId;
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const joinedIds = useMemo(() => new Set(classes.map((item) => item.id)), [classes]);
  const addableClasses = useMemo(() => {
    const query = search.trim().toLowerCase();
    return availableClasses.filter(
      (item) =>
        !joinedIds.has(item.id)
        && (!canAddClass || canAddClass(item.id))
        && (!query || item.name.toLowerCase().includes(query) || Boolean(item.code?.toLowerCase().includes(query))),
    );
  }, [availableClasses, joinedIds, canAddClass, search]);

  const first = classes[0];
  const firstHref = first && classHref?.(first.id);
  const titleLabel = kind === 'teacher' ? '负责班级' : '所属班级';
  const triggerAriaLabel =
    kind === 'teacher'
      ? classes.length > 1
        ? `管理${entityName}负责的全部 ${classes.length} 个班级`
        : `管理${entityName}负责的班级`
      : classes.length > 1
        ? `管理学员“${entityName}”所属的全部 ${classes.length} 个班级`
        : `管理学员“${entityName}”的班级`;

  async function runAction(mode: 'add' | 'remove', classId: string) {
    if (busyId) return;
    setBusyId(`${mode}:${classId}`);
    setError(null);
    try {
      await (mode === 'add' ? onAdd(classId) : onRemove(classId));
    } catch (failure) {
      setError(getErrorMessage(failure, mode === 'add' ? '添加到班级失败，请重试。' : '移出班级失败，请重试。'));
    } finally {
      setBusyId(null);
    }
  }

  if (!canManage && classes.length <= 1) {
    if (!first) return <span className="text-muted-foreground">{emptyLabel}</span>;
    if (onOpenClass && (!canOpenClass || canOpenClass(first.id))) {
      return (
        <button
          id={resolvedTriggerId}
          type="button"
          className="block max-w-full cursor-pointer truncate text-left admin-list-link"
          title={first.name}
          onClick={() => onOpenClass(first, resolvedTriggerId)}
        >
          {first.name}
        </button>
      );
    }
    return firstHref ? (
      <AdminRouteLink className="block truncate admin-list-link" href={firstHref} title={first.name}>
        {first.name}
      </AdminRouteLink>
    ) : (
      <span className="block truncate" title={first.name}>
        {first.name}
      </span>
    );
  }

  const triggerToneClass = !first
    ? 'gap-1 text-muted-foreground hover:text-primary focus-visible:underline'
    : classes.length === 1
      ? 'min-w-0 gap-1 hover:text-primary focus-visible:underline'
      : 'min-w-0 gap-1.5';

  const trigger = (
    <button
      id={resolvedTriggerId}
      type="button"
      aria-label={triggerAriaLabel}
      title={classes.length === 1 ? first?.name : undefined}
      className={`group inline-flex max-w-full cursor-pointer items-center rounded-[var(--radius)] px-1 py-0.5 -mx-1 text-left transition-colors hover:bg-accent/60 ${triggerToneClass}`}
    >
      {!first ? (
        <>
          <span className="truncate">{emptyLabel}</span>
          <ChevronDown className="size-3.5 shrink-0 opacity-65 group-hover:opacity-100" aria-hidden="true" />
        </>
      ) : classes.length === 1 ? (
        <>
          <span className="min-w-0 truncate">{first.name}</span>
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground group-hover:text-primary" aria-hidden="true" />
        </>
      ) : (
        <>
          <span className="hidden min-w-0 truncate @min-[45rem]:inline group-hover:text-primary" title={first.name}>
            {first.name}
          </span>
          <span
            className={[
              'inline-flex shrink-0 items-center gap-0.5 rounded-[var(--radius)] border border-border bg-card',
              'px-1.5 py-0.5 text-xs font-medium text-foreground transition-colors',
              'group-hover:border-primary/50 group-hover:text-primary',
            ].join(' ')}
          >
            共 {classes.length} 班
            <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
          </span>
        </>
      )}
    </button>
  );

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setError(null);
          setSearch('');
          onOpen?.();
        }
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align="start"
        collisionPadding={12}
        className="w-[min(22rem,calc(100vw-2rem))] overflow-hidden p-0"
        aria-label={`${entityName}的${titleLabel}管理`}
      >
        <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-2">
          <span className="text-xs font-semibold text-foreground">{titleLabel}</span>
          <span className="text-xs text-muted-foreground">共 {classes.length} 班</span>
        </div>
        {error ? (
          <div className="border-b border-border p-2.5">
            <AdminNotice tone="error">{error}</AdminNotice>
          </div>
        ) : null}

        <div className="max-h-36 overflow-y-auto [scrollbar-gutter:stable] [scrollbar-width:thin]">
          {classes.length ? (
            <ul>
              {classes.map((item) => {
                const canOpen = Boolean(onOpenClass && (!canOpenClass || canOpenClass(item.id)));
                const href = classHref?.(item.id);
                const removable = canManage && (!canRemoveClass || canRemoveClass(item.id));
                return (
                  <li
                    key={item.id}
                    className="box-border flex h-9 items-center justify-between gap-2 border-b border-border/60 px-3 text-sm last:border-b-0"
                  >
                    {canOpen ? (
                      <button
                        type="button"
                        className="min-w-0 flex-1 cursor-pointer truncate text-left admin-list-link text-foreground hover:text-primary focus-visible:underline"
                        title={item.name}
                        onClick={() => {
                          setOpen(false);
                          onOpenClass?.(item, resolvedTriggerId);
                        }}
                      >
                        {item.name}
                      </button>
                    ) : href ? (
                      <AdminRouteLink
                        className="min-w-0 flex-1 truncate admin-list-link text-foreground hover:text-primary focus-visible:underline"
                        href={href}
                        title={item.name}
                      >
                        {item.name}
                      </AdminRouteLink>
                    ) : (
                      <span className="min-w-0 flex-1 truncate" title={item.name}>
                        {item.name}
                      </span>
                    )}
                    {removable ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-6 shrink-0 gap-0.5 px-1.5 text-xs text-muted-foreground hover:text-destructive"
                        disabled={Boolean(busyId)}
                        aria-label={`移出班级 ${item.name}`}
                        onClick={() => void runAction('remove', item.id)}
                      >
                        <X className="size-3" aria-hidden="true" />
                        {busyId === `remove:${item.id}` ? '移出中…' : '移出'}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="px-3 py-3 text-center text-xs text-muted-foreground">
              {kind === 'teacher' ? '暂未分配负责班级' : '暂未加入任何班级'}
            </p>
          )}
        </div>
        {classes.length > 4 ? (
          <div className="flex items-center justify-between border-t border-border/60 bg-muted/25 px-3 py-1 text-[11px] text-muted-foreground">
            <span>向下滚动查看更多班级</span>
            <span className="font-mono tabular-nums">共 {classes.length} 班</span>
          </div>
        ) : null}

        {canManage ? (
          <div className="grid gap-2 border-t border-border bg-muted/20 p-2.5">
            <div className="relative">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                type="search"
                aria-label={kind === 'teacher' ? '搜索可添加的负责班级' : '搜索可添加的班级'}
                className="h-7 pl-7 text-xs"
                placeholder="搜索并添加到班级…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <div className="max-h-32 overflow-y-auto [scrollbar-width:thin]">
              {addableClasses.length ? (
                <ul className="grid">
                  {addableClasses.map((item) => (
                    <li
                      key={item.id}
                      className="box-border flex h-8 items-center justify-between gap-2 rounded-[var(--radius)] px-2 text-xs hover:bg-accent/50"
                    >
                      <span className="min-w-0 flex-1 truncate" title={item.name}>
                        {item.name}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-6 shrink-0 gap-0.5 px-2 text-xs"
                        disabled={Boolean(busyId)}
                        aria-label={`添加到班级 ${item.name}`}
                        onClick={() => void runAction('add', item.id)}
                      >
                        <Plus className="size-3" aria-hidden="true" />
                        {busyId === `add:${item.id}` ? '添加中…' : '添加'}
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="py-2 text-center text-xs text-muted-foreground">
                  {search.trim() ? '没有匹配的班级' : '没有可添加的班级'}
                </p>
              )}
            </div>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
