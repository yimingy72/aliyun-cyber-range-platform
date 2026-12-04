'use client';

import { useCallback, useEffect, useState } from 'react';
import type { InstanceOwnerFilter, InstanceSourceFilter, RangeInstance } from '@/lib/admin-types';
import { readInstanceSource, teachingContextLabel } from '@/lib/instance-list-source';
import { AdminDataTableText } from './shared/admin-data-table';
import { AdminSelectField } from './shared/admin-select-field';

export function useInstanceListScope(query: Pick<URLSearchParams, 'get' | 'toString'>, active: boolean, canManageOwners: boolean, allOwnersByDefault = false) {
  const requestedSource = readInstanceSource(query.get('source'));
  const defaultOwner = allOwnersByDefault && query.get('creator') !== 'me' ? 'all' : 'mine';
  const ownerParam = query.get('owner');
  const requestedOwner = ownerParam === 'all' || ownerParam === 'mine' ? ownerParam : defaultOwner;
  const [source, setSource] = useState(requestedSource);
  const [selectedOwner, setOwner] = useState<InstanceOwnerFilter>(requestedOwner);
  useEffect(() => {
    if (active) {
      setSource(requestedSource);
      setOwner(requestedOwner);
    }
  }, [active, requestedOwner, requestedSource]);
  const updateQuery = useCallback((key: 'owner' | 'source', value: string, defaultValue: string) => {
    const params = new URLSearchParams(query.toString());
    if (value === defaultValue) params.delete(key);
    else params.set(key, value);
    window.history.replaceState(null, '', `${window.location.pathname}${params.size ? `?${params}` : ''}`);
  }, [query]);
  const onOwnerChange = useCallback((next: InstanceOwnerFilter) => {
    setOwner(next);
    updateQuery('owner', next, defaultOwner);
  }, [updateQuery, defaultOwner]);
  const onSourceChange = useCallback((next: InstanceSourceFilter) => {
    setSource(next);
    updateQuery('source', next, 'all');
  }, [updateQuery]);
  return {
    source,
    owner: canManageOwners ? selectedOwner : 'mine' as const,
    onOwnerChange: canManageOwners ? onOwnerChange : undefined,
    onSourceChange,
  };
}

export function InstanceSourceSelect({ source, onChange }: { source: InstanceSourceFilter; onChange: (source: InstanceSourceFilter) => void }) {
  return <AdminSelectField ariaLabel="实例来源" className="w-28 shrink-0" value={source}
    options={[{ value: 'all', label: '全部来源' }, { value: 'private', label: '私人实例' }, { value: 'class', label: '班级实例' }]}
    onValueChange={value => onChange(readInstanceSource(value))} />;
}

export function InstanceTeachingContext({ instance }: { instance: RangeInstance }) {
  const label = teachingContextLabel(instance);
  return label ? <AdminDataTableText className="text-xs font-normal text-muted-foreground" tooltipContent={label}>{label}</AdminDataTableText> : null;
}
