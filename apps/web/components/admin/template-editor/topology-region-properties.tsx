'use client';

import {
  MAX_REGION_CONTENT_LENGTH, MAX_REGION_COORDINATE, MAX_REGION_SIZE, MIN_REGION_SIZE,
  type TopologyRegionAppearance, type TopologyRegionBounds,
} from '@aliyun-cyber-range/scenario-runtime';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { AdminSelectField } from '../shared/admin-select-field';
import { TopologyPropertyPanelShell } from './topology-property-panel-shell';
import type { CanvasRegion } from './topology-network-regions';

export type RegionPatch = Partial<TopologyRegionAppearance & TopologyRegionBounds & { content?: string }>;

const COLOR_PRESETS = [
  { color: '#1f5fbf', label: '靛蓝' }, { color: '#087d83', label: '青绿' }, { color: '#44783b', label: '森绿' },
  { color: '#a26324', label: '琥珀' }, { color: '#7855a6', label: '黛紫' }, { color: '#a14e6e', label: '绛红' },
] as const;

const borderOptions = [{ label: '实线', value: 'solid' }, { label: '虚线', value: 'dashed' }, { label: '点线', value: 'dotted' }];
const fillOptions = [{ label: '浅色填充', value: 'tint' }, { label: '透明', value: 'none' }];

export function TopologyRegionProperties({ region, editable, onChange, onRemove, onClose }: {
  region: CanvasRegion; editable: boolean; onChange: (patch: RegionPatch) => void; onRemove: () => void; onClose: () => void;
}) {
  const manual = region.kind === 'manual';
  const hasNetworkOverride = !manual && (region.styled || region.hasCustomBounds || (region.defaultAppearance && region.title !== region.defaultAppearance.title));
  const minWidth = !manual && region.minBounds ? region.minBounds.width : MIN_REGION_SIZE;
  const minHeight = !manual && region.minBounds ? region.minBounds.height : MIN_REGION_SIZE;
  const numericFields: ReadonlyArray<{ key: keyof TopologyRegionBounds; label: string; min: number; max: number }> = manual
    ? [
        { key: 'x', label: '横向位置', min: -MAX_REGION_COORDINATE, max: MAX_REGION_COORDINATE },
        { key: 'y', label: '纵向位置', min: -MAX_REGION_COORDINATE, max: MAX_REGION_COORDINATE },
        { key: 'width', label: '宽度', min: MIN_REGION_SIZE, max: MAX_REGION_SIZE },
        { key: 'height', label: '高度', min: MIN_REGION_SIZE, max: MAX_REGION_SIZE },
      ]
    : [
        { key: 'width', label: '宽度', min: minWidth, max: MAX_REGION_SIZE },
        { key: 'height', label: '高度', min: minHeight, max: MAX_REGION_SIZE },
      ];

  return (
    <TopologyPropertyPanelShell kind="region" closeLabel="收起区域属性" onClose={onClose}>
      <fieldset className="topology-region-fields" disabled={!editable}>
        <label className="topology-region-field">{manual ? '说明标题' : '区域名称'}
          <Input aria-label="区域名称" key={region.title} defaultValue={region.title} maxLength={80}
            onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
            onBlur={e => {
              const title = e.currentTarget.value.trim();
              if (title && title !== region.title) onChange({ title });
              else e.currentTarget.value = region.title;
            }} />
        </label>
        {manual && (
          <label className="topology-region-field">说明内容
            <Textarea aria-label="说明内容" rows={5} maxLength={MAX_REGION_CONTENT_LENGTH} placeholder="输入靶场背景、网段用途或攻防路线说明…"
              value={region.content ?? ''} onChange={e => {
                const nextContent = e.target.value.replace(/\r\n?/g, '\n');
                if (nextContent !== (region.content ?? '')) onChange({ content: nextContent });
              }} />
          </label>
        )}
        <div className="topology-region-field">
          <span>区域颜色</span>
          <div className="topology-region-color-row">
            <div className="topology-region-swatches" role="group" aria-label="预设颜色">
              {COLOR_PRESETS.map(preset => (
                <button key={preset.color} type="button" disabled={!editable} className="topology-region-swatch"
                  data-selected={region.color.toLowerCase() === preset.color ? 'true' : 'false'}
                  style={{ backgroundColor: preset.color }} aria-label={`选择${preset.label}`} title={preset.label}
                  onClick={() => { if (region.color.toLowerCase() !== preset.color) onChange({ color: preset.color }); }} />
              ))}
            </div>
            <Input aria-label="区域颜色" type="color" value={region.color} className="topology-region-color-input"
              onChange={e => { const next = e.currentTarget.value.toLowerCase(); if (next !== region.color.toLowerCase()) onChange({ color: next }); }} />
          </div>
        </div>
        <div className="topology-region-field">边框样式
          <AdminSelectField ariaLabel="边框样式" disabled={!editable} value={region.borderStyle} options={borderOptions}
            onValueChange={v => { if (v !== region.borderStyle) onChange({ borderStyle: v as TopologyRegionAppearance['borderStyle'] }); }} />
        </div>
        <div className="topology-region-field">填充
          <AdminSelectField ariaLabel="区域填充" disabled={!editable} value={region.fill} options={fillOptions}
            onValueChange={v => { if (v !== region.fill) onChange({ fill: v as TopologyRegionAppearance['fill'] }); }} />
        </div>
        <div className="topology-region-geometry">
          {numericFields.map(({ key, label, min, max }) => (
            <label className="topology-region-field" key={key}>{label}
              <Input aria-label={label} key={region[key]} type="number" min={min} max={max} step={1} defaultValue={region[key]}
                onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                onBlur={e => {
                  const value = e.currentTarget.valueAsNumber;
                  if (!Number.isFinite(value) || value < min || value > max) e.currentTarget.value = String(region[key]);
                  else if (value !== region[key]) {
                    onChange(manual ? { [key]: value } : { x: region.x, y: region.y, width: region.width, height: region.height, [key]: value });
                  }
                }} />
            </label>
          ))}
        </div>
        {editable && (manual || hasNetworkOverride) && (
          <Button size="sm" variant={manual ? 'destructive' : 'outline'} type="button" onClick={onRemove}>
            {manual ? '删除说明画布' : '恢复默认样式与尺寸'}
          </Button>
        )}
      </fieldset>
    </TopologyPropertyPanelShell>
  );
}
