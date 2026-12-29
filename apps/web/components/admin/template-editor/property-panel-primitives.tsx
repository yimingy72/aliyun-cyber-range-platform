'use client';

import React, { createContext, useContext, useId, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import type { TemplateNode } from '../../../lib/scenario-graph';
import { AdminSelectField } from '../shared/admin-select-field';
import { TopologyNodeIconPicker } from './topology-node-icons';

export const SOURCE_CIDR_PLACEHOLDER = '如：10.0.0.0/24';

export function getPortRangePlaceholder(protocol: string) {
  switch (protocol.trim().toLowerCase()) {
    case 'all': return '全端口：1/65535';
    case 'icmp': return '全部类型：-1/-1';
    default: return '如：80/80';
  }
}

export function parseMultiLineList(value: string) {
  return value.split(/\r?\n|,/).map((item) => item.trim()).filter((item) => item.length > 0);
}

export const PropertyDisabledContext = createContext(false);

export function PropertyFields({ disabled = false, className = '', children }: { disabled?: boolean; className?: string; children: ReactNode }) {
  const inheritedDisabled = useContext(PropertyDisabledContext);
  const isDisabled = disabled || inheritedDisabled;
  return (
    <PropertyDisabledContext.Provider value={isDisabled}>
      <fieldset className={`min-w-0 border-0 p-0 ${className}`} disabled={isDisabled}>
        {children}
      </fieldset>
    </PropertyDisabledContext.Provider>
  );
}

export function PropertyField({ label, hint, className, children }: { label: string; hint?: string; className?: string; children: ReactNode }) {
  const generatedId = useId();
  const child = React.isValidElement<{ id?: string }>(children) ? children : null;
  const canLabel = child && (child.type === Input || child.type === Textarea);
  const fieldId = canLabel ? child.props.id ?? generatedId : undefined;
  return (
    <div className={className ? `template-property-field ${className}` : 'template-property-field'}>
      <Label className="template-property-field-label" htmlFor={fieldId}>{label}</Label>
      {canLabel ? React.cloneElement(child, { id: fieldId }) : children}
      {hint ? <small className="template-property-field-hint">{hint}</small> : null}
    </div>
  );
}

export function PropertyCheckbox(props: React.ComponentProps<typeof Checkbox>) {
  const inheritedDisabled = useContext(PropertyDisabledContext);
  return <Checkbox {...props} disabled={props.disabled || inheritedDisabled} />;
}

export function PropertySelect({
  ariaLabel, disabled, emptyOptionLabel, onValueChange, options, value,
}: {
  ariaLabel: string; disabled?: boolean; emptyOptionLabel?: string;
  onValueChange: (value: string) => void;
  options: readonly { label: string; value: string; disabled?: boolean }[];
  value: string;
}) {
  const inheritedDisabled = useContext(PropertyDisabledContext);
  const isDisabled = Boolean(disabled || inheritedDisabled);
  return (
    <AdminSelectField
      ariaLabel={ariaLabel}
      className="w-full"
      disabled={isDisabled}
      emptyOptionLabel={emptyOptionLabel}
      onValueChange={(next) => { if (!isDisabled) onValueChange(next); }}
      options={options}
      value={value}
    />
  );
}

export function PropertyGroup({
  title, disabled, description, action, actionClassName, formClassName, headClassName, children,
}: {
  title: string; disabled?: boolean; description?: string; action?: ReactNode;
  actionClassName?: string; formClassName?: string; headClassName?: string; children: ReactNode;
}) {
  return (
    <PropertyFields className="template-property-group" disabled={disabled}>
      <div className={headClassName ? `template-property-group-head ${headClassName}` : 'template-property-group-head'}>
        <div className="template-property-group-copy">
          <strong>{title}</strong>
          {description ? <span>{description}</span> : null}
        </div>
        {action ? (
          <div className={actionClassName ? `template-property-group-action ${actionClassName}` : 'template-property-group-action'}>
            {action}
          </div>
        ) : null}
      </div>
      <div className={formClassName ? `template-property-form ${formClassName}` : 'template-property-form'}>{children}</div>
    </PropertyFields>
  );
}

export function NodeIconGroup({
  selectedNode, onUpdateNode, readOnly = false,
}: {
  selectedNode: TemplateNode; onUpdateNode: (nodeId: string, nextNode: TemplateNode) => void; readOnly?: boolean;
}) {
  return (
    <PropertyGroup title="节点图标" formClassName="template-property-form">
      <TopologyNodeIconPicker
        kind={selectedNode.kind}
        value={selectedNode.icon}
        disabled={readOnly}
        onChange={(nextIcon) => {
          const { icon: _prevIcon, ...rest } = selectedNode;
          onUpdateNode(selectedNode.id, (nextIcon ? { ...rest, icon: nextIcon } : rest) as TemplateNode);
        }}
      />
    </PropertyGroup>
  );
}

export type NetworkRuleFieldSpec<T> = {
  label: string;
  ariaLabel: (index: number) => string;
  className?: string;
  kind: 'select' | 'text' | 'number';
  getValue: (item: T) => string | number;
  setValue: (item: T, raw: string) => T;
  options?: readonly { label: string; value: string }[];
  emptyOptionLabel?: string;
  placeholder?: (item: T) => string | undefined;
  isInvalid?: (item: T) => boolean;
  afterField?: (item: T) => ReactNode;
};

export function NetworkRuleListEditor<T extends { key: string }>({
  items,
  emptyText,
  cardClassName = 'template-property-card',
  gridClassName = 'template-property-card-grid template-property-card-grid-compact',
  titleFor,
  deleteAriaLabelFor,
  fields,
  onChange,
}: {
  items: readonly T[];
  emptyText?: string;
  cardClassName?: string;
  gridClassName?: string;
  titleFor: (index: number) => string;
  deleteAriaLabelFor: (index: number) => string;
  fields: readonly NetworkRuleFieldSpec<T>[];
  onChange: (nextItems: T[]) => void;
}) {
  if (items.length === 0) return emptyText ? <p className="template-property-empty-note">{emptyText}</p> : null;
  return (
    <>
      {items.map((item, index) => (
        <div key={item.key} className={cardClassName}>
          <div className="template-property-card-head">
            <strong className="template-property-card-title">{titleFor(index)}</strong>
            <Button
              variant="ghost"
              type="button"
              className="template-property-inline-button is-danger"
              aria-label={deleteAriaLabelFor(index)}
              onClick={() => onChange(items.filter((entry) => entry.key !== item.key))}
            >
              删除
            </Button>
          </div>
          <div className={gridClassName}>
            {fields.map((field) => (
              <React.Fragment key={field.label}>
                <PropertyField label={field.label} className={field.className}>
                  {field.kind === 'select' ? (
                    <PropertySelect
                      ariaLabel={field.ariaLabel(index)}
                      value={String(field.getValue(item))}
                      emptyOptionLabel={field.emptyOptionLabel}
                      options={field.options ?? []}
                      onValueChange={(nextValue) =>
                        onChange(items.map((entry) => (entry.key === item.key ? field.setValue(entry, nextValue) : entry)))
                      }
                    />
                  ) : (
                    <Input
                      aria-label={field.ariaLabel(index)}
                      aria-invalid={field.isInvalid?.(item) || undefined}
                      type={field.kind === 'number' ? 'number' : undefined}
                      placeholder={field.placeholder?.(item)}
                      value={field.getValue(item)}
                      onChange={(event) =>
                        onChange(items.map((entry) => (entry.key === item.key ? field.setValue(entry, event.target.value) : entry)))
                      }
                    />
                  )}
                </PropertyField>
                {field.afterField?.(item)}
              </React.Fragment>
            ))}
          </div>
        </div>
      ))}
    </>
  );
}
