'use client';

import { useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import type { PermissionItem } from '@/lib/platform-accounts-api';

type CategoryDef = {
  id: string;
  label: string;
  matches: (key: string) => boolean;
};

const CATEGORIES: readonly CategoryDef[] = [
  {
    id: 'workbench',
    label: '工作台',
    matches: (key) => key === 'module.workbench.access' || key === 'account.self.read' || key.startsWith('platform.')
      || (key.startsWith('iam.') && key !== 'iam.user.create_learner'),
  },
  {
    id: 'range',
    label: '靶场管理',
    matches: (key) => key === 'module.range.access' || key.startsWith('range.'),
  },
  {
    id: 'teaching',
    label: '教学管理',
    matches: (key) => key === 'module.teaching.access' || key.startsWith('teaching.') || key === 'iam.user.create_learner',
  },
  {
    id: 'assessment',
    label: '学习中心',
    matches: (key) => key === 'module.assessment.access' || key.startsWith('learning.'),
  },
];

const RANGE_SECTIONS = [
  { title: '模块入口', prefixes: ['module.range.'] },
  { title: '镜像', prefixes: ['range.image.'] },
  { title: '拓扑', prefixes: ['range.template.'] },
  { title: '单实例', prefixes: ['range.instance.'] },
  { title: '编排实例', prefixes: ['range.orchestration.'] },
  { title: '运行作业与连接信息', prefixes: ['range.job.', 'range.credentials.'] },
] as const;

export function permissionCategoryId(key: string): string {
  return CATEGORIES.find((category) => category.matches(key))?.id ?? 'workbench';
}

export function PermissionCategoryTabs({
  catalog,
  selected,
  readOnly = false,
  disabled = false,
  includeNonCustomizable = false,
  inheritedKeys,
  disabledKeys,
  onChange,
  onToggleCategory,
  className = '',
  panelClassName = '',
}: {
  catalog: readonly PermissionItem[];
  selected: readonly string[];
  readOnly?: boolean;
  disabled?: boolean;
  includeNonCustomizable?: boolean;
  inheritedKeys?: ReadonlySet<string>;
  disabledKeys?: ReadonlySet<string>;
  onChange?: (key: string, checked: boolean) => void;
  onToggleCategory?: (keys: string[], checked: boolean) => void;
  className?: string;
  panelClassName?: string;
}) {
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const visible = useMemo(() => {
    if (readOnly) return catalog.filter((item) => selectedSet.has(item.key));
    return includeNonCustomizable ? catalog : catalog.filter((item) => item.customizable);
  }, [catalog, includeNonCustomizable, readOnly, selectedSet]);

  const groups = useMemo(() => {
    const built = CATEGORIES.map((category) => ({
      id: category.id,
      label: category.label,
      items: visible.filter((item) => permissionCategoryId(item.key) === category.id),
    })).filter((group) => group.items.length > 0);
    return built;
  }, [visible]);

  const [activeId, setActiveId] = useState<string>(() => groups[0]?.id ?? 'workbench');
  useEffect(() => {
    if (groups.length && !groups.some((group) => group.id === activeId)) {
      setActiveId(groups[0]!.id);
    }
  }, [activeId, groups]);

  const activeGroup = groups.find((group) => group.id === activeId) ?? groups[0] ?? null;

  if (!activeGroup) {
    return (
      <div className={`flex min-h-0 flex-1 items-center justify-center border border-border text-sm text-muted-foreground ${className}`}>
        暂无权限项
      </div>
    );
  }

  const toggleableItems = activeGroup.items.filter((item) => !disabledKeys?.has(item.key));
  const allCategorySelected = toggleableItems.length > 0 && toggleableItems.every((item) => selectedSet.has(item.key));
  const someCategorySelected = toggleableItems.some((item) => selectedSet.has(item.key));

  const sections = activeGroup.id === 'range'
    ? RANGE_SECTIONS.map((section) => ({
      title: section.title,
      items: activeGroup.items.filter((item) => section.prefixes.some((prefix) => item.key.startsWith(prefix))),
    })).filter((section) => section.items.length > 0)
    : [{ title: '', items: activeGroup.items }];

  function handleSelectAll(checked: boolean) {
    if (readOnly || disabled) return;
    const keys = toggleableItems.map((item) => item.key);
    if (!keys.length) return;
    if (onToggleCategory) {
      onToggleCategory(keys, checked);
    } else if (onChange) {
      for (const key of keys) {
        if (selectedSet.has(key) !== checked) onChange(key, checked);
      }
    }
  }

  return (
    <div className={`flex min-h-0 flex-1 flex-col gap-2.5 ${className}`} aria-label="角色功能">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="group"
          aria-label="权限分类"
          data-cel-view-buttons=""
          className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {groups.map((group) => {
            const count = group.items.filter((item) => selectedSet.has(item.key)).length;
            const active = group.id === activeGroup.id;
            return (
              <Button
                key={group.id}
                type="button"
                size="sm"
                className="shrink-0 whitespace-nowrap"
                aria-pressed={active}
                variant={active ? 'secondary' : 'ghost'}
                onClick={() => setActiveId(group.id)}
              >
                <span>{group.label}</span>
                <span className="font-mono text-[11px] tabular-nums opacity-80">
                  {count}/{group.items.length}
                </span>
              </Button>
            );
          })}
        </div>
        {!readOnly && toggleableItems.length > 0 ? (
          <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-xs text-muted-foreground select-none">
            <Checkbox
              aria-label={`全选${activeGroup.label}`}
              checked={allCategorySelected ? true : someCategorySelected ? 'indeterminate' : false}
              disabled={disabled}
              onCheckedChange={(value) => handleSelectAll(value === true)}
            />
            <span>全选本组</span>
          </label>
        ) : null}
      </div>

      <fieldset
        className={`min-h-0 flex-1 overflow-y-auto border border-border bg-card/50 p-3.5 ${panelClassName}`}
        aria-label={activeGroup.label}
      >
        <legend className="sr-only">{activeGroup.label}</legend>
        <div className="grid gap-4">
          {sections.map((section) => (
            <div key={section.title || activeGroup.id} className="grid min-w-0 gap-2.5" role="group" aria-label={section.title || activeGroup.label}>
              {section.title ? <h3 className="text-xs font-semibold text-muted-foreground">{section.title}</h3> : null}
              <div className="grid grid-cols-1 gap-x-6 gap-y-2.5 sm:grid-cols-2">
                {section.items.map((item) => {
                  const checked = selectedSet.has(item.key);
                  const locked = readOnly || disabled || Boolean(disabledKeys?.has(item.key));
                  const inherited = inheritedKeys ? inheritedKeys.has(item.key) : undefined;
                  const addedOverride = inherited === false && checked;
                  const removedOverride = inherited === true && !checked;
                  return (
                    <label
                      key={item.key}
                      className={`flex min-w-0 items-start gap-2 text-sm leading-snug ${locked ? 'cursor-default' : 'cursor-pointer'}`}
                    >
                      <Checkbox
                        aria-label={item.label}
                        checked={checked}
                        disabled={locked}
                        className="mt-0.5 shrink-0"
                        onCheckedChange={(value) => onChange?.(item.key, value === true)}
                      />
                      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 break-words">
                        <span className={removedOverride ? 'text-muted-foreground line-through' : undefined}>{item.label}</span>
                        {addedOverride ? (
                          <span className="inline-flex shrink-0 items-center border border-emerald-600/30 bg-emerald-500/10 px-1 py-0 text-[10px] leading-4 font-medium text-emerald-700 dark:text-emerald-400">
                            额外
                          </span>
                        ) : null}
                        {removedOverride ? (
                          <span className="inline-flex shrink-0 items-center border border-amber-600/30 bg-amber-500/10 px-1 py-0 text-[10px] leading-4 font-medium text-amber-700 dark:text-amber-400">
                            已移除
                          </span>
                        ) : null}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </fieldset>
    </div>
  );
}
